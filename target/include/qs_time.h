/* QuakeStop time helpers. Two clocks, never mixed:
 *  - qs_wall_ns(): CLOCK_REALTIME (UTC, NTP/PTP-disciplined). Packet t_origin_ns / t_arrival_ns,
 *    qs_trig_t.t_ns and the now_ns passed to qs_vote / qs_health_update are all on this clock.
 *  - qs_now_ns(): CLOCK_MONOTONIC. Only for local intervals, deadlines and timers.
 * POSIX only; builds on host gcc and qcc.
 * Build with -D_POSIX_C_SOURCE=200809L under -std=c11. */
#ifndef QS_TIME_H
#define QS_TIME_H
#include <stdint.h>
#include <time.h>

#define QS_NS_PER_S 1000000000ull

static inline uint64_t qs_ns_from_s(double s) { return (uint64_t)(s * 1e9); }
static inline double   qs_s_from_ns(uint64_t ns) { return (double)ns * 1e-9; }

static inline uint64_t qs_wall_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * QS_NS_PER_S + (uint64_t)ts.tv_nsec;
}

static inline uint64_t qs_now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * QS_NS_PER_S + (uint64_t)ts.tv_nsec;
}
#endif
