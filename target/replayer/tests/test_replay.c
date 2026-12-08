/* Host tests for the .qsr reader and the replay schedule.
 * Optional argv[1]: a real corpus .qsr to load (skipped when absent). */
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include "tharness.h"
#include "qs_time.h"
#include "qs_dsp.h"
#include "qsr.h"
#include "schedule.h"

#define MS 1000000ull

static void put16(unsigned char *p, uint16_t v) { p[0] = (unsigned char)v; p[1] = (unsigned char)(v >> 8); }
static void put32(unsigned char *p, uint32_t v) { for (int i = 0; i < 4; i++) p[i] = (unsigned char)(v >> (8 * i)); }
static void put64(unsigned char *p, uint64_t v) { for (int i = 0; i < 8; i++) p[i] = (unsigned char)(v >> (8 * i)); }

/* Build a .qsr image: n samples, Z = i, N = -i, E = 0.5 i (float32 LE); NaN at gap_at (if >= 0). */
static unsigned char *mk_qsr(const char *net, const char *sta, uint16_t rate, uint32_t n,
                             uint64_t t0, uint32_t delay, long gap_at, size_t *len)
{
    size_t sz = QS_QSR_HDR_SIZE + (size_t)n * 12;
    unsigned char *b = calloc(1, sz);
    memcpy(b, "QSR1", 4);
    strncpy((char *)b + 4, net, 8);
    strncpy((char *)b + 12, sta, 8);
    put16(b + 20, rate); put32(b + 22, n); put64(b + 26, t0); put32(b + 34, delay);
    for (uint32_t i = 0; i < n; i++) {
        float v[3] = { (float)i, -(float)i, 0.5f * (float)i };
        if ((long)i == gap_at) v[0] = v[1] = v[2] = NAN;
        for (int c = 0; c < 3; c++) {
            uint32_t u; memcpy(&u, &v[c], 4);
            put32(b + QS_QSR_HDR_SIZE + (size_t)i * 12 + (size_t)c * 4, u);
        }
    }
    *len = sz;
    return b;
}

static void parse_header_and_samples(void)
{
    size_t len; const char *err = NULL; qs_qsr_t q;
    unsigned char *b = mk_qsr("CI", "LRL", 100, 250, 1562462400000000000ull, 38, -1, &len);
    CHECK(qs_qsr_parse(b, len, &q, &err) == 0);
    CHECK(strcmp(q.net, "CI") == 0 && strcmp(q.sta, "LRL") == 0);
    CHECK(q.rate_hz == 100 && q.n == 250 && q.link_delay_ms == 38);
    CHECK(q.t0_ns == 1562462400000000000ull);
    CHECK(q.zne != NULL);
    CHECK(q.zne[3 * 7 + 0] == 7.0f && q.zne[3 * 7 + 1] == -7.0f && q.zne[3 * 7 + 2] == 3.5f);
    qs_qsr_free(&q);
    CHECK(q.zne == NULL);
    free(b);
}

static void parse_rejects_bad_input(void)
{
    size_t len; const char *err; qs_qsr_t q;
    unsigned char *b = mk_qsr("CI", "LRL", 100, 20, 0, 10, -1, &len);
    err = NULL; CHECK(qs_qsr_parse(b, 10, &q, &err) == -1 && err && q.zne == NULL);  /* short header */
    err = NULL; CHECK(qs_qsr_parse(b, len - 1, &q, &err) == -1 && err);            /* truncated data */
    unsigned char *big = calloc(1, len + 12); memcpy(big, b, len);
    err = NULL; CHECK(qs_qsr_parse(big, len + 12, &q, &err) == -1 && err);         /* trailing bytes */
    free(big);
    b[0] = 'X'; err = NULL; CHECK(qs_qsr_parse(b, len, &q, &err) == -1 && err);    /* bad magic */
    free(b);
    b = mk_qsr("CI", "LRL", 50, 20, 0, 10, -1, &len);
    err = NULL; CHECK(qs_qsr_parse(b, len, &q, &err) == -1 && err);                /* rate != 100 */
    free(b);
    b = mk_qsr("CI", "../x", 100, 20, 0, 10, -1, &len);
    err = NULL; CHECK(qs_qsr_parse(b, len, &q, &err) == -1 && err);                /* unsafe station */
    free(b);
    b = mk_qsr("", "LRL", 100, 20, 0, 10, -1, &len);
    err = NULL; CHECK(qs_qsr_parse(b, len, &q, &err) == -1 && err);                /* empty net */
    free(b);
    b = mk_qsr("CI", "LRL", 100, 0, 0, 10, -1, &len);
    err = NULL; CHECK(qs_qsr_parse(b, len, &q, &err) == -1 && err);                /* no samples */
    free(b);
}

static void thirty_seconds_is_300_packets(void)
{
    size_t len; const char *err; qs_qsr_t q;
    unsigned char *b = mk_qsr("CI", "SRT", 100, 15000, 0, 120, -1, &len);
    CHECK(qs_qsr_parse(b, len, &q, &err) == 0);
    CHECK(qs_sched_npkts(&q, 30.0) == 300);
    CHECK(qs_sched_npkts(&q, 0.0) == 1500);       /* whole record */
    CHECK(qs_sched_npkts(&q, 1000.0) == 1500);    /* capped at the record */
    CHECK(qs_sched_npkts(&q, 0.05) == 1);         /* 5 samples -> one short packet */
    qs_qsr_free(&q); free(b);
    b = mk_qsr("CI", "SRT", 100, 1005, 0, 120, -1, &len);
    CHECK(qs_qsr_parse(b, len, &q, &err) == 0);
    CHECK(qs_sched_npkts(&q, 0.0) == 101);
    qs_pkt_t p; uint64_t due;
    CHECK(qs_sched_packet(&q, 100, 101, 0, 1.0, &p, &due) == 1 && p.n == 5);   /* short tail */
    CHECK(qs_sched_packet(&q, 101, 101, 0, 1.0, &p, &due) == -1);
    qs_qsr_free(&q); free(b);
}

static void arrival_schedule_is_origin_plus_link_delay(void)
{
    size_t len; const char *err; qs_qsr_t q;
    unsigned char *b = mk_qsr("CI", "WBM", 100, 3000, 0, 38, -1, &len);
    CHECK(qs_qsr_parse(b, len, &q, &err) == 0);
    uint64_t w0 = 1700000000ull * QS_NS_PER_S;
    uint32_t np = qs_sched_npkts(&q, 30.0);
    int ok = 1;
    for (uint32_t k = 0; k < np; k++) {
        qs_pkt_t p; uint64_t due;
        if (qs_sched_packet(&q, k, np, w0, 1.0, &p, &due) != 1) { ok = 0; break; }
        if (p.seq != k || p.n != QS_PKT_MAX) ok = 0;
        if (p.t_origin_ns != w0 + (uint64_t)k * 100 * MS) ok = 0;
        if (due != p.t_origin_ns + 38 * MS) ok = 0;
        if (p.t_arrival_ns != 0 || p.flags != 0) ok = 0;
        if (p.z[0] != (float)(10 * k) || p.n_[9] != -(float)(10 * k + 9) || p.e[1] != 0.5f * (float)(10 * k + 1)) ok = 0;
    }
    CHECK(ok);
    /* speed 2: uniform time-lapse */
    qs_pkt_t p; uint64_t due;
    CHECK(qs_sched_packet(&q, 10, np, w0, 2.0, &p, &due) == 1);
    CHECK(p.t_origin_ns == w0 + 500 * MS);
    CHECK(due == p.t_origin_ns + 19 * MS);
    CHECK(qs_sched_offset_ns(100, 1.0) == QS_NS_PER_S);
    CHECK(qs_sched_link_ns(&q, 1.0) == 38 * MS);
    qs_qsr_free(&q); free(b);
}

/* A NaN sample: that packet is skipped, its seq consumed, the next one raises QS_H_GAP. */
static void nan_gap_skips_packet_and_flags_gap(void)
{
    size_t len; const char *err; qs_qsr_t q;
    unsigned char *b = mk_qsr("NC", "CMC", 100, 400, 0, 20, 123, &len);   /* sample 123 -> packet 12 */
    CHECK(qs_qsr_parse(b, len, &q, &err) == 0);
    uint64_t w0 = 1700000000ull * QS_NS_PER_S;
    uint32_t np = qs_sched_npkts(&q, 0.0);
    qs_health_t h; qs_health_init(&h);
    int delivered = 0, skipped = 0, gap_at = -1;
    for (uint32_t k = 0; k < np; k++) {
        qs_pkt_t p; uint64_t due;
        int r = qs_sched_packet(&q, k, np, w0, 1.0, &p, &due);
        if (r == 0) { skipped++; CHECK(k == 12); continue; }
        CHECK(r == 1);
        delivered++;
        p.t_arrival_ns = due;
        uint16_t f = qs_health_update(&h, &p, due);
        if (f & QS_H_GAP) { CHECK(gap_at < 0); gap_at = (int)p.seq; }
    }
    CHECK(skipped == 1 && delivered == 39);
    CHECK(gap_at == 13);
    qs_qsr_free(&q); free(b);
}

static const char *real_path;
static void load_real_corpus_file(void)
{
    FILE *f = real_path ? fopen(real_path, "rb") : NULL;
    if (!f) { printf("  (skipped: no corpus file)\n"); return; }
    fseek(f, 0, SEEK_END); long sz = ftell(f); fclose(f);
    qs_qsr_t q; const char *err = NULL;
    CHECK(qs_qsr_load(real_path, &q, &err) == 0);
    if (err) printf("  %s\n", err);
    CHECK(q.rate_hz == QS_RATE_HZ);
    CHECK((long)(QS_QSR_HDR_SIZE + 12 * (size_t)q.n) == sz);
    CHECK(q.net[0] && q.sta[0]);
    printf("  %s.%s n=%u link_delay_ms=%u -> %u packets (30 s: %u)\n", q.net, q.sta, q.n,
           q.link_delay_ms, qs_sched_npkts(&q, 0.0), qs_sched_npkts(&q, 30.0));
    CHECK(qs_sched_npkts(&q, 30.0) == 300);
    qs_qsr_free(&q);
    err = NULL;
    CHECK(qs_qsr_load("/nonexistent/x.qsr", &q, &err) == -1 && err);
}

int main(int argc, char **argv)
{
    real_path = argc > 1 ? argv[1] : NULL;
    TH_RUN(parse_header_and_samples);
    TH_RUN(parse_rejects_bad_input);
    TH_RUN(thirty_seconds_is_300_packets);
    TH_RUN(arrival_schedule_is_origin_plus_link_delay);
    TH_RUN(nan_gap_skips_packet_and_flags_gap);
    TH_RUN(load_real_corpus_file);
    TH_DONE();
}
