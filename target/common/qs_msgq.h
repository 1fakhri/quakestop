/* Bounded message queue (portable, not thread-safe: the caller holds its own lock).
 * Fixed QS_MSGQ_LEN slots of up to QS_MSGQ_MAX bytes; push never blocks and never fails: when
 * full, the oldest message is dropped (and counted). Used to hand status messages from the
 * decision path to a low-priority sender thread (qs_link), so a hung or dead statusd can never
 * block a station device, the replayer or the detector. */
#ifndef QS_MSGQ_H
#define QS_MSGQ_H
#include <stddef.h>
#include <stdint.h>

#define QS_MSGQ_LEN 64
#define QS_MSGQ_MAX 128

typedef struct {
    unsigned char buf[QS_MSGQ_LEN][QS_MSGQ_MAX];
    uint16_t len[QS_MSGQ_LEN];
    uint32_t head, count;   /* head = oldest slot */
    uint32_t dropped;       /* oldest messages discarded because the queue was full */
} qs_msgq_t;

void   qs_msgq_init(qs_msgq_t *q);
/* Returns 1 if the oldest message was dropped to make room, 0 otherwise, -1 if len is 0 or
 * > QS_MSGQ_MAX (rejected, queue unchanged). */
int    qs_msgq_push(qs_msgq_t *q, const void *msg, size_t len);
/* Copies the oldest message into out (cap bytes) and removes it; returns its length, or 0 if
 * the queue is empty. A message longer than cap is truncated to cap. */
size_t qs_msgq_pop(qs_msgq_t *q, void *out, size_t cap);
#endif
