/* Host tests: statusd command layer (statusd/cmd.c) and JSON parser/writer (statusd/json.c).
 * Brief cases (verbatim): valid `replay napa_2014` accepted; `replay ../x`, `drill rm_-rf`, a
 * 16 KB + 1 line and a missing auth are rejected with the exact codes E_AUTH, E_CMD, E_ARG, E_SIZE. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "tharness.h"
#include "cmd.h"
#include "json.h"

#define TOKEN "0123456789abcdef0123456789abcdef-token"

static int contains(const char *hay, size_t n, const char *needle)
{
    size_t m = strlen(needle);
    for (size_t i = 0; i + m <= n; i++) if (!memcmp(hay + i, needle, m)) return 1;
    return 0;
}

static const char *TOK = "0123456789abcdef0123456789abcdef-token";   /* 38 chars, test only */
#define CHAL  "00112233445566778899aabbccddeeff"
#define BOOT  "0123456789abcdef"
#define CNONCE "ffeeddccbbaa99887766554433221100"
/* HMAC-SHA-256(TOK, "qs-c|" CHAL "|" BOOT) and (TOK, "qs-s|" CHAL "|" CNONCE "|" BOOT), computed
 * independently with Python's hmac module (hmac.new(tok, msg, hashlib.sha256).hexdigest()) */
#define WANT_C "e68e8c66fb1274f6fe9e36d178ea7da315996baad963a2fccbb23e22ca5219ca"
#define WANT_S "eb4a092b5c250429024ecff00e88dd03c26e216d6ae90c31790f583e66d4d3d5"

/* the client's answer line to challenge `chal` with token `tok` */
static void answer(char *out, size_t cap, const char *tok, const char *chal, const char *cnonce)
{
    char mac[QS_MAC_HEX + 1];
    qs_auth_client_mac(tok, chal, BOOT, mac);
    snprintf(out, cap, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}", mac, cnonce);
}

/* run one line through a fresh session that is already authenticated */
static int authed(const char *line, qs_sess_out_t *o)
{
    qs_sess_t s;
    qs_sess_init(&s, CHAL, BOOT, 0);
    char auth[256];
    answer(auth, sizeof auth, TOK, CHAL, CNONCE);
    qs_sess_out_t a;
    qs_sess_line(&s, auth, strlen(auth), TOK, &a);
    if (!a.reply_ok) return -100;
    qs_sess_line(&s, line, strlen(line), TOK, o);
    return o->has_cmd ? QS_E_OK : o->err;
}
static int cmd_err(const char *line) { qs_sess_out_t o; return authed(line, &o); }

static int count_line(void *ctx, const char *l, size_t n) { (void)l; (void)n; (*(int *)ctx)++; return 0; }
#define P(s) qs_json_parse(&j, (s), strlen(s))

/* ------------------------------------------------------------------ brief cases */
static void brief_cases(void)
{
    qs_sess_out_t o;
    CHECK(authed("{\"cmd\":\"replay\",\"args\":[\"napa_2014\"]}", &o) == QS_E_OK);
    CHECK(o.cmd.op == QS_SC_REPLAY && !strcmp(o.cmd.arg, "napa_2014") && !o.close);
    CHECK(cmd_err("{\"cmd\":\"replay\",\"args\":[\"../x\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"drill\",\"args\":[\"rm_-rf\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"rm\",\"args\":[]}") == QS_E_CMD);

    /* 16 KB + 1 line: E_SIZE from the line assembler, before any parsing */
    static qs_lineacc_t acc;
    qs_lineacc_init(&acc);
    static char big[QS_LINE_MAX + 2];
    memset(big, 'x', QS_LINE_MAX + 1);
    big[QS_LINE_MAX + 1] = '\n';
    int lines = 0;
    CHECK(qs_lineacc_feed(&acc, big, QS_LINE_MAX + 2, count_line, &lines) == QS_E_SIZE && lines == 0);
    /* ... and the session rejects an oversize line handed to it directly */
    qs_sess_t s;
    qs_sess_init(&s, CHAL, BOOT, 0);
    qs_sess_line(&s, big, QS_LINE_MAX + 1, TOK, &o);
    CHECK(o.err == QS_E_SIZE && o.close);

    /* missing auth: a command first -> E_AUTH and close */
    qs_sess_init(&s, CHAL, BOOT, 0);
    const char *c = "{\"cmd\":\"replay\",\"args\":[\"napa_2014\"]}";
    qs_sess_line(&s, c, strlen(c), TOK, &o);
    CHECK(o.err == QS_E_AUTH && o.close && !o.has_cmd && !o.reply_ok);
    CHECK(!strcmp(qs_err_name(QS_E_AUTH), "E_AUTH") && !strcmp(qs_err_name(QS_E_CMD), "E_CMD") &&
          !strcmp(qs_err_name(QS_E_ARG), "E_ARG") && !strcmp(qs_err_name(QS_E_SIZE), "E_SIZE") &&
          !strcmp(qs_err_name(QS_E_BUSY), "E_BUSY") && qs_err_name(QS_E_OK) == NULL);
}

static void line_assembler(void)
{
    static qs_lineacc_t a;
    qs_lineacc_init(&a);
    int n = 0;
    /* split across feeds, CRLF tolerated by the session (assembler passes '\r' through) */
    CHECK(qs_lineacc_feed(&a, "{\"a\":", 5, count_line, &n) == 0 && n == 0);
    CHECK(qs_lineacc_feed(&a, "1}\n{\"b\":2}\n\n", 12, count_line, &n) == 0 && n == 2);   /* empty line skipped */
    /* exactly 16 KB is accepted */
    static char buf[QS_LINE_MAX + 1];
    memset(buf, 'y', QS_LINE_MAX);
    buf[QS_LINE_MAX] = '\n';
    n = 0;
    qs_lineacc_init(&a);
    CHECK(qs_lineacc_feed(&a, buf, QS_LINE_MAX, count_line, &n) == 0);
    CHECK(qs_lineacc_feed(&a, buf + QS_LINE_MAX, 1, count_line, &n) == 0 && n == 1);
    /* 16 KB + 1 split over two feeds without a newline */
    qs_lineacc_init(&a);
    CHECK(qs_lineacc_feed(&a, buf, QS_LINE_MAX, count_line, &n) == 0);
    CHECK(qs_lineacc_feed(&a, "z", 1, count_line, &n) == QS_E_SIZE);
}


/* ------------------------------------------------------------------ pre-auth limits, wiping */
static int keep_line(void *ctx, const char *l, size_t n)
{
    char **dst = ctx;
    *dst = (char *)l;
    (void)n;
    return 0;
}

static void preauth_line_cap_and_wipe(void)
{
    static qs_lineacc_t a;
    qs_lineacc_init(&a);
    CHECK(a.max == QS_LINE_MAX);
    qs_lineacc_set_max(&a, QS_PREAUTH_LINE_MAX);
    static char buf[QS_PREAUTH_LINE_MAX + 2];
    memset(buf, 'a', sizeof buf);
    int n = 0;
    CHECK(qs_lineacc_feed(&a, buf, QS_PREAUTH_LINE_MAX, count_line, &n) == 0);      /* 300 bytes: fine */
    CHECK(qs_lineacc_feed(&a, buf, 1, count_line, &n) == QS_E_SIZE);                /* 301st: E_SIZE */
    qs_lineacc_init(&a);
    qs_lineacc_set_max(&a, QS_PREAUTH_LINE_MAX);
    buf[QS_PREAUTH_LINE_MAX] = '\n';
    CHECK(qs_lineacc_feed(&a, buf, QS_PREAUTH_LINE_MAX + 1, count_line, &n) == 0 && n == 1);
    /* the one valid answer fits the pre-auth cap with room to spare */
    char auth[256];
    answer(auth, sizeof auth, TOKEN, CHAL, CNONCE);
    CHECK(strlen(auth) == 119 && strlen(auth) <= QS_PREAUTH_LINE_MAX);
    /* the session enforces the cap too (a caller that forgot the assembler cap) */
    qs_sess_t s;
    qs_sess_out_t o;
    qs_sess_init(&s, CHAL, BOOT, 0);
    char big[QS_PREAUTH_LINE_MAX + 40];
    snprintf(big, sizeof big, "{\"auth\":\"%0*d\"}", QS_PREAUTH_LINE_MAX, 0);
    qs_sess_line(&s, big, strlen(big), TOKEN, &o);
    CHECK(o.err == QS_E_SIZE && o.close && s.st == QS_SS_CLOSED);
    /* after auth, 16 KB lines are fine again */
    qs_sess_init(&s, CHAL, BOOT, 0);
    qs_sess_line(&s, auth, strlen(auth), TOKEN, &o);
    CHECK(o.reply_ok);
    qs_sess_line(&s, big, strlen(big), TOKEN, &o);
    CHECK(o.err == QS_E_CMD && !o.close);
    /* consumed lines are wiped from the assembler's buffer (the presented MAC does not linger) */
    qs_lineacc_init(&a);
    char *seen = NULL;
    CHECK(qs_lineacc_feed(&a, auth, strlen(auth), keep_line, &seen) == 0 && seen == NULL);
    CHECK(qs_lineacc_feed(&a, "\n", 1, keep_line, &seen) == 0 && seen == a.buf);
    CHECK(!contains(a.buf, sizeof a.buf, WANT_C));
    CHECK(!contains(auth, strlen(auth), TOKEN));            /* the token itself never appears on the wire */
}

/* ------------------------------------------------------------------ admission */
static void admission_policy(void)
{
    const uint64_t NOW = 10ull * 1000000000ull, OLD = NOW - QS_EVICT_MIN_AGE_NS;
    qs_slot_t sl[4];
    int ev;
    memset(sl, 0, sizeof sl);
    CHECK(qs_admit(sl, 4, NOW, &ev) == 0 && ev == 0);                    /* free slot */
    for (int i = 0; i < 4; i++) { sl[i].used = 1; sl[i].authed = 1; sl[i].polled = 1; sl[i].since_ns = OLD - 100 + i; }
    sl[2].used = 0;
    CHECK(qs_admit(sl, 4, NOW, &ev) == 2 && ev == 0);
    sl[2].used = 1;
    CHECK(qs_admit(sl, 4, NOW, &ev) == -1 && ev == 0);                   /* 4 authenticated: refuse */
    sl[3].authed = 0;
    CHECK(qs_admit(sl, 4, NOW, &ev) == 3 && ev == 1);                    /* evict the unauthenticated one */
    sl[1].authed = 0; sl[1].since_ns = OLD - 50;                         /* two pending: the oldest goes */
    CHECK(qs_admit(sl, 4, NOW, &ev) == 3 && ev == 1);
    sl[3].since_ns = OLD - 10;
    CHECK(qs_admit(sl, 4, NOW, &ev) == 1 && ev == 1);
    for (int i = 0; i < 4; i++) sl[i].authed = 0;                        /* 4 squatters: still admitted */
    sl[0].since_ns = OLD - 1000;
    CHECK(qs_admit(sl, 4, NOW, &ev) == 0 && ev == 1);
    CHECK(qs_admit(sl, 0, NOW, &ev) == -1);

    /* a just-admitted client (the bridge, its auth line already in the socket) is protected until it
     * has had a read pass AND is QS_EVICT_MIN_AGE_NS old: a connect flood cannot evict it */
    for (int i = 0; i < 4; i++) { sl[i].used = 1; sl[i].authed = 1; sl[i].polled = 1; sl[i].since_ns = OLD - 1000; }
    sl[3].authed = 0; sl[3].polled = 0; sl[3].since_ns = OLD - 1000;    /* old but never read */
    CHECK(qs_admit(sl, 4, NOW, &ev) == -1 && ev == 0);
    sl[3].polled = 1; sl[3].since_ns = NOW - QS_EVICT_MIN_AGE_NS + 1;    /* read, but 1 ns too young */
    CHECK(qs_admit(sl, 4, NOW, &ev) == -1 && ev == 0);                   /* the youngest is protected: refuse */
    sl[3].since_ns = OLD;
    CHECK(qs_admit(sl, 4, NOW, &ev) == 3 && ev == 1);                    /* exactly 250 ms and read: evictable */
    sl[2].authed = 0; sl[2].polled = 1; sl[2].since_ns = NOW - 1000;    /* a young one never shields an old one */
    CHECK(qs_admit(sl, 4, NOW, &ev) == 3 && ev == 1);
}

/* ------------------------------------------------------------------ auth */
/* The MACs, the challenge line and the good path (M2: docs/statusd-protocol.md, "Authentication"). */
static void auth_challenge_response(void)
{
    char mac[QS_MAC_HEX + 1];
    qs_auth_client_mac(TOK, CHAL, BOOT, mac);
    CHECK(!strcmp(mac, WANT_C));
    qs_auth_server_mac(TOK, CHAL, CNONCE, BOOT, mac);
    CHECK(!strcmp(mac, WANT_S));
    qs_sess_t s;
    qs_sess_out_t o;
    qs_sess_init(&s, CHAL, BOOT, 1000);
    char line[128];
    int n = qs_sess_challenge_line(&s, line, sizeof line);
    CHECK(n > 0 && !strcmp(line, "{\"challenge\":\"" CHAL "\",\"boot_id\":\"" BOOT "\"}\n"));
    char auth[256];
    answer(auth, sizeof auth, TOK, CHAL, CNONCE);
    CHECK(!strcmp(auth, "{\"auth\":\"" WANT_C "\",\"cnonce\":\"" CNONCE "\"}"));
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.reply_ok && o.err == QS_E_OK && !o.close && !strcmp(o.proof, WANT_S));
    CHECK(s.st == QS_SS_OPEN && s.challenge[0] == 0);       /* the challenge is gone: single use */
    /* key order does not matter; a CRLF line works */
    qs_sess_init(&s, CHAL, BOOT, 0);
    qs_auth_client_mac(TOK, CHAL, BOOT, mac);
    snprintf(auth, sizeof auth, "{\"cnonce\":\"%s\",\"auth\":\"%s\"}\r", CNONCE, mac);
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.reply_ok && !strcmp(o.proof, WANT_S));
    /* auth again after auth -> E_CMD (not a command), session stays open */
    answer(auth, sizeof auth, TOK, CHAL, CNONCE);
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.err == QS_E_CMD && !o.close && !o.reply_ok);
    const char *stop = "{\"cmd\":\"stop\",\"args\":[]}";
    qs_sess_line(&s, stop, strlen(stop), TOK, &o);
    CHECK(o.has_cmd && o.cmd.op == QS_SC_STOP);
}

static void auth_bad_answers(void)
{
    qs_sess_t s;
    qs_sess_out_t o;
    char auth[512], mac[QS_MAC_HEX + 1], up[QS_MAC_HEX + 1];
    qs_auth_client_mac(TOK, CHAL, BOOT, mac);
    for (int i = 0; i <= QS_MAC_HEX; i++) up[i] = (char)(mac[i] >= 'a' && mac[i] <= 'f' ? mac[i] - 32 : mac[i]);
    char wrongtok[QS_MAC_HEX + 1], wrongboot[QS_MAC_HEX + 1], flipped[QS_MAC_HEX + 1];
    qs_auth_client_mac("0123456789abcdef0123456789abcdef-tokeX", CHAL, BOOT, wrongtok);
    qs_auth_client_mac(TOK, CHAL, "fedcba9876543210", wrongboot);
    memcpy(flipped, mac, sizeof flipped);
    flipped[QS_MAC_HEX - 1] = flipped[QS_MAC_HEX - 1] == '0' ? '1' : '0';
    char bad[16][512];
    int nb = 0;
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}", wrongtok, CNONCE);      /* wrong token */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}", wrongboot, CNONCE);     /* other boot id */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}", flipped, CNONCE);       /* last char off */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\"}", up, CNONCE);            /* uppercase hex */
    snprintf(bad[nb++], 512, "{\"auth\":\"%.63s\",\"cnonce\":\"%s\"}", mac, CNONCE);        /* 63 chars */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s0\",\"cnonce\":\"%s\"}", mac, CNONCE);          /* 65 chars */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%.31s\"}", mac, CNONCE);        /* short nonce */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%.31sg\"}", mac, CNONCE);       /* non-hex nonce */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\"}", mac);                                     /* no nonce */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\",\"cmd\":\"stop\"}", mac, CNONCE);   /* extra key */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"auth\":\"%s\"}", mac, mac);                /* no nonce, twice */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\"}", TOK);                                     /* the old raw token */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":%d}", mac, 1);                   /* nonce not a string */
    snprintf(bad[nb++], 512, "{\"auth\":\"%s\",\"cnonce\":\"%s\"} x", mac, CNONCE);         /* trailing junk */
    snprintf(bad[nb++], 512, "%s", "{\"cmd\":\"stop\",\"args\":[]}");                       /* a command first */
    snprintf(bad[nb++], 512, "%s", "");
    for (int i = 0; i < nb; i++) {
        qs_sess_init(&s, CHAL, BOOT, 0);
        qs_sess_line(&s, bad[i], strlen(bad[i]), TOK, &o);
        if (!(o.err == QS_E_AUTH && o.close && !o.reply_ok && !o.proof[0])) printf("    bad answer %d accepted: %s\n", i, bad[i]);
        CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok && !o.proof[0]);
        /* after a failed answer nothing more is accepted, not even the right one */
        answer(auth, sizeof auth, TOK, CHAL, CNONCE);
        qs_sess_line(&s, auth, strlen(auth), TOK, &o);
        CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    }
}

/* A replayed answer never verifies: each connection gets its own challenge, and a session checks the
 * first line against its challenge only once. */
static void auth_replayed_challenge(void)
{
    qs_sess_t a, b;
    qs_sess_out_t o;
    char ans[256];
    answer(ans, sizeof ans, TOK, CHAL, CNONCE);         /* recorded from connection A */
    qs_sess_init(&a, CHAL, BOOT, 0);
    qs_sess_line(&a, ans, strlen(ans), TOK, &o);
    CHECK(o.reply_ok);
    qs_sess_init(&b, "ffffffffffffffffffffffffffffffff", BOOT, 0);   /* connection B, another challenge */
    qs_sess_line(&b, ans, strlen(ans), TOK, &o);
    CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    /* a malformed challenge or boot id can never be answered (fails closed) */
    qs_sess_init(&b, "0011", BOOT, 0);
    answer(ans, sizeof ans, TOK, "0011", CNONCE);
    qs_sess_line(&b, ans, strlen(ans), TOK, &o);
    CHECK(o.err == QS_E_AUTH && !o.reply_ok);
    qs_sess_init(&b, CHAL, "not-hex-boot-id!", 0);
    qs_sess_line(&b, ans, strlen(ans), TOK, &o);
    CHECK(o.err == QS_E_AUTH && !o.reply_ok);
    /* a different cnonce gives a different server proof (the client binds its own freshness) */
    char p1[QS_MAC_HEX + 1], p2[QS_MAC_HEX + 1];
    qs_auth_server_mac(TOK, CHAL, CNONCE, BOOT, p1);
    qs_auth_server_mac(TOK, CHAL, "00000000000000000000000000000000", BOOT, p2);
    CHECK(strcmp(p1, p2) != 0);
}

/* 2 s from the challenge to the answer, then E_AUTH "auth timeout" and close. */
static void auth_timeout(void)
{
    const uint64_t T0 = 5000000000ull;
    qs_sess_t s;
    qs_sess_out_t o;
    qs_sess_init(&s, CHAL, BOOT, T0);
    CHECK(QS_AUTH_TIMEOUT_NS == 2000000000ull);
    CHECK(!qs_sess_expired(&s, T0) && !qs_sess_expired(&s, T0 + QS_AUTH_TIMEOUT_NS - 1));
    CHECK(qs_sess_expired(&s, T0 + QS_AUTH_TIMEOUT_NS) && s.st == QS_SS_CLOSED && !s.challenge[0]);
    char ans[256];
    answer(ans, sizeof ans, TOK, CHAL, CNONCE);
    qs_sess_line(&s, ans, strlen(ans), TOK, &o);           /* the right answer, too late */
    CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    /* an authenticated session never expires */
    qs_sess_init(&s, CHAL, BOOT, T0);
    qs_sess_line(&s, ans, strlen(ans), TOK, &o);
    CHECK(o.reply_ok && !qs_sess_expired(&s, T0 + 100ull * QS_AUTH_TIMEOUT_NS) && s.st == QS_SS_OPEN);
}

/* L1: a peer that failed waits 0.5 s, 1 s, 2 s ... (cap 8 s) for its next challenge; success or
 * 60 s of quiet clears it; other peers are not held. */
static void auth_peer_delay(void)
{
    static qs_peers_t t;
    qs_peers_init(&t);
    const uint32_t A = 0x0202000au, B = 0x0f02000au;    /* 10.0.2.2, 10.0.2.15 (network order bytes) */
    const uint64_t S = 1000000000ull, T0 = 100 * S;
    CHECK(qs_peers_hold_until(&t, A, T0) == 0);
    qs_peers_fail(&t, A, T0);
    CHECK(qs_peers_hold_until(&t, A, T0) == T0 + QS_PEER_DELAY_MIN_NS);
    CHECK(qs_peers_hold_until(&t, A, T0 + QS_PEER_DELAY_MIN_NS) == 0);   /* the hold is over */
    CHECK(qs_peers_hold_until(&t, B, T0) == 0);                          /* another peer: no hold */
    uint64_t now = T0, want = QS_PEER_DELAY_MIN_NS;
    for (int k = 2; k <= 8; k++) {                                       /* 1, 2, 4, 8, 8, 8 s */
        now += S;
        qs_peers_fail(&t, A, now);
        want = want * 2 > QS_PEER_DELAY_MAX_NS ? QS_PEER_DELAY_MAX_NS : want * 2;
        CHECK(qs_peers_hold_until(&t, A, now) == now + want);
    }
    CHECK(want == QS_PEER_DELAY_MAX_NS && QS_PEER_DELAY_MAX_NS == 8 * S);
    qs_peers_ok(&t, A);                                                  /* a success clears it */
    CHECK(qs_peers_hold_until(&t, A, now) == 0);
    qs_peers_fail(&t, A, now);
    CHECK(qs_peers_hold_until(&t, A, now + QS_PEER_FORGET_NS) == 0);     /* 60 s quiet: forgotten */
    qs_peers_fail(&t, A, now + QS_PEER_FORGET_NS);                       /* and starts again at 0.5 s */
    CHECK(qs_peers_hold_until(&t, A, now + QS_PEER_FORGET_NS) == now + QS_PEER_FORGET_NS + QS_PEER_DELAY_MIN_NS);
    for (uint32_t ip = 1; ip <= 2 * QS_PEERS; ip++) qs_peers_fail(&t, ip << 8, now + ip);   /* table full: reused */
    CHECK(qs_peers_hold_until(&t, (2 * QS_PEERS) << 8, now + 2 * QS_PEERS) > 0);
}

static void token_compare_constant_time(void)
{
    const char *t = TOK;
    size_t n = strlen(t);
    char a[64], b[64];
    memcpy(a, t, n + 1);
    memcpy(b, t, n + 1);
    a[0] ^= 1;          /* differs at the first byte */
    b[n - 1] ^= 1;      /* differs at the last byte */
    CHECK(qs_ct_equal(t, n, t, n) == 1);
    CHECK(qs_ct_equal(a, n, t, n) == 0);
    size_t w1 = qs_ct_last_walk;
    CHECK(qs_ct_equal(b, n, t, n) == 0);
    size_t w2 = qs_ct_last_walk;
    CHECK(w1 == QS_TOKEN_MAX && w2 == QS_TOKEN_MAX);       /* no early exit; always QS_TOKEN_MAX bytes (L1) */
    CHECK(qs_ct_equal("short", 5, t, n) == 0 && qs_ct_last_walk == QS_TOKEN_MAX);   /* not the lengths either */
    CHECK(qs_ct_equal(t, n - 1, t, n) == 0);                             /* prefix is not equal */
    CHECK(qs_ct_equal("", 0, "", 0) == 1 && qs_ct_last_walk == QS_TOKEN_MAX);
}

static void token_rules(void)
{
    const char *why = NULL;
    char tok[QS_TOKEN_MAX + 8];
    CHECK(qs_token_ok(NULL, &why) != 0 && why);
    CHECK(qs_token_ok("", &why) != 0);
    CHECK(qs_token_ok("0123456789abcdef0123456789abcde", &why) != 0);          /* 31 */
    CHECK(qs_token_ok("0123456789abcdef0123456789abcdef", &why) == 0);         /* 32 */
    CHECK(qs_token_ok(QS_TOKEN_EXAMPLE, &why) != 0 && strstr(why, "example"));
    CHECK(qs_token_ok(" 0123456789abcdef0123456789abcdef", &why) != 0);        /* whitespace */
    CHECK(qs_token_ok("0123456789abcdef\t0123456789abcdef", &why) != 0);       /* control char */
    memset(tok, 'a', QS_TOKEN_MAX + 1);
    tok[QS_TOKEN_MAX + 1] = 0;
    CHECK(qs_token_ok(tok, &why) != 0);                                        /* too long */
    tok[QS_TOKEN_MAX] = 0;
    CHECK(qs_token_ok(tok, &why) == 0);                                        /* 256: the longest */
    /* " and \ would be escaped on the wire: rejected at load, so an auth line is <= 256 + 11 bytes */
    CHECK(qs_token_ok("0123456789abcdef0123456789abcdef\"", &why) != 0 && strstr(why, "quote"));
    CHECK(qs_token_ok("0123456789abcdef\\0123456789abcdef", &why) != 0);
    char line[QS_TOKEN_MAX + 32];
    int ln = snprintf(line, sizeof line, "{\"auth\":\"%s\"}", tok);
    CHECK(ln > 0 && ln <= QS_PREAUTH_LINE_MAX);
    /* qs.env parsing */
    char out[QS_TOKEN_MAX + 1];
    CHECK(qs_token_from_env("# c\nQS_TOKEN=abc\n", out, sizeof out, &why) == 0 && !strcmp(out, "abc"));
    CHECK(qs_token_from_env("X=1\r\nQS_TOKEN = \"q v\" \r\n", out, sizeof out, &why) == 0 && !strcmp(out, "q v"));
    CHECK(qs_token_from_env("QS_TOKEN='x'\n", out, sizeof out, &why) == 0 && !strcmp(out, "x"));
    CHECK(qs_token_from_env("OTHER=1\n", out, sizeof out, &why) != 0);
    CHECK(qs_token_from_env("QS_TOKEN=\n", out, sizeof out, &why) != 0);
    CHECK(qs_token_from_env("QS_TOKEN=a\nQS_TOKEN=b\n", out, sizeof out, &why) != 0);   /* ambiguous */
}

/* ------------------------------------------------------------------ allow-list */
static void allow_list(void)
{
    qs_sess_out_t o;
    CHECK(authed("{\"cmd\":\"drill\",\"args\":[\"cpu_hog\"],\"req\":\"b7\"}", &o) == QS_E_OK);
    CHECK(o.cmd.op == QS_SC_DRILL && !strcmp(o.cmd.arg, "cpu_hog") && o.cmd.has_req && !strcmp(o.cmd.req, "b7"));
    const char *drills[] = { "cpu_hog", "kill_forecaster", "flatline_station", "kill_asset", "all" };
    for (int i = 0; i < 5; i++) {
        char l[96];
        snprintf(l, sizeof l, "{\"cmd\":\"drill\",\"args\":[\"%s\"]}", drills[i]);
        CHECK(cmd_err(l) == QS_E_OK);
    }
    CHECK(cmd_err("{\"cmd\":\"stop\",\"args\":[]}") == QS_E_OK);
    CHECK(cmd_err("{\"cmd\":\"stop\"}") == QS_E_OK);                    /* args omitted = [] */
    CHECK(cmd_err("{\"cmd\":\"stop\",\"args\":[\"x\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"stop\",\"args\":\"x\"}") == QS_E_ARG);     /* args must be an array */
    /* ids: exact, never sanitised */
    const char *bad_ids[] = { "", "A", "a b", "a/b", "../x", "a\\n", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
                              " a", "\\u00e9", "a.b", "a\\u0000" };
    for (size_t i = 0; i < sizeof bad_ids / sizeof bad_ids[0]; i++) {
        char l[160];
        snprintf(l, sizeof l, "{\"cmd\":\"replay\",\"args\":[\"%s\"]}", bad_ids[i]);
        if (cmd_err(l) != QS_E_ARG) printf("    replay id case %zu not E_ARG\n", i);
        CHECK(cmd_err(l) == QS_E_ARG);
    }
    char l64[160];
    snprintf(l64, sizeof l64, "{\"cmd\":\"replay\",\"args\":[\"%s\"]}",
             "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");   /* 64 */
    CHECK(cmd_err(l64) == QS_E_OK);
    CHECK(cmd_err("{\"cmd\":\"replay\",\"args\":[]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"replay\",\"args\":[\"a\",\"b\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"replay\",\"args\":[5]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"drill\",\"args\":[\"format_c\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"drill\",\"args\":[]}") == QS_E_ARG);
    /* command names: exact */
    CHECK(cmd_err("{\"cmd\":\"REPLAY\",\"args\":[\"a\"]}") == QS_E_CMD);
    CHECK(cmd_err("{\"cmd\":5,\"args\":[]}") == QS_E_CMD);
    CHECK(cmd_err("{\"args\":[]}") == QS_E_CMD);
    CHECK(cmd_err("{\"cmd\":\"stop\",\"args\":[],\"x\":1}") == QS_E_CMD);   /* unknown key */
    CHECK(cmd_err("[\"stop\"]") == QS_E_CMD);
    CHECK(cmd_err("not json") == QS_E_CMD);
    /* req: echoed when valid, E_ARG when not */
    CHECK(authed("{\"cmd\":\"nope\",\"req\":\"r1\"}", &o) == QS_E_CMD && o.cmd.has_req && !strcmp(o.cmd.req, "r1"));
    CHECK(cmd_err("{\"cmd\":\"stop\",\"req\":5}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"stop\",\"req\":\"a b\"}") == QS_E_ARG);
    /* req is ^[a-z0-9_-]{1,64}$ (the bridge sends "b<n>") */
    CHECK(qs_req_valid("b1") && qs_req_valid("b-9_x") && qs_req_valid("0123456789012345678901234567890123456789012345678901234567890123"));
    CHECK(!qs_req_valid("B1") && !qs_req_valid("a.b") && !qs_req_valid("a:b") && !qs_req_valid("") &&
          !qs_req_valid("01234567890123456789012345678901234567890123456789012345678901234"));
}

static void validate_is_the_bridges(void)
{
    CHECK(cmd_err("{\"cmd\":\"validate\",\"args\":[\"validation\"]}") == QS_E_CMD);
}

static void reset_command(void)
{
    qs_sess_out_t o;
    CHECK(authed("{\"cmd\":\"reset\",\"args\":[]}", &o) == QS_E_OK && o.cmd.op == QS_SC_RESET && o.cmd.force == 0);
    CHECK(authed("{\"cmd\":\"reset\"}", &o) == QS_E_OK && o.cmd.op == QS_SC_RESET && o.cmd.force == 0);
    /* H2a: over TCP a forced reset is refused with E_ARG and its detail (qsctl alone, as root, sends it);
     * the parser itself still knows it (qsctl uses qs_cmd_parse) */
    CHECK(authed("{\"cmd\":\"reset\",\"args\":[\"force\"]}", &o) == QS_E_ARG && !o.has_cmd && !o.close);
    CHECK(o.detail && !strcmp(o.detail, "force reset is target-local (qsctl)"));
    qs_cmd_t c;
    const char *f = "{\"cmd\":\"reset\",\"args\":[\"force\"]}";
    CHECK(qs_cmd_parse(f, strlen(f), &c) == QS_E_OK && c.op == QS_SC_RESET && c.force == 1);
    CHECK(cmd_err("{\"cmd\":\"reset\",\"args\":[\"FORCE\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"reset\",\"args\":[\"force\",\"force\"]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"reset\",\"args\":[true]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"reset\",\"args\":[1]}") == QS_E_ARG);
}

/* ------------------------------------------------------------------ settings */
static int set_err(const char *obj)
{
    char l[512];
    snprintf(l, sizeof l, "{\"cmd\":\"settings\",\"args\":[%s]}", obj);
    return cmd_err(l);
}

static void settings_ranges_per_key(void)
{
    qs_sess_out_t o;
    CHECK(authed("{\"cmd\":\"settings\",\"args\":[{\"vote_k\":3,\"trigger_ratio\":6.5,\"spike_veto\":true}]}", &o) == QS_E_OK);
    CHECK(o.cmd.op == QS_SC_SETTINGS && o.cmd.set.mask == ((1u << QS_SK_VOTE_K) | (1u << QS_SK_TRIG) | (1u << QS_SK_SPIKE)));
    CHECK(o.cmd.set.v[QS_SK_VOTE_K] == 3 && o.cmd.set.v[QS_SK_TRIG] == 6.5 && o.cmd.set.v[QS_SK_SPIKE] == 1);
    /* every key: inside, at both ends, just outside both ends. The ranges are security gate 1's
     * (build/security-review.md, H2b): trigger_ratio 2-10, mmi_slow 3-6, mmi_stop 4-7 */
    struct { const char *k; double lo, hi, eps; } r[] = {
        { "sta_s", 0.05, 2, 0.001 }, { "lta_s", 2, 120, 0.01 }, { "trigger_ratio", 2, 10, 0.01 },
        { "detrig_ratio", 1, 10, 0.01 }, { "vote_k", 1, 32, 1 }, { "vote_window_s", 0.5, 30, 0.01 },
        { "mmi_slow", 3, 6, 0.01 }, { "mmi_stop", 4, 7, 0.01 }, { "event_close_s", 5, 600, 0.01 },
    };
    /* the values the review named as stop-disabling or stop-forcing are refused */
    CHECK(set_err("{\"mmi_stop\":12}") == QS_E_ARG && set_err("{\"trigger_ratio\":50}") == QS_E_ARG);
    CHECK(set_err("{\"mmi_stop\":1}") == QS_E_ARG && set_err("{\"mmi_slow\":1}") == QS_E_ARG);
    for (size_t i = 0; i < sizeof r / sizeof r[0]; i++) {
        char obj[96];
        snprintf(obj, sizeof obj, "{\"%s\":%.6g}", r[i].k, r[i].lo);
        CHECK(set_err(obj) == QS_E_OK);
        snprintf(obj, sizeof obj, "{\"%s\":%.6g}", r[i].k, r[i].hi);
        CHECK(set_err(obj) == QS_E_OK);
        snprintf(obj, sizeof obj, "{\"%s\":%.6g}", r[i].k, r[i].lo - r[i].eps);
        if (set_err(obj) != QS_E_ARG) printf("    %s below range accepted\n", r[i].k);
        CHECK(set_err(obj) == QS_E_ARG);
        snprintf(obj, sizeof obj, "{\"%s\":%.6g}", r[i].k, r[i].hi + r[i].eps);
        if (set_err(obj) != QS_E_ARG) printf("    %s above range accepted\n", r[i].k);
        CHECK(set_err(obj) == QS_E_ARG);
        snprintf(obj, sizeof obj, "{\"%s\":\"1\"}", r[i].k);   /* strings never */
        CHECK(set_err(obj) == QS_E_ARG);
        snprintf(obj, sizeof obj, "{\"%s\":true}", r[i].k);    /* booleans only for the veto keys */
        CHECK(set_err(obj) == QS_E_ARG);
    }
    CHECK(set_err("{\"vote_k\":2.5}") == QS_E_ARG);             /* integer key */
    CHECK(set_err("{\"vote_k\":2.0}") == QS_E_ARG);
    CHECK(set_err("{\"spike_veto\":false,\"glitch_veto\":1}") == QS_E_OK);
    CHECK(set_err("{\"glitch_veto\":2}") == QS_E_ARG);
    CHECK(set_err("{\"spike_veto\":null}") == QS_E_ARG);
    /* validate.ts shape rules */
    CHECK(set_err("{}") == QS_E_ARG);
    CHECK(set_err("[1]") == QS_E_ARG);
    CHECK(set_err("{\"vote_k\":1e12}") == QS_E_ARG);
    CHECK(set_err("{\"vote_k\":1e999}") == QS_E_ARG);            /* overflows to inf */
    CHECK(set_err("{\"bad key!\":1}") == QS_E_ARG);
    CHECK(set_err("{\"a\":1}") == QS_E_ARG);                     /* unknown key: the detector would reject it */
    CHECK(set_err("{\"mode\":\"dense\"}") == QS_E_ARG);          /* line config, not a setting */
    CHECK(cmd_err("{\"cmd\":\"settings\",\"args\":[{\"vote_k\":1},{\"vote_k\":2}]}") == QS_E_ARG);
    CHECK(cmd_err("{\"cmd\":\"settings\",\"args\":[]}") == QS_E_ARG);
}

static void settings_merge_like_the_detector(void)
{
    qs_det_settings_t cur, out;
    qs_det_settings_default(&cur);
    const char *why = NULL;
    qs_settings_patch_t p = { 0 };
    p.mask = (1u << QS_SK_LTA) | (1u << QS_SK_STA);
    p.v[QS_SK_STA] = 0.5;
    p.v[QS_SK_LTA] = 2.0;       /* < 5 * sta_s: each key in range, the merged set is not */
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG && why);
    p.mask = 1u << QS_SK_STA;
    p.v[QS_SK_STA] = 2.0;       /* lta 10 == 5 * 2: allowed (>=) */
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_OK);
    p.mask = 1u << QS_SK_DETRIG;
    p.v[QS_SK_DETRIG] = 5.0;    /* == trig 5 */
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG);
    p.mask = 1u << QS_SK_MMI_STOP;
    p.v[QS_SK_MMI_STOP] = 2.5;  /* < mmi_slow 3 */
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG);
    p.mask = 1u << QS_SK_VOTE_K;
    p.v[QS_SK_VOTE_K] = 4;      /* > 3 stations */
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG && strstr(why, "stations"));
    CHECK(qs_settings_merge(&cur, &p, 0, &out, &why) == QS_E_OK && out.vote_k == 4);   /* n unknown */
    p.mask = (1u << QS_SK_MMI_STOP) | (1u << QS_SK_GLITCH);
    p.v[QS_SK_MMI_STOP] = 7;
    p.v[QS_SK_GLITCH] = 0;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_OK && out.mmi_stop == 7.0f && out.glitch_veto == 0);
    /* H2b: mmi_stop strictly above mmi_slow (equal would make every slow a stop) */
    p.mask = (1u << QS_SK_MMI_SLOW) | (1u << QS_SK_MMI_STOP);
    p.v[QS_SK_MMI_SLOW] = 5.0;
    p.v[QS_SK_MMI_STOP] = 5.0;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG && why);
    p.v[QS_SK_MMI_SLOW] = 6.0;
    p.v[QS_SK_MMI_STOP] = 5.0;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG);
    p.v[QS_SK_MMI_SLOW] = 5.5;
    p.v[QS_SK_MMI_STOP] = 6.0;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_OK);
    p.mask = 1u << QS_SK_MMI_SLOW;                       /* raising slow above the current stop (4) */
    p.v[QS_SK_MMI_SLOW] = 4.5;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_ARG);
    CHECK(out.sta_s == cur.sta_s && out.vote_k == cur.vote_k);    /* untouched keys kept */
}

static void settings_conf_round_trip(void)
{
    qs_det_conf_t c, back;
    memset(&c, 0, sizeof c);
    qs_det_settings_default(&c.s);
    c.s.vote_k = 3;
    c.s.mmi_stop = 4.5f;
    c.s.spike_veto = 1;
    c.s.mode = QS_CFG_ONSITE;
    c.n_stations = 2;
    snprintf(c.stations[0], QS_DET_NAME_MAX, "CI.SRT");
    snprintf(c.stations[1], QS_DET_NAME_MAX, "CI.WBM");
    c.n_assets = 1;
    snprintf(c.assets[0], QS_DET_NAME_MAX, "T1");
    char buf[2048], err[128];
    int n = qs_settings_conf_format(&c, 7, buf, sizeof buf);
    CHECK(n > 0 && (size_t)n < sizeof buf);
    memset(&back, 0, sizeof back);
    qs_det_settings_default(&back.s);
    CHECK(qs_det_conf_parse(buf, &back, err, sizeof err) == 0);
    CHECK(back.s.vote_k == 3 && back.s.mmi_stop == 4.5f && back.s.spike_veto == 1 && back.s.mode == QS_CFG_ONSITE);
    CHECK(back.s.sta_s == c.s.sta_s && back.s.lta_s == c.s.lta_s && back.s.trig_ratio == c.s.trig_ratio);
    CHECK(back.n_stations == 2 && !strcmp(back.stations[1], "CI.WBM") && back.n_assets == 1);
    CHECK(qs_settings_conf_rev(buf) == 7);
    CHECK(qs_settings_conf_rev("sta_s=0.2\n") == 0);
    CHECK(qs_settings_conf_format(&c, 7, buf, 16) == -1);
    /* settings object JSON */
    char js[512];
    qs_jw_t w;
    qs_jw_init(&w, js, sizeof js);
    qs_settings_json(&w, &c.s);
    CHECK(qs_jw_finish(&w, 0) > 0);
    CHECK(!strcmp(js, "{\"sta_s\":0.2,\"lta_s\":10,\"trigger_ratio\":5,\"detrig_ratio\":2,\"vote_k\":3,"
                      "\"vote_window_s\":3,\"mmi_slow\":3,\"mmi_stop\":4.5,\"event_close_s\":20,"
                      "\"spike_veto\":true,\"glitch_veto\":true}"));
    if (strcmp(js, "{\"sta_s\":0.2,\"lta_s\":10,\"trigger_ratio\":5,\"detrig_ratio\":2,\"vote_k\":3,"
                   "\"vote_window_s\":3,\"mmi_slow\":3,\"mmi_stop\":4.5,\"event_close_s\":20,"
                   "\"spike_veto\":true,\"glitch_veto\":true}")) printf("    got %s\n", js);
    /* the object it writes is accepted back by the settings command */
    char l[640];
    snprintf(l, sizeof l, "{\"cmd\":\"settings\",\"args\":[%s]}", js);
    CHECK(cmd_err(l) == QS_E_OK);
}

/* ------------------------------------------------------------------ JSON parser limits */
static void json_parser_limits(void)
{
    static qs_json_t j;
    CHECK(P("{\"a\":[1,2,{\"b\":null}],\"c\":\"x\"}") == QS_JE_OK);
    CHECK(j.tok[0].type == QS_JT_OBJ && j.tok[0].size == 2);
    int c = qs_json_get(&j, 0, "c");
    char s[8];
    CHECK(c > 0 && qs_json_str(&j, c, s, sizeof s) == 1 && s[0] == 'x');
    /* depth: 8 nested ok, 9 rejected */
    CHECK(P("[[[[[[[[1]]]]]]]]") == QS_JE_OK);
    CHECK(P("[[[[[[[[[1]]]]]]]]]") == QS_JE_DEPTH);
    /* size */
    static char big[QS_JSON_MAX_IN + 8];
    memset(big, ' ', sizeof big);
    big[0] = '1';
    CHECK(qs_json_parse(&j, big, QS_JSON_MAX_IN) == QS_JE_OK);
    CHECK(qs_json_parse(&j, big, QS_JSON_MAX_IN + 1) == QS_JE_SIZE);
    /* tokens */
    size_t n = 0;
    big[n++] = '[';
    for (int i = 0; i < QS_JSON_MAX_TOK; i++) { big[n++] = '0'; big[n++] = ','; }
    big[n - 1] = ']';
    CHECK(qs_json_parse(&j, big, n) == QS_JE_TOKENS);
    /* trailing garbage */
    CHECK(P("{} x") == QS_JE_SYNTAX);
    CHECK(P("{}{}") == QS_JE_SYNTAX);
    CHECK(P(" {} \r\n\t") == QS_JE_OK);
    /* duplicate keys (also when escaped differently) */
    CHECK(P("{\"a\":1,\"a\":2}") == QS_JE_DUPKEY);
    CHECK(P("{\"a\":1,\"\\u0061\":2}") == QS_JE_DUPKEY);
    CHECK(P("{\"a\":{\"a\":1}}") == QS_JE_OK);          /* different objects */
    /* huge numbers */
    CHECK(P("1e999") == QS_JE_OK);
    double d = 0;
    CHECK(qs_json_num(&j, 0, &d) && isinf(d));
    CHECK(P("123456789012345678901234567890123") == QS_JE_NUMLEN);
    /* grammar */
    const char *bad[] = { "", "{", "{\"a\"}", "{\"a\":}", "{a:1}", "[1,]", "{\"a\":1,}", "01", "1.", ".5", "-",
                          "+1", "1e", "tru", "nul", "\"abc", "\"a\x01\"", "\"\\x\"", "\"\\u12\"", "\"\\ud800\"",
                          "\"\\udc00\\ud800\"", "\"\xff\"", "\"\xc0\xaf\"", "'a'", "NaN", "Infinity", "[1 2]" };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        int e = qs_json_parse(&j, bad[i], strlen(bad[i]));
        if (e == QS_JE_OK) printf("    json case %zu accepted: %s\n", i, bad[i]);
        CHECK(e != QS_JE_OK);
    }
    /* key length */
    char lk[160];
    snprintf(lk, sizeof lk, "{\"%s\":1}", "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk");   /* 65 */
    CHECK(qs_json_parse(&j, lk, strlen(lk)) == QS_JE_KEYLEN);
    /* strings decode */
    const char *u = "\"a\\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\ud83d\\ude00\"";
    CHECK(qs_json_parse(&j, u, strlen(u)) == QS_JE_OK);
    char out[32];
    CHECK(qs_json_str(&j, 0, out, sizeof out) == 15);
    CHECK(!memcmp(out, "a\"\\/\b\f\n\r\t\xc3\xa9\xf0\x9f\x98\x80", 15));
    CHECK(qs_json_str(&j, 0, out, 4) == -1);
    /* an embedded NUL decodes but an id with it is rejected (allow-list test covers \u0000) */
    CHECK(P("\"a\\u0000b\"") == QS_JE_OK);
    /* ints */
    CHECK(P("[3,3.0,3e0,-0]") == QS_JE_OK);
    CHECK(qs_json_is_int(&j, 1) && !qs_json_is_int(&j, 2) && !qs_json_is_int(&j, 3) && qs_json_is_int(&j, 4));
}

/* ------------------------------------------------------------------ JSON writer */
static void json_writer_escaping(void)
{
    char b[256];
    qs_jw_t w;
    qs_jw_init(&w, b, sizeof b);
    qs_jw_obj(&w);
    qs_jw_key(&w, "s");
    qs_jw_str(&w, "q\"b\\n\n\t\x01\x1f/\xc3\xa9\xff");
    qs_jw_key(&w, "n");
    qs_jw_fix(&w, 2.30000001, 3);
    qs_jw_key(&w, "z");
    qs_jw_fix(&w, -0.00004, 4);
    qs_jw_key(&w, "i");
    qs_jw_fix(&w, 80.0, 2);
    qs_jw_key(&w, "nan");
    qs_jw_fix(&w, NAN, 2);
    qs_jw_key(&w, "g");
    qs_jw_sig(&w, -0.000392595, 6);
    qs_jw_key(&w, "t");
    qs_jw_u64s(&w, 18446744073709551615ull);
    qs_jw_key(&w, "a");
    qs_jw_arr(&w);
    qs_jw_i64(&w, -5);
    qs_jw_bool(&w, 1);
    qs_jw_null(&w);
    qs_jw_raw(&w, "{\"r\":1}", 7);
    qs_jw_arr_end(&w);
    qs_jw_obj_end(&w);
    int n = qs_jw_finish(&w, 1);
    const char *want = "{\"s\":\"q\\\"b\\\\n\\n\\t\\u0001\\u001f/\xc3\xa9\\ufffd\",\"n\":2.3,\"z\":0,\"i\":80,"
                       "\"nan\":null,\"g\":-0.000392595,\"t\":\"18446744073709551615\",\"a\":[-5,true,null,{\"r\":1}]}\n";
    CHECK(n == (int)strlen(want) && !strcmp(b, want));
    if (strcmp(b, want)) printf("    got  %s    want %s", b, want);
    /* -0.00004 at 4 decimals is -0.0000: printed as 0, never "-0" */
    qs_jw_init(&w, b, sizeof b);
    qs_jw_fix(&w, -0.00004, 4);
    CHECK(qs_jw_finish(&w, 0) == 1 && !strcmp(b, "0"));
    /* the written text parses back (round trip through the strict parser) */
    static qs_json_t j;
    qs_jw_init(&w, b, sizeof b);
    qs_jw_obj(&w);
    qs_jw_key(&w, "k");
    qs_jw_str(&w, "\x7f\x01\"\\");
    qs_jw_obj_end(&w);
    n = qs_jw_finish(&w, 0);
    CHECK(n > 0 && qs_json_parse(&j, b, (size_t)n) == QS_JE_OK);
    char back[16];
    CHECK(qs_json_str(&j, qs_json_get(&j, 0, "k"), back, sizeof back) == 4 && !memcmp(back, "\x7f\x01\"\\", 4));
    /* overflow: never a truncated line */
    char tiny[8];
    qs_jw_init(&w, tiny, sizeof tiny);
    qs_jw_obj(&w);
    qs_jw_key(&w, "abcdefgh");
    qs_jw_u64(&w, 1);
    qs_jw_obj_end(&w);
    CHECK(qs_jw_finish(&w, 1) == -1);
    /* unbalanced */
    qs_jw_init(&w, b, sizeof b);
    qs_jw_obj(&w);
    CHECK(qs_jw_finish(&w, 0) == -1);
}

/* target/conf/settings.conf (deploy seeds /data/quakestop/run/settings.conf from it) is exactly
 * what statusd writes for the detector's defaults at rev 0 */
static const char *g_seed_path;
static void seed_settings_conf_is_the_defaults(void)
{
    if (!g_seed_path) { printf("  (no seed path given: skipped)\n"); return; }
    qs_det_conf_t c;
    memset(&c, 0, sizeof c);
    qs_det_settings_default(&c.s);
    char want[2048], got[2048] = "";
    int n = qs_settings_conf_format(&c, 0, want, sizeof want);
    CHECK(n > 0);
    FILE *f = fopen(g_seed_path, "rb");
    CHECK(f != NULL);
    if (!f) return;
    size_t k = fread(got, 1, sizeof got - 1, f);
    fclose(f);
    got[k] = 0;
    CHECK(!strcmp(got, want));
    if (strcmp(got, want)) printf("  want:\n%s\n  got:\n%s\n", want, got);
    qs_det_conf_t back;
    memset(&back, 0, sizeof back);
    qs_det_settings_default(&back.s);
    char err[128];
    CHECK(qs_det_conf_parse(got, &back, err, sizeof err) == 0 && back.n_stations == 0 && back.n_assets == 0);
}

int main(int argc, char **argv)
{
    if (argc > 1) g_seed_path = argv[1];
    TH_RUN(brief_cases);
    TH_RUN(line_assembler);
    TH_RUN(auth_challenge_response);
    TH_RUN(auth_bad_answers);
    TH_RUN(auth_replayed_challenge);
    TH_RUN(auth_timeout);
    TH_RUN(auth_peer_delay);
    TH_RUN(preauth_line_cap_and_wipe);
    TH_RUN(admission_policy);
    TH_RUN(token_compare_constant_time);
    TH_RUN(token_rules);
    TH_RUN(allow_list);
    TH_RUN(validate_is_the_bridges);
    TH_RUN(reset_command);
    TH_RUN(settings_ranges_per_key);
    TH_RUN(settings_merge_like_the_detector);
    TH_RUN(settings_conf_round_trip);
    TH_RUN(json_parser_limits);
    TH_RUN(json_writer_escaping);
    TH_RUN(seed_settings_conf_is_the_defaults);
    TH_DONE();
}
