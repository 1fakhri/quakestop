/* QuakeStop time helpers: all QuakeStop timestamps are uint64 nanoseconds on CLOCK_MONOTONIC
 * (local) or UTC-disciplined origin time (packets). POSIX only; builds on host gcc and qcc.
 * Build with -D_POSIX_C_SOURCE=200809L under -std=c11. */
#ifndef QS_TIME_H
#define QS_TIME_H
#include <stdint.h>
#include <time.h>

#define QS_NS_PER_S 1000000000ull

static inline uint64_t qs_ns_from_s(double s) { return (uint64_t)(s * 1e9); }
static inline double   qs_s_from_ns(uint64_t ns) { return (double)ns * 1e-9; }

static inline uint64_t qs_now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * QS_NS_PER_S + (uint64_t)ts.tv_nsec;
}
#endif
