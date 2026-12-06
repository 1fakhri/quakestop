#include "qs_dsp.h"
#include <math.h>

void qs_stalta_init(qs_stalta_t *s, float sta_s, float lta_s, float rate_hz)
{
    s->sta = s->lta = 0.0f;
    s->a_sta = 1.0f / (sta_s * rate_hz);
    s->a_lta = 1.0f / (lta_s * rate_hz);
    s->n = 0;
    s->warm = (uint32_t)(lta_s * rate_hz);
}

float qs_stalta_push(qs_stalta_t *s, float x)
{
    float a = fabsf(x);
    s->sta += s->a_sta * (a - s->sta);
    s->lta += s->a_lta * (a - s->lta);
    if (s->n < s->warm) { s->n++; return 0.0f; }
    return s->lta > 1e-30f ? s->sta / s->lta : 0.0f;
}
