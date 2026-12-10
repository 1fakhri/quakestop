/* Host tests for the forecaster.
 *   test_forecaster <forecaster/tests/gbm_parity.txt> [corpus_out_dir]
 * 1. The C GBM (gbm.c over the generated table) against onnxruntime: |C - ORT| <= 1e-5 on every row of
 *    the fixture (validation features + threshold / NaN / inf edge rows), the table check, timing.
 * 2. The core on synthetic data (no corpus): warm-up, the escalation rules, wrong seq, timeout.
 * 3. The core wired to the detector core on REAL corpus records (tests/qs_corpus.h, the detector
 *    tests' loader): packets as the replayer + station_rm deliver them, the detector's TRIGGER /
 *    DECISION pulses into the forecaster, the forecaster's ESCALATE into qs_det_escalate (the fence).
 *    Ends with the validation-set escalation table. Corpus tests SKIP when the files are missing. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "tharness.h"
#include "qs_proto.h"
#include "qs_dsp.h"
#include "qs_features.h"
#include "qs_time.h"
#include "qsr.h"
#include "detector_core.h"
#include "qs_corpus.h"
#include "gbm.h"
#include "forecaster_core.h"

static const char *g_fixture, *g_corpus;

/* ================================================================== 1. GBM vs onnxruntime */
#define FIX_MAX 512
static float fx[FIX_MAX][QS_GBM_N_FEAT], fy[FIX_MAX];

static int read_fixture(const char *path, char *sha, size_t shacap)
{
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    char line[2048];
    int n = 0;
    sha[0] = 0;
    while (fgets(line, sizeof line, f) && n < FIX_MAX) {
        if (line[0] == '#') {
            if (!strncmp(line, "# source_sha256 ", 16)) {
                snprintf(sha, shacap, "%.64s", line + 16);
            }
            continue;
        }
        char *p = line, *e;
        int k = 0;
        for (; k <= QS_GBM_N_FEAT; k++) {
            float v = strtof(p, &e);
            if (e == p) break;
            if (k < QS_GBM_N_FEAT) fx[n][k] = v; else fy[n] = v;
            p = e;
        }
        if (k == QS_GBM_N_FEAT + 1) n++;
    }
    fclose(f);
    return n;
}

static void gbm_table_check(void)
{
    const char *why = NULL;
    CHECK(qs_gbm_check(&why) == 0);
    if (why) printf("  qs_gbm_check: %s; %d trees, depth <= %d, %d nodes, version %d, training %.16s..., source %.16s...\n",
                    why, QS_GBM_N_TREES, QS_GBM_MAX_DEPTH, QS_GBM_N_NODES, QS_GBM_VERSION, QS_GBM_TRAINING_SHA256,
                    QS_GBM_SOURCE_SHA256);
    CHECK(QS_GBM_N_FEAT == QS_FEAT_N && QS_GBM_N_TREES == 200 && QS_GBM_MAX_DEPTH == 3 && QS_GBM_VERSION == 1);
    CHECK(QS_GBM_WCET_COMPARISONS == 600);
}

static void gbm_parity_vs_onnxruntime(void)
{
    char sha[80];
    int n = g_fixture ? read_fixture(g_fixture, sha, sizeof sha) : -1;
    CHECK(n >= 116);
    if (n < 116) { printf("  fixture %s unreadable\n", g_fixture ? g_fixture : "(none)"); return; }
    CHECK(strcmp(sha, QS_GBM_SOURCE_SHA256) == 0);   /* fixture and table come from the same model */
    double worst = 0;
    int bad = 0, nan_rows = 0, inf_rows = 0, worst_i = 0;
    for (int i = 0; i < n; i++) {
        int hn = 0, hi = 0;
        for (int k = 0; k < QS_GBM_N_FEAT; k++) { hn |= isnan(fx[i][k]) != 0; hi |= isinf(fx[i][k]) != 0; }
        nan_rows += hn; inf_rows += hi;
        double d = fabs((double)qs_gbm_predict(fx[i]) - (double)fy[i]);
        if (!(d <= 1e-5)) bad++;
        if (d > worst) { worst = d; worst_i = i; }
    }
    CHECK(bad == 0);
    printf("  gbm parity: %d rows (%d with NaN, %d with +-inf), max |C - onnxruntime| = %.3g (row %d), %d over 1e-5\n",
           n, nan_rows, inf_rows, worst, worst_i, bad);
}

static uint64_t mono(void) { return qs_now_ns(); }

static void gbm_timing(void)
{
    char sha[80];
    int n = g_fixture ? read_fixture(g_fixture, sha, sizeof sha) : -1;
    if (n <= 0) { printf("  SKIP: no fixture\n"); return; }
    volatile float sink = 0;
    const int reps = 200;
    uint64_t worst = 0, t0 = mono();
    for (int r = 0; r < reps; r++)
        for (int i = 0; i < n; i++) {
            uint64_t a = mono();
            sink += qs_gbm_predict(fx[i]);
            uint64_t b = mono() - a;
            if (r > 0 && b > worst) worst = b;     /* first pass warms caches */
        }
    double mean = (double)(mono() - t0) / ((double)reps * n);
    printf("  host timing (gcc -O2, includes 2 clock reads per call): mean %.0f ns, worst %llu ns per prediction over"
           " %d calls; bound %d comparisons\n", mean, (unsigned long long)worst, reps * n, QS_GBM_WCET_COMPARISONS);
    CHECK(mean < 1e6);
    (void)sink;
}

/* ================================================================== 2. core, synthetic */
#define SYN_N 6000
static float syn[SYN_N];
static uint32_t g_lcg = 99u;
static float noise1(void) { g_lcg = g_lcg * 1664525u + 1013904223u; return ((float)(g_lcg >> 8) / 16777216.0f - 0.5f); }

/* noise, then a strong decaying burst from sample at (the same shape as features.py's fixture) */
static void synth(int at, float amp)
{
    for (int i = 0; i < SYN_N; i++) {
        syn[i] = 2e-3f * noise1() + 0.02f;
        if (i >= at) {
            float t = (float)(i - at) / 100.0f;
            syn[i] += amp * expf(-t / 2.0f) * sinf(6.2831853f * (1.0f + 1.5f * t) * t) * (1.0f - expf(-t / 0.05f));
        }
    }
}

static const uint64_t T0 = 1765400000000000000ull;

typedef struct { int n_esc, n_st; int32_t esc[8]; qs_forecast_status_t st[8]; int order[16], n_order; } syn_out_t;
static void syn_drain(qs_fc_t *f, syn_out_t *o)
{
    qs_fc_out_t x;
    while (qs_fc_pop(f, &x)) {
        if (x.kind == QS_FC_OUT_ESCALATE && o->n_esc < 8) { o->esc[o->n_esc++] = x.value; if (o->n_order < 16) o->order[o->n_order++] = 'E'; }
        if (x.kind == QS_FC_OUT_STATUS && o->n_st < 8) { o->st[o->n_st++] = x.st; if (o->n_order < 16) o->order[o->n_order++] = 'S'; }
    }
}

/* Feeds packets [k0, k1) of syn to station 0; ticks every packet. Packet flag_k gets flags; packet
 * skip_k is lost (its seq consumed). */
static uint32_t g_flag_k = UINT32_MAX, g_skip_k = UINT32_MAX;
static uint16_t g_flags;
static void syn_feed(qs_fc_t *f, uint32_t k0, uint32_t k1, syn_out_t *o)
{
    for (uint32_t k = k0; k < k1 && (k + 1) * QS_PKT_MAX <= SYN_N; k++) {
        if (k == g_skip_k) continue;
        qs_pkt_t p;
        memset(&p, 0, sizeof p);
        p.seq = k; p.n = QS_PKT_MAX;
        if (k == g_flag_k) p.flags = g_flags;
        p.t_origin_ns = T0 + (uint64_t)k * 100000000ull;
        p.t_arrival_ns = p.t_origin_ns;
        for (int j = 0; j < QS_PKT_MAX; j++) p.z[j] = syn[k * QS_PKT_MAX + j];
        qs_fc_packet(f, 0, &p, p.t_arrival_ns, p.t_arrival_ns);
        qs_fc_tick(f, p.t_arrival_ns, p.t_arrival_ns);
        syn_drain(f, o);
    }
}

static qs_det_settings_t defaults(void) { qs_det_settings_t s; qs_det_settings_default(&s); return s; }

static void trigger_before_warmup_reports_none(void)
{
    synth(1200, 1.5f);               /* 12 s: STA/LTA warm (10 s), feature filters not (20 s) */
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    qs_fc_init(&f, &s, 1, 1);
    syn_out_t o; memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 125, &o);        /* through the trigger at 12.0x s */
    CHECK(f.st[0].trig_ns != 0 && f.st[0].warm == 0);
    uint64_t now = T0 + 12500000000ull;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(3, 0), now, now);
    syn_drain(&f, &o);
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_NONE && o.st[0].reason == QS_FCR_WARMUP && o.st[0].event_seq == 3 &&
          isnan(o.st[0].est_mmi));
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(3, 1), now, now);
    syn_drain(&f, &o);
    CHECK(o.n_esc == 0);
}

/* Strong synthetic burst at 30 s: the escalation rules without the detector. */
static void synthetic_escalation_rules(void)
{
    synth(3000, 3.0f);
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    qs_fc_init(&f, &s, 1, 1);
    syn_out_t o; memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);                                  /* the trigger sample is in packet 300 */
    uint64_t now = T0 + 30200000000ull;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(7, 0), now, now);
    CHECK(f.ev.open && f.st[0].bound);
    syn_feed(&f, 302, 340, &o);                                /* window full at ~33.0 s */
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_GBM && o.st[0].reason == QS_FCR_OK && isfinite(o.st[0].est_mmi));
    printf("  synthetic burst: est_mmi %.2f (log10 PGA %.3f) level %d, window %.2f s, Pd %.3f cm tau_c %.2f s\n",
           (double)o.st[0].est_mmi, (double)o.st[0].log10_pga, o.st[0].level,
           (double)(o.st[0].t_data_ns - o.st[0].t_trigger_ns) * 1e-9, (double)o.st[0].pd_cm, (double)o.st[0].tau_c_s);
    CHECK(o.st[0].level == 2 && o.st[0].escalated == 0 && o.n_esc == 0);   /* no decision yet: no escalation */
    CHECK(o.st[0].t_data_ns - o.st[0].t_trigger_ns == 3000000000ull);
    /* same features as the offline extractor (training) with the trigger forced at the same sample */
    float off[QS_FEAT_N];
    int32_t trig = (int32_t)((o.st[0].t_trigger_ns - T0) / 10000000ull);
    CHECK(qs_feat_from_record(syn, SYN_N, 100.0f, trig, off, NULL) == 1);
    CHECK(memcmp(off, f.ev.feat, sizeof off) == 0);
    CHECK(qs_gbm_predict(off) == o.st[0].log10_pga);
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(8, 1), now, now);     /* another event's decision */
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(0, 1), now, now);     /* seq 0 is not ours either */
    syn_drain(&f, &o);
    CHECK(o.n_esc == 0 && f.wrong_seq == 2);
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(7, 1), now, now);     /* ours, level 1 */
    syn_drain(&f, &o);
    CHECK(o.n_esc == 1 && o.esc[0] == QS_PV_PACK(7, 2));
    CHECK(o.n_st == 2 && o.st[1].escalated == 1 && o.st[1].decided == 1 && o.order[1] == 'E' && o.order[2] == 'S');
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(7, 1), now, now);     /* again: at most once */
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(7, 2), now, now);
    syn_drain(&f, &o);
    CHECK(o.n_esc == 1 && o.n_st == 2);
    /* a level-2 decision first: nothing to escalate */
    qs_fc_init(&f, &s, 1, 1);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(9, 0), now, now);
    qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(9, 2), now, now);
    syn_feed(&f, 302, 340, &o);
    CHECK(o.n_st == 1 && o.st[0].level == 2 && o.n_esc == 0 && o.st[0].decided == 2);
    /* no model (table check failed): the same window gives the tau_c-Pd fallback */
    qs_fc_init(&f, &s, 1, 0);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(10, 0), now, now);
    syn_feed(&f, 302, 340, &o);
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_FALLBACK && o.st[0].reason == QS_FCR_NO_MODEL &&
          o.st[0].est_mmi == qs_det_onsite_mmi(o.st[0].pd_cm));
}

/* Ruling (fix round 1): a window the detector's health rules exclude (QS_H_EXCLUDE_MASK, or a
 * sequence gap of our own reader) gets no estimate at all: kind NONE with the reason, never the
 * tau_c-Pd fallback, so never an escalation, even with the model gone. */
static void excluded_window_no_estimate_no_escalation(void)
{
    synth(3000, 3.0f);
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    uint64_t now = T0 + 30200000000ull;
    struct { uint16_t flags; int skip; int reason; const char *what; } c[] = {
        { QS_H_GAP, 0, QS_FCR_GAP, "gap flag" },
        { 0, 1, QS_FCR_GAP, "packet lost (own reader)" },
        { QS_H_FLAT, 0, QS_FCR_FLAT, "flatline" },
        { QS_H_STALE, 0, QS_FCR_STALE, "stale" },
        { QS_H_SKEW, 0, QS_FCR_STALE, "clock skew" },
    };
    for (int model = 1; model >= 0; model--)
        for (size_t i = 0; i < sizeof c / sizeof c[0]; i++) {
            qs_fc_init(&f, &s, 1, model);
            syn_out_t o; memset(&o, 0, sizeof o);
            syn_feed(&f, 0, 302, &o);
            qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(20 + (int)i, 0), now, now);
            qs_fc_pulse(&f, QS_PC_DECISION, QS_PV_PACK(20 + (int)i, 1), now, now);   /* level 1 decided */
            if (c[i].skip) g_skip_k = 315; else { g_flag_k = 315; g_flags = c[i].flags; }   /* 1.5 s into the window */
            syn_feed(&f, 302, 340, &o);
            g_flag_k = g_skip_k = UINT32_MAX; g_flags = 0;
            int ok = o.n_st == 1 && o.st[0].kind == QS_FC_NONE && o.st[0].reason == c[i].reason && isnan(o.st[0].est_mmi) &&
                     o.st[0].level == 0 && o.st[0].escalated == 0 && o.n_esc == 0 && f.fallbacks == 0;
            if (!ok) printf("    %s (model %d): n_st %d kind %d reason %d level %d n_esc %d\n", c[i].what, model, o.n_st,
                            o.n_st ? o.st[0].kind : -1, o.n_st ? o.st[0].reason : -1, o.n_st ? o.st[0].level : -1, o.n_esc);
            CHECK(ok);
            /* the window was read to its end (300 samples: a lost packet pushes the end 0.1 s later) */
            CHECK(o.n_st == 1 && o.st[0].t_trigger_ns &&
                  o.st[0].t_data_ns - o.st[0].t_trigger_ns == (c[i].skip ? 3100000000ull : 3000000000ull));
        }
    /* a flag BEFORE the trigger sample's packet is not the window's: GBM as usual */
    qs_fc_init(&f, &s, 1, 1);
    syn_out_t o; memset(&o, 0, sizeof o);
    g_flag_k = 250; g_flags = QS_H_STALE;
    syn_feed(&f, 0, 302, &o);
    g_flag_k = UINT32_MAX; g_flags = 0;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(30, 0), now, now);
    syn_feed(&f, 302, 340, &o);
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_GBM);
    /* a timeout with an excluded packet in the partial window: no estimate either (reason of the flag) */
    qs_fc_init(&f, &s, 1, 1);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(31, 0), now, now);
    g_flag_k = 305; g_flags = QS_H_FLAT;
    syn_feed(&f, 302, 318, &o);                                /* 1.6 s of window, then silence */
    g_flag_k = UINT32_MAX; g_flags = 0;
    for (int k = 0; k < 50 && o.n_st == 0; k++) { uint64_t t = now + (uint64_t)k * 100000000ull; qs_fc_tick(&f, t, t); syn_drain(&f, &o); }
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_NONE && o.st[0].reason == QS_FCR_FLAT && f.timeouts == 1 && f.fallbacks == 0);
}

/* The glue's rescan rule (scan mode only): a missing device, or no event open. */
static void rescan_only_when_no_event(void)
{
    synth(3000, 3.0f);
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    qs_fc_init(&f, &s, 1, 1);
    CHECK(qs_fc_rescan_due(&f, 0, 0) == 1 && qs_fc_rescan_due(&f, 1, 0) == 0 && qs_fc_rescan_due(&f, 1, 1) == 0);
    syn_out_t o; memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    uint64_t now = T0 + 30200000000ull;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(40, 0), now, now);
    CHECK(qs_fc_rescan_due(&f, 0, 0) == 0 && qs_fc_rescan_due(&f, 0, 1) == 1);   /* event open: only if a device is gone */
    syn_feed(&f, 302, 340, &o);
    CHECK(o.n_st == 1 && qs_fc_rescan_due(&f, 0, 0) == 0);    /* forecast done, event still open (a late DECISION) */
    uint64_t later = now + QS_FC_KEEP_NS;
    qs_fc_tick(&f, later, later);
    CHECK(!f.ev.open && qs_fc_rescan_due(&f, 0, 0) == 1);
}

/* TRIGGER before the forecaster has read the trigger sample (it lags the detector): it waits for
 * the station's next trigger and gets the same window. Unknown station -> NONE. Timeout. */
static void synthetic_late_reader_unknown_station_timeout(void)
{
    synth(3000, 3.0f);
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    qs_fc_init(&f, &s, 1, 1);
    syn_out_t o; memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 299, &o);                                  /* the trigger sample not read yet */
    uint64_t now = T0 + 30000000000ull;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(4, 0), now, now);
    CHECK(f.st[0].await == 1 && !f.st[0].bound);
    syn_feed(&f, 299, 340, &o);
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_GBM);
    float off[QS_FEAT_N];
    int32_t trig = (int32_t)((o.st[0].t_trigger_ns - T0) / 10000000ull);
    CHECK(qs_feat_from_record(syn, SYN_N, 100.0f, -1, off, NULL) == 1);   /* the STA/LTA trigger itself */
    CHECK(memcmp(off, f.ev.feat, sizeof off) == 0 && trig >= 3000 && trig < 3010);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(5, 3), now, now);           /* station 3 of 1 */
    syn_drain(&f, &o);
    CHECK(o.n_st == 2 && o.st[1].kind == QS_FC_NONE && o.st[1].reason == QS_FCR_NO_STATION);
    /* timeout: the station stops 1.5 s into the window; 4 s after TRIGGER -> partial tau_c-Pd */
    qs_fc_init(&f, &s, 1, 1);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(6, 0), now, now);
    syn_feed(&f, 302, 315, &o);
    for (int k = 0; k < 50 && o.n_st == 0; k++) {
        uint64_t t = now + (uint64_t)k * 100000000ull;
        qs_fc_tick(&f, t, t);
        syn_drain(&f, &o);
        if (o.n_st) CHECK(t - now >= QS_FC_TIMEOUT_NS);
    }
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_FALLBACK && o.st[0].reason == QS_FCR_TIMEOUT && f.timeouts == 1);
    /* < 1 s of clean window samples before the timeout: no estimate */
    qs_fc_init(&f, &s, 1, 1);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(6, 0), now, now);
    syn_feed(&f, 302, 307, &o);
    for (int k = 0; k < 50 && o.n_st == 0; k++) { uint64_t t = now + (uint64_t)k * 100000000ull; qs_fc_tick(&f, t, t); syn_drain(&f, &o); }
    CHECK(o.n_st == 1 && o.st[0].kind == QS_FC_NONE && o.st[0].reason == QS_FCR_TIMEOUT);
    /* a new event's TRIGGER supersedes an unfinished one */
    qs_fc_init(&f, &s, 1, 1);
    memset(&o, 0, sizeof o);
    syn_feed(&f, 0, 302, &o);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(11, 0), now, now);
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(12, 0), now, now);
    syn_drain(&f, &o);
    CHECK(o.n_st == 1 && o.st[0].event_seq == 11 && o.st[0].reason == QS_FCR_SUPERSEDED && f.ev.seq == 12);
}

/* ================================================================== 3. core + detector, real records */
enum { L_TRIG = 1, L_DEC_PULSE, L_ESC, L_STATUS, L_DET_DEC };
typedef struct { double t; int what; uint32_t seq; int level; } logent_t;

typedef struct {
    /* config */
    qs_det_settings_t ds, fs;
    double dec_delay_s;              /* DECISION pulses reach the forecaster this late */
    int wrong_seq_only;              /* deliver DECISION(seq + 1, level) instead of the real one */
    int withhold_esc;                /* baseline: the forecaster's ESCALATE never reaches the detector */
    int drop_st; double drop_from, drop_to;   /* record-time window of dropped packets (seq consumed) */
    int stop_st; double stop_from;            /* from here on the station delivers nothing */
    /* results */
    int n_log; logent_t log[512];
    int n_st; qs_forecast_status_t st[16]; float feat[16][QS_FEAT_N];
    int n_esc, n_esc_ok, n_dec, max_level, max_level_noai, first_trig_st;
    uint64_t first_trig_ns, t0;
    double esc_t;                    /* sim time of the first accepted escalation */
    double l2_t;                     /* sim time of the first level-2 decision (-1 none) */
    int esc_rc[8];
    int n_trig; struct { uint32_t seq; int source, first; uint64_t t_ns; } trig[64];   /* the detector's QS_ST_TRIGGER */
} fsim_t;

static void slog_(fsim_t *s, uint64_t now, int what, uint32_t seq, int level)
{
    if (s->n_log < 512) { logent_t *l = &s->log[s->n_log++]; l->t = (double)(now - s->t0) * 1e-9; l->what = what; l->seq = seq; l->level = level; }
}

typedef struct { uint64_t due; int32_t v; } due_t;
static due_t g_due[32];
static int g_ndue;

static void pump(fsim_t *s, qs_det_t *d, qs_fc_t *f, uint64_t now)
{
    for (int progress = 1; progress;) {
        progress = 0;
        for (int k = 0; k < g_ndue; k++)
            if (g_due[k].due <= now) {
                int32_t v = g_due[k].v;
                g_due[k] = g_due[--g_ndue]; k--;
                slog_(s, now, L_DEC_PULSE, QS_PV_SEQ(v), (int)QS_PV_LO(v));
                qs_fc_pulse(f, QS_PC_DECISION, v, now, now);
                progress = 1;
            }
        qs_det_msg_t m;
        while (qs_det_pop(d, &m)) {
            progress = 1;
            if (m.type == QS_ST_TRIGGER && s->n_trig < 64) {
                s->trig[s->n_trig].seq = m.t.event_seq; s->trig[s->n_trig].source = m.t.source;
                s->trig[s->n_trig].first = m.t.first; s->trig[s->n_trig].t_ns = m.t.t_ns; s->n_trig++;
            }
            if (m.type == QS_ST_TRIGGER && m.t.first) {
                if (!s->first_trig_ns) { s->first_trig_ns = m.t.t_ns; s->first_trig_st = m.t.source; }
                slog_(s, now, L_TRIG, m.t.event_seq, m.t.source);
                qs_fc_pulse(f, QS_PC_TRIGGER, QS_PV_PACK(m.t.event_seq, m.t.source), now, now);
            } else if (m.type == QS_ST_DECISION) {
                s->n_dec++;
                slog_(s, now, L_DET_DEC, m.d.event_seq, m.d.level);
                if (m.d.level > s->max_level) s->max_level = m.d.level;
                if (m.d.level == 2 && s->l2_t < 0) s->l2_t = (double)(now - s->t0) * 1e-9;
                if (!m.d.escalated_by_ai && m.d.level > s->max_level_noai) s->max_level_noai = m.d.level;
                uint32_t seq = s->wrong_seq_only ? m.d.event_seq + 1 : m.d.event_seq;
                if (g_ndue < 32) { g_due[g_ndue].due = now + qs_ns_from_s(s->dec_delay_s); g_due[g_ndue].v = QS_PV_PACK(seq, m.d.level); g_ndue++; }
            }
        }
        qs_fc_out_t o;
        while (qs_fc_pop(f, &o)) {
            progress = 1;
            if (o.kind == QS_FC_OUT_ESCALATE) {
                slog_(s, now, L_ESC, QS_PV_SEQ(o.value), (int)QS_PV_LO(o.value));
                if (s->withhold_esc) { s->n_esc++; continue; }
                int rc = qs_det_escalate(d, o.value, now);
                if (s->n_esc < 8) s->esc_rc[s->n_esc] = rc;
                s->n_esc++;
                if (rc == QS_ESC_OK) { if (!s->n_esc_ok) s->esc_t = (double)(now - s->t0) * 1e-9; s->n_esc_ok++; }
            } else if (o.kind == QS_FC_OUT_STATUS) {
                slog_(s, now, L_STATUS, o.st.event_seq, o.st.level);
                if (s->n_st < 16) {
                    s->st[s->n_st] = o.st;
                    memcpy(s->feat[s->n_st], f->ev.feat, sizeof s->feat[0]);
                    s->n_st++;
                }
            }
        }
    }
}

/* Replays the event like test_detector's run_event (10-sample packets in arrival order, NaN packets
 * skipped with their seq consumed, flags from qs_health_update, a 100 ms tick); the detector gets each
 * packet before the forecaster (it runs at FIFO 60, the forecaster at 20). */
static void run_sim(const ev_t *e, fsim_t *s, qs_det_t *d, qs_fc_t *f)
{
    qs_det_settings_t ds = s->ds, fs = s->fs;
    if (ds.vote_k > e->n) ds.vote_k = e->n;
    if (fs.vote_k > e->n) fs.vote_k = e->n;
    qs_det_init(d, &ds, e->n);
    qs_fc_init(f, &fs, e->n, qs_gbm_check(NULL) == 0);
    g_ndue = 0;
    s->t0 = e->q[0].t0_ns;
    qs_health_t h[QS_DET_MAX_ST];
    uint32_t next[QS_DET_MAX_ST], npk[QS_DET_MAX_ST];
    for (int i = 0; i < e->n; i++) { qs_health_init(&h[i]); next[i] = 0; npk[i] = (e->q[i].n + QS_PKT_MAX - 1) / QS_PKT_MAX; }
    uint64_t next_tick = s->t0;
    for (;;) {
        int best = -1;
        uint64_t best_arr = 0;
        for (int i = 0; i < e->n; i++) {
            if (next[i] >= npk[i]) continue;
            uint64_t arr = e->q[i].t0_ns + (uint64_t)next[i] * QS_PKT_MAX * 10000000ull + (uint64_t)e->q[i].link_delay_ms * 1000000ull;
            if (best < 0 || arr < best_arr) { best = i; best_arr = arr; }
        }
        if (best < 0) break;
        while (next_tick <= best_arr) {
            qs_det_tick(d, next_tick, next_tick);
            qs_fc_tick(f, next_tick, next_tick);
            pump(s, d, f, next_tick);
            next_tick += 100000000ull;
        }
        int i = best;
        const qs_qsr_t *q = &e->q[i];
        uint32_t k = next[i]++;
        double t_rel = (double)k * 0.1;
        if (i == s->drop_st && t_rel >= s->drop_from && t_rel < s->drop_to) continue;
        if (i == s->stop_st && t_rel >= s->stop_from) continue;
        qs_pkt_t p;
        memset(&p, 0, sizeof p);
        p.seq = k;
        uint32_t i0 = k * QS_PKT_MAX, n = q->n - i0;
        if (n > QS_PKT_MAX) n = QS_PKT_MAX;
        p.n = (uint16_t)n;
        p.t_origin_ns = q->t0_ns + (uint64_t)i0 * 10000000ull;
        p.t_arrival_ns = best_arr;
        int nan = 0;
        for (uint32_t j = 0; j < n; j++) {
            const float *x = &q->zne[3 * (size_t)(i0 + j)];
            if (x[0] != x[0] || x[1] != x[1] || x[2] != x[2]) nan = 1;
            p.z[j] = x[0]; p.n_[j] = x[1]; p.e[j] = x[2];
        }
        if (nan) continue;
        p.flags = qs_health_update(&h[i], &p, best_arr);
        qs_det_packet(d, i, &p, best_arr, best_arr);
        pump(s, d, f, best_arr);
        qs_fc_packet(f, i, &p, best_arr, best_arr);
        pump(s, d, f, best_arr);
    }
    for (int t = 0; t < 400; t++) {
        qs_det_tick(d, next_tick, next_tick);
        qs_fc_tick(f, next_tick, next_tick);
        pump(s, d, f, next_tick);
        next_tick += 100000000ull;
    }
}

static void sim_defaults(fsim_t *s)
{
    memset(s, 0, sizeof *s);
    s->ds = defaults(); s->fs = defaults();
    s->drop_st = s->stop_st = -1;
    s->l2_t = -1;
}

/* the forecast for the event that decided (the last decision's seq); NULL if none */
static const qs_forecast_status_t *decided_forecast(const fsim_t *s, int *idx)
{
    uint32_t seq = 0;
    for (int k = 0; k < s->n_log; k++) if (s->log[k].what == L_DET_DEC) seq = s->log[k].seq;
    for (int k = 0; k < s->n_st; k++) if (s->st[k].event_seq == seq) { if (idx) *idx = k; return &s->st[k]; }
    return NULL;
}

static void print_sim(const char *name, const ev_t *e, const fsim_t *s)
{
    printf("  %s: decisions=%d max_level=%d (without AI %d) escalations sent=%d accepted=%d\n", name, s->n_dec,
           s->max_level, s->max_level_noai, s->n_esc, s->n_esc_ok);
    for (int k = 0; k < s->n_st; k++) {
        const qs_forecast_status_t *x = &s->st[k];
        char m[24];
        if (x->kind == QS_FC_GBM) snprintf(m, sizeof m, QS_FC_MODEL_GBM_PREFIX "%u", x->model_version);
        else snprintf(m, sizeof m, "%s", x->kind == QS_FC_FALLBACK ? QS_FC_MODEL_FALLBACK : QS_FC_MODEL_NONE);
        printf("    forecast ev%u %s: %s (%s) est_mmi %.2f level %d log10_pga %.3f Pd %.4f cm tau_c %.2f s; trigger t0+%.2f s,"
               " window %.2f s, sent %.3f s after the trigger sample; decided %d escalated %d\n", x->event_seq,
               x->source < e->n ? e->id[x->source] : "?", m, qs_fc_reason_name(x->reason), (double)x->est_mmi, x->level,
               (double)x->log10_pga, (double)x->pd_cm, (double)x->tau_c_s,
               x->t_trigger_ns ? (double)(x->t_trigger_ns - s->t0) * 1e-9 : -1.0,
               x->t_trigger_ns ? (double)(x->t_data_ns - x->t_trigger_ns) * 1e-9 : 0.0,
               x->t_trigger_ns ? (double)(int64_t)(x->t_ns - x->t_trigger_ns) * 1e-9 : 0.0, x->decided, x->escalated);
    }
}

#define REQUIRE_EVENT(id, ev) \
    if (qs_corpus_open(g_corpus, id, ev) != 0) { printf("  SKIP %s: corpus files missing (build corpus/out)\n", id); return; }
static const char *RIDGECREST = "hero-ridgecrest-38457511";

static void ridgecrest_forecast_window_and_timing(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    run_sim(&e, &s, &d, &f);
    print_sim("ridgecrest (defaults)", &e, &s);
    int k = -1;
    const qs_forecast_status_t *x = decided_forecast(&s, &k);
    CHECK(x != NULL);
    if (!x) { free_event(&e); return; }
    CHECK(x->kind == QS_FC_GBM && x->reason == QS_FCR_OK && isfinite(x->est_mmi) && isfinite(x->log10_pga));
    CHECK(x->t_data_ns - x->t_trigger_ns == 3000000000ull);              /* exactly 3 s of samples */
    CHECK(x->t_ns >= x->t_trigger_ns && x->t_ns - x->t_trigger_ns <= 3200000000ull);   /* the smoke's 3.2 s */
    /* the window opened at the detector's own trigger sample of that station: t_trigger_ns is the
     * t_ns of the detector's QS_ST_TRIGGER (first) for this event and station */
    int trig_seen = 0;
    for (int j = 0; j < s.n_log; j++) if (s.log[j].what == L_TRIG && s.log[j].seq == x->event_seq) trig_seen = 1;
    CHECK(trig_seen);
    int match = 0;
    for (int j = 0; j < s.n_trig; j++)
        if (s.trig[j].seq == x->event_seq && s.trig[j].first && s.trig[j].source == x->source) {
            match = s.trig[j].t_ns == x->t_trigger_ns;
            if (!match) printf("    detector trigger t_ns %llu vs forecast t_trigger_ns %llu\n",
                               (unsigned long long)s.trig[j].t_ns, (unsigned long long)x->t_trigger_ns);
        }
    CHECK(match);
    printf("    decided ev%u at %s: t_trigger = the detector's QS_ST_TRIGGER t_ns (t0+%.2f s)\n", x->event_seq,
           e.id[x->source], (double)(x->t_trigger_ns - s.t0) * 1e-9);
    /* features identical to the offline extractor (what the model was trained on), trigger forced there */
    int st = x->source;
    static float z[20000];
    uint32_t n = e.q[st].n < 20000 ? e.q[st].n : 20000;
    for (uint32_t i = 0; i < n; i++) z[i] = e.q[st].zne[3 * (size_t)i];
    int32_t trig = (int32_t)((x->t_trigger_ns - e.q[st].t0_ns) / 10000000ull);
    float off[QS_FEAT_N];
    CHECK(qs_feat_from_record(z, n, 100.0f, trig, off, NULL) == 1);
    CHECK(memcmp(off, s.feat[k], sizeof off) == 0);
    CHECK(qs_gbm_predict(off) == x->log10_pga);
    /* the detector stopped on its own: nothing to escalate */
    CHECK(s.max_level_noai == 2 && s.n_esc == 0 && x->escalated == 0);
    free_event(&e);
}

static int esc_after_decision(const fsim_t *s)
{
    for (int k = 0; k < s->n_log; k++) {
        if (s->log[k].what != L_ESC) continue;
        int ok = 0;
        for (int j = 0; j < k; j++) if (s->log[j].what == L_DEC_PULSE && s->log[j].seq == s->log[k].seq && s->log[j].level == 1) ok = 1;
        if (!ok || s->log[k].level != 2) return 0;
    }
    return 1;
}

/* Detector stop threshold out of reach (it can only decide level 1); the forecaster's policy is the
 * default, so the model's Ridgecrest estimate is a stop: ESCALATE(seq, 2) after DECISION(seq, 1). */
static void level1_decision_model_stop_escalates_after_decision(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.ds.mmi_stop = 7.0f;   /* the top of the H2b range; Ridgecrest's on-site estimate (6.26) stays below */
    run_sim(&e, &s, &d, &f);
    print_sim("ridgecrest detector mmi_stop=7, forecaster default", &e, &s);
    const qs_forecast_status_t *x = decided_forecast(&s, NULL);
    CHECK(x && x->kind == QS_FC_GBM && x->level == 2);
    CHECK(s.max_level_noai == 1 && s.n_esc == 1 && s.n_esc_ok == 1 && s.esc_rc[0] == QS_ESC_OK && s.max_level == 2);
    CHECK(esc_after_decision(&s));
    CHECK(d.esc_accepted == 1 && d.esc_rejected == 0);
    free_event(&e);
}

static void model_says_level1_no_escalation(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.ds.mmi_stop = 7.0f; s.fs.mmi_stop = 6.0f;   /* both policies: level 2 out of reach (detector est 6.26 < 7, GBM est 5.67 < 6) */
    run_sim(&e, &s, &d, &f);
    const qs_forecast_status_t *x = decided_forecast(&s, NULL);
    CHECK(x && x->kind == QS_FC_GBM && x->level == 1);
    CHECK(s.n_esc == 0 && s.max_level == 1);
    free_event(&e);
}

/* the trigger station / record time of the decided event's forecast, from a clean run */
static int clean_trigger(const ev_t *e, int *st, double *t_rel)
{
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    run_sim(e, &s, &d, &f);
    const qs_forecast_status_t *x = decided_forecast(&s, NULL);
    if (!x || !x->t_trigger_ns) return -1;
    *st = x->source;
    *t_rel = (double)(x->t_trigger_ns - e->q[x->source].t0_ns) * 1e-9;
    return 0;
}

/* Real record: two packets lost in the trigger station's window, with the detector at mmi_stop=7
 * (it decides level 1, so a forecast estimate of 2 would escalate): no estimate, no escalation. */
static void gap_in_window_no_estimate(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    int st; double tr;
    CHECK(clean_trigger(&e, &st, &tr) == 0);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.ds.mmi_stop = 7.0f;   /* the top of the H2b range; Ridgecrest's on-site estimate (6.26) stays below */
    s.drop_st = st; s.drop_from = tr + 1.0; s.drop_to = tr + 1.2;    /* two packets lost 1 s into the window */
    run_sim(&e, &s, &d, &f);
    print_sim("ridgecrest detector mmi_stop=7, 0.2 s gap in the trigger station's window", &e, &s);
    const qs_forecast_status_t *x = NULL;
    for (int k = 0; k < s.n_st; k++) if (s.st[k].source == st && s.st[k].t_trigger_ns &&
                                         fabs((double)(s.st[k].t_trigger_ns - e.q[st].t0_ns) * 1e-9 - tr) < 0.02) x = &s.st[k];
    CHECK(x != NULL);
    if (x) CHECK(x->kind == QS_FC_NONE && x->reason == QS_FCR_GAP && isnan(x->est_mmi) && x->level == 0 &&
                 isnan(x->log10_pga) && x->escalated == 0);
    CHECK(s.n_esc == 0 && s.max_level < 2 && f.fallbacks == 0);
    free_event(&e);
}

static void decision_after_forecast_escalates_on_arrival(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.ds.mmi_stop = 7.0f;   /* the top of the H2b range; Ridgecrest's on-site estimate (6.26) stays below */
    s.dec_delay_s = 2.0;                       /* DECISION(seq, 1) reaches the forecaster after its forecast */
    run_sim(&e, &s, &d, &f);
    print_sim("ridgecrest detector mmi_stop=7, DECISION pulse 2 s late", &e, &s);
    int k = -1;
    const qs_forecast_status_t *x = decided_forecast(&s, &k);
    CHECK(x && x->level == 2 && x->escalated == 0 && x->decided == 0);       /* first status: nothing heard yet */
    int upd = 0;
    for (int j = k + 1; j < s.n_st; j++) if (s.st[j].event_seq == x->event_seq && s.st[j].escalated && s.st[j].decided == 1) upd = 1;
    CHECK(upd);
    CHECK(s.n_esc == 1 && s.n_esc_ok == 1 && esc_after_decision(&s) && s.max_level == 2);
    free_event(&e);
}

static void wrong_seq_decision_ignored(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.ds.mmi_stop = 7.0f;   /* the top of the H2b range; Ridgecrest's on-site estimate (6.26) stays below */
    s.wrong_seq_only = 1;                      /* every DECISION names seq + 1 */
    run_sim(&e, &s, &d, &f);
    CHECK(f.wrong_seq >= 1 && s.n_esc == 0 && s.max_level == 1);
    free_event(&e);
}

static void timeout_when_station_stops(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    int st; double tr;
    CHECK(clean_trigger(&e, &st, &tr) == 0);
    static fsim_t s; static qs_det_t d; static qs_fc_t f;
    sim_defaults(&s);
    s.stop_st = st; s.stop_from = tr + 1.5;    /* the trigger station goes silent 1.5 s into its window */
    run_sim(&e, &s, &d, &f);
    print_sim("ridgecrest, trigger station silent 1.5 s into its window", &e, &s);
    const qs_forecast_status_t *x = NULL;
    for (int k = 0; k < s.n_st; k++) if (s.st[k].source == st && s.st[k].reason == QS_FCR_TIMEOUT) x = &s.st[k];
    CHECK(x != NULL);
    if (x) {
        CHECK(x->kind == QS_FC_FALLBACK && x->t_data_ns - x->t_trigger_ns < 2000000000ull);
        double after = 0;
        for (int k = 0; k < s.n_log; k++) if (s.log[k].what == L_TRIG && s.log[k].seq == x->event_seq) after = s.log[k].t;
        double ts = (double)(x->t_ns - s.t0) * 1e-9;
        CHECK(ts - after >= 4.0 && ts - after < 4.2);
        printf("    timeout status %.2f s after the TRIGGER pulse\n", ts - after);
    }
    free_event(&e);
}

/* ------------------------------------------------------------------ validation table */
static void validation_escalation_table(void)
{
    if (!g_corpus) { printf("  SKIP: no corpus dir given\n"); return; }
    static mf_ev_t mf[256];
    char path[1024];
    snprintf(path, sizeof path, "%s/manifest.json", g_corpus);
    int n = load_manifest(path, mf, 256);
    if (n <= 0) { printf("  SKIP: %s missing\n", path); return; }
    int tp0 = 0, fn0 = 0, fp0 = 0, tn0 = 0, tp1 = 0, fn1 = 0, fp1 = 0, tn1 = 0, missing = 0;
    int esc_sent = 0, esc_ok = 0, esc_true = 0, fn_to_tp = 0, tn_to_fp = 0, created = 0;
    int k_gbm = 0, k_fb = 0, k_none = 0, fc_ev = 0, fc_tp = 0, fc_fn = 0, fc_fp = 0, fc_tn = 0, dec1 = 0;
    char ids[2048] = "";
    double lat[256], earlier[256]; int nlat = 0, n_earlier = 0, lowered = 0;
    for (int i = 0; i < n; i++) {
        ev_t e;
        if (qs_corpus_open(g_corpus, mf[i].id, &e) != 0) { missing++; continue; }
        static fsim_t s0, s; static qs_det_t d; static qs_fc_t f;
        sim_defaults(&s0);
        s0.withhold_esc = 1;                     /* the detector alone (the forecaster still runs) */
        run_sim(&e, &s0, &d, &f);
        sim_defaults(&s);
        run_sim(&e, &s, &d, &f);
        int stop = !strcmp(mf[i].expected, "stop");
        int b = s0.max_level, a = s.max_level;
        if (b == 0 && a > 0) created++;
        if (a < b) lowered++;
        if (stop) { if (b == 2) tp0++; else fn0++; if (a == 2) tp1++; else fn1++; }
        else { if (b == 2) fp0++; else tn0++; if (a == 2) fp1++; else tn1++; }
        if (b == 1) dec1++;
        esc_sent += s.n_esc;
        if (s.n_esc_ok) {
            esc_ok++;
            if (stop) esc_true++;
            if (stop && b < 2) fn_to_tp++;
            if (!stop && b < 2) tn_to_fp++;
            if (b == 2 && s0.l2_t >= 0 && s.l2_t >= 0 && n_earlier < 256) earlier[n_earlier++] = s0.l2_t - s.l2_t;
            size_t l = strlen(ids);
            snprintf(ids + l, sizeof ids - l, "%s%.71s(%s%s)", l ? " " : "", mf[i].id, stop ? "stop" : "no_stop",
                     b == 2 ? ", detector stops later" : "");
        }
        /* the forecaster's own call for the decided event (or the first forecast) vs the label */
        const qs_forecast_status_t *x = decided_forecast(&s, NULL);
        if (!x && s.n_st) x = &s.st[0];
        if (x) {
            k_gbm += x->kind == QS_FC_GBM; k_fb += x->kind == QS_FC_FALLBACK; k_none += x->kind == QS_FC_NONE;
            if (x->kind != QS_FC_NONE) {
                fc_ev++;
                if (stop) { if (x->level == 2) fc_tp++; else fc_fn++; } else { if (x->level == 2) fc_fp++; else fc_tn++; }
            }
            if (x->t_trigger_ns && x->kind != QS_FC_NONE && nlat < 256) lat[nlat++] = (double)(int64_t)(x->t_ns - x->t_trigger_ns) * 1e-9;
        }
        free_event(&e);
    }
    printf("  validation (dense defaults, %d events, %d missing on disk):\n", n - missing, missing);
    printf("    detector alone:        TP=%d FN=%d FP=%d TN=%d (level-1 decisions: %d)\n", tp0, fn0, fp0, tn0, dec1);
    printf("    with the forecaster:   TP=%d FN=%d FP=%d TN=%d\n", tp1, fn1, fp1, tn1);
    printf("    escalations sent %d, accepted %d events, of which true stops %d; FN->TP %d, TN->FP %d\n", esc_sent, esc_ok,
           esc_true, fn_to_tp, tn_to_fp);
    if (ids[0]) printf("    escalated: %s\n", ids);
    for (int k = 0; k < n_earlier; k++)
        printf("    escalation stopped %.2f s before the detector's own level-2 decision\n", earlier[k]);
    printf("    forecasts for the decided (else first) event: gbm %d, fallback %d, none %d; forecaster-alone stop call"
           " TP=%d FN=%d FP=%d TN=%d over %d events with an estimate\n", k_gbm, k_fb, k_none, fc_tp, fc_fn, fc_fp, fc_tn, fc_ev);
    if (nlat) {
        double mx = 0, sum = 0; for (int k = 0; k < nlat; k++) { sum += lat[k]; if (lat[k] > mx) mx = lat[k]; }
        printf("    forecast sent after the trigger sample: mean %.3f s, max %.3f s (n %d)\n", sum / nlat, mx, nlat);
    }
    CHECK(created == 0 && lowered == 0);          /* never a decision the detector did not make; never lower */
    CHECK(tp1 >= tp0 && fp1 >= fp0 && tp1 + fn1 == tp0 + fn0);
    CHECK(esc_sent == esc_ok);                    /* every escalation sent passed the fence */
}

/* Security gate 1 run 2: a settings reload while an event is open is held and applied when the event
 * is forgotten (QS_FC_KEEP_NS after its TRIGGER), like the detector's; invalid ones are ignored. */
static void settings_deferred_during_event(void)
{
    static qs_fc_t f;
    qs_det_settings_t s = defaults();
    qs_fc_init(&f, &s, 2, 1);
    qs_det_settings_t a = s; a.mmi_stop = 5.0f;
    CHECK(qs_fc_settings(&f, &a) == 0 && f.cfg.mmi_stop == 5.0f && f.pol.mmi_stop == 5.0f);   /* no event: now */
    const uint64_t M = 1000000000ull;
    qs_fc_pulse(&f, QS_PC_TRIGGER, QS_PV_PACK(3, 0), 1765400000000000000ull, M);        /* event 3 opens */
    CHECK(f.ev.open);
    qs_det_settings_t b = s; b.mmi_stop = 6.0f;
    CHECK(qs_fc_settings(&f, &b) == 1 && f.cfg.mmi_stop == 5.0f && f.pending);           /* held */
    qs_det_settings_t bad = s; bad.mmi_stop = 12.0f;
    CHECK(qs_fc_settings(&f, &bad) == -1 && f.pending && f.pending_s.mmi_stop == 6.0f);  /* ignored */
    qs_det_settings_t c = s; c.mmi_stop = 6.5f;
    CHECK(qs_fc_settings(&f, &c) == 1 && f.pending_s.mmi_stop == 6.5f);                  /* the newest held */
    qs_fc_tick(&f, 1765400000000000000ull, M + QS_FC_KEEP_NS - 1);
    CHECK(f.ev.open && f.cfg.mmi_stop == 5.0f);
    qs_fc_tick(&f, 1765400000000000000ull, M + QS_FC_KEEP_NS);
    CHECK(!f.ev.open && !f.pending && f.cfg.mmi_stop == 6.5f && f.pol.mmi_stop == 6.5f);
}

int main(int argc, char **argv)
{
    g_fixture = argc > 1 ? argv[1] : NULL;
    g_corpus = argc > 2 ? argv[2] : NULL;
    if (!g_corpus) printf("no corpus dir given: corpus-dependent tests SKIP\n");
    TH_RUN(gbm_table_check);
    TH_RUN(gbm_parity_vs_onnxruntime);
    TH_RUN(gbm_timing);
    TH_RUN(trigger_before_warmup_reports_none);
    TH_RUN(synthetic_escalation_rules);
    TH_RUN(synthetic_late_reader_unknown_station_timeout);
    TH_RUN(excluded_window_no_estimate_no_escalation);
    TH_RUN(rescan_only_when_no_event);
    TH_RUN(ridgecrest_forecast_window_and_timing);
    TH_RUN(level1_decision_model_stop_escalates_after_decision);
    TH_RUN(model_says_level1_no_escalation);
    TH_RUN(gap_in_window_no_estimate);
    TH_RUN(decision_after_forecast_escalates_on_arrival);
    TH_RUN(wrong_seq_decision_ignored);
    TH_RUN(timeout_when_station_stops);
    TH_RUN(validation_escalation_table);
    TH_RUN(settings_deferred_during_event);
    TH_DONE();
}
