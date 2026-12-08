/* .qsr replay records (written by corpus/quakestop_corpus/convert.py). Portable C11.
 * Layout, little endian, no padding; header 38 bytes (Python struct "<4s8s8sHIQI"):
 *   magic "QSR1" | net[8] (NUL padded) | sta[8] | rate_hz u16 (= 100) | n_samples u32 |
 *   t0_ns u64 (UTC ns of sample 0) | link_delay_ms u32
 * then n_samples x (Z, N, E) float32 in m/s^2. NaN samples mark an injected data gap. */
#ifndef QS_QSR_H
#define QS_QSR_H
#include <stddef.h>
#include <stdint.h>

#define QS_QSR_HDR_SIZE 38
#define QS_QSR_MAX_SAMPLES (24u * 3600u * 100u)   /* sanity cap: one day at 100 Hz */

typedef struct {
    char net[9], sta[9];        /* NUL-terminated, [A-Z0-9]{1,8} */
    uint16_t rate_hz;
    uint32_t n;                 /* samples */
    uint64_t t0_ns;
    uint32_t link_delay_ms;
    float *zne;                 /* 3*n floats, Z,N,E interleaved, owned (malloc) */
} qs_qsr_t;

/* Parse a whole .qsr image. On success returns 0 and out->zne is a fresh aligned copy (free with
 * qs_qsr_free). On failure returns -1, sets *err to a static message and leaves out->zne NULL.
 * Rejects: short header, bad magic, rate != QS_RATE_HZ, n == 0 or > QS_QSR_MAX_SAMPLES, a
 * net/sta that is empty or not [A-Z0-9], and a size that is not exactly header + 12*n. */
int  qs_qsr_parse(const void *buf, size_t len, qs_qsr_t *out, const char **err);
int  qs_qsr_load(const char *path, qs_qsr_t *out, const char **err);
void qs_qsr_free(qs_qsr_t *q);
#endif
