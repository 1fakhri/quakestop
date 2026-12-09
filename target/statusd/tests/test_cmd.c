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

/* run one line through a fresh session that is already authenticated */
static int authed(const char *line, qs_sess_out_t *o)
{
    qs_sess_t s;
    qs_sess_init(&s);
    char auth[128];
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}", TOK);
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
    qs_sess_init(&s);
    qs_sess_line(&s, big, QS_LINE_MAX + 1, TOK, &o);
    CHECK(o.err == QS_E_SIZE && o.close);

    /* missing auth: a command first -> E_AUTH and close */
    qs_sess_init(&s);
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
    /* the largest valid auth line fits the pre-auth cap */
    CHECK(QS_TOKEN_MAX + strlen("{\"auth\":\"\"}") <= QS_PREAUTH_LINE_MAX);
    /* the session enforces it too (a caller that forgot the assembler cap) */
    qs_sess_t s;
    qs_sess_out_t o;
    qs_sess_init(&s);
    char big[QS_PREAUTH_LINE_MAX + 40];
    snprintf(big, sizeof big, "{\"auth\":\"%0*d\"}", QS_PREAUTH_LINE_MAX, 0);
    qs_sess_line(&s, big, strlen(big), TOKEN, &o);
    CHECK(o.err == QS_E_SIZE && o.close && s.st == QS_SS_CLOSED);
    /* after auth, 16 KB lines are fine again */
    qs_sess_init(&s);
    char auth[128];
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}", TOKEN);
    qs_sess_line(&s, auth, strlen(auth), TOKEN, &o);
    CHECK(o.reply_ok);
    qs_sess_line(&s, big, strlen(big), TOKEN, &o);
    CHECK(o.err == QS_E_CMD && !o.close);
    /* consumed lines are wiped from the assembler's buffer (the presented token does not linger) */
    qs_lineacc_init(&a);
    char *seen = NULL;
    CHECK(qs_lineacc_feed(&a, auth, strlen(auth), keep_line, &seen) == 0 && seen == NULL);
    CHECK(qs_lineacc_feed(&a, "\n", 1, keep_line, &seen) == 0 && seen == a.buf);
    CHECK(!contains(a.buf, sizeof a.buf, TOKEN));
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
static void auth_first_ordering_and_wrong_token(void)
{
    qs_sess_t s;
    qs_sess_out_t o;
    char auth[128];
    /* wrong token -> E_AUTH, close */
    qs_sess_init(&s);
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}", "0123456789abcdef0123456789abcdef-tokeX");
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    /* after a failed auth nothing more is accepted, not even the right token */
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}", TOK);
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    /* prefix / longer token / non-string / extra key / not JSON -> E_AUTH */
    const char *bad[] = {
        "{\"auth\":\"0123456789abcdef0123456789abcdef-toke\"}",
        "{\"auth\":\"0123456789abcdef0123456789abcdef-token1\"}",
        "{\"auth\":123}", "{\"auth\":null}", "[\"auth\"]", "auth", "",
        "{\"auth\":\"0123456789abcdef0123456789abcdef-token\",\"cmd\":\"stop\"}",
        "{\"auth\":\"0123456789abcdef0123456789abcdef-token\"} x",
    };
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
        qs_sess_init(&s);
        qs_sess_line(&s, bad[i], strlen(bad[i]), TOK, &o);
        if (!(o.err == QS_E_AUTH && o.close && !o.reply_ok)) printf("    auth case %zu not rejected\n", i);
        CHECK(o.err == QS_E_AUTH && o.close && !o.reply_ok);
    }
    /* right token -> ok; a CRLF line works */
    qs_sess_init(&s);
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}\r", TOK);
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.reply_ok && o.err == QS_E_OK && !o.close);
    /* auth again after auth -> E_CMD (not a command), session stays open */
    snprintf(auth, sizeof auth, "{\"auth\":\"%s\"}", TOK);
    qs_sess_line(&s, auth, strlen(auth), TOK, &o);
    CHECK(o.err == QS_E_CMD && !o.close && !o.reply_ok);
    const char *stop = "{\"cmd\":\"stop\",\"args\":[]}";
    qs_sess_line(&s, stop, strlen(stop), TOK, &o);
    CHECK(o.has_cmd && o.cmd.op == QS_SC_STOP);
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
    CHECK(w1 == n && w2 == n);              /* no early exit at the first mismatch */
    CHECK(qs_ct_equal("short", 5, t, n) == 0 && qs_ct_last_walk == n);   /* walks the longer one */
    CHECK(qs_ct_equal(t, n - 1, t, n) == 0);                             /* prefix is not equal */
    CHECK(qs_ct_equal("", 0, "", 0) == 1);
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
    CHECK(authed("{\"cmd\":\"reset\",\"args\":[\"force\"]}", &o) == QS_E_OK && o.cmd.op == QS_SC_RESET && o.cmd.force == 1);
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
    /* every key: inside, at both ends, just outside both ends */
    struct { const char *k; double lo, hi, eps; } r[] = {
        { "sta_s", 0.05, 2, 0.001 }, { "lta_s", 2, 120, 0.01 }, { "trigger_ratio", 1.5, 50, 0.01 },
        { "detrig_ratio", 1, 50, 0.01 }, { "vote_k", 1, 32, 1 }, { "vote_window_s", 0.5, 30, 0.01 },
        { "mmi_slow", 1, 10, 0.01 }, { "mmi_stop", 1, 12, 0.01 }, { "event_close_s", 5, 600, 0.01 },
    };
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
    p.v[QS_SK_MMI_STOP] = 12;
    p.v[QS_SK_GLITCH] = 0;
    CHECK(qs_settings_merge(&cur, &p, 3, &out, &why) == QS_E_OK && out.mmi_stop == 12.0f && out.glitch_veto == 0);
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
    TH_RUN(auth_first_ordering_and_wrong_token);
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
