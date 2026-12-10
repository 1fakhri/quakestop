/* qs_sha256: see qs_sha256.h. Public domain (CC0 1.0). */
#include <string.h>
#include "qs_sha256.h"

static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void wipe(void *p, size_t n)
{
    volatile uint8_t *v = p;
    while (n--) *v++ = 0;
}

static void block(qs_sha256_t *c, const uint8_t *p)
{
    uint32_t w[64];
    for (int i = 0; i < 16; i++)
        w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = c->h[0], b = c->h[1], cc = c->h[2], d = c->h[3], e = c->h[4], f = c->h[5], g = c->h[6], h = c->h[7];
    for (int i = 0; i < 64; i++) {
        uint32_t S1 = ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t t1 = h + S1 + ch + K[i] + w[i];
        uint32_t S0 = ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22);
        uint32_t mj = (a & b) ^ (a & cc) ^ (b & cc);
        uint32_t t2 = S0 + mj;
        h = g; g = f; f = e; e = d + t1; d = cc; cc = b; b = a; a = t1 + t2;
    }
    c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
    c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
    wipe(w, sizeof w);
}

void qs_sha256_init(qs_sha256_t *c)
{
    static const uint32_t H0[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
    memcpy(c->h, H0, sizeof H0);
    c->bytes = 0;
    c->n = 0;
}

void qs_sha256_update(qs_sha256_t *c, const void *data, size_t len)
{
    const uint8_t *p = data;
    c->bytes += len;
    while (len > 0) {
        size_t take = QS_SHA256_BLOCK - c->n < len ? QS_SHA256_BLOCK - c->n : len;
        memcpy(c->buf + c->n, p, take);
        c->n += take;
        p += take;
        len -= take;
        if (c->n == QS_SHA256_BLOCK) { block(c, c->buf); c->n = 0; }
    }
}

void qs_sha256_final(qs_sha256_t *c, uint8_t out[QS_SHA256_LEN])
{
    uint64_t bits = c->bytes * 8;
    uint8_t pad = 0x80;
    qs_sha256_update(c, &pad, 1);
    uint8_t zero = 0;
    while (c->n != 56) qs_sha256_update(c, &zero, 1);
    uint8_t len[8];
    for (int i = 0; i < 8; i++) len[i] = (uint8_t)(bits >> (56 - 8 * i));
    qs_sha256_update(c, len, 8);
    for (int i = 0; i < 8; i++) {
        out[4 * i] = (uint8_t)(c->h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(c->h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(c->h[i] >> 8);
        out[4 * i + 3] = (uint8_t)c->h[i];
    }
    wipe(c, sizeof *c);
}

void qs_sha256(const void *data, size_t len, uint8_t out[QS_SHA256_LEN])
{
    qs_sha256_t c;
    qs_sha256_init(&c);
    qs_sha256_update(&c, data, len);
    qs_sha256_final(&c, out);
}

void qs_hmac_sha256_v(const void *key, size_t klen, const void *const *parts, const size_t *lens, int n,
                      uint8_t out[QS_SHA256_LEN])
{
    uint8_t k[QS_SHA256_BLOCK], pad[QS_SHA256_BLOCK], inner[QS_SHA256_LEN];
    memset(k, 0, sizeof k);
    if (klen > QS_SHA256_BLOCK) qs_sha256(key, klen, k);      /* a long key is hashed first */
    else if (klen) memcpy(k, key, klen);
    qs_sha256_t c;
    for (int i = 0; i < QS_SHA256_BLOCK; i++) pad[i] = k[i] ^ 0x36;
    qs_sha256_init(&c);
    qs_sha256_update(&c, pad, sizeof pad);
    for (int i = 0; i < n; i++) qs_sha256_update(&c, parts[i], lens[i]);
    qs_sha256_final(&c, inner);
    for (int i = 0; i < QS_SHA256_BLOCK; i++) pad[i] = k[i] ^ 0x5c;
    qs_sha256_init(&c);
    qs_sha256_update(&c, pad, sizeof pad);
    qs_sha256_update(&c, inner, sizeof inner);
    qs_sha256_final(&c, out);
    wipe(k, sizeof k);
    wipe(pad, sizeof pad);
    wipe(inner, sizeof inner);
}

void qs_hmac_sha256(const void *key, size_t klen, const void *msg, size_t mlen, uint8_t out[QS_SHA256_LEN])
{
    const void *parts[1] = { msg };
    size_t lens[1] = { mlen };
    qs_hmac_sha256_v(key, klen, parts, lens, 1, out);
}

void qs_hex(const uint8_t *in, size_t n, char *out)
{
    static const char D[] = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        out[2 * i] = D[in[i] >> 4];
        out[2 * i + 1] = D[in[i] & 15];
    }
    out[2 * n] = 0;
}
