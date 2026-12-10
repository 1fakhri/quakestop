/* qs_senders: who may send what, in one place (portable C11, host-tested in common/tests/test_senders.c).
 * The QNX glue reads the sender's effective uid with ConnectClientInfo (pulse scoid, or the message's
 * scoid) and asks these functions. Root (euid 0: the supervisor, qsctl, test probes) is allowed except
 * where noted. Every QuakeStop process starts its qs_link threads after its root drop, so its
 * connections are made as its own uid. The uid layout (qs_proto.h QS_UID_*, docs/priorities.md):
 *   writer 1001 replayer | service 1002 statusd | detector 1003 | station 1004 station_rm
 *   | forecaster 1007 (gid 1002, to read run/settings.conf) | assets 1010-1029, one per asset
 *   (procs.conf order; 1010-1014 shipped)
 * Rules:
 *   asset_ctl   QS_PC_DECISION, QS_PC_HEARTBEAT: root or the detector uid. QS_PC_RESET value 0: root
 *               (the supervisor's resets) or the service uid (statusd's `reset`); value 1 (force):
 *               root only (qsctl on the target, H2a). Other codes (its own tick timer, disconnect)
 *               are not sender-checked.
 *   detector    QS_PC_ESCALATE: root or the forecaster uid. QS_PC_SETTINGS: root or the service uid.
 *               QS_PC_TICK: root or the writer uid (the replayer's 100 ms record-time tick; the
 *               detector has no tick timer of its own on this channel). A TICK whose sender has
 *               already exited (ConnectClientInfo fails with ESRCH) is dropped without a note (detector.c).
 *   forecaster  QS_PC_TRIGGER, QS_PC_DECISION: the detector uid only (not root).
 *   statusd     connect / any message: one of root, writer, service, detector, station, asset,
 *               forecaster. Per status type: DECISION, TRIGGER, DETNOTE root|detector; ASSET
 *               root|asset; HEALTH root|station; FORECAST root|forecaster; REPLAY root|writer (the
 *               supervisor's aborted end is root); PROCESS, DRILL, BUDGET (reserved) root only; CMD
 *               (qsctl, run as root) root only.
 *   supervisor  any message on qs/supervisor: root or the service uid (statusd's commands and copies).
 *               QS_PC_ALIVE: an asset uid only (and the supervisor matches the pid it spawned).
 *   connect     H1 is enforced PER PULSE / PER MESSAGE (ConnectClientInfo on the sender's scoid, by its
 *               uid at send time): on QNX 8.0 name_open() sends the server no _IO_CONNECT, so ANY uid
 *               holding PROCMGR_AID_CONNECTION can connect to qs/detector, qs/asset/<id>,
 *               qs/forecaster, qs/supervisor and qs/statusd, and its pulses and messages are then
 *               dropped (security-review KL-10). The *_peer functions below are the connect-time
 *               rules for a system that does send _IO_CONNECT (defence in depth; never reached on
 *               QNX 8.0): qs/detector root, writer, service, forecaster; qs/asset/<id> root,
 *               detector, service; qs/supervisor root, service, the asset uids; qs/statusd
 *               qs_ok_statusd_peer.
 * A uid field set to -1 matches nobody (root still matches where allowed). */
#ifndef QS_SENDERS_H
#define QS_SENDERS_H

typedef struct {
    long writer, service, detector, station, forecaster;
    long asset_lo, asset_hi;        /* one uid per asset (M4): any uid in [asset_lo, asset_hi] */
} qs_uids_t;

void qs_uids_default(qs_uids_t *u);                         /* the QS_UID_* layout */
int  qs_ok_asset_pulse(int code, int value, long euid, const qs_uids_t *u);
int  qs_ok_detector_pulse(int code, long euid, const qs_uids_t *u);
int  qs_ok_forecaster_pulse(int code, long euid, const qs_uids_t *u);
int  qs_ok_statusd_peer(long euid, const qs_uids_t *u);       /* connect, before the type is known */
/* _IO_CONNECT on qs/detector and qs/asset/<id>: only the uids that send to them. Defence in depth: QNX 8.0's
 * name_open sends no _IO_CONNECT, so H1's enforcement is the per-pulse check (qs_ok_*_pulse, KL-10). */
int  qs_ok_detector_peer(long euid, const qs_uids_t *u);     /* root, writer, service, forecaster */
int  qs_ok_asset_peer(long euid, const qs_uids_t *u);        /* root, detector, service */
int  qs_ok_status(int type, long euid, const qs_uids_t *u);   /* QS_ST_* incl. QS_ST_CMD */
int  qs_ok_supervisor(long euid, const qs_uids_t *u);              /* any message (commands, status copies) */
/* _IO_CONNECT on qs/supervisor: root, statusd, or an asset (its QS_PC_ALIVE, N3); assets may only pulse.
 * Never reached on QNX 8.0 (no _IO_CONNECT): every message is checked by qs_ok_supervisor, ALIVE per pulse. */
int  qs_ok_supervisor_peer(long euid, const qs_uids_t *u);
int  qs_ok_supervisor_pulse(int code, long euid, const qs_uids_t *u);   /* QS_PC_ALIVE: an asset uid only */
/* M4 (run 2): an asset uid speaks for one asset only. order[0..n) are the asset ids in procs.conf
 * order; uid asset_lo + k is order[k]. 1 if euid may send a status for `id` (root: any). */
int  qs_ok_asset_id(long euid, const char *id, const char *const *order, int n, const qs_uids_t *u);
/* 1 if a receiver may cache this euid per connection: a non-root euid is final (qs_drop_root locks
 * every root ability, so setuid(0) fails); a root one may still drop, so it is re-read every time. */
int  qs_euid_cacheable(long euid);

#endif
