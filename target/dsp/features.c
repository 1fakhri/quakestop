#include "qs_features.h"
#include <math.h>

static float lg(double x)
{
    return (float)log10(x > (double)QS_FEAT_FLOOR ? x : (double)QS_FEAT_FLOOR);
}

void qs_feat_init(qs_feat_t *s, float rate_hz)
{
    qs_onsite_init(&s->on, rate_hz);
    s->per_s = (uint32_t)(rate_hz + 0.5f);
    s->cav_ms = 0.0; s->pa_ms2 = s->pv_ms = 0.0f;
    s->n = 0; s->ready = 0;
    for (int i = 0; i < QS_FEAT_N; i++) s->f[i] = 0.0f;
}

int qs_feat_trigger(qs_feat_t *s)
{
    if (!qs_onsite_trigger(&s->on)) return 0;
    s->cav_ms = 0.0; s->pa_ms2 = s->pv_ms = 0.0f;
    s->n = 0; s->ready = 0;
    for (int i = 0; i < QS_FEAT_N; i++) s->f[i] = 0.0f;
    return 1;
}

int qs_feat_push(qs_feat_t *s, float z_acc)
{
    qs_onsite_out_t out;
    qs_onsite_push(&s->on, z_acc, &out);
    /* the on-site push consumed a window sample iff its window counter advanced */
    if (!s->on.open || s->on.n == s->n) return s->ready;
    s->n = s->on.n;
    float a = s->on.prev_a, v = s->on.prev_v;      /* high-passed acceleration / velocity of this sample */
    s->cav_ms += (double)fabsf(a) * (double)s->on.dt;
    if (fabsf(a) > s->pa_ms2) s->pa_ms2 = fabsf(a);
    if (fabsf(v) > s->pv_ms) s->pv_ms = fabsf(v);
    if (s->per_s && s->n % s->per_s == 0 && s->n / s->per_s <= 3) {
        float *f = &s->f[(s->n / s->per_s - 1) * QS_FEAT_PER_T];
        const qs_onsite_t *o = &s->on;
        f[0] = lg((double)o->pd_m * 100.0);
        f[1] = lg((double)s->pv_ms * 100.0);
        f[2] = lg((double)s->pa_ms2 * 100.0);
        f[3] = o->sum_v2 > 1e-30 ? (float)(6.283185307179586 * sqrt(o->sum_u2 / o->sum_v2)) : 0.0f;
        f[4] = lg(s->cav_ms * 100.0);
    }
    if (s->n >= s->on.n_win) s->ready = 1;
    return s->ready;
}

int qs_feat_from_record(const float *z, uint32_t n, float rate_hz, int32_t trig_idx,
                        float out[QS_FEAT_N], int32_t *trig_out)
{
    qs_feat_t s;
    qs_stalta_t st;
    int triggered = 0;
    qs_feat_init(&s, rate_hz);
    qs_stalta_init(&st, QS_STA_S_DEFAULT, QS_LTA_S_DEFAULT, rate_hz);
    for (uint32_t i = 0; i < n; i++) {
        float r = qs_stalta_push(&st, z[i]);
        qs_feat_push(&s, z[i]);
        if (triggered) {
            if (s.ready) {
                for (int k = 0; k < QS_FEAT_N; k++) out[k] = s.f[k];
                return 1;
            }
        } else if (trig_idx >= 0 ? (int32_t)i == trig_idx : r > QS_FEAT_TRIG_RATIO) {
            if (qs_feat_trigger(&s)) {
                triggered = 1;
                if (trig_out) *trig_out = (int32_t)i;
            }
        }
    }
    return 0;
}
