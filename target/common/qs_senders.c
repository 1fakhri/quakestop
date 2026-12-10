/* qs_senders: see qs_senders.h. */
#include "qs_senders.h"
#include "qs_proto.h"

static int is(long euid, long uid) { return uid >= 0 && euid == uid; }

void qs_uids_default(qs_uids_t *u)
{
    u->writer = QS_UID_WRITER;
    u->service = QS_UID_SERVICE;
    u->detector = QS_UID_DETECTOR;
    u->station = QS_UID_STATION;
    u->asset = QS_UID_ASSET;
}

int qs_ok_asset_pulse(int code, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_DECISION:
    case QS_PC_HEARTBEAT: return euid == 0 || is(euid, u->detector);
    case QS_PC_RESET:     return euid == 0 || is(euid, u->service);
    default:              return 1;
    }
}

int qs_ok_detector_pulse(int code, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_ESCALATE:
    case QS_PC_SETTINGS: return euid == 0 || is(euid, u->service);
    default:             return 1;
    }
}

int qs_ok_forecaster_pulse(int code, long euid, const qs_uids_t *u)
{
    switch (code) {
    case QS_PC_TRIGGER:
    case QS_PC_DECISION: return euid == 0 || is(euid, u->detector);
    default:             return 1;
    }
}

int qs_ok_statusd_peer(long euid, const qs_uids_t *u)
{
    return euid == 0 || is(euid, u->writer) || is(euid, u->service) || is(euid, u->detector) ||
           is(euid, u->station) || is(euid, u->asset);
}

int qs_ok_status(int type, long euid, const qs_uids_t *u)
{
    if (euid == 0) return 1;
    switch (type) {
    case QS_ST_DECISION:
    case QS_ST_TRIGGER:
    case QS_ST_DETNOTE:  return is(euid, u->detector);
    case QS_ST_ASSET:    return is(euid, u->asset);
    case QS_ST_HEALTH:   return is(euid, u->station);
    case QS_ST_FORECAST: return is(euid, u->service);
    case QS_ST_REPLAY:   return is(euid, u->writer);
    case QS_ST_CMD:      return is(euid, u->service);
    default:             return 0;   /* PROCESS, DRILL, BUDGET, unknown: root only */
    }
}
