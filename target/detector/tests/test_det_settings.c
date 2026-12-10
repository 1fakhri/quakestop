/* Host tests: the detector's settings rules from security gate 1 (H2b, build/security-review.md):
 * the tightened ranges in qs_det_settings_validate, and a valid reload during an open event held
 * until the event closes (QS_DN_SETTINGS a = QS_DN_SETTINGS_DEFERRED, then a = 1 at the close). */
#include <string.h>
#include "tharness.h"
#include "detector_core.h"
#include "qs_proto.h"

static int valid(const qs_det_settings_t *s) { const char *e; return qs_det_settings_validate(s, &e) == 0; }

static void ranges(void)
{
    qs_det_settings_t d, s;
    qs_det_settings_default(&d);
    CHECK(valid(&d));                                      /* the shipped defaults sit inside */
    CHECK(d.mmi_slow >= 3.0f && d.mmi_slow <= 6.0f && d.mmi_stop >= 4.0f && d.mmi_stop <= 7.0f && d.mmi_stop > d.mmi_slow);
    CHECK(d.trig_ratio >= 2.0f && d.trig_ratio <= 10.0f && d.detrig_ratio < d.trig_ratio);
    struct { float *f; float lo, hi; } k[] = {
        { &s.trig_ratio, 2.0f, 10.0f }, { &s.mmi_slow, 3.0f, 3.9f }, { &s.mmi_stop, 4.0f, 7.0f },
    };
    for (size_t i = 0; i < sizeof k / sizeof k[0]; i++) {
        s = d;                      /* k[i].f points into s: reset it to the defaults first */
        s.detrig_ratio = 1.5f;      /* below the lowest trigger_ratio (2) */
        *k[i].f = k[i].lo;          CHECK(valid(&s));
        *k[i].f = k[i].hi;          CHECK(valid(&s));
        *k[i].f = k[i].lo - 0.01f;  CHECK(!valid(&s));
    }
    s = d; s.trig_ratio = 10.01f; CHECK(!valid(&s));
    s = d; s.trig_ratio = 50.0f;  CHECK(!valid(&s));       /* the review's stop-disabling value */
    s = d; s.mmi_stop = 7.01f;    CHECK(!valid(&s));
    s = d; s.mmi_stop = 12.0f;    CHECK(!valid(&s));       /* ditto */
    s = d; s.mmi_stop = 1.0f;     CHECK(!valid(&s));       /* the stop-forcing value */
    s = d; s.mmi_slow = 6.0f; s.mmi_stop = 7.0f; CHECK(valid(&s));
    s = d; s.mmi_slow = 6.01f; s.mmi_stop = 7.0f; CHECK(!valid(&s));
    s = d; s.mmi_slow = 5.0f; s.mmi_stop = 5.0f; CHECK(!valid(&s));   /* stop must be above slow */
    s = d; s.detrig_ratio = s.trig_ratio; CHECK(!valid(&s));
    s = d; s.vote_k = 0; CHECK(!valid(&s));
}

/* pops every queued message; returns the number of QS_DN_SETTINGS notes, the last one in *last */
static int settings_notes(qs_det_t *d, qs_det_note_t *last, int *event_end_before)
{
    qs_det_msg_t m;
    int n = 0, end_seen = 0;
    *event_end_before = 0;
    while (qs_det_pop(d, &m)) {
        if (m.n.type != QS_ST_DETNOTE) continue;
        if (m.n.kind == QS_DN_EVENT_END) end_seen = 1;
        if (m.n.kind == QS_DN_SETTINGS) { n++; *last = m.n; if (end_seen) *event_end_before = 1; }
    }
    return n;
}

static void reload_deferred_during_event(void)
{
    static qs_det_t d;
    qs_det_settings_t s;
    qs_det_settings_default(&s);
    qs_det_init(&d, &s, 3);
    qs_det_note_t n;
    int endb;
    settings_notes(&d, &n, &endb);
    const uint64_t W = 1765400000000000000ull, M = 50ull * 1000000000ull;

    /* no event: applied at once */
    s.mmi_stop = 5.0f; s.rev = 2;
    CHECK(qs_det_apply_settings(&d, &s, W, NULL) == 0 && d.cfg.mmi_stop == 5.0f && d.pol.mmi_stop == 5.0f);
    CHECK(settings_notes(&d, &n, &endb) == 1 && n.a == 1 && n.b == 2);

    /* an event open: valid settings are held, the old ones keep running */
    d.ev_open = 1; d.ev_seq = 7; d.ev_active_mono = M;
    s.mmi_stop = 6.0f; s.rev = 3;
    CHECK(qs_det_apply_settings(&d, &s, W, NULL) == 1);
    CHECK(d.cfg.mmi_stop == 5.0f && d.pol.mmi_stop == 5.0f && d.cfg.rev == 2 && d.pending);
    CHECK(settings_notes(&d, &n, &endb) == 1 && n.a == QS_DN_SETTINGS_DEFERRED && n.b == 3 && strstr(n.text, "deferred"));
    /* an invalid one is still rejected at once and leaves the held one alone */
    qs_det_settings_t bad = s;
    bad.mmi_stop = 12.0f; bad.rev = 4;
    const char *e = NULL;
    CHECK(qs_det_apply_settings(&d, &bad, W, &e) == -1 && e);
    CHECK(settings_notes(&d, &n, &endb) == 1 && n.a == 0 && n.b == 4);
    CHECK(d.pending && d.pending_s.rev == 3);
    /* a newer valid one replaces the held one */
    s.mmi_stop = 6.5f; s.rev = 5;
    CHECK(qs_det_apply_settings(&d, &s, W, NULL) == 1 && d.pending_s.rev == 5 && d.cfg.rev == 2);
    settings_notes(&d, &n, &endb);

    /* the event closes (quiet for event_close_s): the held settings apply right after it */
    qs_det_tick(&d, W + 1, M + (uint64_t)(d.cfg.event_close_s * 1e9) + 1);
    CHECK(!d.ev_open && !d.pending);
    CHECK(d.cfg.mmi_stop == 6.5f && d.pol.mmi_stop == 6.5f && d.cfg.rev == 5);
    CHECK(settings_notes(&d, &n, &endb) == 1 && n.a == 1 && n.b == 5 && endb);
    /* and the next reload, with no event, applies at once again */
    s.mmi_stop = 4.5f; s.rev = 6;
    CHECK(qs_det_apply_settings(&d, &s, W + 2, NULL) == 0 && d.cfg.mmi_stop == 4.5f);
}

/* L-b (run 3): no heartbeat once no station device has been open for 2 s, or the loop is wedged. */
static void heartbeat_rule(void)
{
    const uint64_t T = 100000000000ull, MS = 1000000ull;
    int why = -1;
    CHECK(qs_det_heartbeat_ok(T, T, T, &why) && why == 0);
    CHECK(qs_det_heartbeat_ok(T, T - 150 * MS, T - 2000 * MS, &why) && why == 0);            /* both at the limit */
    CHECK(!qs_det_heartbeat_ok(T, T - 151 * MS, T, &why) && why == 1);                       /* wedged loop */
    CHECK(!qs_det_heartbeat_ok(T, T, T - 2001 * MS, &why) && why == 2);                      /* no station open */
    CHECK(!qs_det_heartbeat_ok(T, T - 500 * MS, T - 9000 * MS, &why) && why == 1);
    /* idle stations (open, no data) keep the heartbeat: the loop passes every tick and a station is open */
    for (uint64_t t = T; t < T + 10000 * MS; t += 100 * MS) CHECK(qs_det_heartbeat_ok(t, t, t, NULL));
    /* station_rm dies at T: the loop still passes but nothing is open; withheld from T + 2 s on, so the
     * assets' 200 ms watchdogs trip by about T + 2.2 s (protection_degraded) */
    int first_off = -1;
    for (int k = 0; k <= 30; k++) {
        uint64_t t = T + (uint64_t)k * 100 * MS;
        if (!qs_det_heartbeat_ok(t, t, T, NULL) && first_off < 0) first_off = k;
    }
    CHECK(first_off == 21);                                                                  /* 2.1 s */
    CHECK(QS_DET_NO_STATION_NS == 2000000000ull && QS_DET_HB_STALL_NS == 150000000ull);
    /* What an asset sees (target_smoke §2 F): station_rm dies at T, its devices reopen at T + 3.15 s, the
     * heartbeat thread ticks every 50 ms. The heartbeats go on through the 2 s grace, then stop until the
     * reopen: ONE gap of dead time - grace (1.15 s here, not >= 2 s), = (withheld periods + 1) x 50 ms. The
     * target measured exactly this: gap 1149.8 ms, hb_withheld=22. */
    uint64_t reopen = T + 3150 * MS, last_hb = 0, max_gap = 0;
    int withheld = 0;
    for (uint64_t t = T - 1000 * MS; t <= T + 6000 * MS; t += 50 * MS) {
        uint64_t open_seen = t < T ? t : t < reopen ? T : t;
        if (!qs_det_heartbeat_ok(t, t, open_seen, NULL)) { withheld++; continue; }
        if (last_hb && t - last_hb > max_gap) max_gap = t - last_hb;
        last_hb = t;
    }
    CHECK(withheld == 22 && max_gap == 1150 * MS && max_gap == (uint64_t)(withheld + 1) * 50 * MS);
    CHECK(max_gap > 200 * MS);                                  /* still trips the assets' 200 ms watchdog */
}

int main(void)
{
    TH_RUN(ranges);
    TH_RUN(reload_deferred_during_event);
    TH_RUN(heartbeat_rule);
    TH_DONE();
}
