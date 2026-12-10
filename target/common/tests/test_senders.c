/* Host tests for the sender rules (common/qs_senders.h): every rule against every uid of the layout,
 * plus root and a stranger. The expected tables are the rules as written in qs_senders.h. */
#include <string.h>
#include "tharness.h"
#include "qs_senders.h"
#include "qs_proto.h"

enum { ROOT, WRITER, SERVICE, DETECTOR, STATION, ASSET, FORECASTER, STRANGER, N_WHO };
static const char *WHO[N_WHO] = { "root", "writer", "service", "detector", "station", "asset", "forecaster", "stranger" };

static long uid_of(const qs_uids_t *u, int w)
{
    switch (w) {
    case ROOT: return 0;
    case WRITER: return u->writer;
    case SERVICE: return u->service;
    case DETECTOR: return u->detector;
    case STATION: return u->station;
    case ASSET: return u->asset_lo + 3;              /* any uid of the per-asset range (M4) */
    case FORECASTER: return u->forecaster;
    default: return 4242;
    }
}

/* one row: a rule and the senders it accepts (1), in the order ROOT..STRANGER of the enum */
typedef struct { const char *what; int (*fn)(int, long, const qs_uids_t *); int code; int ok[N_WHO]; } row_t;

/* the asset rule with the pulse value: 0 (a normal reset, and every other code) or 1 (forced reset) */
static int asset_v0(int code, long euid, const qs_uids_t *u) { return qs_ok_asset_pulse(code, 0, euid, u); }
static int asset_force(int code, long euid, const qs_uids_t *u) { (void)code; return qs_ok_asset_pulse(QS_PC_RESET, 1, euid, u); }
static int det_peer(int code, long euid, const qs_uids_t *u) { (void)code; return qs_ok_detector_peer(euid, u); }
static int asset_peer(int code, long euid, const qs_uids_t *u) { (void)code; return qs_ok_asset_peer(euid, u); }

static void check_rows(const row_t *rows, int n, const qs_uids_t *u)
{
    for (int i = 0; i < n; i++)
        for (int w = 0; w < N_WHO; w++) {
            int got = rows[i].fn(rows[i].code, uid_of(u, w), u);
            if (got != rows[i].ok[w]) printf("    %s from %s (uid %ld): got %d, want %d\n", rows[i].what, WHO[w], uid_of(u, w), got, rows[i].ok[w]);
            CHECK(got == rows[i].ok[w]);
        }
}

static void layout_is_distinct(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    long all[7] = { u.writer, u.service, u.detector, u.station, u.asset_lo, u.forecaster, QS_UID_HOG };
    for (int i = 0; i < 7; i++) if (i != 4) CHECK(all[i] < u.asset_lo || all[i] > u.asset_hi);   /* outside the range */
    CHECK(u.asset_lo == 1010 && u.asset_hi >= 1014);         /* five shipped assets: 1010-1014 */
    for (int i = 0; i < 7; i++) {
        CHECK(all[i] > 0);
        for (int j = i + 1; j < 7; j++) CHECK(all[i] != all[j]);
    }
    /* statusd (network-facing) shares its uid with nobody: not the detector, not the forecaster */
    CHECK(u.detector != u.service && u.forecaster != u.service);
    CHECK(QS_GID_SERVICE > 0);
}

static void pulse_rules(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    /*                                                           root wr  svc det sta ast fc  str */
    const row_t rows[] = {
        { "asset DECISION",      asset_v0,               QS_PC_DECISION,  { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "asset HEARTBEAT",     asset_v0,               QS_PC_HEARTBEAT, { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "asset RESET",         asset_v0,               QS_PC_RESET,     { 1, 0, 1, 0, 0, 0, 0, 0 } },
        { "asset RESET force",   asset_force,            QS_PC_RESET,     { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "asset TICK",          asset_v0,               QS_PC_TICK,      { 1, 1, 1, 1, 1, 1, 1, 1 } },
        { "connect qs/detector", det_peer,               0,               { 1, 1, 1, 0, 0, 0, 1, 0 } },
        { "connect qs/asset",    asset_peer,             0,               { 1, 0, 1, 1, 0, 0, 0, 0 } },
        { "detector ESCALATE",   qs_ok_detector_pulse,   QS_PC_ESCALATE,  { 1, 0, 0, 0, 0, 0, 1, 0 } },
        { "detector SETTINGS",   qs_ok_detector_pulse,   QS_PC_SETTINGS,  { 1, 0, 1, 0, 0, 0, 0, 0 } },
        { "detector TICK",       qs_ok_detector_pulse,   QS_PC_TICK,      { 1, 1, 0, 0, 0, 0, 0, 0 } },
        { "forecaster TRIGGER",  qs_ok_forecaster_pulse, QS_PC_TRIGGER,   { 0, 0, 0, 1, 0, 0, 0, 0 } },
        { "forecaster DECISION", qs_ok_forecaster_pulse, QS_PC_DECISION,  { 0, 0, 0, 1, 0, 0, 0, 0 } },
    };
    check_rows(rows, (int)(sizeof rows / sizeof rows[0]), &u);
    /* the holes this closes: statusd's uid could stop or release trains (DECISION / HEARTBEAT) or
     * escalate; the forecaster could change settings, reset assets or command (it only escalates) */
    CHECK(!qs_ok_asset_pulse(QS_PC_DECISION, 0, u.service, &u) && !qs_ok_asset_pulse(QS_PC_HEARTBEAT, 0, u.service, &u));
    /* H2a: statusd's uid cannot force a reset; no asset can reach or pulse another asset (M4) */
    CHECK(!qs_ok_asset_pulse(QS_PC_RESET, 1, u.service, &u) && qs_ok_asset_pulse(QS_PC_RESET, 1, 0, &u));
    CHECK(!qs_ok_asset_peer(u.asset_lo, &u) && !qs_ok_asset_peer(u.asset_lo + 1, &u));
    CHECK(!qs_ok_asset_pulse(QS_PC_RESET, 0, u.asset_lo + 1, &u));
    CHECK(!qs_ok_detector_pulse(QS_PC_ESCALATE, u.service, &u));
    CHECK(!qs_ok_detector_pulse(QS_PC_SETTINGS, u.forecaster, &u) && !qs_ok_asset_pulse(QS_PC_RESET, 0, u.forecaster, &u));
    CHECK(!qs_ok_status(QS_ST_CMD, u.forecaster, &u) && !qs_ok_supervisor(u.forecaster, &u));
}

static int status_fn(int type, long euid, const qs_uids_t *u) { return qs_ok_status(type, euid, u); }
static int peer_fn(int type, long euid, const qs_uids_t *u) { (void)type; return qs_ok_statusd_peer(euid, u); }
static int sup_fn(int type, long euid, const qs_uids_t *u) { (void)type; return qs_ok_supervisor(euid, u); }

static void status_rules(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    /*                                                          root wr  svc det sta ast fc  str */
    const row_t rows[] = {
        { "statusd connect",   peer_fn,   0,              { 1, 1, 1, 1, 1, 1, 1, 0 } },
        { "status DECISION",   status_fn, QS_ST_DECISION, { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "status TRIGGER",    status_fn, QS_ST_TRIGGER,  { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "status DETNOTE",    status_fn, QS_ST_DETNOTE,  { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "status ASSET",      status_fn, QS_ST_ASSET,    { 1, 0, 0, 0, 0, 1, 0, 0 } },
        { "status HEALTH",     status_fn, QS_ST_HEALTH,   { 1, 0, 0, 0, 1, 0, 0, 0 } },
        { "status FORECAST",   status_fn, QS_ST_FORECAST, { 1, 0, 0, 0, 0, 0, 1, 0 } },
        { "status REPLAY",     status_fn, QS_ST_REPLAY,   { 1, 1, 0, 0, 0, 0, 0, 0 } },
        { "status PROCESS",    status_fn, QS_ST_PROCESS,  { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "status DRILL",      status_fn, QS_ST_DRILL,    { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "status BUDGET",     status_fn, QS_ST_BUDGET,   { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "qsctl CMD",         status_fn, QS_ST_CMD,      { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "unknown type",      status_fn, QS_ST_MAX + 1,  { 1, 0, 0, 0, 0, 0, 0, 0 } },
        { "supervisor msg",    sup_fn,    0,              { 1, 0, 1, 0, 0, 0, 0, 0 } },
    };
    check_rows(rows, (int)(sizeof rows / sizeof rows[0]), &u);
}

static void euid_cache_rule(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    CHECK(!qs_euid_cacheable(0));             /* root may still drop: re-read at every message */
    long all[7] = { u.writer, u.service, u.detector, u.station, u.asset_lo, u.asset_hi, u.forecaster };
    for (int i = 0; i < 7; i++) CHECK(qs_euid_cacheable(all[i]));   /* non-root is final after the drop */
    CHECK(!qs_euid_cacheable(-1));            /* unknown (ConnectClientInfo failed): never cached */
}

static void unset_uid_matches_nobody(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    u.detector = -1;
    CHECK(!qs_ok_asset_pulse(QS_PC_DECISION, 0, -1, &u));   /* -1 never equals an unset field */
    CHECK(!qs_ok_forecaster_pulse(QS_PC_TRIGGER, -1, &u));
    CHECK(qs_ok_asset_pulse(QS_PC_DECISION, 0, 0, &u));     /* root still does */
    CHECK(!qs_ok_statusd_peer(-1, &u));
}

/* M4 residue (run 2): uid asset_lo + k may only report order[k] (procs.conf order). */
static void asset_uid_binds_id(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    const char *order[5] = { "T1", "T2", "E-CEN", "X-CEN", "D-CEN" };
    for (int k = 0; k < 5; k++) {
        CHECK(qs_ok_asset_id(u.asset_lo + k, order[k], order, 5, &u));
        CHECK(!qs_ok_asset_id(u.asset_lo + k, order[(k + 1) % 5], order, 5, &u));   /* another asset's id */
    }
    CHECK(!qs_ok_asset_id(u.asset_lo + 5, "T1", order, 5, &u));        /* a uid past the table */
    CHECK(!qs_ok_asset_id(u.detector, "T1", order, 5, &u));            /* not an asset uid */
    CHECK(!qs_ok_asset_id(u.asset_lo, NULL, order, 5, &u));
    CHECK(qs_ok_asset_id(0, "T2", order, 5, &u));                      /* root: any */
    CHECK(!qs_ok_asset_id(u.asset_lo, "T1", order, 0, &u));            /* no order known: none */
    /* N3: assets may connect to qs/supervisor and send QS_PC_ALIVE; nothing else of theirs is accepted */
    CHECK(qs_ok_supervisor_peer(u.asset_lo + 2, &u) && !qs_ok_supervisor(u.asset_lo + 2, &u));
    CHECK(qs_ok_supervisor_pulse(QS_PC_ALIVE, u.asset_lo + 2, &u));
    CHECK(!qs_ok_supervisor_pulse(QS_PC_ALIVE, u.service, &u) && !qs_ok_supervisor_pulse(QS_PC_ALIVE, u.detector, &u));
    CHECK(!qs_ok_supervisor_peer(u.detector, &u) && !qs_ok_supervisor_peer(4242, &u) && qs_ok_supervisor_peer(0, &u));
}

int main(void)
{
    TH_RUN(layout_is_distinct);
    TH_RUN(pulse_rules);
    TH_RUN(status_rules);
    TH_RUN(euid_cache_rule);
    TH_RUN(asset_uid_binds_id);
    TH_RUN(unset_uid_matches_nobody);
    TH_DONE();
}
