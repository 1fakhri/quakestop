/* Tiny test harness: CHECK / CHECK_NEAR, pass/fail counters, nonzero exit on failure. */
#ifndef THARNESS_H
#define THARNESS_H
#include <stdio.h>
#include <math.h>

static int th_pass_, th_fail_;

#define CHECK(cond) do { \
    if (cond) { th_pass_++; } \
    else { th_fail_++; printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); } \
} while (0)

#define CHECK_NEAR(actual, expected, tol) do { \
    double a_ = (double)(actual), e_ = (double)(expected), t_ = (double)(tol); \
    if (fabs(a_ - e_) <= t_) { th_pass_++; } \
    else { th_fail_++; printf("  FAIL %s:%d: %s = %.6g, expected %.6g +/- %.3g\n", \
                              __FILE__, __LINE__, #actual, a_, e_, t_); } \
} while (0)

#define TH_RUN(fn) do { int f0_ = th_fail_; fn(); \
    printf("%s %s\n", th_fail_ == f0_ ? "ok  " : "FAIL", #fn); } while (0)

#define TH_DONE() do { \
    printf("%d checks passed, %d failed\n", th_pass_, th_fail_); \
    return th_fail_ ? 1 : 0; } while (0)
#endif
