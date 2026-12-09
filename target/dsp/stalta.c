#include "qs_dsp.h"
#include <math.h>

void qs_stalta_init(qs_stalta_t *s, float sta_s, float lta_s, float rate_hz)
{
    float rc = 1.0f / (6.2831853f * QS_STALTA_HP_HZ), dt = 1.0f / rate_hz;
    s->sta = s->lta = 0.0f;
    s->a_sta = 1.0f / (sta_s * rate_hz);
    s->a_lta = 1.0f / (lta_s * rate_hz);
    s->hp_a = rc / (rc + dt);
    s->hx = s->hy = 0.0f;
    s->started = 0;
    s->n = 0;
    s->warm = (uint32_t)(lta_s * rate_hz);
}

float qs_stalta_push(qs_stalta_t *s, float x)
{
    if (!s->started) { s->hx = x; s->hy = 0.0f; s->started = 1; }   /* no start-up transient */
    float y = s->hp_a * (s->hy + x - s->hx);
    s->hx = x; s->hy = y;
    float a = fabsf(y);
    s->sta += s->a_sta * (a - s->sta);
    s->lta += s->a_lta * (a - s->lta);
    if (s->n < s->warm) { s->n++; return 0.0f; }
    return s->lta > 1e-30f ? s->sta / s->lta : 0.0f;
}

void qs_stalta_retune(qs_stalta_t *s, float sta_s, float lta_s, float rate_hz)
{
    s->a_sta = 1.0f / (sta_s * rate_hz);
    s->a_lta = 1.0f / (lta_s * rate_hz);
    uint32_t w = (uint32_t)(lta_s * rate_hz);
    if (s->n >= s->warm) { s->warm = w; s->n = w; }   /* warm-up done: stays done (LTA is a running average) */
    else s->warm = w;                                  /* still warming: finish against the new length */
}
