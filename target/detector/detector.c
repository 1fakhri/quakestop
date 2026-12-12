/* detector: QuakeStop deterministic detector (QNX 8.0). Every decision is made by the portable
 * core (detector_core.h, host-tested on the real corpus); this file is only QNX glue.
 *
 *   detector [-c /data/quakestop/run/settings.conf] [-a asset,...] [-p 70] [-u 1002] [-w 1001] [-f 1007]
 *            [-U 1003] [-G 1002] [-v]
 *            [NET.STA ...]
 *
 * Privileges: what needs root happens first (settings read, mlockall, the fixed-priority channel and
 * qs/detector, the heartbeat channel and timer); then it drops root for good (qs_drop_root, common/qs_priv.h:
 * non-root keeps PROCMGR_AID_CONNECTION and PROCMGR_AID_PRIORITY for 64..-p (64..70, the privileged
 * band: a non-root spinner at 63 never preempts any of its threads), both locked; setgroups(0), setgid(-G, default QS_GID_SERVICE 1002,
 * the group that may read run/settings.conf), setuid(-U, default QS_UID_DETECTOR 1003); root
 * abilities denied and locked after setuid). After the drop it starts its qs_link threads (so every
 * name_open is made as the detector uid), its log / control / heartbeat threads, and opens the
 * stations (0640, group 1002; read admission by uid); it re-reads settings.conf (0640, group 1002) on QS_PC_SETTINGS. Senders
 * (qs_senders.h): ESCALATE root or the forecaster uid 1007, SETTINGS root or -u (1002), TICK root
 * or the replayer's writer uid 1001, checked per pulse: that is H1's enforcement (on QNX 8.0 name_open
 * sends no _IO_CONNECT, so any uid holding PROCMGR_AID_CONNECTION connects; security-review KL-10). An
 * _IO_CONNECT, where a system sends one, is refused unless root, 1001, 1002 or 1007. Pulses out go at the receiver's priority (assets 65, forecaster
 * 20): a pulse above 63 must lie in the receiver's own range.
 *
 * Stations (= detector station index order): the command line, else `stations=` in the conf, else
 * every NET.STA under /dev/qs/station/ sorted by name (the order replayer/station_rm use when
 * started from a sorted `ls *.qsr`). Assets: -a, else `assets=` in the conf (qs/asset/<id>).
 * The station and asset lists are read at start only; a reload that changes them is logged as
 * needing a restart (the supervisor restarts the detector with station_rm for another event).
 *
 * Threads (every one above the non-root ceiling 63, docs/priorities.md: the station, control and
 * heartbeat threads SCHED_FIFO at -p, default 70; the log and qs_link threads at QS_PRIO_STOP_AUX 64;
 * one PTHREAD_PRIO_INHERIT mutex guards the core). QNX reaps a SIGKILLed process only once each of its
 * threads has run, so no thread here may sit at or below a non-root load:
 *  - station thread (main): select() over every /dev/qs/station/<id> (O_NONBLOCK; station_rm's
 *    iofunc_notify), reads every packet that is ready and feeds the core; a 100 ms select timeout
 *    drives qs_det_tick() (staleness, fallback, event close) and reopens lost devices once per s.
 *    Every loop pass stores a progress stamp (monotonic). A select() error other than EINTR
 *    probes each fd (fcntl F_GETFL, then a zero-timeout select on that fd alone) and drops the
 *    failing ones, so the reopen path runs.
 *  - control thread: name_attach("qs/detector") on a _NTO_CHF_FIXED_PRIORITY channel (it runs at -p
 *    whoever sends) and MsgReceive: QS_PC_TICK (replayer) -> tick,
 *    QS_PC_ESCALATE -> the core's escalation fence, QS_PC_SETTINGS (statusd, value = settings_rev)
 *    -> re-read the conf, validate, apply in place or keep the old settings. ESCALATE, SETTINGS and
 *    TICK are sender-checked (ConnectClientInfo on the pulse's scoid; rules above, qs_senders.h);
 *    others are dropped with a QS_DN_PULSE_DROPPED note. _IO_CONNECT (not sent by QNX 8.0's
 *    name_open) is answered by the uid rule; disconnect pulses detach.
 *  - heartbeat thread: a CLOCK_MONOTONIC timer (timer_create, SIGEV_PULSE) every 50 ms into a
 *    private channel; on each pulse QS_PC_HEARTBEAT (value = current level) to every asset, but
 *    only while a station device was open within the last 2 s (security gate 1 run 3, L-b: with
 *    nothing readable it cannot decide, so the assets must not look protected) and the station
 *    loop's progress stamp is <= 150 ms old (qs_det_heartbeat_ok): a wedged station/decision
 *    loop stops the heartbeat, so the assets' 200 ms watchdogs trip (fail safe).
 *  - log thread (SCHED_FIFO 64): drains a lock-free bounded ring (drop-newest when full, counted)
 *    and writes each line to stdout and to slog2 (buffer set "quakestop_detector"). No other
 *    thread does stdio after start-up, so a slow console never stalls the decision path.
 * Outputs of the core, dispatched under the core lock so levels reach the assets in order:
 *  - QS_ST_DECISION: QS_PC_DECISION (value = level) to every qs/asset/<id>, QS_PC_DECISION
 *    (QS_PV_PACK(event_seq, level)) to qs/forecaster, the qs_decision_status_t to qs/statusd.
 *  - QS_ST_TRIGGER: the first trigger of an event sends QS_PC_TRIGGER
 *    (QS_PV_PACK(event_seq, station)) to qs/forecaster; every trigger goes to qs/statusd.
 *  - QS_ST_DETNOTE (escalation accepted/rejected, fallback, event end, settings, station lost/
 *    opened): qs/statusd, and the log.
 * Nothing on the decision path can block on a peer: pulses never block, and status messages are
 * queued to qs_link threads (SCHED_FIFO QS_PRIO_STOP_AUX 64, bounded MsgSend, drop-oldest). The asset and
 * forecaster connections are also owned by qs_link threads (name_open retried once per second,
 * so a restarted asset is re-opened within ~1 s; a failed pulse reports the link broken).
 * Log lines (key=value) are queued after the lock is released.
 * Exit: 0 on SIGINT/SIGTERM, 1 on a setup error. */
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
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
#include <sys/slog2.h>
#include <stdarg.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_link.h"
#include "qs_priv.h"
#include "qs_senders.h"
#include "detector_core.h"

#define CONF_DEFAULT  QS_SETTINGS_CONF_DEFAULT
#define STATION_DIR   "/dev/qs/station"
#define AUX_PRIO      QS_PRIO_AUX_FOR(g_prio)   /* log and qs_link threads: 64 (docs/priorities.md) */
#define LINK_TMO_MS   200
#define HB_NS         50000000ull     /* heartbeat period (asset watchdog trips at 200 ms) */
#define LOGQ          256             /* log ring slots (power of two) */
#define TICK_NS       100000000ull
#define REOPEN_NS     1000000000ull
#define MAX_READS     64              /* packets per station per select round (= station ring) */
#define CONF_MAX      8192
#define SELECT_FAIL_MAX 3             /* consecutive select() failures before the stamp stops */

typedef struct {
    char name[QS_DET_NAME_MAX];
    int fd;
    uint64_t retry_mono;
} dstation_t;

typedef struct {
    char id[QS_DET_NAME_MAX];
    qs_link_t *link;
} dasset_t;

static qs_det_t g_det;
static pthread_mutex_t g_mu;
static _Atomic int g_level;
static dstation_t g_st[QS_DET_MAX_ST];
static int g_nst;
static dasset_t g_as[QS_DET_MAX_ST];
static int g_nas;
static qs_link_t *g_statusd, *g_fcst;
static const char *g_conf = CONF_DEFAULT;
static qs_det_conf_t g_start_conf;     /* stations/assets as started (reload compares) */
static int g_prio = QS_PRIO_DETECTOR;    /* 70: the privileged band (docs/priorities.md) */
static int g_verbose;
static volatile sig_atomic_t g_stop;
static _Atomic uint32_t g_hb_sent, g_hb_late, g_hb_withheld, g_pulse_fail, g_pulse_dropped;
static _Atomic uint32_t g_tick_gone;     /* TICKs from a sender already gone: dropped without a note */
static _Atomic uint64_t g_progress;     /* station loop's last pass (qs_now_ns) */
static _Atomic uint64_t g_open_seen;    /* last pass with at least one station device open (L-b) */
static qs_uids_t g_uids;                /* -u: the service uid allowed (with root) to ESCALATE / SETTINGS */
static long g_run_uid = QS_UID_DETECTOR, g_run_gid = QS_GID_SERVICE;   /* -U / -G: the drop */
static int g_hb_chid = -1;              /* the heartbeat thread's private channel (made in main) */

static void on_signal(int sig) { (void)sig; g_stop = 1; }

/* ------------------------------------------------------------------ dispatch */
/* At the receiver's priority (QS_PRIO_ASSET, QS_PRIO_FORECASTER), not ours: a pulse above 63 must lie
 * inside the receiving process's own PROCMGR_AID_PRIORITY range (the SDP's sigevent / MsgDeliverEvent
 * rule), and each receiver keeps only its own priority. */
static void pulse(qs_link_t *l, int prio, int code, int value)
{
    int coid = qs_link_coid(l);
    if (coid < 0) { atomic_fetch_add(&g_pulse_fail, 1); return; }
    if (MsgSendPulse(coid, prio, code, value) == -1) {
        atomic_fetch_add(&g_pulse_fail, 1);
        qs_link_broken(l, errno);
    }
}

typedef struct { qs_det_msg_t m; uint32_t cmd_us; } logged_t;
#define LOG_MAX QS_DET_OUTQ

/* Call with g_mu held. Sends everything the core produced; copies it for the log. */
static int dispatch(logged_t *log)
{
    int n = 0;
    qs_det_msg_t m;
    while (qs_det_pop(&g_det, &m)) {
        uint32_t cmd_us = 0;
        if (m.type == QS_ST_DECISION) {
            atomic_store(&g_level, m.d.level);
            for (int i = 0; i < g_nas; i++) pulse(g_as[i].link, QS_PRIO_ASSET, QS_PC_DECISION, m.d.level);
            uint64_t sent = qs_wall_ns();
            cmd_us = sent > m.d.t_ns ? (uint32_t)((sent - m.d.t_ns) / 1000u) : 0;
            pulse(g_fcst, QS_PRIO_FORECASTER, QS_PC_DECISION, QS_PV_PACK(m.d.event_seq, m.d.level));
            qs_link_post(g_statusd, &m.d, sizeof m.d);
        } else if (m.type == QS_ST_TRIGGER) {
            if (m.t.first) pulse(g_fcst, QS_PRIO_FORECASTER, QS_PC_TRIGGER, QS_PV_PACK(m.t.event_seq, m.t.source));
            qs_link_post(g_statusd, &m.t, sizeof m.t);
        } else if (m.type == QS_ST_DETNOTE) {
            if (m.n.kind == QS_DN_EVENT_END) atomic_store(&g_level, 0);
            qs_link_post(g_statusd, &m.n, sizeof m.n);
        }
        if (n < LOG_MAX) { log[n].m = m; log[n].cmd_us = cmd_us; n++; }
    }
    return n;
}

static const char *sname(int i) { return i >= 0 && i < g_nst ? g_st[i].name : "?"; }

static const char *note_kind(int k)
{
    switch (k) {
    case QS_DN_ESC_ACCEPTED: return "esc_accepted";
    case QS_DN_ESC_REJECTED: return "esc_rejected";
    case QS_DN_EVENT_END:    return "event_end";
    case QS_DN_FALLBACK:     return "fallback";
    case QS_DN_SETTINGS:     return "settings";
    case QS_DN_STATION:      return "station";
    case QS_DN_SPIKE_VETO:   return "spike_veto";
    case QS_DN_PULSE_DROPPED: return "pulse_dropped";
    case QS_DN_GLITCH_VETO:  return "glitch_veto";
    default:                 return "note";
    }
}

static void format_msg(const logged_t *l, char *buf, size_t cap)
{
    static const char *modes[] = { "vote", "onsite", "forecast" };
    const qs_det_msg_t *m = &l->m;
    if (m->type == QS_ST_DECISION) {
        const qs_decision_status_t *d = &m->d;
        snprintf(buf, cap, "detector: decision ev=%u level=%d prev=%d mode=%s fallback=%d ai=%d est_mmi=%.2f station=%s"
                 " pd_cm=%.4f tau_c_s=%.2f picks=0x%x healthy=0x%x k=%u n=%u onset_to_decision_ms=%lld"
                 " decision_to_cmd_us=%u assets=%d rev=%u",
                 d->event_seq, d->level, d->prev_level, d->mode <= 2 ? modes[d->mode] : "?", d->mode_fallback,
                 d->escalated_by_ai, (double)d->est_mmi, sname(d->source), (double)d->pd_cm, (double)d->tau_c_s,
                 d->picks_mask, d->healthy_mask, d->vote_k, d->vote_n,
                 (long long)((int64_t)(d->t_ns - d->event_ns) / 1000000), l->cmd_us, g_nas, d->settings_rev);
    } else if (m->type == QS_ST_TRIGGER) {
        snprintf(buf, cap, "detector: trigger ev=%u station=%s ratio=%.1f first=%u onsite=%u flags=0x%x", m->t.event_seq,
                 sname(m->t.source), (double)m->t.ratio, m->t.first, m->t.onsite_armed, m->t.flags);
    } else if (m->type == QS_ST_DETNOTE) {
        snprintf(buf, cap, "detector: note kind=%s ev=%u reason=%u a=%d b=%d text=\"%s\"", note_kind(m->n.kind),
                 m->n.event_seq, m->n.reason, m->n.a, m->n.b, m->n.text);
    } else snprintf(buf, cap, "detector: message type %u", m->type);
}

/* ---- log ring: multi-producer / single-consumer, lock-free, bounded (D. Vyukov's scheme).
 * A producer never waits: a full ring drops the line (counted in g_log_dropped).
 * A text line holds LOG_TEXT_MAX - 1 characters: every fixed-format line fits (the start line was cut
 * before uid= at 176 on the target); only a start line with very long station/asset lists, which come
 * last, can exceed it, and a cut line ends in "..." so it never reads as complete. */
#define LOG_TEXT_MAX 512
typedef struct {
    _Atomic uint32_t seq;
    int is_text;                       /* which member below holds the line */
    union {                            /* one or the other: the slot costs max(), not the sum (all mlockall'd) */
        logged_t l;
        char text[LOG_TEXT_MAX];
    };
} logslot_t;
static logslot_t g_logq[LOGQ];
static _Atomic uint32_t g_logq_head;     /* next slot to claim (producers) */
static uint32_t g_logq_tail;             /* next slot to read (log thread only) */
static _Atomic uint32_t g_log_dropped;
static slog2_buffer_t g_slog;

static logslot_t *log_claim(uint32_t *pos_out)
{
    uint32_t pos = atomic_load_explicit(&g_logq_head, memory_order_relaxed);
    for (;;) {
        logslot_t *sl = &g_logq[pos & (LOGQ - 1)];
        uint32_t seq = atomic_load_explicit(&sl->seq, memory_order_acquire);
        int32_t dif = (int32_t)(seq - pos);
        if (dif == 0) {
            if (atomic_compare_exchange_weak_explicit(&g_logq_head, &pos, pos + 1, memory_order_relaxed,
                                                      memory_order_relaxed)) { *pos_out = pos; return sl; }
        } else if (dif < 0) {
            atomic_fetch_add(&g_log_dropped, 1);   /* full */
            return NULL;
        } else pos = atomic_load_explicit(&g_logq_head, memory_order_relaxed);
    }
}

static void log_publish(logslot_t *sl, uint32_t pos) { atomic_store_explicit(&sl->seq, pos + 1, memory_order_release); }

static void log_msgs(const logged_t *log, int n)
{
    for (int i = 0; i < n; i++) {
        uint32_t pos;
        logslot_t *sl = log_claim(&pos);
        if (!sl) return;
        sl->is_text = 0;
        sl->l = log[i];
        log_publish(sl, pos);
    }
}

static void log_text(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void log_text(const char *fmt, ...)
{
    uint32_t pos;
    logslot_t *sl = log_claim(&pos);
    if (!sl) return;
    va_list ap;
    va_start(ap, fmt);
    int len = vsnprintf(sl->text, sizeof sl->text, fmt, ap);
    va_end(ap);
    if (len >= (int)sizeof sl->text) memcpy(sl->text + sizeof sl->text - 4, "...", 4);   /* visibly cut */
    sl->is_text = 1;
    log_publish(sl, pos);
}

/* Writes every queued line; returns how many. Log thread only (and main after the loop). */
static int log_drain(void)
{
    int n = 0;
    char buf[LOG_TEXT_MAX];
    for (;;) {
        uint32_t pos = g_logq_tail;
        logslot_t *sl = &g_logq[pos & (LOGQ - 1)];
        uint32_t seq = atomic_load_explicit(&sl->seq, memory_order_acquire);
        if ((int32_t)(seq - (pos + 1)) < 0) break;   /* empty */
        if (sl->is_text) snprintf(buf, sizeof buf, "%s", sl->text);
        else format_msg(&sl->l, buf, sizeof buf);
        atomic_store_explicit(&sl->seq, pos + LOGQ, memory_order_release);
        g_logq_tail = pos + 1;
        puts(buf);
        if (g_slog) slog2c(g_slog, 0, SLOG2_INFO, buf);
        n++;
    }
    static uint32_t reported;
    uint32_t d = atomic_load(&g_log_dropped);
    if (d != reported) { printf("detector: log ring full: %u lines dropped so far\n", d); reported = d; }
    return n;
}

static _Atomic int g_log_final, g_log_done;

static void *log_thread(void *arg)
{
    (void)arg;
    for (;;) {
        int fin = atomic_load(&g_log_final);
        if (!log_drain()) {
            if (fin) break;                /* everything queued before the request is written */
            struct timespec ts = { 0, 20000000L };
            nanosleep(&ts, NULL);
        }
    }
    fflush(stdout);
    atomic_store(&g_log_done, 1);
    return NULL;
}

static void log_init(void)
{
    for (uint32_t i = 0; i < LOGQ; i++) atomic_init(&g_logq[i].seq, i);
    slog2_buffer_set_config_t c;
    memset(&c, 0, sizeof c);
    c.num_buffers = 1;
    c.buffer_set_name = "quakestop_detector";
    c.verbosity_level = SLOG2_INFO;
    c.buffer_config[0].buffer_name = "detector";
    c.buffer_config[0].num_pages = 8;
    if (slog2_register(&c, &g_slog, 0) == -1) { perror("detector: slog2_register (stdout only)"); g_slog = NULL; }
}

/* ------------------------------------------------------------------ settings */
static int read_conf(const char *path, qs_det_conf_t *c, char *err, size_t errlen)
{
    /* regular single-link files only, never following a symlink (run/ is the service uid's) */
    static char buf[CONF_MAX + 1];
    if (qs_det_conf_read(path, buf, sizeof buf, err, errlen) < 0) return -1;
    return qs_det_conf_parse(buf, c, err, errlen);
}

static int same_list(char a[][QS_DET_NAME_MAX], int na, char b[][QS_DET_NAME_MAX], int nb)
{
    if (na != nb) return 0;
    for (int i = 0; i < na; i++) if (strcmp(a[i], b[i])) return 0;
    return 1;
}

static void reload_settings(uint32_t rev)
{
    qs_det_conf_t c;
    memset(&c, 0, sizeof c);
    pthread_mutex_lock(&g_mu);
    c.s = g_det.cfg;                     /* keys absent from the file keep their current value */
    pthread_mutex_unlock(&g_mu);
    char err[128];
    int rc = read_conf(g_conf, &c, err, sizeof err);   /* file I/O outside the core lock */
    logged_t log[LOG_MAX];
    pthread_mutex_lock(&g_mu);
    if (rc == 0) {
        c.s.rev = rev;
        qs_det_apply_settings(&g_det, &c.s, qs_wall_ns(), NULL);
    } else {
        qs_det_settings_rejected(&g_det, rev, err, qs_wall_ns());
    }
    int n = dispatch(log);
    pthread_mutex_unlock(&g_mu);
    log_msgs(log, n);
    if (rc == 0 && ((c.n_stations && !same_list(c.stations, c.n_stations, g_start_conf.stations, g_start_conf.n_stations)) ||
                    (c.n_assets && !same_list(c.assets, c.n_assets, g_start_conf.assets, g_start_conf.n_assets))))
        log_text("detector: note kind=settings text=\"stations/assets changed in %s: takes effect on restart\"", g_conf);
}

/* ------------------------------------------------------------------ control channel */
/* The sender's effective uid against qs_senders.h: ESCALATE root or the forecaster uid, SETTINGS root or
 * the -u service uid, TICK root or the writer (replayer) uid. */
static int pulse_sender_ok(const struct _pulse *p, uid_t *euid, int *err)
{
    struct _client_info info;
    *euid = (uid_t)-1;
    *err = 0;
    if (ConnectClientInfo(p->scoid, &info, 0) == -1) { *err = errno; return 0; }
    *euid = info.cred.euid;
    return qs_ok_detector_pulse(p->code, (long)info.cred.euid, &g_uids);
}

static void pulse_dropped(const struct _pulse *p, uid_t euid, int err)
{
    /* counted always; noted (QS_DN_PULSE_DROPPED to statusd + the log) only for the first 5 and every
     * 100th, like asset_ctl: a pulse flood on qs/detector cannot flood statusd and the log (run 2) */
    uint32_t k = atomic_fetch_add(&g_pulse_dropped, 1) + 1;
    if (k > 5 && k % 100 != 0) return;
    logged_t log[1];
    qs_det_note_t n;
    memset(&n, 0, sizeof n);
    n.type = QS_ST_DETNOTE;
    n.t_ns = qs_wall_ns();
    n.kind = QS_DN_PULSE_DROPPED;
    n.reason = (uint16_t)err;                /* ConnectClientInfo errno (0 = sender known, wrong uid) */
    n.a = p->code;
    n.b = (int32_t)euid;
    if (err) snprintf(n.text, sizeof n.text, "pulse %d value %d dropped: ConnectClientInfo: %s", p->code,
                      p->value.sival_int, strerror(err));
    else snprintf(n.text, sizeof n.text, "pulse %d value %d from euid %d dropped (root or uid %ld only)", p->code,
                  p->value.sival_int, (int)euid,
                  p->code == QS_PC_ESCALATE ? g_uids.forecaster : p->code == QS_PC_TICK ? g_uids.writer : g_uids.service);
    qs_link_post(g_statusd, &n, sizeof n);
    log[0].m.n = n;
    log[0].cmd_us = 0;
    log_msgs(log, 1);
}

static void *control_thread(void *arg)
{
    name_attach_t *att = arg;
    union { struct _pulse pulse; uint16_t type; char buf[256]; } msg;
    for (;;) {
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(att->chid, &msg, sizeof msg, &info);
        if (rcvid == -1) {
            if (errno == EINTR) continue;
            log_text("detector: MsgReceive: %s", strerror(errno));
            continue;
        }
        if (rcvid == 0) {
            logged_t log[LOG_MAX];
            int n = 0;
            uid_t euid;
            int cerr;
            if ((msg.pulse.code == QS_PC_ESCALATE || msg.pulse.code == QS_PC_SETTINGS || msg.pulse.code == QS_PC_TICK) &&
                !pulse_sender_ok(&msg.pulse, &euid, &cerr)) {
                /* A TICK whose sender is already gone (the replayer exits right after its last tick, so
                 * ConnectClientInfo fails with ESRCH) is dropped silently: a dead sender cannot be a
                 * forger and a tick carries no command. Any other refusal, including any other
                 * ConnectClientInfo errno, is logged and noted with the errno. */
                if (msg.pulse.code == QS_PC_TICK && cerr == ESRCH) { atomic_fetch_add(&g_tick_gone, 1); continue; }
                pulse_dropped(&msg.pulse, euid, cerr);
                continue;
            }
            switch (msg.pulse.code) {
            case _PULSE_CODE_DISCONNECT:
                ConnectDetach(msg.pulse.scoid);
                break;
            case QS_PC_TICK:
                pthread_mutex_lock(&g_mu);
                qs_det_tick(&g_det, qs_wall_ns(), qs_now_ns());
                n = dispatch(log);
                pthread_mutex_unlock(&g_mu);
                break;
            case QS_PC_ESCALATE:
                pthread_mutex_lock(&g_mu);
                qs_det_escalate(&g_det, msg.pulse.value.sival_int, qs_wall_ns());
                n = dispatch(log);
                pthread_mutex_unlock(&g_mu);
                break;
            case QS_PC_SETTINGS:
                reload_settings((uint32_t)msg.pulse.value.sival_int);
                break;
            default:
                break;
            }
            log_msgs(log, n);
            continue;
        }
        if (msg.type == _IO_CONNECT) {     /* defence in depth only: never reached on QNX 8.0 (name_open sends
                                            * no _IO_CONNECT); the per-pulse check above is H1 (KL-10) */
            struct _client_info ci;
            if (ConnectClientInfo(info.scoid, &ci, 0) == 0 && qs_ok_detector_peer((long)ci.cred.euid, &g_uids))
                MsgReply(rcvid, EOK, NULL, 0);
            else MsgError(rcvid, EPERM);
            continue;
        }
        MsgError(rcvid, ENOSYS);           /* the detector takes pulses only */
    }
    return NULL;
}

/* ------------------------------------------------------------------ heartbeat */
/* The private channel and the 50 ms timer are made in main (heartbeat_setup), before the root drop:
 * nothing here can race it. */
static int heartbeat_setup(void)
{
    g_hb_chid = ChannelCreate(_NTO_CHF_PRIVATE);
    int coid = g_hb_chid == -1 ? -1 : ConnectAttach(0, 0, g_hb_chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) { perror("detector: heartbeat channel"); return -1; }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, g_prio, QS_PC_HEARTBEAT, 0);
    timer_t t;
    if (timer_create(CLOCK_MONOTONIC, &ev, &t) == -1) { perror("detector: timer_create"); return -1; }
    struct itimerspec its = { { 0, (long)HB_NS }, { 0, (long)HB_NS } };
    if (timer_settime(t, 0, &its, NULL) == -1) { perror("detector: timer_settime"); return -1; }
    return 0;
}

static void *heartbeat_thread(void *arg)
{
    (void)arg;
    int chid = g_hb_chid;
    uint64_t last = 0;
    int withheld = 0;
    for (;;) {
        struct _pulse p;
        if (MsgReceivePulse(chid, &p, sizeof p, NULL) == -1) {
            if (errno != EINTR) log_text("detector: heartbeat: %s", strerror(errno));
            continue;
        }
        if (p.code != QS_PC_HEARTBEAT) continue;
        uint64_t now = qs_now_ns();
        if (last && now - last > HB_NS + HB_NS / 5) atomic_fetch_add(&g_hb_late, 1);   /* > 60 ms */
        last = now;
        uint64_t prog = atomic_load(&g_progress), seen = atomic_load(&g_open_seen);
        int why = 0;
        if (!qs_det_heartbeat_ok(now, prog, seen, &why)) {
            /* the loop is wedged, or no station has been open for 2 s (L-b): let the watchdogs trip,
             * the assets go protection_degraded (detector_core.h qs_det_heartbeat_ok) */
            if (!withheld)
                log_text("detector: heartbeat withheld: %s for %llu ms", why == 1 ? "station loop silent" : "no station open",
                         (unsigned long long)((now - (why == 1 ? prog : seen)) / 1000000ull));
            withheld = 1;
            atomic_fetch_add(&g_hb_withheld, 1);
            continue;
        }
        if (withheld) log_text("detector: heartbeat resumed: station loop alive and a station open");
        withheld = 0;
        int level = atomic_load(&g_level);
        for (int i = 0; i < g_nas; i++) pulse(g_as[i].link, QS_PRIO_ASSET, QS_PC_HEARTBEAT, level);
        atomic_fetch_add(&g_hb_sent, 1);
    }
    return NULL;
}

/* ------------------------------------------------------------------ stations */
static int cmp_name(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }

static int scan_stations(void)
{
    DIR *d = opendir(STATION_DIR);
    if (!d) return 0;
    struct dirent *de;
    g_nst = 0;
    qs_det_conf_t probe;
    char err[64];
    while ((de = readdir(d)) != NULL && g_nst < QS_DET_MAX_ST) {
        char line[64];
        snprintf(line, sizeof line, "stations=%.40s\n", de->d_name);
        memset(&probe, 0, sizeof probe);
        qs_det_settings_default(&probe.s);
        if (qs_det_conf_parse(line, &probe, err, sizeof err) == 0)   /* valid NET.STA only */
            snprintf(g_st[g_nst++].name, QS_DET_NAME_MAX, "%s", de->d_name);
    }
    closedir(d);
    qsort(g_st, (size_t)g_nst, sizeof g_st[0], cmp_name);
    return g_nst;
}

static void station_note(int i, int up)
{
    logged_t log[1];
    qs_det_note_t n;
    memset(&n, 0, sizeof n);
    n.type = QS_ST_DETNOTE;
    n.source = (uint16_t)i;
    n.t_ns = qs_wall_ns();
    n.kind = QS_DN_STATION;
    n.a = up;
    snprintf(n.text, sizeof n.text, "station %s %s", g_st[i].name, up ? "opened" : "lost (reopening)");
    qs_link_post(g_statusd, &n, sizeof n);
    log[0].m.n = n;
    log[0].cmd_us = 0;
    log_msgs(log, 1);
}

static void open_station(int i, uint64_t now_mono)
{
    char dev[96];
    snprintf(dev, sizeof dev, "%s%s", QS_DEV_STATION_PREFIX, g_st[i].name);
    g_st[i].fd = open(dev, O_RDONLY | O_NONBLOCK);
    if (g_st[i].fd >= 0) { station_note(i, 1); return; }
    if (g_st[i].retry_mono == 0)                /* first attempt: say so once, then retry each second */
        log_text("detector: %s: %s; retrying every second", dev, strerror(errno));
    g_st[i].retry_mono = now_mono + REOPEN_NS;
}

static void lose_station(int i, int err, uint64_t now_mono)
{
    log_text("detector: %s: %s", g_st[i].name, strerror(err));
    close(g_st[i].fd);
    g_st[i].fd = -1;
    g_st[i].retry_mono = now_mono + REOPEN_NS;
    station_note(i, 0);
}

static void read_station(int i)
{
    logged_t log[LOG_MAX];
    for (int k = 0; k < MAX_READS; k++) {
        qs_pkt_t pkt;
        ssize_t r = read(g_st[i].fd, &pkt, sizeof pkt);
        if (r == (ssize_t)sizeof pkt) {
            pthread_mutex_lock(&g_mu);
            qs_det_packet(&g_det, i, &pkt, qs_wall_ns(), qs_now_ns());
            int n = dispatch(log);
            pthread_mutex_unlock(&g_mu);
            if (n) log_msgs(log, n);
            continue;
        }
        if (r == -1 && (errno == EAGAIN || errno == EINTR)) return;
        lose_station(i, r == -1 ? errno : EIO, qs_now_ns());   /* station_rm gone or short read */
        return;
    }
}

/* select() failed (not EINTR): find the fds that are bad and drop them (reopen follows).
 * Returns how many were dropped. */
static int probe_stations(uint64_t now_mono)
{
    int lost = 0;
    for (int i = 0; i < g_nst; i++) {
        int fd = g_st[i].fd;
        if (fd < 0) continue;
        int err = 0;
        if (fcntl(fd, F_GETFL) == -1) err = errno;
        else {
            fd_set one;
            FD_ZERO(&one);
            FD_SET(fd, &one);
            struct timeval z = { 0, 0 };
            if (select(fd + 1, &one, NULL, NULL, &z) == -1 && errno != EINTR) err = errno;
        }
        if (err) { lose_station(i, err, now_mono); lost++; }
    }
    return lost;
}

/* ------------------------------------------------------------------ main */
static int start_thread(void *(*fn)(void *), void *arg, int prio)
{
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_attr_setinheritsched(&a, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&a, SCHED_FIFO);
    struct sched_param sp = { .sched_priority = prio };
    pthread_attr_setschedparam(&a, &sp);
    pthread_t t;
    int rc = pthread_create(&t, &a, fn, arg);
    pthread_attr_destroy(&a);
    if (rc != EOK) { errno = rc; return -1; }
    return 0;
}

static void usage(void)
{
    fprintf(stderr, "usage: detector [-c settings.conf] [-a asset,...] [-p prio] [-u service_uid] [-w writer_uid]\n"
                    "                [-f forecaster_uid] [-U run_uid] [-G run_gid]\n"
                    "                [-v] [NET.STA ...]\n");
    exit(1);
}

int main(int argc, char **argv)
{
    const char *assets_arg = NULL;
    int opt;
    qs_uids_default(&g_uids);
    while ((opt = getopt(argc, argv, "c:a:p:u:w:f:U:G:v")) != -1) {
        switch (opt) {
        case 'c': g_conf = optarg; break;
        case 'a': assets_arg = optarg; break;
        case 'p': g_prio = atoi(optarg); break;
        case 'u': g_uids.service = atol(optarg); if (g_uids.service < 0) usage(); break;
        case 'w': g_uids.writer = atol(optarg); if (g_uids.writer < 0) usage(); break;
        case 'f': g_uids.forecaster = atol(optarg); if (g_uids.forecaster < 0) usage(); break;
        case 'U': g_run_uid = atol(optarg); if (g_run_uid < 1 || g_run_uid > 65535) usage(); break;
        case 'G': g_run_gid = atol(optarg); if (g_run_gid < 1 || g_run_gid > 65535) usage(); break;
        case 'v': g_verbose = 1; break;
        default: usage();
        }
    }
    if (g_prio < 1 || g_prio > 254) usage();
    setvbuf(stdout, NULL, _IOLBF, 0);

    /* settings: a missing or invalid file at start means defaults (the detector must run) */
    qs_det_conf_t conf;
    memset(&conf, 0, sizeof conf);
    qs_det_settings_default(&conf.s);
    char err[128];
    const char *conf_status = "ok";
    if (read_conf(g_conf, &conf, err, sizeof err) != 0) {
        fprintf(stderr, "detector: settings %s: %s; using defaults\n", g_conf, err);
        memset(&conf, 0, sizeof conf);
        qs_det_settings_default(&conf.s);
        conf_status = "defaults";
    }
    if (assets_arg) {
        char line[512];
        snprintf(line, sizeof line, "assets=%s\n", assets_arg);
        qs_det_conf_t a;
        memset(&a, 0, sizeof a);
        qs_det_settings_default(&a.s);
        if (qs_det_conf_parse(line, &a, err, sizeof err) != 0) { fprintf(stderr, "detector: -a: %s\n", err); return 1; }
        memcpy(conf.assets, a.assets, sizeof conf.assets);
        conf.n_assets = a.n_assets;
    }
    if (optind < argc) {
        char line[1100] = "stations=";
        for (int i = optind; i < argc; i++) {
            strncat(line, argv[i], sizeof line - strlen(line) - 3);
            strncat(line, ",", sizeof line - strlen(line) - 2);
        }
        strncat(line, "\n", sizeof line - strlen(line) - 1);
        qs_det_conf_t s;
        memset(&s, 0, sizeof s);
        qs_det_settings_default(&s.s);
        if (qs_det_conf_parse(line, &s, err, sizeof err) != 0) { fprintf(stderr, "detector: stations: %s\n", err); return 1; }
        memcpy(conf.stations, s.stations, sizeof conf.stations);
        conf.n_stations = s.n_stations;
    }
    g_start_conf = conf;
    if (conf.n_stations) {
        g_nst = conf.n_stations;
        for (int i = 0; i < g_nst; i++) snprintf(g_st[i].name, QS_DET_NAME_MAX, "%s", conf.stations[i]);
    } else {
        while (!scan_stations() && !g_stop) {
            fprintf(stderr, "detector: no stations under %s yet; waiting\n", STATION_DIR);
            sleep(1);
        }
    }
    for (int i = 0; i < g_nst; i++) g_st[i].fd = -1;
    g_nas = conf.n_assets;
    for (int i = 0; i < g_nas; i++) snprintf(g_as[i].id, QS_DET_NAME_MAX, "%s", conf.assets[i]);
    if (!g_nas) fprintf(stderr, "detector: no assets configured (-a or assets=): decisions reach statusd only\n");

    if (mlockall(MCL_CURRENT | MCL_FUTURE) == -1) perror("detector: mlockall (continuing)");
    struct sched_param sp = { .sched_priority = g_prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK) perror("detector: SCHED_FIFO");

    pthread_mutexattr_t ma;
    if (pthread_mutexattr_init(&ma) != EOK || pthread_mutexattr_setprotocol(&ma, PTHREAD_PRIO_INHERIT) != EOK ||
        pthread_mutex_init(&g_mu, &ma) != EOK) { fprintf(stderr, "detector: core mutex\n"); return 1; }
    pthread_mutexattr_destroy(&ma);
    if (conf.s.vote_k > g_nst) {           /* same rule as a reload (qs_det_apply_settings) */
        fprintf(stderr, "detector: settings %s: %s (%d > %d); using defaults\n", g_conf, QS_DET_ERR_K_ABOVE_N,
                conf.s.vote_k, g_nst);
        qs_det_settings_default(&conf.s);
        if (conf.s.vote_k > g_nst) conf.s.vote_k = g_nst;
        conf_status = "defaults";
    }
    qs_det_init(&g_det, &conf.s, g_nst);

    /* SIGINT/SIGTERM: only the station thread takes them (every other thread is created with
     * them blocked), so select() returns EINTR and the loop exits. */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    sigset_t blk;
    sigemptyset(&blk); sigaddset(&blk, SIGINT); sigaddset(&blk, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &blk, NULL);

    /* fixed-priority channel, then the name on it (as asset_ctl / statusd / supervisor): a pulse runs the
     * control thread at its own -p, never at the sender's (the forecaster's ESCALATE comes from FIFO 20) */
    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT);
    if (chid == -1) { perror("detector: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    if (!dpp) { perror("detector: dispatch_create_channel"); return 1; }
    name_attach_t *att = name_attach(dpp, QS_CH_DETECTOR, 0);
    if (!att) { perror("detector: name_attach " QS_CH_DETECTOR); return 1; }
    if (att->chid != chid) { fprintf(stderr, "detector: name_attach used channel %d, not %d\n", att->chid, chid); return 1; }

    log_init();
    atomic_store(&g_progress, qs_now_ns());
    atomic_store(&g_open_seen, qs_now_ns());   /* 2 s from start to open a first station */
    if (heartbeat_setup() != 0) return 1;

    /* ---- drop root for good: the channel, the name and both timers exist. Everything below runs as
     * the detector uid: the links connect as it (their name_open), the log and link threads are FIFO
     * 64, the control and heartbeat threads FIFO -p (70: the PRIORITY subrange kept is 64..-p, exactly
     * those), and the stations are 0640, group 1002. */
    if (qs_drop_root("detector", (uid_t)g_run_uid, (gid_t)g_run_gid, AUX_PRIO, g_prio) != 0) return 1;

    g_statusd = qs_link_start(QS_CH_STATUSD, AUX_PRIO, LINK_TMO_MS);
    g_fcst = qs_link_start(QS_CH_FORECASTER, AUX_PRIO, LINK_TMO_MS);
    if (!g_statusd || !g_fcst) { perror("detector: link threads"); return 1; }
    for (int i = 0; i < g_nas; i++) {
        char name[64];
        snprintf(name, sizeof name, "%s%.31s", QS_CH_ASSET_PREFIX, g_as[i].id);
        g_as[i].link = qs_link_start(name, AUX_PRIO, LINK_TMO_MS);
        if (!g_as[i].link) { perror("detector: asset link"); return 1; }
    }
    if (start_thread(log_thread, NULL, AUX_PRIO) != 0 || start_thread(control_thread, att, g_prio) != 0 ||
        start_thread(heartbeat_thread, NULL, g_prio) != 0) {
        perror("detector: threads"); return 1;
    }

    uint64_t now_m = qs_now_ns();
    for (int i = 0; i < g_nst; i++) open_station(i, now_m);
    pthread_sigmask(SIG_UNBLOCK, &blk, NULL);
    char slist[QS_DET_MAX_ST * QS_DET_NAME_MAX] = "", alist[QS_DET_MAX_ST * QS_DET_NAME_MAX] = "";
    for (int i = 0; i < g_nst; i++) { if (i) strcat(slist, ","); strcat(slist, g_st[i].name); }
    for (int i = 0; i < g_nas; i++) { if (i) strcat(alist, ","); strcat(alist, g_as[i].id); }
    /* identity first (priority, the uid/gid it dropped to, the sender uids), the variable-length lists last */
    log_text("detector: start hb_ms=%llu prio=%d settings=%s uid=%d gid=%d svc_uid=%ld writer_uid=%ld fc_uid=%ld mode=%s k=%d"
           " window_s=%.1f sta_s=%.2f lta_s=%.1f trig=%.1f detrig=%.1f mmi_slow=%.1f mmi_stop=%.1f spike_veto=%d glitch_veto=%d"
           " stations=%s assets=%s",
           (unsigned long long)(HB_NS / 1000000ull), g_prio, conf_status, (int)getuid(), (int)getgid(), g_uids.service,
           g_uids.writer, g_uids.forecaster, conf.s.mode == QS_CFG_DENSE ? "dense" : "onsite", conf.s.vote_k,
           (double)conf.s.vote_window_s, (double)conf.s.sta_s, (double)conf.s.lta_s, (double)conf.s.trig_ratio,
           (double)conf.s.detrig_ratio, (double)conf.s.mmi_slow, (double)conf.s.mmi_stop, conf.s.spike_veto, conf.s.glitch_veto,
           slist, g_nas ? alist : "-");

    uint64_t next_tick = qs_now_ns() + TICK_NS, next_stat = qs_now_ns() + 10 * QS_NS_PER_S;
    int sel_fail = 0;
    while (!g_stop) {
        fd_set rfds;
        FD_ZERO(&rfds);
        int maxfd = -1;
        for (int i = 0; i < g_nst; i++)
            if (g_st[i].fd >= 0) { FD_SET(g_st[i].fd, &rfds); if (g_st[i].fd > maxfd) maxfd = g_st[i].fd; }
        struct timeval tv = { 0, (long)(TICK_NS / 1000) };
        int n = select(maxfd + 1, &rfds, NULL, NULL, &tv);
        if (n == -1 && errno != EINTR) {
            /* A failing pass does no read/tick work: it refreshes the progress stamp only when it
             * dropped a bad fd, and never after SELECT_FAIL_MAX failures in a row, so a select()
             * that keeps failing withholds the heartbeat (the assets' watchdogs trip). */
            int e = errno;
            sel_fail++;
            log_text("detector: select: %s (failure %d in a row); probing station fds", strerror(e), sel_fail);
            int lost = probe_stations(qs_now_ns());
            if (lost && sel_fail < SELECT_FAIL_MAX) atomic_store(&g_progress, qs_now_ns());
            if (!lost) {                              /* nothing identifiably bad: back off one tick */
                struct timespec ts = { 0, (long)TICK_NS };
                nanosleep(&ts, NULL);
            }
            continue;
        }
        sel_fail = 0;
        uint64_t pass = qs_now_ns();
        atomic_store(&g_progress, pass);   /* a real pass: timeout, data, or EINTR */
        if (maxfd >= 0) atomic_store(&g_open_seen, pass);   /* some station is open */
        if (n > 0)
            for (int i = 0; i < g_nst; i++)
                if (g_st[i].fd >= 0 && FD_ISSET(g_st[i].fd, &rfds)) read_station(i);
        now_m = qs_now_ns();
        if (now_m >= next_tick) {          /* live mode has no replayer TICK: tick ourselves */
            next_tick = now_m + TICK_NS;
            logged_t log[LOG_MAX];
            pthread_mutex_lock(&g_mu);
            qs_det_tick(&g_det, qs_wall_ns(), now_m);
            int k = dispatch(log);
            pthread_mutex_unlock(&g_mu);
            log_msgs(log, k);
            for (int i = 0; i < g_nst; i++)
                if (g_st[i].fd < 0 && now_m >= g_st[i].retry_mono) open_station(i, now_m);
        }
        if (g_verbose && now_m >= next_stat) {
            next_stat = now_m + 10 * QS_NS_PER_S;
            log_text("detector: stats level=%d hb_sent=%u hb_late=%u hb_withheld=%u pulse_fail=%u statusd_dropped=%u",
                     atomic_load(&g_level), atomic_load(&g_hb_sent), atomic_load(&g_hb_late),
                     atomic_load(&g_hb_withheld), atomic_load(&g_pulse_fail), qs_link_dropped(g_statusd));
        }
    }
    pthread_mutex_lock(&g_mu);
    log_text("detector: exit events=%u decisions=%u esc_accepted=%u esc_rejected=%u spike_vetoes=%u glitch_vetoes=%u hb_sent=%u"
             " hb_late=%u hb_withheld=%u pulse_fail=%u pulse_dropped=%u tick_gone=%u statusd_dropped=%u outq_dropped=%u log_dropped=%u",
             g_det.events, g_det.decisions, g_det.esc_accepted, g_det.esc_rejected, g_det.vetoes, g_det.glitch_vetoes,
             atomic_load(&g_hb_sent), atomic_load(&g_hb_late), atomic_load(&g_hb_withheld), atomic_load(&g_pulse_fail),
             atomic_load(&g_pulse_dropped), atomic_load(&g_tick_gone), qs_link_dropped(g_statusd), g_det.q_dropped, atomic_load(&g_log_dropped));
    pthread_mutex_unlock(&g_mu);
    atomic_store(&g_log_final, 1);         /* the log thread writes the rest and stops */
    for (int i = 0; i < 50 && !atomic_load(&g_log_done); i++) {
        struct timespec ts = { 0, 10000000L };
        nanosleep(&ts, NULL);
    }
    qs_link_flush(g_statusd, 300);
    return 0;
}
