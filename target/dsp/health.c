#include "qs_dsp.h"
#include <math.h>

#define MS_ALPHA (1.0f / (10.0f * QS_RATE_HZ))      /* 10 s mean-square time constant */
#define SPIKE_WARMUP QS_RATE_HZ                     /* 1 s */

void qs_health_init(qs_health_t *h)
{
    h->have_seq = 0; h->last_seq = 0; h->nsamp = 0;
    for (int c = 0; c < 3; c++) { h->last[c] = 0.0f; h->run[c] = 0; h->ms[c] = 0.0f; h->mean[c] = 0.0f; }
}

uint16_t qs_health_update(qs_health_t *h, const qs_pkt_t *p, uint64_t now_ns)
{
    uint16_t f = 0;
    if (h->have_seq && p->seq != h->last_seq + 1u) f |= QS_H_GAP;
    h->have_seq = 1; h->last_seq = p->seq;

    uint64_t arr = p->t_arrival_ns ? p->t_arrival_ns : now_ns;
    if (arr > p->t_origin_ns && arr - p->t_origin_ns > QS_STALE_NS) f |= QS_H_STALE;
    if (p->t_origin_ns > arr && p->t_origin_ns - arr > QS_SKEW_TOL_NS) f |= QS_H_SKEW;

    int n = p->n > QS_PKT_MAX ? QS_PKT_MAX : p->n;
    for (int i = 0; i < n; i++) {
        const float x[3] = { p->z[i], p->n_[i], p->e[i] };
        for (int c = 0; c < 3; c++) {
            if (fabsf(x[c]) >= QS_FULL_SCALE_MS2) f |= QS_H_CLIP;
            if (h->nsamp > 0 && x[c] == h->last[c]) h->run[c]++; else h->run[c] = 1;
            if (h->run[c] >= QS_FLAT_SAMPLES) f |= QS_H_FLAT;
            if (h->nsamp == 0) h->mean[c] = x[c];
            float d = x[c] - h->mean[c];                /* detrended: DC offset must not mask spikes */
            if (h->nsamp >= SPIKE_WARMUP && h->ms[c] > 0.0f &&
                d * d > QS_SPIKE_FACTOR * QS_SPIKE_FACTOR * h->ms[c]) f |= QS_H_SPIKE;
            h->ms[c] += MS_ALPHA * (d * d - h->ms[c]);
            h->mean[c] += MS_ALPHA * d;
            h->last[c] = x[c];
        }
        h->nsamp++;
    }
    return f;
}
