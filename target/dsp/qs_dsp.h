/* QuakeStop DSP library: portable C11, no QNX headers, no malloc (state in caller structs). */
#ifndef QS_DSP_H
#define QS_DSP_H
#include <stdint.h>
#include "qs_proto.h"

/* ---- Defaults (overridable later via settings) ---- */
#define QS_STA_S_DEFAULT        0.2f
#define QS_LTA_S_DEFAULT        10.0f
#define QS_TRIG_RATIO_DEFAULT   5.0f
#define QS_DETRIG_RATIO_DEFAULT 2.0f
#define QS_VOTE_K_DEFAULT       2
#define QS_VOTE_N_DEFAULT       3
#define QS_VOTE_WINDOW_S        3.0
#define QS_ONSITE_WINDOW_S      3.0f
#define QS_ONSITE_HP_HZ         0.075f
#define QS_MMI_STOP_DEFAULT     4.0f   /* level 2 (stop) at est MMI >= 4.0 */
#define QS_MMI_SLOW_DEFAULT     3.0f   /* level 1 (slow) at est MMI >= 3.0 */
#define QS_FULL_SCALE_MS2       19.6133f /* 2 g: |x| >= this -> QS_H_CLIP */
#define QS_STALE_NS             1000000000ull /* arrival - origin > 1 s -> QS_H_STALE */
#define QS_FLAT_SAMPLES         100    /* 1 s of identical values -> QS_H_FLAT */
#define QS_SPIKE_FACTOR         50.0f  /* |x| > 50 x running RMS -> QS_H_SPIKE */

/* ---- STA/LTA ----
 * Characteristic function: |x| (absolute value). STA and LTA are exponential moving averages
 * of |x| with time constants sta_s / lta_s. qs_stalta_push returns STA/LTA, or 0.0 during the
 * first lta_s seconds (warm-up). */
typedef struct {
    float sta, lta, a_sta, a_lta;
    uint32_t n, warm;
} qs_stalta_t;
void  qs_stalta_init(qs_stalta_t *s, float sta_s, float lta_s, float rate_hz);
float qs_stalta_push(qs_stalta_t *s, float x);

/* ---- Dense-mode voting ---- */
typedef struct { uint64_t t_ns; } qs_trig_t;   /* station trigger time; 0 = not triggered */
/* 1 if >= k healthy stations (bit i of healthy_mask, n <= 32) triggered within window_ns of
 * each other, all at or before now_ns. */
int qs_vote(const qs_trig_t *trig, int n, int k, uint64_t window_ns, uint64_t now_ns,
            uint32_t healthy_mask);

/* ---- On-site tau_c / Pd ----
 * Vertical acceleration (m/s^2) is high-passed at 0.075 Hz, integrated to velocity, high-passed,
 * integrated to displacement, high-passed (1st-order sections, trapezoid integration).
 * The filters run on every push; the 3.0 s window starts at init and again at each
 * qs_onsite_trigger() (which keeps filter state, so the detector can run the filters
 * continuously as pre-roll). tau_c = 2*pi*sqrt(int u^2 / int udot^2) (Kanamori 2005),
 * Pd = peak |u| in cm. ready becomes 1 once the window is full. */
typedef struct {
    float pd_cm, tau_c_s;
    int ready;
} qs_onsite_out_t;
typedef struct {
    float dt, hp_a;
    float hx[3], hy[3];      /* high-pass stages: acc, vel, disp (prev in/out) */
    float prev_a, prev_v;    /* previous high-passed acc / vel (for trapezoid) */
    float v, u;              /* raw integrals */
    uint32_t n, n_win;
    double sum_u2, sum_v2;
    float pd_m;
} qs_onsite_t;
void qs_onsite_init(qs_onsite_t *o, float rate_hz);
void qs_onsite_trigger(qs_onsite_t *o);   /* restart the 3 s window (filter state kept) */
int  qs_onsite_push(qs_onsite_t *o, float z_acc, qs_onsite_out_t *out); /* returns out->ready */

/* ---- Intensity (Worden et al. 2012), PGA in cm/s^2 ---- */
float qs_mmi_from_pga(float pga_cms2);
float qs_pga_from_mmi(float mmi);
/* Response levels: 0 none, 1 slow, 2 stop. Defaults: stop at MMI >= 4.0, slow at >= 3.0. */
typedef struct { float mmi_stop, mmi_slow; } qs_policy_t;
void qs_policy_default(qs_policy_t *p);
int  qs_level(float est_mmi, const qs_policy_t *p);   /* p == NULL -> defaults */

/* ---- Per-station health ---- */
typedef struct {
    int have_seq;
    uint32_t last_seq;
    float last[3];
    uint32_t run[3];         /* consecutive identical samples per component */
    float ms[3];             /* running mean-square per component (tau 10 s) */
    uint32_t nsamp;
} qs_health_t;
void qs_health_init(qs_health_t *h);
/* Returns QS_H_* flags for this packet: GAP (seq jump), STALE (arrival-origin > 1 s; uses
 * now_ns if t_arrival_ns == 0), FLAT (>=100 identical samples on a component), SPIKE (sample
 * > 50x running RMS after 1 s warm-up), CLIP (|x| >= QS_FULL_SCALE_MS2). */
uint16_t qs_health_update(qs_health_t *h, const qs_pkt_t *p, uint64_t now_ns);
#endif
