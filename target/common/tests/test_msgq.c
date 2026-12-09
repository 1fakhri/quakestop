/* Host tests for the bounded drop-oldest message queue. */
#include <string.h>
#include "tharness.h"
#include "qs_msgq.h"
#include "qs_proto.h"

static void fifo_order_and_empty(void)
{
    static qs_msgq_t q;
    qs_msgq_init(&q);
    char out[QS_MSGQ_MAX];
    CHECK(qs_msgq_pop(&q, out, sizeof out) == 0);
    CHECK(qs_msgq_push(&q, "abc", 3) == 0);
    CHECK(qs_msgq_push(&q, "hello", 5) == 0);
    CHECK(qs_msgq_pop(&q, out, sizeof out) == 3 && memcmp(out, "abc", 3) == 0);
    CHECK(qs_msgq_pop(&q, out, sizeof out) == 5 && memcmp(out, "hello", 5) == 0);
    CHECK(qs_msgq_pop(&q, out, sizeof out) == 0);
    CHECK(q.dropped == 0);
}

static void full_queue_drops_oldest(void)
{
    static qs_msgq_t q;
    qs_msgq_init(&q);
    for (uint32_t i = 0; i < QS_MSGQ_LEN; i++) CHECK(qs_msgq_push(&q, &i, sizeof i) == 0);
    uint32_t extra = 1000;
    CHECK(qs_msgq_push(&q, &extra, sizeof extra) == 1);   /* drops message 0 */
    CHECK(q.dropped == 1 && q.count == QS_MSGQ_LEN);
    uint32_t v = 0;
    CHECK(qs_msgq_pop(&q, &v, sizeof v) == sizeof v && v == 1);
    uint32_t last = 0; size_t n;
    while ((n = qs_msgq_pop(&q, &v, sizeof v)) != 0) last = v;
    CHECK(last == 1000);
}

static void rejects_bad_lengths_and_truncates(void)
{
    static qs_msgq_t q;
    qs_msgq_init(&q);
    unsigned char big[QS_MSGQ_MAX + 1];
    memset(big, 7, sizeof big);
    CHECK(qs_msgq_push(&q, big, 0) == -1);
    CHECK(qs_msgq_push(&q, big, sizeof big) == -1);
    CHECK(q.count == 0);
    CHECK(qs_msgq_push(&q, big, QS_MSGQ_MAX) == 0);
    unsigned char small[4];
    CHECK(qs_msgq_pop(&q, small, sizeof small) == sizeof small && small[3] == 7);
}

static void status_messages_fit(void)
{
    CHECK(sizeof(qs_status_t) <= QS_MSGQ_MAX);
    CHECK(sizeof(qs_replay_status_t) <= QS_MSGQ_MAX);
}

int main(void)
{
    TH_RUN(fifo_order_and_empty);
    TH_RUN(full_queue_drops_oldest);
    TH_RUN(rejects_bad_lengths_and_truncates);
    TH_RUN(status_messages_fit);
    TH_DONE();
}
