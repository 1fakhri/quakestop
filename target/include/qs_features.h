/* QuakeStop forecaster features: portable C11, no QNX headers, no malloc.
 *
 * Shared definition used by the host trainer (model/features.py mirrors this arithmetic, parity is
 * unit-tested) and by the on-target forecaster (Task 8b). Built on the on-site filter chain of
 * qs_dsp.h (qs_onsite_t): vertical acceleration (m/s^2) is high-passed at 0.075 Hz, integrated to
 * velocity, high-passed, integrated to displacement, high-passed. Nothing here re-implements those
 * filters; the features read the filtered acceleration/velocity/displacement of the on-site chain.
 *
 * For t = 1, 2, 3 s after the trigger (window samples 1..t*rate), in this order, 15 floats:
 *     [ log10(Pd_cm), log10(Pv_cm_s), log10(Pa_cm_s2), tau_c_s, log10(CAV_cm_s) ]   (t = 1)
 *     [ same 5 ]                                                                       (t = 2)
 *     [ same 5 ]                                                                       (t = 3)
 * Pd = peak |u| (cm), Pv = peak |v| (cm/s), Pa = peak |a| (cm/s^2) of the high-passed signals within the
 * window so far; tau_c = 2*pi*sqrt(int u^2 / int v^2) (s) over the window so far (Kanamori 2005);
 * CAV = cumulative absolute velocity = int |a| dt (cm/s) of the high-passed acceleration (Reed &
 * Kassawara 1990 definition). log10 arguments are floored at QS_FEAT_FLOOR.
 */
#ifndef QS_FEATURES_H
#define QS_FEATURES_H
#include <stdint.h>
#include "qs_dsp.h"

#define QS_FEAT_PER_T   5
#define QS_FEAT_N       15       /* 3 time points x QS_FEAT_PER_T */
#define QS_FEAT_FLOOR   1e-9f    /* floor of every log10 argument */
#define QS_FEAT_TRIG_RATIO QS_TRIG_RATIO_DEFAULT

typedef struct {
    qs_onsite_t on;
    double cav_ms;               /* int |a| dt, m/s */
    float pa_ms2, pv_ms;         /* peak |a|, |v| of the high-passed signals in the window */
    uint32_t n, per_s;           /* window samples consumed, samples per second */
    int ready;                   /* 1 once the full 3 s window has been consumed */
    float f[QS_FEAT_N];
} qs_feat_t;

void qs_feat_init(qs_feat_t *s, float rate_hz);
/* Keep pushing every sample (pre-roll) so the filters are warm. Opens the 3 s window at the current
 * position; returns 0 (ignored) if fewer than QS_ONSITE_WARMUP_S of samples were pushed. */
int  qs_feat_trigger(qs_feat_t *s);
/* Push one vertical acceleration sample (m/s^2). Returns 1 once the full window has been consumed
 * (features then final in s->f); before that, rows of s->f for elapsed seconds are already valid. */
int  qs_feat_push(qs_feat_t *s, float z_acc);

/* Offline convenience, identical to what the target does sample by sample: STA/LTA (0.2 s / 10 s,
 * ratio > QS_FEAT_TRIG_RATIO, 0.1 Hz detrend) is run on z, the trigger is the first sample with
 * ratio above threshold that is accepted by the 20 s warm-up gate. If trig_idx >= 0 the trigger
 * is forced at that sample index instead (it must still be warm). The window is samples
 * trig+1 .. trig+3*rate. Returns 1 and fills out[QS_FEAT_N] (and *trig_out if non-NULL), or 0 if
 * there is no trigger or the record ends before the window does. */
int  qs_feat_from_record(const float *z, uint32_t n, float rate_hz, int32_t trig_idx,
                         float out[QS_FEAT_N], int32_t *trig_out);
#endif
