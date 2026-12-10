/* forecaster: QuakeStop's escalation-only AI layer (QNX 8.0). Every rule is in the portable core
 * (forecaster_core.h, host-tested against the detector core on the real corpus); the model is the
 * GBM evaluated natively from a static tree table (gbm.h: why not ONNX Runtime, and the bound). This
 * file is QNX glue only.
 *
 *   forecaster [-c /data/quakestop/run/settings.conf] [-p 20] [-u 1007] [-g 1002] [-d 1003] [-v] [NET.STA ...]
 *
 * It may only move an event the detector decided at level 1 to level 2 (QS_PC_ESCALATE, fenced again
 * by the detector: it can never create, delay or cancel a decision). Killing it changes nothing on
 * the decision path: the detector's pulses to qs/forecaster are fire-and-forget, and no decision
 * waits for a forecast.
 *
 * Stations (= the detector's index order, which QS_PC_TRIGGER's station index refers to): the command
 * line (procs.conf passes the supervisor's {stations}, the detector's exact list), else settings.conf
 * `stations=`, else /dev/qs/station/ sorted by name (the detector's and statusd's rule). Without an
 * explicit list the directory is rescanned every second while a device is missing or no event is
 * open (qs_fc_rescan_due: a scan taken while station_rm was still creating its devices is corrected
 * within a second, and an open event's station index never moves); a changed list re-initialises
 * the core.
 *
 * Threads (all SCHED_FIFO -p, default 20, below every decision-path process and statusd; one
 * PTHREAD_PRIO_INHERIT mutex guards the core):
 *  - station thread (main): an extra reader of every /dev/qs/station/<id> (O_RDONLY | O_NONBLOCK;
 *    station_rm gives each reader its own cursor and never waits for one; the forecaster never
 *    writes). select() with a 50 ms timeout drives qs_fc_tick (the 4 s timeout); settings.conf is
 *    re-read every 2 s (qs_det_conf_read: O_NOFOLLOW, regular single-link file) and applied in place.
 *  - control thread: ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT) + name_attach
 *    ("qs/forecaster"), MsgReceive. The channel is fixed-priority on purpose: the detector sends its
 *    pulses from its FIFO 60 station thread, and a normal channel would run this thread at 60; here
 *    every forecaster instruction runs at -p. Pulses QS_PC_TRIGGER / QS_PC_DECISION are accepted only
 *    from the detector's effective uid (-d, default QS_UID_DETECTOR 1003; not root), checked with
 *    ConnectClientInfo at every pulse (common/qs_senders.h): that is H1's enforcement, since QNX 8.0's
 *    name_open sends no _IO_CONNECT and any uid holding PROCMGR_AID_CONNECTION connects (KL-10); an
 *    _IO_CONNECT, where a system sends one, gets EPERM from any other uid. The detector opens this link after its own drop, so it connects as 1003.
 *  - outputs: QS_PC_ESCALATE is a MsgSendPulse on the qs_link connection to qs/detector (never
 *    blocks); QS_ST_FORECAST goes to qs/statusd through a qs_link (bounded MsgSend, drop-oldest).
 *    Both link threads run at -p too (nothing the forecaster does runs above 20).
 * Privileges: settings read, mlockall, the channel and name_attach happen as root; then qs_drop_root
 * (common/qs_priv.h): the non-root domain keeps only PROCMGR_AID_CONNECTION (name_open of qs/detector
 * and qs/statusd, owned by other uids), supplementary groups are dropped, setgid(-g, default 1002)
 * and setuid(-u, default QS_UID_FORECASTER 1007, its own uid: the detector accepts QS_PC_ESCALATE
 * only from root or 1007, statusd QS_ST_FORECAST only from root or 1007; it holds none of statusd's
 * powers), then every root ability is denied and locked. After the drop it starts its links and
 * control thread, opens /dev/qs/station/<id> (0640, group 1002) and re-reads run/settings.conf: run/ is 0750 and
 * the file 0640, both group 1002, like the devices: the reason for its gid. -u 0 is refused: it never runs as root.
 * Exit: 0 on SIGINT/SIGTERM, 1 on a setup error. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <grp.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <time.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_link.h"
#include "qs_priv.h"
#include "qs_senders.h"
#include "detector_core.h"
#include "forecaster_core.h"
#include "gbm.h"

#define STATION_DIR  "/dev/qs/station"
#define LINK_TMO_MS  200
#define TICK_NS      50000000ull
#define RESCAN_NS    1000000000ull
#define CONF_NS      2000000000ull
#define CONF_MAX     8192
#define MAX_READS    64

static qs_fc_t g_fc;
static pthread_mutex_t g_mu;
static char g_names[QS_FC_MAX_ST][QS_DET_NAME_MAX];
static int g_fd[QS_FC_MAX_ST];
static int g_nst, g_fixed_list;          /* list from argv / stations=: never rescanned */
static qs_link_t *g_det, *g_statusd;
static const char *g_conf = QS_SETTINGS_CONF_DEFAULT;
static int g_prio = 20, g_verbose;
static long g_svc_uid = QS_UID_FORECASTER, g_svc_gid = QS_GID_SERVICE;   /* -u / -g: the uid/gid it drops to */
static qs_uids_t g_uids;                 /* g_uids.detector: -d, the only sender of TRIGGER / DECISION */
static volatile sig_atomic_t g_stop;
static _Atomic uint32_t g_pulse_fail, g_pulse_dropped;
static char g_conf_text[CONF_MAX + 1];

static void on_signal(int s) { (void)s; g_stop = 1; }

/* ------------------------------------------------------------------ outputs */
#define OUT_MAX QS_FC_OUTQ
/* g_names / g_nst / g_fc are written by the station thread under g_mu only (refresh_stations); every
 * other thread reads them under g_mu: a log entry carries its own copy of the station name. */
typedef struct { qs_fc_out_t o; char st[QS_DET_NAME_MAX]; } logent_t;
/* Call with g_mu held: sends what the core produced; copies it for the log (printed unlocked). */
static int dispatch(logent_t *log)
{
    int n = 0;
    qs_fc_out_t o;
    while (qs_fc_pop(&g_fc, &o)) {
        if (o.kind == QS_FC_OUT_ESCALATE) {
            int coid = qs_link_coid(g_det);
            if (coid < 0 || MsgSendPulse(coid, -1, QS_PC_ESCALATE, o.value) == -1) {
                atomic_fetch_add(&g_pulse_fail, 1);
                if (coid >= 0) qs_link_broken(g_det, errno);
            }
        } else if (o.kind == QS_FC_OUT_STATUS) {
            qs_link_post(g_statusd, &o.st, sizeof o.st);
        }
        if (n < OUT_MAX) {
            log[n].o = o;
            int src = o.kind == QS_FC_OUT_STATUS ? o.st.source : -1;
            snprintf(log[n].st, sizeof log[n].st, "%s", src >= 0 && src < g_nst ? g_names[src] : "?");
            n++;
        }
    }
    return n;
}

static void log_out(const logent_t *log, int n)
{
    for (int i = 0; i < n; i++) {
        const qs_fc_out_t *o = &log[i].o;
        if (o->kind == QS_FC_OUT_ESCALATE) {
            printf("forecaster: escalate ev=%u level=%u\n", QS_PV_SEQ(o->value), QS_PV_LO(o->value));
            continue;
        }
        const qs_forecast_status_t *s = &o->st;
        char model[24];
        if (s->kind == QS_FC_GBM) snprintf(model, sizeof model, QS_FC_MODEL_GBM_PREFIX "%u", s->model_version);
        else snprintf(model, sizeof model, "%s", s->kind == QS_FC_FALLBACK ? QS_FC_MODEL_FALLBACK : QS_FC_MODEL_NONE);
        printf("forecaster: forecast ev=%u station=%s model=\"%s\" reason=%s est_mmi=%.2f level=%u log10_pga=%.3f"
               " pd_cm=%.4f tau_c_s=%.2f window_ms=%lld sent_after_trigger_ms=%lld eval_us=%.1f decided=%u escalated=%u\n",
               s->event_seq, log[i].st, model, qs_fc_reason_name(s->reason),
               (double)s->est_mmi, s->level, (double)s->log10_pga, (double)s->pd_cm, (double)s->tau_c_s,
               s->t_trigger_ns ? (long long)((int64_t)(s->t_data_ns - s->t_trigger_ns) / 1000000) : -1LL,
               s->t_trigger_ns ? (long long)((int64_t)(s->t_ns - s->t_trigger_ns) / 1000000) : -1LL,
               (double)s->eval_ns / 1000.0, s->decided, s->escalated);
    }
}

/* ------------------------------------------------------------------ settings */
/* 1 if the file changed and was applied; *c gets it. Defaults stay on the first failure. */
static int read_settings(qs_det_conf_t *c, int force)
{
    static char buf[CONF_MAX + 1];
    char err[128];
    if (qs_det_conf_read(g_conf, buf, sizeof buf, err, sizeof err) < 0) {
        if (force) fprintf(stderr, "forecaster: settings %s: %s; using the detector's defaults\n", g_conf, err);
        return 0;
    }
    if (!force && !strcmp(buf, g_conf_text)) return 0;
    snprintf(g_conf_text, sizeof g_conf_text, "%s", buf);
    memset(c, 0, sizeof *c);
    qs_det_settings_default(&c->s);
    const char *verr = NULL;
    if (qs_det_conf_parse(buf, c, err, sizeof err) != 0 || qs_det_settings_validate(&c->s, &verr) != 0) {
        fprintf(stderr, "forecaster: settings %s rejected: %s; keeping the previous ones\n", g_conf, verr ? verr : err);
        return 0;
    }
    return 1;
}

/* ------------------------------------------------------------------ stations */
static int cmp_name(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }

static int scan_stations(char out[][QS_DET_NAME_MAX])
{
    DIR *d = opendir(STATION_DIR);
    if (!d) return 0;
    int n = 0;
    struct dirent *de;
    qs_det_conf_t probe;
    char err[64];
    while ((de = readdir(d)) != NULL && n < QS_FC_MAX_ST) {
        char line[64];
        snprintf(line, sizeof line, "stations=%.40s\n", de->d_name);
        memset(&probe, 0, sizeof probe);
        qs_det_settings_default(&probe.s);
        if (qs_det_conf_parse(line, &probe, err, sizeof err) == 0) snprintf(out[n++], QS_DET_NAME_MAX, "%s", de->d_name);
    }
    closedir(d);
    qsort(out, (size_t)n, QS_DET_NAME_MAX, cmp_name);
    return n;
}

static void open_station(int i)
{
    char dev[96];
    snprintf(dev, sizeof dev, "%s%.31s", QS_DEV_STATION_PREFIX, g_names[i]);
    g_fd[i] = open(dev, O_RDONLY | O_NONBLOCK);
    if (g_fd[i] >= 0) {
        pthread_mutex_lock(&g_mu);
        qs_fc_station_reset(&g_fc, i);    /* a new reader cursor: the stream restarts here */
        pthread_mutex_unlock(&g_mu);
        if (g_verbose) printf("forecaster: %s opened\n", dev);
    }
}

static void close_station(int i, int err)
{
    if (g_fd[i] < 0) return;
    if (g_verbose || err != EBADF) printf("forecaster: %s lost: %s\n", g_names[i], strerror(err));
    close(g_fd[i]);
    g_fd[i] = -1;
}

/* Rescan (no fixed list) and reopen what is missing. A changed list re-initialises the core. */
static void refresh_stations(const qs_det_settings_t *s)
{
    if (!g_fixed_list) {
        char now[QS_FC_MAX_ST][QS_DET_NAME_MAX];
        int n = scan_stations(now);
        int same = n == g_nst;
        for (int i = 0; same && i < n; i++) if (strcmp(now[i], g_names[i])) same = 0;
        if (!same) {
            for (int i = 0; i < g_nst; i++) close_station(i, EBADF);
            for (int i = 0; i < QS_FC_MAX_ST; i++) g_fd[i] = -1;
            pthread_mutex_lock(&g_mu);
            memcpy(g_names, now, sizeof g_names);
            g_nst = n;
            int ok = g_fc.model_ok;
            qs_fc_init(&g_fc, s, g_nst, ok);
            g_fc.clock_ns = qs_now_ns;
            pthread_mutex_unlock(&g_mu);
            char list[QS_FC_MAX_ST * QS_DET_NAME_MAX] = "";
            for (int i = 0; i < g_nst; i++) { if (i) strcat(list, ","); strcat(list, g_names[i]); }
            printf("forecaster: stations=%s\n", g_nst ? list : "-");
        }
    }
    for (int i = 0; i < g_nst; i++) if (g_fd[i] < 0) open_station(i);
}

static void read_station(int i)
{
    logent_t log[OUT_MAX];
    for (int k = 0; k < MAX_READS; k++) {
        qs_pkt_t pkt;
        ssize_t r = read(g_fd[i], &pkt, sizeof pkt);
        if (r == (ssize_t)sizeof pkt) {
            pthread_mutex_lock(&g_mu);
            qs_fc_packet(&g_fc, i, &pkt, qs_wall_ns(), qs_now_ns());
            int n = dispatch(log);
            pthread_mutex_unlock(&g_mu);
            if (n) log_out(log, n);
            continue;
        }
        if (r == -1 && (errno == EAGAIN || errno == EINTR)) return;
        close_station(i, r == -1 ? errno : EIO);
        return;
    }
}

/* ------------------------------------------------------------------ control channel */
static int sender_is_detector(int scoid, int code)
{
    struct _client_info info;
    if (ConnectClientInfo(scoid, &info, 0) == -1) return 0;
    return qs_ok_forecaster_pulse(code, (long)info.cred.euid, &g_uids);
}

static void *control_thread(void *arg)
{
    int chid = *(int *)arg;
    union { struct _pulse pulse; uint16_t type; char buf[256]; } msg;
    for (;;) {
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(chid, &msg, sizeof msg, &info);
        if (rcvid == -1) {
            if (errno != EINTR) { struct timespec ts = { 0, 10000000L }; nanosleep(&ts, NULL); }
            continue;
        }
        if (rcvid == 0) {
            int code = msg.pulse.code;
            if (code == _PULSE_CODE_DISCONNECT) { ConnectDetach(msg.pulse.scoid); continue; }
            if (code != QS_PC_TRIGGER && code != QS_PC_DECISION) continue;
            if (!sender_is_detector(msg.pulse.scoid, code)) {
                if (atomic_fetch_add(&g_pulse_dropped, 1) < 8)
                    printf("forecaster: pulse %d value %d dropped: sender is not the detector (euid %ld only)\n", code,
                           msg.pulse.value.sival_int, g_uids.detector);
                continue;
            }
            logent_t log[OUT_MAX];
            pthread_mutex_lock(&g_mu);
            qs_fc_pulse(&g_fc, code, msg.pulse.value.sival_int, qs_wall_ns(), qs_now_ns());
            int n = dispatch(log);
            pthread_mutex_unlock(&g_mu);
            if (g_verbose) printf("forecaster: pulse %s ev=%u lo=%u\n", code == QS_PC_TRIGGER ? "trigger" : "decision",
                                  QS_PV_SEQ(msg.pulse.value.sival_int), QS_PV_LO(msg.pulse.value.sival_int));
            log_out(log, n);
            continue;
        }
        if (msg.type == _IO_CONNECT) {                          /* defence in depth only: never reached on QNX 8.0
                                                                 * (no _IO_CONNECT); the per-pulse check is H1 (KL-10) */
            if (sender_is_detector(info.scoid, QS_PC_TRIGGER)) MsgReply(rcvid, EOK, NULL, 0);
            else MsgError(rcvid, EPERM);
            continue;
        }
        MsgError(rcvid, ENOSYS);                                /* pulses only */
    }
    return NULL;
}

/* ------------------------------------------------------------------ main */
static int start_thread(void *(*fn)(void *), void *arg, int prio)
{
    pthread_attr_t a;
    pthread_t t;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_attr_setinheritsched(&a, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&a, SCHED_FIFO);
    struct sched_param sp = { .sched_priority = prio };
    pthread_attr_setschedparam(&a, &sp);
    int r = pthread_create(&t, &a, fn, arg);
    pthread_attr_destroy(&a);
    return r;
}

static void usage(void)
{
    fprintf(stderr, "usage: forecaster [-c settings.conf] [-p prio] [-u run_uid] [-g run_gid] [-d detector_uid] [-v]"
                    " [NET.STA ...]\n");
    exit(1);
}

int main(int argc, char **argv)
{
    int opt;
    qs_uids_default(&g_uids);
    while ((opt = getopt(argc, argv, "c:p:u:g:d:v")) != -1) {
        switch (opt) {
        case 'c': g_conf = optarg; break;
        case 'p': g_prio = atoi(optarg); break;
        case 'u': g_svc_uid = atol(optarg); if (g_svc_uid < 1 || g_svc_uid > 65535) usage(); break;
        case 'g': g_svc_gid = atol(optarg); if (g_svc_gid < 1 || g_svc_gid > 65535) usage(); break;
        case 'd': g_uids.detector = atol(optarg); if (g_uids.detector < 0) usage(); break;
        case 'v': g_verbose = 1; break;
        default: usage();
        }
    }
    if (g_prio < 1 || g_prio > 39) usage();          /* never at or above the supervisor (40) */
    setvbuf(stdout, NULL, _IOLBF, 0);

    const char *why = NULL;
    int model_ok = qs_gbm_check(&why) == 0;
    if (!model_ok) fprintf(stderr, "forecaster: tree table check failed (%s): tau_c-Pd fallback only\n", why);

    qs_det_conf_t conf;
    memset(&conf, 0, sizeof conf);
    qs_det_settings_default(&conf.s);
    if (!read_settings(&conf, 1)) { memset(&conf, 0, sizeof conf); qs_det_settings_default(&conf.s); }
    for (int i = 0; i < QS_FC_MAX_ST; i++) g_fd[i] = -1;
    if (optind < argc) {
        char line[1100] = "stations=";
        for (int i = optind; i < argc; i++) {
            strncat(line, argv[i], sizeof line - strlen(line) - 3);
            strncat(line, ",", sizeof line - strlen(line) - 2);
        }
        strncat(line, "\n", sizeof line - strlen(line) - 1);
        qs_det_conf_t s;
        char err[128];
        memset(&s, 0, sizeof s);
        qs_det_settings_default(&s.s);
        if (qs_det_conf_parse(line, &s, err, sizeof err) != 0) { fprintf(stderr, "forecaster: stations: %s\n", err); return 1; }
        memcpy(g_names, s.stations, sizeof g_names);
        g_nst = s.n_stations;
        g_fixed_list = 1;
    } else if (conf.n_stations) {
        memcpy(g_names, conf.stations, sizeof g_names);
        g_nst = conf.n_stations;
        g_fixed_list = 1;
    }

    pthread_mutexattr_t ma;
    if (pthread_mutexattr_init(&ma) != EOK || pthread_mutexattr_setprotocol(&ma, PTHREAD_PRIO_INHERIT) != EOK ||
        pthread_mutex_init(&g_mu, &ma) != EOK) { fprintf(stderr, "forecaster: core mutex\n"); return 1; }
    pthread_mutexattr_destroy(&ma);
    qs_fc_init(&g_fc, &conf.s, g_nst, model_ok);
    g_fc.clock_ns = qs_now_ns;

    if (mlockall(MCL_CURRENT | MCL_FUTURE) == -1) perror("forecaster: mlockall (continuing)");
    struct sched_param sp = { .sched_priority = g_prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK) perror("forecaster: SCHED_FIFO");

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    sigset_t blk;
    sigemptyset(&blk); sigaddset(&blk, SIGINT); sigaddset(&blk, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &blk, NULL);       /* threads created below never take them */

    /* fixed priority: the detector's FIFO 60 pulses must not lift this channel's thread */
    static int chid;
    chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT);
    if (chid == -1) { perror("forecaster: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    if (!dpp) { perror("forecaster: dispatch_create_channel"); return 1; }
    name_attach_t *att = name_attach(dpp, QS_CH_FORECASTER, 0);
    if (!att) { perror("forecaster: name_attach " QS_CH_FORECASTER); return 1; }

    /* ---- drop root for good (statusd's block, common/qs_priv.c): the channel and the name exist.
     * The links (their name_open), the control thread (FIFO -p, inside the unprivileged 1..63) and
     * the station opens (0640, group 1002) all run as the forecaster uid. */
    if (qs_drop_root("forecaster", (uid_t)g_svc_uid, (gid_t)g_svc_gid, 0, 0) != 0) return 1;
    g_det = qs_link_start(QS_CH_DETECTOR, g_prio, LINK_TMO_MS);
    g_statusd = qs_link_start(QS_CH_STATUSD, g_prio, LINK_TMO_MS);
    if (!g_det || !g_statusd) { perror("forecaster: link threads"); return 1; }
    if (start_thread(control_thread, &chid, g_prio) != EOK) { perror("forecaster: control thread"); return 1; }
    refresh_stations(&conf.s);
    pthread_sigmask(SIG_UNBLOCK, &blk, NULL);

    struct sched_param got;
    int pol = 0;
    pthread_getschedparam(pthread_self(), &pol, &got);
    printf("forecaster: start model=\"" QS_FC_MODEL_GBM_PREFIX "%d\" model_ok=%d trees=%d depth=%d wcet_comparisons=%d"
           " training_sha256=%.16s source_sha256=%.16s stations=%d%s mmi_slow=%.1f mmi_stop=%.1f prio=%d sched=%s uid=%d"
           " gid=%d detector_uid=%ld chan=fixed_priority\n", QS_GBM_VERSION, model_ok, QS_GBM_N_TREES, QS_GBM_MAX_DEPTH,
           QS_GBM_WCET_COMPARISONS, QS_GBM_TRAINING_SHA256, QS_GBM_SOURCE_SHA256, g_nst, g_fixed_list ? "" : " (scanned)",
           (double)conf.s.mmi_slow, (double)conf.s.mmi_stop, got.sched_priority, pol == SCHED_FIFO ? "FIFO" : "other",
           (int)getuid(), (int)getgid(), g_uids.detector);

    uint64_t next_tick = qs_now_ns(), next_scan = qs_now_ns() + RESCAN_NS, next_conf = qs_now_ns() + CONF_NS;
    while (!g_stop) {
        fd_set rfds;
        FD_ZERO(&rfds);
        int maxfd = -1;
        for (int i = 0; i < g_nst; i++)
            if (g_fd[i] >= 0) { FD_SET(g_fd[i], &rfds); if (g_fd[i] > maxfd) maxfd = g_fd[i]; }
        struct timeval tv = { 0, (long)(TICK_NS / 1000) };
        int n = select(maxfd + 1, &rfds, NULL, NULL, &tv);
        if (n == -1 && errno != EINTR) {
            /* a vanished device: drop the fds that fail on their own, the rescan reopens */
            for (int i = 0; i < g_nst; i++)
                if (g_fd[i] >= 0 && fcntl(g_fd[i], F_GETFL) == -1) close_station(i, errno);
            struct timespec ts = { 0, (long)TICK_NS };
            nanosleep(&ts, NULL);
        } else if (n > 0) {
            for (int i = 0; i < g_nst; i++) if (g_fd[i] >= 0 && FD_ISSET(g_fd[i], &rfds)) read_station(i);
        }
        uint64_t now = qs_now_ns();
        if (now >= next_tick) {
            next_tick = now + TICK_NS;
            logent_t log[OUT_MAX];
            pthread_mutex_lock(&g_mu);
            qs_fc_tick(&g_fc, qs_wall_ns(), now);
            int k = dispatch(log);
            pthread_mutex_unlock(&g_mu);
            log_out(log, k);
        }
        if (now >= next_conf) {
            next_conf = now + CONF_NS;
            qs_det_conf_t c;
            if (read_settings(&c, 0)) {
                pthread_mutex_lock(&g_mu);
                int src = qs_fc_settings(&g_fc, &c.s);
                pthread_mutex_unlock(&g_mu);
                conf.s = c.s;
                printf("forecaster: settings %s mmi_slow=%.1f mmi_stop=%.1f trig=%.1f\n",
                       src == 1 ? "deferred (event open: applied when it is forgotten)" : "applied", (double)c.s.mmi_slow,
                       (double)c.s.mmi_stop, (double)c.s.trig_ratio);
            }
        }
        if (now >= next_scan) {
            next_scan = now + RESCAN_NS;
            int missing = !g_nst;
            for (int i = 0; i < g_nst; i++) missing |= g_fd[i] < 0;
            pthread_mutex_lock(&g_mu);
            int due = qs_fc_rescan_due(&g_fc, g_fixed_list, missing);
            pthread_mutex_unlock(&g_mu);
            if (due || missing) refresh_stations(&conf.s);   /* fixed list: reopen only */
        }
    }
    pthread_mutex_lock(&g_mu);
    printf("forecaster: exit triggers=%u decisions=%u wrong_seq=%u forecasts=%u gbm=%u fallbacks=%u nones=%u timeouts=%u"
           " escalations=%u max_eval_us=%.1f pulse_fail=%u pulse_dropped=%u statusd_dropped=%u\n", g_fc.triggers,
           g_fc.decisions, g_fc.wrong_seq, g_fc.forecasts, g_fc.gbm, g_fc.fallbacks, g_fc.nones, g_fc.timeouts,
           g_fc.escalations, (double)g_fc.max_eval_ns / 1000.0, atomic_load(&g_pulse_fail), atomic_load(&g_pulse_dropped),
           qs_link_dropped(g_statusd));
    pthread_mutex_unlock(&g_mu);
    qs_link_flush(g_statusd, 300);
    name_detach(att, 0);
    return 0;
}
