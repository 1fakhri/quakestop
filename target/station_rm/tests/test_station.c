/* Host tests for the portable station core (ring, injection, health on ingest). */
#include <errno.h>
#include <string.h>
#include "tharness.h"
#include "qs_time.h"
#include "station_core.h"

#define MS 1000000ull
#define T0 (1700000000ull * QS_NS_PER_S)
/* Monotonic clock used for STALE: an arbitrary base unrelated to the wall clock. */
#define MONO(wall) ((wall) - T0 + 5000ull * QS_NS_PER_S)

/* A 10-sample packet of low-level noise, origin T0 + seq*100 ms, arriving 40 ms later. */
static qs_pkt_t mk(uint32_t seq)
{
    qs_pkt_t p;
    memset(&p, 0, sizeof p);
    p.seq = seq;
    p.n = QS_PKT_MAX;
    p.t_origin_ns = T0 + (uint64_t)seq * 100 * MS;
    p.t_arrival_ns = p.t_origin_ns + 40 * MS;
    for (int i = 0; i < QS_PKT_MAX; i++) {
        float v = 1e-3f * (float)(((seq * 10u + (uint32_t)i) * 2654435761u) % 1000u) / 1000.0f;
        p.z[i] = v; p.n_[i] = -v; p.e[i] = 0.5f * v;
    }
    return p;
}

static uint64_t now_of(const qs_pkt_t *p) { return p->t_arrival_ns; }

static void ring_every_reader_sees_every_packet(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    uint64_t a = s.ring.head, b = s.ring.head;   /* two readers opened before any write */
    for (uint32_t k = 0; k < 20; k++) { qs_pkt_t p = mk(k); CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == 1); }
    uint32_t lost = 0; qs_pkt_t out; int na = 0, nb = 0; uint32_t last = 0; int order_ok = 1;
    while (qs_ring_next(&s.ring, &a, &out, &lost)) { if (na && out.seq != last + 1) order_ok = 0; last = out.seq; na++; }
    while (qs_ring_next(&s.ring, &b, &out, &lost)) nb++;
    CHECK(na == 20);
    CHECK(nb == 20);
    CHECK(order_ok);
    CHECK(lost == 0);
    CHECK(!qs_ring_ready(&s.ring, a));
    /* a reader opening now starts at the head: it sees only later packets */
    uint64_t c = s.ring.head;
    CHECK(!qs_ring_ready(&s.ring, c));
    qs_pkt_t p = mk(20); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    CHECK(qs_ring_ready(&s.ring, c));
    CHECK(qs_ring_next(&s.ring, &c, &out, &lost) == 1 && out.seq == 20);
}

static void ring_overrun_marks_gap_for_slow_reader_only(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    uint64_t slow = s.ring.head, fast = s.ring.head;
    uint32_t lost_slow = 0, lost_fast = 0; qs_pkt_t out;
    for (uint32_t k = 0; k < QS_RING_LEN + 10; k++) {
        qs_pkt_t p = mk(k); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
        while (qs_ring_next(&s.ring, &fast, &out, &lost_fast)) CHECK(!(out.flags & QS_H_GAP));
    }
    CHECK(lost_fast == 0);
    CHECK(qs_ring_next(&s.ring, &slow, &out, &lost_slow) == 1);
    CHECK(lost_slow == 10);
    CHECK(out.seq == 10);                 /* oldest packet still held */
    CHECK(out.flags & QS_H_GAP);          /* reader told it missed data */
    CHECK(qs_ring_next(&s.ring, &slow, &out, &lost_slow) == 1);
    CHECK(out.seq == 11 && !(out.flags & QS_H_GAP));
}

static void ingest_stamps_arrival_and_ignores_writer_flags(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    qs_pkt_t p = mk(0); p.t_arrival_ns = 0; p.flags = QS_H_FLAT | QS_H_SKEW;
    uint64_t now = T0 + 55 * MS;
    CHECK(qs_station_ingest(&s, &p, now, MONO(now)) == 1);
    uint64_t cur = 0; uint32_t lost = 0; qs_pkt_t out;
    CHECK(qs_ring_next(&s.ring, &cur, &out, &lost) == 1);
    CHECK(out.t_arrival_ns == now);
    CHECK(out.flags == 0);
}

/* Review Focus 1: out-of-order, duplicate, late and skewed packets set flags, never crash. */
static void out_of_order_duplicate_late_skew(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    qs_pkt_t p;
    p = mk(100); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    CHECK(!(s.last_flags & QS_H_GAP));
    p = mk(50);  qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));          /* out of order */
    CHECK(s.last_flags & QS_H_GAP);
    p = mk(50);  qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));          /* duplicate */
    CHECK(s.last_flags & QS_H_GAP);
    p = mk(51);  qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));          /* back in sequence */
    CHECK(!(s.last_flags & QS_H_GAP));
    p = mk(52);  p.t_arrival_ns = p.t_origin_ns + 1500 * MS;    /* late */
    qs_station_ingest(&s, &p, p.t_arrival_ns, MONO(p.t_arrival_ns));
    CHECK(s.last_flags & QS_H_STALE);
    p = mk(53);  p.t_arrival_ns = p.t_origin_ns - 500 * MS;     /* station clock ahead */
    qs_station_ingest(&s, &p, p.t_arrival_ns, MONO(p.t_arrival_ns));
    CHECK(s.last_flags & QS_H_SKEW);
    CHECK(s.pkts_gap == 2);
    qs_health_info_t hi; qs_station_info(&s, MONO(p.t_arrival_ns), &hi);
    CHECK(hi.pkts_in == 6 && hi.pkts_gap == 2 && hi.last_seq == 53);
    CHECK(hi.flags & QS_H_SKEW);
}

static void rejects_bad_packets(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    qs_pkt_t p = mk(0); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    p = mk(1); p.n = 0;               CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == -1);
    p = mk(1); p.n = QS_PKT_MAX + 1;  CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == -1);
    p = mk(1); p.e[3] = NAN;       CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == -1);
    p = mk(1); p.z[0] = INFINITY;    CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == -1);
    CHECK(s.pkts_rejected == 4 && s.pkts_in == 1 && s.ring.head == 1);
    p = mk(2); CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == 1);
    CHECK(s.last_flags & QS_H_GAP);  /* seq 0 -> 2 */
}

static void stale_when_no_packets(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    CHECK(qs_station_flags_now(&s, MONO(T0)) == 0);   /* never started: not stale */
    qs_pkt_t p = mk(0); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    CHECK(!(qs_station_flags_now(&s, MONO(p.t_arrival_ns + 900 * MS)) & QS_H_STALE));
    CHECK(qs_station_flags_now(&s, MONO(p.t_arrival_ns + 1100 * MS)) & QS_H_STALE);
}

/* DCMD_QS_INJECT flatline must raise QS_H_FLAT within 1.1 s (10 packets + one tick of delay). */
static void inject_flatline_sets_flat_within_1s(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    uint32_t k = 0; qs_pkt_t p;
    for (; k < 30; k++) { p = mk(k); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))); }
    CHECK(!(s.last_flags & QS_H_FLAT));
    CHECK(qs_station_set_inject(&s, QS_INJ_FLATLINE) == 0);
    int pk = -1;
    for (int i = 0; i < 20; i++, k++) {
        p = mk(k); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
        if (pk < 0 && (s.last_flags & QS_H_FLAT)) pk = i + 1;
    }
    CHECK(pk > 0 && pk <= 10);                       /* <= 1.0 s of packets */
    uint64_t cur = s.ring.head - 1; uint32_t lost = 0; qs_pkt_t out;
    qs_ring_next(&s.ring, &cur, &out, &lost);
    CHECK(out.z[0] == out.z[9] && out.n_[0] == out.n_[9]);   /* readers see the stuck sensor */
    qs_health_info_t hi; qs_station_info(&s, MONO(now_of(&p)), &hi);
    CHECK(hi.inject == QS_INJ_FLATLINE && (hi.flags & QS_H_FLAT));
    CHECK(qs_station_set_inject(&s, QS_INJ_CLEAR) == 0);
    p = mk(k++); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    CHECK(!(s.last_flags & QS_H_FLAT));
}

static void inject_gap_drops_then_flags_gap(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    qs_pkt_t p = mk(0); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
    qs_station_set_inject(&s, QS_INJ_GAP);
    for (uint32_t k = 1; k <= 15; k++) { p = mk(k); CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == 0); }
    CHECK(s.pkts_dropped == 15 && s.ring.head == 1);
    CHECK(qs_station_flags_now(&s, MONO(now_of(&p))) & QS_H_STALE);
    qs_station_set_inject(&s, QS_INJ_CLEAR);
    p = mk(16); CHECK(qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))) == 1);
    CHECK(s.last_flags & QS_H_GAP);
    CHECK(!(qs_station_flags_now(&s, MONO(now_of(&p))) & QS_H_STALE));
}

static void inject_spike_is_one_shot(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    uint32_t k = 0; qs_pkt_t p;
    for (; k < 30; k++) { p = mk(k); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p))); }
    qs_station_set_inject(&s, QS_INJ_SPIKE);
    int spikes = 0;
    for (int i = 0; i < 30; i++, k++) {
        p = mk(k); qs_station_ingest(&s, &p, now_of(&p), MONO(now_of(&p)));
        if (s.last_flags & QS_H_SPIKE) spikes++;
        CHECK(!(s.last_flags & QS_H_EXCLUDE_MASK));   /* informational, never excludes */
    }
    CHECK(spikes == 1);
    CHECK(s.inject == QS_INJ_CLEAR);                  /* one-shot: back to clear */
    CHECK(qs_station_set_inject(&s, 99) == -1);
    CHECK(s.inject == QS_INJ_CLEAR);
}

/* STALE is judged on the monotonic clock: a wall-clock step (NTP/PTP correction) neither
 * creates nor hides staleness. */
static void stale_uses_monotonic_clock(void)
{
    static qs_station_t s;
    qs_station_init(&s);
    uint64_t mono = 100ull * QS_NS_PER_S;
    qs_pkt_t p = mk(0);
    qs_station_ingest(&s, &p, p.t_arrival_ns, mono);
    /* wall jumps +10 s, only 300 ms of real (monotonic) time passes: not stale */
    p = mk(1); p.t_origin_ns += 10ull * QS_NS_PER_S; p.t_arrival_ns += 10ull * QS_NS_PER_S;
    qs_station_ingest(&s, &p, p.t_arrival_ns, mono + 100 * MS);
    CHECK(!(qs_station_flags_now(&s, mono + 400 * MS) & QS_H_STALE));
    qs_health_info_t hi; qs_station_info(&s, mono + 400 * MS, &hi);
    CHECK(hi.t_last_arrival_ns == p.t_arrival_ns);   /* reported arrival stays wall clock */
    /* wall steps back, monotonic advances 1.2 s with no packet: stale */
    CHECK(qs_station_flags_now(&s, mono + 1300 * MS) & QS_H_STALE);
}

/* L5 + N1 (security gate 1 run 2): read admission by uid. Who: root, detector, forecaster, statusd,
 * writer; the detector's 2 slots are its own; other non-root uids <= 2 each, <= 6 non-detector in all. */
static int admit(long euid, const long *open, int n)
{
    const qs_rm_uids_t u = { 1003, 1007, 1002, 1001 };
    return qs_station_read_admit(euid, open, n, &u);
}

static void read_admission(void)
{
    long open[16];
    int n = 0;
    CHECK(QS_RM_MAX_READERS == 8 && QS_RM_DET_READERS == 2 && QS_RM_PER_UID == 2);
    /* strangers never read (the devices are 0640 too); the asset and station uids have no reason to */
    CHECK(admit(4242, open, 0) == EACCES && admit(1010, open, 0) == EACCES && admit(1004, open, 0) == EACCES);
    CHECK(admit(0, open, 0) == 0 && admit(1003, open, 0) == 0 && admit(1007, open, 0) == 0 &&
          admit(1002, open, 0) == 0 && admit(1001, open, 0) == 0);
    /* each allowed non-root uid: at most 2 */
    long u2[2] = { 1007, 1007 };
    CHECK(admit(1007, u2, 1) == 0 && admit(1007, u2, 2) == EBUSY && admit(1002, u2, 2) == 0);
    /* every non-root non-detector uid at its cap: 6 readers, and the detector still gets in */
    long fill[] = { 1007, 1007, 1002, 1002, 1001, 1001 };
    n = 6;
    for (int k = 0; k < n; k++) open[k] = fill[k];
    CHECK(admit(1007, open, n) == EBUSY && admit(1002, open, n) == EBUSY && admit(1001, open, n) == EBUSY);
    CHECK(admit(0, open, n) == EBUSY);                       /* the shared pool (6) is full: root too */
    CHECK(admit(1003, open, n) == 0);                        /* the detector's own slot */
    open[n++] = 1003;
    CHECK(admit(1003, open, n) == 0);                        /* its second (a reopen overlapping the old fd) */
    open[n++] = 1003;
    CHECK(n == QS_RM_MAX_READERS && admit(1003, open, n) == EBUSY);   /* a third: no */
    /* root fills the shared pool: the detector is still admitted */
    long roots[6] = { 0, 0, 0, 0, 0, 0 };
    CHECK(admit(0, roots, 5) == 0 && admit(0, roots, 6) == EBUSY && admit(1003, roots, 6) == 0);
    /* the detector's descriptors never count against the others */
    long dets[2] = { 1003, 1003 };
    CHECK(admit(1007, dets, 2) == 0);
}

/* run 3, L1: every open is admitted by uid, an open without access mode (ioflag 0) too. */
static void open_admission_every_mode(void)
{
    const qs_rm_uids_t u = { 1003, 1007, 1002, 1001 };
    long open[8] = { 1007, 1007 };
    CHECK(qs_station_open_admit(4242, QS_OPEN_NONE, open, 0, &u) == EACCES);   /* stat / devctl / notify by a stranger */
    CHECK(qs_station_open_admit(4242, QS_OPEN_READ, open, 0, &u) == EACCES);
    CHECK(qs_station_open_admit(1010, QS_OPEN_NONE, open, 0, &u) == EACCES);   /* an asset uid: no reason to */
    CHECK(qs_station_open_admit(0, QS_OPEN_NONE, open, 0, &u) == 0 && qs_station_open_admit(1003, QS_OPEN_NONE, open, 0, &u) == 0);
    CHECK(qs_station_open_admit(1001, QS_OPEN_NONE, open, 0, &u) == 0);       /* the writer's inject devctl */
    CHECK(qs_station_open_admit(1007, QS_OPEN_NONE, open, 2, &u) == EBUSY);   /* no-access opens count against the caps */
    CHECK(qs_station_open_admit(1001, QS_OPEN_WRITE, open, 0, &u) == 0);
    CHECK(qs_station_open_admit(0, QS_OPEN_WRITE, open, 0, &u) == EACCES);    /* root is not the writer */
    CHECK(qs_station_open_admit(1003, QS_OPEN_WRITE, open, 0, &u) == EACCES);
    const qs_rm_uids_t nowriter = { 1003, 1007, 1002, 0 };
    CHECK(qs_station_open_admit(0, QS_OPEN_WRITE, open, 0, &nowriter) == EACCES);
}

/* fix round 1, I1: st_open's early reject, before open_mu, is read_admit with no descriptors counted: the
 * uid check alone. A stranger is refused; every admitted uid passes it (its caps are checked after). */
static void early_reject_is_uid_only(void)
{
    const qs_rm_uids_t u = { 1003, 1007, 1002, 1001 };
    CHECK(qs_station_read_admit(4242, NULL, 0, &u) == EACCES && qs_station_read_admit(1010, NULL, 0, &u) == EACCES);
    CHECK(qs_station_read_admit(65534, NULL, 0, &u) == EACCES);
    const long ok_uids[] = { 0, 1003, 1007, 1002, 1001 };
    for (unsigned i = 0; i < sizeof ok_uids / sizeof ok_uids[0]; i++) CHECK(qs_station_read_admit(ok_uids[i], NULL, 0, &u) == 0);
    const qs_rm_uids_t nodet = { 0, 1007, 1002, 1001 };     /* no detector uid configured: 0 is still root */
    CHECK(qs_station_read_admit(1003, NULL, 0, &nodet) == EACCES);
}

int main(void)
{
    TH_RUN(ring_every_reader_sees_every_packet);
    TH_RUN(ring_overrun_marks_gap_for_slow_reader_only);
    TH_RUN(ingest_stamps_arrival_and_ignores_writer_flags);
    TH_RUN(out_of_order_duplicate_late_skew);
    TH_RUN(rejects_bad_packets);
    TH_RUN(stale_when_no_packets);
    TH_RUN(inject_flatline_sets_flat_within_1s);
    TH_RUN(inject_gap_drops_then_flags_gap);
    TH_RUN(inject_spike_is_one_shot);
    TH_RUN(stale_uses_monotonic_clock);
    TH_RUN(read_admission);
    TH_RUN(open_admission_every_mode);
    TH_RUN(early_reject_is_uid_only);
    TH_DONE();
}
