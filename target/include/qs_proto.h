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
#define QS_ST_MIN       QS_ST_DECISION
#define QS_ST_MAX       QS_ST_REPLAY

typedef struct {
    uint16_t type;                /* QS_ST_* */
    uint16_t source;              /* station / asset / process index */
    uint32_t pad_;
    uint64_t t_ns;
    union {
        struct { int32_t level; float est_mmi; uint32_t stations_mask; uint32_t pad_; } decision;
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

/* Names */
#define QS_DEV_STATION_PREFIX  "/dev/qs/station/"   /* + "<NET>.<STA>" */
#define QS_CH_DETECTOR         "qs/detector"
#define QS_CH_STATUSD          "qs/statusd"
#define QS_CH_ASSET_PREFIX     "qs/asset/"          /* + "<id>" */
#define QS_CH_SUPERVISOR       "qs/supervisor"
#define QS_CH_FORECASTER       "qs/forecaster"

#endif
