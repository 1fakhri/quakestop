/* Host tests for common/qs_sha256: SHA-256 against the FIPS 180-2 examples (appendix B.1-B.3, plus
 * the empty string), HMAC-SHA-256 against every RFC 4231 test case (section 4.2-4.8; case 5 is
 * compared on its 128-bit truncation, as the RFC gives it). Expected values are copied from those
 * documents. */
#include <string.h>
#include "tharness.h"
#include "qs_sha256.h"

static int hex_is(const uint8_t *d, size_t n, const char *want)
{
    char h[2 * QS_SHA256_LEN + 1];
    qs_hex(d, n, h);
    if (strcmp(h, want)) printf("    got %s\n    want %s\n", h, want);
    return !strcmp(h, want);
}

static void fips_180_2(void)
{
    uint8_t d[QS_SHA256_LEN];
    qs_sha256("", 0, d);
    CHECK(hex_is(d, 32, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
    qs_sha256("abc", 3, d);                                                    /* B.1 */
    CHECK(hex_is(d, 32, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
    const char *m2 = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";   /* B.2, 448 bits */
    qs_sha256(m2, strlen(m2), d);
    CHECK(hex_is(d, 32, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"));
    static char a[1000000];                                                    /* B.3, one million 'a' */
    memset(a, 'a', sizeof a);
    qs_sha256(a, sizeof a, d);
    CHECK(hex_is(d, 32, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"));
    /* the same million bytes fed in odd-sized pieces: block boundaries do not matter */
    qs_sha256_t c;
    qs_sha256_init(&c);
    for (size_t off = 0, step = 1; off < sizeof a; off += step, step = step % 97 + 1)
        qs_sha256_update(&c, a + off, off + step > sizeof a ? sizeof a - off : step);
    qs_sha256_final(&c, d);
    CHECK(hex_is(d, 32, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"));
}

static void rfc_4231(void)
{
    uint8_t k[131], m[160], d[QS_SHA256_LEN];
    /* 4.2 test case 1 */
    memset(k, 0x0b, 20);
    qs_hmac_sha256(k, 20, "Hi There", 8, d);
    CHECK(hex_is(d, 32, "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"));
    /* 4.3 test case 2 */
    const char *m2 = "what do ya want for nothing?";
    qs_hmac_sha256("Jefe", 4, m2, strlen(m2), d);
    CHECK(hex_is(d, 32, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"));
    /* 4.4 test case 3 */
    memset(k, 0xaa, 20);
    memset(m, 0xdd, 50);
    qs_hmac_sha256(k, 20, m, 50, d);
    CHECK(hex_is(d, 32, "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"));
    /* 4.5 test case 4 */
    for (int i = 0; i < 25; i++) k[i] = (uint8_t)(i + 1);
    memset(m, 0xcd, 50);
    qs_hmac_sha256(k, 25, m, 50, d);
    CHECK(hex_is(d, 32, "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"));
    /* 4.6 test case 5: truncated to 128 bits */
    memset(k, 0x0c, 20);
    qs_hmac_sha256(k, 20, "Test With Truncation", 20, d);
    CHECK(hex_is(d, 16, "a3b6167473100ee06e0c796c2955552b"));
    /* 4.7 test case 6: a 131-byte key (hashed first) */
    memset(k, 0xaa, 131);
    const char *m6 = "Test Using Larger Than Block-Size Key - Hash Key First";
    qs_hmac_sha256(k, 131, m6, strlen(m6), d);
    CHECK(hex_is(d, 32, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"));
    /* 4.8 test case 7: long key, long data */
    const char *m7 = "This is a test using a larger than block-size key and a larger than block-size data. The key "
                     "needs to be hashed before being used by the HMAC algorithm.";
    qs_hmac_sha256(k, 131, m7, strlen(m7), d);
    CHECK(hex_is(d, 32, "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"));
    /* the parts form gives the same MAC as the joined message (statusd joins "qs-c|", challenge ...) */
    const void *parts[3] = { "This is a test using a larger than block-size key", " and a larger than block-size data.",
                             " The key needs to be hashed before being used by the HMAC algorithm." };
    size_t lens[3] = { strlen(parts[0]), strlen(parts[1]), strlen(parts[2]) };
    qs_hmac_sha256_v(k, 131, parts, lens, 3, d);
    CHECK(hex_is(d, 32, "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"));
}

int main(void)
{
    TH_RUN(fips_180_2);
    TH_RUN(rfc_4231);
    TH_DONE();
}
