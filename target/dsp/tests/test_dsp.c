#include <math.h>
#include <string.h>
#include "tharness.h"
#include "qs_dsp.h"
#include "qs_time.h"

static uint32_t rng_state = 12345u;           /* deterministic xorshift32 */
static float rnd(void)                         /* uniform in [-1, 1] */
{
    rng_state ^= rng_state << 13; rng_state ^= rng_state >> 17; rng_state ^= rng_state << 5;
    return (float)rng_state / 2147483648.0f - 1.0f;
}

static void stalta_step(void)
{
    qs_stalta_t s;
    qs_stalta_init(&s, 0.2f, 10.0f, 100.0f);
    float maxq = 0.0f, r = 0.0f;
    for (int i = 0; i < 2000; i++) {           /* 20 s noise */
        r = qs_stalta_push(&s, 1e-4f * rnd());
        if (i >= 1500 && r > maxq) maxq = r;
    }
    CHECK(maxq < 2.0f);                        /* quiet: below de-trigger ratio */
    int hit = -1;
    for (int i = 0; i < 25; i++) {             /* unit step, 0.25 s */
        r = qs_stalta_push(&s, 1.0f);
        if (r > 5.0f && hit < 0) hit = i;
    }
    CHECK(hit >= 0);
}

static void vote_2_of_3(void)
{
    uint64_t t = 100ull * QS_NS_PER_S, win = 3ull * QS_NS_PER_S;
    uint64_t t2 = t + 1200000000ull;
    qs_trig_t tr[3] = { { t }, { t2 }, { 0 } };
    CHECK(qs_vote(tr, 3, 2, win, t2, 7u) == 1);
    CHECK(qs_vote(tr, 3, 2, win, t2, 5u) == 0);    /* station 1 unhealthy */
    CHECK(qs_vote(tr, 3, 2, win, t, 7u) == 0);     /* second trigger not yet arrived */
}

static void vote_window(void)
{
    uint64_t t = 100ull * QS_NS_PER_S, win = 3ull * QS_NS_PER_S;
    uint64_t t2 = t + 3100000000ull;
    qs_trig_t tr[3] = { { t }, { t2 }, { 0 } };
    CHECK(qs_vote(tr, 3, 2, win, t2, 7u) == 0);
}

static void onsite_known_pulse(void)
{
    /* 1 Hz sinusoidal displacement, amplitude 1 cm; a = -(2 pi)^2 d (m/s^2).
     * The filter is pre-rolled with 30 s (k = -3000..-1) of the same signal before the trigger,
     * so the 0.075 Hz high-pass transient has settled; then qs_onsite_trigger() opens the
     * 3.0 s window (k = 0..299). Tolerances are the specified +/-0.1. */
    const double w = 2.0 * 3.14159265358979323846, A = 0.01;
    qs_onsite_t o; qs_onsite_out_t out; memset(&out, 0, sizeof out);
    qs_onsite_init(&o, 100.0f);
    for (int k = -3000; k < 0; k++)
        qs_onsite_push(&o, (float)(-w * w * A * sin(w * k / 100.0)), &out);
    qs_onsite_trigger(&o);
    int rdy = 0;
    for (int k = 0; k < 300; k++) {
        rdy = qs_onsite_push(&o, (float)(-w * w * A * sin(w * k / 100.0)), &out);
        if (k < 299) CHECK(rdy == 0);
    }
    CHECK(rdy == 1 && out.ready == 1);
    CHECK_NEAR(out.pd_cm, 1.0, 0.1);
    CHECK_NEAR(out.tau_c_s, 1.0, 0.1);
}

static void mmi_roundtrip(void)
{
    CHECK_NEAR(qs_mmi_from_pga(qs_pga_from_mmi(4.0f)), 4.0, 1e-3);
    CHECK_NEAR(qs_mmi_from_pga(qs_pga_from_mmi(6.5f)), 6.5, 1e-3);   /* high branch */
    CHECK_NEAR(qs_mmi_from_pga(10.0f), 3.33, 1e-3);                  /* 1.78+1.55 */
    qs_policy_t p; qs_policy_default(&p);
    CHECK(qs_level(2.9f, &p) == 0);
    CHECK(qs_level(3.0f, &p) == 1);
    CHECK(qs_level(4.0f, &p) == 2);
    CHECK(qs_level(4.5f, NULL) == 2);
}

static qs_pkt_t mkpkt(uint32_t seq, uint64_t origin, uint64_t late_ns, float (*gen)(void))
{
    qs_pkt_t p; memset(&p, 0, sizeof p);
    p.seq = seq; p.n = QS_PKT_MAX; p.t_origin_ns = origin; p.t_arrival_ns = origin + late_ns;
    for (int i = 0; i < QS_PKT_MAX; i++) { p.z[i] = gen(); p.n_[i] = gen(); p.e[i] = gen(); }
    return p;
}
static float noise(void) { return 0.01f * rnd(); }
static float offnoise(void) { return 0.5f + 0.01f * rnd(); }
static float constant(void) { return 0.5f; }

static void health_gap_stale_flat_spike(void)
{
    qs_health_t h; qs_health_init(&h);
    uint64_t t = QS_NS_PER_S; uint32_t seq = 1; uint16_t f = 0;
    for (int i = 0; i < 30; i++, seq++, t += 100000000ull) {   /* 3 s clean */
        qs_pkt_t p = mkpkt(seq, t, 5000000ull, noise);
        f = qs_health_update(&h, &p, p.t_arrival_ns);
    }
    CHECK(f == 0);
    seq += 5;                                                   /* GAP */
    qs_pkt_t g = mkpkt(seq, t, 5000000ull, noise);
    f = qs_health_update(&h, &g, g.t_arrival_ns);
    CHECK((f & QS_H_GAP) != 0);
    seq++; t += 100000000ull;
    qs_pkt_t s = mkpkt(seq, t, 2000000000ull, noise);           /* 2 s late: STALE */
    f = qs_health_update(&h, &s, s.t_arrival_ns);
    CHECK((f & QS_H_STALE) != 0 && (f & QS_H_GAP) == 0);
    seq++; t += 100000000ull;
    qs_pkt_t sp = mkpkt(seq, t, 5000000ull, noise);             /* 50x spike */
    sp.z[3] = 1.0f;                                             /* >> 50 x ~0.006 rms */
    f = qs_health_update(&h, &sp, sp.t_arrival_ns);
    CHECK((f & QS_H_SPIKE) != 0 && (f & QS_H_CLIP) == 0);
    seq++; t += 100000000ull;
    qs_pkt_t cl = mkpkt(seq, t, 5000000ull, noise);
    cl.e[0] = 25.0f;
    f = qs_health_update(&h, &cl, cl.t_arrival_ns);
    CHECK((f & QS_H_CLIP) != 0);
    for (int i = 0; i < 10; i++) {                              /* 1 s identical: FLAT */
        seq++; t += 100000000ull;
        qs_pkt_t fl = mkpkt(seq, t, 5000000ull, constant);
        f = qs_health_update(&h, &fl, fl.t_arrival_ns);
        if (i < 9) CHECK((f & QS_H_FLAT) == 0);
    }
    CHECK((f & QS_H_FLAT) != 0);
}


static void stalta_dc_offset(void)
{
    /* 0.01 m/s^2 DC offset must not blind the detector to a P wave 10x the noise. */
    qs_stalta_t s; qs_stalta_init(&s, 0.2f, 10.0f, 100.0f);
    for (int i = 0; i < 2000; i++) qs_stalta_push(&s, 0.01f + 1e-4f * rnd());
    float maxr = 0.0f;
    for (int i = 0; i < 100; i++) {
        float r = qs_stalta_push(&s, 0.01f + 1e-3f * rnd());
        if (r > maxr) maxr = r;
    }
    CHECK(maxr > 5.0f);
}

static void onsite_cold_start_bias(void)
{
    /* Quiet station with a 0.01 m/s^2 offset: a cold-initialised window must not report. */
    qs_onsite_t o; qs_onsite_out_t out; memset(&out, 0, sizeof out);
    qs_onsite_init(&o, 100.0f);
    for (int i = 0; i < 1000; i++) {                       /* 10 s, no trigger */
        qs_onsite_push(&o, 0.01f + 1e-4f * rnd(), &out);
        CHECK(out.ready == 0);
    }
    qs_onsite_trigger(&o);                                  /* too early: filter not warm */
    for (int i = 0; i < 300; i++) qs_onsite_push(&o, 0.01f + 1e-4f * rnd(), &out);
    CHECK(out.ready == 0);
    for (int i = 0; i < 2000; i++) {                        /* warm now, no trigger */
        qs_onsite_push(&o, 0.01f + 1e-4f * rnd(), &out);
        CHECK(out.ready == 0);
    }
    qs_onsite_trigger(&o);
    for (int i = 0; i < 300; i++) qs_onsite_push(&o, 0.01f + 1e-4f * rnd(), &out);
    CHECK(out.ready == 1);
    CHECK(out.pd_cm < 0.05f);                               /* offset removed: no false Pd */
}

static void health_dc_offset_spike(void)
{
    qs_health_t h; qs_health_init(&h);
    uint64_t t = QS_NS_PER_S; uint32_t seq = 1; uint16_t f = 0;
    for (int i = 0; i < 30; i++, seq++, t += 100000000ull) {
        qs_pkt_t p = mkpkt(seq, t, 5000000ull, offnoise);
        f = qs_health_update(&h, &p, p.t_arrival_ns);
    }
    CHECK(f == 0);
    qs_pkt_t sp = mkpkt(seq, t, 5000000ull, offnoise);
    sp.z[3] += 1.0f;                                        /* huge vs 0.006 rms, small vs offset^2 */
    f = qs_health_update(&h, &sp, sp.t_arrival_ns);
    CHECK((f & QS_H_SPIKE) != 0);
}

static void health_clock_skew(void)
{
    qs_health_t h; qs_health_init(&h);
    uint64_t t = 1000ull * QS_NS_PER_S;
    qs_pkt_t p = mkpkt(1, t, 5000000ull, noise);
    CHECK((qs_health_update(&h, &p, p.t_arrival_ns) & QS_H_SKEW) == 0);
    qs_pkt_t q = mkpkt(2, t + 100000000ull, 0, noise);      /* station clock 1 s ahead of arrival */
    q.t_arrival_ns = q.t_origin_ns - 1000000000ull;
    CHECK((qs_health_update(&h, &q, q.t_arrival_ns) & QS_H_SKEW) != 0);
    qs_pkt_t r = mkpkt(3, t + 200000000ull, 0, noise);      /* 50 ms ahead: within tolerance */
    r.t_arrival_ns = r.t_origin_ns - 50000000ull;
    CHECK((qs_health_update(&h, &r, r.t_arrival_ns) & QS_H_SKEW) == 0);
    /* packet times and vote times share the wall clock */
    uint64_t w = qs_wall_ns();
    CHECK(w > 1500000000ull * QS_NS_PER_S);                 /* after 2017: UTC epoch, not boot time */
}

static void health_exclude_mask(void)
{
    CHECK((QS_H_EXCLUDE_MASK & (QS_H_GAP | QS_H_STALE | QS_H_FLAT | QS_H_SKEW)) ==
          (QS_H_GAP | QS_H_STALE | QS_H_FLAT | QS_H_SKEW));
    CHECK((QS_H_EXCLUDE_MASK & (QS_H_SPIKE | QS_H_CLIP)) == 0);
}

static void vote_possible_and_invalid(void)
{
    CHECK(qs_vote_possible(3, 2, 7u) == 1);
    CHECK(qs_vote_possible(3, 2, 5u) == 1);
    CHECK(qs_vote_possible(3, 2, 1u) == 0);                 /* only 1 healthy: fall back to on-site */
    CHECK(qs_vote_possible(3, 2, 0u) == 0);
    CHECK(qs_vote_possible(3, 2, 0xF8u) == 0);              /* bits beyond n ignored */
    CHECK(qs_vote_possible(0, 1, 1u) == 0);
    CHECK(qs_vote_possible(3, 0, 7u) == 0);
    qs_trig_t tr[3] = { { 5 }, { 6 }, { 7 } };
    CHECK(qs_vote(tr, 3, 0, 10, 10, 7u) == 0);              /* k < 1 invalid, not clamped */
    CHECK(qs_vote(tr, 0, 1, 10, 10, 7u) == 0);              /* n <= 0 invalid */
    CHECK(qs_vote(tr, 3, 3, 10, 10, 7u) == 1);
}

/* Settings reload: new time constants apply in place; a finished warm-up is never restarted. */
static void stalta_retune_keeps_state(void)
{
    qs_stalta_t s; qs_stalta_init(&s, 0.2f, 10.0f, 100.0f);
    for (int i = 0; i < 1500; i++) qs_stalta_push(&s, 1e-3f * rnd());
    float sta = s.sta, lta = s.lta;
    qs_stalta_retune(&s, 0.5f, 20.0f, 100.0f);
    CHECK(s.sta == sta && s.lta == lta);
    CHECK_NEAR(s.a_sta, 1.0 / 50.0, 1e-7); CHECK_NEAR(s.a_lta, 1.0 / 2000.0, 1e-8);
    CHECK(s.warm == 2000u && s.n >= s.warm);
    CHECK(qs_stalta_push(&s, 1e-3f) > 0.0f);          /* warm-up was done: still done, no blind spell */
    /* retuned DURING the warm-up: finishes against the new length */
    qs_stalta_t w; qs_stalta_init(&w, 0.2f, 10.0f, 100.0f);
    for (int i = 0; i < 500; i++) qs_stalta_push(&w, 1e-3f * rnd());
    qs_stalta_retune(&w, 0.2f, 20.0f, 100.0f);
    CHECK(w.warm == 2000u && w.n == 500u);
    int zero = 1;
    for (int i = 0; i < 1500; i++) if (qs_stalta_push(&w, 1e-3f * rnd()) != 0.0f) zero = 0;   /* 500 + 1500 = warm */
    CHECK(zero);
    CHECK(qs_stalta_push(&w, 1e-3f) > 0.0f);
}

static void clock_sane(void)
{
    uint64_t a = qs_now_ns(), b = qs_now_ns();
    CHECK(b >= a);
}

int main(void)
{
    TH_RUN(stalta_step);
    TH_RUN(vote_2_of_3);
    TH_RUN(vote_window);
    TH_RUN(onsite_known_pulse);
    TH_RUN(mmi_roundtrip);
    TH_RUN(health_gap_stale_flat_spike);
    TH_RUN(stalta_dc_offset);
    TH_RUN(onsite_cold_start_bias);
    TH_RUN(health_dc_offset_spike);
    TH_RUN(health_clock_skew);
    TH_RUN(health_exclude_mask);
    TH_RUN(vote_possible_and_invalid);
    TH_RUN(stalta_retune_keeps_state);
    TH_RUN(clock_sane);
    TH_DONE();
}
