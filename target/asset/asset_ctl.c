/* asset_ctl: one QuakeStop asset controller (QNX 8.0): a train, an elevator, an escalator or a set
 * of platform doors. Every decision is made by the portable core (asset_core.h, host-tested in
 * asset/tests/test_asset.c); this file is only QNX glue. One process per asset.
 *
 *   asset_ctl --id <id> [--type train|elevator|escalator|doors] [--station <id|index>]
 *             [--policy file] [--line /data/quakestop/line.conf] [--pos-km X] [--dir D]
 *             [--speed KMH] [--cruise KMH] [--height-m H] [--fresh] [-p 65] [-u 1002] [-d 1003]
 *             [-U 1010..1029] [-G uid] [-v]
 *
 * Configuration: the asset's own `asset=` entry in line.conf (by --id), then the CLI flags on top.
 * An id missing from line.conf needs --type (and --pos-km or --station for a train). Policy:
 * --policy <file> (must parse, else exit 1), else /data/quakestop/policy.conf if present (an
 * invalid default file is reported and the compiled defaults are used), else the defaults.
 *
 * Restart: the physical and command state is kept in a shared-memory snapshot
 * (shm_open("/qs_asset_<id>"), 200 B, rewritten after every event and tick, checksummed so a write
 * torn by SIGKILL is detected). An object not owned by this euid, or open to group/other, is not
 * trusted: logged snapshot_untrusted, unlinked, recreated (O_EXCL, 0600), no resume.
 * Privileges: started as root, it reads line.conf and the policy, starts the log thread, attaches
 * qs/asset/<id> and creates the tick timer, then drops root for good (qs_drop_root,
 * common/qs_priv.h: non-root keeps PROCMGR_AID_CONNECTION and PROCMGR_AID_PRIORITY for 64..-p
 * (64..65, the privileged band: its control loop at 65, its log, link and helper threads at 64), both locked; setgroups(0), setgid(-G, default the uid), setuid(-U: its
 * own uid, one per asset, 1010-1014 in procs.conf order, default QS_UID_ASSET_FIRST 1010; security
 * gate 1 M4: no asset can signal another or touch its snapshot); root abilities denied and locked
 * after setuid). The
 * statusd link starts after the drop (it connects as the asset uid). The snapshot is opened AFTER the drop, so it is created 0600 by the asset uid, and a restarted
 * controller (root again until it drops to the same uid) passes the ownership check and resumes.
 * A snapshot left under another uid (an older root-run or shared-uid controller) cannot be opened by
 * this asset's uid (no resume); scripts/deploy-target.sh and target_smoke.sh remove every
 * /dev/shmem/qs_asset_* while QuakeStop is stopped. A restarted controller whose snapshot is valid, of the same id and
 * kind and younger than 2 s resumes from it (log resumed=1): the kill_asset drill restarts a train
 * where it was, still braking, with its latched level, t_cmd and t_safe. Otherwise (or --fresh) it
 * starts from line.conf in its normal state and adopts the level from the next heartbeat.
 *
 * Structure (main thread SCHED_FIFO -p, default 65, mlockall):
 *  - ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT), name_attach("qs/asset/<id>") on
 *    it (through dispatch_create_channel), one MsgReceive loop. FIXED_PRIORITY: the receive thread
 *    keeps its FIFO priority instead of taking each pulse's priority (heartbeats arrive at the
 *    detector's 60, RESET from statusd's worker at 30). The controller runs at one known
 *    priority whatever the sender, so a low-priority sender can never drop it below other FIFO
 *    work, and the scheduling analysis has one number per process. Pulses:
 *      QS_PC_DECISION  (detector; value = level)   -> qs_asset_decision (t_cmd = receipt wall time)
 *      QS_PC_HEARTBEAT (detector every 50 ms; value = current level) -> qs_asset_heartbeat (watchdog)
 *      QS_PC_RESET     (statusd / supervisor / qsctl) -> qs_asset_reset. value 0 normal: refused
 *                      (logged reset_refused reason=RESET_REFUSED_EVENT_ACTIVE |
 *                      RESET_REFUSED_DETECTOR_LOST) while a level is latched and the detector
 *                      reports the event or is gone (watchdog). value 1 force (root only: qsctl):
 *                      overrides only RESET_REFUSED_DETECTOR_LOST, logged reset_forced; the watchdog
 *                      is kept, trains stay restricted. Other values are dropped.
 *    Sender checks (ConnectClientInfo on the pulse's scoid, rules in common/qs_senders.h):
 *    DECISION / HEARTBEAT only from root or the detector uid (-d, default 1003), RESET only from
 *    root or the service uid (-u, default 1002: statusd); others are dropped and logged
 *    (pulse_dropped). The receipt times (wall + monotonic) are read right after
 *    MsgReceive returns, before anything else.
 *    QS_PC_TICK: a CLOCK_MONOTONIC timer (timer_create, SIGEV_PULSE at -p) every 20 ms on a side
 *    connection to the same channel steps the physics and the watchdog. The core integrates the
 *    monotonic clock, so an extra tick pulse from anyone only adds a step (harmless).
 *    The per-pulse check is H1's enforcement: on QNX 8.0 name_open() sends no _IO_CONNECT, so any uid
 *    holding PROCMGR_AID_CONNECTION connects, and its pulses are dropped here (security-review KL-10).
 *    An _IO_CONNECT (a system that does send one) is replied EOK only for root, the detector uid and
 *    the service uid (qs_ok_asset_peer; EPERM otherwise); disconnect pulses detach, other messages ENOSYS.
 *  - Liveness: QS_PC_ALIVE (QS_ALIVE_* bits: latched level, event on, watchdog) every 500 ms straight to
 *    qs/supervisor at the supervisor's priority (64), for its stall watch (security gate 1, N3). The
 *    main thread sends the pulses itself; a helper thread at FIFO 64 (above a non-root 63 spinner, below
 *    the 65 loop) runs the name_open, so a hung supervisor never blocks the loop (S2 L6). EAGAIN keeps the
 *    connection, any other failure closes it and the loop asks the helper to reopen it at most every
 *    2 s (run 4, N4-2), logged once per outage.
 *  - Status: QS_ST_ASSET (qs_status_t.u.asset) to qs/statusd on every state change and every
 *    100 ms, posted to a qs_link (SCHED_FIFO QS_PRIO_STOP_AUX 64, bounded MsgSend, drop-oldest): the control loop
 *    never blocks on statusd.
 *  - Log: key=value lines (asset: start|state|watchdog|pulse_dropped|stats|exit ...) into a
 *    single-producer ring drained by a SCHED_FIFO 64 thread to stdout and slog2 (buffer set
 *    "quakestop_asset"); the control loop does no stdio after start-up.
 *  - A MsgReceive that keeps failing (10 in a row, not EINTR) declares a controller fault
 *    (QS_FAULT_RECV): the core takes the fail-safe action (safe state) and reports `fault` until
 *    QS_PC_RESET. From then on each failure backs off 10 ms, so the FIFO 64 link thread gets the CPU
 *    to carry the fault status to statusd.
 * Exit: 0 on SIGINT/SIGTERM, 1 on a setup error. */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <semaphore.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_link.h"
#include "qs_priv.h"
#include "qs_senders.h"
#include "asset_core.h"

#define LINE_DEFAULT    "/data/quakestop/line.conf"
#define POLICY_DEFAULT  "/data/quakestop/policy.conf"
#define CONF_MAX        16384
/* Every thread runs above the non-root ceiling 63 (docs/priorities.md): the loop at -p (65), the log, link and
 * supervisor-open threads at AUX_PRIO (QS_PRIO_STOP_AUX 64). QNX reaps a SIGKILLed process only once each of its
 * threads has run: a log thread at 10 kept a controller killed by the all drill (under the FIFO 15 hog) from
 * being reaped and restarted until the hog ended, 12.2 s later, so it could not resume from its snapshot. */
#define AUX_PRIO        QS_PRIO_AUX_FOR(g_prio)
#define LINK_TMO_MS     200
#define STATUS_NS       100000000ull      /* periodic status to statusd */
#define STATS_NS        10000000000ull    /* -v stats line */
#define RECV_FAIL_MAX   10
#define RECV_BACKOFF_NS 10000000L         /* after the receive fault: 10 ms per failure */
#define LOGQ            128               /* log ring slots (power of two) */
#define LOG_LINE        512               /* every fixed-format line fits (the start line was cut before uid= at
                                           * 224 on the target); a longer one (long line/policy paths, which
                                           * come last) ends in "..." so it never reads as complete */

static qs_asset_t g_a;
static qs_link_t *g_statusd;
static int g_sup_coid = -1;               /* qs/supervisor: QS_PC_ALIVE every 500 ms (N3); opened by the
                                           * sup_open_thread helper at 64, never by the 65 loop (S2 L6; run 3,
                                           * L-c: its own helper, not a qs_link queue) */
#define ALIVE_NS 500000000ull
#define SUP_RETRY_NS 2000000000ull         /* name_open of qs/supervisor at most this often (N4-2) */
/* S2 L6: name_open can block for as long as the supervisor (or the name resolver) hangs, so the 65 loop never
 * calls it: the helper does, at AUX_PRIO (64, above a non-root 63 spinner, below the loop, and it only runs
 * name_open); the loop only changes a state word and posts a semaphore (far under 50 ms). */
/* One state word, one writer per transition (review I1): the loop alone writes IDLE and REQ, the helper alone
 * writes the answer, so a request cannot be re-made or lost between the helper's two steps. */
#define SUP_IDLE (-3)
#define SUP_REQ  (-2)                      /* >= 0: the answer is a coid; -1: failed (errno in g_sup_err) */
static atomic_int g_sup_state = SUP_IDLE;
static atomic_int g_sup_err;
static sem_t g_sup_sem;                    /* the loop posts it after SUP_REQ; the helper sleeps on it (no polling) */
static int g_prio = QS_PRIO_ASSET;     /* 65: the privileged band (docs/priorities.md) */
static qs_uids_t g_uids;                  /* sender uids: -u service (RESET), -d detector (DECISION/HB) */
static long g_run_uid = QS_UID_ASSET_FIRST, g_run_gid = -1;   /* -U / -G: the uid/gid it drops to */
static int g_verbose;
static volatile sig_atomic_t g_stop;
static uint32_t g_n_hb, g_n_dec, g_n_reset, g_n_refused, g_n_tick, g_n_drop, g_n_bad, g_n_status;
static qs_asset_snap_t *g_snap;           /* shared-memory restart snapshot (NULL: none) */
static uint32_t g_snap_seq;

static void on_signal(int sig) { (void)sig; g_stop = 1; }

/* ------------------------------------------------------------------ log ring (SPSC) */
static char g_logq[LOGQ][LOG_LINE];
static _Atomic uint32_t g_lhead, g_ltail, g_ldrop;
static _Atomic int g_log_final, g_log_done;
static slog2_buffer_t g_slog;

static void log_text(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void log_text(const char *fmt, ...)
{
    uint32_t h = atomic_load_explicit(&g_lhead, memory_order_relaxed);
    uint32_t t = atomic_load_explicit(&g_ltail, memory_order_acquire);
    if (h - t >= LOGQ) { atomic_fetch_add(&g_ldrop, 1); return; }
    va_list ap;
    va_start(ap, fmt);
    int len = vsnprintf(g_logq[h & (LOGQ - 1)], LOG_LINE, fmt, ap);
    va_end(ap);
    if (len >= LOG_LINE) memcpy(g_logq[h & (LOGQ - 1)] + LOG_LINE - 4, "...", 4);   /* visibly cut */
    atomic_store_explicit(&g_lhead, h + 1, memory_order_release);
}

static void *sup_open_thread(void *arg)
{
    (void)arg;
    for (;;) {
        if (sem_wait(&g_sup_sem) == -1) {              /* EINTR; anything else must not spin at 64 (N4) */
            if (errno != EINTR) { struct timespec t = { 0, 100000000L }; nanosleep(&t, NULL); }
            continue;
        }
        if (atomic_load_explicit(&g_sup_state, memory_order_acquire) != SUP_REQ) continue;
        int c = name_open(QS_CH_SUPERVISOR, 0);
        if (c == -1) atomic_store_explicit(&g_sup_err, errno, memory_order_relaxed);
        atomic_store_explicit(&g_sup_state, c, memory_order_release);
    }
    return NULL;
}

static void *log_thread(void *arg)
{
    (void)arg;
    uint32_t reported = 0;
    for (;;) {
        int fin = atomic_load(&g_log_final);
        uint32_t t = atomic_load_explicit(&g_ltail, memory_order_relaxed);
        uint32_t h = atomic_load_explicit(&g_lhead, memory_order_acquire);
        if (t == h) {
            uint32_t d = atomic_load(&g_ldrop);
            if (d != reported) { printf("asset: log ring full: %u lines dropped so far\n", d); reported = d; }
            if (fin) break;
            struct timespec ts = { 0, 20000000L };
            nanosleep(&ts, NULL);
            continue;
        }
        const char *line = g_logq[t & (LOGQ - 1)];
        puts(line);
        if (g_slog) slog2c(g_slog, 0, SLOG2_INFO, line);
        atomic_store_explicit(&g_ltail, t + 1, memory_order_release);
    }
    fflush(stdout);
    atomic_store(&g_log_done, 1);
    return NULL;
}

static void log_init(const char *id)
{
    static char bufname[QS_ASSET_ID_MAX];
    snprintf(bufname, sizeof bufname, "%s", id);
    slog2_buffer_set_config_t c;
    memset(&c, 0, sizeof c);
    c.num_buffers = 1;
    c.buffer_set_name = "quakestop_asset";
    c.verbosity_level = SLOG2_INFO;
    c.buffer_config[0].buffer_name = bufname;
    c.buffer_config[0].num_pages = 4;
    if (slog2_register(&c, &g_slog, 0) == -1) { perror("asset: slog2_register (stdout only)"); g_slog = NULL; }
}

/* ------------------------------------------------------------------ status */
static const char *src_name(int s)
{
    return s == QS_CMD_DECISION ? "decision" : s == QS_CMD_HEARTBEAT ? "heartbeat" : "none";
}

static void send_status(uint64_t wall)
{
    qs_status_t st;
    qs_asset_status(&g_a, &st, wall);
    qs_link_post(g_statusd, &st, sizeof st);
    g_n_status++;
}

static int g_last_wd, g_last_safe, g_last_fault;

/* After every event: on a state change, an immediate status and a log line. */
static void report(uint64_t wall)
{
    if (!qs_asset_take_dirty(&g_a)) return;
    send_status(wall);
    const qs_asset_t *a = &g_a;
    char extra[96] = "";
    if (a->wd && !g_last_wd)
        snprintf(extra, sizeof extra, " watchdog=tripped hb_age_ms=%llu",
                 (unsigned long long)((a->mono_ns - a->last_hb_mono) / 1000000ull));
    else if (!a->wd && g_last_wd) snprintf(extra, sizeof extra, " watchdog=recovered");
    if (a->safe_reached && !g_last_safe && a->t_cmd_ns && a->t_safe_ns >= a->t_cmd_ns)
        snprintf(extra + strlen(extra), sizeof extra - strlen(extra), " t_safe_minus_cmd_ms=%.1f",
                 (double)(a->t_safe_ns - a->t_cmd_ns) / 1e6);
    if (a->fault && !g_last_fault) snprintf(extra + strlen(extra), sizeof extra - strlen(extra), " fault=latched");
    g_last_wd = a->wd;
    g_last_safe = a->safe_reached;
    g_last_fault = a->fault;
    log_text("asset: state id=%s kind=%s state=%s level=%d cmd_level=%d cmd_src=%s t_cmd=%llu t_safe=%llu"
             " speed_kmh=%.1f pos_km=%.3f floor=%d wd=%d fault=%d fault_why=%d%s",
             a->cfg.id, qs_asset_kind_name(a->cfg.kind), qs_asset_state_str(a), a->level, a->cmd_level,
             src_name(a->cmd_src), (unsigned long long)a->t_cmd_ns, (unsigned long long)a->t_safe_ns,
             qs_asset_speed_kmh(a), qs_asset_pos_km(a), qs_asset_floor(a), a->wd, a->fault, a->fault_why, extra);
}

/* ------------------------------------------------------------------ pulses */
/* DECISION / HEARTBEAT: root or the detector uid; RESET: root or the service uid (qs_senders.h). */
static int pulse_sender_ok(const struct _pulse *p, uid_t *euid, int *err)
{
    struct _client_info info;
    *euid = (uid_t)-1;
    *err = 0;
    if (ConnectClientInfo(p->scoid, &info, 0) == -1) { *err = errno; return 0; }
    *euid = info.cred.euid;
    return qs_ok_asset_pulse(p->code, p->value.sival_int, (long)info.cred.euid, &g_uids);
}

static void handle_pulse(const struct _pulse *p, uint64_t wall, uint64_t mono)
{
    int code = p->code, value = p->value.sival_int;
    if (code == QS_PC_DECISION || code == QS_PC_HEARTBEAT || code == QS_PC_RESET) {
        uid_t euid;
        int err;
        if (!pulse_sender_ok(p, &euid, &err)) {
            g_n_drop++;
            if (g_n_drop <= 5 || g_n_drop % 100 == 0)
                log_text("asset: pulse_dropped id=%s code=%d value=%d euid=%d err=%d (%s) count=%u", g_a.cfg.id, code,
                         value, (int)euid, err, err ? strerror(err) : code == QS_PC_RESET ? (value == 1 ? "a forced reset: root only" : "root or the service uid only")
                         : "root or the detector uid only", g_n_drop);
            return;
        }
    }
    int rc = 0;
    switch (code) {
    case QS_PC_TICK:
        g_n_tick++;
        qs_asset_step(&g_a, wall, mono);
        break;
    case QS_PC_HEARTBEAT:
        g_n_hb++;
        rc = qs_asset_heartbeat(&g_a, value, wall, mono);
        break;
    case QS_PC_DECISION:
        g_n_dec++;
        rc = qs_asset_decision(&g_a, value, wall, mono);
        if (rc >= 0) log_text("asset: decision id=%s level=%d raised=%d latched=%d", g_a.cfg.id, value, rc, g_a.level);
        break;
    case QS_PC_RESET: {
        if (value != 0 && value != 1) {
            g_n_bad++;
            log_text("asset: reset_dropped id=%s value=%d (0 normal, 1 force)", g_a.cfg.id, value);
            break;
        }
        int why = qs_asset_reset_blocked(&g_a);   /* before: the reset clears what it is decided on */
        int lvl = g_a.level, hbl = g_a.hb_level;
        const char *reason = why == QS_RESET_BLOCK_DETECTOR_LOST ? "RESET_REFUSED_DETECTOR_LOST"
                           : why == QS_RESET_BLOCK_EVENT_ACTIVE  ? "RESET_REFUSED_EVENT_ACTIVE" : "none";
        int r = qs_asset_reset(&g_a, value, wall, mono);
        if (r == QS_RESET_REFUSED && value == 1) {     /* H2a: force overrides only a lost detector */
            g_n_refused++;
            log_text("asset: reset_refused id=%s reason=%s force=1 (force overrides only RESET_REFUSED_DETECTOR_LOST)"
                     " hb_level=%d wd=%d state=%s level=%d", g_a.cfg.id, reason, hbl, g_a.wd, qs_asset_state_str(&g_a), lvl);
        } else if (r == QS_RESET_REFUSED) {
            g_n_refused++;
            log_text("asset: reset_refused id=%s reason=%s hb_level=%d wd=%d state=%s level=%d", g_a.cfg.id, reason,
                     hbl, g_a.wd, qs_asset_state_str(&g_a), lvl);
        } else if (value == 1) {
            g_n_reset++;
            log_text("asset: reset_forced id=%s overrode=%s hb_level=%d wd=%d level_was=%d state=%s", g_a.cfg.id,
                     r == QS_RESET_FORCED ? reason : "none", hbl, g_a.wd, lvl, qs_asset_state_str(&g_a));
        } else {
            g_n_reset++;
            log_text("asset: reset id=%s state=%s", g_a.cfg.id, qs_asset_state_str(&g_a));
        }
        break;
    }
    case _PULSE_CODE_DISCONNECT:
        ConnectDetach(p->scoid);
        break;
    default:
        break;
    }
    if (rc < 0) {
        g_n_bad++;
        if (g_n_bad <= 5 || g_n_bad % 100 == 0)
            log_text("asset: bad_level id=%s code=%d value=%d (want 0/1/2) count=%u", g_a.cfg.id, code, value, g_n_bad);
    }
}

/* ------------------------------------------------------------------ restart snapshot */
/* Maps /qs_asset_<id> (created 0600 if absent) and copies out what it held. 1 if it held a
 * snapshot-sized object, 0 if new, -1 on error (the controller then runs without one). */
static int snap_open(const char *id, qs_asset_snap_t *prev)
{
    char nm[64];
    snprintf(nm, sizeof nm, "/qs_asset_%s", id);
    int fd = shm_open(nm, O_RDWR | O_CREAT, 0600);
    if (fd == -1) { fprintf(stderr, "asset_ctl: shm_open %s: %s (no restart snapshot)\n", nm, strerror(errno)); return -1; }
    struct stat st;
    if (fstat(fd, &st) == -1) {
        fprintf(stderr, "asset_ctl: fstat %s: %s (no restart snapshot)\n", nm, strerror(errno));
        close(fd);
        return -1;
    }
    int trusted = 1;
    if (st.st_uid != geteuid() || (st.st_mode & 077)) {
        /* someone else's object (or writable by others) could feed us a forged state: never resume
         * from it; replace it with our own */
        log_text("asset: snapshot_untrusted name=%s uid=%d euid=%d mode=%03o: unlinked and recreated, no resume", nm,
                 (int)st.st_uid, (int)geteuid(), (unsigned)(st.st_mode & 0777));
        close(fd);
        if (shm_unlink(nm) == -1) {
            fprintf(stderr, "asset_ctl: shm_unlink %s: %s (no restart snapshot)\n", nm, strerror(errno));
            return -1;
        }
        fd = shm_open(nm, O_RDWR | O_CREAT | O_EXCL, 0600);   /* EXCL: lost a race to another creator */
        if (fd == -1) { fprintf(stderr, "asset_ctl: shm_open %s: %s (no restart snapshot)\n", nm, strerror(errno)); return -1; }
        if (fstat(fd, &st) == -1) { close(fd); return -1; }
        trusted = 0;
    }
    int had = trusted && st.st_size >= (off_t)sizeof *prev;
    if (st.st_size < (off_t)sizeof *prev && ftruncate(fd, sizeof *prev) == -1) {
        fprintf(stderr, "asset_ctl: ftruncate %s: %s (no restart snapshot)\n", nm, strerror(errno));
        close(fd);
        return -1;
    }
    void *p = mmap(NULL, sizeof *prev, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED) { fprintf(stderr, "asset_ctl: mmap %s: %s (no restart snapshot)\n", nm, strerror(errno)); return -1; }
    g_snap = p;
    if (had) memcpy(prev, g_snap, sizeof *prev);
    return had;
}

/* After every event and tick: a torn copy (SIGKILL mid-memcpy) fails the checksum on resume. */
static void snap_write(void)
{
    if (!g_snap) return;
    qs_asset_snap_t s;
    qs_asset_snapshot(&g_a, &s, ++g_snap_seq);
    memcpy(g_snap, &s, sizeof s);
}

/* ------------------------------------------------------------------ configuration */
static int read_file(const char *path, char *buf, size_t cap, char *err, size_t errlen)
{
    FILE *f = fopen(path, "r");
    if (!f) { snprintf(err, errlen, "%s: %s", path, strerror(errno)); return -1; }
    size_t n = fread(buf, 1, cap, f);
    fclose(f);
    if (n >= cap) { snprintf(err, errlen, "%s: larger than %zu bytes", path, cap - 1); return -1; }
    buf[n] = 0;
    return 0;
}

static void usage(void)
{
    fprintf(stderr, "usage: asset_ctl --id <id> [--type train|elevator|escalator|doors] [--station <id|index>]\n"
                    "                 [--policy file] [--line file] [--pos-km X] [--dir D] [--speed KMH]\n"
                    "                 [--cruise KMH] [--height-m H] [--fresh] [-p prio] [-u service_uid] [-d detector_uid]\n"
                    "                 [-U run_uid] [-G run_gid] [-v]\n");
    exit(1);
}

static double num_arg(const char *s)
{
    char *end;
    double v = strtod(s, &end);
    if (!*s || *end) usage();
    return v;
}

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

int main(int argc, char **argv)
{
    const char *id = NULL, *type = NULL, *station = NULL, *policy = NULL, *line_path = LINE_DEFAULT;
    int has_pos = 0, has_dir = 0, has_speed = 0, has_cruise = 0, has_height = 0, fresh = 0;
    double pos_km = 0, speed = 0, cruise = 0, height = 0;
    int dir = 0;
    qs_uids_default(&g_uids);
    for (int i = 1; i < argc; i++) {
        const char *o = argv[i];
        const char *v = i + 1 < argc ? argv[i + 1] : NULL;
        if (!strcmp(o, "-v")) { g_verbose = 1; continue; }
        if (!strcmp(o, "--fresh")) { fresh = 1; continue; }
        if (!v) usage();
        i++;
        if (!strcmp(o, "--id")) id = v;
        else if (!strcmp(o, "--type")) type = v;
        else if (!strcmp(o, "--station")) station = v;
        else if (!strcmp(o, "--policy")) policy = v;
        else if (!strcmp(o, "--line")) line_path = v;
        else if (!strcmp(o, "--pos-km")) { pos_km = num_arg(v); has_pos = 1; }
        else if (!strcmp(o, "--dir")) { dir = (int)num_arg(v); has_dir = 1; if (dir < -1 || dir > 1) usage(); }
        else if (!strcmp(o, "--speed")) { speed = num_arg(v); has_speed = 1; if (speed < 0 || speed > 160) usage(); }
        else if (!strcmp(o, "--cruise")) { cruise = num_arg(v); has_cruise = 1; if (cruise < 20 || cruise > 160) usage(); }
        else if (!strcmp(o, "--height-m")) { height = num_arg(v); has_height = 1; if (height < 0) usage(); }
        else if (!strcmp(o, "-p")) { g_prio = atoi(v); if (g_prio < 1 || g_prio > 254) usage(); }
        else if (!strcmp(o, "-u")) { g_uids.service = atol(v); if (g_uids.service < 0) usage(); }
        else if (!strcmp(o, "-d")) { g_uids.detector = atol(v); if (g_uids.detector < 0) usage(); }
        else if (!strcmp(o, "-U")) { g_run_uid = atol(v); if (g_run_uid < 1 || g_run_uid > 65535) usage(); }
        else if (!strcmp(o, "-G")) { g_run_gid = atol(v); if (g_run_gid < 1 || g_run_gid > 65535) usage(); }
        else usage();
    }
    if (!id || strlen(id) >= QS_ASSET_ID_MAX) usage();
    if (g_run_gid < 0) g_run_gid = g_run_uid;
    for (const char *c = id; *c; c++)
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '_' || *c == '-')) usage();
    setvbuf(stdout, NULL, _IOLBF, 0);

    static char buf[CONF_MAX];
    char err[160];
    /* policy */
    qs_asset_policy_t pol;
    qs_asset_policy_default(&pol);
    const char *pol_src = "defaults";
    if (policy) {
        if (read_file(policy, buf, sizeof buf, err, sizeof err) || qs_asset_policy_parse(buf, &pol, err, sizeof err)) {
            fprintf(stderr, "asset_ctl: policy %s: %s\n", policy, err);
            return 1;
        }
        pol_src = policy;
    } else if (access(POLICY_DEFAULT, F_OK) == 0) {
        if (read_file(POLICY_DEFAULT, buf, sizeof buf, err, sizeof err) || qs_asset_policy_parse(buf, &pol, err, sizeof err)) {
            fprintf(stderr, "asset_ctl: policy %s: %s; using the compiled defaults\n", POLICY_DEFAULT, err);
            qs_asset_policy_default(&pol);
        } else pol_src = POLICY_DEFAULT;
    }
    /* line.conf, then the CLI on top */
    static qs_line_t line;
    int line_ok = 0;
    if (read_file(line_path, buf, sizeof buf, err, sizeof err) == 0 && qs_line_parse(buf, &line, err, sizeof err) == 0) line_ok = 1;
    else fprintf(stderr, "asset_ctl: line %s: %s (CLI flags only)\n", line_path, err);
    qs_asset_cfg_t c;
    int in_line = line_ok && qs_asset_cfg_from_line(&line, id, &pol, &c, err, sizeof err) == 0;
    if (!in_line) {
        if (line_ok) fprintf(stderr, "asset_ctl: %s\n", err);
        memset(&c, 0, sizeof c);
        snprintf(c.id, sizeof c.id, "%s", id);
        c.kind = -1;
        c.index = -1;
        c.line_lo_km = line_ok ? line.st[0].km : 0.0;
        c.line_hi_km = line_ok ? line.st[line.n_st - 1].km : 12.0;
        c.station_km = c.pos_km = c.line_lo_km;
        c.speed_kmh = -1.0;
    }
    if (type) {
        int k = qs_asset_kind_parse(type);
        if (k < 0) usage();
        if (in_line && k != c.kind) fprintf(stderr, "asset_ctl: --type %s overrides line.conf kind %s\n", type, qs_asset_kind_name(c.kind));
        if (!in_line) c.dir = k == QS_AK_TRAIN ? 1 : 0;
        c.kind = k;
    }
    if (c.kind < 0) { fprintf(stderr, "asset_ctl: %s is not in %s: give --type\n", id, line_path); return 1; }
    if (station) {
        int si = line_ok ? qs_line_find_station(&line, station) : -1;
        if (si < 0 && line_ok) { char *e; long n = strtol(station, &e, 10); if (!*e && n >= 0 && n < line.n_st) si = (int)n; }
        if (si < 0) { fprintf(stderr, "asset_ctl: --station %s: not a station of %s\n", station, line_path); return 1; }
        c.station_km = line.st[si].km;
        if (c.kind == QS_AK_TRAIN && !has_pos) c.pos_km = c.station_km;
    }
    if (has_pos) c.pos_km = pos_km;
    if (has_dir) c.dir = dir;
    if (has_speed) c.speed_kmh = speed;
    if (has_cruise) c.cruise_kmh = cruise;
    if (has_height) c.height_m = height;
    if (c.kind == QS_AK_TRAIN) {
        if (!in_line && !has_pos && !station) { fprintf(stderr, "asset_ctl: train %s: give --pos-km or --station\n", id); return 1; }
        if (c.dir == 0) c.dir = 1;
    }
    if (qs_asset_cfg_check(&c, &pol, err, sizeof err)) { fprintf(stderr, "asset_ctl: %s\n", err); return 1; }

    if (mlockall(MCL_CURRENT | MCL_FUTURE) == -1) perror("asset_ctl: mlockall (continuing)");
    struct sched_param sp = { .sched_priority = g_prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK) perror("asset_ctl: SCHED_FIFO");

    /* SIGINT/SIGTERM: only the main thread takes them (MsgReceive returns EINTR). */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    sigset_t blk;
    sigemptyset(&blk); sigaddset(&blk, SIGINT); sigaddset(&blk, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &blk, NULL);
    log_init(id);
    if (start_thread(log_thread, NULL, AUX_PRIO) != 0) { perror("asset_ctl: log thread"); return 1; }
    if (sem_init(&g_sup_sem, 0, 0) == -1) { perror("asset_ctl: sem_init"); return 1; }
    if (start_thread(sup_open_thread, NULL, AUX_PRIO) != 0) { perror("asset_ctl: supervisor-open thread"); return 1; }
    pthread_sigmask(SIG_UNBLOCK, &blk, NULL);

    char name[64];
    snprintf(name, sizeof name, "%s%s", QS_CH_ASSET_PREFIX, id);
    /* fixed-priority channel (see the header), then the name on it */
    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT);
    if (chid == -1) { perror("asset_ctl: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    if (!dpp) { perror("asset_ctl: dispatch_create_channel"); return 1; }
    name_attach_t *att = name_attach(dpp, name, 0);
    if (!att) { perror("asset_ctl: name_attach"); return 1; }
    if (att->chid != chid) { fprintf(stderr, "asset_ctl: name_attach used channel %d, not %d\n", att->chid, chid); return 1; }
    /* physics tick: a periodic CLOCK_MONOTONIC timer pulse into our own channel */
    int tcoid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (tcoid == -1) { perror("asset_ctl: ConnectAttach (tick)"); return 1; }
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, tcoid, g_prio, QS_PC_TICK, 0);
    timer_t timer;
    if (timer_create(CLOCK_MONOTONIC, &ev, &timer) == -1) { perror("asset_ctl: timer_create"); return 1; }
    struct itimerspec its = { { 0, (long)QS_ASSET_TICK_NS }, { 0, (long)QS_ASSET_TICK_NS } };

    /* ---- drop root: channel, name, timer and log thread are set up. The statusd link (its name_open)
     * and the snapshot come after, as the asset uid. */
    if (qs_drop_root("asset_ctl", (uid_t)g_run_uid, (gid_t)g_run_gid, AUX_PRIO, g_prio) != 0) return 1;
    g_statusd = qs_link_start(QS_CH_STATUSD, AUX_PRIO, LINK_TMO_MS);
    if (!g_statusd) { perror("asset_ctl: statusd link"); return 1; }

    qs_asset_snap_t prev;
    memset(&prev, 0, sizeof prev);
    int had = snap_open(id, &prev);
    uint64_t wall = qs_wall_ns(), mono = qs_now_ns();
    qs_asset_init(&g_a, &c, &pol, wall, mono);
    char resume_why[96] = "no snapshot";
    int resumed = 0;
    if (fresh) snprintf(resume_why, sizeof resume_why, "--fresh");
    else if (had == 1) resumed = qs_asset_resume(&g_a, &prev, wall, mono, resume_why, sizeof resume_why) == 0;
    if (resumed) {                           /* log transitions relative to the snapshot, not to a fresh start */
        g_last_wd = prev.wd;
        g_last_safe = prev.safe_reached;
        g_last_fault = prev.fault;
    }
    snap_write();
    if (timer_settime(timer, 0, &its, NULL) == -1) { perror("asset_ctl: timer_settime"); return 1; }
    struct sched_param got;
    int policy_got = 0;
    pthread_getschedparam(pthread_self(), &policy_got, &got);
    if (resumed)
        log_text("asset: resume id=%s age_ms=%.1f seq=%u level=%d state=%s pos_km=%.3f speed_kmh=%.1f t_cmd=%llu t_safe=%llu",
                 c.id, (double)(mono - prev.mono_ns) / 1e6, prev.seq, g_a.level, qs_asset_state_str(&g_a),
                 qs_asset_pos_km(&g_a), qs_asset_speed_kmh(&g_a), (unsigned long long)g_a.t_cmd_ns,
                 (unsigned long long)g_a.t_safe_ns);
    /* identity first (priority, the uid/gid it dropped to, the sender uids, resumed, state), the paths last */
    log_text("asset: start id=%s kind=%s index=%d name=%s prio=%d sched=%s uid=%d gid=%d svc_uid=%ld det_uid=%ld resumed=%d%s%s%s"
             " state=%s chan=fixed_priority tick_ms=%llu wd_ms=%llu station_km=%.3f pos_km=%.3f dir=%d speed_kmh=%.1f"
             " cruise_kmh=%.1f line=%s policy=%s",
             c.id, qs_asset_kind_name(c.kind), c.index, name, got.sched_priority, policy_got == SCHED_FIFO ? "FIFO" : "other",
             (int)getuid(), (int)getgid(), g_uids.service, g_uids.detector, resumed, resumed ? "" : " (",
             resumed ? "" : resume_why, resumed ? "" : ")", qs_asset_state_str(&g_a),
             (unsigned long long)(QS_ASSET_TICK_NS / 1000000ull), (unsigned long long)(QS_WD_TIMEOUT_NS / 1000000ull),
             c.station_km, qs_asset_pos_km(&g_a), c.dir, qs_asset_speed_kmh(&g_a), g_a.pol.train_cruise_kmh,
             line_ok ? line_path : "-", pol_src);
    report(wall);
    uint64_t next_status = mono + STATUS_NS, next_stats = mono + STATS_NS, next_alive = mono;
    /* S2 L6: qs/supervisor is opened by the helper thread, never by this loop */
    atomic_store_explicit(&g_sup_state, SUP_REQ, memory_order_release);
    sem_post(&g_sup_sem);
    uint64_t sup_req_at = mono, sup_retry = mono + SUP_RETRY_NS;
    int sup_logged = 0, sup_pend_logged = 0;
    int recv_fail = 0;

    union { struct _pulse pulse; uint16_t type; char buf[256]; } msg;
    while (!g_stop) {
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(chid, &msg, sizeof msg, &info);
        wall = qs_wall_ns();                   /* receipt time: first, before anything else */
        mono = qs_now_ns();
        if (rcvid == -1) {
            if (errno == EINTR) continue;
            int e = errno;
            if (recv_fail < RECV_FAIL_MAX || recv_fail % 1000 == 0)
                log_text("asset: MsgReceive: %s (failure %d in a row)", strerror(e), recv_fail + 1);
            if (++recv_fail == RECV_FAIL_MAX) {
                qs_asset_fault(&g_a, QS_FAULT_RECV, wall, mono);
                report(wall);
                snap_write();
            }
            if (recv_fail >= RECV_FAIL_MAX) {     /* let the FIFO 64 link thread carry the fault status */
                struct timespec bo = { 0, RECV_BACKOFF_NS };
                nanosleep(&bo, NULL);
            }
            continue;
        }
        recv_fail = 0;
        if (rcvid == 0) handle_pulse(&msg.pulse, wall, mono);
        else if (msg.type == _IO_CONNECT) {    /* defence in depth only: never reached on QNX 8.0, whose name_open
                                                * sends no _IO_CONNECT; the per-pulse check above is H1 (KL-10) */
            struct _client_info ci;
            if (ConnectClientInfo(info.scoid, &ci, 0) == 0 && qs_ok_asset_peer((long)ci.cred.euid, &g_uids))
                MsgReply(rcvid, EOK, NULL, 0);
            else MsgError(rcvid, EPERM);
        }
        else MsgError(rcvid, ENOSYS);          /* an asset takes pulses only */
        report(wall);
        snap_write();
        if (mono >= next_status) {
            next_status = mono + STATUS_NS;
            send_status(wall);
        }
        {   /* the helper's answer (S2 L6) */
            int st = atomic_load_explicit(&g_sup_state, memory_order_acquire);
            if (st >= -1) {
                atomic_store_explicit(&g_sup_state, SUP_IDLE, memory_order_relaxed);
                sup_pend_logged = 0;
                if (st >= 0) {
                    if (g_sup_coid >= 0) name_close(st);       /* cannot happen (one request at a time); never leak */
                    else {
                        g_sup_coid = st;
                        next_alive = mono;                     /* the first ALIVE goes out now, as when the loop opened it */
                        if (sup_logged) { log_text("asset: qs/supervisor reopened: QS_PC_ALIVE resumed"); sup_logged = 0; }
                    }
                } else {
                    sup_retry = mono + SUP_RETRY_NS;
                    if (!sup_logged) { log_text("asset: no qs/supervisor (%s): QS_PC_ALIVE retried every 2 s", strerror(atomic_load_explicit(&g_sup_err, memory_order_relaxed))); sup_logged = 1; }
                }
            } else if (st == SUP_REQ && !sup_pend_logged && !sup_logged && mono >= sup_req_at + SUP_RETRY_NS) {
                log_text("asset: qs/supervisor open pending for over 2 s (it has not answered the connect)");   /* M2: once */
                sup_pend_logged = 1;
                sup_logged = 1;                        /* N2: a later success logs 'reopened', a later failure stays silent */
            }
        }
        if (mono >= next_alive) {              /* the supervisor's stall watch: straight to it, not via statusd */
            next_alive = mono + ALIVE_NS;
            unsigned bits = (unsigned)(g_a.level & QS_ALIVE_LEVEL_MASK) | (g_a.hb_level >= 1 ? QS_ALIVE_EVENT : 0) |
                            (g_a.wd ? QS_ALIVE_WD : 0);
            /* run 4, N4-2: EAGAIN (no pulse memory) keeps the connection for the next period; a dead or
             * replaced supervisor (EBADF / ESRCH ...) closes it, and name_open is retried every 2 s by the
             * helper thread (S2 L6). Logged once per outage. */
            int idle = SUP_IDLE;
            if (g_sup_coid < 0 && mono >= sup_retry &&
                atomic_compare_exchange_strong_explicit(&g_sup_state, &idle, SUP_REQ, memory_order_acq_rel, memory_order_relaxed)) {
                sup_req_at = mono;
                sem_post(&g_sup_sem);
            }
            if (g_sup_coid >= 0 && MsgSendPulse(g_sup_coid, QS_PRIO_SUPERVISOR, QS_PC_ALIVE, (int)bits) == -1 && errno != EAGAIN) {
                if (!sup_logged) { log_text("asset: QS_PC_ALIVE: %s: qs/supervisor closed, reopened every 2 s", strerror(errno)); sup_logged = 1; }
                name_close(g_sup_coid);
                g_sup_coid = -1;
                sup_retry = mono + SUP_RETRY_NS;
            }
        }
        if (g_verbose && mono >= next_stats) {
            next_stats = mono + STATS_NS;
            log_text("asset: stats id=%s state=%s level=%d hb=%u decisions=%u resets=%u reset_refused=%u ticks=%u dropped=%u"
                     " bad=%u wd_trips=%u faults=%u statusd_dropped=%u", g_a.cfg.id, qs_asset_state_str(&g_a), g_a.level,
                     g_n_hb, g_n_dec, g_n_reset, g_n_refused, g_n_tick, g_n_drop, g_n_bad, g_a.n_wd_trips, g_a.n_faults,
                     qs_link_dropped(g_statusd));
        }
    }
    timer_delete(timer);
    log_text("asset: exit id=%s state=%s level=%d hb=%u decisions=%u resets=%u reset_refused=%u ticks=%u pulse_dropped=%u"
             " bad_level=%u wd_trips=%u faults=%u status=%u statusd_dropped=%u log_dropped=%u", g_a.cfg.id,
             qs_asset_state_str(&g_a), g_a.level, g_n_hb, g_n_dec, g_n_reset, g_n_refused, g_n_tick, g_n_drop, g_n_bad,
             g_a.n_wd_trips, g_a.n_faults, g_n_status, qs_link_dropped(g_statusd), atomic_load(&g_ldrop));
    atomic_store(&g_log_final, 1);
    for (int i = 0; i < 50 && !atomic_load(&g_log_done); i++) {
        struct timespec ts = { 0, 10000000L };
        nanosleep(&ts, NULL);
    }
    qs_link_flush(g_statusd, 300);
    name_detach(att, 0);
    return 0;
}
