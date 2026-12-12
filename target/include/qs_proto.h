/* QuakeStop wire/IPC protocol.  Only <stdint.h>/<stddef.h>: builds on host gcc and qcc. */
#ifndef QS_PROTO_H
#define QS_PROTO_H
#include <stdint.h>
#include <stddef.h>

#define QS_RATE_HZ   100   /* sample rate, all stations */
#define QS_PKT_MAX   10    /* max samples per packet */

/* Station packet. Acceleration in m/s^2 (float32), components Z, N, E.
 * seq increments by 1 per packet; t_origin_ns = time of first sample at the sensor. */
typedef struct {
    uint64_t t_origin_ns, t_arrival_ns;
    uint32_t seq;
    uint16_t n, flags;            /* n samples valid (<= QS_PKT_MAX); flags = QS_H_* */
    float z[QS_PKT_MAX], n_[QS_PKT_MAX], e[QS_PKT_MAX];
} qs_pkt_t;

/* Pulse codes (MsgSendPulse code field) */
#define QS_PC_TICK       1
#define QS_PC_DECISION   2   /* value = response level 0/1/2 */
#define QS_PC_HEARTBEAT  3
#define QS_PC_TRIGGER    4
#define QS_PC_ESCALATE   5
#define QS_PC_DATA       6
#define QS_PC_SETTINGS   7   /* statusd -> detector: re-read settings.conf; value = statusd's settings_rev */
#define QS_PC_RESET      8   /* statusd / supervisor -> qs/asset/<id>: release a held safe state (operator
                              * "reset line", or the start of the next replay).
                              * Clears the latched level and a latched fault. value 0 = normal,
                              * 1 = FORCE (operator only); other values are dropped.
                              * Normal: REFUSED (logged reset_refused, nothing changes) while a level
                              * is latched and either the detector reports the event (its last
                              * heartbeat level, or a DECISION since, >= 1: RESET_REFUSED_EVENT_ACTIVE)
                              * or it is gone (watchdog tripped, event state unknown:
                              * RESET_REFUSED_DETECTOR_LOST). A safe state is never released
                              * during an event; the level-0 heartbeat after event_end re-enables it.
                              * Force (root only: qsctl on the target): overrides only the lost-
                              * detector block (logged reset_forced; security gate 1 H2a), and the
                              * watchdog is kept: trains stay restricted (25 km/h, no acceleration)
                              * until heartbeats resume. */
#define QS_PC_ALIVE      9   /* asset_ctl -> qs/supervisor, every 500 ms: liveness for the stall watch
                              * (security gate 1 N3). The supervisor checks the sender (an asset uid and
                              * the pid it spawned). value = QS_ALIVE_* bits: */
#define QS_ALIVE_LEVEL_MASK 3u     /* the latched level 0/1/2 */
#define QS_ALIVE_EVENT      4u     /* the detector reports an event (last heartbeat or decision level >= 1) */
#define QS_ALIVE_WD         8u     /* the watchdog is tripped */

/* Pulse values that carry an event: QS_PC_TRIGGER (detector -> forecaster, lo = trigger station
 * index), QS_PC_DECISION to the forecaster (lo = level) and QS_PC_ESCALATE (forecaster -> detector,
 * lo = requested level) pack the detector's event sequence number (1..0x7FFFFF, from the TRIGGER
 * pulse) above an 8-bit payload, so an escalation can never land on a later event. An ESCALATE with
 * seq 0 means "the current event". QS_PC_DECISION to assets and QS_PC_HEARTBEAT carry the plain
 * level (0/1/2) instead. */
#define QS_PV_PACK(seq, lo) ((int)((((uint32_t)(seq) & 0x7FFFFFu) << 8) | ((uint32_t)(lo) & 0xFFu)))
#define QS_PV_SEQ(v)        (((uint32_t)(v) >> 8) & 0x7FFFFFu)
#define QS_PV_LO(v)         ((uint32_t)(v) & 0xFFu)

/* Health flags (qs_health_update) */
#define QS_H_GAP    1
#define QS_H_STALE  2
#define QS_H_FLAT   4
#define QS_H_SPIKE  8
#define QS_H_CLIP   16
#define QS_H_SKEW   32   /* origin time later than arrival time by > tolerance (station clock ahead) */
/* Flags that take a station OUT of the vote / dense-mode healthy_mask. SPIKE and CLIP are
 * informational only: they fire on genuine strong motion and must not exclude a station.
 *   healthy_mask bit i = !(flags_i & QS_H_EXCLUDE_MASK) */
#define QS_H_EXCLUDE_MASK  (QS_H_GAP | QS_H_STALE | QS_H_FLAT | QS_H_SKEW)

/* ---- assets (Task 5) ---- */
#define QS_ASSET_ID_MAX  32
/* Kinds (statusd hello `assets[].kind`) */
#define QS_AK_TRAIN      0
#define QS_AK_ELEVATOR   1
#define QS_AK_ESCALATOR  2
#define QS_AK_DOORS      3
/* State phases. The wire string depends on the kind (docs/statusd-protocol.md "Asset states"). */
#define QS_AS_NORMAL     0   /* running | in_service | running | normal */
#define QS_AS_SLOWING    1   /* train at level 1: slowing (and holding the slow speed) */
#define QS_AS_COMMANDED  2   /* braking | parking | stopping | holding (on the way to the safe state) */
#define QS_AS_SAFE       3   /* stopped | parked | stopped | held (held until QS_PC_RESET) */
#define QS_AS_DEGRADED   4   /* protection_degraded: no detector heartbeat for >= 200 ms */
#define QS_AS_FAULT      5   /* fault: controller fault, fail-safe action taken */
/* Door state */
#define QS_DOOR_NA       0   /* train, escalator */
#define QS_DOOR_CLOSED   1
#define QS_DOOR_OPEN     2
#define QS_DOOR_LOCKED   3   /* platform doors held: closed and locked */
/* How the level in t_cmd_ns arrived */
#define QS_CMD_NONE      0
#define QS_CMD_DECISION  1   /* QS_PC_DECISION (the detector's command) */
#define QS_CMD_HEARTBEAT 2   /* QS_PC_HEARTBEAT carried a higher level (restarted asset, or the heartbeat
                              * overtook the decision pulse) */
/* Why a fault is latched (status fault_why) */
#define QS_FAULT_NONE     0
#define QS_FAULT_DEADLINE 1  /* the controller's own physics step was later than fault.tick_gap_ms */
#define QS_FAULT_RECV     2  /* the receive loop kept failing */
#define QS_FAULT_OVERRUN  3  /* a train passed a line end (could not stop before the terminal) */

static inline const char *qs_asset_kind_name(int kind)
{
    static const char *const k[] = { "train", "elevator", "escalator", "doors" };
    return kind >= 0 && kind <= QS_AK_DOORS ? k[kind] : "unknown";
}

static inline const char *qs_asset_state_name(int kind, int state)
{
    static const char *const s[4][4] = {
        /* NORMAL        SLOWING    COMMANDED   SAFE */
        { "running",    "slowing", "braking",  "stopped" },   /* train */
        { "in_service", "slowing", "parking",  "parked"  },   /* elevator (no SLOWING phase) */
        { "running",    "slowing", "stopping", "stopped" },   /* escalator (no SLOWING phase) */
        { "normal",     "slowing", "holding",  "held"    },   /* doors (no SLOWING phase) */
    };
    if (state == QS_AS_DEGRADED) return "protection_degraded";
    if (state == QS_AS_FAULT || kind < 0 || kind > QS_AK_DOORS || state < 0 || state > QS_AS_SAFE) return "fault";
    return s[kind][state];
}

/* Status message types (first uint16_t of every message to qs/statusd). Kept above QNX's
 * system/io message range (_IO_BASE 0x100 .. _IO_MAX 0x1FF) so statusd can use the dispatch
 * layer (message_attach(dpp, NULL, QS_ST_MIN, QS_ST_MAX, ...)) next to name_attach's
 * _IO_CONNECT handling. */
#define QS_ST_BASE      0x200
#define QS_ST_DECISION  (QS_ST_BASE + 1)
#define QS_ST_ASSET     (QS_ST_BASE + 2)
#define QS_ST_HEALTH    (QS_ST_BASE + 3)
#define QS_ST_PROCESS   (QS_ST_BASE + 4)   /* sent as qs_process_status_t (supervisor, Task 7) */
#define QS_ST_BUDGET    (QS_ST_BASE + 5)
#define QS_ST_REPLAY    (QS_ST_BASE + 6)   /* sent as qs_replay_status_t (below), not qs_status_t */
#define QS_ST_TRIGGER   (QS_ST_BASE + 7)   /* sent as qs_trigger_status_t */
#define QS_ST_DETNOTE   (QS_ST_BASE + 8)   /* sent as qs_det_note_t */
#define QS_ST_CMD       (QS_ST_BASE + 9)   /* qsctl -> statusd: qs_st_cmd_t, replied qs_st_cmd_reply_t */
#define QS_ST_DRILL     (QS_ST_BASE + 10)  /* supervisor -> statusd: qs_drill_status_t (Task 7) */
#define QS_ST_FORECAST  (QS_ST_BASE + 11)  /* forecaster -> statusd: qs_forecast_status_t (Task 8b) */
#define QS_ST_MIN       QS_ST_DECISION
#define QS_ST_MAX       QS_ST_FORECAST
/* QS_ST_DECISION is sent as qs_decision_status_t (below), not qs_status_t. Every message to
 * qs/statusd starts with the same header (uint16 type, uint16 source, uint32, uint64 t_ns);
 * receive into a buffer of QS_ST_MSG_MAX bytes and dispatch on type. */
#define QS_ST_MSG_MAX   128

typedef struct {
    uint16_t type;                /* QS_ST_* */
    uint16_t source;              /* station / asset / process index */
    uint32_t pad_;
    uint64_t t_ns;
    union {
        struct qs_asset_st {      /* QS_ST_ASSET (Task 5); source = asset index in line.conf (0xFFFF: none) */
            char     id[QS_ASSET_ID_MAX];  /* asset id, NUL-terminated ([A-Za-z0-9_-]{1,31}) */
            uint64_t t_cmd_ns;    /* wall ns: receipt of the command that raised the level to cmd_level
                                   * (statusd: decide_to_cmd = t_cmd_ns - t_decision); 0 = none since reset */
            uint64_t t_safe_ns;   /* wall ns: the safe state was reached (0 = not reached) */
            float    speed_kmh;   /* train / escalator speed; elevator car speed; doors 0 */
            float    pos_km;      /* train position along the line; others: their station's km */
            float    height_m;    /* elevator car height above floor 0 (others 0) */
            uint16_t hb_age_ms;   /* monotonic ms since the last detector heartbeat (capped 65535) */
            uint8_t  kind;        /* QS_AK_* */
            uint8_t  state;       /* QS_AS_*; qs_asset_state_name(kind, state) gives the wire string */
            uint8_t  level;       /* latched response level 0/1/2 (raise-only until QS_PC_RESET) */
            uint8_t  cmd_level;   /* level that t_cmd_ns belongs to */
            uint8_t  cmd_src;     /* QS_CMD_*: how that level arrived */
            uint8_t  door;        /* QS_DOOR_* */
            uint8_t  wd;          /* 1: watchdog tripped (no heartbeat for >= 200 ms) */
            uint8_t  fault;       /* 1: controller fault latched (fail-safe action taken) */
            uint8_t  fault_why;   /* QS_FAULT_* */
            int8_t   dir;         /* train: 1 toward the last station, -1 back; elevator: 1 up, -1 down, 0 */
            int8_t   floor;       /* elevator floor index (nearest); -1 for other kinds */
        } asset;
        struct { uint16_t station; uint16_t flags; float lta; } health;
        struct { uint32_t pid; int32_t state; uint32_t restarts; } process;   /* unused: QS_ST_PROCESS is sent
                                                                             * as qs_process_status_t */
        struct { uint32_t budget_us, used_us, deadline_misses; } budget;
    } u;
} qs_status_t;

/* Replay lifecycle (replayer -> statusd via MsgSend; statusd emits the `replay` line).
 * Same leading header as qs_status_t (type, source, pad_, t_ns), so statusd can dispatch on
 * `type` after receiving into a buffer of at least sizeof(qs_replay_status_t). */
#define QS_REPLAY_START  0
#define QS_REPLAY_END    1   /* all packets delivered */
#define QS_REPLAY_ABORT  2   /* stopped early (signal or write error), or never started (below) */
/* source: the replayer sends every phase; the supervisor sends one QS_REPLAY_ABORT (t0_ns 0, no
 * START before it) when a replay run ends before its replayer was spawned (the run's preparation
 * failed, or the operator stopped it), so clients still get the `replay` end line. */
#define QS_REPLAY_SRC_REPLAYER   0
#define QS_REPLAY_SRC_SUPERVISOR 1
typedef struct {
    uint16_t type;                /* QS_ST_REPLAY */
    uint16_t source;              /* QS_REPLAY_SRC_* */
    uint32_t pad_;
    uint64_t t_ns;                /* wall ns when sent */
    uint32_t phase;               /* QS_REPLAY_* */
    uint32_t n_stations;
    uint64_t t0_ns;               /* wall ns of sample 0 (replay origin) */
    uint32_t pkts_sent, pkts_gap; /* at END/ABORT: packets written / skipped as NaN gaps */
    float speed;
    uint32_t pad2_;
    char corpus_id[72];           /* event directory name, NUL-terminated ([a-z0-9_-]{1,64}) */
} qs_replay_status_t;

/* ---- detector -> statusd (Task 4) ---- */
/* Response mode of a decision (statusd `decision.mode`) */
#define QS_DMODE_VOTE      0   /* dense: k-of-n vote passed and the on-site intensity reached a level */
#define QS_DMODE_ONSITE    1   /* on-site tau_c-Pd layer alone (sparse mode, or dense fallback) */
#define QS_DMODE_FORECAST  2   /* level raised 1 -> 2 by an accepted forecaster escalation */
/* Configured network mode (settings `mode`; statusd hello `mode`: dense | sparse) */
#define QS_CFG_DENSE       0
#define QS_CFG_ONSITE      1

/* QS_ST_DECISION: the detector decided, or raised the level, for an event. Times: wall ns.
 * statusd event id: ev-<event_ns / 1e6>-<boot_id[0..6]> (event_ns = first station trigger). */
typedef struct {
    uint16_t type;                /* QS_ST_DECISION */
    uint16_t source;              /* station whose on-site estimate set est_mmi */
    uint32_t event_seq;           /* detector event counter (1, 2, ...; pulse values carry it) */
    uint64_t t_ns;                /* t_decision: wall ns when the detector decided */
    uint64_t event_ns;            /* t_onset: sample time of the event's first station trigger */
    uint64_t t_data_ns;           /* sample time of the newest sample the decision used */
    int32_t  level;               /* new level 1/2 */
    int32_t  prev_level;          /* level before this decision (0 = first decision) */
    float    est_mmi;             /* max on-site MMI estimate over the healthy triggered stations */
    float    pd_cm, tau_c_s;      /* on-site parameters of that station (3 s window) */
    uint32_t picks_mask;          /* stations triggered in this event (bit = station index) */
    uint32_t healthy_mask;        /* stations not excluded by health (QS_H_EXCLUDE_MASK / stale) */
    uint16_t n_picks;             /* healthy triggered stations */
    uint8_t  vote_k, vote_n;      /* configured k of n */
    uint8_t  mode;                /* QS_DMODE_* */
    uint8_t  mode_fallback;       /* 1: dense configured but < k healthy -> decided on site */
    uint8_t  escalated_by_ai;     /* 1: an accepted QS_PC_ESCALATE set this level */
    uint8_t  cfg_mode;            /* QS_CFG_* active when deciding */
    uint32_t settings_rev;        /* settings revision in force (QS_PC_SETTINGS value) */
} qs_decision_status_t;

/* QS_ST_TRIGGER: a station's first STA/LTA trigger in an event (statusd `trigger`). */
typedef struct {
    uint16_t type;                /* QS_ST_TRIGGER */
    uint16_t source;              /* station index */
    uint32_t event_seq;
    uint64_t t_ns;                /* t_trigger: sample time of the trigger */
    uint64_t event_ns;            /* first trigger of the event (== t_ns when first) */
    float    ratio;               /* STA/LTA at the trigger */
    uint16_t flags;               /* station health flags at the trigger */
    uint8_t  first;               /* 1: opened the event (QS_PC_TRIGGER sent to the forecaster) */
    uint8_t  onsite_armed;        /* 1: on-site window opened (0: filters not yet warm) */
} qs_trigger_status_t;

/* QS_ST_DETNOTE: everything else the detector reports (escalations, fallback, event end,
 * settings, station devices). text is a NUL-terminated human-readable line for the log. */
#define QS_DN_ESC_ACCEPTED  1   /* a = requested level, b = level before */
#define QS_DN_ESC_REJECTED  2   /* a = requested level, b = current level, reason = QS_ESC_* */
#define QS_DN_EVENT_END     3   /* a = final level, b = escalated_by_ai */
#define QS_DN_FALLBACK      4   /* a = 1 dense -> on-site fallback, 0 dense restored; b = healthy count */
#define QS_DN_SETTINGS      5   /* a = 1 applied / 0 rejected (old kept) / 2 deferred (event open:
                                 * applied at its close, then a second note a = 1), b = settings_rev */
#define QS_DN_SETTINGS_DEFERRED 2
#define QS_DN_STATION       6   /* source = station, a = 1 opened / 0 lost */
#define QS_DN_SPIKE_VETO    7   /* source = station: its pick had QS_H_SPIKE in [pick - 0.5 s, pick + 3 s];
                                 * it may neither decide nor vote for that pick */
#define QS_DN_PULSE_DROPPED 8   /* a = pulse code, b = sender euid: ESCALATE/SETTINGS from an unexpected uid */
#define QS_DN_GLITCH_VETO   9   /* source = station: its pick's acceleration over [pick - 0.5 s, pick + 3 s]
                                 * is an impulse (a = samples >= half peak, b = top-5 energy permille);
                                 * it may neither decide nor vote for that pick */
#define QS_ESC_OK           0
#define QS_ESC_NO_EVENT     1   /* no event open */
#define QS_ESC_NO_DECISION  2   /* event open but nothing decided yet: the AI never creates one */
#define QS_ESC_NOT_HIGHER   3   /* requested level <= current level: the AI never lowers/cancels */
#define QS_ESC_RANGE        4   /* requested level > 2 or < 0 */
#define QS_ESC_WRONG_EVENT  5   /* pulse seq names another (earlier) event */
typedef struct {
    uint16_t type;                /* QS_ST_DETNOTE */
    uint16_t source;
    uint32_t event_seq;           /* 0 = no event */
    uint64_t t_ns;                /* wall ns */
    uint64_t event_ns;
    uint16_t kind;                /* QS_DN_* */
    uint16_t reason;              /* QS_ESC_* for escalations */
    int32_t  a, b;
    char     text[68];
} qs_det_note_t;

/* ---- qsctl -> statusd (Task 6) ----
 * A local operator command: text is one command line in the TCP protocol's form,
 * {"cmd":"<name>","args":[...]} (no auth: statusd checks the sender with ConnectClientInfo, root
 * or statusd's own service uid only), validated by the same code (statusd/cmd.c). Replied with
 * qs_st_cmd_reply_t (MsgReply status EOK) once the command has run (forwarded commands wait for
 * the supervisor, at most ~1 s). */
#define QS_CMD_TEXT_MAX  (QS_ST_MSG_MAX - 16)
typedef struct {
    uint16_t type;                /* QS_ST_CMD */
    uint16_t source;              /* 0 */
    uint32_t len;                 /* bytes of text (excluding the NUL), < QS_CMD_TEXT_MAX */
    uint64_t t_ns;
    char     text[QS_CMD_TEXT_MAX];
} qs_st_cmd_t;
typedef struct {
    int32_t ok;                   /* 1 ok, 0 error */
    char    error[12];            /* "E_CMD" etc.; "" when ok */
    char    detail[48];           /* e.g. "no supervisor", "event still active" */
} qs_st_cmd_reply_t;

/* ---- supervisor -> statusd (Task 7) ---- */
/* QS_ST_PROCESS: one process of the supervisor's table changed (start, death, restart, backoff). */
#define QS_PROC_RUNNING     0
#define QS_PROC_DEAD        1
#define QS_PROC_RESTARTING  2
#define QS_PROC_BACKOFF     3
#define QS_PROC_STALLED     4     /* an asset alive but silent > 1 s while the others report (M4): SIGKILLed
                                   * and restarted 2 s later unless it reports again */
#define QS_POL_FIFO         1     /* SCHED_FIFO */
#define QS_POL_RR           2     /* SCHED_RR */
#define QS_POL_OTHER        3
typedef struct {
    uint16_t type;                /* QS_ST_PROCESS */
    uint16_t source;              /* process index in the supervisor's table */
    uint32_t pid;
    uint64_t t_ns;
    uint32_t restarts;
    int16_t  prio;
    uint8_t  policy;              /* QS_POL_* */
    uint8_t  state;               /* QS_PROC_* */
    char     name[32];            /* [A-Za-z0-9_.-]{1,31}, NUL-terminated */
    /* added in Task 7 (trailing, so the leading layout is unchanged) */
    uint64_t last_restart_ns;     /* wall ns of the last restart after an unintended death (0 = never) */
    uint32_t backoff_ms;          /* RESTARTING / BACKOFF: delay before the next restart; else 0 */
    uint32_t flags;               /* QS_PROC_F_* */
} qs_process_status_t;
#define QS_PROC_F_STORM     1     /* restart_storm: >= 5 restarts within 30 s (cleared after 10 s up) */
#define QS_PROC_F_OPTIONAL  2     /* an optional process (procs.conf optional=1) */
#define QS_PROC_F_MISSING   4     /* optional and not installed (its binary is absent): state dead */
/* QS_ST_DRILL: drill lifecycle (statusd `drill` line). */
#define QS_DRILL_START   0
#define QS_DRILL_END     1
#define QS_DRILL_NONE    0        /* result while running */
#define QS_DRILL_PASS    1
#define QS_DRILL_FAIL    2
typedef struct {
    uint16_t type;                /* QS_ST_DRILL */
    uint16_t source;              /* 0 */
    uint16_t phase;               /* QS_DRILL_START | QS_DRILL_END */
    uint16_t result;              /* QS_DRILL_NONE | PASS | FAIL */
    uint64_t t_ns;
    char     name[24];            /* drill name (statusd's allow-list) */
    char     detail[64];          /* printable ASCII, NUL-terminated */
} qs_drill_status_t;

/* ---- forecaster -> statusd (Task 8b) ----
 * QS_ST_FORECAST: the forecaster's estimate for an event (statusd `forecast` line), sent once the
 * trigger station's 3 s window is done (or the 4 s timeout), and again when it later sends the
 * escalation (a DECISION 1 that arrived after the forecast). The forecaster cannot know whether the
 * detector accepted the escalation: `escalated` means requested; statusd sets the line's `changed`
 * from the detector's QS_DN_ESC_ACCEPTED note / escalated_by_ai decision for the same event. */
#define QS_FC_NONE        0   /* no estimate (statusd model "none") */
#define QS_FC_GBM         1   /* the GBM on the window's 15 features ("gbm-c v<model_version>") */
#define QS_FC_FALLBACK    2   /* tau_c-Pd on-site intensity of the same CLEAN window ("tau_c-pd fallback"):
                                 * reasons NO_MODEL, INVALID (non-finite model output), TIMEOUT (>= 1 s) */
/* Why the forecast is not the GBM's (QS_FCR_OK for a GBM forecast). GAP / FLAT / STALE: the window
 * had samples the detector's health rules exclude (QS_H_EXCLUDE_MASK): always QS_FC_NONE, no estimate,
 * never an escalation. */
#define QS_FCR_OK         0
#define QS_FCR_GAP        1   /* a sequence gap (QS_H_GAP) inside the window */
#define QS_FCR_FLAT       2   /* QS_H_FLAT inside the window */
#define QS_FCR_STALE      3   /* QS_H_STALE or QS_H_SKEW inside the window */
#define QS_FCR_WARMUP     4   /* the station's filters were not warm (< 20 s of data) at its trigger */
#define QS_FCR_INVALID    5   /* a feature or the model output was not finite */
#define QS_FCR_TIMEOUT    6   /* 3 s of window samples did not arrive within 4 s of the TRIGGER pulse */
#define QS_FCR_NO_STATION 7   /* the trigger station index is not one the forecaster reads */
#define QS_FCR_NO_MODEL   8   /* the tree table failed its start-up check */
#define QS_FCR_SUPERSEDED 9   /* the next event's TRIGGER came before this one's window was done */
#define QS_FCR_MAX        9
typedef struct {
    uint16_t type;                /* QS_ST_FORECAST */
    uint16_t source;              /* trigger station index (the detector's order) */
    uint32_t event_seq;           /* the detector's event (from QS_PC_TRIGGER) */
    uint64_t t_ns;                /* wall ns when sent */
    uint64_t t_trigger_ns;        /* sample time of the station's trigger sample (window = next 3 s); 0 = none */
    uint64_t t_data_ns;           /* sample time of the newest window sample used; 0 = none */
    float    est_mmi;             /* NaN for QS_FC_NONE */
    float    log10_pga;           /* the GBM's output (log10 cm/s^2); NaN unless QS_FC_GBM */
    float    pd_cm, tau_c_s;      /* on-site parameters of the same window (as far as it got) */
    uint32_t eval_ns;             /* model evaluation time measured by the forecaster (0 = not measured) */
    uint16_t model_version;       /* QS_GBM_VERSION */
    uint8_t  kind;                /* QS_FC_* */
    uint8_t  reason;              /* QS_FCR_* */
    uint8_t  level;               /* qs_level(est_mmi) with the active policy (0 for NONE) */
    uint8_t  decided;             /* highest detector level heard for this event (QS_PC_DECISION) */
    uint8_t  escalated;           /* 1: QS_PC_ESCALATE(seq, 2) was sent for this event (requested) */
    uint8_t  pad_;
} qs_forecast_status_t;
/* statusd `model`: QS_FC_MODEL_GBM_PREFIX "<model_version>" ("gbm-c v1"), or the other two */
#define QS_FC_MODEL_GBM_PREFIX "gbm-c v"
#define QS_FC_MODEL_FALLBACK   "tau_c-pd fallback"
#define QS_FC_MODEL_NONE       "none"
static inline const char *qs_fc_reason_name(int r)
{
    static const char *const n[] = { "ok", "gap", "flatline", "stale", "warmup", "invalid", "timeout",
                                     "no_station", "no_model", "superseded" };
    return r >= 0 && r <= QS_FCR_MAX ? n[r] : "unknown";
}
_Static_assert(sizeof(qs_forecast_status_t) <= QS_ST_MSG_MAX, "qs_forecast_status_t exceeds QS_ST_MSG_MAX");

/* ---- statusd -> qs/supervisor (Task 7 implements the receiver) ----
 * statusd forwards the operator's replay / drill / stop with MsgSend (TimerTimeout 500 ms, send +
 * reply) and maps the reply: QS_SUP_OK -> ok, QS_SUP_BUSY -> E_BUSY, QS_SUP_BADARG -> E_ARG (no
 * such corpus event / drill), QS_SUP_FAIL -> E_BUSY with the detail; no supervisor or a timeout ->
 * E_BUSY "no supervisor". Before a replay statusd has already sent QS_PC_RESET (value 0) to every
 * asset. The supervisor checks the sender (root or the service uid) like every other channel. */
#define QS_SUP_CMD       0x280    /* message type (above _IO_MAX, distinct from QS_ST_*) */
#define QS_SUP_REPLAY    1        /* arg = corpus event id ([a-z0-9_-]{1,64}) */
#define QS_SUP_DRILL     2        /* arg = drill name */
#define QS_SUP_STOP      3        /* stop the running replay / drill (arg "") */
#define QS_SUP_OK        0
#define QS_SUP_BUSY      1
#define QS_SUP_BADARG    2
#define QS_SUP_FAIL      3
typedef struct {
    uint16_t type;                /* QS_SUP_CMD */
    uint16_t op;                  /* QS_SUP_REPLAY | DRILL | STOP */
    uint32_t req;                 /* statusd's request counter (echoed) */
    uint64_t t_ns;
    char     arg[72];             /* NUL-terminated */
} qs_sup_cmd_t;
typedef struct {
    int32_t  status;              /* QS_SUP_* */
    uint32_t req;
    char     detail[56];          /* printable ASCII, NUL-terminated ("" if none) */
} qs_sup_reply_t;

/* Every message to qs/statusd fits the receive buffer (QS_ST_MSG_MAX) and a qs_link queue slot
 * (QS_MSGQ_MAX, also 128 in common/qs_msgq.h); test_msgq checks the same at run time. */
_Static_assert(sizeof(qs_st_cmd_t) <= QS_ST_MSG_MAX, "qs_st_cmd_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_process_status_t) <= QS_ST_MSG_MAX, "qs_process_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_drill_status_t) <= QS_ST_MSG_MAX, "qs_drill_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_status_t) <= QS_ST_MSG_MAX, "qs_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_replay_status_t) <= QS_ST_MSG_MAX, "qs_replay_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_decision_status_t) <= QS_ST_MSG_MAX, "qs_decision_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_trigger_status_t) <= QS_ST_MSG_MAX, "qs_trigger_status_t exceeds QS_ST_MSG_MAX");
_Static_assert(sizeof(qs_det_note_t) <= QS_ST_MSG_MAX, "qs_det_note_t exceeds QS_ST_MSG_MAX");

/* Names */
#define QS_DEV_STATION_PREFIX  "/dev/qs/station/"   /* + "<NET>.<STA>" */
#define QS_CH_DETECTOR         "qs/detector"
#define QS_CH_STATUSD          "qs/statusd"
#define QS_CH_ASSET_PREFIX     "qs/asset/"          /* + "<id>" */
#define QS_CH_SUPERVISOR       "qs/supervisor"

/* ---- priority layout (SCHED_FIFO; the table and the reasons: docs/priorities.md) ----
 * stop path 64-70 (below) > statusd 30 > statusd's qs/supervisor link 25 > forecaster 20 > statusd
 * wave reader 18 > qs_hog 15 (the cpu_hog drill's load). QS_TELEMETRY_PRIO is the qs_link priority
 * OFF the stop path (statusd's link to the supervisor): above the hog, below statusd. */
#define QS_TELEMETRY_PRIO      25
/* The stop path runs in the privileged band above 63 (security gate 1, H1): procnto's default -P 64
 * leaves 1..63 to any non-root process, so a non-root FIFO 63 spinner preempts nothing below.
 * EVERY thread of a stop-path process is in that band: its control threads at its QS_PRIO_* below,
 * and its log, qs_link and helper threads at QS_PRIO_STOP_AUX (64, just above the ceiling, never
 * above a control thread). QNX reaps a SIGKILLed process only once each of its threads has run, so
 * one thread at or below a non-root load would hold a killed stop-path process, and its restart,
 * until that load ends (the all drill, 2026-12-12: the killed T2 restarted 12.2 s late behind its
 * FIFO 10 log thread under the FIFO 15 hog).
 * Each of these processes keeps PROCMGR_AID_PRIORITY only for QS_PRIO_STOP_AUX up to its own
 * priority (qs_drop_root's subrange, locked): station_rm's reaches 70, the range of its former
 * inheriting channel (it now serves every client at 68 on a fixed-priority channel). A pulse to another
 * process is sent at the receiver's priority (a pulse above 63 must lie in the receiving process's
 * range). */
#define QS_PRIO_UNPRIV_MAX     63
#define QS_PRIO_STOP_AUX       (QS_PRIO_UNPRIV_MAX + 1)   /* 64: stop-path log, qs_link, helper threads */
/* the log / qs_link / helper priority of a process whose control priority is p: QS_PRIO_STOP_AUX in the
 * privileged band, else p itself (a hand-started test run below 64 never has a thread above its -p) */
#define QS_PRIO_AUX_FOR(p)     ((p) > QS_PRIO_UNPRIV_MAX ? QS_PRIO_STOP_AUX : (p))
#define QS_PRIO_DETECTOR       70
#define QS_PRIO_STATION_RM     68
#define QS_PRIO_REPLAYER       67
#define QS_PRIO_ASSET          65
#define QS_PRIO_SUPERVISOR     64
#define QS_PRIO_STATUSD        30
#define QS_PRIO_FORECASTER     20

/* ---- uid layout: every process but the supervisor drops root to its own uid after setup
 * (common/qs_priv.h; the table: docs/priorities.md). The defaults of every -u / -d / --uid flag. */
#define QS_UID_WRITER          1001   /* replayer: the only writer of /dev/qs/station/<id>          */
#define QS_UID_SERVICE         1002   /* statusd only; owns QS_RUN_DIR                               */
#define QS_GID_SERVICE         1002   /* group quakestop: QS_RUN_DIR and settings.conf (0750 / 0640) */
#define QS_UID_DETECTOR        1003   /* detector (gid QS_GID_SERVICE: it reads run/settings.conf)  */
#define QS_UID_STATION         1004   /* station_rm                                                   */
#define QS_UID_ASSET_FIRST     1010   /* asset_ctl: one uid per asset (security gate 1, M4), procs.conf */
#define QS_UID_ASSET_LAST      1029   /* order from 1010 (1010-1014 shipped); restart snapshots are    */
                                      /* created after the drop, so each belongs to its own asset     */
#define QS_UID_HOG             1006   /* qs_hog, the cpu_hog drill's load: spawned as this uid       */
#define QS_UID_FORECASTER      1007   /* forecaster (gid QS_GID_SERVICE: it reads run/settings.conf) */
/* The supervisor stays root (it spawns under other uids and receives process-death events) and
 * denies itself the root abilities it never uses (supervisor.c). Who may send what: qs_senders.h. */
#define QS_CH_FORECASTER       "qs/forecaster"

/* Detector settings, written by statusd (atomically: tmp + rename in the same directory) and read by
 * the detector. QS_RUN_DIR is owned by statusd's service uid and group (QS_GID_SERVICE), mode 0750;
 * the file is 0640, read by the detector (QS_UID_DETECTOR) and the forecaster (QS_UID_FORECASTER) in that
 * group; scripts/deploy-target.sh creates it and seeds settings.conf from target/conf/. Both
 * statusd and the detector default to this path (-c overrides); the supervisor passes the same. */
#define QS_RUN_DIR               "/data/quakestop/run"
#define QS_SETTINGS_CONF_DEFAULT QS_RUN_DIR "/settings.conf"

#endif
