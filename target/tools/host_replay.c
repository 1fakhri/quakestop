/* host_replay: replay one corpus recording through the real detector core on the host (no QNX).
 *
 *   host_replay <corpus record dir> [settings.conf]
 *
 * Loads every .qsr file of the directory (sorted by file name: the replayer's and station_rm's station order) and
 * the record's event.conf (origin_ns, for times relative to the origin). Settings: the given
 * settings.conf (the detector's format, read with qs_det_conf_parse), else the detector's compiled
 * defaults (= target/conf/settings.conf). vote_k is capped at the station count, as the supervisor's
 * one-station sites are configured. The delivery is the replayer's: 100 ms packets at sample time
 * plus each record's link delay, in arrival order across stations; station_rm's health flags
 * (qs_health_update) on every packet; a QS_PC_TICK every 100 ms of record time; then 40 s of quiet
 * ticks so the last event closes. The same loop as detector/tests/test_detector.c run_event, without
 * its fault injection.
 *
 * Prints the stations, the settings in force, every trigger (station, time after the origin, STA/LTA
 * ratio, whether it opened an event), every decision (level, mode, estimated MMI and the station that
 * set it, time after the origin and after the event's first trigger), every event end, and a summary
 * line. Exit 0, or 1 (unreadable record or settings). Host only: `make HOST=1 host_replay`. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "qs_proto.h"
#include "qs_time.h"
#include "qs_dsp.h"
#include "detector_core.h"
#include "qs_corpus.h"

static double rel_s(uint64_t t, uint64_t ref) { return (double)(int64_t)(t - ref) * 1e-9; }

static const char *dmode(int m) { return m == QS_DMODE_VOTE ? "vote" : m == QS_DMODE_ONSITE ? "onsite" : "forecast"; }

/* origin_ns= from <dir>/event.conf (ns after the first sample), or -1 */
static long long read_origin(const char *dir)
{
    char path[1024], line[256];
    snprintf(path, sizeof path, "%s/event.conf", dir);
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    long long v = -1;
    while (fgets(line, sizeof line, f))
        if (!strncmp(line, "origin_ns=", 10) && strncmp(line + 10, "none", 4)) v = atoll(line + 10);
    fclose(f);
    return v;
}

typedef struct { int n_dec, max_level, n_trig, n_end; } summary_t;

static void drain(qs_det_t *d, const ev_t *e, uint64_t origin, summary_t *sum)
{
    qs_det_msg_t m;
    while (qs_det_pop(d, &m)) {
        if (m.type == QS_ST_TRIGGER) {
            sum->n_trig++;
            printf("trigger  %-9s origin%+8.3f s  ratio %4.1f  event %u%s\n", e->id[m.t.source], rel_s(m.t.t_ns, origin),
                   (double)m.t.ratio, m.t.event_seq, m.t.first ? "  (opens the event)" : "");
        } else if (m.type == QS_ST_DECISION) {
            sum->n_dec++;
            if (m.d.level > sum->max_level) sum->max_level = m.d.level;
            printf("decision level %d (%s) mode %s%s  est MMI %.2f from %s  origin%+8.3f s  (%.3f s after the event's first "
                   "trigger)  vote %u of %u, picks %u\n",
                   m.d.level, m.d.level == 2 ? "stop" : m.d.level == 1 ? "slow" : "none", dmode(m.d.mode),
                   m.d.mode_fallback ? " (dense fallback)" : "", (double)m.d.est_mmi, e->id[m.d.source],
                   rel_s(m.d.t_ns, origin), rel_s(m.d.t_ns, m.d.event_ns), m.d.vote_k, m.d.vote_n, m.d.n_picks);
        } else if (m.type == QS_ST_DETNOTE && m.n.kind == QS_DN_EVENT_END) {
            sum->n_end++;
            printf("event    %u closed at level %d  origin%+8.3f s\n", m.n.event_seq, (int)m.n.a, rel_s(m.n.t_ns, origin));
        }
    }
}

int main(int argc, char **argv)
{
    if (argc < 2 || argc > 3) {
        fprintf(stderr, "usage: host_replay <corpus record dir> [settings.conf]\n");
        return 1;
    }
    (void)qs_corpus_open;                                 /* qs_corpus.h's other helpers: not needed here */
    (void)load_manifest;
    static ev_t e;
    if (load_event(argv[1], &e) != 0 || e.n < 1) { fprintf(stderr, "host_replay: no readable .qsr in %s\n", argv[1]); return 1; }
    qs_det_conf_t conf;
    memset(&conf, 0, sizeof conf);
    qs_det_settings_default(&conf.s);
    const char *src = "compiled defaults (target/conf/settings.conf)";
    if (argc == 3) {
        static char text[16384];
        FILE *f = fopen(argv[2], "r");
        if (!f) { fprintf(stderr, "host_replay: %s: cannot open\n", argv[2]); return 1; }
        size_t n = fread(text, 1, sizeof text - 1, f);
        fclose(f);
        text[n] = 0;
        char err[160];
        const char *verr = NULL;
        if (qs_det_conf_parse(text, &conf, err, sizeof err) != 0 || qs_det_settings_validate(&conf.s, &verr) != 0) {
            fprintf(stderr, "host_replay: %s: %s\n", argv[2], verr ? verr : err);
            return 1;
        }
        src = argv[2];
    }
    qs_det_settings_t s = conf.s;
    if (s.vote_k > e.n) s.vote_k = e.n;
    static qs_det_t d;
    qs_det_init(&d, &s, e.n);

    uint64_t t0 = e.q[0].t0_ns;
    long long on = read_origin(argv[1]);
    uint64_t origin = t0 + (uint64_t)(on > 0 ? on : 0);
    printf("record   %s: %d station(s); times are %s\n", argv[1], e.n,
           on >= 0 ? "seconds after the origin (event.conf origin_ns)" : "seconds after the first sample (no origin_ns)");
    for (int i = 0; i < e.n; i++)
        printf("station  %d %-9s %u samples (%.1f s), link delay %u ms\n", i, e.id[i], e.q[i].n,
               e.q[i].n / (double)QS_RATE_HZ, e.q[i].link_delay_ms);
    printf("settings %s: mode %s, vote_k %d of %d within %.1f s, trig %.1f / detrig %.1f, mmi_slow %.1f, mmi_stop %.1f\n",
           src, s.mode == QS_CFG_DENSE ? "dense" : "onsite (sparse)", s.vote_k, e.n, (double)s.vote_window_s,
           (double)s.trig_ratio, (double)s.detrig_ratio, (double)s.mmi_slow, (double)s.mmi_stop);

    summary_t sum = { 0, 0, 0, 0 };
    qs_health_t h[QS_DET_MAX_ST];
    uint32_t next[QS_DET_MAX_ST], npk[QS_DET_MAX_ST];
    for (int i = 0; i < e.n; i++) {
        qs_health_init(&h[i]);
        next[i] = 0;
        npk[i] = (e.q[i].n + QS_PKT_MAX - 1) / QS_PKT_MAX;
    }
    uint64_t next_tick = t0;
    for (;;) {
        int best = -1;
        uint64_t best_arr = 0;
        for (int i = 0; i < e.n; i++) {                   /* the earliest arrival across stations */
            if (next[i] >= npk[i]) continue;
            uint64_t org = e.q[i].t0_ns + (uint64_t)next[i] * QS_PKT_MAX * (QS_NS_PER_S / QS_RATE_HZ);
            uint64_t arr = org + (uint64_t)e.q[i].link_delay_ms * 1000000ull;
            if (best < 0 || arr < best_arr) { best = i; best_arr = arr; }
        }
        if (best < 0) break;
        while (next_tick <= best_arr) {                   /* the replayer's 100 ms QS_PC_TICK */
            qs_det_tick(&d, next_tick, next_tick);
            drain(&d, &e, origin, &sum);
            next_tick += 100000000ull;
        }
        const qs_qsr_t *q = &e.q[best];
        uint32_t k = next[best]++;
        qs_pkt_t p;
        memset(&p, 0, sizeof p);
        p.seq = k;
        uint32_t i0 = k * QS_PKT_MAX, n = q->n - i0;
        if (n > QS_PKT_MAX) n = QS_PKT_MAX;
        p.n = (uint16_t)n;
        p.t_origin_ns = q->t0_ns + (uint64_t)i0 * (QS_NS_PER_S / QS_RATE_HZ);
        p.t_arrival_ns = best_arr;
        int nan = 0;
        for (uint32_t j = 0; j < n; j++) {
            const float *x = &q->zne[3 * (size_t)(i0 + j)];
            if (x[0] != x[0] || x[1] != x[1] || x[2] != x[2]) nan = 1;
            p.z[j] = x[0]; p.n_[j] = x[1]; p.e[j] = x[2];
        }
        if (nan) continue;                                /* the replayer does not write a NaN packet */
        p.flags = qs_health_update(&h[best], &p, best_arr);   /* station_rm */
        qs_det_packet(&d, best, &p, best_arr, best_arr);
        drain(&d, &e, origin, &sum);
    }
    for (int t = 0; t < 400; t++) {                       /* 40 s of quiet: the last event closes */
        qs_det_tick(&d, next_tick, next_tick);
        drain(&d, &e, origin, &sum);
        next_tick += 100000000ull;
    }
    printf("summary  triggers %d, decisions %d, max level %d (%s), events closed %d\n", sum.n_trig, sum.n_dec, sum.max_level,
           sum.max_level == 2 ? "stop" : sum.max_level == 1 ? "slow" : "no decision", sum.n_end);
    free_event(&e);
    return 0;
}
