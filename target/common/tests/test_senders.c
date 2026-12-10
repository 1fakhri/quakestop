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
    case ASSET: return u->asset;
    case FORECASTER: return u->forecaster;
    default: return 4242;
    }
}

/* one row: a rule and the senders it accepts (1), in the order ROOT..STRANGER of the enum */
typedef struct { const char *what; int (*fn)(int, long, const qs_uids_t *); int code; int ok[N_WHO]; } row_t;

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
    long all[7] = { u.writer, u.service, u.detector, u.station, u.asset, u.forecaster, QS_UID_HOG };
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
        { "asset DECISION",      qs_ok_asset_pulse,      QS_PC_DECISION,  { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "asset HEARTBEAT",     qs_ok_asset_pulse,      QS_PC_HEARTBEAT, { 1, 0, 0, 1, 0, 0, 0, 0 } },
        { "asset RESET",         qs_ok_asset_pulse,      QS_PC_RESET,     { 1, 0, 1, 0, 0, 0, 0, 0 } },
        { "asset TICK",          qs_ok_asset_pulse,      QS_PC_TICK,      { 1, 1, 1, 1, 1, 1, 1, 1 } },
        { "detector ESCALATE",   qs_ok_detector_pulse,   QS_PC_ESCALATE,  { 1, 0, 0, 0, 0, 0, 1, 0 } },
        { "detector SETTINGS",   qs_ok_detector_pulse,   QS_PC_SETTINGS,  { 1, 0, 1, 0, 0, 0, 0, 0 } },
        { "detector TICK",       qs_ok_detector_pulse,   QS_PC_TICK,      { 1, 1, 0, 0, 0, 0, 0, 0 } },
        { "forecaster TRIGGER",  qs_ok_forecaster_pulse, QS_PC_TRIGGER,   { 0, 0, 0, 1, 0, 0, 0, 0 } },
        { "forecaster DECISION", qs_ok_forecaster_pulse, QS_PC_DECISION,  { 0, 0, 0, 1, 0, 0, 0, 0 } },
    };
    check_rows(rows, (int)(sizeof rows / sizeof rows[0]), &u);
    /* the holes this closes: statusd's uid could stop or release trains (DECISION / HEARTBEAT) or
     * escalate; the forecaster could change settings, reset assets or command (it only escalates) */
    CHECK(!qs_ok_asset_pulse(QS_PC_DECISION, u.service, &u) && !qs_ok_asset_pulse(QS_PC_HEARTBEAT, u.service, &u));
    CHECK(!qs_ok_detector_pulse(QS_PC_ESCALATE, u.service, &u));
    CHECK(!qs_ok_detector_pulse(QS_PC_SETTINGS, u.forecaster, &u) && !qs_ok_asset_pulse(QS_PC_RESET, u.forecaster, &u));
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
    long all[6] = { u.writer, u.service, u.detector, u.station, u.asset, u.forecaster };
    for (int i = 0; i < 6; i++) CHECK(qs_euid_cacheable(all[i]));   /* non-root is final after the drop */
    CHECK(!qs_euid_cacheable(-1));            /* unknown (ConnectClientInfo failed): never cached */
}

static void unset_uid_matches_nobody(void)
{
    qs_uids_t u;
    qs_uids_default(&u);
    u.detector = -1;
    CHECK(!qs_ok_asset_pulse(QS_PC_DECISION, -1, &u));      /* -1 never equals an unset field */
    CHECK(!qs_ok_forecaster_pulse(QS_PC_TRIGGER, -1, &u));
    CHECK(qs_ok_asset_pulse(QS_PC_DECISION, 0, &u));        /* root still does */
    CHECK(!qs_ok_statusd_peer(-1, &u));
}

int main(void)
{
    TH_RUN(layout_is_distinct);
    TH_RUN(pulse_rules);
    TH_RUN(status_rules);
    TH_RUN(euid_cache_rule);
    TH_RUN(unset_uid_matches_nobody);
    TH_DONE();
}
