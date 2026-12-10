/* QuakeStop station device control: devctl() numbers and payloads for /dev/qs/station/<NET>.<STA>.
 * The payload types and injection modes are portable (host tests use them); the DCMD_* numbers
 * need <devctl.h> and exist only when building for QNX. */
#ifndef QS_DEVCTL_H
#define QS_DEVCTL_H
#include <stdint.h>

/* Injection modes (DCMD_QS_INJECT). Applied by station_rm to every packet written after the
 * devctl, before health is computed, so readers see exactly what a faulty sensor would send. */
#define QS_INJ_CLEAR     0u   /* stop injecting; real samples flow again */
#define QS_INJ_SPIKE     1u   /* one-shot: +5 m/s^2 on the first Z sample of the next packet, then back
                                 * to CLEAR (QS_H_SPIKE, informational: never excludes the station) */
#define QS_INJ_GAP       2u   /* drop every packet (STALE after 1 s; GAP on the first packet after clear) */
#define QS_INJ_FLATLINE  3u   /* hold the last real sample on all components (QS_H_FLAT within 1 s) */
#define QS_INJ_MAX       QS_INJ_FLATLINE

#define QS_INJ_SPIKE_MS2 5.0f /* added to Z by QS_INJ_SPIKE */

typedef struct {
    uint32_t mode;            /* QS_INJ_* */
    uint32_t reserved;        /* 0 */
} qs_inject_cmd_t;

/* DCMD_QS_HEALTH reply. Times are wall-clock ns (qs_wall_ns()). */
typedef struct {
    uint16_t flags;           /* last accepted packet's QS_H_* | QS_H_STALE if none for > QS_STALE_NS */
    uint16_t inject;          /* active QS_INJ_* mode */
    uint32_t last_seq;        /* seq of the last accepted packet */
    uint64_t t_last_arrival_ns; /* 0 = no packet yet */
    uint32_t pkts_in;         /* packets accepted into the ring */
    uint32_t pkts_gap;        /* accepted packets flagged QS_H_GAP (seq jump, reorder, duplicate) */
    uint32_t pkts_dropped;    /* packets dropped by QS_INJ_GAP */
    uint32_t pkts_rejected;   /* packets rejected: n == 0, n > QS_PKT_MAX or a non-finite sample */
    uint32_t reader_lost;     /* packets overwritten before a slow reader read them (all readers) */
    uint32_t readers;         /* open descriptors, read or no-access (a no-access open counts since N4-1) */
} qs_health_info_t;

#ifdef __QNX__
#include <devctl.h>
/* _DCMD_MISC is the class QNX reserves for non-QNX devctls. */
#define DCMD_QS_HEALTH  __DIOF(_DCMD_MISC, 0x51, qs_health_info_t)  /* get health (any opener) */
#define DCMD_QS_INJECT  __DIOT(_DCMD_MISC, 0x52, qs_inject_cmd_t)   /* set injection (writer uid or root) */
#endif

#endif
