/* qs_sha256: SHA-256 (FIPS 180-4) and HMAC-SHA-256 (RFC 2104), portable C11, no malloc.
 * Written for QuakeStop and dedicated to the public domain (CC0 1.0): no attribution needed.
 * Host-tested in common/tests/test_sha256.c against the FIPS 180-2 examples and every RFC 4231
 * HMAC-SHA-256 test case. Used by statusd's challenge-response authentication
 * (docs/statusd-protocol.md). Not constant-time over the key length (the key is the fixed token). */
#ifndef QS_SHA256_H
#define QS_SHA256_H
#include <stddef.h>
#include <stdint.h>

#define QS_SHA256_LEN   32
#define QS_SHA256_BLOCK 64

typedef struct {
    uint32_t h[8];
    uint64_t bytes;                 /* message length so far */
    uint8_t  buf[QS_SHA256_BLOCK];
    size_t   n;                     /* bytes in buf */
} qs_sha256_t;

void qs_sha256_init(qs_sha256_t *c);
void qs_sha256_update(qs_sha256_t *c, const void *data, size_t len);
void qs_sha256_final(qs_sha256_t *c, uint8_t out[QS_SHA256_LEN]);   /* wipes the context */
void qs_sha256(const void *data, size_t len, uint8_t out[QS_SHA256_LEN]);

/* HMAC-SHA-256 of the concatenation of n message parts (parts[i] of lens[i] bytes). */
void qs_hmac_sha256_v(const void *key, size_t klen, const void *const *parts, const size_t *lens, int n,
                      uint8_t out[QS_SHA256_LEN]);
void qs_hmac_sha256(const void *key, size_t klen, const void *msg, size_t mlen, uint8_t out[QS_SHA256_LEN]);

/* Lowercase hex of n bytes into out (2n + 1 bytes, NUL-terminated). */
void qs_hex(const uint8_t *in, size_t n, char *out);
#endif
