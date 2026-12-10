/* qs_senders: see qs_senders.h. */
#include "qs_senders.h"
#include <string.h>
#include "qs_proto.h"

static int is(long euid, long uid) { return uid >= 0 && euid == uid; }
static int is_asset(long euid, const qs_uids_t *u) { return u->asset_lo > 0 && euid >= u->asset_lo && euid <= u->asset_hi; }

void qs_uids_default(qs_uids_t *u)
{
    u->writer = QS_UID_WRITER;
    u->service = QS_UID_SERVICE;
    u->detector = QS_UID_DETECTOR;
    u->station = QS_UID_STATION;
    u->asset_lo = QS_UID_ASSET_FIRST;
    u->asset_hi = QS_UID_ASSET_LAST;
    u->forecaster = QS_UID_FORECASTER;
}

int qs_ok_asset_pulse(int code, int value, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_DECISION:
    case QS_PC_HEARTBEAT: return euid == 0 || is(euid, u->detector);
    case QS_PC_RESET:     return euid == 0 || (value == 0 && is(euid, u->service));   /* force: root only */
    default:              return 1;
    }
}

int qs_ok_detector_pulse(int code, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_ESCALATE: return euid == 0 || is(euid, u->forecaster);
    case QS_PC_SETTINGS: return euid == 0 || is(euid, u->service);
    case QS_PC_TICK:     return euid == 0 || is(euid, u->writer);
    default:             return 1;
    }
}

int qs_ok_forecaster_pulse(int code, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_TRIGGER:
    case QS_PC_DECISION: return is(euid, u->detector);
    default:             return 1;
    }
}

int qs_ok_statusd_peer(long euid, const qs_uids_t *u)
{
    return euid == 0 || is(euid, u->writer) || is(euid, u->service) || is(euid, u->detector) ||
           is(euid, u->station) || is_asset(euid, u) || is(euid, u->forecaster);
}

int qs_ok_detector_peer(long euid, const qs_uids_t *u)
{
    return euid == 0 || is(euid, u->writer) || is(euid, u->service) || is(euid, u->forecaster);
}

int qs_ok_asset_peer(long euid, const qs_uids_t *u)
{
    return euid == 0 || is(euid, u->detector) || is(euid, u->service);
}

int qs_ok_status(int type, long euid, const qs_uids_t *u)
{
    if (euid == 0) return 1;
    switch (type) {
    case QS_ST_DECISION:
    case QS_ST_TRIGGER:
    case QS_ST_DETNOTE:  return is(euid, u->detector);
    case QS_ST_ASSET:    return is_asset(euid, u);
    case QS_ST_HEALTH:   return is(euid, u->station);
    case QS_ST_FORECAST: return is(euid, u->forecaster);
    case QS_ST_REPLAY:   return is(euid, u->writer);
    default:             return 0;   /* CMD, PROCESS, DRILL, BUDGET, unknown: root only */
    }
}

int qs_ok_supervisor(long euid, const qs_uids_t *u) { return euid == 0 || is(euid, u->service); }

int qs_ok_supervisor_peer(long euid, const qs_uids_t *u) { return qs_ok_supervisor(euid, u) || is_asset(euid, u); }

int qs_ok_supervisor_pulse(int code, long euid, const qs_uids_t *u)
{
    if (code == QS_PC_ALIVE) return is_asset(euid, u);
    return 1;                                /* its own tick / death timers (root, itself) */
}

int qs_euid_cacheable(long euid) { return euid > 0; }

int qs_ok_asset_id(long euid, const char *id, const char *const *order, int n, const qs_uids_t *u)
{
    if (euid == 0) return 1;
    if (!is_asset(euid, u) || !id) return 0;
    long k = euid - u->asset_lo;
    return k < n && order[k] && !strcmp(order[k], id);
}
