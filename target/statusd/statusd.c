/* statusd: the only network-facing QuakeStop process (QNX 8.0). Collects binary status from every
 * process on qs/statusd and serves the console's bridge one JSON object per line over TCP, with an
 * authenticated, allow-listed command channel (docs/statusd-protocol.md). Every decision about
 * lines, events, budgets and commands is made by the portable core (statusd/{json,cmd,state}.c,
 * host-tested in statusd/tests/); this file is QNX glue only.
 *
 *   statusd [-p 30] [-u service_uid] [-g service_gid] [-r writer_uid] [-P 5544] [-b 0.0.0.0] [-e /data/quakestop/qs.env]
 *           [-l /data/quakestop/line.conf] [-c /data/quakestop/run/settings.conf]
 *           [-C /data/quakestop/corpus] [-v]
 *
 * Start-up refuses to run (exit 1) when QS_TOKEN (from -e, a KEY=VALUE file) is missing, shorter
 * than 32 or longer than 256 bytes, has whitespace, control characters, '"' or '\\', or equals the
 * .env.example value (qs_token_ok); the token is never printed. line.conf must parse (hello.line,
 * hello.assets). settings.conf: the detector's file, read like the detector does (qs_det_conf_read:
 * regular single-link file, no symlink); missing or invalid -> the detector's defaults.
 * Seismic stations: settings.conf stations= if present, else /dev/qs/station/ sorted by name (the
 * detector's rule, so QS_ST_TRIGGER indices match); rescanned at every replay start.
 *
 * Threads (SCHED_FIFO, below every decision-path process; one PTHREAD_PRIO_INHERIT mutex guards the
 * core, a second one the client output rings; lock order core -> net):
 *  - main / channel (-p, 30): ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT) +
 *    name_attach("qs/statusd"), MsgReceive into a QS_ST_MSG_MAX buffer. Status messages are
 *    MsgReply'd EOK first (senders use qs_link with a 200 ms bound: they never wait on the network),
 *    then dispatched to the core. Senders (ConnectClientInfo; a non-root euid cached per connection; rules in
 *    common/qs_senders.h): a connection must come from root or a QuakeStop uid (writer -r, service
 *    -u, detector 1003, station 1004, assets 1010-1029, forecaster 1007), else EPERM; then each message type
 *    only from its producer (DECISION / TRIGGER / DETNOTE detector, ASSET an asset uid, HEALTH station,
 *    FORECAST forecaster, REPLAY writer; PROCESS / DRILL / BUDGET root, i.e. the supervisor; root may
 *    send any), else EPERM. QS_ST_CMD (qsctl, run as root): root only (E_AUTH otherwise), validated
 *    by cmd.c, replied by the worker once run. A 10 Hz
 *    CLOCK_MONOTONIC timer pulse (side channel) emits the `state` line.
 *  - network (-p): poll() over the listen socket, a wake pipe and <= 4 clients. Non-blocking
 *    sockets; per-client 512 KB output ring (holds the whole connect burst): a client that cannot
 *    keep up is dropped, never waited for. Input lines capped while reading: 300 bytes before auth,
 *    16 KB after (E_SIZE + close). Authentication (security gate 1, M2; docs/statusd-protocol.md):
 *    statusd sends {"challenge":<16 bytes of /dev/urandom as 32 hex>,"boot_id":...}; the client
 *    answers with HMAC-SHA-256(token, "qs-c|" challenge "|" boot_id) and its cnonce within 2 s;
 *    statusd checks it in constant time and replies ok with its own proof, HMAC(token, "qs-s|"
 *    challenge "|" cnonce "|" boot_id). The token never crosses the socket; a challenge answers once.
 *    A wrong answer's E_AUTH comes 1 s late, then the close (L1, N2: that connection only; no
 *    per-address state, all host traffic arrives from 10.0.2.2). Each pass reads clients before accepting. With every slot taken, a new
 *    connection evicts the oldest unauthenticated client that has had a read pass and is >= 250 ms
 *    old (qs_admit); if there is none it gets a reply E_BUSY line and is closed. Nothing but the
 *    challenge, that E_BUSY line and the auth reply is sent before a successful auth.
 *  - worker (-p): runs validated commands, one at a time (queue of 8; full -> E_BUSY): replay /
 *    drill / stop are forwarded to qs/supervisor as qs_sup_cmd_t (MsgSend bounded by TimerTimeout
 *    500 ms; absent or timed out -> E_BUSY "no supervisor"); a replay first sends QS_PC_RESET 0 to
 *    every asset of line.conf; reset sends QS_PC_RESET 0 to every asset (`reset force` is refused
 *    with E_ARG "force reset is target-local (qsctl)", from TCP and from qsctl alike; a refused reset
 *    shows only in the assets' next status: unchanged); settings writes settings.conf atomically
 *    (tmp + fsync + rename), pulses qs/detector QS_PC_SETTINGS with the new rev, and the `settings`
 *    line follows the detector's QS_DN_SETTINGS note.
 *  - wave (18): an extra low-priority reader of /dev/qs/station/<id> (O_NONBLOCK, poll): 100 -> 50 Hz
 *    Z decimation and the station's STA/LTA ratio with the active settings, one `wave` line per
 *    100 ms packet. It never writes to a station or blocks the detector (station_rm gives every
 *    reader its own cursor).
 * Privileges: the socket is bound, the name attached, the threads created and every file needed at
 * start read as root; then qs_drop_root (common/qs_priv.h): the non-root domain keeps only
 * PROCMGR_AID_CONNECTION (name_open of channels owned by other uids; all else denied and locked),
 * supplementary groups dropped, setgid(service gid, -g, default 1002), setuid(service uid, -u,
 * default 1002; -u 0 is refused: it never runs as root), every root ability denied and locked. After the drop it still reads /dev/qs/station/<id>
 * (0640, group 1002), corpus/<id>/event.conf (world-readable, deployed by root) and writes QS_RUN_DIR
 * (owned by the service uid:gid); qs.env (0600 root), line.conf and the boot id were read before. The service uid must be the -u of the
 * detector (SETTINGS) and the asset controllers (RESET): they accept those pulses only from root or
 * that uid; it owns QS_RUN_DIR (/data/quakestop/run, settings.conf).
 * Exit: 0 on SIGINT/SIGTERM, 1 on a setup error. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <grp.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/socket.h>
#include <sys/stat.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_link.h"
#include "qs_priv.h"
#include "qs_senders.h"
#include "json.h"
#include "cmd.h"
#include "qs_sha256.h"
#include "sup_core.h"
#include "qs_trust.h"
#include "state.h"

#define MAX_CLIENTS     4
/* per-client output ring: the whole connect burst (hello, settings, 32 ring events, processes;
 * QS_SD_CONNECT_MAX ~430 KB worst case) plus room for live lines arriving meanwhile */
#define OUT_RING        (512 * 1024)
_Static_assert(OUT_RING >= QS_SD_CONNECT_MAX + 64 * 1024, "OUT_RING must hold the connect burst");
#define SUP_TIMEOUT_NS  500000000ull
#define TICK_NS         100000000ull
#define WAVE_PRIO       18               /* display only: below the forecaster, above the hog */
#define SVC_UID_DEFAULT 1002
#define WRITER_UID_DEFAULT 1001
#define SVC_GID_DEFAULT 1002
#define JOBQ            8

static int g_verbose, g_prio = 30;
static long g_svc_uid = SVC_UID_DEFAULT;
static long g_writer_uid = WRITER_UID_DEFAULT;
static long g_svc_gid = SVC_GID_DEFAULT;        /* -g: the service gid (owner group of QS_RUN_DIR) */   /* -r: the replayer's uid (QS_ST_REPLAY sender) */
static const char *g_conf = QS_SETTINGS_CONF_DEFAULT;
static const char *g_corpus = "/data/quakestop/corpus";
/* M4 residue (run 2): the asset ids in procs.conf order: uid 1010 + k may only report g_aorder[k] */
#define AORDER_MAX 20
static char g_aorder[AORDER_MAX][QS_ASSET_ID_MAX];
static const char *g_aorder_p[AORDER_MAX];
static int g_naorder;
static uint32_t g_asset_mismatch;

static int read_file(const char *path, char *buf, size_t cap);
static qs_uids_t g_uids;     /* (defined below; who may send what) */

/* The asset uid -> id binding (security gate 1, M4; run 3, L-d): procs.conf parsed by the supervisor's
 * own parser (sup_core.c qs_sup_conf_parse: the table the supervisor spawns from), checked against
 * line.conf: the same asset ids in the same order, and asset k running as -U 1010 + k. Anything else:
 * statusd does not start (why in *why). */
static int load_asset_order(const char *path, const qs_line_t *line, char *text, size_t cap, char *why, size_t wcap)
{
    static qs_sup_conf_t c;
    char err[160];
    const char *tw = NULL;
    /* the supervisor's own checks and size limit (common/qs_trust.c): root-owned, not g/o-writable,
     * no symlink, the same file after the open, at most QS_CONF_FILE_MAX bytes */
    if (qs_trusted_read(path, text, cap, &tw) < 0) { snprintf(why, wcap, "%s: %s", path, tw ? tw : "unreadable"); return -1; }
    if (qs_sup_conf_parse(text, &c, err, sizeof err) != 0) { snprintf(why, wcap, "%s: %s", path, err); return -1; }
    const char *ids[AORDER_MAX];
    long uids[AORDER_MAX];
    int n = qs_sup_conf_assets(&c, ids, uids, AORDER_MAX);
    if (n != line->n_as) { snprintf(why, wcap, "%s has %d assets, line.conf %d", path, n, line->n_as); return -1; }
    for (int k = 0; k < n; k++) {
        if (strcmp(ids[k], line->as[k].id)) {
            snprintf(why, wcap, "asset %d is %s in %s but %s in line.conf", k + 1, ids[k], path, line->as[k].id);
            return -1;
        }
        if (uids[k] != g_uids.asset_lo + k) {
            snprintf(why, wcap, "asset %s runs as -U %ld in %s, not %ld", ids[k], uids[k], path, g_uids.asset_lo + k);
            return -1;
        }
        snprintf(g_aorder[k], sizeof g_aorder[k], "%s", ids[k]);
        g_aorder_p[k] = g_aorder[k];
    }
    g_naorder = n;
    return 0;
}
static char g_token[QS_TOKEN_MAX + 1];
static volatile sig_atomic_t g_stop;

static qs_sd_t g_sd;                       /* ~0.5 MB: static */
static pthread_mutex_t g_core, g_net, g_parse;
static qs_det_conf_t g_conf_base;          /* settings.conf at start: mode / stations / assets kept on rewrite */
static int g_wake[2] = { -1, -1 };
static atomic_int g_wave_rescan;
#define SUPLINK_PRIO       QS_TELEMETRY_PRIO
#define SUPLINK_TIMEOUT_MS 200
static qs_link_t *g_suplink;              /* status copies to qs/supervisor (NULL: none) */
static atomic_int g_ready;                 /* set after the uid drop: the worker runs nothing before */

/* worker, network and wave threads start before the uid drop (SCHED_FIFO) but do nothing until it */
static void wait_ready(void)
{
    while (!atomic_load(&g_ready) && !g_stop) { struct timespec ts = { 0, 10000000L }; nanosleep(&ts, NULL); }
}

static void logf_(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void logf_(const char *fmt, ...)
{
    char b[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(b, sizeof b, fmt, ap);
    va_end(ap);
    fprintf(stdout, "%s\n", b);
    fflush(stdout);
}

static int init_pi_mutex(pthread_mutex_t *m)
{
    pthread_mutexattr_t a;
    if (pthread_mutexattr_init(&a) != EOK) return -1;
    int r = pthread_mutexattr_setprotocol(&a, PTHREAD_PRIO_INHERIT);
    if (r == EOK) r = pthread_mutex_init(m, &a);
    pthread_mutexattr_destroy(&a);
    return r == EOK ? 0 : -1;
}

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

/* Reads a small file into buf (NUL-terminated). -1 if missing, unreadable or larger than cap-1. */
static int read_file(const char *path, char *buf, size_t cap)
{
    int fd = open(path, O_RDONLY);
    if (fd == -1) return -1;
    size_t n = 0;
    for (;;) {
        if (n + 1 >= cap) { close(fd); errno = EFBIG; return -1; }
        ssize_t r = read(fd, buf + n, cap - 1 - n);
        if (r < 0) { if (errno == EINTR) continue; close(fd); return -1; }
        if (r == 0) break;
        n += (size_t)r;
    }
    close(fd);
    buf[n] = 0;
    return (int)n;
}

/* ================================================================== clients */
typedef struct {
    int      used, fd, authed, dead, close_after;
    uint32_t gen;
    uint64_t penalty_until;           /* a wrong auth answer: its E_AUTH waits until then, then close (N2) */
    uint64_t since;                   /* accept time (monotonic): eviction order */
    int      polled;                  /* had a read pass since accept (qs_admit) */
    qs_sess_t sess;
    qs_lineacc_t acc;
    size_t   head, len;               /* output ring */
    char     out[OUT_RING];
} client_t;
static client_t g_cl[MAX_CLIENTS];
static int g_urandom = -1;            /* /dev/urandom, opened at start: the challenges */

static void wake(void)
{
    char c = 1;
    if (g_wake[1] >= 0) (void)!write(g_wake[1], &c, 1);   /* non-blocking: a full pipe already wakes */
}

/* append under g_net */
static void ring_put(client_t *c, const char *l, size_t n)
{
    if (!c->used || c->dead) return;
    if (c->len + n > OUT_RING) { c->dead = 1; return; }   /* slow client: dropped, never waited for */
    size_t tail = (c->head + c->len) % OUT_RING, first = OUT_RING - tail < n ? OUT_RING - tail : n;
    memcpy(c->out + tail, l, first);
    memcpy(c->out, l + first, n - first);
    c->len += n;
}

/* core emit callback (called with g_core held): every authenticated client */
static void emit_broadcast(void *ctx, const char *l, size_t n)
{
    (void)ctx;
    pthread_mutex_lock(&g_net);
    for (int i = 0; i < MAX_CLIENTS; i++) if (g_cl[i].used && g_cl[i].authed) ring_put(&g_cl[i], l, n);
    pthread_mutex_unlock(&g_net);
    wake();
}

typedef struct { int idx; uint32_t gen; } cref_t;
static void emit_one(void *ctx, const char *l, size_t n)
{
    const cref_t *r = ctx;
    pthread_mutex_lock(&g_net);
    client_t *c = &g_cl[r->idx];
    if (c->used && c->gen == r->gen) ring_put(c, l, n);
    pthread_mutex_unlock(&g_net);
    wake();
}

/* a reply line to one client (takes g_core for the seq) */
static void reply_client(int idx, uint32_t gen, int err, const char *detail, const char *req)
{
    char b[512];
    pthread_mutex_lock(&g_core);
    int n = qs_sd_reply(&g_sd, qs_wall_ns(), err, detail, req, b, sizeof b);
    if (n > 0) { cref_t r = { idx, gen }; emit_one(&r, b, (size_t)n); }
    pthread_mutex_unlock(&g_core);
}

/* ================================================================== worker */
typedef struct {
    int      local;          /* 1: qsctl (rcvid), 0: TCP client (idx, gen); 2: rewrite settings.conf */
    int      idx;
    uint32_t gen;
    rcvid_t  rcvid;
    qs_cmd_t cmd;
} job_t;
static job_t g_jobs[JOBQ];
static int g_jhead, g_jlen;
static pthread_mutex_t g_jm = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_jc = PTHREAD_COND_INITIALIZER;

static int job_push(const job_t *j)
{
    pthread_mutex_lock(&g_jm);
    int ok = g_jlen < JOBQ;
    if (ok) {
        g_jobs[(g_jhead + g_jlen) % JOBQ] = *j;
        g_jlen++;
        pthread_cond_signal(&g_jc);
    }
    pthread_mutex_unlock(&g_jm);
    return ok ? 0 : -1;
}

static int g_sup = -1, g_det = -1, g_asset_coid[QS_SD_MAX_AS];
static uint32_t g_sup_req;

static void closecoid(int *c) { if (*c >= 0) { name_close(*c); *c = -1; } }

/* forward to the supervisor: QS_E_* and detail */
static int sup_send(int op, const char *arg, char *detail, size_t dcap)
{
    detail[0] = 0;
    if (g_sup < 0) g_sup = name_open(QS_CH_SUPERVISOR, 0);
    if (g_sup < 0) { snprintf(detail, dcap, "no supervisor"); return QS_E_BUSY; }
    qs_sup_cmd_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_SUP_CMD;
    m.op = (uint16_t)op;
    m.req = ++g_sup_req;
    m.t_ns = qs_wall_ns();
    snprintf(m.arg, sizeof m.arg, "%s", arg ? arg : "");
    qs_sup_reply_t r;
    memset(&r, 0, sizeof r);
    uint64_t to = SUP_TIMEOUT_NS;
    TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &to, NULL);
    if (MsgSend(g_sup, &m, sizeof m, &r, sizeof r) == -1) {
        int e = errno;
        closecoid(&g_sup);
        snprintf(detail, dcap, "no supervisor (%s)", e == ETIMEDOUT ? "timeout" : strerror(e));
        return QS_E_BUSY;
    }
    r.detail[sizeof r.detail - 1] = 0;
    for (char *p = r.detail; *p; p++) if (*p < 0x20 || *p > 0x7e) *p = '?';
    snprintf(detail, dcap, "%s", r.detail);
    switch (r.status) {
    case QS_SUP_OK: return QS_E_OK;
    case QS_SUP_BADARG: return QS_E_ARG;
    case QS_SUP_BUSY: return QS_E_BUSY;
    default: if (!detail[0]) snprintf(detail, dcap, "supervisor failed"); return QS_E_BUSY;
    }
}

/* QS_PC_RESET value to every asset of line.conf; returns how many were reached */
static int reset_assets(int value)
{
    int ok = 0;
    for (int i = 0; i < g_sd.line.n_as; i++) {          /* g_sd.line is immutable after start */
        char name[64];
        snprintf(name, sizeof name, "%s%s", QS_CH_ASSET_PREFIX, g_sd.line.as[i].id);
        for (int attempt = 0; attempt < 2; attempt++) {
            if (g_asset_coid[i] < 0) g_asset_coid[i] = name_open(name, 0);
            if (g_asset_coid[i] < 0) break;
            if (MsgSendPulse(g_asset_coid[i], -1, QS_PC_RESET, value) == 0) { ok++; break; }
            closecoid(&g_asset_coid[i]);                 /* restarted asset: reopen once */
        }
    }
    return ok;
}

static int detector_pulse(int code, int value)
{
    for (int attempt = 0; attempt < 2; attempt++) {
        if (g_det < 0) g_det = name_open(QS_CH_DETECTOR, 0);
        if (g_det < 0) return -1;
        if (MsgSendPulse(g_det, -1, code, value) == 0) return 0;
        closecoid(&g_det);
    }
    return -1;
}

/* settings.conf atomically: tmp in the same directory, fsync, rename, fsync the directory */
static int write_conf(const qs_det_settings_t *s, uint32_t rev, char *why, size_t wcap)
{
    qs_det_conf_t c = g_conf_base;
    c.s = *s;
    char text[4096], tmp[512];
    int n = qs_settings_conf_format(&c, rev, text, sizeof text);
    if (n < 0) { snprintf(why, wcap, "settings.conf too large"); return -1; }
    snprintf(tmp, sizeof tmp, "%s.tmp", g_conf);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0640);   /* group 1002: the detector and the forecaster read it */
    if (fd == -1) { snprintf(why, wcap, "cannot write settings.conf (%s)", strerror(errno)); return -1; }
    /* 0640 exactly, whatever the umask (which only removes bits) or an older tmp file's mode */
    if (fchmod(fd, 0640) == -1) {
        snprintf(why, wcap, "cannot chmod settings.conf (%s)", strerror(errno));
        close(fd);
        unlink(tmp);
        return -1;
    }
    ssize_t w = write(fd, text, (size_t)n);
    int bad = w != n || fsync(fd) == -1;
    int e = errno;
    if (close(fd) == -1) bad = 1;
    if (bad || rename(tmp, g_conf) == -1) {
        if (!bad) e = errno;
        unlink(tmp);
        snprintf(why, wcap, "cannot write settings.conf (%s)", strerror(e));
        return -1;
    }
    char dir[512];
    snprintf(dir, sizeof dir, "%s", g_conf);
    char *sl = strrchr(dir, '/');
    if (sl) {
        *(sl == dir ? sl + 1 : sl) = 0;
        int dfd = open(dir, O_RDONLY);
        if (dfd >= 0) { fsync(dfd); close(dfd); }
    }
    return 0;
}

static int run_settings(const qs_cmd_t *cmd, char *detail, size_t dcap)
{
    qs_det_settings_t out;
    const char *why = NULL;
    pthread_mutex_lock(&g_core);
    int e = qs_sd_settings_prepare(&g_sd, &cmd->set, &out, &why);
    uint32_t rev = g_sd.rev_counter + 1;                /* only this thread commits */
    pthread_mutex_unlock(&g_core);
    if (e != QS_E_OK) { snprintf(detail, dcap, "%s", why ? why : ""); return e; }
    out.rev = rev;
    if (write_conf(&out, rev, detail, dcap) != 0) return QS_E_BUSY;
    int reached = detector_pulse(QS_PC_SETTINGS, (int)rev) == 0;
    pthread_mutex_lock(&g_core);
    qs_sd_settings_commit(&g_sd, &out, reached, qs_wall_ns());
    pthread_mutex_unlock(&g_core);
    logf_("statusd: settings rev=%u written=%s detector=%s", (unsigned)rev, g_conf, reached ? "pulsed" : "absent");
    if (!reached) snprintf(detail, dcap, "detector not running: applied at its start");
    return QS_E_OK;
}

static int run_cmd(const qs_cmd_t *cmd, char *detail, size_t dcap)
{
    detail[0] = 0;
    if (cmd->op != QS_SC_STOP) {
        pthread_mutex_lock(&g_core);
        int busy = qs_sd_busy(&g_sd);
        pthread_mutex_unlock(&g_core);
        if (busy) { snprintf(detail, dcap, "a replay or drill is running"); return QS_E_BUSY; }
    }
    switch (cmd->op) {
    case QS_SC_REPLAY: {
        int n = reset_assets(0);                          /* refused by an asset while an event is active */
        logf_("statusd: replay %s: QS_PC_RESET sent to %d/%d assets", cmd->arg, n, g_sd.line.n_as);
        return sup_send(QS_SUP_REPLAY, cmd->arg, detail, dcap);
    }
    case QS_SC_DRILL: return sup_send(QS_SUP_DRILL, cmd->arg, detail, dcap);
    case QS_SC_STOP: return sup_send(QS_SUP_STOP, "", detail, dcap);
    case QS_SC_RESET: {
        /* H2a: statusd never sends a forced reset (the assets take it from root only); qsctl sends it
         * itself, as root, without statusd */
        if (cmd->force) { snprintf(detail, dcap, "%s", QS_FORCE_RESET_DETAIL); return QS_E_ARG; }
        int n = reset_assets(0);
        logf_("statusd: reset: QS_PC_RESET 0 sent to %d/%d assets", n, g_sd.line.n_as);
        if (n == 0 && g_sd.line.n_as > 0) { snprintf(detail, dcap, "no asset reachable"); return QS_E_BUSY; }
        if (n < g_sd.line.n_as) snprintf(detail, dcap, "sent to %d of %d assets", n, g_sd.line.n_as);
        return QS_E_OK;
    }
    case QS_SC_SETTINGS: return run_settings(cmd, detail, dcap);
    }
    return QS_E_CMD;
}

static void *worker_thread(void *arg)
{
    (void)arg;
    for (int i = 0; i < QS_SD_MAX_AS; i++) g_asset_coid[i] = -1;
    wait_ready();
    for (;;) {
        pthread_mutex_lock(&g_jm);
        while (g_jlen == 0) pthread_cond_wait(&g_jc, &g_jm);
        job_t j = g_jobs[g_jhead];
        g_jhead = (g_jhead + 1) % JOBQ;
        g_jlen--;
        pthread_mutex_unlock(&g_jm);
        if (j.local == 2) {                                /* the detector refused a reload: restore the file */
            pthread_mutex_lock(&g_core);
            qs_det_settings_t s = g_sd.set;
            uint32_t rev = g_sd.settings_rev;
            pthread_mutex_unlock(&g_core);
            char why[96];
            if (write_conf(&s, rev, why, sizeof why) != 0) logf_("statusd: restore settings.conf failed: %s", why);
            else logf_("statusd: settings.conf restored to rev %u after a rejected reload", (unsigned)rev);
            continue;
        }
        char detail[64];
        int e = run_cmd(&j.cmd, detail, sizeof detail);
        if (g_verbose || e != QS_E_OK)
            logf_("statusd: cmd %s%s%s -> %s%s%s", qs_sc_name(j.cmd.op), j.cmd.arg[0] ? " " : "", j.cmd.arg,
                  e == QS_E_OK ? "ok" : qs_err_name(e), detail[0] ? " " : "", detail);
        if (j.local) {
            qs_st_cmd_reply_t r;
            memset(&r, 0, sizeof r);
            r.ok = e == QS_E_OK;
            if (e != QS_E_OK) snprintf(r.error, sizeof r.error, "%s", qs_err_name(e));
            snprintf(r.detail, sizeof r.detail, "%s", detail);
            MsgReply(j.rcvid, EOK, &r, sizeof r);
        } else reply_client(j.idx, j.gen, e, detail, j.cmd.has_req ? j.cmd.req : NULL);
    }
    return NULL;
}

/* ================================================================== network thread */
static int g_lfd = -1;

/* under g_net: frees the slot (a pending partial line, maybe a token, is wiped). 1 if it was in use */
static int slot_free_locked(client_t *c)
{
    if (!c->used) return 0;
    close(c->fd);
    c->used = 0;
    c->authed = 0;
    c->gen++;
    c->len = c->head = 0;
    qs_wipe(c->acc.buf, c->acc.len);
    c->acc.len = 0;
    qs_wipe(&c->sess, sizeof c->sess);
    c->penalty_until = 0;
    return 1;
}

static void client_close(int i, const char *why)
{
    pthread_mutex_lock(&g_net);
    int was = slot_free_locked(&g_cl[i]);
    pthread_mutex_unlock(&g_net);
    if (was && (g_verbose || (why && strcmp(why, "eof")))) logf_("statusd: client %d closed (%s)", i, why ? why : "");
}

typedef struct { int idx; } linectx_t;

static int on_client_line(void *ctx, const char *line, size_t len)
{
    int idx = ((linectx_t *)ctx)->idx;
    client_t *c = &g_cl[idx];
    qs_sess_out_t o;
    pthread_mutex_lock(&g_parse);
    qs_sess_line(&c->sess, line, len, g_token, &o);
    pthread_mutex_unlock(&g_parse);
    uint32_t gen = c->gen;
    if (o.reply_ok) {
        /* reply (with the server_proof), hello, settings, ring, processes: all under the core lock,
         * then authed, so no broadcast line can come before them */
        char b[384];
        uint64_t now = qs_wall_ns();
        cref_t r = { idx, gen };
        pthread_mutex_lock(&g_core);
        int n = qs_sd_reply_proof(&g_sd, now, QS_E_OK, NULL, NULL, o.proof, b, sizeof b);
        qs_wipe(o.proof, sizeof o.proof);
        if (n > 0) emit_one(&r, b, (size_t)n);
        qs_sd_connect(&g_sd, now, emit_one, &r);
        pthread_mutex_lock(&g_net);
        c->authed = 1;
        pthread_mutex_unlock(&g_net);
        qs_lineacc_set_max(&c->acc, QS_LINE_MAX);          /* 16 KB lines from here on */
        pthread_mutex_unlock(&g_core);
        logf_("statusd: client %d authenticated", idx);
        return 0;
    }
    if (o.has_cmd) {
        job_t j;
        memset(&j, 0, sizeof j);
        j.idx = idx;
        j.gen = gen;
        j.cmd = o.cmd;
        if (job_push(&j) != 0) reply_client(idx, gen, QS_E_BUSY, "command queue full", o.cmd.has_req ? o.cmd.req : NULL);
        return 0;
    }
    if (o.close && o.delay_ns && !c->authed) {
        /* a wrong answer (L1, N2): this connection alone waits QS_AUTH_FAIL_DELAY_NS for its E_AUTH,
         * unread, then closes; other connections (the bridge's too) are not held */
        c->penalty_until = qs_now_ns() + o.delay_ns;
        logf_("statusd: client %d failed authentication (E_AUTH in %llu ms, then closed)", idx,
              (unsigned long long)(o.delay_ns / 1000000ull));
        return 1;
    }
    reply_client(idx, gen, o.err, o.detail, o.cmd.has_req ? o.cmd.req : NULL);
    if (o.close) {
        if (o.err == QS_E_AUTH) logf_("statusd: client %d failed authentication", idx);
        c->close_after = 1;
        return 1;
    }
    return 0;
}

static void send_challenge(int i, uint64_t mono);

static void accept_clients(void)
{
    for (int k = 0; k < 8; k++) {
        struct sockaddr_in sa;
        socklen_t sl = sizeof sa;
        int fd = accept(g_lfd, (struct sockaddr *)&sa, &sl);
        if (fd == -1) return;
        int fl = fcntl(fd, F_GETFL);
        fcntl(fd, F_SETFL, fl | O_NONBLOCK);
        int one = 1;
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
        /* admission (cmd.c qs_admit): a free slot; else evict the oldest unauthenticated client that
         * has had a read pass and is >= QS_EVICT_MIN_AGE_NS old; else refuse (E_BUSY). Squatters
         * cannot hold the slots past their 250 ms, and a just-connected bridge is never evicted
         * before its auth line has been read. */
        int evict = 0, evicted = 0;
        uint64_t mono = qs_now_ns();
        qs_slot_t slots[MAX_CLIENTS];
        pthread_mutex_lock(&g_net);
        for (int i = 0; i < MAX_CLIENTS; i++) {
            slots[i].used = g_cl[i].used;
            slots[i].authed = g_cl[i].authed;
            slots[i].since_ns = g_cl[i].since;
            slots[i].polled = g_cl[i].polled;
        }
        int slot = qs_admit(slots, MAX_CLIENTS, mono, &evict);
        if (slot >= 0) {
            client_t *c = &g_cl[slot];
            if (evict) evicted = slot_free_locked(c);
            c->used = 1;
            c->fd = fd;
            c->authed = c->dead = c->close_after = 0;
            c->head = c->len = 0;
            c->since = mono;
            c->polled = 0;
            c->penalty_until = 0;
            memset(&c->sess, 0, sizeof c->sess);
            c->sess.st = QS_SS_AUTH;
            c->sess.deadline = UINT64_MAX;     /* set when the challenge goes out (send_challenge) */
            qs_lineacc_init(&c->acc);
            qs_lineacc_set_max(&c->acc, QS_PREAUTH_LINE_MAX);   /* 300 bytes until authenticated */
        }
        pthread_mutex_unlock(&g_net);
        if (evicted) logf_("statusd: client %d evicted (not authenticated) for a new connection", slot);
        char ip[INET_ADDRSTRLEN] = "?";
        inet_ntop(AF_INET, &sa.sin_addr, ip, sizeof ip);
        if (slot < 0) {                     /* 4 authenticated or protected clients: E_BUSY, closed */
            char b[256];
            pthread_mutex_lock(&g_core);
            int n = qs_sd_reply(&g_sd, qs_wall_ns(), QS_E_BUSY, "too many clients", NULL, b, sizeof b);
            pthread_mutex_unlock(&g_core);
            if (n > 0) (void)!send(fd, b, (size_t)n, MSG_NOSIGNAL);
            close(fd);
            logf_("statusd: refused client from %s (4 clients, none evictable)", ip);
            continue;
        }
        logf_("statusd: client %d connected from %s", slot, ip);
        send_challenge(slot, mono);
    }
}

/* The challenge, right at accept: 16 bytes from /dev/urandom, as 32 hex, single-use (cmd.c qs_sess_*).
 * No randomness: the connection is closed (never a guessable one). */
static void send_challenge(int i, uint64_t mono)
{
    client_t *c = &g_cl[i];
    if (!c->used) return;
    uint8_t rnd[QS_CHALLENGE_HEX / 2];
    char hex[QS_CHALLENGE_HEX + 1], line[128];
    if (g_urandom < 0 || read(g_urandom, rnd, sizeof rnd) != (ssize_t)sizeof rnd) {
        logf_("statusd: client %d: no challenge (/dev/urandom: %s): closing", i, strerror(errno));
        client_close(i, "no randomness");
        return;
    }
    qs_hex(rnd, sizeof rnd, hex);
    qs_wipe(rnd, sizeof rnd);
    pthread_mutex_lock(&g_net);
    qs_sess_init(&c->sess, hex, g_sd.boot_id, mono);
    int n = qs_sess_challenge_line(&c->sess, line, sizeof line);
    if (n > 0) ring_put(c, line, (size_t)n);
    pthread_mutex_unlock(&g_net);
    qs_wipe(hex, sizeof hex);
}

/* send what fits; 0 ok, -1 to close */
static int flush_client(client_t *c)
{
    for (;;) {
        pthread_mutex_lock(&g_net);
        size_t n = c->len, first = OUT_RING - c->head < n ? OUT_RING - c->head : n;
        pthread_mutex_unlock(&g_net);
        if (n == 0) return 0;
        ssize_t w = send(c->fd, c->out + c->head, first, MSG_NOSIGNAL);
        if (w < 0) return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ? 0 : -1;
        pthread_mutex_lock(&g_net);
        c->head = (c->head + (size_t)w) % OUT_RING;
        c->len -= (size_t)w;
        pthread_mutex_unlock(&g_net);
        if ((size_t)w < first) return 0;
    }
}

static void *net_thread(void *arg)
{
    (void)arg;
    static char rb[4096];
    wait_ready();                     /* nothing is accepted or read before the privilege drop */
    while (!g_stop) {
        struct pollfd pf[2 + MAX_CLIENTS];
        int map[2 + MAX_CLIENTS], np = 0;
        uint32_t gens[2 + MAX_CLIENTS] = { 0 };
        pf[np].fd = g_lfd; pf[np].events = POLLIN; map[np++] = -1;
        pf[np].fd = g_wake[0]; pf[np].events = POLLIN; map[np++] = -2;
        pthread_mutex_lock(&g_net);
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (!g_cl[i].used) continue;
            pf[np].fd = g_cl[i].fd;
            /* a client serving its failed-auth delay is not read */
            pf[np].events = (short)((g_cl[i].close_after || g_cl[i].penalty_until ? 0 : POLLIN) | (g_cl[i].len ? POLLOUT : 0));
            gens[np] = g_cl[i].gen;
            map[np++] = i;
        }
        pthread_mutex_unlock(&g_net);
        if (poll(pf, (nfds_t)np, 100) < 0 && errno != EINTR) {
            logf_("statusd: poll: %s", strerror(errno));
            struct timespec ts = { 0, 100000000L };
            nanosleep(&ts, NULL);
            continue;
        }
        uint64_t mono = qs_now_ns();
        /* clients first, accepts last: a client's auth line already in its socket is read before a
         * new connection can be weighed against it (qs_admit: evictable only after a read pass) */
        int want_accept = 0;
        for (int k = 0; k < np; k++) {
            short re = pf[k].revents;
            if (map[k] == -1) { want_accept = (re & POLLIN) != 0; continue; }
            if (map[k] == -2) { if (re & POLLIN) while (read(g_wake[0], rb, sizeof rb) > 0) {} continue; }
            int i = map[k];
            client_t *c = &g_cl[i];
            if (!c->used || c->gen != gens[k]) continue;          /* closed earlier in this pass */
            if (re & POLLIN) {
                for (int rounds = 0; rounds < 8 && c->used && !c->close_after; rounds++) {
                    ssize_t r = recv(c->fd, rb, sizeof rb, 0);
                    if (r == 0) { client_close(i, "eof"); break; }
                    if (r < 0) { if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) client_close(i, "recv error"); break; }
                    linectx_t lc = { i };
                    int pre = !c->authed;
                    int f = qs_lineacc_feed(&c->acc, rb, (size_t)r, on_client_line, &lc);
                    qs_wipe(rb, (size_t)r);                       /* may hold a presented token */
                    if (f == QS_E_SIZE) {
                        reply_client(i, c->gen, QS_E_SIZE, NULL, NULL);
                        c->close_after = 1;
                        logf_("statusd: client %d sent a line over %s: closing", i, pre ? "300 bytes before auth" : "16 KB");
                    }
                    if (f) break;
                }
                if (!c->used) continue;
            }
            if (re & (POLLERR | POLLHUP | POLLNVAL)) { client_close(i, "hangup"); continue; }
        }
        pthread_mutex_lock(&g_net);
        for (int k = 2; k < np; k++)          /* every polled client has now had its read pass */
            if (g_cl[map[k]].used && g_cl[map[k]].gen == gens[k]) g_cl[map[k]].polled = 1;
        pthread_mutex_unlock(&g_net);
        if (want_accept) accept_clients();
        /* writes, deadlines, drops */
        for (int i = 0; i < MAX_CLIENTS; i++) {
            client_t *c = &g_cl[i];
            if (!c->used) continue;
            if (c->dead) { client_close(i, "output ring overflow (slow client dropped)"); continue; }
            if (c->penalty_until && mono >= c->penalty_until) {   /* the failed answer's delayed E_AUTH */
                c->penalty_until = 0;
                reply_client(i, c->gen, QS_E_AUTH, NULL, NULL);
                c->close_after = 1;
            }
            if (flush_client(c) < 0) { client_close(i, "send error"); continue; }
            if (!c->authed && !c->close_after && !c->penalty_until && qs_sess_expired(&c->sess, mono)) {
                reply_client(i, c->gen, QS_E_AUTH, "auth timeout", NULL);
                flush_client(c);
                client_close(i, "auth timeout");
                continue;
            }
            pthread_mutex_lock(&g_net);
            int drained = c->len == 0;
            pthread_mutex_unlock(&g_net);
            if (c->close_after && drained) client_close(i, "closed after reply");
        }
    }
    return NULL;
}

/* ================================================================== stations / wave thread */
static int cmp_name(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }

static int station_name_ok(const char *s)
{
    const char *dot = strchr(s, '.');
    if (!dot) return 0;
    size_t a = (size_t)(dot - s), b = strlen(dot + 1);
    if (a < 1 || a > 8 || b < 1 || b > 8) return 0;
    for (const char *p = s; *p; p++)
        if (p != dot && !((*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9'))) return 0;
    return 1;
}

/* the detector's rule: settings.conf stations= else /dev/qs/station/ sorted by name */
static int scan_stations(char st[][QS_DET_NAME_MAX])
{
    if (g_conf_base.n_stations > 0) {
        for (int i = 0; i < g_conf_base.n_stations; i++) snprintf(st[i], QS_DET_NAME_MAX, "%s", g_conf_base.stations[i]);
        return g_conf_base.n_stations;
    }
    int n = 0;
    DIR *d = opendir("/dev/qs/station");
    if (!d) return 0;
    struct dirent *e;
    while ((e = readdir(d)) && n < QS_SD_MAX_ST)
        if (station_name_ok(e->d_name) && strlen(e->d_name) < QS_DET_NAME_MAX) snprintf(st[n++], QS_DET_NAME_MAX, "%s", e->d_name);
    closedir(d);
    qsort(st, (size_t)n, QS_DET_NAME_MAX, cmp_name);
    return n;
}

static void *wave_thread(void *arg)
{
    (void)arg;
    static qs_wave_t wv[QS_SD_MAX_ST];
    static char names[QS_SD_MAX_ST][QS_DET_NAME_MAX];
    int fds[QS_SD_MAX_ST], n = 0;
    uint32_t rev = 0;
    uint64_t next_open = 0;
    for (int i = 0; i < QS_SD_MAX_ST; i++) fds[i] = -1;
    wait_ready();                     /* opens nothing before the privilege drop */
    while (!g_stop) {
        uint64_t mono = qs_now_ns();
        int any = 0;
        for (int i = 0; i < n; i++) any |= fds[i] >= 0;
        if (atomic_exchange(&g_wave_rescan, 0) || (!any && mono >= next_open)) {
            for (int i = 0; i < n; i++) if (fds[i] >= 0) { close(fds[i]); fds[i] = -1; }
            pthread_mutex_lock(&g_core);
            n = g_sd.n_st;
            memcpy(names, g_sd.st_id, sizeof names);
            float sta = g_sd.set.sta_s, lta = g_sd.set.lta_s;
            rev = g_sd.settings_rev;
            pthread_mutex_unlock(&g_core);
            for (int i = 0; i < n; i++) {
                char path[96];
                snprintf(path, sizeof path, "%s%.31s", QS_DEV_STATION_PREFIX, names[i]);
                fds[i] = open(path, O_RDONLY | O_NONBLOCK);
                qs_wave_init(&wv[i], sta, lta);
            }
            next_open = mono + 2 * QS_NS_PER_S;
        }
        pthread_mutex_lock(&g_core);
        if (g_sd.settings_rev != rev) {                   /* retune in place, like the detector */
            rev = g_sd.settings_rev;
            for (int i = 0; i < n; i++) qs_wave_retune(&wv[i], g_sd.set.sta_s, g_sd.set.lta_s);
        }
        pthread_mutex_unlock(&g_core);
        struct pollfd pf[QS_SD_MAX_ST];
        int map[QS_SD_MAX_ST], np = 0;
        for (int i = 0; i < n; i++) if (fds[i] >= 0) { pf[np].fd = fds[i]; pf[np].events = POLLIN; map[np++] = i; }
        if (np == 0) { struct timespec ts = { 0, 200000000L }; nanosleep(&ts, NULL); continue; }
        if (poll(pf, (nfds_t)np, 100) <= 0) continue;
        for (int k = 0; k < np; k++) {
            int i = map[k];
            if (pf[k].revents & (POLLERR | POLLHUP | POLLNVAL)) { close(fds[i]); fds[i] = -1; continue; }
            if (!(pf[k].revents & POLLIN)) continue;
            for (int m = 0; m < 64; m++) {
                qs_pkt_t p;
                ssize_t r = read(fds[i], &p, sizeof p);
                if (r != (ssize_t)sizeof p) {
                    if (r < 0 && errno != EAGAIN && errno != EINTR) { close(fds[i]); fds[i] = -1; }
                    break;
                }
                float z[QS_PKT_MAX];
                uint64_t t0;
                int nz = qs_wave_push(&wv[i], &p, z, QS_PKT_MAX, &t0);
                int64_t link = (int64_t)p.t_arrival_ns - (int64_t)p.t_origin_ns;
                pthread_mutex_lock(&g_core);
                if (i < g_sd.n_st && !strcmp(g_sd.st_id[i], names[i]))
                    qs_sd_wave(&g_sd, qs_wall_ns(), i, t0, z, nz, wv[i].ratio, link >= 0 ? link : -1);
                pthread_mutex_unlock(&g_core);
            }
        }
    }
    return NULL;
}

/* ================================================================== channel (main thread) */
static void on_signal(int s) { (void)s; g_stop = 1; }

/* Senders on qs/statusd (common/qs_senders.h): connection from root or a QuakeStop uid, then each
 * status type from its producer only (root may send any). QS_ST_CMD (qsctl): root only.
 * The euid comes from ConnectClientInfo, checked at every message: that is the enforcement, since QNX
 * 8.0's name_open sends no _IO_CONNECT (KL-10; the _IO_CONNECT check runs only where one is sent); a non-root euid is cached
 * per scoid, a root one is re-read every time (see sender_info). Refused senders get EPERM and are
 * logged once per pid. */
#define SND_CACHE 64
static struct { int used, scoid; uid_t euid; pid_t pid; } g_snd[SND_CACHE];
static pid_t g_refused[16];
static int g_refused_n, g_refused_next;     /* filled entries; next slot to overwrite (ring) */

static int sender_info(int scoid, uid_t *euid, pid_t *pid)
{
    for (int i = 0; i < SND_CACHE; i++)
        if (g_snd[i].used && g_snd[i].scoid == scoid) { *euid = g_snd[i].euid; *pid = g_snd[i].pid; return 0; }
    struct _client_info ci;
    if (ConnectClientInfo(scoid, &ci, 0) == -1) return -1;
    *euid = ci.cred.euid;
    *pid = ci.pid;
    /* qs_euid_cacheable (qs_senders.c, host-tested): a non-root euid is final (the drop locks every root
     * ability, setuid(0) fails), so it is cached; a root one may still drop, so it is re-read. */
    if (!qs_euid_cacheable((long)ci.cred.euid)) return 0;
    for (int i = 0; i < SND_CACHE; i++)
        if (!g_snd[i].used) { g_snd[i].used = 1; g_snd[i].scoid = scoid; g_snd[i].euid = ci.cred.euid; g_snd[i].pid = ci.pid; break; }
    return 0;
}

static void sender_forget(int scoid)
{
    for (int i = 0; i < SND_CACHE; i++) if (g_snd[i].used && g_snd[i].scoid == scoid) g_snd[i].used = 0;
}

static qs_uids_t g_uids;     /* who may send what (common/qs_senders.h); service / writer from -u / -r */

static void log_refused(pid_t pid, uid_t euid, const char *what)
{
    for (int i = 0; i < g_refused_n; i++) if (g_refused[i] == pid) return;
    g_refused[g_refused_next] = pid;
    g_refused_next = (g_refused_next + 1) % 16;
    if (g_refused_n < 16) g_refused_n++;
    logf_("statusd: refused %s from pid %d euid %d (allowed: 0, writer %ld, service %ld, detector %ld, station %ld,"
          " forecaster %ld, assets %ld-%ld; per type: qs_senders.h)", what, (int)pid, (int)euid, g_uids.writer,
          g_uids.service, g_uids.detector, g_uids.station, g_uids.forecaster, g_uids.asset_lo, g_uids.asset_hi);
}

/* 1 if the connection may send status; on 0 the caller replies EPERM */
static int status_sender_ok(int scoid)
{
    uid_t euid = (uid_t)-1;
    pid_t pid = -1;
    if (sender_info(scoid, &euid, &pid) != 0) return 0;
    if (qs_ok_statusd_peer((long)euid, &g_uids)) return 1;
    log_refused(pid, euid, "status sender");
    return 0;
}

/* the message's type from this sender (a known peer): e.g. a decision from the detector uid only */
static int status_type_ok(int scoid, int type)
{
    uid_t euid = (uid_t)-1;
    pid_t pid = -1;
    if (sender_info(scoid, &euid, &pid) != 0) return 0;
    if (qs_ok_status(type, (long)euid, &g_uids)) return 1;
    char what[48];
    snprintf(what, sizeof what, "status type 0x%x", (unsigned)type);
    log_refused(pid, euid, what);
    return 0;
}

static int sender_ok(int scoid, uid_t *euid)
{
    pid_t pid;
    *euid = (uid_t)-1;
    if (sender_info(scoid, euid, &pid) != 0) return 0;
    return qs_ok_status(QS_ST_CMD, (long)*euid, &g_uids);
}

static void local_cmd(rcvid_t rcvid, const struct _msg_info *info, const qs_st_cmd_t *m, size_t len)
{
    qs_st_cmd_reply_t r;
    memset(&r, 0, sizeof r);
    uid_t euid;
    if (!sender_ok(info->scoid, &euid)) {
        snprintf(r.error, sizeof r.error, "E_AUTH");
        snprintf(r.detail, sizeof r.detail, "root only");
        MsgReply(rcvid, EOK, &r, sizeof r);
        logf_("statusd: qsctl command from euid %d refused", (int)euid);
        return;
    }
    if (len < offsetof(qs_st_cmd_t, text) || m->len >= QS_CMD_TEXT_MAX || len < offsetof(qs_st_cmd_t, text) + m->len) {
        snprintf(r.error, sizeof r.error, "E_SIZE");
        MsgReply(rcvid, EOK, &r, sizeof r);
        return;
    }
    job_t j;
    memset(&j, 0, sizeof j);
    pthread_mutex_lock(&g_parse);
    int e = qs_cmd_parse(m->text, m->len, &j.cmd);
    pthread_mutex_unlock(&g_parse);
    if (e != QS_E_OK) {
        snprintf(r.error, sizeof r.error, "%s", qs_err_name(e));
        MsgReply(rcvid, EOK, &r, sizeof r);
        return;
    }
    j.local = 1;
    j.rcvid = rcvid;
    if (job_push(&j) != 0) {
        snprintf(r.error, sizeof r.error, "E_BUSY");
        snprintf(r.detail, sizeof r.detail, "command queue full");
        MsgReply(rcvid, EOK, &r, sizeof r);
    }
}

static void replay_start(const qs_replay_status_t *rs, uint64_t now)
{
    char corpus[sizeof rs->corpus_id + 1];
    memcpy(corpus, rs->corpus_id, sizeof rs->corpus_id);
    corpus[sizeof rs->corpus_id] = 0;
    qs_event_meta_t meta;
    int have = 0;
    if (qs_id_valid(corpus)) {                            /* never a path from an unchecked id */
        char path[256], text[2048], err[96];
        snprintf(path, sizeof path, "%s/%s/event.conf", g_corpus, corpus);
        if (read_file(path, text, sizeof text) < 0) logf_("statusd: %s: %s (budget wave_s/warning_s null)", path, strerror(errno));
        else if (qs_event_meta_parse(text, &meta, err, sizeof err) != 0) logf_("statusd: %s: %s (ignored)", path, err);
        else have = 1;
    }
    char st[QS_SD_MAX_ST][QS_DET_NAME_MAX];
    int n = scan_stations(st);
    pthread_mutex_lock(&g_core);
    if (n > 0) qs_sd_set_stations(&g_sd, (const char (*)[QS_DET_NAME_MAX])st, n);
    qs_sd_on_replay(&g_sd, rs, have ? &meta : NULL, now);
    pthread_mutex_unlock(&g_core);
    atomic_store(&g_wave_rescan, 1);
    logf_("statusd: replay start corpus=%s stations=%d event_conf=%s", corpus, n, have ? "yes" : "no");
}

static void usage(void)
{
    fprintf(stderr, "usage: statusd [-p 30] [-u service_uid] [-g service_gid] [-r writer_uid|-1] [-P 5544] [-b 0.0.0.0] [-e qs.env] [-l line.conf]\n"
                    "               [-c settings.conf] [-C corpus_dir] [-T procs.conf] [-v]\n");
    exit(1);
}

static long num_arg(const char *s, long lo, long hi)
{
    char *end;
    errno = 0;
    long v = strtol(s, &end, 10);
    if (errno || *end || !*s || v < lo || v > hi) usage();
    return v;
}

int main(int argc, char **argv)
{
    const char *envp = "/data/quakestop/qs.env", *linep = "/data/quakestop/line.conf", *bind_addr = "0.0.0.0";
    int port = 5544, opt;
    const char *procsp = "/data/quakestop/procs.conf";
    while ((opt = getopt(argc, argv, "p:u:g:r:P:b:e:l:c:C:T:v")) != -1) {
        switch (opt) {
        case 'p': g_prio = (int)num_arg(optarg, 1, 254); break;
        case 'u': g_svc_uid = num_arg(optarg, 1, 65535); break;
        case 'g': g_svc_gid = num_arg(optarg, 1, 65535); break;
        case 'r': g_writer_uid = num_arg(optarg, -1, 65535); break;
        case 'P': port = (int)num_arg(optarg, 1, 65535); break;
        case 'b': bind_addr = optarg; break;
        case 'e': envp = optarg; break;
        case 'l': linep = optarg; break;
        case 'c': g_conf = optarg; break;
        case 'C': g_corpus = optarg; break;
        case 'T': procsp = optarg; break;
        case 'v': g_verbose = 1; break;
        default: usage();
        }
    }
    if (optind != argc) usage();
    qs_uids_default(&g_uids);
    g_uids.service = g_svc_uid;
    g_uids.writer = g_writer_uid;      /* -r -1: no writer uid (REPLAY from root only) */

    /* ---- the token: refuse to start without a real one (never printed) */
    static char text[QS_CONF_FILE_MAX + 1];
    const char *why = NULL;
    if (read_file(envp, text, sizeof text) < 0) { fprintf(stderr, "statusd: %s: %s: QS_TOKEN required\n", envp, strerror(errno)); return 1; }
    if (qs_token_from_env(text, g_token, sizeof g_token, &why) != 0 || qs_token_ok(g_token, &why) != 0) {
        fprintf(stderr, "statusd: refusing to start: %s (%s)\n", why, envp);
        memset(g_token, 0, sizeof g_token);
        return 1;
    }
    memset(text, 0, sizeof text);

    /* ---- line.conf, settings.conf */
    static qs_line_t line;
    char err[160];
    /* S2 KL-1: the same checks as procs.conf (root-owned, not g/o-writable, no symlink, size cap) */
    if (qs_trusted_read(linep, text, sizeof text, &why) < 0) { fprintf(stderr, "statusd: %s: %s\n", linep, why ? why : "unreadable"); return 1; }
    if (qs_line_parse(text, &line, err, sizeof err) != 0) { fprintf(stderr, "statusd: %s: %s\n", linep, err); return 1; }
    {   /* asset uid -> asset id from procs.conf (the supervisor's parser), consistent with line.conf, or no start */
        static char ptext[QS_CONF_FILE_MAX + 1];
        char why[256];
        if (line.n_as > AORDER_MAX || load_asset_order(procsp, &line, ptext, sizeof ptext, why, sizeof why) != 0) {
            fprintf(stderr, "statusd: refusing to start: asset uids cannot be bound: %s\n",
                    line.n_as > AORDER_MAX ? "too many assets" : why);
            return 1;
        }
    }
    memset(&g_conf_base, 0, sizeof g_conf_base);
    qs_det_settings_default(&g_conf_base.s);
    uint32_t rev = 0;
    /* read as root, so like the detector: a regular single-link file only, never a symlink planted in
     * run/ by the service uid (qs_det_conf_read) */
    if (qs_det_conf_read(g_conf, text, sizeof text, err, sizeof err) < 0) logf_("statusd: %s; detector defaults", err);
    else {
        qs_det_conf_t c = g_conf_base;
        if (qs_det_conf_parse(text, &c, err, sizeof err) != 0) logf_("statusd: %s: %s; detector defaults", g_conf, err);
        else { g_conf_base = c; rev = qs_settings_conf_rev(text); }
    }

    /* ---- boot id: 8 random bytes. /dev/urandom (the QSTI starts `random` before anything else,
     * startup.sh) stays open: every connection's challenge comes from it. Without it statusd does
     * not start: a predictable challenge would make the answer replayable. */
    unsigned char rnd[8] = { 0 };
    g_urandom = open("/dev/urandom", O_RDONLY);
    if (g_urandom < 0 || read(g_urandom, rnd, sizeof rnd) != (ssize_t)sizeof rnd) {
        fprintf(stderr, "statusd: /dev/urandom: %s: refusing to start (challenges need it)\n", strerror(errno));
        return 1;
    }
    fcntl(g_urandom, F_SETFD, FD_CLOEXEC);

    char boot[17];
    for (int i = 0; i < 8; i++) snprintf(boot + 2 * i, 3, "%02x", rnd[i]);

    if (init_pi_mutex(&g_core) || init_pi_mutex(&g_net) || init_pi_mutex(&g_parse)) { perror("statusd: mutex"); return 1; }
    char st[QS_SD_MAX_ST][QS_DET_NAME_MAX];
    int nst = scan_stations(st);
    qs_sd_init(&g_sd, boot, &line, g_conf_base.s.mode, (const char (*)[QS_DET_NAME_MAX])st, nst, &g_conf_base.s, rev,
               emit_broadcast, NULL);

    if (mlockall(MCL_CURRENT | MCL_FUTURE) == -1) perror("statusd: mlockall (continuing)");
    struct sched_param sp = { .sched_priority = g_prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK) perror("statusd: SCHED_FIFO");
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    /* ---- socket */
    g_lfd = socket(AF_INET, SOCK_STREAM, 0);
    if (g_lfd == -1) { perror("statusd: socket"); return 1; }
    int one = 1;
    setsockopt(g_lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, bind_addr, &addr.sin_addr) != 1) { fprintf(stderr, "statusd: bad -b address\n"); return 1; }
    if (bind(g_lfd, (struct sockaddr *)&addr, sizeof addr) == -1) { perror("statusd: bind"); return 1; }
    if (listen(g_lfd, 8) == -1) { perror("statusd: listen"); return 1; }
    fcntl(g_lfd, F_SETFL, fcntl(g_lfd, F_GETFL) | O_NONBLOCK);
    if (pipe(g_wake) == -1) { perror("statusd: pipe"); return 1; }
    fcntl(g_wake[0], F_SETFL, fcntl(g_wake[0], F_GETFL) | O_NONBLOCK);
    fcntl(g_wake[1], F_SETFL, fcntl(g_wake[1], F_GETFL) | O_NONBLOCK);

    /* ---- channel: fixed priority (the receive thread runs at -p, not at a sender's priority) */
    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT);
    if (chid == -1) { perror("statusd: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    if (!dpp) { perror("statusd: dispatch_create_channel"); return 1; }
    name_attach_t *att = name_attach(dpp, QS_CH_STATUSD, 0);
    if (!att) { perror("statusd: name_attach qs/statusd"); return 1; }
    int tcoid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (tcoid == -1) { perror("statusd: ConnectAttach (tick)"); return 1; }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, tcoid, g_prio, QS_PC_TICK, 0);
    timer_t timer;
    if (timer_create(CLOCK_MONOTONIC, &ev, &timer) == -1) { perror("statusd: timer_create"); return 1; }

    /* ---- threads (explicit SCHED_FIFO 30 / 18; non-root could create them too: 1..63 is unprivileged
     * under procnto's default -P 64). Created before the drop so that the network thread is up with
     * the socket; only the main thread takes SIGINT/SIGTERM. The worker waits for g_ready so no
     * command runs before the uid drop. */
    sigset_t blk;
    sigemptyset(&blk);
    sigaddset(&blk, SIGINT);
    sigaddset(&blk, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &blk, NULL);
    if (start_thread(worker_thread, NULL, g_prio) || start_thread(net_thread, NULL, g_prio) ||
        start_thread(wave_thread, NULL, WAVE_PRIO)) { perror("statusd: threads"); return 1; }
    pthread_sigmask(SIG_UNBLOCK, &blk, NULL);

    /* ---- drop root for good (common/qs_priv.c): the non-root domain keeps PROCMGR_AID_CONNECTION
     * only (name_open of qs/supervisor, qs/detector, qs/asset/<id>, owned by other uids); every
     * other non-root ability is denied and locked; setgroups(0), setgid(-g), setuid(-u); then every
     * root ability is denied and locked. Socket, channel, name, timer, mlockall and the files
     * (qs.env, line.conf) were all acquired above as root. */
    if (qs_drop_root("statusd", (uid_t)g_svc_uid, (gid_t)g_svc_gid, 0, 0) != 0) return 1;
    /* the supervisor's copy of the run statuses (drill evaluation, Task 7): drop-oldest, never blocks
     * this loop. QS_TELEMETRY_PRIO (25): below statusd itself, above the cpu_hog drill's load (15);
     * statusd is not on the stop path, so it stays in the unprivileged band (docs/priorities.md).
     * Started after the drop, so qs/supervisor sees the service uid from the first connect. */
    g_suplink = qs_link_start(QS_CH_SUPERVISOR, SUPLINK_PRIO, SUPLINK_TIMEOUT_MS);
    if (!g_suplink) logf_("statusd: qs_link qs/supervisor: %s (drills cannot be judged)", strerror(errno));
    atomic_store(&g_ready, 1);
    struct itimerspec its = { { 0, (long)TICK_NS }, { 0, (long)TICK_NS } };
    if (timer_settime(timer, 0, &its, NULL) == -1) { perror("statusd: timer_settime"); return 1; }
    struct sched_param got;
    int pol = 0;
    pthread_getschedparam(pthread_self(), &pol, &got);
    logf_("statusd: start boot_id=%s port=%d bind=%s clients_max=%d line=%s assets=%d stations=%d settings_rev=%u"
          " prio=%d sched=%s uid=%d gid=%d svc_uid=%ld writer_uid=%ld chan=fixed_priority",
          boot, port, bind_addr, MAX_CLIENTS, linep, line.n_as, nst, (unsigned)rev, got.sched_priority,
          pol == SCHED_FIFO ? "FIFO" : "other", (int)getuid(), (int)getgid(), g_svc_uid, g_writer_uid);

    union { struct _pulse pulse; uint16_t type; char buf[QS_ST_MSG_MAX]; } msg;
    while (!g_stop) {
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(chid, &msg, sizeof msg, &info);
        uint64_t now = qs_wall_ns();
        if (rcvid == -1) {
            if (errno != EINTR) { logf_("statusd: MsgReceive: %s", strerror(errno)); struct timespec ts = { 0, 10000000L }; nanosleep(&ts, NULL); }
            continue;
        }
        if (rcvid == 0) {
            if (msg.pulse.code == QS_PC_TICK) {
                pthread_mutex_lock(&g_core);
                qs_sd_tick(&g_sd, now);
                int rewrite = g_sd.want_conf_write;
                g_sd.want_conf_write = 0;
                pthread_mutex_unlock(&g_core);
                if (rewrite) { job_t j; memset(&j, 0, sizeof j); j.local = 2; job_push(&j); }
            } else if (msg.pulse.code == _PULSE_CODE_DISCONNECT) {
                sender_forget(msg.pulse.scoid);
                ConnectDetach(msg.pulse.scoid);
            }
            continue;
        }
        size_t len = info.msglen < (ssize_t)sizeof msg ? (size_t)info.msglen : sizeof msg;
        if (!status_sender_ok(info.scoid)) { MsgError(rcvid, EPERM); continue; }
        if (msg.type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }
        if (info.srcmsglen > (ssize_t)sizeof msg) { MsgError(rcvid, EMSGSIZE); continue; }
        if (msg.type == QS_ST_CMD) { local_cmd(rcvid, &info, (const qs_st_cmd_t *)msg.buf, len); continue; }
        if (msg.type < QS_ST_MIN || msg.type > QS_ST_MAX) { MsgError(rcvid, ENOSYS); continue; }
        if (!status_type_ok(info.scoid, msg.type)) { MsgError(rcvid, EPERM); continue; }
        if (msg.type == QS_ST_ASSET && len >= sizeof(qs_status_t)) {   /* M4: a uid speaks for its own asset only */
            qs_status_t a;
            memcpy(&a, msg.buf, sizeof a);
            char id[QS_ASSET_ID_MAX + 1];
            memcpy(id, a.u.asset.id, sizeof a.u.asset.id);
            id[sizeof a.u.asset.id < sizeof id ? sizeof a.u.asset.id : sizeof id - 1] = 0;
            uid_t eu = (uid_t)-1;
            pid_t pp = -1;
            if (sender_info(info.scoid, &eu, &pp) != 0 || !qs_ok_asset_id((long)eu, id, g_aorder_p, g_naorder, &g_uids)) {
                MsgError(rcvid, EPERM);
                if (++g_asset_mismatch <= 5 || g_asset_mismatch % 100 == 0)
                    logf_("statusd: dropped asset status id=%s from pid %d euid %d (uid %d speaks for asset %s) count=%u", id,
                          (int)pp, (int)eu, (int)eu,
                          (long)eu >= g_uids.asset_lo && (long)eu - g_uids.asset_lo < g_naorder ? g_aorder_p[(long)eu - g_uids.asset_lo] : "none",
                          (unsigned)g_asset_mismatch);
                continue;
            }
        }
        MsgReply(rcvid, EOK, NULL, 0);                    /* first: the sender never waits on the network */
        if (g_suplink && (msg.type == QS_ST_DECISION || msg.type == QS_ST_TRIGGER || msg.type == QS_ST_ASSET ||
                          msg.type == QS_ST_REPLAY || msg.type == QS_ST_DETNOTE))
            qs_link_post(g_suplink, msg.buf, len);        /* copied; process/drill lines are not echoed back */
        if (msg.type == QS_ST_REPLAY && len >= sizeof(qs_replay_status_t)) {
            qs_replay_status_t rs;
            memcpy(&rs, msg.buf, sizeof rs);
            if (rs.phase == QS_REPLAY_START) { replay_start(&rs, now); continue; }
        }
        pthread_mutex_lock(&g_core);
        if (qs_sd_dispatch(&g_sd, msg.buf, len, now) != 0 && g_verbose)
            logf_("statusd: dropped message type=0x%x len=%zu", msg.type, len);
        pthread_mutex_unlock(&g_core);
    }
    timer_delete(timer);
    logf_("statusd: exit lines=%u overflow=%u bad=%u late=%u", g_sd.n_lines, g_sd.n_overflow, g_sd.n_bad, g_sd.n_late);
    memset(g_token, 0, sizeof g_token);
    name_detach(att, 0);
    close(g_lfd);
    return 0;
}
