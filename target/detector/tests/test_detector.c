/* Host tests for the detector core, on REAL corpus records (.qsr) where they exist.
 *   test_detector [corpus_out_dir]      e.g. ../corpus/out (hero events under out/hero/)
 * Packets are fed exactly as the replayer + station_rm deliver them: 10-sample packets,
 * t_origin = t0 + 100 ms k, arrival = origin + link_delay_ms, all stations merged in arrival order,
 * NaN packets skipped (seq consumed), flags from qs_health_update at arrival; a 100 ms tick between
 * packets like the replayer's QS_PC_TICK. Corpus-dependent tests SKIP when the files are missing.
 * With a corpus dir, the whole validation manifest (out/manifest.json) is also run and a confusion
 * table (expected vs got) plus timing statistics are printed. */
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tharness.h"
#include "qs_proto.h"
#include "qs_dsp.h"
#include "qs_time.h"
#include "qsr.h"
#include "detector_core.h"

static const char *g_corpus;     /* corpus/out, or NULL */
static int g_known;              /* known discrepancies (printed loudly, reported, not failures) */
static int g_veto = -1;          /* -1: settings decide; 0/1 override spike_veto (env QS_TEST_VETO) */
static int g_glitch = -1;        /* -1: settings decide; 0/1 override glitch_veto */
static float g_offset = NAN;     /* NAN: the core's QS_DET_PGV_LOG10_CA; else override (fit, A/B) */

/* ------------------------------------------------------------------ event loading */
typedef struct {
    int n;
    qs_qsr_t q[QS_DET_MAX_ST];
    char id[QS_DET_MAX_ST][20];
} ev_t;

static int cmp_str(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

/* Loads every .qsr in dir, sorted by file name (the replayer's / station_rm's station order). */
static int load_event(const char *dir, ev_t *e)
{
    memset(e, 0, sizeof *e);
    DIR *d = opendir(dir);
    if (!d) return -1;
    char *names[QS_DET_MAX_ST];
    int n = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && n < QS_DET_MAX_ST) {
        size_t l = strlen(de->d_name);
        if (l > 4 && strcmp(de->d_name + l - 4, ".qsr") == 0) names[n++] = strdup(de->d_name);
    }
    closedir(d);
    qsort(names, (size_t)n, sizeof names[0], cmp_str);
    int rc = n > 0 ? 0 : -1;
    for (int i = 0; i < n; i++) {
        char path[1024];
        snprintf(path, sizeof path, "%s/%s", dir, names[i]);
        const char *err = "?";
        if (rc == 0 && qs_qsr_load(path, &e->q[e->n], &err) == 0) {
            char net[9], sta[9];
            memcpy(net, e->q[e->n].net, sizeof net); memcpy(sta, e->q[e->n].sta, sizeof sta);
            snprintf(e->id[e->n], sizeof e->id[0], "%s.%s", net, sta);
            e->n++;
        } else if (rc == 0) {
            printf("  load %s: %s\n", path, err);
            rc = -1;
        }
        free(names[i]);
    }
    return rc;
}

static void free_event(ev_t *e) { for (int i = 0; i < e->n; i++) qs_qsr_free(&e->q[i]); }

/* corpus/out/<id> or corpus/out/hero/<id> */
static int open_event(const char *id, ev_t *e)
{
    if (!g_corpus) return -1;
    char dir[1024];
    snprintf(dir, sizeof dir, "%s/%s", g_corpus, id);
    if (load_event(dir, e) == 0) return 0;
    snprintf(dir, sizeof dir, "%s/train/%s", g_corpus, id);
    if (load_event(dir, e) == 0) return 0;
    snprintf(dir, sizeof dir, "%s/hero/%s", g_corpus, id);
    return load_event(dir, e);
}

/* ------------------------------------------------------------------ simulated replay */
typedef struct {
    int flat_station;  double flat_from_s;    /* QS_INJ_FLATLINE: hold the last real sample */
    int stale_station; double stale_from_s;   /* QS_INJ_GAP: stop delivering */
    int shift_station; double shift_s;        /* station clock wrong: t_origin += shift_s */
    int lat_station;   double lat_s;          /* extra link latency: arrival += lat_s */
    int disorder_station;                     /* packets 10j+4 and 10j+5 delivered swapped */
} faults_t;
#define FAULTS_NONE .flat_station = -1, .stale_station = -1, .shift_station = -1, .lat_station = -1, \
                    .disorder_station = -1
static const faults_t NO_FAULTS = { FAULTS_NONE };

#define MAX_DEC 16
typedef struct {
    int n_dec, max_level, n_trig, n_fallback_on, n_events;
    qs_decision_status_t dec[MAX_DEC];
    qs_trigger_status_t first_trig;
    qs_det_note_t last_note, last_end;
    int n_end, data_done;          /* EVENT_END notes; set once the record is fully delivered */
    /* every trigger (first 16) and the per-station on-site state at the last decision */
    int n_tr; qs_trigger_status_t tr[16];
    int st_has[QS_DET_MAX_ST]; float st_mmi[QS_DET_MAX_ST], st_pd[QS_DET_MAX_ST], st_tc[QS_DET_MAX_ST];
    /* the largest on-site estimate each station produced over the whole run (any pick) */
    int acc_has[QS_DET_MAX_ST]; float acc_mmi[QS_DET_MAX_ST], acc_pd[QS_DET_MAX_ST], acc_tc[QS_DET_MAX_ST];
    uint32_t ev_seq_at_first_dec;
    int imp_has[QS_DET_MAX_ST], imp_nhalf_min[QS_DET_MAX_ST]; float imp_top5_max[QS_DET_MAX_ST], imp_mmi[QS_DET_MAX_ST];
    int spike_pkts[QS_DET_MAX_ST], spike_runs[QS_DET_MAX_ST], spike_maxrun[QS_DET_MAX_ST], spike_prev[QS_DET_MAX_ST];
} result_t;

/* Called for every output message; may act on the core (e.g. escalate). */
typedef void (*hook_fn)(qs_det_t *d, const qs_det_msg_t *m, void *ctx);

static void drain(qs_det_t *d, result_t *r, hook_fn hook, void *ctx)
{
    for (int i = 0; i < d->n; i++)
        if (d->st[i].has_est && d->st[i].imp_done) {
            if (!r->imp_has[i] || d->st[i].imp_nhalf < r->imp_nhalf_min[i]) r->imp_nhalf_min[i] = d->st[i].imp_nhalf;
            if (!r->imp_has[i] || d->st[i].imp_top5 > r->imp_top5_max[i]) r->imp_top5_max[i] = d->st[i].imp_top5;
            if (!r->imp_has[i] || d->st[i].est_mmi > r->imp_mmi[i]) r->imp_mmi[i] = d->st[i].est_mmi;
            r->imp_has[i] = 1;
        }
    for (int i = 0; i < d->n; i++)
        if (d->st[i].has_est && (!r->acc_has[i] || d->st[i].est_mmi > r->acc_mmi[i])) {
            r->acc_has[i] = 1; r->acc_mmi[i] = d->st[i].est_mmi;
            r->acc_pd[i] = d->st[i].pd_cm; r->acc_tc[i] = d->st[i].tau_c_s;
        }
    qs_det_msg_t m;
    while (qs_det_pop(d, &m)) {
        if (m.type == QS_ST_DECISION) {
            if (r->n_dec < MAX_DEC) r->dec[r->n_dec] = m.d;
            if (r->n_dec == 0) r->ev_seq_at_first_dec = m.d.event_seq;
            r->n_dec++;
            if (m.d.level > r->max_level) r->max_level = m.d.level;
            for (int i = 0; i < d->n; i++) {
                r->st_has[i] = d->st[i].has_est; r->st_mmi[i] = d->st[i].est_mmi;
                r->st_pd[i] = d->st[i].pd_cm;    r->st_tc[i] = d->st[i].tau_c_s;
            }
        } else if (m.type == QS_ST_TRIGGER) {
            if (r->n_trig == 0) r->first_trig = m.t;
            if (r->n_tr < 16) r->tr[r->n_tr++] = m.t;
            if (m.t.first) r->n_events++;
            r->n_trig++;
        } else if (m.type == QS_ST_DETNOTE) {
            r->last_note = m.n;
            if (m.n.kind == QS_DN_EVENT_END) { r->last_end = m.n; r->n_end++; }
            /* after the record ends every station goes stale: that fallback is not counted */
            if (m.n.kind == QS_DN_FALLBACK && m.n.a == 1 && !r->data_done) r->n_fallback_on++;
        }
        if (hook) hook(d, &m, ctx);
    }
}

/* Runs the whole event (or max_s seconds of it) through a fresh core. */
static void run_event(const ev_t *e, const qs_det_settings_t *s, const faults_t *f, double max_s,
                      hook_fn hook, void *ctx, result_t *r, qs_det_t *d)
{
    memset(r, 0, sizeof *r);
    qs_det_settings_t s2 = *s;
    if (g_veto >= 0) s2.spike_veto = g_veto;
    if (g_glitch >= 0) s2.glitch_veto = g_glitch;
    if (s2.vote_k > e->n) s2.vote_k = e->n;   /* a single-station site is configured k = 1 (init rejects k > n) */
    qs_det_init(d, &s2, e->n);
    if (!isnan(g_offset)) d->pgv_log10_offset = g_offset;
    qs_health_t h[QS_DET_MAX_ST];
    uint32_t next[QS_DET_MAX_ST], npk[QS_DET_MAX_ST];
    float hold[QS_DET_MAX_ST][3];
    for (int i = 0; i < e->n; i++) {
        qs_health_init(&h[i]);
        next[i] = 0;
        uint32_t ns = e->q[i].n;
        if (max_s > 0 && ns > (uint32_t)(max_s * QS_RATE_HZ)) ns = (uint32_t)(max_s * QS_RATE_HZ);
        npk[i] = (ns + QS_PKT_MAX - 1) / QS_PKT_MAX;
        hold[i][0] = hold[i][1] = hold[i][2] = 0.0f;
    }
    uint64_t t0 = e->q[0].t0_ns, next_tick = t0;
    for (;;) {
        /* earliest pending packet across stations (a slot's arrival: see slot_pkt) */
        int best = -1;
        uint64_t best_arr = 0;
        for (int i = 0; i < e->n; i++) {
            if (next[i] >= npk[i]) continue;
            uint32_t k0 = next[i];
            if (f && i == f->disorder_station && k0 % 10 == 4 && k0 + 1 < npk[i]) k0++;   /* 5 arrives first */
            uint64_t org = e->q[i].t0_ns + (uint64_t)k0 * QS_PKT_MAX * (QS_NS_PER_S / QS_RATE_HZ);
            uint64_t arr = org + (uint64_t)e->q[i].link_delay_ms * 1000000ull;
            if (f && i == f->lat_station) arr += (uint64_t)(f->lat_s * 1e9);
            if (best < 0 || arr < best_arr) { best = i; best_arr = arr; }
        }
        if (best < 0) break;
        while (next_tick <= best_arr) {           /* the replayer's 100 ms QS_PC_TICK */
            qs_det_tick(d, next_tick, next_tick);
            drain(d, r, hook, ctx);
            next_tick += 100000000ull;
        }
        int i = best;
        const qs_qsr_t *q = &e->q[i];
        uint32_t k = next[i]++;
        if (f && i == f->disorder_station && k + 1 < npk[i] && (k % 10 == 4 || k % 10 == 5))
            k ^= 1u;                                   /* slot 4 carries packet 5, slot 5 packet 4 */
        double t_rel = (double)k * 0.1;
        if (f && i == f->stale_station && t_rel >= f->stale_from_s) continue;   /* dropped */
        qs_pkt_t p;
        memset(&p, 0, sizeof p);
        p.seq = k;
        uint32_t i0 = k * QS_PKT_MAX, n = q->n - i0;
        if (n > QS_PKT_MAX) n = QS_PKT_MAX;
        p.n = (uint16_t)n;
        p.t_origin_ns = q->t0_ns + (uint64_t)i0 * (QS_NS_PER_S / QS_RATE_HZ);
        if (f && i == f->shift_station) p.t_origin_ns += (uint64_t)(int64_t)(f->shift_s * 1e9);
        p.t_arrival_ns = best_arr;
        int nan = 0;
        for (uint32_t j = 0; j < n; j++) {
            const float *x = &q->zne[3 * (size_t)(i0 + j)];
            if (x[0] != x[0] || x[1] != x[1] || x[2] != x[2]) nan = 1;
            if (f && i == f->flat_station && t_rel >= f->flat_from_s) {
                p.z[j] = hold[i][0]; p.n_[j] = hold[i][1]; p.e[j] = hold[i][2];
            } else {
                p.z[j] = x[0]; p.n_[j] = x[1]; p.e[j] = x[2];
                hold[i][0] = x[0]; hold[i][1] = x[1]; hold[i][2] = x[2];
            }
        }
        if (nan) continue;                            /* replayer: NaN packet not written */
        p.flags = qs_health_update(&h[i], &p, best_arr);   /* station_rm */
        if (p.flags & QS_H_SPIKE) {
            r->spike_pkts[i]++;
            if (!r->spike_prev[i]) r->spike_runs[i]++;
            r->spike_prev[i]++;
            if (r->spike_prev[i] > r->spike_maxrun[i]) r->spike_maxrun[i] = r->spike_prev[i];
        } else r->spike_prev[i] = 0;
        qs_det_packet(d, i, &p, best_arr, best_arr);
        drain(d, r, hook, ctx);
    }
    /* let the event close (quiet tail) */
    r->data_done = 1;
    for (int t = 0; t < 400; t++) {
        qs_det_tick(d, next_tick, next_tick);
        drain(d, r, hook, ctx);
        next_tick += 100000000ull;
    }
}

static double dsec(uint64_t a, uint64_t b) { return ((double)(int64_t)(a - b)) * 1e-9; }

static void print_result(const char *name, const ev_t *e, const result_t *r)
{
    printf("  %s: events=%d triggers=%d decisions=%d max_level=%d", name, r->n_events, r->n_trig,
           r->n_dec, r->max_level);
    if (r->n_trig) printf(" first_trigger=%s", e->id[r->first_trig.source]);
    printf("\n");
    for (int i = 0; i < r->n_dec && i < MAX_DEC; i++) {
        const qs_decision_status_t *d = &r->dec[i];
        printf("    decision ev%u level %d<-%d mode=%s fallback=%d ai=%d est_mmi=%.2f (%s Pd=%.4f cm tau_c=%.2f s)"
               " picks=0x%x healthy=0x%x t_decision-first_trigger=%.3f s t_data-first_trigger=%.3f s\n",
               d->event_seq, d->level, d->prev_level,
               d->mode == QS_DMODE_VOTE ? "vote" : d->mode == QS_DMODE_ONSITE ? "onsite" : "forecast",
               d->mode_fallback, d->escalated_by_ai, (double)d->est_mmi, e->id[d->source],
               (double)d->pd_cm, (double)d->tau_c_s, d->picks_mask, d->healthy_mask,
               dsec(d->t_ns, d->event_ns), dsec(d->t_data_ns, d->event_ns));
    }
    for (int i = 0; i < r->n_tr; i++)
        printf("    trigger ev%u %s at t0+%.2f s ratio %.1f%s%s\n", r->tr[i].event_seq, e->id[r->tr[i].source],
               dsec(r->tr[i].t_ns, e->q[0].t0_ns), (double)r->tr[i].ratio, r->tr[i].first ? " (opens event)" : "",
               r->tr[i].onsite_armed ? "" : " (on-site not warm)");
    if (r->n_dec) {
        printf("    on-site at the last decision:");
        for (int i = 0; i < e->n; i++)
            if (r->st_has[i]) printf("  %s MMI %.2f (Pd %.4f cm, tau_c %.2f s)", e->id[i], (double)r->st_mmi[i],
                                     (double)r->st_pd[i], (double)r->st_tc[i]);
        printf("\n");
    }
    int any = 0;
    for (int i = 0; i < e->n; i++) any |= r->acc_has[i];
    if (any) {
        printf("    largest on-site estimate per station (any pick):");
        for (int i = 0; i < e->n; i++)
            if (r->acc_has[i]) printf("  %s MMI %.2f (Pd %.4f cm, tau_c %.2f s)", e->id[i], (double)r->acc_mmi[i],
                                      (double)r->acc_pd[i], (double)r->acc_tc[i]);
        printf("\n");
    }
}

#define REQUIRE_EVENT(id, ev) \
    if (open_event(id, ev) != 0) { printf("  SKIP %s: corpus files missing (build corpus/out)\n", id); return; }

static qs_det_settings_t defaults(void) { qs_det_settings_t s; qs_det_settings_default(&s); return s; }

/* ------------------------------------------------------------------ unit tests */
static void intensity_wu_kanamori_worden(void)
{
    /* Pd 1 cm: log PGV = 1.642 -> PGV 43.85 cm/s -> upper branch 2.89 + 3.16*1.642 = 8.079 */
    CHECK_NEAR(qs_det_pgv_from_pd(1.0f), 43.853, 0.01);
    CHECK_NEAR(qs_det_mmi_from_pd(1.0f), 8.0787, 0.001);
    /* Pd 0.01 cm: log PGV = -1.84 + 1.642 = -0.198 -> lower branch 3.78 - 1.47*0.198 = 3.489 */
    CHECK_NEAR(qs_det_mmi_from_pd(0.01f), 3.48894, 0.001);
    /* branch point log PGV = 0.53: both branches ~4.559 / 4.565 (Worden's fit is not exactly continuous) */
    CHECK_NEAR(qs_det_mmi_from_pgv(3.3884f), 3.78 + 1.47 * 0.53, 0.001);
    CHECK_NEAR(qs_det_mmi_from_pgv(3.40f), 2.89 + 3.16 * 0.531479, 0.002);
    CHECK(qs_det_mmi_from_pd(0.0f) == 0.0f && qs_det_pgv_from_pd(-1.0f) == 0.0f);
    /* monotonic */
    float prev = 0.0f; int mono = 1;
    for (float pd = 1e-4f; pd < 100.0f; pd *= 1.3f) { float m = qs_det_mmi_from_pd(pd); if (m < prev) mono = 0; prev = m; }
    CHECK(mono);
    /* the regional correction is an offset on log10 PGV: c = 0 is the plain relation */
    CHECK(qs_det_onsite_mmi_offset(0.031f, 0.0f) == qs_det_mmi_from_pd(0.031f));
    CHECK_NEAR(qs_det_onsite_mmi_offset(1.0f, -0.2f), 2.89 + 3.16 * (1.642 - 0.2), 0.002);
    CHECK(qs_det_onsite_mmi(0.031f) == qs_det_onsite_mmi_offset(0.031f, QS_DET_PGV_LOG10_CA));
}

static void settings_validate_and_parse(void)
{
    qs_det_settings_t s = defaults();
    const char *err = NULL;
    CHECK(qs_det_settings_validate(&s, &err) == 0);
    CHECK_NEAR(s.sta_s, 0.2, 1e-6); CHECK_NEAR(s.lta_s, 10.0, 1e-6);
    CHECK_NEAR(s.trig_ratio, 5.0, 1e-6); CHECK_NEAR(s.detrig_ratio, 2.0, 1e-6);
    CHECK(s.vote_k == 2); CHECK_NEAR(s.vote_window_s, 3.0, 1e-6);
    CHECK_NEAR(s.mmi_stop, 4.0, 1e-6); CHECK_NEAR(s.mmi_slow, 3.0, 1e-6);
    CHECK(s.mode == QS_CFG_DENSE);
    qs_det_settings_t b = s; b.detrig_ratio = 6.0f;  CHECK(qs_det_settings_validate(&b, &err) == -1);
    b = s; b.mmi_stop = 2.5f;                        CHECK(qs_det_settings_validate(&b, &err) == -1);
    b = s; b.vote_k = 0;                             CHECK(qs_det_settings_validate(&b, &err) == -1);
    b = s; b.lta_s = 0.5f;                           CHECK(qs_det_settings_validate(&b, &err) == -1);
    b = s; b.sta_s = NAN;                           CHECK(qs_det_settings_validate(&b, &err) == -1); /* NaN */

    qs_det_conf_t c; memset(&c, 0, sizeof c); c.s = s;
    char msg[128];
    const char *good =
        "# QuakeStop settings\n"
        "sta_s = 0.25\n lta_s=12\ntrig_ratio=4.5\ndetrig_ratio=1.8\nvote_k=2\nvote_window_s=2.5\n"
        "mmi_stop=4.5\nmmi_slow=3.5\nmode=onsite\nevent_close_s=30\n"
        "stations=CI.LRL, CI.SRT,CI.WBM\nassets=train1,elev1\n\n";
    CHECK(qs_det_conf_parse(good, &c, msg, sizeof msg) == 0);
    CHECK_NEAR(c.s.sta_s, 0.25, 1e-6); CHECK_NEAR(c.s.lta_s, 12, 1e-6); CHECK_NEAR(c.s.mmi_slow, 3.5, 1e-6);
    CHECK(c.s.mode == QS_CFG_ONSITE);
    CHECK(c.n_stations == 3 && !strcmp(c.stations[1], "CI.SRT") && !strcmp(c.stations[2], "CI.WBM"));
    CHECK(c.n_assets == 2 && !strcmp(c.assets[0], "train1") && !strcmp(c.assets[1], "elev1"));
    qs_det_conf_t c2; memset(&c2, 0, sizeof c2); c2.s = s;
    CHECK(qs_det_conf_parse("mode=sparse\n", &c2, msg, sizeof msg) == 0 && c2.s.mode == QS_CFG_ONSITE);
    c2.s = s; CHECK(qs_det_conf_parse("bogus=1\n", &c2, msg, sizeof msg) == -1);
    printf("    unknown key -> \"%s\"\n", msg);
    c2.s = s; CHECK(qs_det_conf_parse("sta_s=abc\n", &c2, msg, sizeof msg) == -1);
    c2.s = s; CHECK(qs_det_conf_parse("trig_ratio=5\ndetrig_ratio=7\n", &c2, msg, sizeof msg) == -1);
    printf("    out of range -> \"%s\"\n", msg);
    c2.s = s; CHECK(qs_det_conf_parse("mode=fast\n", &c2, msg, sizeof msg) == -1);
    c2.s = s; CHECK(qs_det_conf_parse("assets=a/b\n", &c2, msg, sizeof msg) == -1);   /* no '/' in names */
    c2.s = s; CHECK(qs_det_conf_parse("stations=CI.LRL;rm -rf\n", &c2, msg, sizeof msg) == -1);
    c2.s = s; CHECK(qs_det_conf_parse("vote_k=2.5\n", &c2, msg, sizeof msg) == -1);
}

static void apply_settings_keeps_old_on_error(void)
{
    qs_det_t d;
    qs_det_settings_t s = defaults();
    qs_det_init(&d, &s, 3);
    qs_det_settings_t bad = s; bad.mmi_stop = 1.0f; bad.rev = 7;
    const char *err = NULL;
    CHECK(qs_det_apply_settings(&d, &bad, 1, &err) == -1 && err != NULL);
    CHECK_NEAR(d.cfg.mmi_stop, 4.0, 1e-6);
    qs_det_msg_t m;
    CHECK(qs_det_pop(&d, &m) && m.type == QS_ST_DETNOTE && m.n.kind == QS_DN_SETTINGS && m.n.a == 0);
    qs_det_settings_t good = s; good.mmi_stop = 5.0f; good.sta_s = 0.3f; good.rev = 8;
    CHECK(qs_det_apply_settings(&d, &good, 2, &err) == 0);
    CHECK_NEAR(d.cfg.mmi_stop, 5.0, 1e-6); CHECK_NEAR(d.pol.mmi_stop, 5.0, 1e-6); CHECK(d.cfg.rev == 8);
    CHECK_NEAR(d.st[0].sl.a_sta, 1.0 / (0.3 * 100.0), 1e-6);     /* retuned in place */
    CHECK(qs_det_pop(&d, &m) && m.n.kind == QS_DN_SETTINGS && m.n.a == 1 && m.n.b == 8);
    qs_det_settings_rejected(&d, 9, "line 3: unknown key 'x'", 3);
    CHECK(qs_det_pop(&d, &m) && m.n.kind == QS_DN_SETTINGS && m.n.a == 0 && m.n.b == 9 && strstr(m.n.text, "kept rev 8"));
    CHECK(d.cfg.rev == 8);
}

/* Synthetic: escalations with no event at all are ignored. */
static void escalate_without_event_ignored(void)
{
    qs_det_t d;
    qs_det_settings_t s = defaults();
    qs_det_init(&d, &s, 3);
    CHECK(qs_det_escalate(&d, QS_PV_PACK(0, 2), 1000) == QS_ESC_NO_EVENT);
    qs_det_msg_t m;
    CHECK(qs_det_pop(&d, &m) && m.type == QS_ST_DETNOTE && m.n.kind == QS_DN_ESC_REJECTED &&
          m.n.reason == QS_ESC_NO_EVENT);
    printf("    note: %s\n", m.n.text);
    CHECK(qs_det_level(&d) == 0 && d.esc_rejected == 1 && d.esc_accepted == 0);
    CHECK(!qs_det_pop(&d, &m));
}

/* Synthetic: one station's packets set an exclude flag -> out of the healthy mask for 1 s;
 * never-heard and silent stations are excluded too. */
static void health_mask_hold_and_stale(void)
{
    qs_det_t d;
    qs_det_settings_t s = defaults();
    qs_det_init(&d, &s, 3);
    uint64_t t = 100ull * QS_NS_PER_S;
    CHECK(qs_det_healthy_mask(&d, t) == 0);           /* nothing heard yet */
    qs_pkt_t p; memset(&p, 0, sizeof p); p.n = 10;
    for (int k = 0; k < 10; k++) {
        for (int i = 0; i < 3; i++) {
            p.seq = (uint32_t)k; p.t_origin_ns = p.t_arrival_ns = t;
            p.flags = (i == 1 && k == 3) ? QS_H_GAP : (i == 2 ? QS_H_SPIKE : 0);
            qs_det_packet(&d, i, &p, t, t);
        }
        if (k == 3) CHECK(qs_det_healthy_mask(&d, t) == 0x5);   /* GAP excludes station 1 */
        t += 100000000ull;
    }
    CHECK(qs_det_healthy_mask(&d, t) == 0x5);           /* held for 1 s after the GAP (0.6 s ago) */
    CHECK(qs_det_healthy_mask(&d, t + 500000000ull) == 0x7);   /* hold over; SPIKE never excludes */
    CHECK(qs_det_healthy_mask(&d, t + 1200000000ull) == 0);    /* everyone silent > 1 s: stale */
}

/* ------------------------------------------------------------------ corpus tests */
static const char *RIDGECREST = "hero-ridgecrest-38457511";
static const char *NAPA = "hero-napa-72282711";
static const char *TELE = "tele-usc000nzvd";   /* M8.2 Iquique 2014 at Berkeley, 8335 km */

static void ridgecrest_stops_within_budget(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults();
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    print_result(RIDGECREST, &e, &r);
    CHECK(r.n_dec >= 1 && r.max_level == 2);
    int l2 = -1;
    for (int i = 0; i < r.n_dec && i < MAX_DEC; i++) if (r.dec[i].level == 2) { l2 = i; break; }
    CHECK(l2 >= 0);
    if (l2 >= 0) {
        const qs_decision_status_t *x = &r.dec[l2];
        double lat = dsec(x->t_ns, x->event_ns);
        printf("    level 2 at t_decision - first_P(first station trigger) = %.3f s (budget 4.5 s)\n", lat);
        CHECK(lat <= 4.5 && lat > 0);
        CHECK(x->mode == QS_DMODE_VOTE && x->mode_fallback == 0 && x->escalated_by_ai == 0);
        CHECK(x->vote_k == 2 && x->vote_n == 3 && x->n_picks >= 2 && x->healthy_mask == 0x7);
        /* t_onset is the first trigger OF THIS EVENT (an earlier undecided pick closed as "no consensus") */
        int found = 0;
        for (int i = 0; i < r.n_tr; i++) if (r.tr[i].first && r.tr[i].event_seq == x->event_seq) found = r.tr[i].t_ns == x->event_ns;
        CHECK(found);
        CHECK(x->cfg_mode == QS_CFG_DENSE);
    }
    CHECK(r.first_trig.first == 1 && r.first_trig.onsite_armed == 1);
    CHECK(r.n_dec == 1);           /* straight to stop, once */
    CHECK(r.n_fallback_on == 0);
    CHECK(r.n_end >= 1 && r.last_end.a == 2);    /* the event closed at level 2 */
    CHECK(qs_det_level(&d) == 0 && qs_det_event_seq(&d) == 0);
    free_event(&e);
}

static void napa_no_stop_at_oakland(void)
{
    ev_t e; REQUIRE_EVENT(NAPA, &e);
    qs_det_settings_t s = defaults();
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    print_result(NAPA, &e, &r);
    printf("    Napa (label no_stop, measured site MMI 2.84): max level %d\n", r.max_level);
    /* With the California correction (QS_DET_PGV_LOG10_CA, fitted on the training set only) the
     * on-site estimate is 3.92 at BK.BRK (uncorrected 4.15): below the 4.0 stop threshold, so the
     * former KNOWN DISCREPANCY is a CHECK again. Margin 0.08 MMI: see task-4-report.md. */
    CHECK(r.max_level < 2);
    CHECK(r.n_dec >= 1 && r.max_level >= 1);       /* it does trigger, vote and estimate */
    free_event(&e);
}

static void teleseism_no_decision(void)
{
    ev_t e; REQUIRE_EVENT(TELE, &e);
    qs_det_settings_t s = defaults();
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    print_result(TELE, &e, &r);
    CHECK(r.max_level == 0 && r.n_dec == 0);
    free_event(&e);
}

/* Review Focus 2: dense, one station flat-lined and one stale -> < k healthy -> on-site fallback
 * still decides. Station 1 (CI.SRT) is flat from 5 s, station 2 (CI.WBM) stops at 5 s, CI.LRL stays. */
static void dense_fallback_flat_and_stale_still_decides(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults();
    faults_t f = { FAULTS_NONE };
    f.flat_station = 1; f.flat_from_s = 5.0; f.stale_station = 2; f.stale_from_s = 5.0;
    result_t r; static qs_det_t d;
    run_event(&e, &s, &f, 0, NULL, NULL, &r, &d);
    print_result("ridgecrest SRT flat + WBM stale", &e, &r);
    CHECK(r.n_fallback_on >= 1);
    CHECK(r.n_dec >= 1);
    if (r.n_dec >= 1) {
        const qs_decision_status_t *x = &r.dec[0];
        CHECK(x->mode == QS_DMODE_ONSITE && x->mode_fallback == 1 && x->cfg_mode == QS_CFG_DENSE);
        CHECK(x->healthy_mask == 0x1 && x->source == 0 && x->level >= 1);
        printf("    first fallback decision: level %d, %.3f s after the event's first pick\n", x->level,
               dsec(x->t_ns, x->event_ns));
        CHECK(dsec(x->t_ns, x->event_ns) <= 4.5);
    }
    CHECK(r.max_level == 2);
    /* the stop: within 4.5 s of the only healthy station's own (mainshock) pick */
    for (int i = 0; i < r.n_dec && i < MAX_DEC; i++) {
        if (r.dec[i].level != 2) continue;
        uint64_t pick = 0;
        for (int k = 0; k < r.n_tr; k++)
            if (r.tr[k].source == r.dec[i].source && r.tr[k].t_ns <= r.dec[i].t_ns) pick = r.tr[k].t_ns;
        printf("    fallback stop: %.3f s after %s's own pick\n", dsec(r.dec[i].t_ns, pick), e.id[r.dec[i].source]);
        CHECK(r.dec[i].mode == QS_DMODE_ONSITE && r.dec[i].mode_fallback == 1);
        CHECK(pick && dsec(r.dec[i].t_ns, pick) <= 4.5);
        break;
    }
    free_event(&e);
}

/* Finding 1: a station whose clock runs ahead (flagged SKEW, excluded), one with extra latency
 * below STALE, and packet disorder must not age the other stations' picks: Ridgecrest still stops
 * by vote within budget, and the late station's own pick lives long enough to finish its window. */
static int ridgecrest_l2(const result_t *r, const qs_decision_status_t **out)
{
    for (int i = 0; i < r->n_dec && i < MAX_DEC; i++) if (r->dec[i].level == 2) { *out = &r->dec[i]; return 1; }
    return 0;
}

/* Task 7 drill `flatline_station`, predicted on the host with the same core: the supervisor flat-lines
 * the station that triggers SECOND in the deciding event of a clean baseline, 3 s before that event's
 * first trigger (QS_DRILL_FAULT_LEAD_NS), and requires the same level and |delta latency| <= 20 ms,
 * latency = t_decision - the run's own first trigger. */
static void drill_flatline_second_station_same_decision(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults();
    result_t b; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &b, &d);
    const qs_decision_status_t *bx = NULL;
    CHECK(ridgecrest_l2(&b, &bx));
    if (!bx) { free_event(&e); return; }
    uint64_t t_first = 0, t_second = 0;
    int first = -1, second = -1;
    for (int i = 0; i < b.n_tr; i++) {               /* triggers of the deciding event, in order */
        if (b.tr[i].event_seq != bx->event_seq) continue;
        if (first < 0) { first = b.tr[i].source; t_first = b.tr[i].t_ns; }
        else if (b.tr[i].source != first && second < 0) { second = b.tr[i].source; t_second = b.tr[i].t_ns; }
    }
    CHECK(second >= 0);
    if (second < 0) { free_event(&e); return; }
    faults_t f = { FAULTS_NONE };
    f.flat_station = second;
    f.flat_from_s = dsec(t_first, e.q[0].t0_ns) - 3.0;
    result_t r;
    run_event(&e, &s, &f, 0, NULL, NULL, &r, &d);
    const qs_decision_status_t *x = NULL;
    int ok = ridgecrest_l2(&r, &x);
    double lb = dsec(bx->t_ns, bx->event_ns), lr = ok ? dsec(x->t_ns, x->event_ns) : 0;
    printf("    baseline: level 2 %.3f s after the first pick; second trigger %s (+%.3f s); flat from t0+%.2f s\n",
           lb, e.id[second], dsec(t_second, t_first), f.flat_from_s);
    if (ok) printf("    drill: level 2 %.3f s after its first pick (mode %d fallback %d healthy 0x%x source %s): dt %+.1f ms\n",
                   lr, x->mode, x->mode_fallback, x->healthy_mask, e.id[x->source], (lr - lb) * 1e3);
    CHECK(ok && r.max_level == b.max_level);
    CHECK(ok && fabs(lr - lb) <= 0.020);
    free_event(&e);
}

static void skewed_clock_station_does_not_blind(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    for (int st = 0; st < e.n; st++) {
        qs_det_settings_t s = defaults();
        faults_t f = { FAULTS_NONE }; f.shift_station = st; f.shift_s = 2.0;
        result_t r; static qs_det_t d;
        run_event(&e, &s, &f, 0, NULL, NULL, &r, &d);
        const qs_decision_status_t *x = NULL;
        int ok = ridgecrest_l2(&r, &x);
        printf("    %s clock +2 s: max level %d", e.id[st], r.max_level);
        if (ok) printf(", stop %.3f s after the first pick, mode %d, healthy 0x%x, source %s", dsec(x->t_ns, x->event_ns),
                       x->mode, x->healthy_mask, e.id[x->source]);
        printf("\n");
        CHECK(ok);
        if (ok) {
            CHECK(dsec(x->t_ns, x->event_ns) <= 4.5);
            CHECK(x->mode == QS_DMODE_VOTE && !((x->healthy_mask >> st) & 1u));   /* SKEW excluded it */
        }
    }
    free_event(&e);
}

static void late_station_keeps_its_pick(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    for (int st = 0; st < e.n; st++) {
        qs_det_settings_t s = defaults();
        faults_t f = { FAULTS_NONE }; f.lat_station = st; f.lat_s = 0.8;
        result_t r; static qs_det_t d;
        run_event(&e, &s, &f, 0, NULL, NULL, &r, &d);
        const qs_decision_status_t *x = NULL;
        int ok = ridgecrest_l2(&r, &x);
        printf("    %s +0.8 s latency (link %u ms): max level %d%s, its own on-site estimate %s (MMI %.2f)\n",
               e.id[st], e.q[st].link_delay_ms, r.max_level, ok ? "" : " NO STOP",
               r.acc_has[st] ? "completed" : "NEVER COMPLETED", (double)r.acc_mmi[st]);
        CHECK(ok);
        if (ok) CHECK(dsec(x->t_ns, x->event_ns) <= 4.5 + 0.8);
        CHECK(r.acc_has[st]);       /* its pick was not expired by the others' (earlier) data time */
    }
    free_event(&e);
}

static void packet_disorder_still_decides(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    for (int st = 0; st < e.n; st++) {
        qs_det_settings_t s = defaults();
        faults_t f = { FAULTS_NONE }; f.disorder_station = st;
        result_t r; static qs_det_t d;
        run_event(&e, &s, &f, 0, NULL, NULL, &r, &d);
        const qs_decision_status_t *x = NULL;
        int ok = ridgecrest_l2(&r, &x);
        printf("    %s packets 4/5 of every 10 swapped: max level %d", e.id[st], r.max_level);
        if (ok) printf(", stop %.3f s after the first pick", dsec(x->t_ns, x->event_ns));
        printf("\n");
        CHECK(ok);
        if (ok) CHECK(dsec(x->t_ns, x->event_ns) <= 4.5);
    }
    free_event(&e);
}

/* Finding 2, synthetic: station A picks a small arrival (MMI < slow), station B picks a large one
 * 1.0 s later; B's on-site window completes 4.0 s after A's pick. The 2-of-3 vote (A + B) must
 * still stand then: pick life >= vote window + on-site window + margin. */
static uint32_t g_lcg = 12345u;
static float noise1(void) { g_lcg = g_lcg * 1664525u + 1013904223u; return ((float)(g_lcg >> 8) / 16777216.0f - 0.5f); }

static void synth_event(ev_t *e, int n, const double *t_p, const double *amp, double dur_s)
{
    memset(e, 0, sizeof *e);
    e->n = n;
    uint32_t ns = (uint32_t)(dur_s * QS_RATE_HZ);
    for (int i = 0; i < n; i++) {
        qs_qsr_t *q = &e->q[i];
        snprintf(q->net, sizeof q->net, "XX"); snprintf(q->sta, sizeof q->sta, "S%d", i);
        snprintf(e->id[i], sizeof e->id[0], "XX.S%d", i);
        q->rate_hz = QS_RATE_HZ; q->n = ns; q->t0_ns = 1700000000ull * QS_NS_PER_S; q->link_delay_ms = 100;
        q->zne = malloc(sizeof(float) * 3 * ns);
        for (uint32_t j = 0; j < ns; j++) {
            double t = (double)j / QS_RATE_HZ, z = 2e-4 * noise1();
            if (amp[i] > 0 && t >= t_p[i] && t < t_p[i] + 6.0)
                z += amp[i] * sin(12.566370614359172 * (t - t_p[i])) * fmin(1.0, (t - t_p[i]) / 0.3);
            q->zne[3 * j] = (float)z; q->zne[3 * j + 1] = 2e-4f * noise1(); q->zne[3 * j + 2] = 2e-4f * noise1();
        }
    }
}

static void second_picker_carries_the_estimate(void)
{
    /* 2 Hz: Pd ~ amp / (2 pi 2)^2. A: 3e-3 m/s^2 -> ~0.002 cm (MMI ~2.5); B: 0.16 m/s^2 -> ~0.1 cm */
    const double t_p[3] = { 40.0, 41.0, 0 }, amp[3] = { 3e-3, 0.16, 0 };
    ev_t e; synth_event(&e, 3, t_p, amp, 70.0);
    qs_det_settings_t s = defaults();
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    print_result("synthetic A small at 40 s, B large at 41 s", &e, &r);
    CHECK(r.n_trig >= 2 && r.acc_has[0] && r.acc_has[1]);
    CHECK(r.acc_mmi[0] < s.mmi_slow && r.acc_mmi[1] >= s.mmi_stop);
    const qs_decision_status_t *x = NULL;
    CHECK(ridgecrest_l2(&r, &x));
    if (x) {
        double lat = dsec(x->t_ns, x->event_ns);
        printf("    stop %.3f s after A's pick (old pick life 3.5 s would have dropped A), source %s\n", lat, e.id[x->source]);
        CHECK(x->source == 1 && x->mode == QS_DMODE_VOTE && x->n_picks == 2);
        CHECK(lat > 3.5 && lat < 4.5);
    }
    free_event(&e);
}

/* The pre-event CI.LRL pick and the BK.YUBA noise trigger still expire (pick life 6.5 s). */
static void pick_life_still_expires_stray_picks(void)
{
    qs_det_settings_t s = defaults();
    qs_det_t d; qs_det_init(&d, &s, 3);
    CHECK_NEAR((double)(qs_ns_from_s(s.vote_window_s + QS_ONSITE_WINDOW_S + QS_DET_PICK_MARGIN_S)) * 1e-9, 6.5, 1e-6);
    /* a lone pick at A, then nothing: the event closes "no consensus" once A's own data is 6.5 s past it */
    const double t_p[3] = { 40.0, 0, 0 }, amp[3] = { 3e-3, 0, 0 };
    ev_t e; synth_event(&e, 3, t_p, amp, 60.0);
    result_t r; static qs_det_t dd;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &dd);
    CHECK(r.n_end >= 1 && strstr(r.last_end.text, "no consensus") != NULL && r.max_level == 0);
    printf("    lone pick: %s (%.2f s after the pick)\n", r.last_end.text, dsec(r.last_end.t_ns, r.first_trig.t_ns));
    CHECK(dsec(r.last_end.t_ns, r.first_trig.t_ns) > 6.5 && dsec(r.last_end.t_ns, r.first_trig.t_ns) < 7.5);
    free_event(&e);
}

static void apply_settings_rejects_k_above_n(void)
{
    qs_det_t d;
    qs_det_settings_t s = defaults();
    qs_det_init(&d, &s, 3);
    qs_det_settings_t b = s; b.vote_k = 4; b.rev = 3;
    const char *err = NULL;
    CHECK(qs_det_apply_settings(&d, &b, 1, &err) == -1 && err && strstr(err, "vote_k"));
    CHECK(d.cfg.vote_k == 2);
    b.vote_k = 3;
    CHECK(qs_det_apply_settings(&d, &b, 2, &err) == 0 && d.cfg.vote_k == 3);
    qs_det_conf_t c; memset(&c, 0, sizeof c); c.s = s; char msg[128];
    CHECK(qs_det_conf_parse("spike_veto=1\n", &c, msg, sizeof msg) == 0 && c.s.spike_veto == 1);
    c.s = s; CHECK(qs_det_conf_parse("spike_veto=2\n", &c, msg, sizeof msg) == -1);
    CHECK(s.spike_veto == 0 && s.glitch_veto == 1);
    c.s = s; CHECK(qs_det_conf_parse("glitch_veto=0\n", &c, msg, sizeof msg) == 0 && c.s.glitch_veto == 0);
    c.s = s; CHECK(qs_det_conf_parse("glitch_veto=3\n", &c, msg, sizeof msg) == -1);
}

/* Synthetic with up to 2 arrivals per station: kind 0 = 2 Hz burst of amplitude amp and length
 * dur (0.3 s ramp), kind 1 = a one-sample impulse of amp (a glitch). */
typedef struct { double t, amp, dur; int kind; } arr_t;
static void synth2(ev_t *e, int n, const arr_t a[][2], double dur_s)
{
    memset(e, 0, sizeof *e);
    e->n = n;
    uint32_t ns = (uint32_t)(dur_s * QS_RATE_HZ);
    for (int i = 0; i < n; i++) {
        qs_qsr_t *q = &e->q[i];
        snprintf(q->net, sizeof q->net, "XX"); snprintf(q->sta, sizeof q->sta, "S%d", i);
        snprintf(e->id[i], sizeof e->id[0], "XX.S%d", i);
        q->rate_hz = QS_RATE_HZ; q->n = ns; q->t0_ns = 1700000000ull * QS_NS_PER_S; q->link_delay_ms = 100;
        q->zne = malloc(sizeof(float) * 3 * ns);
        for (uint32_t j = 0; j < ns; j++) {
            double t = (double)j / QS_RATE_HZ, z = 2e-4 * noise1();
            for (int k = 0; k < 2; k++) {
                const arr_t *x = &a[i][k];
                if (x->amp <= 0) continue;
                if (x->kind == 1 && j == (uint32_t)(x->t * QS_RATE_HZ)) z += x->amp;
                if (x->kind == 0 && t >= x->t && t < x->t + x->dur)
                    z += x->amp * sin(12.566370614359172 * (t - x->t)) * fmin(1.0, (t - x->t) / 0.3);
            }
            q->zne[3 * j] = (float)z; q->zne[3 * j + 1] = 2e-4f * noise1(); q->zne[3 * j + 2] = 2e-4f * noise1();
        }
    }
}

/* Review round 2 A: a glitch pick at S0 (estimate ~8.7, a stop) and, 4.5 s later, a real two-station
 * cluster S1+S2 of a small quake (MMI ~3, slow). The vote passes on the cluster while S0's pick is
 * still alive; the decision must use the cluster's estimate, not S0's (glitch veto off here, so
 * the cluster rule alone is tested; with the veto on S0 is vetoed as well). */
static void stray_pick_cannot_decide_through_cluster(void)
{
    for (int gv = 0; gv <= 1; gv++) {
        const arr_t a[3][2] = { { { 40.0, 5.0, 0, 1 } }, { { 44.5, 0.02, 6.0, 0 } }, { { 44.6, 0.02, 6.0, 0 } } };
        ev_t e; synth2(&e, 3, a, 70.0);
        qs_det_settings_t s = defaults(); s.glitch_veto = gv;
        result_t r; static qs_det_t d;
        run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
        print_result(gv ? "glitch S0 at 40 s, cluster S1+S2 at 44.5 s (glitch_veto=1)"
                        : "glitch S0 at 40 s, cluster S1+S2 at 44.5 s (glitch_veto=0)", &e, &r);
        CHECK(r.acc_has[0] && r.acc_mmi[0] >= s.mmi_stop);   /* the glitch alone would be a stop */
        CHECK(r.max_level == 1);                             /* the cluster's level (slow), not a stop */
        for (int i = 0; i < r.n_dec && i < MAX_DEC; i++) CHECK(r.dec[i].source != 0 && r.dec[i].est_mmi < 6.0f);
        free_event(&e);
    }
}

/* Review round 2 B: a noise pick at S0 (0.5 s burst at 40 s, de-triggers) and the real P 5 s
 * later at all three stations: S0's real P must become its pick (not be swallowed as flutter). */
static void noise_pick_does_not_swallow_real_p(void)
{
    const arr_t a[3][2] = { { { 40.0, 3e-3, 0.5, 0 }, { 45.0, 0.16, 6.0, 0 } },
                            { { 45.1, 0.16, 6.0, 0 } }, { { 45.2, 0.16, 6.0, 0 } } };
    ev_t e; synth2(&e, 3, a, 75.0);
    qs_det_settings_t s = defaults();
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    print_result("noise pick S0 at 40 s, real P at S0/S1/S2 from 45 s", &e, &r);
    int s0_first = 0, s0_real = 0;
    for (int i = 0; i < r.n_tr; i++) {
        double t = dsec(r.tr[i].t_ns, e.q[0].t0_ns);
        if (r.tr[i].source == 0 && t < 41.0) s0_first = 1;
        if (r.tr[i].source == 0 && t >= 44.9 && t < 46.0) s0_real = 1;
    }
    CHECK(s0_first && s0_real);
    CHECK(r.acc_has[0] && r.acc_mmi[0] >= s.mmi_stop);   /* S0's estimate is from the real P */
    CHECK(r.max_level == 2);
    free_event(&e);
}

static void init_rejects_k_above_n(void)
{
    qs_det_settings_t s = defaults(); s.vote_k = 4; s.mmi_stop = 5.0f; s.rev = 11;
    qs_det_t d; qs_det_init(&d, &s, 3);
    CHECK(d.cfg.vote_k == 2 && d.cfg.mmi_stop == 4.0f);   /* defaults */
    qs_det_msg_t m;
    CHECK(qs_det_pop(&d, &m) && m.type == QS_ST_DETNOTE && m.n.kind == QS_DN_SETTINGS && m.n.a == 0 &&
          strstr(m.n.text, QS_DET_ERR_K_ABOVE_N));
    printf("    init: %s\n", m.n.text);
    qs_det_settings_t one = defaults();
    qs_det_t d1; qs_det_init(&d1, &one, 1);
    CHECK(d1.cfg.vote_k == 1);                            /* defaults capped for a single station */
}

static void onsite_mode_configured_decides_without_vote(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults(); s.mode = QS_CFG_ONSITE;
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
    CHECK(r.n_dec >= 1 && r.max_level == 2);
    if (r.n_dec >= 1) CHECK(r.dec[0].mode == QS_DMODE_ONSITE && r.dec[0].mode_fallback == 0 &&
                            r.dec[0].cfg_mode == QS_CFG_ONSITE);
    free_event(&e);
}

/* Escalation fence on the real event. */
typedef struct { int at_trigger_rc, after_l2_lower_rc, after_l2_same_rc, done_trig, done_dec; } esc_ctx_t;
static void hook_escalate_hero(qs_det_t *d, const qs_det_msg_t *m, void *vctx)
{
    esc_ctx_t *c = vctx;
    if (m->type == QS_ST_TRIGGER && m->t.first && !c->done_trig) {
        c->done_trig = 1;   /* event open, no decision yet */
        c->at_trigger_rc = qs_det_escalate(d, QS_PV_PACK(m->t.event_seq, 2), m->t.t_ns);
    }
    if (m->type == QS_ST_DECISION && m->d.level == 2 && !c->done_dec) {
        c->done_dec = 1;
        c->after_l2_lower_rc = qs_det_escalate(d, QS_PV_PACK(m->d.event_seq, 1), m->d.t_ns);
        c->after_l2_same_rc = qs_det_escalate(d, QS_PV_PACK(0, 2), m->d.t_ns);
    }
}

static void escalate_before_decision_and_lower_ignored(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults();
    esc_ctx_t c; memset(&c, 0, sizeof c);
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, hook_escalate_hero, &c, &r, &d);
    CHECK(c.done_trig && c.at_trigger_rc == QS_ESC_NO_DECISION);
    CHECK(c.done_dec && c.after_l2_lower_rc == QS_ESC_NOT_HIGHER && c.after_l2_same_rc == QS_ESC_NOT_HIGHER);
    CHECK(d.esc_accepted == 0 && d.esc_rejected == 3);
    for (int i = 0; i < r.n_dec && i < MAX_DEC; i++) CHECK(r.dec[i].escalated_by_ai == 0);
    CHECK(r.max_level == 2);      /* the decision itself was neither created nor changed by the AI */
    free_event(&e);
}

/* A level-1 decision (stop threshold raised out of reach) can be escalated 1 -> 2, only for its own
 * event, only to <= 2, only once. */
typedef struct { int range_rc, wrong_rc, ok_rc, again_rc, done; uint32_t seq; } esc1_ctx_t;
static void hook_escalate_l1(qs_det_t *d, const qs_det_msg_t *m, void *vctx)
{
    esc1_ctx_t *c = vctx;
    if (m->type == QS_ST_DECISION && m->d.level == 1 && !c->done) {
        c->done = 1;
        c->seq = m->d.event_seq;
        c->range_rc = qs_det_escalate(d, QS_PV_PACK(c->seq, 3), m->d.t_ns);
        c->wrong_rc = qs_det_escalate(d, QS_PV_PACK(c->seq + 5, 2), m->d.t_ns);
        c->ok_rc = qs_det_escalate(d, QS_PV_PACK(c->seq, 2), m->d.t_ns);
        c->again_rc = qs_det_escalate(d, QS_PV_PACK(c->seq, 2), m->d.t_ns);
    }
}

static void escalate_level1_to_2_accepted_once(void)
{
    ev_t e; REQUIRE_EVENT(RIDGECREST, &e);
    qs_det_settings_t s = defaults(); s.mmi_stop = 12.0f;   /* deterministic layer can only reach 1 */
    esc1_ctx_t c; memset(&c, 0, sizeof c);
    result_t r; static qs_det_t d;
    run_event(&e, &s, &NO_FAULTS, 0, hook_escalate_l1, &c, &r, &d);
    print_result("ridgecrest mmi_stop=12 + escalation", &e, &r);
    CHECK(c.done);
    CHECK(c.range_rc == QS_ESC_RANGE && c.wrong_rc == QS_ESC_WRONG_EVENT);
    CHECK(c.ok_rc == QS_ESC_OK && c.again_rc == QS_ESC_NOT_HIGHER);
    CHECK(r.n_dec == 2 && r.max_level == 2);
    if (r.n_dec == 2) {
        CHECK(r.dec[0].level == 1 && r.dec[0].escalated_by_ai == 0);
        CHECK(r.dec[1].level == 2 && r.dec[1].prev_level == 1 && r.dec[1].mode == QS_DMODE_FORECAST &&
              r.dec[1].escalated_by_ai == 1 && r.dec[1].event_seq == c.seq);
    }
    CHECK(d.esc_accepted == 1 && d.esc_rejected == 3);
    free_event(&e);
}

/* ------------------------------------------------------------------ validation manifest */
typedef struct { char id[72], expected[16], cls[24], site_mode[16]; double t_strong_s, site_mmi; } mf_ev_t;

/* Minimal scan of manifest.json: per "event_id", the next "expected", "class", "site_mode" and
 * "t_strong_ns" (null or ns after t0) before the following "event_id". */
static int str_field(const char *p, const char *end, const char *key, char *out, size_t cap)
{
    char k[40]; snprintf(k, sizeof k, "\"%s\": \"", key);
    const char *q = strstr(p, k);
    if (!q || q > end) return -1;
    q += strlen(k);
    size_t n = 0;
    while (q[n] && q[n] != '"' && n + 1 < cap) n++;
    memcpy(out, q, n); out[n] = 0;
    return 0;
}

static int load_manifest(const char *path, mf_ev_t *ev, int max)
{
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    fseek(f, 0, SEEK_END); long sz = ftell(f); fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)sz + 1);
    if (!buf || fread(buf, 1, (size_t)sz, f) != (size_t)sz) { fclose(f); free(buf); return -1; }
    buf[sz] = 0; fclose(f);
    char *drop = strstr(buf, "\"dropped\"");           /* ignore the dropped list */
    if (drop) *drop = 0;
    int n = 0;
    const char *p = buf;
    while (n < max && (p = strstr(p, "\"event_id\": \"")) != NULL) {
        const char *nx = strstr(p + 1, "\"event_id\": \"");
        const char *end = nx ? nx : p + strlen(p);
        mf_ev_t *e = &ev[n];
        memset(e, 0, sizeof *e);
        if (str_field(p, end, "event_id", e->id, sizeof e->id) == 0 &&
            str_field(p, end, "expected", e->expected, sizeof e->expected) == 0 &&
            str_field(p, end, "class", e->cls, sizeof e->cls) == 0) {
            str_field(p, end, "site_mode", e->site_mode, sizeof e->site_mode);
            const char *sm = strstr(p, "\"site_mmi\": ");
            e->site_mmi = (sm && sm < end) ? atof(sm + 12) : -9;
            const char *t = strstr(p, "\"t_strong_ns\": ");
            e->t_strong_s = -1;
            if (t && t < end && t[15] != 'n') e->t_strong_s = atof(t + 15) * 1e-9;
            n++;
        }
        p = end;
    }
    free(buf);
    return n;
}

static int cmp_dbl(const void *a, const void *b)
{
    double x = *(const double *)a, y = *(const double *)b;
    return x < y ? -1 : x > y;
}

/* One pass over a manifest. set = "" (validation, out/manifest.json) or "train" (out/train/). */
typedef struct {
    int tp, fn, fp, tn, slow_no_stop, missing, n_ev;
    int tab[4][3];
    int n_loc; double loc_pd[256], loc_site[256];   /* local events with a pick: largest Pd, site MMI */
    double bias_median;
    char fn_ids[2048];                              /* ids of the missed stops */
} vstats_t;

static double median_of(double *v, int n)
{
    if (n <= 0) return NAN;
    qsort(v, (size_t)n, sizeof v[0], cmp_dbl);
    return (n & 1) ? v[n / 2] : 0.5 * (v[n / 2 - 1] + v[n / 2]);
}

/* median over the set of (on-site MMI of the largest Pd with offset c) - site MMI */
static double residual_median(const vstats_t *v, float c)
{
    double r[256];
    for (int i = 0; i < v->n_loc; i++) r[i] = qs_det_onsite_mmi_offset((float)v->loc_pd[i], c) - v->loc_site[i];
    return median_of(r, v->n_loc);
}

static int run_set(const char *set, int mode, int verbose, vstats_t *v)
{
    memset(v, 0, sizeof *v);
    if (!g_corpus) { printf("  SKIP: no corpus dir given\n"); return -1; }
    static mf_ev_t mf[256];
    char path[1024];
    snprintf(path, sizeof path, "%s%s%s/manifest.json", g_corpus, *set ? "/" : "", set);
    int n = load_manifest(path, mf, 256);
    if (n <= 0) { printf("  SKIP: %s missing\n", path); return -1; }
    static const char *cls[] = { "local_stop", "local_no_stop", "teleseism", "glitch" };
    int tab_ep[3] = { 0 }, tab_fx[3] = { 0 };
    double lat[256], warn[256], bias[256]; int nlat = 0, nwarn = 0, nbias = 0;
    printf("  set=%s mode=%s spike_veto=%s offset=%s%s\n", *set ? set : "validation",
           mode == QS_CFG_DENSE ? "dense (k=2 of 3)" : "onsite (sparse)",
           g_veto < 0 ? "settings" : g_veto ? "1" : "0", isnan(g_offset) ? "QS_DET_PGV_LOG10_CA" : "override",
           verbose ? "" : ": only misses and teleseism/glitch decisions listed");
    printf("  %-26s %-14s %-8s site_mmi max_est got  est_mmi  lat_s  mode   detail\n", "event", "class", "expected");
    for (int i = 0; i < n; i++) {
        ev_t e;
        if (open_event(mf[i].id, &e) != 0) { v->missing++; continue; }
        v->n_ev++;
        qs_det_settings_t s = defaults(); s.mode = mode;
        result_t r; static qs_det_t d;
        run_event(&e, &s, &NO_FAULTS, 0, NULL, NULL, &r, &d);
        int c = 0;
        for (; c < 4; c++) if (!strcmp(mf[i].cls, cls[c])) break;
        int got = r.max_level;
        if (c < 4) v->tab[c][got]++;
        if (c == 0 && !strcmp(mf[i].site_mode, "epicentral")) tab_ep[got]++;
        if (c == 0 && strcmp(mf[i].site_mode, "epicentral")) tab_fx[got]++;
        int exp_stop = !strcmp(mf[i].expected, "stop");
        if (exp_stop && got == 2) v->tp++;
        else if (exp_stop) {
            v->fn++;
            size_t l = strlen(v->fn_ids);
            snprintf(v->fn_ids + l, sizeof v->fn_ids - l, "%s%s", l ? " " : "", mf[i].id);
        }
        else if (got == 2) v->fp++;
        else { v->tn++; if (got == 1) v->slow_no_stop++; }
        double l = -1; float mmi = 0; const char *mstr = "-";
        const qs_decision_status_t *first2 = NULL;
        for (int k = 0; k < r.n_dec && k < MAX_DEC; k++) if (r.dec[k].level == 2) { first2 = &r.dec[k]; break; }
        const qs_decision_status_t *x = first2 ? first2 : (r.n_dec ? &r.dec[0] : NULL);
        if (x) {
            l = dsec(x->t_ns, x->event_ns); mmi = x->est_mmi;
            mstr = x->mode == QS_DMODE_VOTE ? "vote" : x->mode == QS_DMODE_ONSITE ? "onsite" : "fcst";
        }
        if (first2 && exp_stop) {
            lat[nlat++] = l;
            if (mf[i].t_strong_s >= 0) warn[nwarn++] = mf[i].t_strong_s - dsec(first2->t_ns, e.q[0].t0_ns);
        }
        int wrong = exp_stop ? got != 2 : got == 2;
        float mx = -9, mpd = 0; int has = 0;
        for (int k = 0; k < e.n; k++)
            if (r.acc_has[k] && (!has || r.acc_mmi[k] > mx)) { mx = r.acc_mmi[k]; mpd = r.acc_pd[k]; has = 1; }
        if (has && mf[i].site_mmi > -9 && c < 2) {
            bias[nbias++] = mx - mf[i].site_mmi;
            if (v->n_loc < 256) { v->loc_pd[v->n_loc] = mpd; v->loc_site[v->n_loc] = mf[i].site_mmi; v->n_loc++; }
        }
        char mxs[16]; if (has) snprintf(mxs, sizeof mxs, "%5.2f", (double)mx); else snprintf(mxs, sizeof mxs, "    -");
        if (verbose || wrong || (c >= 2 && got > 0))
            printf("  %-26s %-14s %-8s %6.2f  %s    %d    %5.2f  %6.2f  %-6s %s%s\n", mf[i].id, mf[i].cls, mf[i].expected,
                   mf[i].site_mmi, mxs, got, (double)mmi, l, mstr, wrong ? "MISS " : "", r.n_trig ? "" : "(no trigger)");
        if (verbose && (wrong || (c >= 2 && got > 0))) print_result(mf[i].id, &e, &r);
        if (getenv("QS_TEST_IMP"))
            for (int k = 0; k < e.n; k++)
                if (r.imp_has[k]) printf("    IMP %s %s %s %s nhalf_min=%d top5_max=%.3f est_max=%.2f\n", *set ? set : "val",
                                         mf[i].cls, mf[i].id, e.id[k], r.imp_nhalf_min[k], (double)r.imp_top5_max[k],
                                         (double)r.imp_mmi[k]);
        free_event(&e);
    }
    printf("\n  confusion (rows = class, columns = got level 0 / 1 slow / 2 stop):\n");
    for (int c = 0; c < 4; c++) printf("    %-14s %4d %4d %4d\n", cls[c], v->tab[c][0], v->tab[c][1], v->tab[c][2]);
    printf("      local_stop fixed site     %4d %4d %4d\n", tab_fx[0], tab_fx[1], tab_fx[2]);
    printf("      local_stop epicentral     %4d %4d %4d\n", tab_ep[0], tab_ep[1], tab_ep[2]);
    printf("  stop vs no_stop: TP=%d FN=%d FP=%d TN=%d (of which slow=%d); events missing on disk: %d\n",
           v->tp, v->fn, v->fp, v->tn, v->slow_no_stop, v->missing);
    if (v->fn) printf("  missed stops: %s\n", v->fn_ids);
    if (nlat) {
        qsort(lat, (size_t)nlat, sizeof lat[0], cmp_dbl);
        printf("  t_decision(level 2) - first trigger over %d true stops: min %.2f  median %.2f  max %.2f s\n",
               nlat, lat[0], lat[nlat / 2], lat[nlat - 1]);
    }
    if (nwarn) {
        qsort(warn, (size_t)nwarn, sizeof warn[0], cmp_dbl);
        printf("  warning time t_strong - t_decision over %d stops: min %.2f  median %.2f  max %.2f s\n",
               nwarn, warn[0], warn[nwarn / 2], warn[nwarn - 1]);
    }
    if (nbias) {
        double sum = 0; for (int k = 0; k < nbias; k++) sum += bias[k];
        v->bias_median = median_of(bias, nbias);
        printf("  local events, largest on-site estimate - labelled site MMI (PGA-based) over %d events with a pick:"
               " min %+.2f  median %+.2f  mean %+.2f  max %+.2f\n", nbias, bias[0], v->bias_median, sum / nbias, bias[nbias - 1]);
    }
    return 0;
}

static void validation_confusion_table(void)
{
    vstats_t v;
    if (run_set("", QS_CFG_DENSE, 1, &v) != 0) return;
    CHECK(v.tab[2][2] == 0);    /* Review Focus 3: no teleseism stops */
    CHECK(v.tab[3][2] == 0);    /* no glitch stops in dense mode */
}

/* The same set with mode=onsite (sparse: every single healthy station decides on its own). */
static void validation_onsite_mode_table(void)
{
    vstats_t v;
    if (run_set("", QS_CFG_ONSITE, 0, &v) != 0) return;
    if (v.tab[2][2] || v.tab[3][2]) { g_known++; printf("  KNOWN DISCREPANCY onsite mode: teleseism/glitch stops (see table)\n"); }
}

/* Finding 6 (re-ruled): the glitch veto (impulse-duration test, settings glitch_veto, default 1)
 * against glitch_veto=0, on validation + train, dense and on-site. Acceptance: no spike-fixture
 * stop in either mode with the veto, and ZERO false negatives added in any set/mode. The rejected
 * flag-based spike veto (spike_veto=1, default 0) is measured alongside for the record. */
static void glitch_veto_acceptance(void)
{
    if (!g_corpus) { printf("  SKIP: no corpus dir given\n"); return; }
    static const struct { const char *set; int mode; } runs[] = {
        { "", QS_CFG_DENSE }, { "", QS_CFG_ONSITE }, { "train", QS_CFG_DENSE }, { "train", QS_CFG_ONSITE } };
    int saved_g = g_glitch, saved_v = g_veto;
    for (size_t k = 0; k < sizeof runs / sizeof runs[0]; k++) {
        static vstats_t off, on, flag;
        const char *nm = *runs[k].set ? runs[k].set : "validation";
        const char *md = runs[k].mode == QS_CFG_DENSE ? "dense" : "onsite";
        g_veto = 0;
        g_glitch = 0; if (run_set(runs[k].set, runs[k].mode, 0, &off) != 0) continue;
        g_glitch = 1; if (run_set(runs[k].set, runs[k].mode, 0, &on) != 0) continue;
        g_glitch = 0; g_veto = 1; run_set(runs[k].set, runs[k].mode, 0, &flag);
        printf("  GLITCH VETO %s %s: off TP=%d FN=%d FP=%d glitch_stops=%d | on TP=%d FN=%d FP=%d glitch_stops=%d"
               " | FN added %d\n", nm, md, off.tp, off.fn, off.fp, off.tab[3][2], on.tp, on.fn, on.fp, on.tab[3][2],
               on.fn - off.fn);
        printf("  (rejected) SPIKE-FLAG VETO %s %s: TP=%d FN=%d FP=%d glitch_stops=%d | FN added %d\n", nm, md,
               flag.tp, flag.fn, flag.fp, flag.tab[3][2], flag.fn - off.fn);
        CHECK(on.fn == off.fn && on.tp == off.tp);   /* zero added false negatives */
        CHECK(on.tab[3][2] == 0);                    /* no glitch-fixture stop */
    }
    g_glitch = saved_g; g_veto = saved_v;
}

/* Ruling 7: ONE California correction of the Wu & Kanamori (2005, Taiwan) Pd -> PGV relation, a
 * constant offset c on log10 PGV, fitted on the TRAINING set only (corpus/out/train, held out from
 * validation) so that the median residual (largest on-site MMI of the event - labelled site MMI)
 * is zero. The residuals come from a run with c = 0 (the largest Pd of an event is the same for
 * every c: the estimate is monotonic in Pd), solved by bisection; then the train set is re-run
 * with c to report the median after. Fails if QS_DET_PGV_LOG10_CA drifts from the refit. */
static void fit_regional_correction_on_train(void)
{
    if (!g_corpus) { printf("  SKIP: no corpus dir given\n"); return; }
    static vstats_t v;
    float saved = g_offset;
    g_offset = 0.0f;
    int rc = run_set("train", QS_CFG_DENSE, 0, &v);
    g_offset = saved;
    if (rc != 0) return;
    double before = residual_median(&v, 0.0f);
    float lo = -2.0f, hi = 2.0f;
    for (int it = 0; it < 60; it++) {
        float mid = 0.5f * (lo + hi);
        if (residual_median(&v, mid) > 0.0) hi = mid; else lo = mid;
    }
    float c = 0.5f * (lo + hi);
    printf("  FIT train: n=%d local events with a pick (of %d run), median residual before %+.3f MMI"
           " -> c = %+.4f log10(PGV) -> median after %+.3f MMI (same picks)\n",
           v.n_loc, v.n_ev, before, (double)c, residual_median(&v, c));
    static vstats_t v2;
    g_offset = c;
    run_set("train", QS_CFG_DENSE, 0, &v2);
    g_offset = saved;
    printf("  FIT train re-run with c: median residual %+.3f MMI over %d events\n", v2.bias_median, v2.n_loc);
    printf("  QS_DET_PGV_LOG10_CA in the core = %+.4f (%s)\n", (double)QS_DET_PGV_LOG10_CA, QS_DET_PGV_LOG10_CA_FIT);
    CHECK(v.n_loc >= 30);
    CHECK(fabs((double)c - (double)QS_DET_PGV_LOG10_CA) <= 0.005);
}

/* settings.conf is read through qs_det_conf_read(): a regular, singly-linked file only (no symlink,
 * directory, FIFO or hard link the service uid could plant in run/), opened without blocking */
static void conf_read_regular_files_only(void)
{
    char dir[] = "/tmp/qs_conf_XXXXXX";
    CHECK(mkdtemp(dir) != NULL);
    char reg[96], lnk[96], sub[96], fifo[96], big[96], hard[96], buf[256], err[160];
    snprintf(reg, sizeof reg, "%s/settings.conf", dir);
    snprintf(lnk, sizeof lnk, "%s/link.conf", dir);
    snprintf(sub, sizeof sub, "%s/dir.conf", dir);
    snprintf(fifo, sizeof fifo, "%s/fifo.conf", dir);
    snprintf(big, sizeof big, "%s/big.conf", dir);
    snprintf(hard, sizeof hard, "%s/hard.conf", dir);
    FILE *f = fopen(reg, "w");
    fputs("vote_k=3\n", f);
    fclose(f);
    CHECK(qs_det_conf_read(reg, buf, sizeof buf, err, sizeof err) == 9 && !strcmp(buf, "vote_k=3\n"));
    CHECK(symlink(reg, lnk) == 0);
    CHECK(qs_det_conf_read(lnk, buf, sizeof buf, err, sizeof err) == -1 && strstr(err, lnk));
    CHECK(mkdir(sub, 0700) == 0);
    CHECK(qs_det_conf_read(sub, buf, sizeof buf, err, sizeof err) == -1 && strstr(err, "regular"));
    CHECK(mkfifo(fifo, 0600) == 0);
    CHECK(qs_det_conf_read(fifo, buf, sizeof buf, err, sizeof err) == -1 && strstr(err, "regular"));   /* no hang */
    f = fopen(big, "w");
    for (int i = 0; i < 300; i++) fputc('#', f);
    fclose(f);
    CHECK(qs_det_conf_read(big, buf, sizeof buf, err, sizeof err) == -1 && strstr(err, "larger"));
    CHECK(link(reg, hard) == 0);
    CHECK(qs_det_conf_read(reg, buf, sizeof buf, err, sizeof err) == -1 && strstr(err, "link"));
    CHECK(qs_det_conf_read("/nonexistent/settings.conf", buf, sizeof buf, err, sizeof err) == -1);
    unlink(hard); unlink(big); unlink(fifo); rmdir(sub); unlink(lnk); unlink(reg); rmdir(dir);
}

int main(int argc, char **argv)
{
    g_corpus = argc > 1 ? argv[1] : NULL;
    if (getenv("QS_TEST_VETO") && *getenv("QS_TEST_VETO")) g_veto = atoi(getenv("QS_TEST_VETO"));
    if (!g_corpus) printf("no corpus dir given: corpus-dependent tests SKIP\n");
    TH_RUN(intensity_wu_kanamori_worden);
    TH_RUN(settings_validate_and_parse);
    TH_RUN(apply_settings_keeps_old_on_error);
    TH_RUN(escalate_without_event_ignored);
    TH_RUN(health_mask_hold_and_stale);
    TH_RUN(ridgecrest_stops_within_budget);
    TH_RUN(napa_no_stop_at_oakland);
    TH_RUN(teleseism_no_decision);
    TH_RUN(dense_fallback_flat_and_stale_still_decides);
    TH_RUN(drill_flatline_second_station_same_decision);
    TH_RUN(skewed_clock_station_does_not_blind);
    TH_RUN(late_station_keeps_its_pick);
    TH_RUN(packet_disorder_still_decides);
    TH_RUN(second_picker_carries_the_estimate);
    TH_RUN(pick_life_still_expires_stray_picks);
    TH_RUN(apply_settings_rejects_k_above_n);
    TH_RUN(stray_pick_cannot_decide_through_cluster);
    TH_RUN(noise_pick_does_not_swallow_real_p);
    TH_RUN(init_rejects_k_above_n);
    TH_RUN(onsite_mode_configured_decides_without_vote);
    TH_RUN(escalate_before_decision_and_lower_ignored);
    TH_RUN(escalate_level1_to_2_accepted_once);
    TH_RUN(fit_regional_correction_on_train);
    TH_RUN(validation_confusion_table);
    TH_RUN(validation_onsite_mode_table);
    TH_RUN(glitch_veto_acceptance);
    TH_RUN(conf_read_regular_files_only);
    if (g_known) printf("%d KNOWN DISCREPANCIES (reported in task-4-report.md, not counted as failures)\n", g_known);
    TH_DONE();
}
