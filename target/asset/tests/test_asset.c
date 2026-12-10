/* Host tests for the asset controller core (asset_core.h): policy and line.conf parsing, level
 * semantics, watchdog, reset, restart adoption and the simulated physics of every kind.
 *   test_asset [conf_dir]   conf_dir: the shipped target/conf (line.conf, policy.conf); skipped if absent
 * A small event-driven simulator drives the core exactly as asset_ctl does: a physics step every
 * 20 ms (QS_ASSET_TICK_NS) and, while "the detector" is alive, a heartbeat every 50 ms. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tharness.h"
#include "asset_core.h"
#include "physics.h"

#define W0 1700000000000000000ull   /* wall clock at t = 0 */
#define M0 5000000000ull            /* monotonic clock at t = 0 */
#define MS 1000000ull

typedef struct {
    qs_asset_t a;
    uint64_t t;                     /* ns since t = 0 */
    uint64_t next_tick, next_hb, last_hb;
    int hb_on, hb_level;
} sim_t;

static uint64_t W(const sim_t *s) { return W0 + s->t; }
static uint64_t M(const sim_t *s) { return M0 + s->t; }
static uint64_t ns(double s) { return (uint64_t)(s * 1e9 + 0.5); }
static double since_s(uint64_t later, uint64_t earlier) { return (double)(int64_t)(later - earlier) / 1e9; }

static void sim_init(sim_t *s, const qs_asset_cfg_t *c, const qs_asset_policy_t *p)
{
    memset(s, 0, sizeof *s);
    qs_asset_init(&s->a, c, p, W0, M0);
    s->next_tick = QS_ASSET_TICK_NS;
    s->next_hb = 50 * MS;
    s->hb_on = 1;
}

static void sim_hb(sim_t *s, int on, int level)
{
    if (on && !s->hb_on) s->next_hb = s->t;   /* first heartbeat at once */
    s->hb_on = on;
    s->hb_level = level;
}

/* Run for secs of simulated time: physics ticks every 20 ms, heartbeats every 50 ms. */
static void sim_run(sim_t *s, double secs)
{
    uint64_t end = s->t + ns(secs);
    for (;;) {
        uint64_t nh = s->hb_on ? s->next_hb : UINT64_MAX;
        uint64_t n = s->next_tick < nh ? s->next_tick : nh;
        if (n > end) { s->t = end; return; }
        s->t = n;
        if (n == nh) {
            qs_asset_heartbeat(&s->a, s->hb_level, W(s), M(s));
            s->last_hb = n;
            s->next_hb = n + 50 * MS;
        }
        if (n == s->next_tick) {
            qs_asset_step(&s->a, W(s), M(s));
            s->next_tick = n + QS_ASSET_TICK_NS;
        }
    }
}

/* Run in 10 ms slices until the state is `state` (or max_s): 1 if reached. */
static int sim_until(sim_t *s, int state, double max_s)
{
    for (double el = 0; el < max_s; el += 0.01) {
        if (s->a.state == state) return 1;
        sim_run(s, 0.01);
    }
    return s->a.state == state;
}

static int decide(sim_t *s, int level) { return qs_asset_decision(&s->a, level, W(s), M(s)); }

static qs_asset_cfg_t cfg_of(int kind, const char *id)
{
    qs_asset_cfg_t c;
    memset(&c, 0, sizeof c);
    snprintf(c.id, sizeof c.id, "%s", id);
    c.kind = kind;
    c.index = 0;
    c.line_lo_km = 0.0;
    c.line_hi_km = 12.0;
    c.station_km = 4.4;
    c.pos_km = 3.0;
    c.dir = 1;
    c.speed_kmh = -1;
    c.cruise_kmh = 0;
    c.height_m = 0;
    return c;
}

static qs_asset_cfg_t train_cfg(double pos_km, int dir)
{
    qs_asset_cfg_t c = cfg_of(QS_AK_TRAIN, "T1");
    c.pos_km = pos_km;
    c.dir = dir;
    return c;
}

static qs_asset_cfg_t elev_cfg(double h, int dir)
{
    qs_asset_cfg_t c = cfg_of(QS_AK_ELEVATOR, "E-CEN");
    c.height_m = h;
    c.dir = dir;
    return c;
}

static int policy_eq(const qs_asset_policy_t *a, const qs_asset_policy_t *b)
{
    return a->train_cruise_kmh == b->train_cruise_kmh && a->train_slow_kmh == b->train_slow_kmh &&
           a->train_restricted_kmh == b->train_restricted_kmh && a->train_stop_decel == b->train_stop_decel &&
           a->train_service_decel == b->train_service_decel && a->train_accel == b->train_accel &&
           a->train_turnaround_s == b->train_turnaround_s && a->elev_speed == b->elev_speed &&
           a->elev_floor_h == b->elev_floor_h && a->elev_floors == b->elev_floors && a->elev_dwell_s == b->elev_dwell_s &&
           a->elev_door_open_s == b->elev_door_open_s && a->esc_speed == b->esc_speed &&
           a->esc_stop_decel == b->esc_stop_decel && a->doors_actuation_s == b->doors_actuation_s &&
           a->l1_elev_park == b->l1_elev_park && a->l1_esc_stop == b->l1_esc_stop && a->l1_doors_hold == b->l1_doors_hold &&
           a->wd_recover_s == b->wd_recover_s && a->fault_gap_s == b->fault_gap_s;
}

static qs_asset_policy_t pol(void)
{
    qs_asset_policy_t p;
    qs_asset_policy_default(&p);
    return p;
}

/* ------------------------------------------------------------------ names */
static void state_names_match_protocol_table(void)
{
    CHECK(!strcmp(qs_asset_state_name(QS_AK_TRAIN, QS_AS_NORMAL), "running"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_TRAIN, QS_AS_SLOWING), "slowing"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_TRAIN, QS_AS_COMMANDED), "braking"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_TRAIN, QS_AS_SAFE), "stopped"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ELEVATOR, QS_AS_NORMAL), "in_service"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ELEVATOR, QS_AS_COMMANDED), "parking"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ELEVATOR, QS_AS_SAFE), "parked"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ESCALATOR, QS_AS_NORMAL), "running"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ESCALATOR, QS_AS_COMMANDED), "stopping"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_ESCALATOR, QS_AS_SAFE), "stopped"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_DOORS, QS_AS_NORMAL), "normal"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_DOORS, QS_AS_COMMANDED), "holding"));
    CHECK(!strcmp(qs_asset_state_name(QS_AK_DOORS, QS_AS_SAFE), "held"));
    for (int k = 0; k <= QS_AK_DOORS; k++) {
        CHECK(!strcmp(qs_asset_state_name(k, QS_AS_DEGRADED), "protection_degraded"));
        CHECK(!strcmp(qs_asset_state_name(k, QS_AS_FAULT), "fault"));
    }
    CHECK(!strcmp(qs_asset_state_name(7, QS_AS_NORMAL), "fault"));
    CHECK(!strcmp(qs_asset_kind_name(QS_AK_DOORS), "doors"));
    CHECK(qs_asset_kind_parse("escalator") == QS_AK_ESCALATOR && qs_asset_kind_parse("tram") == -1);
    CHECK(sizeof(qs_status_t) <= QS_ST_MSG_MAX);
}

/* ------------------------------------------------------------------ trains */
static void train_level2_stops_in_22s_246m(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(s.a.state == QS_AS_NORMAL && !strcmp(qs_asset_state_str(&s.a), "running"));
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 80.0, 1e-9);
    qs_asset_take_dirty(&s.a);
    s.t += 7 * MS;                                  /* the pulse lands between two ticks */
    uint64_t t_rx = W(&s);
    CHECK(decide(&s, 2) == 1);
    double x0 = s.a.x_m;                            /* position at receipt */
    CHECK_NEAR(x0, 3000.0 + 22.2222222 * 1.007, 1e-3);
    CHECK(s.a.t_cmd_ns == t_rx && s.a.cmd_level == 2 && s.a.cmd_src == QS_CMD_DECISION && s.a.level == 2);
    CHECK(s.a.state == QS_AS_COMMANDED && !strcmp(qs_asset_state_str(&s.a), "braking"));
    CHECK(qs_asset_take_dirty(&s.a) == 1 && qs_asset_take_dirty(&s.a) == 0);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK(!strcmp(qs_asset_state_str(&s.a), "stopped"));
    CHECK(s.a.t_safe_ns != 0);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 22.2, 0.1);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), qs_train_stop_time_s(80.0, 1.0), 1e-3);
    CHECK_NEAR(s.a.x_m - x0, 246.9, 1.0);
    CHECK_NEAR(s.a.x_m - x0, qs_train_distance_m(80.0, 1.0), 0.01);
    CHECK(qs_asset_speed_kmh(&s.a) == 0.0);
    qs_status_t st;
    qs_asset_status(&s.a, &st, W(&s));
    CHECK(st.type == QS_ST_ASSET && st.source == 0 && st.t_ns == W(&s) && !strcmp(st.u.asset.id, "T1"));
    CHECK(st.u.asset.kind == QS_AK_TRAIN && st.u.asset.state == QS_AS_SAFE && st.u.asset.level == 2);
    CHECK(st.u.asset.t_cmd_ns == t_rx && st.u.asset.t_safe_ns == s.a.t_safe_ns && st.u.asset.cmd_level == 2);
    CHECK(st.u.asset.speed_kmh == 0.0f && st.u.asset.dir == 1 && st.u.asset.floor == -1 && st.u.asset.wd == 0);
    CHECK(st.u.asset.door == QS_DOOR_NA && st.u.asset.fault == 0 && st.u.asset.hb_age_ms <= 50);
    CHECK_NEAR(st.u.asset.pos_km, (x0 + 246.9) / 1000.0, 0.002);
    double x1 = s.a.x_m;
    uint64_t ts = s.a.t_safe_ns;
    sim_run(&s, 60.0);                              /* held: no motion, t_safe kept */
    CHECK(s.a.state == QS_AS_SAFE && s.a.x_m == x1 && s.a.t_safe_ns == ts);
}

static void train_level1_slows_then_escalates_to_2(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(decide(&s, 1) == 1);
    uint64_t t1 = s.a.t_cmd_ns;
    CHECK(s.a.state == QS_AS_SLOWING && !strcmp(qs_asset_state_str(&s.a), "slowing") && s.a.t_safe_ns == 0);
    sim_hb(&s, 1, 1);
    sim_run(&s, 5.0);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 80.0 - 0.8 * 5.0 * 3.6, 0.05);   /* service rate 0.8 m/s^2 */
    CHECK(s.a.state == QS_AS_SLOWING);
    double v = qs_asset_speed_kmh(&s.a);
    CHECK(decide(&s, 2) == 1);                       /* escalation mid-slowing */
    double x0 = s.a.x_m;
    CHECK(s.a.cmd_level == 2 && s.a.t_cmd_ns > t1 && s.a.state == QS_AS_COMMANDED);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), qs_train_stop_time_s(v, 1.0), 0.001);
    CHECK_NEAR(s.a.x_m - x0, qs_train_distance_m(v, 1.0), 0.01);

    /* level 1 alone: holds the slow speed, never a safe state */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    decide(&s, 1);
    sim_hb(&s, 1, 1);
    double vmin = 1e9;
    for (int i = 0; i < 3000; i++) { sim_run(&s, 0.01); if (qs_asset_speed_kmh(&s.a) < vmin) vmin = qs_asset_speed_kmh(&s.a); }
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 40.0, 1e-6);
    CHECK(vmin >= 40.0 - 1e-6);
    CHECK(s.a.state == QS_AS_SLOWING && s.a.t_safe_ns == 0 && s.a.level == 1);
}

static void levels_are_raise_only(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(decide(&s, 2) == 1);
    uint64_t tc = s.a.t_cmd_ns;
    sim_hb(&s, 1, 0);                               /* the detector's event closed: heartbeat 0 */
    sim_run(&s, 40.0);
    CHECK(s.a.level == 2 && s.a.state == QS_AS_SAFE);
    CHECK(decide(&s, 1) == 0 && decide(&s, 0) == 0 && decide(&s, 2) == 0);
    CHECK(qs_asset_heartbeat(&s.a, 1, W(&s), M(&s)) == 0);
    CHECK(decide(&s, 3) == -1 && decide(&s, -1) == -1 && qs_asset_heartbeat(&s.a, 9, W(&s), M(&s)) == -1);
    CHECK(s.a.level == 2 && s.a.state == QS_AS_SAFE && s.a.t_cmd_ns == tc && s.a.cmd_src == QS_CMD_DECISION);
    /* 0 -> 1 by heartbeat, then a DECISION 1 does not restamp */
    sim_init(&s, &c, &p);
    sim_run(&s, 0.5);
    sim_hb(&s, 1, 1);
    sim_run(&s, 0.06);
    CHECK(s.a.level == 1 && s.a.cmd_src == QS_CMD_HEARTBEAT);
    uint64_t th = s.a.t_cmd_ns;
    CHECK(decide(&s, 1) == 0 && s.a.t_cmd_ns == th);
}

static void watchdog_trips_at_200ms_train_to_25kmh(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 2.0);
    CHECK(s.a.wd == 0 && s.a.state == QS_AS_NORMAL);
    sim_hb(&s, 0, 0);                               /* the detector stops */
    uint64_t last = s.last_hb, trip = 0;
    for (int i = 0; i < 400 && !trip; i++) { sim_run(&s, 0.001); if (s.a.wd) trip = s.t; }
    CHECK(trip != 0);
    CHECK(trip - last >= QS_WD_TIMEOUT_NS && trip - last <= QS_WD_TIMEOUT_NS + QS_ASSET_TICK_NS);
    CHECK(s.a.state == QS_AS_DEGRADED && !strcmp(qs_asset_state_str(&s.a), "protection_degraded"));
    CHECK(s.a.n_wd_trips == 1);
    qs_status_t st;
    qs_asset_status(&s.a, &st, W(&s));
    CHECK(st.u.asset.wd == 1 && st.u.asset.state == QS_AS_DEGRADED);
    CHECK(st.u.asset.hb_age_ms >= 200 && st.u.asset.hb_age_ms <= 220);
    /* brakes at the service rate to 25 km/h and never accelerates */
    double prev = qs_asset_speed_kmh(&s.a);
    int rose = 0;
    for (int i = 0; i < 1900; i++) {
        sim_run(&s, 0.01);
        double v = qs_asset_speed_kmh(&s.a);
        if (v > prev + 1e-9) rose = 1;
        prev = v;
    }
    CHECK(!rose);
    CHECK(qs_asset_speed_kmh(&s.a) > 25.0);         /* (80 - 25) / 3.6 / 0.8 = 19.1 s */
    sim_run(&s, 1.0);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 25.0, 1e-6);
    sim_run(&s, 30.0);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 25.0, 1e-6);
    CHECK(s.a.state == QS_AS_DEGRADED && s.a.level == 0);
}

static void watchdog_other_kinds_show_degraded(void)
{
    qs_asset_policy_t p = pol();
    const int kinds[] = { QS_AK_ELEVATOR, QS_AK_ESCALATOR, QS_AK_DOORS };
    for (int k = 0; k < 3; k++) {
        qs_asset_cfg_t c = cfg_of(kinds[k], "A1");
        sim_t s;
        sim_init(&s, &c, &p);
        sim_run(&s, 1.0);
        CHECK(s.a.state == QS_AS_NORMAL);
        sim_hb(&s, 0, 0);
        sim_run(&s, 0.25);
        CHECK(s.a.wd == 1 && s.a.state == QS_AS_DEGRADED);
        if (kinds[k] == QS_AK_ESCALATOR) CHECK_NEAR(qs_asset_speed_kmh(&s.a), 1.8, 1e-9);   /* keeps running */
        if (kinds[k] == QS_AK_DOORS) CHECK(s.a.door == QS_DOOR_CLOSED);
        /* a stop while degraded still reaches the safe state; it shows as the safe state */
        CHECK(decide(&s, 2) == 1);
        CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
        CHECK(s.a.wd == 1 && s.a.t_safe_ns != 0);
    }
}

static void safe_state_held_under_watchdog(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    decide(&s, 2);
    sim_hb(&s, 0, 0);                               /* detector dies right after the stop */
    sim_run(&s, 0.3);
    CHECK(s.a.wd == 1 && s.a.state == QS_AS_COMMANDED && !strcmp(qs_asset_state_str(&s.a), "braking"));
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 22.2, 0.1);   /* full stop rate, not the service rate */
    sim_run(&s, 30.0);
    CHECK(s.a.state == QS_AS_SAFE && s.a.wd == 1 && qs_asset_speed_kmh(&s.a) == 0.0);
    /* degraded first, then a stop: brakes from 25 km/h at the stop rate */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);
    sim_run(&s, 25.0);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 25.0, 1e-6);
    CHECK(decide(&s, 2) == 1 && s.a.state == QS_AS_COMMANDED);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 25.0 / 3.6, 0.001);
}

static void watchdog_recovery(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    /* level 0 after recovery: degraded clears after watchdog.recover_s, then the train resumes cruise */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);
    sim_run(&s, 25.0);
    CHECK(s.a.state == QS_AS_DEGRADED);
    sim_hb(&s, 1, 0);
    sim_run(&s, 0.3);
    CHECK(s.a.state == QS_AS_DEGRADED && s.a.wd == 1);         /* < 0.5 s of heartbeats */
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 25.0, 1e-6);
    sim_run(&s, 0.3);
    CHECK(s.a.state == QS_AS_NORMAL && s.a.wd == 0);
    sim_run(&s, 5.0);
    CHECK(qs_asset_speed_kmh(&s.a) > 25.0 + 0.8 * 3.6 * 4.5);  /* accelerating at 0.8 m/s^2 */
    /* a heartbeat gap during recovery restarts the recovery window */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);
    sim_run(&s, 1.0);
    sim_hb(&s, 1, 0);
    sim_run(&s, 0.4);
    sim_hb(&s, 0, 0);
    sim_run(&s, 0.25);
    sim_hb(&s, 1, 0);
    sim_run(&s, 0.4);
    CHECK(s.a.wd == 1);
    sim_run(&s, 0.2);
    CHECK(s.a.wd == 0 && s.a.n_wd_trips == 1);
    /* level 1 after recovery: slowing, but never accelerates from the restricted speed */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);
    sim_run(&s, 25.0);
    sim_hb(&s, 1, 1);
    sim_run(&s, 1.0);
    CHECK(s.a.wd == 0 && s.a.level == 1 && s.a.state == QS_AS_SLOWING);
    double vmax = 0;
    for (int i = 0; i < 2000; i++) { sim_run(&s, 0.01); if (qs_asset_speed_kmh(&s.a) > vmax) vmax = qs_asset_speed_kmh(&s.a); }
    CHECK(vmax <= 25.0 + 1e-9);
}

static void reset_returns_to_normal(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    decide(&s, 2);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    sim_hb(&s, 1, 0);                               /* event over */
    sim_run(&s, 5.0);
    qs_asset_take_dirty(&s.a);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == 1);
    CHECK(qs_asset_take_dirty(&s.a) == 1);
    CHECK(s.a.state == QS_AS_NORMAL && s.a.level == 0 && s.a.t_cmd_ns == 0 && s.a.t_safe_ns == 0);
    CHECK(s.a.cmd_level == 0 && s.a.cmd_src == QS_CMD_NONE && s.a.safe_reached == 0);
    sim_run(&s, 10.0);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 0.8 * 10.0 * 3.6, 0.05);   /* restarts at the service accel */
    /* a reset while the detector still reports the event is refused: no blip, nothing re-stamped */
    decide(&s, 2);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    uint64_t tc = s.a.t_cmd_ns, ts = s.a.t_safe_ns;
    double x = s.a.x_m;
    qs_asset_take_dirty(&s.a);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == 0);
    CHECK(s.a.state == QS_AS_SAFE && s.a.level == 2 && s.a.t_cmd_ns == tc && s.a.t_safe_ns == ts);
    CHECK(s.a.cmd_src == QS_CMD_DECISION && qs_asset_take_dirty(&s.a) == 0);
    /* H2a: a forced reset does not override a live event either (force only overrides a lost detector) */
    CHECK(qs_asset_reset_blocked(&s.a) == QS_RESET_BLOCK_EVENT_ACTIVE);
    CHECK(qs_asset_reset(&s.a, 1, W(&s), M(&s)) == QS_RESET_REFUSED);
    CHECK(s.a.state == QS_AS_SAFE && s.a.level == 2 && s.a.t_cmd_ns == tc && s.a.t_safe_ns == ts && s.a.safe_reached);
    CHECK(qs_asset_take_dirty(&s.a) == 0);
    int blip = 0;
    for (int i = 0; i < 100; i++) {                 /* 1 s: never leaves the safe state, never moves */
        sim_run(&s, 0.01);
        if (s.a.state != QS_AS_SAFE || s.a.x_m != x || s.a.t_safe_ns != ts || qs_asset_take_dirty(&s.a)) blip = 1;
    }
    CHECK(!blip);
    /* the same for doors (they would need 0.5 s to re-lock) */
    qs_asset_cfg_t dc = cfg_of(QS_AK_DOORS, "D-CEN");
    sim_t d;
    sim_init(&d, &dc, &p);
    sim_hb(&d, 1, 2);
    CHECK(sim_until(&d, QS_AS_SAFE, 2.0));
    CHECK(qs_asset_reset(&d.a, 0, W(&d), M(&d)) == 0 && d.a.door == QS_DOOR_LOCKED && d.a.state == QS_AS_SAFE);
    /* once the heartbeat falls to 0 (event closed) the reset applies */
    sim_hb(&s, 1, 0);
    sim_run(&s, 0.1);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == 1 && s.a.state == QS_AS_NORMAL && s.a.level == 0);
    /* with the detector gone (watchdog tripped) the event state is unknown: a normal reset is refused */
    decide(&s, 2);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    sim_hb(&s, 0, 0);
    sim_run(&s, 0.3);
    CHECK(s.a.wd == 1 && s.a.state == QS_AS_SAFE);
    tc = s.a.t_cmd_ns; ts = s.a.t_safe_ns;
    qs_asset_take_dirty(&s.a);
    CHECK(qs_asset_reset_blocked(&s.a) == QS_RESET_BLOCK_DETECTOR_LOST);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED);
    CHECK(s.a.state == QS_AS_SAFE && s.a.level == 2 && s.a.t_cmd_ns == tc && s.a.t_safe_ns == ts);
    CHECK(qs_asset_take_dirty(&s.a) == 0);
    /* ... the operator's forced reset applies, but the train stays restricted (watchdog kept) */
    CHECK(qs_asset_reset(&s.a, 1, W(&s), M(&s)) == QS_RESET_FORCED);
    CHECK(s.a.wd == 1 && s.a.level == 0 && s.a.t_cmd_ns == 0 && s.a.state == QS_AS_DEGRADED);
    double v_reset = s.a.v_ms, x_reset = s.a.x_m;
    CHECK(v_reset == 0.0);
    int moved = 0;
    for (int i = 0; i < 1000; i++) {                /* 10 s degraded: a stopped train never starts moving */
        sim_run(&s, 0.01);
        if (s.a.v_ms != v_reset || s.a.x_m != x_reset || s.a.state != QS_AS_DEGRADED) moved = 1;
    }
    CHECK(!moved);
    sim_hb(&s, 1, 0);                               /* the detector is back: recovers, then accelerates */
    sim_run(&s, 1.0);
    CHECK(s.a.wd == 0 && s.a.state == QS_AS_NORMAL);
    sim_run(&s, 30.0);
    CHECK(qs_asset_speed_kmh(&s.a) > p.train_restricted_kmh);
    /* a forced reset when nothing blocks is a plain reset */
    CHECK(qs_asset_reset(&s.a, 1, W(&s), M(&s)) == QS_RESET_APPLIED);
}

/* A reset between a DECISION and the next heartbeat (which still says level 0) is refused. */
static void reset_refused_right_after_decision(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(s.a.hb_level == 0);
    sim_hb(&s, 0, 0);                               /* hold the next heartbeat back for this window */
    decide(&s, 2);
    CHECK(s.a.hb_level == 2);
    uint64_t tc = s.a.t_cmd_ns;
    qs_asset_take_dirty(&s.a);
    sim_run(&s, 0.01);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED);
    CHECK(s.a.level == 2 && s.a.state == QS_AS_COMMANDED && s.a.t_cmd_ns == tc && s.a.cmd_src == QS_CMD_DECISION);
    CHECK(qs_asset_take_dirty(&s.a) == 0 && s.a.wd == 0);
    /* the detector's heartbeats (level 2) keep it refused; its level-0 heartbeat after the event re-enables it */
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED);
    sim_hb(&s, 1, 0);
    sim_run(&s, 0.06);
    CHECK(qs_asset_reset_blocked(&s.a) == QS_RESET_BLOCK_NONE);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_APPLIED && s.a.state == QS_AS_NORMAL && s.a.level == 0);
    /* a lower decision never lowers what the reset rule sees */
    decide(&s, 2);
    decide(&s, 1);
    CHECK(s.a.hb_level == 2);
}

/* A stale heartbeat (sent with the level loaded before the decision, or reordered) cannot lower the
 * reset rule's level within QS_HB_LOWER_HOLD_NS of a DECISION. */
static void stale_heartbeat_after_decision_ignored(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);                               /* heartbeats by hand */
    decide(&s, 2);
    uint64_t td = M(&s), tc = s.a.t_cmd_ns;
    qs_asset_take_dirty(&s.a);
    sim_run(&s, 0.005);
    qs_asset_heartbeat(&s.a, 0, W(&s), M(&s));      /* stale level 0 at +5 ms */
    CHECK(s.a.hb_level == 2 && s.a.level == 2);
    sim_run(&s, 0.005);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED);   /* +10 ms */
    CHECK(s.a.level == 2 && s.a.state == QS_AS_COMMANDED && s.a.t_cmd_ns == tc && qs_asset_take_dirty(&s.a) == 0);
    /* still held at +99 ms; a level-0 heartbeat at >= +100 ms (the detector after the event) lowers it */
    s.t += td + 99 * MS - M(&s);
    qs_asset_heartbeat(&s.a, 0, W(&s), M(&s));
    CHECK(s.a.hb_level == 2 && qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED);
    s.t += 1 * MS;
    qs_asset_heartbeat(&s.a, 0, W(&s), M(&s));
    CHECK(s.a.hb_level == 0);
    CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_APPLIED && s.a.state == QS_AS_NORMAL && s.a.level == 0);
    /* equal or higher heartbeats apply at once */
    decide(&s, 1);
    s.t += 5 * MS;
    qs_asset_heartbeat(&s.a, 2, W(&s), M(&s));
    CHECK(s.a.hb_level == 2 && s.a.level == 2);
    /* the hold survives a restart: snapshot 20 ms after a decision, resumed 30 ms later */
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    sim_hb(&s, 0, 0);
    decide(&s, 2);
    td = M(&s);
    sim_run(&s, 0.02);
    qs_asset_snap_t snap;
    qs_asset_snapshot(&s.a, &snap, 1);
    sim_t r;
    memset(&r, 0, sizeof r);
    r.t = s.t + 30 * MS;
    qs_asset_init(&r.a, &c, &p, W(&r), M(&r));
    char why[96];
    CHECK(qs_asset_resume(&r.a, &snap, W(&r), M(&r), why, sizeof why) == 0 && r.a.hb_level == 2);
    r.t += 10 * MS;                                 /* +60 ms after the decision: a stale 0 is ignored */
    qs_asset_heartbeat(&r.a, 0, W(&r), M(&r));
    CHECK(r.a.hb_level == 2 && qs_asset_reset(&r.a, 0, W(&r), M(&r)) == QS_RESET_REFUSED && r.a.level == 2);
    r.t = s.t - 20 * MS + 100 * MS;                 /* the decision + 100 ms */
    CHECK(M(&r) == td + 100 * MS);
    qs_asset_heartbeat(&r.a, 0, W(&r), M(&r));
    CHECK(r.a.hb_level == 0 && qs_asset_reset(&r.a, 0, W(&r), M(&r)) == QS_RESET_APPLIED);
}

/* Watchdog tripped: a normal reset holds every kind; a forced one releases escalator, elevator, doors. */
static void forced_reset_with_watchdog_tripped(void)
{
    qs_asset_policy_t p = pol();
    static const int kinds[] = { QS_AK_ELEVATOR, QS_AK_ESCALATOR, QS_AK_DOORS };
    for (int k = 0; k < 3; k++) {
        qs_asset_cfg_t c = kinds[k] == QS_AK_ELEVATOR ? elev_cfg(4.0, 0) : cfg_of(kinds[k], "X");
        sim_t s;
        sim_init(&s, &c, &p);
        sim_run(&s, 1.0);
        decide(&s, 2);
        sim_hb(&s, 1, 2);
        CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
        sim_hb(&s, 0, 0);
        sim_run(&s, 0.3);
        CHECK(s.a.wd == 1 && s.a.state == QS_AS_SAFE);
        CHECK(qs_asset_reset(&s.a, 0, W(&s), M(&s)) == QS_RESET_REFUSED && s.a.state == QS_AS_SAFE);
        sim_run(&s, 1.0);
        CHECK(s.a.state == QS_AS_SAFE);
        CHECK(qs_asset_reset(&s.a, 1, W(&s), M(&s)) == QS_RESET_FORCED);
        CHECK(s.a.level == 0 && s.a.wd == 1 && s.a.state == QS_AS_DEGRADED);
        sim_run(&s, 2.0);
        if (kinds[k] == QS_AK_ESCALATOR) CHECK(qs_asset_speed_kmh(&s.a) > 0.0);               /* running again */
        if (kinds[k] == QS_AK_DOORS) CHECK(s.a.door != QS_DOOR_LOCKED);                       /* unlocked */
        if (kinds[k] == QS_AK_ELEVATOR) CHECK(s.a.door == QS_DOOR_OPEN || s.a.edir != 0);     /* back in service */
        CHECK(s.a.state == QS_AS_DEGRADED);
    }
}

static void restart_adopts_level_from_heartbeat(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    /* the restarted controller comes up normal; the detector still heartbeats level 2 */
    sim_init(&s, &c, &p);
    CHECK(s.a.state == QS_AS_NORMAL && s.a.level == 0 && s.a.wd == 0);
    sim_hb(&s, 1, 2);
    sim_run(&s, 0.06);
    CHECK(s.a.level == 2 && s.a.cmd_src == QS_CMD_HEARTBEAT && s.a.cmd_level == 2 && s.a.t_cmd_ns != 0);
    CHECK(s.a.state == QS_AS_COMMANDED);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK(s.a.n_wd_trips == 0 && s.a.t_safe_ns != 0);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 22.2, 0.1);
    /* the detector re-opens the asset only ~1 s later: the watchdog trips first (armed at start) */
    sim_init(&s, &c, &p);
    sim_hb(&s, 0, 0);
    sim_run(&s, 0.25);
    CHECK(s.a.wd == 1 && s.a.state == QS_AS_DEGRADED);
    sim_run(&s, 0.75);
    sim_hb(&s, 1, 2);
    sim_run(&s, 0.01);
    CHECK(s.a.level == 2 && s.a.state == QS_AS_COMMANDED);
    CHECK(sim_until(&s, QS_AS_SAFE, 30.0));
    CHECK(s.a.t_safe_ns != 0);
    sim_run(&s, 1.0);
    CHECK(s.a.wd == 0 && s.a.state == QS_AS_SAFE);
    /* an elevator restarted mid-event parks; doors hold */
    qs_asset_cfg_t e = elev_cfg(6.0, 1);
    sim_init(&s, &e, &p);
    sim_hb(&s, 1, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
    CHECK(s.a.cmd_src == QS_CMD_HEARTBEAT && s.a.h_m == 8.0);
}

static void train_line_ends(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(11.5, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    double xmax = 0, vend = 0;
    int reversed = 0;
    for (int i = 0; i < 9000; i++) {                /* 90 s */
        sim_run(&s, 0.01);
        if (s.a.x_m > xmax) xmax = s.a.x_m;
        if (s.a.x_m > 11999.5 && qs_asset_speed_kmh(&s.a) > vend && s.a.dir == 1) vend = qs_asset_speed_kmh(&s.a);
        if (s.a.dir == -1) reversed = 1;
    }
    CHECK(xmax <= 12000.0 + 1e-6);
    CHECK(vend < 5.0);                               /* braked for the terminal (service rate) */
    CHECK(s.a.fault == 0 && s.a.fault_why == QS_FAULT_NONE);
    CHECK(reversed && s.a.dir == -1 && s.a.x_m < 11900.0);
    CHECK(s.a.state == QS_AS_NORMAL);
    qs_status_t st;
    qs_asset_status(&s.a, &st, W(&s));
    CHECK(st.u.asset.dir == -1 && st.u.asset.pos_km < 11.9f);
    /* behind the service curve (280 m at 80 km/h needs 309 m at 0.8 m/s^2): the stop rate (247 m) */
    c = train_cfg(11.72, 1);
    char err[128];
    CHECK(qs_asset_cfg_check(&c, &p, err, sizeof err) == 0);
    sim_init(&s, &c, &p);
    sim_run(&s, 40.0);
    CHECK(s.a.fault == 0 && s.a.x_m <= 12000.0 + 1e-6 && qs_asset_speed_kmh(&s.a) == 0.0);
    /* during an event a train that reaches the end stays there */
    c = train_cfg(11.6, 1);
    c.speed_kmh = 40.0;
    sim_init(&s, &c, &p);
    decide(&s, 1);
    sim_hb(&s, 1, 1);
    sim_run(&s, 60.0);
    CHECK(s.a.x_m <= 12000.0 + 1e-6 && s.a.x_m > 11999.0 && s.a.dir == 1 && qs_asset_speed_kmh(&s.a) == 0.0);
    CHECK(s.a.state == QS_AS_SLOWING && s.a.fault == 0);
    /* a start the stop rate cannot stop from is rejected by the configuration check ... */
    c = train_cfg(11.9, 1);
    CHECK(qs_asset_cfg_check(&c, &p, err, sizeof err) == -1 && strstr(err, "terminal") != NULL);
    c.speed_kmh = 40.0;                              /* 61.7 m at 1.0 m/s^2: fine */
    CHECK(qs_asset_cfg_check(&c, &p, err, sizeof err) == 0);
    c.dir = -1;
    c.speed_kmh = -1;                                /* heading back: 11.9 km of room */
    CHECK(qs_asset_cfg_check(&c, &p, err, sizeof err) == 0);
    /* ... and if an overrun happens anyway it is a fault, never a clean `stopped` */
    c = train_cfg(11.9, 1);
    sim_init(&s, &c, &p);
    sim_run(&s, 0.02);
    decide(&s, 2);
    int clean = 0;
    for (int i = 0; i < 3000; i++) { sim_run(&s, 0.01); if (s.a.state == QS_AS_SAFE) clean = 1; }
    CHECK(!clean);
    CHECK(s.a.fault == 1 && s.a.fault_why == QS_FAULT_OVERRUN && s.a.state == QS_AS_FAULT);
    CHECK(s.a.x_m <= 12000.0 + 1e-6 && qs_asset_speed_kmh(&s.a) == 0.0);
    qs_status_t so;
    qs_asset_status(&s.a, &so, W(&s));
    CHECK(so.u.asset.fault == 1 && so.u.asset.fault_why == QS_FAULT_OVERRUN && so.u.asset.state == QS_AS_FAULT);
    c = train_cfg(11.97, 1);                         /* level 1 at line speed 30 m from the end */
    sim_init(&s, &c, &p);
    decide(&s, 1);
    sim_run(&s, 10.0);
    CHECK(s.a.fault == 1 && s.a.fault_why == QS_FAULT_OVERRUN && s.a.state == QS_AS_FAULT);
}

/* ------------------------------------------------------------------ restart snapshot */
static void resume_mid_braking_from_snapshot(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    decide(&s, 2);
    uint64_t tc = s.a.t_cmd_ns;
    double x0 = s.a.x_m;
    sim_hb(&s, 1, 2);
    sim_run(&s, 5.0);                               /* braking, 5 s in */
    qs_asset_snap_t snap;
    qs_asset_snapshot(&s.a, &snap, 7);
    CHECK(snap.magic == QS_SNAP_MAGIC && snap.seq == 7 && qs_asset_snap_valid(&snap) && sizeof snap == 200);
    double v_snap = s.a.v_ms, x_snap = s.a.x_m;
    /* the process dies; a new one starts 300 ms later from line.conf, then resumes */
    sim_t r;
    memset(&r, 0, sizeof r);
    r.t = s.t + 300 * MS;
    qs_asset_init(&r.a, &c, &p, W(&r), M(&r));
    char why[96];
    CHECK(qs_asset_resume(&r.a, &snap, W(&r), M(&r), why, sizeof why) == 0);
    /* the train kept braking at the stop rate while its controller was down */
    CHECK_NEAR(r.a.v_ms, v_snap - 1.0 * 0.3, 1e-9);
    CHECK_NEAR(r.a.x_m, x_snap + v_snap * 0.3 - 0.5 * 0.3 * 0.3, 1e-6);
    CHECK(r.a.level == 2 && r.a.cmd_src == QS_CMD_DECISION && r.a.t_cmd_ns == tc && r.a.state == QS_AS_COMMANDED);
    CHECK(r.a.fault == 0 && r.a.wd == 0 && qs_asset_take_dirty(&r.a) == 1);
    /* before its first heartbeat the resumed asset still knows the event is on: reset refused */
    CHECK(qs_asset_reset(&r.a, 0, W(&r), M(&r)) == QS_RESET_REFUSED && r.a.level == 2 && r.a.t_cmd_ns == tc);
    r.next_tick = r.t + QS_ASSET_TICK_NS;
    r.next_hb = r.t + 30 * MS;
    r.hb_on = 1;
    r.hb_level = 2;
    CHECK(sim_until(&r, QS_AS_SAFE, 30.0));
    /* same stop as if never interrupted */
    CHECK_NEAR(since_s(r.a.t_safe_ns, tc), qs_train_stop_time_s(80.0, 1.0), 1e-3);
    CHECK_NEAR(r.a.x_m - x0, qs_train_distance_m(80.0, 1.0), 0.01);
    /* a parked elevator resumes parked, t_safe kept */
    qs_asset_cfg_t e = elev_cfg(6.0, 1);
    sim_init(&s, &e, &p);
    decide(&s, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
    qs_asset_snapshot(&s.a, &snap, 1);
    qs_asset_init(&r.a, &e, &p, W(&s) + 100 * MS, M(&s) + 100 * MS);
    CHECK(qs_asset_resume(&r.a, &snap, W(&s) + 100 * MS, M(&s) + 100 * MS, why, sizeof why) == 0);
    CHECK(r.a.state == QS_AS_SAFE && r.a.h_m == 8.0 && r.a.door == QS_DOOR_OPEN && r.a.t_safe_ns == s.a.t_safe_ns);
}

static void resume_rejects_bad_snapshots(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    decide(&s, 2);
    sim_run(&s, 1.0);
    qs_asset_snap_t good, bad;
    qs_asset_snapshot(&s.a, &good, 1);
    char why[96];
    qs_asset_t fresh, r;
    uint64_t w = W(&s) + 100 * MS, m = M(&s) + 100 * MS;
    qs_asset_init(&fresh, &c, &p, w, m);
    /* torn write / corruption: checksum */
    bad = good; bad.x_m += 1.0;
    r = fresh; CHECK(!qs_asset_snap_valid(&bad) && qs_asset_resume(&r, &bad, w, m, why, sizeof why) == -1);
    CHECK(r.x_m == fresh.x_m && r.level == 0 && strstr(why, "checksum") != NULL);
    bad = good; ((unsigned char *)&bad)[100] ^= 0x40;
    r = fresh; CHECK(qs_asset_resume(&r, &bad, w, m, why, sizeof why) == -1);
    bad = good; bad.magic = 0;
    r = fresh; CHECK(qs_asset_resume(&r, &bad, w, m, why, sizeof why) == -1);
    memset(&bad, 0, sizeof bad);                    /* a fresh (all-zero) shm object */
    r = fresh; CHECK(qs_asset_resume(&r, &bad, w, m, why, sizeof why) == -1);
    /* another asset / kind */
    qs_asset_cfg_t c2 = train_cfg(3.0, 1);
    snprintf(c2.id, sizeof c2.id, "T2");
    qs_asset_init(&r, &c2, &p, w, m);
    CHECK(qs_asset_resume(&r, &good, w, m, why, sizeof why) == -1 && r.level == 0);
    qs_asset_cfg_t c3 = cfg_of(QS_AK_DOORS, "T1");
    qs_asset_init(&r, &c3, &p, w, m);
    CHECK(qs_asset_resume(&r, &good, w, m, why, sizeof why) == -1 && r.level == 0);
    /* too old (2.5 s), from the future (another boot) */
    r = fresh;
    CHECK(qs_asset_resume(&r, &good, W(&s) + 2500 * MS, M(&s) + 2500 * MS, why, sizeof why) == -1 && r.level == 0);
    r = fresh;
    CHECK(qs_asset_resume(&r, &good, W(&s), M(&s) - 1, why, sizeof why) == -1 && r.level == 0);
    /* the good one at 1.9 s is accepted */
    r = fresh;
    CHECK(qs_asset_resume(&r, &good, W(&s) + 1900 * MS, M(&s) + 1900 * MS, why, sizeof why) == 0 && r.level == 2);
}

/* ------------------------------------------------------------------ elevator */
static void elevator_parks_moving_up(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = elev_cfg(6.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    CHECK(s.a.state == QS_AS_NORMAL && !strcmp(qs_asset_state_str(&s.a), "in_service") && s.a.edir == 1);
    CHECK(decide(&s, 2) == 1);
    CHECK(s.a.state == QS_AS_COMMANDED && !strcmp(qs_asset_state_str(&s.a), "parking"));
    sim_hb(&s, 1, 2);
    sim_run(&s, 1.98);                              /* last physics tick at 1.98 s */
    CHECK_NEAR(s.a.h_m, 7.98, 1e-6);
    sim_run(&s, 0.03);
    CHECK(s.a.h_m == 8.0 && qs_asset_floor(&s.a) == 2 && s.a.state == QS_AS_COMMANDED && s.a.door != QS_DOOR_OPEN);
    CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
    CHECK(!strcmp(qs_asset_state_str(&s.a), "parked") && s.a.door == QS_DOOR_OPEN);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), qs_elev_time_to_floor_s(6.0, 4.0, 1.0) + p.elev_door_open_s, 1e-6);
    qs_status_t st;
    qs_asset_status(&s.a, &st, W(&s));
    CHECK(st.u.asset.floor == 2 && st.u.asset.door == QS_DOOR_OPEN && st.u.asset.speed_kmh == 0.0f);
    CHECK_NEAR(st.u.asset.height_m, 8.0, 1e-6);
    CHECK_NEAR(st.u.asset.pos_km, 4.4, 1e-6);
    sim_run(&s, 60.0);
    CHECK(s.a.state == QS_AS_SAFE && s.a.h_m == 8.0);
}

static void elevator_parks_moving_down(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = elev_cfg(6.0, -1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 0.5);                               /* now at 5.5 m going down */
    CHECK_NEAR(s.a.h_m, 5.5, 1e-9);
    decide(&s, 2);
    CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
    CHECK(s.a.h_m == 4.0 && qs_asset_floor(&s.a) == 1);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 1.5 + p.elev_door_open_s, 1e-6);
}

static void elevator_stationary_at_floor_parks_at_once(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = elev_cfg(4.0, 0);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);                               /* dwelling at floor 1, doors open */
    CHECK(s.a.edir == 0 && s.a.door == QS_DOOR_OPEN && s.a.h_m == 4.0);
    decide(&s, 2);
    CHECK(s.a.state == QS_AS_SAFE && s.a.t_safe_ns == s.a.t_cmd_ns);
    sim_run(&s, 30.0);
    CHECK(s.a.state == QS_AS_SAFE && s.a.h_m == 4.0 && s.a.door == QS_DOOR_OPEN);
    /* reset: back in service (dwell, then travel) */
    qs_asset_reset(&s.a, 0, W(&s), M(&s));
    CHECK(s.a.state == QS_AS_NORMAL);
    sim_run(&s, 10.0);
    CHECK(s.a.h_m != 4.0 || s.a.edir != 0 || s.a.dwell_s < p.elev_dwell_s);
}

static void elevator_level1_policy(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = elev_cfg(6.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    decide(&s, 1);
    sim_run(&s, 5.0);
    CHECK(s.a.state == QS_AS_NORMAL && s.a.level == 1 && s.a.t_safe_ns == 0);   /* default: continue */
    p.l1_elev_park = 1;
    sim_init(&s, &c, &p);
    decide(&s, 1);
    CHECK(s.a.state == QS_AS_COMMANDED);
    CHECK(sim_until(&s, QS_AS_SAFE, 10.0));
}

static void elevator_service_stays_in_shaft(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = elev_cfg(0.0, 0);
    sim_t s;
    sim_init(&s, &c, &p);
    double hmin = 1e9, hmax = -1e9;
    int floors_seen = 0;
    for (int i = 0; i < 12000; i++) {               /* 120 s */
        sim_run(&s, 0.01);
        if (s.a.h_m < hmin) hmin = s.a.h_m;
        if (s.a.h_m > hmax) hmax = s.a.h_m;
        if (s.a.edir == 0) floors_seen |= 1 << qs_asset_floor(&s.a);
    }
    CHECK(hmin >= 0.0 && hmax <= 8.0);
    CHECK(floors_seen == 7);                        /* visits floors 0, 1, 2 */
}

/* ------------------------------------------------------------------ escalator, doors */
static void escalator_stops(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = cfg_of(QS_AK_ESCALATOR, "X-CEN");
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(s.a.state == QS_AS_NORMAL && !strcmp(qs_asset_state_str(&s.a), "running"));
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 1.8, 1e-9);
    decide(&s, 1);
    sim_run(&s, 1.0);
    CHECK(s.a.state == QS_AS_NORMAL);                 /* default level 1: keeps running */
    decide(&s, 2);
    CHECK(s.a.state == QS_AS_COMMANDED && !strcmp(qs_asset_state_str(&s.a), "stopping"));
    CHECK(sim_until(&s, QS_AS_SAFE, 5.0));
    CHECK(!strcmp(qs_asset_state_str(&s.a), "stopped") && qs_asset_speed_kmh(&s.a) == 0.0);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 1.0, 1e-6);      /* 0.5 m/s at 0.5 m/s^2 */
    qs_asset_reset(&s.a, 0, W(&s), M(&s));
    sim_run(&s, 1.5);
    CHECK(s.a.state == QS_AS_NORMAL);
    CHECK_NEAR(qs_asset_speed_kmh(&s.a), 1.8, 1e-9);
    p.l1_esc_stop = 1;
    sim_init(&s, &c, &p);
    decide(&s, 1);
    CHECK(sim_until(&s, QS_AS_SAFE, 5.0));
}

static void doors_hold(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = cfg_of(QS_AK_DOORS, "D-CEN");
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    CHECK(s.a.state == QS_AS_NORMAL && !strcmp(qs_asset_state_str(&s.a), "normal") && s.a.door == QS_DOOR_CLOSED);
    s.t += 3 * MS;
    decide(&s, 2);
    CHECK(s.a.state == QS_AS_COMMANDED && !strcmp(qs_asset_state_str(&s.a), "holding"));
    CHECK(sim_until(&s, QS_AS_SAFE, 5.0));
    CHECK(!strcmp(qs_asset_state_str(&s.a), "held") && s.a.door == QS_DOOR_LOCKED);
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 0.5, 1e-6);
    qs_asset_reset(&s.a, 0, W(&s), M(&s));
    CHECK(s.a.state == QS_AS_NORMAL && s.a.door == QS_DOOR_CLOSED);
    p.l1_doors_hold = 1;
    p.doors_actuation_s = 1.2;
    sim_init(&s, &c, &p);
    decide(&s, 1);
    CHECK(sim_until(&s, QS_AS_SAFE, 5.0));
    CHECK_NEAR(since_s(s.a.t_safe_ns, s.a.t_cmd_ns), 1.2, 1e-6);
}

/* ------------------------------------------------------------------ fault */
static void missed_deadline_faults_fail_safe(void)
{
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c = train_cfg(3.0, 1);
    sim_t s;
    sim_init(&s, &c, &p);
    sim_run(&s, 1.0);
    s.t += 400 * MS;                                /* 400 ms without a step: within fault.tick_gap_ms */
    s.next_tick = s.t;
    s.next_hb = s.t;
    sim_run(&s, 0.0);
    CHECK(s.a.fault == 0);
    s.t += 600 * MS;                                /* the controller was stalled 600 ms */
    s.next_tick = s.t;
    s.next_hb = s.t;
    sim_run(&s, 0.0);
    CHECK(s.a.fault == 1 && s.a.state == QS_AS_FAULT && !strcmp(qs_asset_state_str(&s.a), "fault"));
    CHECK(s.a.n_faults == 1 && s.a.fault_why == QS_FAULT_DEADLINE);
    uint64_t t0 = W(&s);
    double v0 = qs_asset_speed_kmh(&s.a);
    CHECK(v0 > 70.0);
    for (int i = 0; i < 3000 && qs_asset_speed_kmh(&s.a) > 0; i++) sim_run(&s, 0.01);
    CHECK(qs_asset_speed_kmh(&s.a) == 0.0 && s.a.state == QS_AS_FAULT && s.a.t_safe_ns != 0);
    CHECK_NEAR(since_s(s.a.t_safe_ns, t0), v0 / 3.6 / 1.0, 0.001);    /* at the stop rate */
    qs_asset_reset(&s.a, 0, W(&s), M(&s));
    CHECK(s.a.fault == 0 && s.a.state == QS_AS_NORMAL);
    /* a fault declared by the glue */
    qs_asset_cfg_t d = cfg_of(QS_AK_DOORS, "D-CEN");
    sim_init(&s, &d, &p);
    qs_asset_fault(&s.a, QS_FAULT_RECV, W(&s), M(&s));
    CHECK(s.a.state == QS_AS_FAULT && s.a.fault_why == QS_FAULT_RECV);
    sim_run(&s, 1.0);
    CHECK(s.a.door == QS_DOOR_LOCKED && s.a.state == QS_AS_FAULT);
}

/* ------------------------------------------------------------------ conf */
static void policy_defaults_and_parse(void)
{
    qs_asset_policy_t p = pol();
    CHECK(p.train_cruise_kmh == 80.0 && p.train_slow_kmh == 40.0 && p.train_restricted_kmh == 25.0);
    CHECK(p.train_stop_decel == 1.0 && p.train_service_decel == 0.8 && p.train_accel == 0.8);
    CHECK(p.elev_speed == 1.0 && p.elev_floor_h == 4.0 && p.elev_floors == 3);
    CHECK(p.esc_speed == 0.5 && p.esc_stop_decel == 0.5 && p.doors_actuation_s == 0.5);
    CHECK(p.l1_elev_park == 0 && p.l1_esc_stop == 0 && p.l1_doors_hold == 0);
    CHECK(p.wd_recover_s == 0.5 && p.fault_gap_s == 0.5);
    char err[128];
    const char *ok = "# comment\n\n  train.slow_kmh = 30 \nlevel1.escalator=stop\nlevel1.elevator=park\n"
                     "level1.doors=hold\nwatchdog.recover_s=1\nfault.tick_gap_ms=800\nelevator.floors=5\r\n";
    CHECK(qs_asset_policy_parse(ok, &p, err, sizeof err) == 0);
    CHECK(p.train_slow_kmh == 30.0 && p.l1_esc_stop == 1 && p.l1_elev_park == 1 && p.l1_doors_hold == 1);
    CHECK(p.wd_recover_s == 1.0 && p.fault_gap_s == 0.8 && p.elev_floors == 5 && p.train_cruise_kmh == 80.0);
    qs_asset_policy_t q = p;
    const char *bad[] = { "bogus=1\n", "train.stop_decel_ms2=0\n", "level1.doors=maybe\n", "train.slow_kmh=abc\n",
                          "train.slow_kmh=100\n", "train.restricted_kmh=90\n", "escalator.stop_decel_ms2=1.5\n",
                          "elevator.floors=2.5\n", "train.slow_kmh\n", "fault.tick_gap_ms=50\n",
                          "train.cruise_kmh=20\n", "train.stop_decel_ms2=0.5\n" };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        err[0] = 0;
        int rc = qs_asset_policy_parse(bad[i], &p, err, sizeof err);
        CHECK(rc == -1 && err[0] != 0);
        if (rc != -1) printf("    accepted: %s", bad[i]);
    }
    CHECK(policy_eq(&p, &q));                       /* unchanged on error */
}

static const char *LINE_TXT =
    "# test line\n"
    "line=line-1,Harbour Line\n"
    "station=HBR,Harbour,0\n"
    "station=OLD,Old Town,2.2\n"
    "station=CEN,Central,4.4\n"
    "station=UNI,University,6.5\n"
    "asset=T1,train,pos_km=3.05,dir=1,speed_kmh=80\n"
    "asset=T2,train,station=UNI,dir=-1,cruise_kmh=70\n"
    "asset=E-CEN,elevator,station=CEN,height_m=6,dir=1\n"
    "asset=X-CEN,escalator,station=CEN\n"
    "asset=D-CEN,doors,station=CEN\n";

static void line_parse_and_cfg(void)
{
    static qs_line_t l;
    char err[128];
    CHECK(qs_line_parse(LINE_TXT, &l, err, sizeof err) == 0);
    CHECK(!strcmp(l.id, "line-1") && !strcmp(l.name, "Harbour Line") && l.n_st == 4 && l.n_as == 5);
    CHECK(!strcmp(l.st[1].name, "Old Town") && l.st[3].km == 6.5);
    CHECK(qs_line_find_station(&l, "CEN") == 2 && qs_line_find_asset(&l, "X-CEN") == 3 && qs_line_find_asset(&l, "Q") == -1);
    qs_asset_policy_t p = pol();
    qs_asset_cfg_t c;
    CHECK(qs_asset_cfg_from_line(&l, "T1", &p, &c, err, sizeof err) == 0);
    CHECK(c.kind == QS_AK_TRAIN && c.index == 0 && c.pos_km == 3.05 && c.dir == 1 && c.line_lo_km == 0.0 && c.line_hi_km == 6.5);
    CHECK(c.speed_kmh == 80.0);
    CHECK(qs_asset_cfg_from_line(&l, "T2", &p, &c, err, sizeof err) == 0);
    CHECK(c.pos_km == 6.5 && c.dir == -1 && c.cruise_kmh == 70.0 && c.speed_kmh < 0);
    qs_asset_t a;
    qs_asset_init(&a, &c, &p, W0, M0);
    CHECK_NEAR(qs_asset_speed_kmh(&a), 70.0, 1e-9);   /* starts at its cruise */
    CHECK(qs_asset_cfg_from_line(&l, "E-CEN", &p, &c, err, sizeof err) == 0);
    CHECK(c.kind == QS_AK_ELEVATOR && c.index == 2 && c.station_km == 4.4 && c.height_m == 6.0 && c.dir == 1);
    CHECK(qs_asset_cfg_from_line(&l, "D-CEN", &p, &c, err, sizeof err) == 0 && c.index == 4 && c.kind == QS_AK_DOORS);
    CHECK(qs_asset_cfg_from_line(&l, "nope", &p, &c, err, sizeof err) == -1);
    static qs_line_t l2;                            /* parses, but the train cannot stop before B */
    CHECK(qs_line_parse("station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,pos_km=0.9,dir=1\n", &l2, err, sizeof err) == 0);
    CHECK(qs_asset_cfg_from_line(&l2, "T1", &p, &c, err, sizeof err) == -1 && strstr(err, "terminal") != NULL);
    const char *bad[] = {
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,station=Z\n",          /* unknown station */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,pos_km=0.5\nasset=T1,doors,station=A\n", /* dup id */
        "station=A,Alpha,2\nstation=B,Beta,1\n",                                     /* not ascending */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,pos_km=3\n",            /* off the line */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,tram,station=A\n",            /* kind */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=E1,elevator\n",                  /* no station */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,station=A,dir=2\n",     /* dir */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T 1,train,station=A\n",          /* id charset */
        "station=A,Alpha,0\nstation=B,Beta,1\nasset=T1,train,station=A,colour=red\n",/* unknown field */
        "station=A,Alpha,0\n",                                                       /* < 2 stations */
        "station=A,Alpha,0\nstation=B,Beta,1\nwhat=1\n",                             /* unknown key */
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        err[0] = 0;
        int rc = qs_line_parse(bad[i], &l, err, sizeof err);
        CHECK(rc == -1 && err[0] != 0);
        if (rc != -1) printf("    accepted: %s\n", bad[i]);
    }
}

static char *slurp(const char *path)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    static char buf[16384];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = 0;
    return buf;
}

static const char *g_conf_dir;

static void shipped_conf_files(void)
{
    if (!g_conf_dir) { printf("  SKIP shipped_conf_files (no conf dir given)\n"); return; }
    char path[512], err[128];
    snprintf(path, sizeof path, "%s/line.conf", g_conf_dir);
    char *t = slurp(path);
    CHECK(t != NULL);
    if (!t) return;
    static qs_line_t l;
    int rc = qs_line_parse(t, &l, err, sizeof err);
    CHECK(rc == 0);
    if (rc) { printf("    %s: %s\n", path, err); return; }
    CHECK(l.n_st == 6 && l.st[l.n_st - 1].km >= 10.0 && l.st[l.n_st - 1].km <= 14.0);
    int nk[4] = { 0 }, st = -2, same = 1;
    for (int i = 0; i < l.n_as; i++) {
        nk[l.as[i].kind]++;
        if (l.as[i].kind != QS_AK_TRAIN) { if (st == -2) st = l.as[i].station; else if (st != l.as[i].station) same = 0; }
    }
    CHECK(nk[QS_AK_TRAIN] == 2 && nk[QS_AK_ELEVATOR] == 1 && nk[QS_AK_ESCALATOR] == 1 && nk[QS_AK_DOORS] == 1);
    CHECK(same && st >= 0);                         /* station assets share one station */
    qs_asset_policy_t p = pol();
    snprintf(path, sizeof path, "%s/policy.conf", g_conf_dir);
    t = slurp(path);
    CHECK(t != NULL);
    if (t) {
        rc = qs_asset_policy_parse(t, &p, err, sizeof err);
        CHECK(rc == 0);
        if (rc) printf("    %s: %s\n", path, err);
        qs_asset_policy_t d = pol();
        CHECK(policy_eq(&p, &d));                   /* the shipped file states the compiled defaults */
    }
    for (int i = 0; i < l.n_as; i++) {
        qs_asset_cfg_t c;
        CHECK(qs_asset_cfg_from_line(&l, l.as[i].id, &p, &c, err, sizeof err) == 0);
    }
    printf("  line %s \"%s\": %d stations, %d assets\n", l.id, l.name, l.n_st, l.n_as);
}

int main(int argc, char **argv)
{
    g_conf_dir = argc > 1 ? argv[1] : NULL;
    TH_RUN(state_names_match_protocol_table);
    TH_RUN(train_level2_stops_in_22s_246m);
    TH_RUN(train_level1_slows_then_escalates_to_2);
    TH_RUN(levels_are_raise_only);
    TH_RUN(watchdog_trips_at_200ms_train_to_25kmh);
    TH_RUN(watchdog_other_kinds_show_degraded);
    TH_RUN(safe_state_held_under_watchdog);
    TH_RUN(watchdog_recovery);
    TH_RUN(reset_returns_to_normal);
    TH_RUN(restart_adopts_level_from_heartbeat);
    TH_RUN(train_line_ends);
    TH_RUN(reset_refused_right_after_decision);
    TH_RUN(stale_heartbeat_after_decision_ignored);
    TH_RUN(forced_reset_with_watchdog_tripped);
    TH_RUN(resume_mid_braking_from_snapshot);
    TH_RUN(resume_rejects_bad_snapshots);
    TH_RUN(elevator_parks_moving_up);
    TH_RUN(elevator_parks_moving_down);
    TH_RUN(elevator_stationary_at_floor_parks_at_once);
    TH_RUN(elevator_level1_policy);
    TH_RUN(elevator_service_stays_in_shaft);
    TH_RUN(escalator_stops);
    TH_RUN(doors_hold);
    TH_RUN(missed_deadline_faults_fail_safe);
    TH_RUN(policy_defaults_and_parse);
    TH_RUN(line_parse_and_cfg);
    TH_RUN(shipped_conf_files);
    TH_DONE();
}
