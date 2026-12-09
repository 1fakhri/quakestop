/* Bounded drop-oldest message queue; see qs_msgq.h. */
#include <string.h>
#include "qs_msgq.h"

void qs_msgq_init(qs_msgq_t *q)
{
    q->head = q->count = q->dropped = 0;
}

int qs_msgq_push(qs_msgq_t *q, const void *msg, size_t len)
{
    if (len == 0 || len > QS_MSGQ_MAX) return -1;
    int dropped = 0;
    if (q->count == QS_MSGQ_LEN) {               /* full: discard the oldest */
        q->head = (q->head + 1) % QS_MSGQ_LEN;
        q->count--;
        q->dropped++;
        dropped = 1;
    }
    uint32_t slot = (q->head + q->count) % QS_MSGQ_LEN;
    memcpy(q->buf[slot], msg, len);
    q->len[slot] = (uint16_t)len;
    q->count++;
    return dropped;
}

size_t qs_msgq_pop(qs_msgq_t *q, void *out, size_t cap)
{
    if (q->count == 0) return 0;
    size_t n = q->len[q->head];
    if (n > cap) n = cap;
    memcpy(out, q->buf[q->head], n);
    q->head = (q->head + 1) % QS_MSGQ_LEN;
    q->count--;
    return n;
}
