/* Portable core of one station device (no QNX headers): packet ring with per-reader cursors,
 * fault injection and health. station_rm.c wraps it in a QNX resource manager; host tests use it
 * directly.
 *
 * Ring semantics: every accepted packet is appended to a ring of QS_RING_LEN packets (6.4 s at
 * 10 pkt/s). Each reader owns a cursor (the absolute index of the next packet it will read) that
 * starts at the ring head when it opens the device, so a reader sees every packet written after
 * its open, in order, and readers never consume each other's packets. The writer never blocks:
 * if a reader falls more than QS_RING_LEN packets behind, its oldest unread packets are
 * overwritten, the reader resumes at the oldest packet still held, the skipped count is added to
 * its lost counter and that first packet is delivered with QS_H_GAP set. */
#ifndef QS_STATION_CORE_H
#define QS_STATION_CORE_H
#include <stdint.h>
#include "qs_proto.h"
#include "qs_dsp.h"
#include "qs_devctl.h"

#define QS_RING_LEN 64

typedef struct {
    qs_pkt_t buf[QS_RING_LEN];
    uint64_t head;              /* total packets ever pushed; next write goes to buf[head % LEN] */
} qs_ring_t;

void qs_ring_init(qs_ring_t *r);
void qs_ring_push(qs_ring_t *r, const qs_pkt_t *p);
int  qs_ring_ready(const qs_ring_t *r, uint64_t cursor);   /* 1 if a packet is waiting */
/* Copies the next packet for this cursor into *out and advances the cursor; returns 1, or 0 if
 * nothing is waiting. On overrun see the semantics above (*lost += skipped). */
int  qs_ring_next(const qs_ring_t *r, uint64_t *cursor, qs_pkt_t *out, uint32_t *lost);

typedef struct {
    qs_ring_t ring;
    qs_health_t health;
    uint16_t last_flags;
    uint64_t last_arrival_ns;   /* wall ns of the last accepted packet (reported); 0 = none */
    uint64_t last_rx_mono_ns;   /* monotonic ns of the last accepted packet (STALE test); 0 = none */
    uint32_t last_seq;
    uint32_t pkts_in, pkts_gap, pkts_dropped, pkts_rejected;
    uint32_t inject;            /* QS_INJ_* */
    float last[3];              /* last real sample (Z, N, E) seen by ingest */
    int have_last;
    float hold[3];              /* held value while flat-lining */
} qs_station_t;

void qs_station_init(qs_station_t *s);
/* Clocks (qs_time.h): now_ns is wall clock (qs_wall_ns(): stamps t_arrival_ns == 0 and feeds
 * qs_health_update, whose packet times are wall clock); now_mono_ns is monotonic (qs_now_ns())
 * and is the only clock used for the live STALE test, so a wall-clock step never fakes or hides
 * staleness.
 * Ingest one written packet. t_arrival_ns == 0 is stamped with now_ns.
 * The writer's flags are ignored: flags are recomputed here with qs_health_update.
 * Returns 1 = accepted into the ring, 0 = dropped by QS_INJ_GAP, -1 = rejected (n == 0,
 * n > QS_PKT_MAX or a non-finite sample: the detector's filters must never see NaN/Inf; the
 * seq jump on the next good packet raises QS_H_GAP). */
int      qs_station_ingest(qs_station_t *s, const qs_pkt_t *in, uint64_t now_ns, uint64_t now_mono_ns);
/* Live flags: last packet's flags, plus QS_H_STALE once no packet has been accepted for
 * > QS_STALE_NS of monotonic time. */
uint16_t qs_station_flags_now(const qs_station_t *s, uint64_t now_mono_ns);
int      qs_station_set_inject(qs_station_t *s, uint32_t mode);   /* 0 ok, -1 unknown mode */
/* Fills everything except readers / reader_lost (the resource manager owns those). */
void     qs_station_info(const qs_station_t *s, uint64_t now_mono_ns, qs_health_info_t *out);

/* Read-open admission (security gate 1: L5, and N1 run 2). The devices are 0640, owner the writer uid,
 * group QS_GID_SERVICE; on top of that every read-open is checked by uid:
 *   - allowed: root, the detector, the forecaster, statusd (the service uid, its wave reader) and the
 *     writer uid (its flatline/gap inject is an O_RDONLY open + devctl); anyone else: EACCES;
 *   - the detector has its own QS_RM_DET_READERS slots (a reopen may overlap the old descriptor) that
 *     nobody else can take;
 *   - every other uid except root at most QS_RM_PER_UID readers, and all non-detector readers together
 *     at most QS_RM_MAX_READERS - QS_RM_DET_READERS: else EBUSY.
 * So no local process, not even an allowed non-root one, can keep the detector from reading. */
#define QS_RM_MAX_READERS 8
#define QS_RM_DET_READERS 2
#define QS_RM_PER_UID     2
typedef struct { long detector, forecaster, service, writer; } qs_rm_uids_t;
/* 0 (admit), EACCES or EBUSY for a read-open by euid while open_uids[0..n) hold the read descriptors. */
int      qs_station_read_admit(long euid, const long *open_uids, int n, const qs_rm_uids_t *u);
/* Every open (run 3, L1): mode QS_OPEN_WRITE -> the writer uid only (EACCES; the single-writer EBUSY is
 * the glue's); QS_OPEN_READ and QS_OPEN_NONE (no access mode: stat, devctl, notify) -> the same uid
 * allow-list and caps as a read (qs_station_read_admit), counted with the open non-write descriptors,
 * so an ioflag-0 open can neither bypass the allow-list nor grow the descriptor list without bound. */
enum { QS_OPEN_NONE = 0, QS_OPEN_READ = 1, QS_OPEN_WRITE = 2 };
int      qs_station_open_admit(long euid, int mode, const long *open_uids, int n, const qs_rm_uids_t *u);
#endif
