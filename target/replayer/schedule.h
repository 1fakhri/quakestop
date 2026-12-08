/* True-timing replay schedule (portable). The record is shifted to "now":
 *   packet k carries samples [10k, 10k+n) and
 *   t_origin_ns(k) = w0_ns + (10k samples / 100 Hz) / speed          (wall clock)
 *   due_ns(k)      = t_origin_ns(k) + link_delay_ms / speed           (when it is written)
 * w0_ns is the replay start (wall clock). The replayer writes a packet at due_ns and stamps
 * t_arrival_ns with the actual wall time of the write, so arrival - origin = link delay + jitter.
 * speed != 1 is a uniform time-lapse (origins, link delay and delivery all scale); timing
 * claims are made at speed 1 only.
 *
 * Gaps: a packet containing any NaN sample is not delivered at all (qs_sched_packet returns 0).
 * Its seq number is still consumed, so the next delivered packet jumps seq and the station's
 * health raises QS_H_GAP, exactly as a lost telemetry packet would. Gap granularity is one
 * packet (100 ms). */
#ifndef QS_SCHEDULE_H
#define QS_SCHEDULE_H
#include <stdint.h>
#include "qs_proto.h"
#include "qsr.h"

/* Packets to replay: ceil(min(n, duration_s * rate) / QS_PKT_MAX); duration_s <= 0 = whole record. */
uint32_t qs_sched_npkts(const qs_qsr_t *q, double duration_s);
/* Offset of sample index i from w0, in ns, at the given speed. */
uint64_t qs_sched_offset_ns(uint64_t sample_index, double speed);
/* Link delay at the given speed, in ns. */
uint64_t qs_sched_link_ns(const qs_qsr_t *q, double speed);
/* Build packet k (0 <= k < npkts): seq = k, n samples, t_origin_ns; t_arrival_ns = 0 and
 * flags = 0 (stamped at write / by station_rm). *due_ns = origin + link delay.
 * Returns 1 = deliver, 0 = gap (contains NaN: skip, seq consumed), -1 = k out of range. */
int qs_sched_packet(const qs_qsr_t *q, uint32_t k, uint32_t npkts, uint64_t w0_ns, double speed,
                    qs_pkt_t *pkt, uint64_t *due_ns);
#endif
