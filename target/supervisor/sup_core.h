/* sup_core: the QuakeStop supervisor's portable core (C11 + POSIX, no QNX, no malloc, no I/O).
 * Host-tested in supervisor/tests/test_sup.c; supervisor/supervisor.c is the QNX glue (posix_spawn,
 * procmgr_event_notify, pulses, devctl) and reaches the system only through qs_sup_ops_t.
 *
 * What the core decides:
 *  - procs.conf (docs/procs-conf.md): the process table, parsed and validated (qs_sup_conf_parse).
 *  - Each process's life: running / dead / restarting / backoff / stalled (an asset that went silent:
 *    QS_SUP_STALL_*; see qs_sup_on_status). A death the supervisor did not ask
 *    for restarts a restart=always process after a backoff of 0.1, 0.2, 0.4 ... s, capped at 5 s;
 *    the streak resets once the process has stayed up QS_SUP_STABLE_NS (10 s). QS_SUP_STORM_N (5)
 *    restarts within QS_SUP_STORM_WINDOW_NS (30 s) is a restart_storm (logged, flag in the process
 *    status) until the process stays up 10 s. Nothing is restarted while the supervisor shuts down;
 *    shutdown stops the children in reverse table order (SIGTERM, SIGKILL after 2 s).
 *  - Replays (statusd's `replay <event>`): station_rm and the detector are restarted for exactly
 *    that event's stations (sorted NET.STA, the order statusd's scan of /dev/qs/station gives), then
 *    the replayer runs. Explicit phases stepped by qs_sup_tick() with time and qs_sup_on_death().
 *  - Drills: a replay of the drill event (procs.conf drill_event) with faults injected at fixed
 *    offsets from a clean baseline of the same event, the pass/fail evaluation (qs_sup_drill_eval)
 *    computed from the binary statuses statusd copies to qs/supervisor (qs_sup_on_status).
 * Times: `mono` is CLOCK_MONOTONIC ns (timers, backoff, phases); `wall` is CLOCK_REALTIME ns (the
 * clock of every status: replay t0, decisions, triggers, assets). Both are passed in by the caller. */
#ifndef QS_SUP_CORE_H
#define QS_SUP_CORE_H
#include <stddef.h>
#include <stdint.h>
#include "qs_proto.h"

#define QS_SUP_MAX_PROC     24      /* table entries (statusd keeps 32 process slots) */
#define QS_SUP_NAME_MAX     32      /* process name [A-Za-z0-9_.-]{1,31} */
#define QS_SUP_PATH_MAX     128
#define QS_SUP_ARGTXT_MAX   384     /* raw args= text of one entry */
#define QS_SUP_ARGV_MAX     64      /* expanded argv entries (path + args + stations), NULL included */
#define QS_SUP_ARGBUF_MAX   1024    /* expanded argv text */
#define QS_SUP_MAX_ST       32      /* stations per event (the replayer's and the detector's limit) */
#define QS_SUP_ST_MAX       18      /* "NET.STA": 8 + 1 + 8 + NUL */
#define QS_SUP_EVENT_MAX    65      /* corpus event id [a-z0-9_-]{1,64} */
#define QS_SUP_MAX_TR       32      /* triggers kept per run */
#define QS_SUP_MAX_AS       32      /* assets kept per run */

/* ---- restart policy (Review Focus 5) ---- */
#define QS_SUP_BACKOFF_MIN_NS   100000000ull      /* first restart after 0.1 s ...            */
#define QS_SUP_BACKOFF_MAX_NS   5000000000ull     /* ... doubling, capped at 5 s              */
#define QS_SUP_STABLE_NS        10000000000ull    /* up this long: the streak (and storm) resets */
#define QS_SUP_STORM_N          5                 /* restarts ...                             */
#define QS_SUP_STORM_WINDOW_NS  30000000000ull    /* ... within 30 s = restart_storm          */
#define QS_SUP_STOP_GRACE_NS    2000000000ull     /* SIGTERM -> SIGKILL                        */
/* ---- stalled assets (security gate 1, M4 and N3) ---- */
#define QS_SUP_STALL_NS         1000000000ull     /* a running asset with no QS_PC_ALIVE this long (2 Hz) */
#define QS_SUP_STALL_START_NS   2000000000ull     /* extra grace before the first pulse after a spawn
                                                   * (set-up, then its qs/supervisor link connects) */
#define QS_SUP_STALL_KILL_NS    2000000000ull     /* stalled this long: SIGKILL, restarted as a crash,
                                                   * unless its last pulse said an event or a level  */

/* ---- replay phases ---- */
#define QS_SUP_DEV_TIMEOUT_NS   3000000000ull     /* station_rm devices to appear (then go on, logged) */
#define QS_SUP_ASSET_WAIT_NS    6000000000ull     /* after the detector restart: every asset heartbeat-fed  */
#define QS_SUP_HB_FRESH_NS      400000000ull      /* an asset status this long after the detector spawn
                                                   * (> the 200 ms watchdog) that is not degraded = fed  */
#define QS_SUP_DET_SETTLE_NS    1500000000ull     /* detector up -> heartbeats flowing, watchdogs recovered (0.5 s) */
#define QS_SUP_RESET_GAP_NS     1000000000ull     /* drill runs: QS_PC_RESET, again after 1 s ... */
#define QS_SUP_RESET_TAIL_NS    500000000ull      /* ... then the replayer 0.5 s later           */
#define QS_SUP_T0_WAIT_NS       3000000000ull     /* replay START status; else t0 = spawn + lead   */
#define QS_SUP_REPLAY_LEAD_NS   200000000ull      /* the replayer's --lead-ms default             */

/* ---- drills ---- */
#define QS_DF_HOG       1u      /* cpu_hog: qs_hog -t 4 -p 15 -s 20                               */
#define QS_DF_KILL_FC   2u      /* kill_forecaster: SIGKILL the forecaster                        */
#define QS_DF_FLAT      4u      /* flatline_station: DCMD_QS_INJECT flatline, 2nd trigger station  */
#define QS_DF_KILL_AS   8u      /* kill_asset: SIGKILL the drill_asset controller mid-braking      */
#define QS_DF_ALL       (QS_DF_HOG | QS_DF_KILL_FC | QS_DF_FLAT | QS_DF_KILL_AS)
#define QS_DRILL_FAULT_LEAD_NS  3000000000ull     /* hog, flatline: 3 s before the baseline's first trigger */
#define QS_DRILL_KILL_FC_NS     500000000ull      /* forecaster: 0.5 s after the first trigger (its window) */
#define QS_DRILL_KILL_AS_NS     2000000000ull     /* asset: 2 s after the decision (trains brake ~22 s)  */
#define QS_DRILL_DT_MAX_NS      20000000ll        /* |delta decision latency| <= 20 ms                  */
#define QS_DRILL_SETTLE_MIN_NS  1000000000ull     /* after the replayer exits (status links drain)       */
#define QS_DRILL_SETTLE_MAX_NS  30000000000ull    /* then give up waiting for safe states / restarts     */
#define QS_DRILL_DURATION_S     70u               /* default replay length of drill runs (procs.conf)   */
#define QS_DRILL_DURATION_MIN_S 30u               /* procs.conf lower bound; the baseline check is exact */
#define QS_DRILL_MARGIN_NS      5000000000ull     /* the replay runs this long past the latest fault      */

/* ---- roles ---- */
enum { QS_ROLE_OTHER, QS_ROLE_STATUSD, QS_ROLE_ASSET, QS_ROLE_FORECASTER, QS_ROLE_STATION_RM, QS_ROLE_DETECTOR,
       QS_ROLE_REPLAYER, QS_ROLE_HOG, QS_ROLE_N };
const char *qs_sup_role_name(int role);

typedef struct {
    char     name[QS_SUP_NAME_MAX];
    int      role;                    /* QS_ROLE_* */
    char     path[QS_SUP_PATH_MAX];   /* absolute */
    int      policy;                  /* QS_POL_FIFO | QS_POL_RR | QS_POL_OTHER */
    int      prio;                    /* 1..254 */
    int      uid, gid;                /* uid 0: keep root (the process drops its own uid if it does) */
    int      restart;                 /* 1 always, 0 never */
    int      optional;                /* 1: a missing binary is "not installed", not a failure */
    char     asset[QS_SUP_NAME_MAX];  /* role asset: its line.conf id */
    char     args[QS_SUP_ARGTXT_MAX]; /* tokens separated by one space ("" = none) */
} qs_sup_proc_cfg_t;

typedef struct {
    char     corpus[QS_SUP_PATH_MAX];       /* corpus root (default /data/quakestop/corpus) */
    char     boot_event[QS_SUP_EVENT_MAX];  /* stations station_rm/detector serve at boot; "" none */
    char     drill_event[QS_SUP_EVENT_MAX]; /* the drill's event (default hero-ridgecrest-38457511) */
    char     drill_asset[QS_SUP_NAME_MAX];  /* asset id killed by kill_asset ("" = not configured) */
    uint32_t drill_duration_s;              /* replay length of drill runs (20..600, default 70) */
    int      n;
    qs_sup_proc_cfg_t p[QS_SUP_MAX_PROC];
} qs_sup_conf_t;

/* procs.conf -> c (defaults first). 0, or -1 with err ("line N: ..."). */
int qs_sup_conf_parse(const char *text, qs_sup_conf_t *c, char *err, size_t ecap);
/* Index of the first entry with that role, or -1. */
int qs_sup_conf_find_role(const qs_sup_conf_t *c, int role);
/* The asset entries in table order: ids[k] = their line.conf id, uids[k] = the value of their `-U`
 * argument (-1 if absent or not a number). Returns the count (<= max). statusd binds asset uid to id
 * with this (security gate 1 run 3, L-d), on the same parse the supervisor spawns from. */
int qs_sup_conf_assets(const qs_sup_conf_t *c, const char **ids, long *uids, int max);

/* ---- argv expansion: {stations} {event} {corpus} {limit} {asset} ---- */
typedef struct {
    const char (*st)[QS_SUP_ST_MAX]; int n_st;   /* {stations}: one argv entry each */
    const char *event, *corpus;                  /* {event} {corpus} */
    uint32_t    limit_s;                         /* {limit}: "--duration N", nothing when 0 */
} qs_sup_subst_t;
/* argv[0] = path, then the expanded args, then NULL. Returns argc, or -1 (too long). */
int qs_sup_argv(const qs_sup_proc_cfg_t *p, const qs_sup_subst_t *s, char *buf, size_t cap, char *argv[], int max);

/* ---- helpers for the glue ---- */
int  qs_sup_id_ok(const char *s);              /* ^[a-z0-9_-]{1,64}$ */
/* The station of a .qsr header (first >= 18 bytes: "QSR1" net[8] sta[8]): "NET.STA". 0 / -1. */
int  qs_sup_qsr_station(const void *hdr, size_t len, char out[QS_SUP_ST_MAX]);
void qs_sup_sort_stations(char st[][QS_SUP_ST_MAX], int n);
/* drill name -> QS_DF_* mask (0 = unknown); allow-list = statusd's */
unsigned qs_sup_drill_faults(const char *name);
uint64_t qs_sup_backoff_ns(int streak);        /* streak >= 1: 0.1 s * 2^(streak-1), <= 5 s */

/* ---- what the core asks the system to do (the glue implements, tests fake) ---- */
typedef struct {
    /* posix_spawn argv with cfg's policy/prio/uid; pid > 0, or -errno */
    int  (*spawn)(void *ctx, const qs_sup_proc_cfg_t *cfg, char *const argv[]);
    int  (*kill)(void *ctx, int pid, int sig);
    /* sorted NET.STA list of the .qsr files in <corpus>/<event>/ (event.conf required): n >= 1, or -1
     * and *why */
    int  (*event_stations)(void *ctx, const char *corpus, const char *event, char st[][QS_SUP_ST_MAX], int max,
                           const char **why);
    int  (*devs_ready)(void *ctx, const char (*st)[QS_SUP_ST_MAX], int n);   /* 1: /dev/qs/station/<id> all exist */
    int  (*inject)(void *ctx, const char *station, unsigned mode);           /* DCMD_QS_INJECT; 0 ok */
    int  (*reset_assets)(void *ctx, const char (*ids)[QS_SUP_NAME_MAX], int n);   /* QS_PC_RESET 0; reached */
    void (*process_status)(void *ctx, const qs_process_status_t *m);
    void (*drill_status)(void *ctx, const qs_drill_status_t *m);
    void (*log)(void *ctx, const char *line);
    /* a replay run that ended with no START and no END status from its replayer (preparation failed,
     * the operator's stop, or a replayer that died before START): QS_REPLAY_ABORT from
     * QS_REPLAY_SRC_SUPERVISOR, so statusd still sends the `replay` end line */
    void (*replay_status)(void *ctx, const qs_replay_status_t *m);
} qs_sup_ops_t;

/* ---- a run's record, built from the statuses statusd copies to the supervisor ---- */
typedef struct { uint16_t st; uint32_t seq; uint64_t t_ns; } qs_sup_trrec_t;
typedef struct { char id[QS_ASSET_ID_MAX]; uint8_t kind, state, level, cmd_level, wd; uint64_t t_cmd_ns, t_safe_ns, t_ns; } qs_sup_asrec_t;
typedef struct {
    char     event[QS_SUP_EVENT_MAX];
    uint64_t t_start_wall;            /* the run began: asset safe states must be newer */
    uint64_t t0_ns;                   /* replay START t0 (wall ns of sample 0); 0 = not seen */
    int      started, ended, aborted, exit_ok, faulted;
    int      t0_est;                  /* no START status: t0 estimated from the spawn (never a baseline) */
    int      max_level;               /* highest decided level (0 = none) */
    uint64_t dec_t_ns, dec_event_ns;  /* the first decision at max_level: t_decision, its event's first trigger */
    uint32_t dec_seq;
    int      n_dec;
    int      n_tr;
    qs_sup_trrec_t tr[QS_SUP_MAX_TR];
    int      n_as;
    qs_sup_asrec_t as[QS_SUP_MAX_AS];
    int      n_st;
    char     st[QS_SUP_MAX_ST][QS_SUP_ST_MAX];   /* trigger source index -> station */
} qs_sup_rec_t;

void qs_sup_rec_init(qs_sup_rec_t *r, const char *event, const char (*st)[QS_SUP_ST_MAX], int n_st, uint64_t wall);
/* Apply one status (QS_ST_REPLAY / DECISION / TRIGGER / ASSET; others ignored). 1 used, 0 ignored. */
int  qs_sup_rec_status(qs_sup_rec_t *r, const void *msg, size_t len);
/* From a record with a decision: the deciding event's first trigger and the decision, relative to
 * t0, and the station that triggered second in that event (-1 if none). 0, or -1 (no decision / t0). */
int  qs_sup_rec_offsets(const qs_sup_rec_t *r, uint64_t *first_rel, uint64_t *dec_rel, int *second_st);
/* decision latency = t_decision - the event's first trigger (each run's own: offsets cancel) */
int64_t qs_sup_rec_latency(const qs_sup_rec_t *r);
/* the replay length a drill needs, from the baseline's offsets: the decision and the latest
 * requested fault, plus QS_DRILL_MARGIN_NS (ns after t0) */
uint64_t qs_sup_drill_need_ns(unsigned faults, uint64_t first_rel, uint64_t dec_rel);

typedef struct { char name[QS_SUP_NAME_MAX]; uint32_t restarts_before, restarts_after; int running; } qs_sup_killed_t;
/* Pass criteria: same level as the baseline; |delta latency| <= 20 ms; baseline a stop (level 2) and
 * every asset in `assets` reached its safe state in this run (state SAFE, t_safe after the run's
 * start); every killed process restarted (restarts_after > restarts_before) and running; the run not
 * aborted; no `note` (a fault that was not in effect, e.g. "no forecaster", "fault kill_asset not
 * applied", "qs_hog not running during detection (exit 1)").
 * Returns QS_DRILL_PASS / QS_DRILL_FAIL; detail = "level <run>=<base>, dt <+x.x> ms, <n>/<N> safe
 * [, rst <killed>=<restarts> ...][; <first failed check>]": the numbers first, so a short status
 * field (63 chars) always carries them; only the reason is cut. Killed names are short ("fc", the
 * asset id). The drill START detail says whether the baseline was reused or run first. */
int  qs_sup_drill_eval(const qs_sup_rec_t *base, const qs_sup_rec_t *run, const char (*assets)[QS_SUP_NAME_MAX],
                       int n_assets, const qs_sup_killed_t *k, int nk, const char *note, char *detail, size_t cap);

/* ---- the supervisor ---- */
typedef struct {
    int      state;                   /* QS_PROC_* */
    int      pid, alive, want, stopping, killed, started;
    int      respawn;                 /* stopped to be started again (a run's restart): reported restarting */
    uint64_t t_stop, t_start, t_due, backoff_ns, last_restart_wall;
    uint32_t restarts;
    int      streak, storm, missing;
    int      last_sig, last_code;     /* the last death: signaled?, exit code / signal */
    uint64_t hist[QS_SUP_STORM_N];
    int      hist_n, hist_next;
    uint64_t last_alive;              /* role asset: monotonic time of its last QS_PC_ALIVE (0 = none yet) */
    unsigned alive_bits;              /* that pulse's QS_ALIVE_* value */
    uint64_t stalled_since;           /* state QS_PROC_STALLED: when it was declared */
} qs_sup_ps_t;

enum { QS_RP_IDLE, QS_RP_STOP_OLD, QS_RP_START_RM, QS_RP_START_DET, QS_RP_RESET, QS_RP_REPLAY, QS_RP_RUNNING,
       QS_RP_SETTLE };

typedef struct {
    int      active, phase, abort, failed, drill, no_replay, resets, replayer_pid;
    unsigned faults, f_done, f_applied;   /* requested, attempted, actually in effect */
    uint32_t limit_s;
    uint64_t t_det_wall;              /* the new detector's spawn (asset heartbeat freshness) */
    uint64_t hog_spawn_wall, hog_exit_wall;
    int      hog_exit_sig, hog_exit_code;
    uint64_t t_phase, t_exit, t_spawn_wall;
    uint64_t first_rel, dec_rel;      /* from the baseline: first trigger, decision (ns after t0) */
    int      flat_st;                 /* baseline station index that triggered second (-1 none) */
    int      flat_done, flat_cleared;
    uint32_t rst0_fc, rst0_as;
    int      killed_fc, killed_as;
    char     note[64];
    qs_sup_rec_t rec;
} qs_sup_run_t;

enum { QS_DP_NONE, QS_DP_BASELINE, QS_DP_FAULT };
typedef struct {
    int      active, phase, baseline_ran;
    unsigned faults;
    char     name[24];
    char     note[64];
    qs_sup_rec_t base;
} qs_sup_drill_t;

typedef struct {
    qs_sup_conf_t cfg;
    const qs_sup_ops_t *ops;
    void    *ctx;
    qs_sup_ps_t ps[QS_SUP_MAX_PROC];
    int      shutting_down;
    uint64_t now, wall;               /* time of the current call */
    int      n_st;                    /* station set station_rm / the detector serve */
    char     st[QS_SUP_MAX_ST][QS_SUP_ST_MAX];
    char     cur_event[QS_SUP_EVENT_MAX];
    uint32_t cur_limit;
    qs_sup_run_t run;
    qs_sup_drill_t drill;
    qs_sup_rec_t baseline;            /* the latest clean replay of drill_event (valid if have_baseline) */
    int      have_baseline;
    int      n_assets;
    char     assets[QS_SUP_MAX_AS][QS_SUP_NAME_MAX];
} qs_sup_t;

void qs_sup_init(qs_sup_t *s, const qs_sup_conf_t *c, const qs_sup_ops_t *ops, void *ctx, uint64_t mono, uint64_t wall);
/* Start the boot processes (statusd, assets, forecaster, other) in table order, then station_rm and
 * the detector for boot_event. */
void qs_sup_boot(qs_sup_t *s, uint64_t mono, uint64_t wall);
/* A child died: exited with code (signaled = 0) or killed by signal code (signaled = 1). */
void qs_sup_on_death(qs_sup_t *s, int pid, int signaled, int code, uint64_t mono, uint64_t wall);
/* statusd's command: QS_SUP_OK / BUSY / BADARG / FAIL, at once (the work runs from qs_sup_tick). */
int  qs_sup_command(qs_sup_t *s, int op, const char *arg, char *detail, size_t dcap, uint64_t mono, uint64_t wall);
/* A status copied by statusd (QS_ST_*). Not used by the stall watch (statusd could withhold copies). */
void qs_sup_on_status(qs_sup_t *s, const void *msg, size_t len, uint64_t mono, uint64_t wall);
/* An asset's QS_PC_ALIVE (the glue checked its uid): pid = the sender's (ConnectClientInfo); a pid that
 * is not one of our running assets is ignored. The stall watch: a running asset with no pulse for
 * QS_SUP_STALL_NS (counted from its spawn or its last pulse) is marked stalled (process line, log);
 * still silent QS_SUP_STALL_KILL_NS later it is SIGKILLed and restarts like a crash, unless its last
 * pulse said QS_ALIVE_EVENT or a latched level: then it stays marked and is never killed (a restart
 * during an event would only re-read its snapshot; killing it is not worth the risk). A pulse clears it. */
void qs_sup_on_alive(qs_sup_t *s, int pid, unsigned bits, uint64_t mono, uint64_t wall);
/* Every QS_SUP_TICK (50 ms): backoff restarts, stop escalation, replay/drill phases, faults. */
void qs_sup_tick(qs_sup_t *s, uint64_t mono, uint64_t wall);
/* SIGTERM to the supervisor: stop everything in reverse order, restart nothing. */
void qs_sup_shutdown(qs_sup_t *s, uint64_t mono, uint64_t wall);
int  qs_sup_shutdown_done(const qs_sup_t *s);
int  qs_sup_busy(const qs_sup_t *s);
#define QS_SUP_TICK_NS 50000000ull
#endif
