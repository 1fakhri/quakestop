/* Host tests: statusd core (statusd/state.c): binary status fixtures -> exact JSON lines (shapes of
 * console/fixtures/dev-ridgecrest.jsonl, which the console renders), budget math on a
 * Ridgecrest-like replay, provisional then final budgets, ordering at replay end, the event ring,
 * event ids, settings flow, the wave decimator and event.conf.
 *
 *   test_state [emit.jsonl [golden.jsonl]]
 * emit.jsonl: the bridge-acceptance stream (what one client receives during the Ridgecrest-like
 * replay) is written there; golden.jsonl (console/fixtures/statusd-core.jsonl, committed) must be
 * byte-identical, so the vitest under console/ that feeds it through the bridge's StatusdClient
 * always tests what this core emits. Regenerate: make HOST=1 statusd-golden. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "tharness.h"
#include "state.h"
#include "cmd.h"
#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define BOOT "0123abcd4567ef89"
static const char *LINE_TXT =
    "line=line-1,Ridgeway Line\n"
    "station=HBR,Harbour,0\n"
    "station=CEN,Central,4.4\n"
    "station=RDG,Ridgeway,11.6\n"
    "asset=T1,train,pos_km=3.05,dir=1,speed_kmh=80\n"
    "asset=E-CEN,elevator,station=CEN,height_m=2.6,dir=1\n"
    "asset=X-CEN,escalator,station=CEN\n"
    "asset=D-CEN,doors,station=CEN\n";
static const char STS[3][QS_DET_NAME_MAX] = { "CI.LRL", "CI.SRT", "CI.WBM" };

/* ---- captured lines ---- */
#define CAP_MAX (1 << 20)
static char cap[CAP_MAX];
static size_t cap_len;
static int cap_n;
static size_t cap_off[4096];
static FILE *emit_file;
static void cap_reset(void) { cap_len = 0; cap_n = 0; }
static void cap_fn(void *ctx, const char *l, size_t n)
{
    (void)ctx;
    if (cap_len + n + 1 >= CAP_MAX || cap_n >= 4096) return;
    cap_off[cap_n++] = cap_len;
    memcpy(cap + cap_len, l, n);
    cap_len += n;
    cap[cap_len++] = 0;            /* each captured line is its own string */
    if (emit_file) fwrite(l, 1, n, emit_file);
}
static const char *cap_line(int i) { return i < cap_n ? cap + cap_off[i] : ""; }
static int cap_find(const char *needle, int from)
{
    for (int i = from; i < cap_n; i++) if (strstr(cap_line(i), needle)) return i;
    return -1;
}
/* line i without its trailing newline, for exact comparisons */
static int line_is(int i, const char *want)
{
    const char *l = cap_line(i);
    size_t n = strcspn(l, "\n");
    int ok = strlen(want) == n && !memcmp(l, want, n);
    if (!ok) printf("    line %d:\n      got  %.*s\n      want %s\n", i, (int)n, l, want);
    return ok;
}

static qs_sd_t sd;
static qs_line_t line;
static qs_det_settings_t set0;

static void setup(void)
{
    char err[128];
    memset(&line, 0, sizeof line);
    if (qs_line_parse(LINE_TXT, &line, err, sizeof err) != 0) { printf("line.conf: %s\n", err); exit(2); }
    qs_det_settings_default(&set0);
    qs_sd_init(&sd, BOOT, &line, QS_CFG_DENSE, STS, 3, &set0, 0, cap_fn, NULL);
    cap_reset();
}

/* ---- binary fixtures ---- */
static const uint64_t W0 = 1765400000000000000ull;      /* replay sample 0 on the wall clock */
#define MS(x) ((uint64_t)((x) * 1000000.0 + 0.5))

static qs_replay_status_t replay_msg(uint32_t phase, uint64_t t)
{
    qs_replay_status_t r;
    memset(&r, 0, sizeof r);
    r.type = QS_ST_REPLAY;
    r.t_ns = t;
    r.phase = phase;
    r.n_stations = 3;
    r.t0_ns = W0;
    r.speed = 1.0f;
    snprintf(r.corpus_id, sizeof r.corpus_id, "hero-ridgecrest-38457511");
    return r;
}
static qs_trigger_status_t trig_msg(int st, uint64_t t, uint64_t ev_ns, uint32_t seq, float ratio, int first)
{
    qs_trigger_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_TRIGGER;
    m.source = (uint16_t)st;
    m.event_seq = seq;
    m.t_ns = t;
    m.event_ns = ev_ns;
    m.ratio = ratio;
    m.first = (uint8_t)first;
    m.onsite_armed = 1;
    return m;
}
static qs_decision_status_t dec_msg(int level, int prev, uint64_t t, uint64_t ev_ns, uint32_t seq, int mode)
{
    qs_decision_status_t d;
    memset(&d, 0, sizeof d);
    d.type = QS_ST_DECISION;
    d.source = 1;
    d.event_seq = seq;
    d.t_ns = t;
    d.event_ns = ev_ns;
    d.t_data_ns = t - MS(5);
    d.level = level;
    d.prev_level = prev;
    d.est_mmi = 6.33f;
    d.pd_cm = 0.41f;
    d.tau_c_s = 1.7f;
    d.picks_mask = 3;
    d.healthy_mask = 7;
    d.n_picks = 2;
    d.vote_k = 2;
    d.vote_n = 3;
    d.mode = (uint8_t)mode;
    d.cfg_mode = QS_CFG_DENSE;
    return d;
}
static qs_status_t asset_msg(int idx, int kind, int state, uint64_t t, uint64_t t_cmd, uint64_t t_safe, int level,
                             int src, float speed, float pos, int dir, int floor)
{
    qs_status_t s;
    memset(&s, 0, sizeof s);
    s.type = QS_ST_ASSET;
    s.source = (uint16_t)idx;
    s.t_ns = t;
    snprintf(s.u.asset.id, sizeof s.u.asset.id, "%s", line.as[idx].id);
    s.u.asset.t_cmd_ns = t_cmd;
    s.u.asset.t_safe_ns = t_safe;
    s.u.asset.speed_kmh = speed;
    s.u.asset.pos_km = pos;
    s.u.asset.kind = (uint8_t)kind;
    s.u.asset.state = (uint8_t)state;
    s.u.asset.level = (uint8_t)level;
    s.u.asset.cmd_level = (uint8_t)level;
    s.u.asset.cmd_src = (uint8_t)src;
    s.u.asset.dir = (int8_t)dir;
    s.u.asset.floor = (int8_t)floor;
    return s;
}
static qs_det_note_t note_msg(int kind, uint32_t seq, uint64_t t, int a, int b)
{
    qs_det_note_t n;
    memset(&n, 0, sizeof n);
    n.type = QS_ST_DETNOTE;
    n.event_seq = seq;
    n.t_ns = t;
    n.kind = (uint16_t)kind;
    n.a = a;
    n.b = b;
    snprintf(n.text, sizeof n.text, "note");
    return n;
}
#define SEND(m, now) qs_sd_dispatch(&sd, &(m), sizeof(m), (now))

static qs_event_meta_t ridgecrest_meta(void)
{
    qs_event_meta_t m;
    char err[96];
    const char *txt = "# event.conf\norigin_ns=5000000000\nt_strong_ns=14500000000\nsite_station=CI.SRT\n"
                      "label=stop\nmag=7.1\nname=Ridgecrest\nsite_mode=fixed\nlink_delay_ms=0\n";
    if (qs_event_meta_parse(txt, &m, err, sizeof err) != 0) { printf("meta: %s\n", err); exit(2); }
    return m;
}

/* The Ridgecrest-like replay (dev-ridgecrest.jsonl timings): origin 5.0 s, picks SRT 7.32 s and
 * LRL 9.19 s, level-2 vote decision at 9.1931 s, link 120 ms, commands 196/266/377/490 us later,
 * safe states, a third pick (WBM) after the decision, replay END at 29.29 s. */
static const uint64_t T_TRIG1 = W0 + 7320000000ull, T_TRIG2 = W0 + 9190000000ull, T_DEC = W0 + 9193100000ull;
static void run_ridgecrest(int with_end)
{
    qs_event_meta_t meta = ridgecrest_meta();
    qs_replay_status_t rs = replay_msg(QS_REPLAY_START, W0 - MS(200));
    qs_sd_on_replay(&sd, &rs, &meta, W0 - MS(199));
    /* idle state before the event: assets heard from */
    qs_status_t a0 = asset_msg(0, QS_AK_TRAIN, QS_AS_NORMAL, W0, 0, 0, 0, QS_CMD_NONE, 80, 3.05f, 1, -1);
    qs_status_t a1 = asset_msg(1, QS_AK_ELEVATOR, QS_AS_NORMAL, W0, 0, 0, 0, QS_CMD_NONE, 1.0f, 4.4f, 1, 1);
    qs_status_t a2 = asset_msg(2, QS_AK_ESCALATOR, QS_AS_NORMAL, W0, 0, 0, 0, QS_CMD_NONE, 1.8f, 4.4f, 0, -1);
    qs_status_t a3 = asset_msg(3, QS_AK_DOORS, QS_AS_NORMAL, W0, 0, 0, 0, QS_CMD_NONE, 0, 4.4f, 0, -1);
    SEND(a0, W0 + MS(1)); SEND(a1, W0 + MS(1)); SEND(a2, W0 + MS(1)); SEND(a3, W0 + MS(1));
    float z[5] = { -0.000392595f, -0.000267738f, -0.000278773f, 0.0000722854f, 0.0000652818f };
    qs_sd_wave(&sd, W0 + MS(100), 1, W0, z, 5, 1.83f, 120000000);   /* SRT: link 120 ms */
    qs_sd_tick(&sd, W0 + MS(100));
    qs_trigger_status_t t1 = trig_msg(1, T_TRIG1, T_TRIG1, 4, 5.21f, 1);
    SEND(t1, T_TRIG1 + MS(2));
    qs_trigger_status_t t2 = trig_msg(0, T_TRIG2, T_TRIG1, 4, 6.02f, 0);
    SEND(t2, T_TRIG2 + MS(2));
    qs_decision_status_t d = dec_msg(2, 0, T_DEC, T_TRIG1, 4, QS_DMODE_VOTE);
    SEND(d, T_DEC + MS(1));
    /* commands land: train 196 us, doors 266, escalator 377, elevator 490 */
    qs_status_t c0 = asset_msg(0, QS_AK_TRAIN, QS_AS_COMMANDED, T_DEC + 300000, T_DEC + 196000, 0, 2, QS_CMD_DECISION, 80, 3.2543f, 1, -1);
    qs_status_t c3 = asset_msg(3, QS_AK_DOORS, QS_AS_COMMANDED, T_DEC + 300000, T_DEC + 266000, 0, 2, QS_CMD_DECISION, 0, 4.4f, 0, -1);
    qs_status_t c2 = asset_msg(2, QS_AK_ESCALATOR, QS_AS_COMMANDED, T_DEC + 400000, T_DEC + 377000, 0, 2, QS_CMD_DECISION, 1.8f, 4.4f, 0, -1);
    qs_status_t c1 = asset_msg(1, QS_AK_ELEVATOR, QS_AS_COMMANDED, T_DEC + 500000, T_DEC + 490000, 0, 2, QS_CMD_DECISION, 1.0f, 4.4f, 1, 1);
    SEND(c0, T_DEC + MS(0.4)); SEND(c3, T_DEC + MS(0.4)); SEND(c2, T_DEC + MS(0.5)); SEND(c1, T_DEC + MS(0.6));
    /* the same status again (100 ms periodic): no new asset line */
    SEND(c0, T_DEC + MS(100.4));
    qs_sd_tick(&sd, T_DEC + MS(100.5));
    qs_trigger_status_t t3 = trig_msg(2, W0 + 10980000000ull, T_TRIG1, 4, 5.5f, 0);
    SEND(t3, W0 + 10980000000ull + MS(2));
    /* safe states */
    qs_status_t s3 = asset_msg(3, QS_AK_DOORS, QS_AS_SAFE, T_DEC + MS(320.3), T_DEC + 266000, T_DEC + MS(320.266), 2, QS_CMD_DECISION, 0, 4.4f, 0, -1);
    qs_status_t s2 = asset_msg(2, QS_AK_ESCALATOR, QS_AS_SAFE, T_DEC + MS(1500.4), T_DEC + 377000, T_DEC + MS(1500.377), 2, QS_CMD_DECISION, 0, 4.4f, 0, -1);
    qs_status_t s1 = asset_msg(1, QS_AK_ELEVATOR, QS_AS_SAFE, T_DEC + MS(2000.5), T_DEC + 490000, T_DEC + MS(2000.49), 2, QS_CMD_DECISION, 0, 4.4f, 0, 2);
    qs_status_t s0 = asset_msg(0, QS_AK_TRAIN, QS_AS_SAFE, T_DEC + MS(17094.1), T_DEC + 196000, T_DEC + MS(17094.0), 2, QS_CMD_DECISION, 0, 3.4442f, 1, -1);
    SEND(s3, T_DEC + MS(320.4)); SEND(s2, T_DEC + MS(1500.5)); SEND(s1, T_DEC + MS(2000.6)); SEND(s0, T_DEC + MS(17094.2));
    /* detector closes its event 20 s after the last pick: during a replay the event stays open */
    qs_det_note_t en = note_msg(QS_DN_EVENT_END, 4, W0 + 31000000000ull, 2, 0);
    en.event_ns = T_TRIG1;               /* as the detector sends it (note(): the open event's ev_ns) */
    if (with_end) {
        qs_replay_status_t re = replay_msg(QS_REPLAY_END, W0 + 29287350000ull);
        re.pkts_sent = 900;
        SEND(re, W0 + 29287350000ull + MS(1));
        SEND(en, W0 + 31000000000ull);   /* after the close: a late message of a closed event */
    }
}

/* ------------------------------------------------------------------ tests */
static void event_id_format(void)
{
    char id[QS_SD_ID_MAX];
    qs_sd_event_id(BOOT, 1765400007320999999ull, id, sizeof id);
    CHECK(!strcmp(id, "ev-1765400007320-0123ab"));
    qs_sd_event_id("ffffff0000000000", 1000000ull, id, sizeof id);
    CHECK(!strcmp(id, "ev-1-ffffff"));
}

static void hello_and_connect_lines(void)
{
    setup();
    qs_process_status_t p;
    memset(&p, 0, sizeof p);
    p.type = QS_ST_PROCESS;
    p.pid = 4107;
    p.prio = 60;
    p.policy = QS_POL_FIFO;
    p.state = QS_PROC_RUNNING;
    snprintf(p.name, sizeof p.name, "detector");
    SEND(p, 1000);
    CHECK(cap_n == 1 && line_is(0, "{\"type\":\"process\",\"seq\":0,\"t\":\"1000\",\"name\":\"detector\",\"pid\":4107,"
                                   "\"prio\":60,\"policy\":\"FIFO\",\"state\":\"running\",\"restarts\":0}"));
    SEND(p, 1001);                       /* unchanged: no line */
    CHECK(cap_n == 1);
    cap_reset();
    qs_sd_connect(&sd, 2000, cap_fn, NULL);
    CHECK(cap_n == 3);
    CHECK(line_is(0, "{\"type\":\"hello\",\"seq\":1,\"t\":\"2000\",\"version\":1,\"boot_id\":\"0123abcd4567ef89\",\"mode\":\"dense\","
                     "\"stations\":[{\"id\":\"CI.LRL\",\"net\":\"CI\",\"sta\":\"LRL\"},{\"id\":\"CI.SRT\",\"net\":\"CI\",\"sta\":\"SRT\"},"
                     "{\"id\":\"CI.WBM\",\"net\":\"CI\",\"sta\":\"WBM\"}],"
                     "\"assets\":[{\"id\":\"T1\",\"kind\":\"train\"},{\"id\":\"E-CEN\",\"kind\":\"elevator\",\"station\":\"CEN\"},"
                     "{\"id\":\"X-CEN\",\"kind\":\"escalator\",\"station\":\"CEN\"},{\"id\":\"D-CEN\",\"kind\":\"doors\",\"station\":\"CEN\"}],"
                     "\"settings\":{\"sta_s\":0.2,\"lta_s\":10,\"trigger_ratio\":5,\"detrig_ratio\":2,\"vote_k\":2,\"vote_window_s\":3,"
                     "\"mmi_slow\":3,\"mmi_stop\":4,\"event_close_s\":20,\"spike_veto\":false,\"glitch_veto\":true},"
                     "\"line\":{\"id\":\"line-1\",\"name\":\"Ridgeway Line\",\"stations\":[{\"id\":\"HBR\",\"name\":\"Harbour\",\"km\":0},"
                     "{\"id\":\"CEN\",\"name\":\"Central\",\"km\":4.4},{\"id\":\"RDG\",\"name\":\"Ridgeway\",\"km\":11.6}]}}"));
    CHECK(line_is(1, "{\"type\":\"settings\",\"seq\":2,\"t\":\"2000\",\"settings\":{\"sta_s\":0.2,\"lta_s\":10,\"trigger_ratio\":5,"
                     "\"detrig_ratio\":2,\"vote_k\":2,\"vote_window_s\":3,\"mmi_slow\":3,\"mmi_stop\":4,\"event_close_s\":20,"
                     "\"spike_veto\":false,\"glitch_veto\":true},\"settings_rev\":0}"));
    CHECK(line_is(2, "{\"type\":\"process\",\"seq\":3,\"t\":\"2000\",\"name\":\"detector\",\"pid\":4107,"
                     "\"prio\":60,\"policy\":\"FIFO\",\"state\":\"running\",\"restarts\":0}"));
    /* supervisor fields (Task 7): last_restart (ns string), backoff_ms, storm, optional/missing;
     * each only when set, so a plain running line stays as above */
    cap_reset();
    qs_process_status_t q = p;
    snprintf(q.name, sizeof q.name, "crasher-with-a-31-char-name-xyz");
    q.pid = 4294967295u;
    q.prio = 254;
    q.policy = QS_POL_OTHER;
    q.state = QS_PROC_BACKOFF;
    q.restarts = 4294967295u;
    q.last_restart_ns = 18446744073709551615ull;
    q.backoff_ms = 5000;
    q.flags = QS_PROC_F_STORM | QS_PROC_F_OPTIONAL | QS_PROC_F_MISSING;
    SEND(q, 3000);
    CHECK(cap_n == 1 && line_is(0, "{\"type\":\"process\",\"seq\":4,\"t\":\"3000\",\"name\":\"crasher-with-a-31-char-name-xyz\","
                                   "\"pid\":4294967295,\"prio\":254,\"policy\":\"OTHER\",\"state\":\"backoff\",\"restarts\":4294967295,"
                                   "\"last_restart\":\"18446744073709551615\",\"backoff_ms\":5000,\"storm\":true,\"optional\":true,"
                                   "\"missing\":true}"));
    CHECK(cap_n == 1 && strlen(cap_line(0)) <= QS_SD_PROCLINE_MAX);
    SEND(q, 3001);                       /* unchanged */
    CHECK(cap_n == 1);
    q.backoff_ms = 2500;                 /* a field-only change is a change */
    SEND(q, 3002);
    CHECK(cap_n == 2 && strstr(cap_line(1), "\"backoff_ms\":2500"));
    q.flags = 0;
    q.backoff_ms = 0;
    SEND(q, 3003);
    CHECK(cap_n == 3 && !strstr(cap_line(2), "storm") && !strstr(cap_line(2), "backoff_ms") && strstr(cap_line(2), "last_restart"));
    snprintf(q.name, sizeof q.name, "bad\"name");     /* outside [A-Za-z0-9_.-]: dropped */
    SEND(q, 3004);
    CHECK(cap_n == 3);
    /* sparse mode */
    qs_sd_init(&sd, BOOT, &line, QS_CFG_ONSITE, STS, 3, &set0, 0, cap_fn, NULL);
    cap_reset();
    qs_sd_connect(&sd, 1, cap_fn, NULL);
    CHECK(strstr(cap_line(0), "\"mode\":\"sparse\""));
}

static void golden_event_lines(void)
{
    setup();
    run_ridgecrest(1);
    int i;
    i = cap_find("\"type\":\"replay\"", 0);
    CHECK(i == 0 && line_is(0, "{\"type\":\"replay\",\"seq\":0,\"t\":\"1765399999801000000\",\"phase\":\"start\","
                               "\"corpus_id\":\"hero-ridgecrest-38457511\"}"));
    i = cap_find("\"type\":\"wave\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"wave\",\"seq\":1,\"t\":\"1765400000100000000\",\"station\":\"CI.SRT\","
                              "\"t0\":\"1765400000000000000\",\"rate_hz\":50,\"z\":[-0.000392595,-0.000267738,-0.000278773,"
                              "7.22854e-05,6.52818e-05],\"ratio\":1.83}"));
    i = cap_find("\"type\":\"state\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"state\",\"seq\":2,\"t\":\"1765400000100000000\",\"level\":0,\"detecting\":false,"
                              "\"stations\":[{\"id\":\"CI.LRL\",\"flags\":0,\"ratio\":0},{\"id\":\"CI.SRT\",\"flags\":0,\"ratio\":1.83},"
                              "{\"id\":\"CI.WBM\",\"flags\":0,\"ratio\":0}],"
                              "\"assets\":[{\"id\":\"T1\",\"state\":\"running\",\"speed_kmh\":80,\"pos_km\":3.05,\"dir\":1},"
                              "{\"id\":\"E-CEN\",\"state\":\"in_service\",\"floor\":1},{\"id\":\"X-CEN\",\"state\":\"running\",\"speed_kmh\":1.8},"
                              "{\"id\":\"D-CEN\",\"state\":\"normal\"}],\"settings_rev\":0}"));
    i = cap_find("\"type\":\"trigger\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"trigger\",\"seq\":3,\"t\":\"1765400007322000000\",\"event_id\":\"ev-1765400007320-0123ab\","
                              "\"station\":\"CI.SRT\",\"t_trigger\":\"1765400007320000000\",\"ratio\":5.21}"));
    i = cap_find("\"type\":\"decision\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"decision\",\"seq\":5,\"t\":\"1765400009194100000\",\"event_id\":\"ev-1765400007320-0123ab\","
                              "\"level\":2,\"mode\":\"vote\",\"est_mmi\":6.33,\"t_decision\":\"1765400009193100000\","
                              "\"mode_fallback\":false,\"escalated_by_ai\":false,\"settings_rev\":0}"));
    CHECK(line_is(i + 1, "{\"type\":\"budget\",\"seq\":6,\"t\":\"1765400009194100000\",\"event_id\":\"ev-1765400007320-0123ab\","
                         "\"final\":false,\"wave_s\":2.32,\"link_ms\":120,\"vote_s\":1.873,\"decide_to_cmd_us\":{},"
                         "\"warning_s\":5.307}"));
    CHECK(line_is(i + 2, "{\"type\":\"asset\",\"seq\":7,\"t\":\"1765400009193500000\",\"event_id\":\"ev-1765400007320-0123ab\","
                         "\"asset\":\"T1\",\"t_cmd\":\"1765400009193296000\",\"decide_to_cmd_us\":196,\"state\":\"braking\","
                         "\"speed_kmh\":80,\"pos_km\":3.2543,\"dir\":1}"));
    CHECK(line_is(i + 3, "{\"type\":\"budget\",\"seq\":8,\"t\":\"1765400009193500000\",\"event_id\":\"ev-1765400007320-0123ab\","
                         "\"final\":false,\"wave_s\":2.32,\"link_ms\":120,\"vote_s\":1.873,\"decide_to_cmd_us\":{\"T1\":196},"
                         "\"worst_us\":196,\"warning_s\":5.307}"));
    i = cap_find("\"asset\":\"E-CEN\",\"t_cmd\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"asset\",\"seq\":13,\"t\":\"1765400009193700000\",\"event_id\":\"ev-1765400007320-0123ab\","
                              "\"asset\":\"E-CEN\",\"t_cmd\":\"1765400009193590000\",\"decide_to_cmd_us\":490,\"state\":\"parking\",\"floor\":1}"));
    i = cap_find("\"state\":\"held\"", 0);
    CHECK(i > 0 && line_is(i, "{\"type\":\"asset\",\"seq\":17,\"t\":\"1765400009513500000\",\"event_id\":\"ev-1765400007320-0123ab\","
                              "\"asset\":\"D-CEN\",\"t_cmd\":\"1765400009193366000\",\"t_safe\":\"1765400009513366000\",\"state\":\"held\"}"));
    /* final budget, event, replay end: in that order, consecutive seq */
    int b = cap_find("\"final\":true", 0);
    CHECK(b > 0 && line_is(b, "{\"type\":\"budget\",\"seq\":21,\"t\":\"1765400029288350000\",\"event_id\":\"ev-1765400007320-0123ab\","
                              "\"final\":true,\"wave_s\":2.32,\"link_ms\":120,\"vote_s\":1.873,"
                              "\"decide_to_cmd_us\":{\"T1\":196,\"E-CEN\":490,\"X-CEN\":377,\"D-CEN\":266},\"worst_us\":490,"
                              "\"warning_s\":5.307}"));
    CHECK(line_is(b + 1, "{\"type\":\"event\",\"seq\":22,\"t\":\"1765400029288350000\",\"id\":\"ev-1765400007320-0123ab\","
                         "\"event\":{\"id\":\"ev-1765400007320-0123ab\",\"source\":\"replay\",\"corpus_id\":\"hero-ridgecrest-38457511\","
                         "\"started_at\":1765400007320,"
                         "\"picks\":[{\"station\":\"CI.SRT\",\"t\":\"1765400007320000000\"},{\"station\":\"CI.LRL\",\"t\":\"1765400009190000000\"},"
                         "{\"station\":\"CI.WBM\",\"t\":\"1765400010980000000\"}],"
                         "\"vote\":{\"k\":2,\"n\":3,\"stations\":[\"CI.SRT\",\"CI.LRL\"]},\"forecast\":[],"
                         "\"decision\":{\"t\":\"1765400009193100000\",\"mode\":\"vote\",\"level\":2,\"intensity\":6.33},"
                         "\"commands\":[{\"asset_id\":\"T1\",\"t_cmd\":\"1765400009193296000\",\"t_safe\":\"1765400026287100000\"},"
                         "{\"asset_id\":\"E-CEN\",\"t_cmd\":\"1765400009193590000\",\"t_safe\":\"1765400011193590000\"},"
                         "{\"asset_id\":\"X-CEN\",\"t_cmd\":\"1765400009193477000\",\"t_safe\":\"1765400010693477000\"},"
                         "{\"asset_id\":\"D-CEN\",\"t_cmd\":\"1765400009193366000\",\"t_safe\":\"1765400009513366000\"}],"
                         "\"budget\":{\"wave_s\":2.32,\"link_ms\":120,\"vote_s\":1.873,"
                         "\"decide_to_cmd_us\":{\"T1\":196,\"E-CEN\":490,\"X-CEN\":377,\"D-CEN\":266},\"decide_to_cmd_us_worst\":490,"
                         "\"warning_s\":5.307},\"health_flags\":[],\"final_level\":2,\"escalated_by_ai\":false,\"mode_fallback\":false,"
                         "\"settings_rev\":0,\"label\":\"stop\",\"mag\":7.1,\"name\":\"Ridgecrest\",\"site_mode\":\"fixed\"}}"));
    CHECK(line_is(b + 2, "{\"type\":\"replay\",\"seq\":23,\"t\":\"1765400029288350000\",\"phase\":\"end\","
                         "\"event_id\":\"ev-1765400007320-0123ab\",\"corpus_id\":\"hero-ridgecrest-38457511\"}"));
    CHECK(b + 3 == cap_n);                      /* the late EVENT_END emitted nothing */
    CHECK(sd.n_late == 1);
    /* seq: +1 per line */
    int seq_ok = 1;
    for (int k = 0; k < cap_n; k++) {
        char want[32];
        snprintf(want, sizeof want, "\"seq\":%d,", k);
        if (!strstr(cap_line(k), want)) seq_ok = 0;
    }
    CHECK(seq_ok);
}

static void budget_math(void)
{
    setup();
    run_ridgecrest(0);
    int b = -1;
    for (int k = cap_n - 1; k >= 0; k--) if (strstr(cap_line(k), "\"type\":\"budget\"")) { b = k; break; }
    CHECK(b > 0 && strstr(cap_line(b), "\"final\":false") && strstr(cap_line(b), "\"worst_us\":490"));
    /* the event holds the numbers */
    CHECK_NEAR((double)(T_TRIG1 - W0 - 5000000000ull) / 1e9, 2.32, 1e-9);      /* wave_s */
    CHECK_NEAR(sd.ev.link_ms, 120.0, 1e-9);
    CHECK(sd.ev.as[0].have_d2c && sd.ev.as[0].d2c_us == 196);
    CHECK(sd.ev.as[3].have_d2c && sd.ev.as[3].d2c_us == 266);
    CHECK(sd.level == 2 && sd.ev.open && !sd.ev.ended);

    /* a heartbeat-adopted level stays out of the budget; a level-1 then level-2 asset uses the
     * level-2 decision; speed 2 halves the origin offset; level 2 but no t_strong -> warning_s null */
    setup();
    qs_event_meta_t m = ridgecrest_meta();
    m.have_strong = 0;
    qs_replay_status_t rs = replay_msg(QS_REPLAY_START, W0);
    rs.speed = 2.0f;
    qs_sd_on_replay(&sd, &rs, &m, W0);
    uint64_t tt = W0 + 3000000000ull;            /* origin at 2.5 s wall (5 s / 2) */
    qs_trigger_status_t t1 = trig_msg(1, tt, tt, 9, 5.0f, 1);
    SEND(t1, tt);
    qs_decision_status_t d1 = dec_msg(1, 0, tt + MS(500), tt, 9, QS_DMODE_ONSITE);
    d1.mode_fallback = 1;
    SEND(d1, tt + MS(500));
    qs_status_t hb = asset_msg(2, QS_AK_ESCALATOR, QS_AS_COMMANDED, tt + MS(501), tt + MS(500.2), 0, 1, QS_CMD_HEARTBEAT, 1.8f, 4.4f, 0, -1);
    SEND(hb, tt + MS(501));
    qs_decision_status_t d2 = dec_msg(2, 1, tt + MS(900), tt, 9, QS_DMODE_FORECAST);
    d2.escalated_by_ai = 1;
    SEND(d2, tt + MS(900));
    qs_status_t tr = asset_msg(0, QS_AK_TRAIN, QS_AS_COMMANDED, tt + MS(901), tt + MS(900) + 250000, 0, 2, QS_CMD_DECISION, 70, 3.1f, 1, -1);
    SEND(tr, tt + MS(901));
    CHECK(sd.ev.as[2].have_cmd && !sd.ev.as[2].have_d2c);
    CHECK(sd.ev.as[0].have_d2c && sd.ev.as[0].d2c_us == 250);
    int k = cap_find("\"worst_us\":250", 0);
    CHECK(k > 0 && strstr(cap_line(k), "\"wave_s\":0.5,") && strstr(cap_line(k), "\"vote_s\":0.5,") &&
          strstr(cap_line(k), "\"decide_to_cmd_us\":{\"T1\":250}") && strstr(cap_line(k), "\"warning_s\":null"));
    int dl = cap_find("\"mode\":\"forecast\"", 0);
    CHECK(dl > 0 && strstr(cap_line(dl), "\"escalated_by_ai\":true"));
    CHECK(cap_find("\"mode\":\"onsite\",\"est_mmi\":6.33,\"t_decision\":\"1765400003500000000\",\"mode_fallback\":true", 0) > 0);
    /* link_ms falls back to event.conf (no wave samples), here 0 ms */
    CHECK(strstr(cap_line(k), "\"link_ms\":0,"));
    /* abort closes too */
    cap_reset();
    qs_replay_status_t ab = replay_msg(QS_REPLAY_ABORT, tt + MS(2000));
    SEND(ab, tt + MS(2000));
    CHECK(cap_n == 3 && strstr(cap_line(0), "\"final\":true") && strstr(cap_line(1), "\"type\":\"event\"") &&
          strstr(cap_line(2), "\"phase\":\"end\"") && strstr(cap_line(2), "\"aborted\":true"));
    CHECK(strstr(cap_line(1), "\"escalated_by_ai\":true") && strstr(cap_line(1), "\"final_level\":2"));

    /* no metadata at all: wave_s and link_ms null (warning_s absent: level 1 only), no label */
    setup();
    qs_replay_status_t r2 = replay_msg(QS_REPLAY_START, W0);
    qs_sd_on_replay(&sd, &r2, NULL, W0);
    SEND(t1, tt);
    SEND(d1, tt + MS(500));
    k = cap_find("\"type\":\"budget\"", 0);
    CHECK(k > 0 && strstr(cap_line(k), "\"wave_s\":null,\"link_ms\":null,\"vote_s\":0.5,"));

    /* warning_s is the warning before strong shaking for a stop: from the level-2 decision; absent
     * while there is none (level 1 only) */
    setup();
    m = ridgecrest_meta();
    rs = replay_msg(QS_REPLAY_START, W0);
    qs_sd_on_replay(&sd, &rs, &m, W0);
    SEND(t1, tt);
    cap_reset();
    SEND(d1, tt + MS(500));                      /* level 1 */
    k = cap_find("\"type\":\"budget\"", 0);
    CHECK(k >= 0 && !strstr(cap_line(k), "warning_s") && strstr(cap_line(k), "\"vote_s\":0.5,"));
    SEND(d2, tt + MS(900));                      /* level 2: 14.5 s - 3.9 s */
    k = cap_find("\"type\":\"budget\"", k + 1);
    CHECK(k > 0 && strstr(cap_line(k), "\"vote_s\":0.5,") && strstr(cap_line(k), "\"warning_s\":10.6}"));
}

static void replay_without_event(void)
{
    setup();
    qs_replay_status_t rs = replay_msg(QS_REPLAY_START, W0);
    qs_sd_on_replay(&sd, &rs, NULL, W0);
    CHECK(qs_sd_busy(&sd));
    qs_replay_status_t re = replay_msg(QS_REPLAY_END, W0 + MS(100));
    SEND(re, W0 + MS(100));
    CHECK(cap_n == 2 && line_is(1, "{\"type\":\"replay\",\"seq\":1,\"t\":\"1765400000100000000\",\"phase\":\"end\","
                                   "\"corpus_id\":\"hero-ridgecrest-38457511\"}"));
    CHECK(!qs_sd_busy(&sd));
}

/* the supervisor's QS_REPLAY_ABORT for a run that never got to replay (no START before it): one
 * end line, aborted, no event (docs/statusd-protocol.md) */
static void replay_aborted_before_start(void)
{
    setup();
    qs_replay_status_t ab = replay_msg(QS_REPLAY_ABORT, W0 + MS(100));
    ab.source = QS_REPLAY_SRC_SUPERVISOR;
    ab.t0_ns = 0;
    SEND(ab, W0 + MS(100));
    CHECK(cap_n == 1 && line_is(0, "{\"type\":\"replay\",\"seq\":0,\"t\":\"1765400000100000000\",\"phase\":\"end\","
                                   "\"corpus_id\":\"hero-ridgecrest-38457511\",\"aborted\":true}"));
    CHECK(!qs_sd_busy(&sd) && !sd.ev.open);
}

static void live_event_and_ring_wraps_at_32(void)
{
    setup();
    for (int e = 1; e <= 40; e++) {
        uint64_t t = W0 + (uint64_t)e * 60000000000ull;
        qs_trigger_status_t t1 = trig_msg(0, t, t, (uint32_t)e, 6, 1);
        SEND(t1, t);
        qs_decision_status_t d = dec_msg(1, 0, t + MS(10), t, (uint32_t)e, QS_DMODE_VOTE);
        SEND(d, t + MS(10));
        qs_det_note_t en = note_msg(QS_DN_EVENT_END, (uint32_t)e, t + MS(20000), 1, 0);
        SEND(en, t + MS(20000));
        if (e == 1) {
            int b = cap_find("\"final\":true", 0);
            CHECK(b > 0 && strstr(cap_line(b + 1), "\"type\":\"event\"") && strstr(cap_line(b + 1), "\"source\":\"live\""));
            CHECK(!sd.ev.open && sd.level == 0);
        }
    }
    CHECK(sd.ring_n == 32);
    cap_reset();
    qs_sd_connect(&sd, W0, cap_fn, NULL);
    CHECK(cap_n == 2 + 32);
    char want[64];
    qs_sd_event_id(BOOT, W0 + 9ull * 60000000000ull, want, sizeof want);
    CHECK(strstr(cap_line(2), want) != NULL);                  /* oldest kept: event 9 */
    qs_sd_event_id(BOOT, W0 + 40ull * 60000000000ull, want, sizeof want);
    CHECK(strstr(cap_line(33), want) != NULL);                 /* newest last */
    int all_events = 1;
    for (int i = 2; i < 34; i++) if (!strstr(cap_line(i), "\"type\":\"event\"")) all_events = 0;
    CHECK(all_events);
    /* the connect burst stays within the bound statusd sizes its output rings by: each event line's
     * header (seq, t, id around the stored object) is within QS_SD_EVLINE_MAX - QS_SD_EV_MAX */
    int hdr_ok = 1;
    for (int i = 2; i < 34; i++) {
        int r = (sd.ring_next - sd.ring_n + (i - 2) + QS_SD_RING) % QS_SD_RING;
        if (strlen(cap_line(i)) - sd.ring_len[r] > QS_SD_EVLINE_MAX - QS_SD_EV_MAX) hdr_ok = 0;
    }
    CHECK(hdr_ok);
    CHECK(cap_len <= QS_SD_CONNECT_MAX);
}

static void new_event_closes_the_open_one(void)
{
    setup();
    uint64_t t = W0;
    qs_trigger_status_t a = trig_msg(0, t, t, 1, 6, 1);
    SEND(a, t);
    qs_trigger_status_t b = trig_msg(1, t + MS(30000), t + MS(30000), 2, 6, 1);
    SEND(b, t + MS(30000));
    int e = cap_find("\"type\":\"event\"", 0);
    CHECK(e > 0 && cap_find("\"type\":\"trigger\"", e) > e);    /* event 1 closed before event 2's trigger */
    CHECK(sd.ev.open && sd.ev.seq == 2 && sd.closed_seq == 1);
    /* a late trigger of event 1 is dropped */
    int n = cap_n;
    SEND(a, t + MS(30001));
    CHECK(cap_n == n && sd.n_late == 1);
}

/* The supervisor restarts the detector for every replay, so each replay's first detector event is
 * seq 1 again. A replay whose event 1 follows a replay that closed an event 1 is a NEW event (its
 * event_ns, the first trigger's sample time, differs) and must be recorded and decide; only the
 * closed event's own late messages (same seq and event_ns) are dropped. This is how the bridge's
 * validation runner and every operator replay drive the target: back to back. */
static void back_to_back_replays_restart_the_detector_seq(void)
{
    setup();
    /* replay A: event 1 decides stop */
    uint64_t a0 = W0, ta = a0 + MS(7320);
    qs_replay_status_t rs = replay_msg(QS_REPLAY_START, a0);
    qs_sd_on_replay(&sd, &rs, NULL, a0);
    qs_trigger_status_t at = trig_msg(1, ta, ta, 1, 6.2f, 1);
    SEND(at, ta);
    qs_decision_status_t ad = dec_msg(2, 0, ta + MS(2940), ta, 1, QS_DMODE_VOTE);
    SEND(ad, ta + MS(2940));
    qs_replay_status_t re = replay_msg(QS_REPLAY_END, a0 + MS(150000));
    SEND(re, a0 + MS(150000));
    CHECK(!sd.ev.open && sd.closed_seq == 1);
    /* a late message of A's event 1 is still dropped */
    int n = cap_n;
    SEND(ad, a0 + MS(150001));
    CHECK(cap_n == n && sd.n_late == 1);

    /* replay B, 152 s later, on a restarted detector: its event is seq 1 again */
    uint64_t b0 = a0 + MS(152000), tb = b0 + MS(7400);
    rs = replay_msg(QS_REPLAY_START, b0);
    qs_sd_on_replay(&sd, &rs, NULL, b0);
    int from = cap_n;
    qs_trigger_status_t bt = trig_msg(1, tb, tb, 1, 6.2f, 1);
    SEND(bt, tb);
    qs_decision_status_t bd = dec_msg(2, 0, tb + MS(3000), tb, 1, QS_DMODE_VOTE);
    SEND(bd, tb + MS(3000));
    char want[80];
    qs_sd_event_id(BOOT, tb, want, sizeof want);
    int t = cap_find("\"type\":\"trigger\"", from);
    CHECK(t >= from && strstr(cap_line(t), want) != NULL);
    int d = cap_find("\"type\":\"decision\"", from);
    CHECK(d > t && strstr(cap_line(d), "\"level\":2") && strstr(cap_line(d), want));
    CHECK(sd.ev.open && sd.ev.seq == 1 && sd.ev.event_ns == tb && sd.level == 2);
    CHECK(sd.n_late == 1);                       /* nothing of B was dropped */
    /* a late message of A (seq 1, A's event_ns) while B (seq 1) is open: dropped, not merged into B */
    n = cap_n;
    int npick = sd.ev.npick;
    qs_trigger_status_t al = trig_msg(2, ta + MS(900), ta, 1, 5.5f, 0);
    SEND(al, tb + MS(3001));
    CHECK(cap_n == n && sd.n_late == 2 && sd.ev.npick == npick && sd.ev.event_ns == tb);
    sd.n_late = 1;                               /* the checks below count from B's own */
    re = replay_msg(QS_REPLAY_END, b0 + MS(150000));
    SEND(re, b0 + MS(150000));
    int e = cap_find("\"phase\":\"end\"", from);
    CHECK(e > d && strstr(cap_line(e), want) != NULL);
    /* and B's own late message is dropped like A's */
    n = cap_n;
    SEND(bd, b0 + MS(150001));
    CHECK(cap_n == n && sd.n_late == 2);
}

/* Event identity is (seq, event_ns) for the open event too, and for the last QS_SD_RING closed ones. */
static void event_identity_seq_and_ns(void)
{
    /* a detector that restarts mid-event (live): its new event 1 is not merged into the open event 1 */
    setup();
    uint64_t x = W0, y = W0 + MS(4000);
    qs_trigger_status_t tx = trig_msg(0, x, x, 1, 6, 1);
    SEND(tx, x);
    qs_decision_status_t dx = dec_msg(1, 0, x + MS(2900), x, 1, QS_DMODE_VOTE);
    SEND(dx, x + MS(2900));
    char idx[80], idy[80];
    qs_sd_event_id(BOOT, x, idx, sizeof idx);
    qs_sd_event_id(BOOT, y, idy, sizeof idy);
    int from = cap_n;
    qs_trigger_status_t ty = trig_msg(1, y, y, 1, 6, 1);
    SEND(ty, y);
    int ev = cap_find("\"type\":\"event\"", from);
    CHECK(ev >= from && strstr(cap_line(ev), idx) != NULL);              /* X closed with its own line */
    int t = cap_find("\"type\":\"trigger\"", from);
    CHECK(t > ev && strstr(cap_line(t), idy) != NULL);                   /* Y opened under its own id */
    CHECK(sd.ev.open && sd.ev.seq == 1 && sd.ev.event_ns == y && sd.ev.npick == 1 && sd.level == 0);
    /* X's late decision now: dropped, Y unchanged */
    int n = cap_n;
    SEND(dx, y + MS(1));
    CHECK(cap_n == n && sd.n_late == 1 && sd.level == 0 && sd.ev.ndec == 0);
    /* an EVENT_END of X does not end Y */
    qs_det_note_t enx = note_msg(QS_DN_EVENT_END, 1, y + MS(2), 1, 0);
    enx.event_ns = x;
    SEND(enx, y + MS(2));
    CHECK(sd.ev.open && !sd.ev.ended && sd.n_late == 2);

    /* event_ns 0 naming no open event: dropped and counted, never a spurious event */
    setup();
    qs_trigger_status_t z = trig_msg(0, W0, 0, 3, 6, 1);
    SEND(z, W0);
    qs_decision_status_t zd = dec_msg(2, 0, W0 + MS(10), 0, 3, QS_DMODE_VOTE);
    SEND(zd, W0 + MS(10));
    CHECK(!sd.ev.open && sd.n_late == 2 && cap_find("\"type\":\"trigger\"", 0) < 0 && cap_find("\"type\":\"decision\"", 0) < 0);

    /* a late message of an OLDER closed event (not the last one) is dropped too */
    setup();
    uint64_t a = W0, b = W0 + MS(60000), c = W0 + MS(120000);
    qs_trigger_status_t ta = trig_msg(0, a, a, 1, 6, 1), tb = trig_msg(0, b, b, 1, 6, 1), tc = trig_msg(0, c, c, 1, 6, 1);
    SEND(ta, a); SEND(tb, b); SEND(tc, c);                              /* A, B closed; C open */
    CHECK(sd.ev.open && sd.ev.event_ns == c && sd.closed_ns == b);
    n = cap_n;
    qs_decision_status_t da = dec_msg(2, 0, a + MS(2900), a, 1, QS_DMODE_VOTE);
    SEND(da, c + MS(1));
    CHECK(cap_n == n && sd.n_late == 1 && sd.ev.open && sd.ev.event_ns == c && sd.level == 0);
}

static void settings_flow(void)
{
    setup();
    qs_settings_patch_t p;
    memset(&p, 0, sizeof p);
    p.mask = 1u << QS_SK_VOTE_K;
    p.v[QS_SK_VOTE_K] = 3;
    qs_det_settings_t out;
    const char *why = NULL;
    CHECK(qs_sd_settings_prepare(&sd, &p, &out, &why) == QS_E_OK && out.vote_k == 3);
    p.v[QS_SK_VOTE_K] = 4;                                      /* > 3 stations */
    CHECK(qs_sd_settings_prepare(&sd, &p, &out, &why) == QS_E_ARG);
    p.v[QS_SK_VOTE_K] = 3;
    CHECK(qs_sd_settings_prepare(&sd, &p, &out, &why) == QS_E_OK);
    uint32_t rev = qs_sd_settings_commit(&sd, &out, 1, 100);
    CHECK(rev == 1 && sd.pending && cap_n == 0);                /* waits for the detector */
    qs_sd_tick(&sd, W0);
    CHECK(strstr(cap_line(0), "\"settings_rev\":0}"));           /* not applied yet */
    qs_det_note_t ok = note_msg(QS_DN_SETTINGS, 0, W0 + 1, 1, 1);
    SEND(ok, W0 + 1);
    CHECK(cap_n == 2 && strstr(cap_line(1), "\"type\":\"settings\"") && strstr(cap_line(1), "\"vote_k\":3,") &&
          strstr(cap_line(1), "\"settings_rev\":1}") && sd.settings_rev == 1 && !sd.pending);
    /* rejected by the detector: the old settings stay, the file is rewritten */
    p.mask = 1u << QS_SK_MMI_STOP;
    p.v[QS_SK_MMI_STOP] = 6;
    CHECK(qs_sd_settings_prepare(&sd, &p, &out, &why) == QS_E_OK);
    rev = qs_sd_settings_commit(&sd, &out, 1, 200);
    CHECK(rev == 2);
    cap_reset();
    qs_det_note_t no = note_msg(QS_DN_SETTINGS, 0, W0 + 2, 0, 2);
    SEND(no, W0 + 2);
    CHECK(cap_n == 1 && strstr(cap_line(0), "\"mmi_stop\":4,") && strstr(cap_line(0), "\"settings_rev\":1,") &&
          strstr(cap_line(0), "\"rejected_rev\":2"));
    CHECK(sd.want_conf_write && sd.set.mmi_stop == 4.0f && sd.settings_rev == 1);
    /* a note for another rev (e.g. the detector's start-up note) changes nothing */
    cap_reset();
    sd.want_conf_write = 0;
    qs_det_note_t other = note_msg(QS_DN_SETTINGS, 0, W0 + 3, 0, 77);
    SEND(other, W0 + 3);
    CHECK(cap_n == 0 && !sd.want_conf_write);
    /* no detector reachable: applied at once */
    rev = qs_sd_settings_commit(&sd, &out, 0, 300);
    CHECK(rev == 3 && cap_n == 1 && strstr(cap_line(0), "\"mmi_stop\":6,") && strstr(cap_line(0), "\"settings_rev\":3}"));
    /* busy during a replay */
    qs_replay_status_t rs = replay_msg(QS_REPLAY_START, W0);
    qs_sd_on_replay(&sd, &rs, NULL, W0);
    CHECK(qs_sd_settings_prepare(&sd, &p, &out, &why) == QS_E_BUSY);
}

static void asset_lines_and_offline(void)
{
    setup();
    qs_status_t a = asset_msg(0, QS_AK_TRAIN, QS_AS_NORMAL, W0, 0, 0, 0, QS_CMD_NONE, 80, 3.0f, 1, -1);
    SEND(a, W0);
    CHECK(cap_n == 0);                                          /* first status: recorded, no line */
    a.u.asset.state = QS_AS_DEGRADED;
    a.u.asset.wd = 1;
    SEND(a, W0 + MS(100));
    CHECK(cap_n == 1 && line_is(0, "{\"type\":\"asset\",\"seq\":0,\"t\":\"1765400000100000000\",\"asset\":\"T1\","
                                   "\"state\":\"protection_degraded\",\"speed_kmh\":80,\"pos_km\":3,\"dir\":1}"));
    a.u.asset.state = QS_AS_FAULT;
    a.u.asset.fault = 1;
    a.u.asset.fault_why = QS_FAULT_OVERRUN;
    SEND(a, W0 + MS(200));
    CHECK(cap_n == 2 && strstr(cap_line(1), "\"state\":\"fault\"") && strstr(cap_line(1), "\"fault_why\":3"));
    /* unknown id -> counted, ignored; short message rejected */
    qs_status_t u = a;
    snprintf(u.u.asset.id, sizeof u.u.asset.id, "NOPE");
    CHECK(SEND(u, W0) == -1);
    CHECK(qs_sd_dispatch(&sd, &a, 20, W0) == -1);
    uint16_t junk = 0x1234;
    CHECK(qs_sd_dispatch(&sd, &junk, sizeof junk, W0) == -1);
    /* T1 silent for > 1 s: offline in the state line; never-heard assets are left out */
    cap_reset();
    qs_sd_tick(&sd, W0 + MS(1300));
    CHECK(strstr(cap_line(0), "\"assets\":[{\"id\":\"T1\",\"state\":\"offline\"}]"));
}

static void health_lines(void)
{
    setup();
    qs_status_t h;
    memset(&h, 0, sizeof h);
    h.type = QS_ST_HEALTH;
    h.source = 2;
    h.u.health.station = 2;
    h.u.health.flags = QS_H_FLAT;
    SEND(h, 5);
    CHECK(cap_n == 1 && line_is(0, "{\"type\":\"health\",\"seq\":0,\"t\":\"5\",\"station\":\"CI.WBM\",\"flags\":4}"));
    SEND(h, 6);
    CHECK(cap_n == 1);                                          /* unchanged */
    h.u.health.station = 7;
    CHECK(SEND(h, 7) == -1);                                    /* no such station */
    qs_drill_status_t d;
    memset(&d, 0, sizeof d);
    d.type = QS_ST_DRILL;
    d.phase = QS_DRILL_START;
    snprintf(d.name, sizeof d.name, "kill_asset");
    SEND(d, 8);
    CHECK(qs_sd_busy(&sd) && line_is(1, "{\"type\":\"drill\",\"seq\":1,\"t\":\"8\",\"phase\":\"start\",\"name\":\"kill_asset\"}"));
    d.phase = QS_DRILL_END;
    d.result = QS_DRILL_PASS;
    snprintf(d.detail, sizeof d.detail, "T2 resumed from snapshot");
    SEND(d, 9);
    CHECK(!qs_sd_busy(&sd) && line_is(2, "{\"type\":\"drill\",\"seq\":2,\"t\":\"9\",\"phase\":\"end\",\"name\":\"kill_asset\","
                                          "\"result\":\"pass\",\"detail\":\"T2 resumed from snapshot\"}"));
    char r[256];
    int n = qs_sd_reply(&sd, 10, QS_E_BUSY, "no supervisor", "b3", r, sizeof r);
    CHECK(n > 0 && !strcmp(r, "{\"type\":\"reply\",\"seq\":3,\"t\":\"10\",\"ok\":false,\"error\":\"E_BUSY\","
                              "\"detail\":\"no supervisor\",\"req\":\"b3\"}\n"));
    n = qs_sd_reply(&sd, 11, QS_E_OK, NULL, NULL, r, sizeof r);
    CHECK(n > 0 && !strcmp(r, "{\"type\":\"reply\",\"seq\":4,\"t\":\"11\",\"ok\":true}\n"));
}

/* ------------------------------------------------------------------ wave decimator */
static void wave_decimator(void)
{
    qs_wave_t w;
    qs_wave_init(&w, 0.2f, 10.0f);
    qs_pkt_t p;
    memset(&p, 0, sizeof p);
    float z[8];
    uint64_t t0;
    /* DC: unity gain once the history is full */
    double last = 0;
    for (uint32_t k = 0; k < 4; k++) {
        p.seq = k;
        p.n = 10;
        p.t_origin_ns = W0 + (uint64_t)k * 100000000ull;
        for (int i = 0; i < 10; i++) p.z[i] = 1.5f;
        int n = qs_wave_push(&w, &p, z, 8, &t0);
        CHECK(n == 5);
        if (k == 0) CHECK(t0 == W0 - 30000000ull);   /* first output at input 0, centre tap 3 samples back */
        if (k == 2) CHECK(t0 == W0 + 200000000ull - 30000000ull);
        last = z[4];
    }
    CHECK_NEAR(last, 1.5, 1e-6);
    /* 40 Hz (aliases to 10 Hz at 50 Hz): attenuated below 5 %; 5 Hz passes within 2 % */
    double amp40 = 0, amp5 = 0;
    for (int f = 0; f < 2; f++) {
        double hz = f ? 5.0 : 40.0, mx = 0;
        qs_wave_init(&w, 0.2f, 10.0f);
        for (uint32_t k = 0; k < 40; k++) {
            p.seq = k;
            p.t_origin_ns = W0 + (uint64_t)k * 100000000ull;
            for (int i = 0; i < 10; i++) p.z[i] = (float)sin(2 * M_PI * hz * (k * 10 + i) / 100.0);
            int n = qs_wave_push(&w, &p, z, 8, &t0);
            if (k >= 2) for (int i = 0; i < n; i++) if (fabs(z[i]) > mx) mx = fabs(z[i]);
        }
        if (f) amp5 = mx; else amp40 = mx;
    }
    CHECK(amp40 < 0.05);
    CHECK(amp5 > 0.98 && amp5 < 1.02);
    /* a seq gap restarts the history (no mixing across the gap) */
    qs_wave_init(&w, 0.2f, 10.0f);
    p.seq = 0;
    for (int i = 0; i < 10; i++) p.z[i] = 100.0f;
    qs_wave_push(&w, &p, z, 8, &t0);
    p.seq = 5;
    for (int i = 0; i < 10; i++) p.z[i] = 0.0f;
    int n = qs_wave_push(&w, &p, z, 8, &t0);
    CHECK(n == 5 && fabs(z[0]) < 1e-6);
    /* ratio: STA/LTA warm-up (lta 10 s) gives 0, then a 1 s step of 100x raises it */
    qs_wave_init(&w, 0.2f, 10.0f);
    double r_quiet = -1;
    for (uint32_t k = 0; k < 130; k++) {
        p.seq = k;
        for (int i = 0; i < 10; i++) p.z[i] = (float)(0.001 * sin(k * 10 + i));
        if (k >= 120) for (int i = 0; i < 10; i++) p.z[i] *= 100.0f;
        qs_wave_push(&w, &p, z, 8, &t0);
        if (k == 50) CHECK(w.ratio == 0.0f);                   /* still warming up at 5.1 s */
        if (k == 119) r_quiet = w.ratio;
    }
    CHECK(r_quiet > 0.3 && r_quiet < 3.0);
    CHECK(w.ratio > 5.0f);
    /* zcap respected */
    qs_wave_init(&w, 0.2f, 10.0f);
    p.seq = 0;
    CHECK(qs_wave_push(&w, &p, z, 2, &t0) == 2);
}

static void event_meta_parse(void)
{
    qs_event_meta_t m;
    char err[96];
    CHECK(qs_event_meta_parse("origin_ns=30000000000\nt_strong_ns=none\nsite_station=BK.BRK\nlabel=no_stop\n"
                              "mag=6.02\nname=Oakland\nsite_mode=fixed\nlink_delay_ms=40\n", &m, err, sizeof err) == 0);
    CHECK(m.have_origin && m.origin_ns == 30000000000ull && !m.have_strong && m.have_mag && fabs(m.mag - 6.02) < 1e-9 &&
          m.have_link && m.link_delay_ms == 40 && !strcmp(m.label, "no_stop") && !strcmp(m.name, "Oakland"));
    CHECK(qs_event_meta_parse("origin_ns=none\nmag=none\nlabel=stop\r\n", &m, err, sizeof err) == 0 && !m.have_origin && !m.have_mag);
    const char *bad[] = {
        "origin_ns=-5\n", "origin_ns=12x\n", "origin_ns=1\norigin_ns=2\n", "colour=red\n", "label=maybe\n",
        "name=a\"b\n", "name=a\\b\n", "name=a,b\n", "site_station=ci.srt\n", "link_delay_ms=70000\n", "mag=nan\n",
        "noequals\n", "site_mode=Fixed\n", "name=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n",   /* 48 chars */
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int r = qs_event_meta_parse(bad[i], &m, err, sizeof err);
        if (r == 0) printf("    meta case %zu accepted: %s", i, bad[i]);
        CHECK(r != 0 && err[0]);
    }
}

/* ------------------------------------------------------------------ bridge acceptance stream */
/* What one authenticated client receives: the auth reply, the connect lines, then the replay. */
static void emit_acceptance_stream(const char *path, const char *golden)
{
    emit_file = fopen(path, "wb");
    CHECK(emit_file != NULL);
    if (!emit_file) return;
    setup();
    qs_process_status_t p;
    memset(&p, 0, sizeof p);
    p.type = QS_ST_PROCESS;
    p.pid = 4107;
    p.prio = 60;
    p.policy = QS_POL_FIFO;
    snprintf(p.name, sizeof p.name, "detector");
    emit_file = NULL;                            /* table filled before this client connects */
    SEND(p, W0 - MS(1000));
    emit_file = fopen(path, "wb");
    char r[256];
    int n = qs_sd_reply(&sd, W0 - MS(900), QS_E_OK, NULL, NULL, r, sizeof r);
    cap_fn(NULL, r, (size_t)n);
    qs_sd_connect(&sd, W0 - MS(900), cap_fn, NULL);
    n = qs_sd_reply(&sd, W0 - MS(800), QS_E_OK, NULL, "b1", r, sizeof r);    /* the replay command's reply */
    cap_fn(NULL, r, (size_t)n);
    qs_status_t h;
    memset(&h, 0, sizeof h);
    h.type = QS_ST_HEALTH;
    h.u.health.station = 0;
    h.u.health.flags = QS_H_GAP;
    run_ridgecrest(0);
    SEND(h, T_DEC + MS(18000));
    qs_replay_status_t re = replay_msg(QS_REPLAY_END, W0 + 29287350000ull);
    SEND(re, W0 + 29287350000ull + MS(1));
    qs_sd_tick(&sd, W0 + 29400000000ull);
    fclose(emit_file);
    emit_file = NULL;
    if (golden) {
        FILE *a = fopen(path, "rb"), *b = fopen(golden, "rb");
        int same = a && b;
        while (same) {
            int x = fgetc(a), y = fgetc(b);
            if (x != y) same = 0;
            if (x == EOF || y == EOF) break;
        }
        if (a) fclose(a);
        if (b) fclose(b);
        if (!same) printf("    %s differs from %s: regenerate with make HOST=1 statusd-golden\n", path, golden);
        CHECK(same);
    }
}

static const char *g_emit, *g_golden;
static void bridge_acceptance_stream(void)
{
    if (!g_emit) { printf("    SKIP (no output path)\n"); return; }
    emit_acceptance_stream(g_emit, g_golden);
}

/* QS_ST_FORECAST -> `forecast` line. `changed` is the detector's verdict (an accepted escalation for
 * the event: ESC_ACCEPTED / escalated_by_ai), never the forecaster's request; the line is re-sent
 * when that verdict arrives after it. The closed event carries the forecast in event.forecast[]. */
static qs_forecast_status_t fc_msg(uint32_t seq, int kind, int reason, float est, int level, int escalated, uint64_t t)
{
    qs_forecast_status_t f;
    memset(&f, 0, sizeof f);
    f.type = QS_ST_FORECAST;
    f.source = 1;
    f.event_seq = seq;
    f.t_ns = t;
    f.t_trigger_ns = t - MS(3000);
    f.t_data_ns = t - MS(1);
    f.est_mmi = est;
    f.log10_pga = kind == QS_FC_GBM ? 1.9f : NAN;
    f.model_version = 1;
    f.kind = (uint8_t)kind;
    f.reason = (uint8_t)reason;
    f.level = (uint8_t)level;
    f.escalated = (uint8_t)escalated;
    return f;
}

static void forecast_lines(void)
{
    setup();
    uint64_t t = W0 + MS(30000);
    qs_trigger_status_t t1 = trig_msg(1, t, t, 4, 7, 1);
    SEND(t1, t);
    qs_decision_status_t d1 = dec_msg(1, 0, t + MS(2950), t, 4, QS_DMODE_VOTE);
    SEND(d1, t + MS(2950));
    cap_reset();
    /* the forecast: escalation requested, the detector has not answered yet -> changed false */
    qs_forecast_status_t f = fc_msg(4, QS_FC_GBM, QS_FCR_OK, 5.67f, 2, 1, t + MS(3000));
    CHECK(SEND(f, t + MS(3000)) == 0);
    CHECK(cap_n == 1);
    char id[64];
    qs_sd_event_id(BOOT, t, id, sizeof id);
    char want[512];
    snprintf(want, sizeof want, "{\"type\":\"forecast\",\"seq\":%llu,\"t\":\"%llu\",\"event_id\":\"%s\",\"est_mmi\":5.67,"
             "\"model\":\"gbm-c v1\",\"changed\":false,\"station\":\"CI.SRT\",\"level\":2,\"escalation_sent\":true,"
             "\"t_trigger\":\"%llu\",\"t_forecast\":\"%llu\"}", (unsigned long long)(sd.seq - 1),
             (unsigned long long)(t + MS(3000)), id, (unsigned long long)(t), (unsigned long long)(t + MS(3000)));
    CHECK(line_is(0, want));
    if (!line_is(0, want)) printf("  got  %s\n  want %s\n", cap_line(0), want);
    /* the detector accepts: note, then the forecast decision -> the forecast line again, changed true */
    qs_det_note_t acc = note_msg(QS_DN_ESC_ACCEPTED, 4, t + MS(3001), 2, 1);
    SEND(acc, t + MS(3001));
    qs_decision_status_t d2 = dec_msg(2, 1, t + MS(3001), t, 4, QS_DMODE_FORECAST);
    d2.escalated_by_ai = 1;
    SEND(d2, t + MS(3001));
    int k = cap_find("\"type\":\"forecast\"", 1);
    CHECK(k > 0 && strstr(cap_line(k), "\"changed\":true") && strstr(cap_line(k), "\"model\":\"gbm-c v1\""));
    CHECK(cap_find("\"type\":\"forecast\"", k + 1) < 0);           /* once */
    /* event end: the event object carries the forecast */
    cap_reset();
    qs_det_note_t en = note_msg(QS_DN_EVENT_END, 4, t + MS(25000), 2, 1);
    SEND(en, t + MS(25000));
    int ev = cap_find("\"type\":\"event\"", 0);
    CHECK(ev >= 0 && strstr(cap_line(ev), "\"forecast\":[{\"model\":\"gbm-c v1\",\"est_mmi\":5.67,\"level\":2,"
                                          "\"station\":\"CI.SRT\",\"changed\":true,\"t\":\""));
    /* fallback and none; a forecast for another (closed / unknown) event is dropped */
    setup();
    qs_trigger_status_t t2 = trig_msg(0, t, t, 9, 7, 1);
    SEND(t2, t);
    qs_forecast_status_t fb = fc_msg(9, QS_FC_FALLBACK, QS_FCR_GAP, 4.12f, 2, 0, t + MS(3100));
    SEND(fb, t + MS(3100));
    CHECK(cap_find("\"model\":\"tau_c-pd fallback\",\"changed\":false", 0) >= 0 && cap_find("\"reason\":\"gap\"", 0) >= 0);
    qs_forecast_status_t no = fc_msg(9, QS_FC_NONE, QS_FCR_WARMUP, NAN, 0, 0, t + MS(3200));
    no.t_trigger_ns = 0;
    SEND(no, t + MS(3200));
    int kn = cap_find("\"model\":\"none\"", 0);
    CHECK(kn >= 0 && strstr(cap_line(kn), "\"est_mmi\":null") && strstr(cap_line(kn), "\"reason\":\"warmup\"") &&
          !strstr(cap_line(kn), "t_trigger"));
    int before = cap_n;
    qs_forecast_status_t other = fc_msg(10, QS_FC_GBM, QS_FCR_OK, 5.0f, 2, 0, t + MS(3300));
    CHECK(SEND(other, t + MS(3300)) == 0 && cap_n == before);       /* no event 10 open: nothing */
    qs_forecast_status_t shortm = fc_msg(9, QS_FC_GBM, QS_FCR_OK, 5.0f, 2, 0, t);
    CHECK(qs_sd_dispatch(&sd, &shortm, sizeof shortm - 1, t) == -1);
    /* an escalation accepted before the forecast arrives: the first line already says changed true */
    setup();
    qs_trigger_status_t t3 = trig_msg(1, t, t, 11, 7, 1);
    SEND(t3, t);
    qs_decision_status_t d3 = dec_msg(2, 1, t + MS(3001), t, 11, QS_DMODE_FORECAST);
    d3.escalated_by_ai = 1;
    SEND(d3, t + MS(3001));
    qs_forecast_status_t f3 = fc_msg(11, QS_FC_GBM, QS_FCR_OK, 5.5f, 2, 1, t + MS(3002));
    SEND(f3, t + MS(3002));
    CHECK(cap_find("\"type\":\"forecast\"", 0) >= 0 && cap_find("\"changed\":true", 0) >= 0);
}

int main(int argc, char **argv)
{
    g_emit = argc > 1 ? argv[1] : NULL;
    g_golden = argc > 2 ? argv[2] : NULL;
    TH_RUN(event_id_format);
    TH_RUN(hello_and_connect_lines);
    TH_RUN(golden_event_lines);
    TH_RUN(budget_math);
    TH_RUN(replay_without_event);
    TH_RUN(replay_aborted_before_start);
    TH_RUN(live_event_and_ring_wraps_at_32);
    TH_RUN(new_event_closes_the_open_one);
    TH_RUN(back_to_back_replays_restart_the_detector_seq);
    TH_RUN(event_identity_seq_and_ns);
    TH_RUN(settings_flow);
    TH_RUN(asset_lines_and_offline);
    TH_RUN(health_lines);
    TH_RUN(wave_decimator);
    TH_RUN(event_meta_parse);
    TH_RUN(forecast_lines);
    TH_RUN(bridge_acceptance_stream);
    TH_DONE();
}
