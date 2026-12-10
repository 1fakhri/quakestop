/* qs_senders: who may send what, in one place (portable C11, host-tested in common/tests/test_senders.c).
 * The QNX glue reads the sender's effective uid with ConnectClientInfo (pulse scoid, or the message's
 * scoid) and asks these functions; root (euid 0: the supervisor, test probes) is trusted except where
 * noted. The uid layout (qs_proto.h QS_UID_*, docs/priorities.md):
 *   writer 1001 replayer | service 1002 statusd + forecaster | detector 1003 | station 1004 station_rm
 *   | asset 1005 asset_ctl
 * Rules:
 *   asset_ctl   QS_PC_DECISION, QS_PC_HEARTBEAT: root or the detector uid. QS_PC_RESET: root (the
 *               supervisor's resets) or the service uid (statusd's `reset`). Other codes (its own tick
 *               timer, disconnect) are not sender-checked.
 *   detector    QS_PC_ESCALATE (forecaster) and QS_PC_SETTINGS (statusd): root or the service uid.
 *               QS_PC_TICK (the replayer) is not checked: an extra tick only runs the time-based checks
 *               early, it carries no data.
 *   forecaster  QS_PC_TRIGGER, QS_PC_DECISION: root or the detector uid. (Root because the detector
 *               starts its qs/forecaster link before its own drop; ConnectClientInfo is read at every
 *               pulse, so after the drop its pulses are checked as the detector uid.)
 *   statusd     connect / any message: one of root, writer, service, detector, station, asset.
 *               Per status type: DECISION, TRIGGER, DETNOTE root|detector; ASSET root|asset; HEALTH
 *               root|station; FORECAST root|service; REPLAY root|writer (the supervisor's aborted end
 *               is root); PROCESS, DRILL, BUDGET root only; CMD (qsctl) root|service.
 * A uid field set to -1 matches nobody (root still matches where allowed). */
#ifndef QS_SENDERS_H
#define QS_SENDERS_H

typedef struct {
    long writer, service, detector, station, asset;
} qs_uids_t;

void qs_uids_default(qs_uids_t *u);                         /* the QS_UID_* layout */
int  qs_ok_asset_pulse(int code, long euid, const qs_uids_t *u);
int  qs_ok_detector_pulse(int code, long euid, const qs_uids_t *u);
int  qs_ok_forecaster_pulse(int code, long euid, const qs_uids_t *u);
int  qs_ok_statusd_peer(long euid, const qs_uids_t *u);       /* connect, before the type is known */
int  qs_ok_status(int type, long euid, const qs_uids_t *u);   /* QS_ST_* incl. QS_ST_CMD */

#endif
