/* QuakeStop asset controller core: policy, state machine, watchdog and simulated physics of one
 * asset (train, elevator, escalator, platform doors), stepped with explicit time. Portable C11:
 * no QNX, no I/O, no malloc; host-tested in asset/tests/test_asset.c. asset_ctl.c is the QNX glue
 * (pulses in, status out). Every time is passed in: wall_ns = CLOCK_REALTIME (stamps t_cmd/t_safe,
 * the detector's clock for t_decision), mono_ns = CLOCK_MONOTONIC (physics, watchdog). Pass both
 * read at the same instant.
 *
 * Levels (QS_PC_DECISION / QS_PC_HEARTBEAT value): 0 none, 1 slow, 2 stop. Both are raise-only:
 * a later lower level never releases anything; only qs_asset_reset() (QS_PC_RESET) does. A level
 * raise stamps t_cmd (receipt time) and cmd_level / cmd_src.
 *   level 2 (and a latched fault): every kind goes to its safe state and holds it.
 *   level 1: trains slow to train.slow_kmh at the service rate; elevator / escalator / doors follow
 *            level1.* (default: continue / run / normal; or park / stop / hold = their safe state).
 * Watchdog: no heartbeat for QS_WD_TIMEOUT_NS (200 ms, monotonic; armed at init) -> wd = 1, state
 * protection_degraded; trains brake at the service rate to train.restricted_kmh (25 km/h) and
 * never accelerate. An asset in or heading to its safe state stays there (state shows that, wd = 1).
 * Heartbeats continuous for watchdog.recover_s (default 0.5 s) clear wd; a train then resumes
 * cruise only if the latched level is 0 (the detector is alive and reports no event): during an
 * event (level >= 1) and while degraded a train never accelerates.
 * Fault (fault_why = QS_FAULT_*): the core's own step gap exceeding fault.tick_gap_ms (the
 * controller missed its control deadline), a train overrunning a line end, or qs_asset_fault() from
 * the glue: latched, fail-safe (safe state), cleared by reset. A fault is never reported as a clean
 * safe state.
 * Reset (QS_PC_RESET) is refused while a level is latched (level >= 1) and either the detector says
 * the event is on (hb_level >= 1: its last heartbeat, raised by every DECISION so the window before
 * the next heartbeat is covered) or the detector is gone (watchdog tripped: the event state is
 * unknown, keep holding). A safe state is never released, not even for one heartbeat period, during
 * an event. The detector's level-0 heartbeat after the event re-enables it. A FORCED reset (the
 * operator's, QS_PC_RESET value 1, root only: qsctl on the target) overrides only the lost-detector
 * block (security gate 1, H2a): while the detector reports the event it is refused like a normal
 * one. It never clears the watchdog: a train stays restricted (train.restricted_kmh, never
 * accelerating) until heartbeats resume.
 * Trains: pos along [line_lo_km, line_hi_km]; normal running brakes for the terminal at the service
 * rate (at the stop rate if it is already behind the service curve), waits train.turnaround_s and
 * reverses. During an event a train that reaches a line end stays there. qs_asset_cfg_check() rejects
 * a start from which the stop rate cannot stop before the terminal; qs_asset_init() does not check.
 * Restart: qs_asset_snapshot() fills a checksummed snapshot of the physical and command state (the
 * glue keeps it in shared memory, updated every tick); qs_asset_resume() validates one (magic,
 * version, checksum, id, kind, age <= QS_SNAP_MAX_AGE_NS) and continues from it, integrating the
 * physics over the time the controller was down in the latched mode. */
#ifndef QS_ASSET_CORE_H
#define QS_ASSET_CORE_H
#include <stddef.h>
#include <stdint.h>
#include "qs_proto.h"

#define QS_WD_TIMEOUT_NS  200000000ull   /* global constraint: asset watchdog trips at 200 ms */
#define QS_ASSET_TICK_NS   20000000ull   /* physics tick of asset_ctl (timer pulse) */
/* A heartbeat lower than the level a DECISION just raised is stale (the detector's heartbeat thread
 * loaded its level before the decision, or pulses reordered): it may lower hb_level only from
 * 2 heartbeat periods (2 x 50 ms) after the decision on. Equal or higher heartbeats apply at once. */
#define QS_HB_LOWER_HOLD_NS 100000000ull
#define QS_LINE_ID_MAX     16
#define QS_LINE_NAME_MAX   48
#define QS_LINE_MAX_ST     16
#define QS_LINE_MAX_AS     32

/* ---- policy (policy.conf, key=value; every asset may share one file) ---- */
typedef struct {
    double train_cruise_kmh;       /* train.cruise_kmh       80   */
    double train_slow_kmh;         /* train.slow_kmh         40   (level 1 target) */
    double train_restricted_kmh;   /* train.restricted_kmh   25   (watchdog) */
    double train_stop_decel;       /* train.stop_decel_ms2   1.0  (level 2, fault) */
    double train_service_decel;    /* train.service_decel_ms2 0.8 (level 1, watchdog, terminal) */
    double train_accel;            /* train.accel_ms2        0.8 */
    double train_turnaround_s;     /* train.turnaround_s     20 */
    double elev_speed;             /* elevator.speed_ms      1.0 */
    double elev_floor_h;           /* elevator.floor_h_m     4.0 */
    int    elev_floors;            /* elevator.floors        3    (floors 0 .. n-1) */
    double elev_dwell_s;           /* elevator.dwell_s       6 */
    double elev_door_open_s;       /* elevator.door_open_s   2.0 */
    double esc_speed;              /* escalator.speed_ms     0.5 */
    double esc_stop_decel;         /* escalator.stop_decel_ms2 0.5 */
    double doors_actuation_s;      /* doors.actuation_s      0.5 */
    int    l1_elev_park;           /* level1.elevator  continue (0) | park (1) */
    int    l1_esc_stop;            /* level1.escalator run (0)      | stop (1) */
    int    l1_doors_hold;          /* level1.doors     normal (0)   | hold (1) */
    double wd_recover_s;           /* watchdog.recover_s     0.5 */
    double fault_gap_s;            /* fault.tick_gap_ms      500 (stored in s) */
} qs_asset_policy_t;

void qs_asset_policy_default(qs_asset_policy_t *p);
/* Parse key=value text (# comments) on top of *p (keys absent keep their value). Unknown keys,
 * bad numbers, out-of-range values: -1 with err set, *p unchanged. 0 on success. */
int  qs_asset_policy_parse(const char *text, qs_asset_policy_t *p, char *err, size_t errlen);

/* ---- line.conf (docs/line-conf.md) ---- */
typedef struct {
    char   id[QS_LINE_ID_MAX];
    char   name[QS_LINE_NAME_MAX];
    double km;
} qs_line_station_t;

typedef struct {
    char   id[QS_ASSET_ID_MAX];
    int    kind;                   /* QS_AK_* */
    int    station;                /* index into stations, -1 none */
    int    has_pos, has_dir, has_speed, has_cruise, has_height;
    double pos_km;                 /* train initial position */
    int    dir;                    /* train +1/-1; elevator +1 up / -1 down / 0 at a floor */
    double speed_kmh;              /* train initial speed (default: cruise) */
    double cruise_kmh;             /* train cruise (default: policy) */
    double height_m;               /* elevator initial car height (floor=<n> sets n * floor height) */
    int    floor;                  /* elevator initial floor (has_height = 2 when given as floor=) */
} qs_line_asset_t;

typedef struct {
    char id[QS_LINE_ID_MAX];
    char name[QS_LINE_NAME_MAX];
    int  n_st;
    qs_line_station_t st[QS_LINE_MAX_ST];
    int  n_as;
    qs_line_asset_t as[QS_LINE_MAX_AS];
} qs_line_t;

int qs_line_parse(const char *text, qs_line_t *l, char *err, size_t errlen);
int qs_line_find_asset(const qs_line_t *l, const char *id);       /* index or -1 */
int qs_line_find_station(const qs_line_t *l, const char *id);     /* index or -1 */
int qs_asset_kind_parse(const char *s);                           /* QS_AK_* or -1 */

/* ---- one asset ---- */
typedef struct {
    char   id[QS_ASSET_ID_MAX];
    int    kind;
    int    index;                  /* asset index in line.conf (status source), -1 none */
    double line_lo_km, line_hi_km; /* line ends (trains) */
    double station_km;             /* reported pos_km of non-train assets */
    double pos_km;                 /* train initial position */
    int    dir;                    /* train +1/-1; elevator +1/-1/0 */
    double speed_kmh;              /* train initial speed; < 0 = cruise */
    double cruise_kmh;             /* train cruise; <= 0 = policy */
    double height_m;               /* elevator initial height */
} qs_asset_cfg_t;

/* Validate a configuration against the policy: train position on the line and able to stop before
 * the terminal it heads for at train.stop_decel_ms2 from its initial speed; elevator height within
 * the shaft. 0 ok, -1 with err. */
int qs_asset_cfg_check(const qs_asset_cfg_t *c, const qs_asset_policy_t *p, char *err, size_t errlen);

/* Fill *c for asset `id` from the line (station km, ends, initial state), then qs_asset_cfg_check.
 * -1 if absent or invalid. */
int qs_asset_cfg_from_line(const qs_line_t *l, const char *id, const qs_asset_policy_t *p, qs_asset_cfg_t *c,
                           char *err, size_t errlen);

typedef struct {
    qs_asset_cfg_t    cfg;
    qs_asset_policy_t pol;
    int      level;               /* latched 0..2 */
    int      fault, wd, safe_reached;
    int      state;               /* QS_AS_* (derived after every call) */
    int      cmd_level, cmd_src;
    uint64_t t_cmd_ns, t_safe_ns; /* wall */
    uint64_t wall_ns, mono_ns;    /* time of the last advance */
    uint64_t last_hb_mono, hb_streak_mono;
    int      hb_seen;
    int      dirty, sig;          /* sig: reported fields at the last change (dirty detection) */
    int      fault_why;           /* QS_FAULT_* */
    int      hb_level;            /* detector's event level as last known: the last valid heartbeat's,
                                   * raised (max) by each DECISION; -1 = none yet */
    uint64_t hb_hold_until_mono;  /* a lower heartbeat cannot lower hb_level before this */
    uint32_t n_wd_trips, n_faults, n_raises;
    /* physics */
    double   v_ms;                /* train / escalator */
    double   x_m;                 /* train position (m) */
    int      dir;                 /* train +1/-1 */
    double   turn_s;              /* train: time waited at a terminal */
    double   h_m, target_h;       /* elevator car height, travel target */
    int      edir, last_edir;     /* elevator: moving +1/-1, 0 at a floor; last travel direction */
    double   dwell_s, door_t;     /* elevator: dwell time at a floor, door opening time */
    int      door;                /* QS_DOOR_* */
    double   act_s;               /* doors: actuation time */
} qs_asset_t;

void qs_asset_init(qs_asset_t *a, const qs_asset_cfg_t *c, const qs_asset_policy_t *p, uint64_t wall_ns,
                   uint64_t mono_ns);
/* Advance physics and the watchdog to mono_ns (the physics tick). */
void qs_asset_step(qs_asset_t *a, uint64_t wall_ns, uint64_t mono_ns);
/* QS_PC_DECISION / QS_PC_HEARTBEAT (plain level). Advance to the receipt time, then apply.
 * Returns 1 if the level was raised, 0 if not, -1 if level is not 0/1/2 (ignored).
 * A heartbeat also feeds the watchdog (even when its level is invalid: the detector is alive). */
int  qs_asset_decision(qs_asset_t *a, int level, uint64_t wall_ns, uint64_t mono_ns);
int  qs_asset_heartbeat(qs_asset_t *a, int level, uint64_t wall_ns, uint64_t mono_ns);
/* QS_PC_RESET: release the safe state, clear level / fault / t_cmd / t_safe (never the watchdog).
 * What blocks a normal reset now (QS_RESET_BLOCK_*): */
#define QS_RESET_BLOCK_NONE          0
#define QS_RESET_BLOCK_EVENT_ACTIVE  1   /* level >= 1 and the detector reports the event (hb_level >= 1) */
#define QS_RESET_BLOCK_DETECTOR_LOST 2   /* level >= 1 and the watchdog tripped (event state unknown) */
int  qs_asset_reset_blocked(const qs_asset_t *a);
/* Results */
#define QS_RESET_REFUSED 0               /* blocked and not forced: nothing changed (no dirty, no stamps) */
#define QS_RESET_APPLIED 1
#define QS_RESET_FORCED  2               /* blocked by a lost detector, applied because forced */
int  qs_asset_reset(qs_asset_t *a, int force, uint64_t wall_ns, uint64_t mono_ns);
/* Glue-declared controller fault (latched, fail-safe); why = QS_FAULT_*. */
void qs_asset_fault(qs_asset_t *a, int why, uint64_t wall_ns, uint64_t mono_ns);
/* 1 if the reported state changed (state, level, wd, fault, safe, cmd) since the last call. */
int  qs_asset_take_dirty(qs_asset_t *a);
/* Fill a QS_ST_ASSET status (t_ns = wall_ns). */
void qs_asset_status(const qs_asset_t *a, qs_status_t *st, uint64_t wall_ns);
const char *qs_asset_state_str(const qs_asset_t *a);
/* ---- restart snapshot ---- */
#define QS_SNAP_MAGIC       0x53415351u   /* "QSAS" */
#define QS_SNAP_VERSION     3u
#define QS_SNAP_MAX_AGE_NS  2000000000ull /* resume only from a snapshot younger than 2 s */
typedef struct {                          /* 200 B, no padding; bytes checksummed */
    uint32_t magic, version;
    uint32_t seq;                         /* writer's update counter (diagnostics) */
    uint32_t check;                       /* FNV-1a over the struct with check = 0 */
    char     id[QS_ASSET_ID_MAX];
    int32_t  kind;
    int32_t  level, fault, fault_why, wd, safe_reached, cmd_level, cmd_src;
    int32_t  dir, edir, last_edir, door;
    int32_t  hb_level;                    /* last heartbeat level (-1 none): a reset stays refused */
    int32_t  hb_hold_ms;                  /* QS_HB_LOWER_HOLD_NS left at mono_ns (ms, rounded up) */
    uint64_t mono_ns, wall_ns;            /* when written (CLOCK_MONOTONIC is system-wide) */
    uint64_t t_cmd_ns, t_safe_ns;
    double   v_ms, x_m, turn_s, h_m, target_h, dwell_s, door_t, act_s;
} qs_asset_snap_t;

void qs_asset_snapshot(const qs_asset_t *a, qs_asset_snap_t *s, uint32_t seq);
int  qs_asset_snap_valid(const qs_asset_snap_t *s);   /* magic, version, checksum */
/* Continue *a (already qs_asset_init()ed from its configuration) from snapshot *s. 0 resumed;
 * -1 (why set, *a unchanged) if invalid, of another asset or kind, from the future, or too old. */
int  qs_asset_resume(qs_asset_t *a, const qs_asset_snap_t *s, uint64_t wall_ns, uint64_t mono_ns, char *why,
                     size_t whylen);

double qs_asset_speed_kmh(const qs_asset_t *a);
double qs_asset_pos_km(const qs_asset_t *a);
int    qs_asset_floor(const qs_asset_t *a);   /* elevator nearest floor, -1 otherwise */

#endif
