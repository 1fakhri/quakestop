/* True-timing replay schedule; see schedule.h for the timing and gap rules. */
#include <math.h>
#include <string.h>
#include "qs_time.h"
#include "schedule.h"

uint32_t qs_sched_npkts(const qs_qsr_t *q, double duration_s)
{
    uint64_t ns = q->n;
    if (duration_s > 0.0) {
        double lim = ceil(duration_s * q->rate_hz - 1e-9);
        if (lim < (double)ns) ns = (uint64_t)lim;
    }
    return (uint32_t)((ns + QS_PKT_MAX - 1) / QS_PKT_MAX);
}

uint64_t qs_sched_offset_ns(uint64_t sample_index, double speed)
{
    if (speed <= 0.0) speed = 1.0;
    /* exact integer path at speed 1: 10 ms per sample at 100 Hz */
    uint64_t ns = sample_index * (QS_NS_PER_S / QS_RATE_HZ);
    return speed == 1.0 ? ns : (uint64_t)llround((double)ns / speed);
}

uint64_t qs_sched_link_ns(const qs_qsr_t *q, double speed)
{
    if (speed <= 0.0) speed = 1.0;
    uint64_t ns = (uint64_t)q->link_delay_ms * 1000000ull;
    return speed == 1.0 ? ns : (uint64_t)llround((double)ns / speed);
}

int qs_sched_packet(const qs_qsr_t *q, uint32_t k, uint32_t npkts, uint64_t w0_ns, double speed,
                    qs_pkt_t *pkt, uint64_t *due_ns)
{
    if (k >= npkts) return -1;
    uint64_t i0 = (uint64_t)k * QS_PKT_MAX;
    if (i0 >= q->n) return -1;
    uint64_t n = q->n - i0;
    if (n > QS_PKT_MAX) n = QS_PKT_MAX;

    memset(pkt, 0, sizeof *pkt);
    pkt->seq = k;
    pkt->n = (uint16_t)n;
    pkt->t_origin_ns = w0_ns + qs_sched_offset_ns(i0, speed);
    *due_ns = pkt->t_origin_ns + qs_sched_link_ns(q, speed);

    int gap = 0;
    for (uint64_t i = 0; i < n; i++) {
        const float *s = &q->zne[3 * (i0 + i)];
        if (isnan(s[0]) || isnan(s[1]) || isnan(s[2])) gap = 1;
        pkt->z[i] = s[0]; pkt->n_[i] = s[1]; pkt->e[i] = s[2];
    }
    return gap ? 0 : 1;
}
