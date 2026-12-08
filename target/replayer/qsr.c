/* .qsr reader. Decodes little-endian fields byte by byte (no unaligned loads: the samples start
 * at offset 38) and copies the samples into an aligned array. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "qs_proto.h"
#include "qsr.h"

static uint16_t get16(const unsigned char *p) { return (uint16_t)(p[0] | (p[1] << 8)); }
static uint32_t get32(const unsigned char *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static uint64_t get64(const unsigned char *p) { return (uint64_t)get32(p) | ((uint64_t)get32(p + 4) << 32); }

/* Copy an 8-byte NUL-padded code; 1 if it is 1..8 chars of [A-Z0-9]. */
static int get_code(const unsigned char *p, char out[9])
{
    int n = 0;
    while (n < 8 && p[n]) n++;
    for (int i = n; i < 8; i++) if (p[i]) return 0;      /* junk after the terminator */
    if (n == 0) return 0;
    for (int i = 0; i < n; i++) {
        unsigned char c = p[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) return 0;
        out[i] = (char)c;
    }
    out[n] = '\0';
    return 1;
}

int qs_qsr_parse(const void *buf, size_t len, qs_qsr_t *out, const char **err)
{
    const unsigned char *b = buf;
    memset(out, 0, sizeof *out);
    if (len < QS_QSR_HDR_SIZE) { *err = "short header"; return -1; }
    if (memcmp(b, "QSR1", 4) != 0) { *err = "bad magic (not QSR1)"; return -1; }
    if (!get_code(b + 4, out->net) || !get_code(b + 12, out->sta)) {
        *err = "net/sta must be 1-8 chars of [A-Z0-9]"; return -1;
    }
    out->rate_hz = get16(b + 20);
    out->n = get32(b + 22);
    out->t0_ns = get64(b + 26);
    out->link_delay_ms = get32(b + 34);
    if (out->rate_hz != QS_RATE_HZ) { *err = "rate_hz is not 100"; return -1; }
    if (out->n == 0 || out->n > QS_QSR_MAX_SAMPLES) { *err = "bad sample count"; return -1; }
    if (len != QS_QSR_HDR_SIZE + (size_t)out->n * 12) { *err = "size does not match sample count (truncated?)"; return -1; }

    float *zne = malloc((size_t)out->n * 3 * sizeof(float));
    if (!zne) { *err = "out of memory"; return -1; }
    const unsigned char *d = b + QS_QSR_HDR_SIZE;
    for (size_t i = 0; i < (size_t)out->n * 3; i++) {
        uint32_t u = get32(d + 4 * i);
        memcpy(&zne[i], &u, sizeof u);
    }
    out->zne = zne;
    return 0;
}

int qs_qsr_load(const char *path, qs_qsr_t *out, const char **err)
{
    memset(out, 0, sizeof *out);
    FILE *f = fopen(path, "rb");
    if (!f) { *err = "cannot open file"; return -1; }
    unsigned char *buf = NULL;
    long sz = -1;
    if (fseek(f, 0, SEEK_END) == 0) sz = ftell(f);
    if (sz < 0 || (unsigned long)sz > QS_QSR_HDR_SIZE + (unsigned long)QS_QSR_MAX_SAMPLES * 12ul ||
        fseek(f, 0, SEEK_SET) != 0) {
        fclose(f); *err = "cannot size file (or too large)"; return -1;
    }
    buf = malloc(sz ? (size_t)sz : 1);
    if (!buf) { fclose(f); *err = "out of memory"; return -1; }
    size_t got = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    if (got != (size_t)sz) { free(buf); *err = "short read"; return -1; }
    int r = qs_qsr_parse(buf, (size_t)sz, out, err);
    free(buf);
    return r;
}

void qs_qsr_free(qs_qsr_t *q)
{
    free(q->zne);
    q->zne = NULL;
}
