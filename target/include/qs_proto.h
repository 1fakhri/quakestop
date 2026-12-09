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

/* Status message types (first uint16_t of every message to qs/statusd). Kept above QNX's
 * system/io message range (_IO_BASE 0x100 .. _IO_MAX 0x1FF) so statusd can use the dispatch
 * layer (message_attach(dpp, NULL, QS_ST_MIN, QS_ST_MAX, ...)) next to name_attach's
 * _IO_CONNECT handling. */
#define QS_ST_BASE      0x200
#define QS_ST_DECISION  (QS_ST_BASE + 1)
#define QS_ST_ASSET     (QS_ST_BASE + 2)
#define QS_ST_HEALTH    (QS_ST_BASE + 3)
#define QS_ST_PROCESS   (QS_ST_BASE + 4)
#define QS_ST_BUDGET    (QS_ST_BASE + 5)
#define QS_ST_REPLAY    (QS_ST_BASE + 6)   /* sent as qs_replay_status_t (below), not qs_status_t */
#define QS_ST_TRIGGER   (QS_ST_BASE + 7)   /* sent as qs_trigger_status_t */
#define QS_ST_DETNOTE   (QS_ST_BASE + 8)   /* sent as qs_det_note_t */
#define QS_ST_MIN       QS_ST_DECISION
#define QS_ST_MAX       QS_ST_DETNOTE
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
        struct { uint32_t asset_id; int32_t state; uint64_t t_ack_ns; } asset;
        struct { uint16_t station; uint16_t flags; float lta; } health;
        struct { uint32_t pid; int32_t state; uint32_t restarts; } process;
        struct { uint32_t budget_us, used_us, deadline_misses; } budget;
    } u;
} qs_status_t;

/* Replay lifecycle (replayer -> statusd via MsgSend; statusd emits the `replay` line).
 * Same leading header as qs_status_t (type, source, pad_, t_ns), so statusd can dispatch on
 * `type` after receiving into a buffer of at least sizeof(qs_replay_status_t). */
#define QS_REPLAY_START  0
#define QS_REPLAY_END    1   /* all packets delivered */
#define QS_REPLAY_ABORT  2   /* stopped early (signal or write error) */
typedef struct {
    uint16_t type;                /* QS_ST_REPLAY */
    uint16_t source;              /* 0 */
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
#define QS_DN_SETTINGS      5   /* a = 1 applied / 0 rejected (old kept), b = settings_rev */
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

/* Names */
#define QS_DEV_STATION_PREFIX  "/dev/qs/station/"   /* + "<NET>.<STA>" */
#define QS_CH_DETECTOR         "qs/detector"
#define QS_CH_STATUSD          "qs/statusd"
#define QS_CH_ASSET_PREFIX     "qs/asset/"          /* + "<id>" */
#define QS_CH_SUPERVISOR       "qs/supervisor"
#define QS_CH_FORECASTER       "qs/forecaster"

#endif
