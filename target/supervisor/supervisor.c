/* supervisor: QuakeStop's process supervisor (QNX 8.0). The decisions live in sup_core.c (portable,
 * host-tested); this file is the QNX glue.
 *
 * Usage: supervisor [-c /data/quakestop/procs.conf] [-p 64] [-s service_uid] [-v]
 *
 *  - Runs as root: the documented launcher exception (it spawns children as root so they can set up
 *    before their own drop, spawns under other uids, signals them, and needs
 *    PROCMGR_EVENT_PROCESS_DEATH, a privileged event). Every other QuakeStop process drops root after
 *    setup (common/qs_priv.h). After its own setup the supervisor denies and locks the root
 *    abilities that neither it nor any child uses (lock_unused_abilities: port I/O, interrupts,
 *    physical memory, reboot, clock setting, CPU modes and run states, sysconf/resource-db changes,
 *    power, hypervisor, swap, mounts, chroot, tracing, cross-process debug and memory reads,
 *    containers), with PROCMGR_AOP_INHERIT_YES so every child starts without them too. QNX 8.0 has
 *    no key-data ability to deny. It keeps what it uses: spawn (with uid/gid), signals, process
 *    events, channels and connections, path space, timers, and PROCMGR_AID_PRIORITY restricted to
 *    64..(the table's highest priority, 70 shipped) and locked. SCHED_FIFO 64 (the privileged band,
 *    under the stop path: detector 70, station_rm 68, replayer 67, assets 65), memory locked. Why 64:
 *    above everything that is not on the decision path and above every non-root process (statusd 30,
 *    forecaster 20, the cpu_hog drill's load 15, any local spinner <= 63), so a restart is never
 *    delayed by the load it is meant to survive; below the decision path, so supervising never
 *    preempts a decision.
 *  - procs.conf (schema: docs/procs-conf.md) must be a regular root-owned file, not group/world
 *    writable; each binary it names must be too (root-owned, not g/o-writable) or it is not spawned.
 *  - Channel qs/supervisor (name_attach, _NTO_CHF_FIXED_PRIORITY: messages run at the supervisor's
 *    priority, not the sender's). Senders: root or the service uid (-s, default 1002) by
 *    ConnectClientInfo; others get EPERM. The asset controllers may also connect, to send QS_PC_ALIVE
 *    every 500 ms (accepted from an asset uid whose pid the supervisor spawned): the stall watch
 *    (sup_core.h) runs on those pulses only, never on statuses relayed by statusd (N3). Accepted: qs_sup_cmd_t (statusd's replay/drill/stop,
 *    answered at once with qs_sup_reply_t: statusd's MsgSend is bounded at 500 ms) and the status
 *    copies statusd forwards (decision, trigger, asset, replay, detector note), answered EOK.
 *  - Children: posix_spawn with POSIX_SPAWN_SETSCHEDULER | SETSCHEDPARAM (policy and priority from
 *    procs.conf), SETSIGMASK (empty), SETSIGDEF (SIGTERM/SIGINT/SIGHUP/SIGPIPE/SIGCHLD default) and
 *    SETCRED for a non-root uid; stdin /dev/null, stdout/stderr inherited (start.sh's log).
 *  - Deaths: procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH) delivers a pulse on any process
 *    death; waitpid(WNOHANG) reaps ours. The 50 ms timer pulse reaps too (a missed event costs at
 *    most one tick) and drives backoff, the replay phases and the drills.
 *  - Statuses out: a qs_link to qs/statusd (FIFO 64, above any non-root load, drop-oldest, never blocks this
 *    loop): one process line per change, the drill start/end lines, and a line for the supervisor
 *    itself. When statusd (re)starts the whole table is resent (its table is empty).
 *  - SIGTERM / SIGINT: stop the children in reverse table order (SIGTERM, SIGKILL after 2 s), then
 *    exit. Logs go to stdout and slog2 (buffer set "quakestop_supervisor"). */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <devctl.h>
#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/slog2.h>
#include <sys/stat.h>
#include <sys/wait.h>

#include "qs_proto.h"
#include "qs_time.h"
#include "qs_devctl.h"
#include "qs_link.h"
#include "qs_senders.h"
#include "qs_trust.h"
#include "sup_core.h"

#define CONF_DEFAULT   "/data/quakestop/procs.conf"
#define PC_DEATH       (_PULSE_CODE_MINAVAIL + 1)
/* its qs_link threads (qs/statusd, each qs/asset/<id>): QS_PRIO_STOP_AUX 64, like every thread of a stop-path
 * process (docs/priorities.md): a killed or stopping supervisor is reaped at once under any non-root load */
#define LINK_PRIO      QS_PRIO_AUX_FOR(g_prio)
#define LINK_TMO_MS    200
#define RESEND_1_NS    1500000000ull     /* table resends after statusd (re)starts */
#define RESEND_2_NS    4000000000ull

static volatile sig_atomic_t g_stop;
static int g_prio = QS_PRIO_SUPERVISOR, g_verbose;   /* 64: the privileged band, under the stop path */
static pid_t g_self_pid;                 /* its own tick / death pulses come from this pid (L-e) */
static uint32_t g_pulse_rejected;        /* tick / death pulses from another pid (N4-3) */
static int g_tick_seen;                  /* an own tick was accepted (start-up check, N4-3) */
static long g_svc_uid = 1002;
static slog2_buffer_t g_slog;
static qs_link_t *g_st_link;              /* -> qs/statusd */
static qs_link_t *g_as_link[QS_SUP_MAX_AS];
static char g_as_id[QS_SUP_MAX_AS][QS_SUP_NAME_MAX];
static int g_n_as;
static qs_process_status_t g_last[QS_SUP_MAX_PROC];   /* last status per table entry (for resends) */
static int g_have_last[QS_SUP_MAX_PROC];
static uint64_t g_resend_at[2];
static qs_sup_t g_sup;
static qs_sup_conf_t g_conf;

static void on_signal(int sig) { (void)sig; g_stop = 1; }

static void logf_(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void logf_(const char *fmt, ...)
{
    char line[320];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    puts(line);
    fflush(stdout);
    if (g_slog) slog2c(g_slog, 0, SLOG2_INFO, line);
}

static void log_init(void)
{
    slog2_buffer_set_config_t c;
    memset(&c, 0, sizeof c);
    c.num_buffers = 1;
    c.buffer_set_name = "quakestop_supervisor";
    c.verbosity_level = SLOG2_INFO;
    c.buffer_config[0].buffer_name = "supervisor";
    c.buffer_config[0].num_pages = 8;
    if (slog2_register(&c, &g_slog, 0) == -1) { perror("supervisor: slog2_register (stdout only)"); g_slog = NULL; }
}

/* a root-owned regular file, not writable by group or others (what a root process may trust):
 * common/qs_trust.c, shared with statusd (security gate 1 run 4) */
static int trusted_file(const char *path, const char **why) { return qs_trusted_file(path, why); }

/* ================================================================== ops */
static int op_spawn(void *ctx, const qs_sup_proc_cfg_t *c, char *const argv[])
{
    (void)ctx;
    const char *why = "";
    int t = trusted_file(c->path, &why);
    if (t != 0) {
        if (t != -ENOENT || !c->optional) logf_("supervisor: refusing to spawn %s: %s %s", c->name, c->path, why);
        return t;
    }
    posix_spawnattr_t a;
    posix_spawn_file_actions_t fa;
    posix_spawnattr_init(&a);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    uint32_t xf = POSIX_SPAWN_SETSCHEDULER | POSIX_SPAWN_SETSCHEDPARAM | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;
    int pol = c->policy == QS_POL_RR ? SCHED_RR : c->policy == QS_POL_OTHER ? SCHED_OTHER : SCHED_FIFO;
    struct sched_param sp = { .sched_priority = c->prio };
    posix_spawnattr_setschedpolicy(&a, pol);
    posix_spawnattr_setschedparam(&a, &sp);
    sigset_t none, def;
    sigemptyset(&none);
    posix_spawnattr_setsigmask(&a, &none);
    sigemptyset(&def);
    sigaddset(&def, SIGTERM);
    sigaddset(&def, SIGINT);
    sigaddset(&def, SIGHUP);
    sigaddset(&def, SIGPIPE);
    sigaddset(&def, SIGCHLD);
    posix_spawnattr_setsigdefault(&a, &def);
    if (c->uid != 0 || c->gid != 0) {
        xf |= POSIX_SPAWN_SETCRED;                  /* 0x80000: an xflag (does not fit setflags' short) */
        posix_spawnattr_setcred(&a, (uid_t)c->uid, (gid_t)c->gid);
    }
    posix_spawnattr_setxflags(&a, xf);
    pid_t pid = -1;
    extern char **environ;
    int rc = posix_spawn(&pid, c->path, &fa, &a, argv, environ);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&a);
    if (rc != 0) return -rc;
    if (c->role == QS_ROLE_STATUSD) {               /* its table is empty: resend ours once it is up */
        uint64_t now = qs_now_ns();
        g_resend_at[0] = now + RESEND_1_NS;
        g_resend_at[1] = now + RESEND_2_NS;
    }
    return (int)pid;
}

static int op_kill(void *ctx, int pid, int sig)
{
    (void)ctx;
    if (pid <= 1) return -EINVAL;
    return kill((pid_t)pid, sig) == 0 ? 0 : -errno;
}

static int op_event_stations(void *ctx, const char *corpus, const char *event, char st[][QS_SUP_ST_MAX], int max,
                             const char **why)
{
    (void)ctx;
    if (!qs_sup_id_ok(event)) { *why = "bad event id"; return -1; }
    char dir[QS_SUP_PATH_MAX + QS_SUP_EVENT_MAX + 4], path[sizeof dir + 300];
    snprintf(dir, sizeof dir, "%s/%s", corpus, event);
    DIR *d = opendir(dir);
    if (!d) { *why = "no such corpus event"; return -1; }
    snprintf(path, sizeof path, "%s/event.conf", dir);
    struct stat sb;
    if (stat(path, &sb) == -1 || !S_ISREG(sb.st_mode)) { closedir(d); *why = "event.conf missing"; return -1; }
    int n = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL && n < max) {
        size_t l = strlen(e->d_name);
        if (l < 5 || strcmp(e->d_name + l - 4, ".qsr") != 0) continue;
        snprintf(path, sizeof path, "%s/%s", dir, e->d_name);
        int fd = open(path, O_RDONLY | O_NOFOLLOW);
        if (fd < 0) continue;
        unsigned char hdr[64];
        ssize_t r = read(fd, hdr, sizeof hdr);
        close(fd);
        char id[QS_SUP_ST_MAX];
        if (r < 20 || qs_sup_qsr_station(hdr, (size_t)r, id) != 0) continue;
        int dup = 0;
        for (int i = 0; i < n; i++) if (!strcmp(st[i], id)) dup = 1;
        if (!dup) snprintf(st[n++], QS_SUP_ST_MAX, "%s", id);
    }
    closedir(d);
    if (n < 1) { *why = "no .qsr stations in the event"; return -1; }
    qs_sup_sort_stations(st, n);
    return n;
}

static int op_devs_ready(void *ctx, const char (*st)[QS_SUP_ST_MAX], int n)
{
    (void)ctx;
    for (int i = 0; i < n; i++) {
        char p[64];
        struct stat sb;
        snprintf(p, sizeof p, "/dev/qs/station/%s", st[i]);
        if (stat(p, &sb) == -1) return 0;
    }
    return 1;
}

static int op_inject(void *ctx, const char *station, unsigned mode)
{
    (void)ctx;
    char p[64];
    snprintf(p, sizeof p, "/dev/qs/station/%s", station);
    int fd = open(p, O_RDONLY);
    if (fd < 0) { logf_("supervisor: inject %s: open: %s", p, strerror(errno)); return -1; }
    qs_inject_cmd_t cmd = { mode, 0 };
    int rc = devctl(fd, DCMD_QS_INJECT, &cmd, sizeof cmd, NULL);
    close(fd);
    if (rc != EOK) { logf_("supervisor: inject %s mode %u: %s", p, mode, strerror(rc)); return -1; }
    return 0;
}

static int op_reset_assets(void *ctx, const char (*ids)[QS_SUP_NAME_MAX], int n)
{
    (void)ctx;
    int ok = 0;
    for (int i = 0; i < n; i++)
        for (int k = 0; k < g_n_as; k++) {
            if (strcmp(ids[i], g_as_id[k]) || !g_as_link[k]) continue;
            int coid = qs_link_coid(g_as_link[k]);
            if (coid < 0) break;
            if (MsgSendPulse(coid, QS_PRIO_ASSET, QS_PC_RESET, 0) == 0) ok++;   /* the asset's own priority */
            else qs_link_broken(g_as_link[k], errno);   /* restarted asset: the link reopens */
            break;
        }
    return ok;
}

static void self_status(void)
{
    qs_process_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_PROCESS;
    m.source = (uint16_t)g_conf.n;
    m.pid = (uint32_t)getpid();
    m.t_ns = qs_wall_ns();
    m.prio = (int16_t)g_prio;
    m.policy = QS_POL_FIFO;
    m.state = QS_PROC_RUNNING;
    snprintf(m.name, sizeof m.name, "supervisor");
    if (g_st_link) qs_link_post(g_st_link, &m, sizeof m);
}

static void op_process_status(void *ctx, const qs_process_status_t *m)
{
    (void)ctx;
    if (m->source < QS_SUP_MAX_PROC) { g_last[m->source] = *m; g_have_last[m->source] = 1; }
    if (g_st_link) qs_link_post(g_st_link, m, sizeof *m);
}

static void op_drill_status(void *ctx, const qs_drill_status_t *m)
{
    (void)ctx;
    if (g_st_link) qs_link_post(g_st_link, m, sizeof *m);
}

static void op_replay_status(void *ctx, const qs_replay_status_t *m)
{
    (void)ctx;
    if (g_st_link) qs_link_post(g_st_link, m, sizeof *m);
}

static void op_log(void *ctx, const char *line)
{
    (void)ctx;
    logf_("%s", line);
}

static const qs_sup_ops_t OPS = { op_spawn, op_kill, op_event_stations, op_devs_ready, op_inject, op_reset_assets,
                                  op_process_status, op_drill_status, op_log, op_replay_status };

static void resend_table(void)
{
    self_status();
    for (int i = 0; i < g_conf.n && i < QS_SUP_MAX_PROC; i++)
        if (g_have_last[i] && g_st_link) qs_link_post(g_st_link, &g_last[i], sizeof g_last[i]);
}

/* ================================================================== deaths */
static void reap(void)
{
    for (;;) {
        int st = 0;
        pid_t pid = waitpid(-1, &st, WNOHANG);
        if (pid <= 0) break;
        int sig = WIFSIGNALED(st), code = sig ? WTERMSIG(st) : WIFEXITED(st) ? WEXITSTATUS(st) : -1;
        qs_sup_on_death(&g_sup, (int)pid, sig, code, qs_now_ns(), qs_wall_ns());
    }
}

/* ================================================================== messages */
static int sender_ok(int scoid, uid_t *euid, pid_t *pid)
{
    struct _client_info ci;
    if (ConnectClientInfo(scoid, &ci, 0) == -1) { *euid = (uid_t)-1; *pid = -1; return 0; }
    *euid = ci.cred.euid;
    *pid = ci.pid;
    qs_uids_t u;
    qs_uids_default(&u);
    u.service = g_svc_uid > 0 ? g_svc_uid : -1;
    return qs_ok_supervisor((long)ci.cred.euid, &u);     /* root or statusd's uid (qs_senders.h) */
}

static void on_cmd(rcvid_t rcvid, const qs_sup_cmd_t *m)
{
    qs_sup_reply_t r;
    memset(&r, 0, sizeof r);
    r.req = m->req;
    char arg[sizeof m->arg];
    memcpy(arg, m->arg, sizeof arg);
    arg[sizeof arg - 1] = 0;
    r.status = qs_sup_command(&g_sup, m->op, arg, r.detail, sizeof r.detail, qs_now_ns(), qs_wall_ns());
    r.detail[sizeof r.detail - 1] = 0;
    for (char *p = r.detail; *p; p++) if (*p < 0x20 || *p > 0x7e) *p = '?';
    MsgReply(rcvid, EOK, &r, sizeof r);
    logf_("supervisor: command op=%u req=%u -> status=%d detail=%s", (unsigned)m->op, (unsigned)m->req, (int)r.status, r.detail);
}

static void usage(void)
{
    fprintf(stderr, "usage: supervisor [-c procs.conf] [-p 64] [-s service_uid] [-v]\n");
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

/* Root abilities the supervisor never uses and no child needs: denied for root and non-root, locked,
 * inherited across posix_spawn (all children start as root and set up before their own drop).
 * Plain PROCMGR_AID_EOL ends the list: every ability not named here is left as it is. */
static int lock_unused_abilities(void)
{
    const unsigned op = PROCMGR_ADN_ROOT | PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY | PROCMGR_AOP_LOCK |
                        PROCMGR_AOP_INHERIT_YES;
    int rc = procmgr_ability(0,
        op | PROCMGR_AID_IO, op | PROCMGR_AID_INTERRUPT, op | PROCMGR_AID_MEM_PHYS, op | PROCMGR_AID_MEM_ADD,
        op | PROCMGR_AID_REBOOT, op | PROCMGR_AID_CLOCKSET, op | PROCMGR_AID_CPUMODE, op | PROCMGR_AID_RUNSTATE,
        op | PROCMGR_AID_RUNSTATE_BURST, op | PROCMGR_AID_CONFSET, op | PROCMGR_AID_RSRCDBMGR, op | PROCMGR_AID_POWER,
        op | PROCMGR_AID_HYP, op | PROCMGR_AID_SWAP, op | PROCMGR_AID_MOUNTIFS, op | PROCMGR_AID_CHROOT,
        op | PROCMGR_AID_TRACE, op | PROCMGR_AID_XPROCESS_DEBUG, op | PROCMGR_AID_XPROCESS_MEM_READ,
        op | PROCMGR_AID_CONTAINER_CREATE, op | PROCMGR_AID_CONTAINER_DESTROY, op | PROCMGR_AID_SETCONTAINERID,
        PROCMGR_AID_EOL);
    if (rc != EOK) { logf_("supervisor: procmgr_ability(lock unused root abilities): %s", strerror(rc)); return -1; }
    return 0;
}

/* PROCMGR_AID_PRIORITY (root) for [64, hi] only, locked, not inherited (H1): hi = the highest priority
 * of the table and its own, so it can still spawn the stop path (70 at most when shipped) and never
 * above it. Below 64 no ability is needed. */
static int lock_priority(int hi)
{
    if (hi <= QS_PRIO_UNPRIV_MAX) hi = QS_PRIO_UNPRIV_MAX + 1;
    int rc = procmgr_ability(0, PROCMGR_ADN_ROOT | PROCMGR_AOP_ALLOW | PROCMGR_AID_PRIORITY,
                             PROCMGR_ADN_ROOT | PROCMGR_AOP_SUBRANGE | PROCMGR_AOP_LOCK | PROCMGR_AID_PRIORITY,
                             (uint64_t)(QS_PRIO_UNPRIV_MAX + 1), (uint64_t)hi, PROCMGR_AID_EOL);
    if (rc != EOK) { logf_("supervisor: procmgr_ability(PRIORITY 64..%d only): %s", hi, strerror(rc)); return -1; }
    return 0;
}

int main(int argc, char **argv)
{
    const char *confp = CONF_DEFAULT;
    int opt;
    while ((opt = getopt(argc, argv, "c:p:s:v")) != -1) {
        switch (opt) {
        case 'c': confp = optarg; break;
        case 'p': g_prio = (int)num_arg(optarg, 1, 254); break;
        case 's': g_svc_uid = num_arg(optarg, 0, 65535); break;
        case 'v': g_verbose = 1; break;
        default: usage();
        }
    }
    if (optind != argc) usage();
    setvbuf(stdout, NULL, _IOLBF, 0);
    g_self_pid = getpid();
    if (geteuid() != 0) { fprintf(stderr, "supervisor: must run as root (spawns under other uids, process-death events)\n"); return 1; }

    /* ---- procs.conf: trusted (root-owned, not g/o-writable) and parsed before anything starts */
    const char *why = "";
    static char text[QS_CONF_FILE_MAX + 1];
    long n = qs_trusted_read(confp, text, sizeof text, &why);   /* the checks statusd applies too */
    if (n < 0) { fprintf(stderr, "supervisor: %s: %s\n", confp, why); return 1; }
    char err[200];
    if (qs_sup_conf_parse(text, &g_conf, err, sizeof err) != 0) { fprintf(stderr, "supervisor: %s: %s\n", confp, err); return 1; }

    /* ---- one supervisor only */
    int other = name_open(QS_CH_SUPERVISOR, 0);
    if (other != -1) { name_close(other); fprintf(stderr, "supervisor: another supervisor owns %s: not starting\n", QS_CH_SUPERVISOR); return 1; }

    log_init();
    if (mlockall(MCL_CURRENT | MCL_FUTURE) == -1) perror("supervisor: mlockall (continuing)");
    struct sched_param sp = { .sched_priority = g_prio };
    if ((errno = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp)) != EOK) perror("supervisor: SCHED_FIFO");

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY | _NTO_CHF_DISCONNECT);
    if (chid == -1) { perror("supervisor: ChannelCreate"); return 1; }
    dispatch_t *dpp = dispatch_create_channel(chid, DISPATCH_FLAG_NOLOCK);
    if (!dpp) { perror("supervisor: dispatch_create_channel"); return 1; }
    name_attach_t *att = name_attach(dpp, QS_CH_SUPERVISOR, 0);
    if (!att) { perror("supervisor: name_attach qs/supervisor"); return 1; }
    int scoid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (scoid == -1) { perror("supervisor: ConnectAttach"); return 1; }

    struct sigevent tev;
    SIGEV_PULSE_INIT(&tev, scoid, g_prio, QS_PC_TICK, 0);
    timer_t timer;
    if (timer_create(CLOCK_MONOTONIC, &tev, &timer) == -1) { perror("supervisor: timer_create"); return 1; }

    struct sigevent dev;
    SIGEV_PULSE_INIT(&dev, scoid, g_prio, PC_DEATH, 0);
    if (MsgRegisterEvent(&dev, SYSMGR_COID) == -1) logf_("supervisor: MsgRegisterEvent (death pulse): %s (using it unregistered)", strerror(errno));
    int death_id = procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH, &dev);
    if (death_id == -1) logf_("supervisor: procmgr_event_notify_add(PROCESS_DEATH): %s: deaths seen by the 50 ms tick only", strerror(errno));

    /* ---- links (their threads start now, at FIFO 64) */
    g_st_link = qs_link_start(QS_CH_STATUSD, LINK_PRIO, LINK_TMO_MS);
    if (!g_st_link) logf_("supervisor: qs_link qs/statusd: %s (no process lines)", strerror(errno));
    for (int i = 0; i < g_conf.n && g_n_as < QS_SUP_MAX_AS; i++) {
        if (g_conf.p[i].role != QS_ROLE_ASSET) continue;
        char name[64];
        snprintf(name, sizeof name, "%s%s", QS_CH_ASSET_PREFIX, g_conf.p[i].asset);
        snprintf(g_as_id[g_n_as], QS_SUP_NAME_MAX, "%s", g_conf.p[i].asset);
        g_as_link[g_n_as++] = qs_link_start(name, LINK_PRIO, LINK_TMO_MS);
    }

    /* ---- the launcher exception: stays root, minus what it never uses (children inherit the denial) */
    if (lock_unused_abilities() != 0) return 1;
    int prio_hi = g_prio;
    for (int i = 0; i < g_conf.n; i++) if (g_conf.p[i].prio > prio_hi) prio_hi = g_conf.p[i].prio;
    if (lock_priority(prio_hi) != 0) return 1;

    struct sched_param got;
    int pol = 0;
    pthread_getschedparam(pthread_self(), &pol, &got);
    logf_("supervisor: start pid=%d conf=%s processes=%d prio=%d sched=%s svc_uid=%ld death_events=%s chan=fixed_priority"
          " abilities=locked_unused prio_max=%d",
          (int)getpid(), confp, g_conf.n, got.sched_priority, pol == SCHED_FIFO ? "FIFO" : "other", g_svc_uid,
          death_id == -1 ? "no" : "yes", prio_hi);

    union { struct _pulse pulse; uint16_t type; qs_sup_cmd_t cmd; char buf[QS_ST_MSG_MAX]; } msg;
    qs_sup_init(&g_sup, &g_conf, &OPS, NULL, qs_now_ns(), qs_wall_ns());
    self_status();

    /* ---- its own tick must arrive and be accepted (L-e's pid check) before anything is spawned (run 4,
     * N4-3): a supervisor that cannot tick would never restart anything. Within 1 s, or exit 1, loudly. */
    struct itimerspec its = { { 0, (long)QS_SUP_TICK_NS }, { 0, (long)QS_SUP_TICK_NS } };
    if (timer_settime(timer, 0, &its, NULL) == -1) { perror("supervisor: timer_settime"); return 1; }
    uint64_t tick_deadline = qs_now_ns() + QS_NS_PER_S;
    while (!g_tick_seen) {
        uint64_t now = qs_now_ns();
        if (now >= tick_deadline) break;
        uint64_t to = tick_deadline - now;
        struct _msg_info info;
        TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_RECEIVE, NULL, &to, NULL);
        rcvid_t r = MsgReceive(chid, &msg, sizeof msg, &info);
        if (r == -1) continue;                       /* ETIMEDOUT / EINTR: the deadline decides */
        if (r > 0) { MsgError(r, EAGAIN); continue; }  /* nothing is up yet to talk to */
        if (msg.pulse.code != QS_PC_TICK) continue;
        struct _client_info ci;
        int ok_ci = ConnectClientInfo(msg.pulse.scoid, &ci, 0) == 0;
        if (ok_ci && ci.pid == g_self_pid) g_tick_seen = 1;
        else if (++g_pulse_rejected <= 5 || g_pulse_rejected % 100 == 0)   /* S2 L3: bounded log, one ConnectClientInfo */
            logf_("supervisor: start-up tick from pid %d rejected (own pid %d) (count %u)", ok_ci ? (int)ci.pid : -1,
                  (int)g_self_pid, (unsigned)g_pulse_rejected);
    }
    if (!g_tick_seen) {
        logf_("supervisor: FATAL: no own tick accepted within 1 s of start (ConnectClientInfo on its own timer "
              "pulse did not give pid %d): it could not supervise; exiting before spawning anything", (int)g_self_pid);
        fprintf(stderr, "supervisor: FATAL: no own tick accepted within 1 s: exit 1\n");
        return 1;
    }
    qs_sup_boot(&g_sup, qs_now_ns(), qs_wall_ns());

    int stopping = 0;
    for (;;) {
        if (g_stop && !stopping) {
            stopping = 1;
            qs_sup_shutdown(&g_sup, qs_now_ns(), qs_wall_ns());
        }
        if (stopping && qs_sup_shutdown_done(&g_sup)) break;
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(chid, &msg, sizeof msg, &info);
        if (rcvid == -1) {
            if (errno != EINTR) { logf_("supervisor: MsgReceive: %s", strerror(errno)); struct timespec ts = { 0, 10000000L }; nanosleep(&ts, NULL); }
            continue;
        }
        if (rcvid == 0) {
            if (msg.pulse.code == QS_PC_TICK || msg.pulse.code == PC_DEATH) {
                /* run 3, L-e: its own timer / death-event pulses only (they come on its own side-channel
                 * connection); a tick sent by a peer is ignored. A death missed this way is still found
                 * by the next own tick's reap(). */
                struct _client_info ci;
                int cerr = ConnectClientInfo(msg.pulse.scoid, &ci, 0) != 0;
                if (cerr || ci.pid != g_self_pid) {          /* counted; logged first 5, then every 100th (N4-3) */
                    if (++g_pulse_rejected <= 5 || g_pulse_rejected % 100 == 0)
                        logf_("supervisor: %s pulse rejected: sender pid %d, own pid %d (count %u)",
                              msg.pulse.code == QS_PC_TICK ? "tick" : "death", cerr ? -1 : (int)ci.pid, (int)g_self_pid,
                              (unsigned)g_pulse_rejected);
                    continue;
                }
                reap();
                if (msg.pulse.code == QS_PC_TICK) {
                    uint64_t now = qs_now_ns();
                    qs_sup_tick(&g_sup, now, qs_wall_ns());
                    for (int k = 0; k < 2; k++)
                        if (g_resend_at[k] && now >= g_resend_at[k]) { g_resend_at[k] = 0; resend_table(); }
                }
            } else if (msg.pulse.code == QS_PC_ALIVE) {     /* an asset's liveness (N3): its uid and our pid */
                struct _client_info ci;
                qs_uids_t u;
                qs_uids_default(&u);
                if (ConnectClientInfo(msg.pulse.scoid, &ci, 0) == 0 &&
                    qs_ok_supervisor_pulse(QS_PC_ALIVE, (long)ci.cred.euid, &u))
                    qs_sup_on_alive(&g_sup, (int)ci.pid, (unsigned)msg.pulse.value.sival_int, qs_now_ns(), qs_wall_ns());
            } else if (msg.pulse.code == _PULSE_CODE_DISCONNECT) ConnectDetach(msg.pulse.scoid);
            continue;
        }
        size_t len = info.msglen < (ssize_t)sizeof msg ? (size_t)info.msglen : sizeof msg;
        uid_t euid;
        pid_t spid;
        if (msg.type == _IO_CONNECT) {                 /* root, statusd, or an asset (its ALIVE pulses only). Defence in
                                                        * depth only: QNX 8.0's name_open sends no _IO_CONNECT; every
                                                        * message is checked by sender_ok, ALIVE per pulse (KL-10) */
            struct _client_info ci;
            qs_uids_t u;
            qs_uids_default(&u);
            u.service = g_svc_uid > 0 ? g_svc_uid : -1;
            if (ConnectClientInfo(info.scoid, &ci, 0) == 0 && qs_ok_supervisor_peer((long)ci.cred.euid, &u)) MsgReply(rcvid, EOK, NULL, 0);
            else MsgError(rcvid, EPERM);
            continue;
        }
        if (!sender_ok(info.scoid, &euid, &spid)) {
            MsgError(rcvid, EPERM);
            if (g_verbose) logf_("supervisor: refused sender pid=%d euid=%d", (int)spid, (int)euid);
            continue;
        }
        if (info.srcmsglen > (ssize_t)sizeof msg) { MsgError(rcvid, EMSGSIZE); continue; }
        if (msg.type == QS_SUP_CMD) {
            if (len < sizeof(qs_sup_cmd_t)) { MsgError(rcvid, EBADMSG); continue; }
            on_cmd(rcvid, &msg.cmd);
            continue;
        }
        if (msg.type == QS_ST_DECISION || msg.type == QS_ST_TRIGGER || msg.type == QS_ST_ASSET ||
            msg.type == QS_ST_REPLAY || msg.type == QS_ST_DETNOTE) {
            MsgReply(rcvid, EOK, NULL, 0);
            qs_sup_on_status(&g_sup, msg.buf, len, qs_now_ns(), qs_wall_ns());
            reap();                                  /* a replayer END often races its own death */
            continue;
        }
        MsgError(rcvid, ENOSYS);
    }
    logf_("supervisor: exit (all children stopped)");
    if (death_id != -1) procmgr_event_notify_delete(death_id);
    timer_delete(timer);
    if (g_st_link) qs_link_flush(g_st_link, 300);
    name_detach(att, 0);
    return 0;
}
