#include "qs_dsp.h"
#include <math.h>

static float hp(qs_onsite_t *o, int st, float x)
{
    float y = o->hp_a * (o->hy[st] + x - o->hx[st]);
    o->hx[st] = x; o->hy[st] = y;
    return y;
}

void qs_onsite_init(qs_onsite_t *o, float rate_hz)
{
    float rc = 1.0f / (6.2831853f * QS_ONSITE_HP_HZ);
    float dt = 1.0f / rate_hz;
    for (int i = 0; i < 3; i++) o->hx[i] = o->hy[i] = 0.0f;
    o->dt = dt;
    o->hp_a = rc / (rc + dt);
    o->prev_a = o->prev_v = o->v = o->u = 0.0f;
    o->n_win = (uint32_t)(QS_ONSITE_WINDOW_S * rate_hz + 0.5f);
    o->warm_n = (uint32_t)(QS_ONSITE_WARMUP_S * rate_hz + 0.5f);
    o->seen = 0;
    o->open = 0;
    o->n = 0; o->sum_u2 = o->sum_v2 = 0.0; o->pd_m = 0.0f;
}

int qs_onsite_trigger(qs_onsite_t *o)
{
    if (o->seen < o->warm_n) return 0;
    o->open = 1;
    o->n = 0; o->sum_u2 = o->sum_v2 = 0.0; o->pd_m = 0.0f;
    return 1;
}

int qs_onsite_push(qs_onsite_t *o, float z_acc, qs_onsite_out_t *out)
{
    float a = hp(o, 0, z_acc);
    o->v += 0.5f * o->dt * (a + o->prev_a);   o->prev_a = a;
    float v = hp(o, 1, o->v);
    o->u += 0.5f * o->dt * (v + o->prev_v);   o->prev_v = v;
    float u = hp(o, 2, o->u);

    if (o->seen < o->warm_n) o->seen++;
    if (o->open && o->n < o->n_win) {
        o->n++;
        o->sum_u2 += (double)u * u;
        o->sum_v2 += (double)v * v;
        if (fabsf(u) > o->pd_m) o->pd_m = fabsf(u);
    }
    out->pd_cm = o->pd_m * 100.0f;
    out->tau_c_s = o->sum_v2 > 1e-30 ? (float)(6.283185307179586 * sqrt(o->sum_u2 / o->sum_v2)) : 0.0f;
    out->ready = o->open && o->n >= o->n_win;
    return out->ready;
}
