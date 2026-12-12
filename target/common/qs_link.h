/* qs_link: a named QNX channel (name_open) owned by a low-priority background thread, so that the
 * decision path never blocks on a peer (QNX only).
 *  - Messages: qs_link_post() copies into a bounded drop-oldest queue (qs_msgq) and returns at
 *    once; the link thread opens the name (retrying at most once per second), sends each message
 *    with MsgSend bounded by TimerTimeout (send + reply), and on failure closes the connection
 *    and drops that message. A hung or dead statusd therefore costs only queue slots.
 *  - Pulses: qs_link_coid() returns the current connection (or -1) for MsgSendPulse from the
 *    caller's own thread (pulses never block); on a failed pulse the caller calls
 *    qs_link_broken() and the link thread reopens. name_open() itself (which sends a connect
 *    message and could block on a stuck server) only ever runs on the link thread.
 *  - EPERM (e.g. a non-root process without PROCMGR_AID_CONNECTION) is logged once per link. */
#ifndef QS_LINK_H
#define QS_LINK_H
#include <stddef.h>
#include <stdint.h>

typedef struct qs_link qs_link_t;

/* Starts the link thread at SCHED_FIFO prio (stop-path processes: QS_PRIO_STOP_AUX 64; statusd's link to the
 * supervisor: QS_TELEMETRY_PRIO 25; the forecaster: its own 20; docs/priorities.md). send_timeout_ms
 * bounds each MsgSend. Returns NULL on failure (errno set). */
qs_link_t *qs_link_start(const char *name, int prio, unsigned send_timeout_ms);
void       qs_link_post(qs_link_t *l, const void *msg, size_t len);   /* never blocks */
int        qs_link_coid(qs_link_t *l);                                /* -1 if not connected */
void       qs_link_broken(qs_link_t *l, int err);                     /* report a failed pulse */
/* Wait up to timeout_ms for the queue to drain (and the in-flight send to finish).
 * Returns 0 if drained, -1 on timeout. */
int        qs_link_flush(qs_link_t *l, unsigned timeout_ms);
uint32_t   qs_link_dropped(qs_link_t *l);                             /* queue drops + failed sends */
#endif
