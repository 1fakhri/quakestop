/* statusd command layer (see cmd.h). */
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "cmd.h"
#include "qs_sha256.h"

size_t qs_ct_last_walk;

const char *qs_err_name(int e)
{
    switch (e) {
    case QS_E_AUTH: return "E_AUTH";
    case QS_E_CMD: return "E_CMD";
    case QS_E_ARG: return "E_ARG";
    case QS_E_SIZE: return "E_SIZE";
    case QS_E_BUSY: return "E_BUSY";
    }
    return NULL;
}

const char *qs_sc_name(int op)
{
    switch (op) {
    case QS_SC_REPLAY: return "replay";
    case QS_SC_DRILL: return "drill";
    case QS_SC_SETTINGS: return "settings";
    case QS_SC_STOP: return "stop";
    case QS_SC_RESET: return "reset";
    }
    return "none";
}

static const char *const DRILLS[] = { "cpu_hog", "kill_forecaster", "flatline_station", "kill_asset", "all" };

int qs_id_valid(const char *s)
{
    size_t n = strlen(s);
    if (n < 1 || n > QS_ID_MAX) return 0;
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) return 0;
    return 1;
}

int qs_drill_valid(const char *s)
{
    for (size_t i = 0; i < sizeof DRILLS / sizeof DRILLS[0]; i++) if (!strcmp(s, DRILLS[i])) return 1;
    return 0;
}

int qs_req_valid(const char *s)
{
    size_t n = strlen(s);
    if (n < 1 || n > QS_REQ_MAX) return 0;
    for (; *s; s++)
        if (!((*s >= 'a' && *s <= 'z') || (*s >= '0' && *s <= '9') || *s == '_' || *s == '-')) return 0;
    return 1;
}

/* ------------------------------------------------------------------ settings */
typedef struct { const char *json, *conf; double lo, hi; int kind; } skey_t;
enum { SK_NUM = 0, SK_INT, SK_BOOL };
/* Index = QS_SK_*. Per-key ranges are qs_det_settings_validate()'s (detector_core.c), tightened by
 * security gate 1 (H2b): trigger_ratio 2-10, mmi_slow 3-6, mmi_stop 4-7 and > mmi_slow, detrig below
 * trigger. The bridge's console/bridge/validate.ts mirrors them. */
static const skey_t SKEYS[QS_SK_N] = {
    [QS_SK_STA]      = { "sta_s",         "sta_s",         0.05, 2,   SK_NUM },
    [QS_SK_LTA]      = { "lta_s",         "lta_s",         2,    120, SK_NUM },
    [QS_SK_TRIG]     = { "trigger_ratio", "trig_ratio",    2,    10,  SK_NUM },
    [QS_SK_DETRIG]   = { "detrig_ratio",  "detrig_ratio",  1,    10,  SK_NUM },
    [QS_SK_VOTE_K]   = { "vote_k",        "vote_k",        1,    32,  SK_INT },
    [QS_SK_VOTE_WIN] = { "vote_window_s", "vote_window_s", 0.5,  30,  SK_NUM },
    [QS_SK_MMI_SLOW] = { "mmi_slow",      "mmi_slow",      3,    6,   SK_NUM },
    [QS_SK_MMI_STOP] = { "mmi_stop",      "mmi_stop",      4,    7,   SK_NUM },
    [QS_SK_CLOSE]    = { "event_close_s", "event_close_s", 5,    600, SK_NUM },
    [QS_SK_SPIKE]    = { "spike_veto",    "spike_veto",    0,    1,   SK_BOOL },
    [QS_SK_GLITCH]   = { "glitch_veto",   "glitch_veto",   0,    1,   SK_BOOL },
};

int qs_settings_patch_from_json(const qs_json_t *j, int obj, qs_settings_patch_t *p)
{
    memset(p, 0, sizeof *p);
    if (obj < 0 || j->tok[obj].type != QS_JT_OBJ) return QS_E_ARG;
    int n = j->tok[obj].size;
    if (n < 1 || n > 32) return QS_E_ARG;
    int c = qs_json_child(j, obj);
    for (int m = 0; m < n; m++) {
        int v = c + 1;
        char k[QS_JSON_KEY_MAX + 1];
        if (qs_json_str(j, c, k, sizeof k) < 0) return QS_E_ARG;
        int idx = -1;
        for (int q = 0; q < QS_SK_N; q++) if (!strcmp(k, SKEYS[q].json)) idx = q;
        if (idx < 0) return QS_E_ARG;                 /* unknown key: the detector would reject the file */
        const skey_t *s = &SKEYS[idx];
        const qs_jtok_t *t = &j->tok[v];
        double x;
        if (s->kind == SK_BOOL && (t->type == QS_JT_TRUE || t->type == QS_JT_FALSE)) x = t->type == QS_JT_TRUE;
        else if (t->type == QS_JT_NUM) {
            qs_json_num(j, v, &x);
            if (!isfinite(x) || x < s->lo || x > s->hi) return QS_E_ARG;
            if ((s->kind == SK_INT || s->kind == SK_BOOL) && (!qs_json_is_int(j, v) || x != floor(x))) return QS_E_ARG;
        } else return QS_E_ARG;
        p->mask |= 1u << idx;
        p->v[idx] = x;
        c = qs_json_skip(j, v);
    }
    return QS_E_OK;
}

int qs_settings_merge(const qs_det_settings_t *cur, const qs_settings_patch_t *p, int n_stations,
                      qs_det_settings_t *out, const char **why)
{
    *out = *cur;
    for (int q = 0; q < QS_SK_N; q++) {
        if (!(p->mask & (1u << q))) continue;
        double x = p->v[q];
        switch (q) {
        case QS_SK_STA: out->sta_s = (float)x; break;
        case QS_SK_LTA: out->lta_s = (float)x; break;
        case QS_SK_TRIG: out->trig_ratio = (float)x; break;
        case QS_SK_DETRIG: out->detrig_ratio = (float)x; break;
        case QS_SK_VOTE_K: out->vote_k = (int)x; break;
        case QS_SK_VOTE_WIN: out->vote_window_s = (float)x; break;
        case QS_SK_MMI_SLOW: out->mmi_slow = (float)x; break;
        case QS_SK_MMI_STOP: out->mmi_stop = (float)x; break;
        case QS_SK_CLOSE: out->event_close_s = (float)x; break;
        case QS_SK_SPIKE: out->spike_veto = (int)x; break;
        case QS_SK_GLITCH: out->glitch_veto = (int)x; break;
        }
    }
    const char *e = NULL;
    if (qs_det_settings_validate(out, &e) != 0) { *why = e; return QS_E_ARG; }
    if (n_stations > 0 && out->vote_k > n_stations) { *why = QS_DET_ERR_K_ABOVE_N; return QS_E_ARG; }
    *why = NULL;
    return QS_E_OK;
}

void qs_settings_json(qs_jw_t *w, const qs_det_settings_t *s)
{
    qs_jw_obj(w);
    qs_jw_key(w, "sta_s");         qs_jw_fix(w, s->sta_s, 4);
    qs_jw_key(w, "lta_s");         qs_jw_fix(w, s->lta_s, 4);
    qs_jw_key(w, "trigger_ratio"); qs_jw_fix(w, s->trig_ratio, 4);
    qs_jw_key(w, "detrig_ratio");  qs_jw_fix(w, s->detrig_ratio, 4);
    qs_jw_key(w, "vote_k");        qs_jw_i64(w, s->vote_k);
    qs_jw_key(w, "vote_window_s"); qs_jw_fix(w, s->vote_window_s, 4);
    qs_jw_key(w, "mmi_slow");      qs_jw_fix(w, s->mmi_slow, 4);
    qs_jw_key(w, "mmi_stop");      qs_jw_fix(w, s->mmi_stop, 4);
    qs_jw_key(w, "event_close_s"); qs_jw_fix(w, s->event_close_s, 4);
    qs_jw_key(w, "spike_veto");    qs_jw_bool(w, s->spike_veto);
    qs_jw_key(w, "glitch_veto");   qs_jw_bool(w, s->glitch_veto);
    qs_jw_obj_end(w);
}

static int app(char *buf, size_t cap, size_t *n, const char *fmt, ...) __attribute__((format(printf, 4, 5)));
static int app(char *buf, size_t cap, size_t *n, const char *fmt, ...)
{
    if (*n >= cap) return -1;
    va_list ap;
    va_start(ap, fmt);
    int r = vsnprintf(buf + *n, cap - *n, fmt, ap);
    va_end(ap);
    if (r < 0 || (size_t)r >= cap - *n) return -1;
    *n += (size_t)r;
    return 0;
}

int qs_settings_conf_format(const qs_det_conf_t *c, uint32_t rev, char *buf, size_t cap)
{
    const qs_det_settings_t *s = &c->s;
    size_t n = 0;
    int bad = 0;
    bad |= app(buf, cap, &n, "# QuakeStop detector settings, written by statusd (settings command).\n"
                             "# settings_rev=%u\n", (unsigned)rev);
    /* %.9g: a float written and read back is the same float */
    bad |= app(buf, cap, &n, "sta_s=%.9g\nlta_s=%.9g\ntrig_ratio=%.9g\ndetrig_ratio=%.9g\nvote_k=%d\n",
               (double)s->sta_s, (double)s->lta_s, (double)s->trig_ratio, (double)s->detrig_ratio, s->vote_k);
    bad |= app(buf, cap, &n, "vote_window_s=%.9g\nmmi_slow=%.9g\nmmi_stop=%.9g\nevent_close_s=%.9g\nspike_veto=%d\nglitch_veto=%d\n",
               (double)s->vote_window_s, (double)s->mmi_slow, (double)s->mmi_stop, (double)s->event_close_s,
               s->spike_veto ? 1 : 0, s->glitch_veto ? 1 : 0);
    bad |= app(buf, cap, &n, "mode=%s\n", s->mode == QS_CFG_ONSITE ? "onsite" : "dense");
    for (int list = 0; list < 2; list++) {
        int k = list ? c->n_assets : c->n_stations;
        if (k <= 0) continue;
        bad |= app(buf, cap, &n, "%s=", list ? "assets" : "stations");
        for (int i = 0; i < k; i++) bad |= app(buf, cap, &n, "%s%s", i ? "," : "", list ? c->assets[i] : c->stations[i]);
        bad |= app(buf, cap, &n, "\n");
    }
    return bad ? -1 : (int)n;
}

uint32_t qs_settings_conf_rev(const char *text)
{
    const char *p = strstr(text, "# settings_rev=");
    if (!p || (p != text && p[-1] != '\n')) return 0;
    char *end;
    unsigned long v = strtoul(p + 15, &end, 10);
    return (end != p + 15 && v <= 0xFFFFFFFFul) ? (uint32_t)v : 0;
}

/* ------------------------------------------------------------------ commands */
static int arg_str(const qs_json_t *j, int arr, int idx, char *out, size_t cap)
{
    int c = qs_json_child(j, arr);
    for (int m = 0; m < idx && c > 0; m++) c = qs_json_skip(j, c);
    if (c < 0 || j->tok[c].type != QS_JT_STR) return -1;
    int n = qs_json_str(j, c, out, cap);
    if (n < 0 || (size_t)n != strlen(out)) return -1;   /* an embedded NUL never matches an id */
    return n;
}

int qs_cmd_parse(const char *line, size_t len, qs_cmd_t *out)
{
    static qs_json_t j;    /* 10 KB of tokens: callers serialise (statusd: one network thread + channel thread
                            * under the core lock; qsctl: single-threaded) */
    memset(out, 0, sizeof *out);
    if (len > QS_LINE_MAX) return QS_E_SIZE;
    if (qs_json_parse(&j, line, len) != QS_JE_OK || j.tok[0].type != QS_JT_OBJ) return QS_E_CMD;
    int vcmd = -1, vargs = -1, vreq = -1;
    int c = qs_json_child(&j, 0);
    for (int m = 0; m < j.tok[0].size; m++) {
        char k[QS_JSON_KEY_MAX + 1];
        qs_json_str(&j, c, k, sizeof k);
        if (!strcmp(k, "cmd")) vcmd = c + 1;
        else if (!strcmp(k, "args")) vargs = c + 1;
        else if (!strcmp(k, "req")) vreq = c + 1;
        else return QS_E_CMD;                           /* unknown top-level key */
        c = qs_json_skip(&j, c + 1);
    }
    if (vreq >= 0) {
        if (j.tok[vreq].type != QS_JT_STR || qs_json_str(&j, vreq, out->req, sizeof out->req) < 0 || !qs_req_valid(out->req)) {
            out->req[0] = 0;
            return QS_E_ARG;
        }
        out->has_req = 1;
    }
    char name[16];
    if (vcmd < 0 || j.tok[vcmd].type != QS_JT_STR || qs_json_str(&j, vcmd, name, sizeof name) < 0) return QS_E_CMD;
    int op = !strcmp(name, "replay") ? QS_SC_REPLAY : !strcmp(name, "drill") ? QS_SC_DRILL
           : !strcmp(name, "settings") ? QS_SC_SETTINGS : !strcmp(name, "stop") ? QS_SC_STOP
           : !strcmp(name, "reset") ? QS_SC_RESET : QS_SC_NONE;
    if (op == QS_SC_NONE) return QS_E_CMD;               /* includes validate: the bridge runs it */
    int nargs = 0;
    if (vargs >= 0) {
        if (j.tok[vargs].type != QS_JT_ARR) return QS_E_ARG;
        nargs = j.tok[vargs].size;
    }
    out->op = op;
    switch (op) {
    case QS_SC_STOP:
        return nargs == 0 ? QS_E_OK : QS_E_ARG;
    case QS_SC_RESET:
        if (nargs == 0) return QS_E_OK;
        if (nargs == 1) {
            char a[8];
            if (arg_str(&j, vargs, 0, a, sizeof a) >= 0 && !strcmp(a, "force")) { out->force = 1; return QS_E_OK; }
        }
        return QS_E_ARG;
    case QS_SC_REPLAY:
    case QS_SC_DRILL:
        if (nargs != 1 || arg_str(&j, vargs, 0, out->arg, sizeof out->arg) < 0) { out->arg[0] = 0; return QS_E_ARG; }
        if (op == QS_SC_REPLAY ? !qs_id_valid(out->arg) : !qs_drill_valid(out->arg)) { out->arg[0] = 0; return QS_E_ARG; }
        return QS_E_OK;
    case QS_SC_SETTINGS:
        if (nargs != 1) return QS_E_ARG;
        return qs_settings_patch_from_json(&j, qs_json_child(&j, vargs), &out->set);
    }
    return QS_E_CMD;
}

/* ------------------------------------------------------------------ token */
int qs_ct_equal(const char *a, size_t na, const char *b, size_t nb)
{
    size_t n = na > nb ? na : nb;
    if (n < QS_TOKEN_MAX) n = QS_TOKEN_MAX;            /* the walk never depends on the lengths (L1) */
    volatile unsigned d = (unsigned)(na ^ nb) | (unsigned)((na ^ nb) >> 16);
    for (size_t i = 0; i < n; i++) {
        unsigned char x = i < na ? (unsigned char)a[i] : 0;
        unsigned char y = i < nb ? (unsigned char)b[i] : 0;
        d |= (unsigned)(x ^ y);
    }
    qs_ct_last_walk = n;
    return d == 0;
}

int qs_token_ok(const char *tok, const char **why)
{
    if (!tok || !*tok) { *why = "QS_TOKEN is missing"; return -1; }
    size_t n = strlen(tok);
    if (n > QS_TOKEN_MAX) { *why = "QS_TOKEN is longer than 256 characters"; return -1; }
    if (!strcmp(tok, QS_TOKEN_EXAMPLE)) { *why = "QS_TOKEN equals the .env.example value: generate a real one"; return -1; }
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)tok[i];
        if (c <= 0x20 || c == 0x7f) { *why = "QS_TOKEN contains whitespace or control characters"; return -1; }
        if (c == '"' || c == '\\') { *why = "QS_TOKEN contains a quote or backslash (would need JSON escaping)"; return -1; }
    }
    if (n < QS_TOKEN_MIN) { *why = "QS_TOKEN is shorter than 32 characters"; return -1; }
    *why = NULL;
    return 0;
}

int qs_token_from_env(const char *text, char *out, size_t cap, const char **why)
{
    int found = 0;
    const char *p = text;
    out[0] = 0;
    while (*p) {
        size_t n = strcspn(p, "\n");
        const char *e = p + n;
        while (p < e && (*p == ' ' || *p == '\t')) p++;
        const char *q = e;
        while (q > p && (q[-1] == '\r' || q[-1] == ' ' || q[-1] == '\t')) q--;
        if (q > p && *p != '#') {
            const char *eq = memchr(p, '=', (size_t)(q - p));
            if (eq) {
                const char *ke = eq;
                while (ke > p && (ke[-1] == ' ' || ke[-1] == '\t')) ke--;
                if ((size_t)(ke - p) == 8 && !memcmp(p, "QS_TOKEN", 8)) {
                    const char *v = eq + 1;
                    while (v < q && (*v == ' ' || *v == '\t')) v++;
                    size_t vl = (size_t)(q - v);
                    if (vl >= 2 && ((v[0] == '"' && v[vl - 1] == '"') || (v[0] == '\'' && v[vl - 1] == '\''))) { v++; vl -= 2; }
                    if (found) { *why = "QS_TOKEN is set more than once"; out[0] = 0; return -1; }
                    if (vl + 1 > cap) { *why = "QS_TOKEN is too long"; out[0] = 0; return -1; }
                    memcpy(out, v, vl);
                    out[vl] = 0;
                    found = 1;
                }
            }
        }
        p = *e ? e + 1 : e;
    }
    if (!found || !out[0]) { *why = "QS_TOKEN is missing"; out[0] = 0; return -1; }
    *why = NULL;
    return 0;
}

/* ------------------------------------------------------------------ session */
void qs_wipe(void *p, size_t n)
{
    volatile unsigned char *v = p;
    while (n--) *v++ = 0;
}

/* ------------------------------------------------------------------ authentication */
int qs_lowhex(const char *s, size_t n)
{
    for (size_t i = 0; i < n; i++)
        if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return 0;
    return s[n] == 0;
}

static void mac_parts(const char *token, const char *const *p, int n, char *out)
{
    const void *parts[9];
    size_t lens[9];
    int k = 0;
    for (int i = 0; i < n; i++) {
        if (i) { parts[k] = "|"; lens[k++] = 1; }
        parts[k] = p[i];
        lens[k++] = strlen(p[i]);
    }
    uint8_t d[QS_SHA256_LEN];
    qs_hmac_sha256_v(token, strlen(token), parts, lens, k, d);
    qs_hex(d, sizeof d, out);
    qs_wipe(d, sizeof d);
}

void qs_auth_client_mac(const char *token, const char *challenge, const char *boot_id, char *out)
{
    const char *p[3] = { "qs-c", challenge, boot_id };
    mac_parts(token, p, 3, out);
}

void qs_auth_server_mac(const char *token, const char *challenge, const char *cnonce, const char *boot_id, char *out)
{
    const char *p[4] = { "qs-s", challenge, cnonce, boot_id };
    mac_parts(token, p, 4, out);
}

/* ------------------------------------------------------------------ session */
void qs_sess_init(qs_sess_t *s, const char *challenge, const char *boot_id, uint64_t now)
{
    memset(s, 0, sizeof *s);
    s->st = QS_SS_AUTH;
    snprintf(s->challenge, sizeof s->challenge, "%s", challenge);
    snprintf(s->boot_id, sizeof s->boot_id, "%s", boot_id);
    s->deadline = now + QS_AUTH_TIMEOUT_NS;
    /* a malformed challenge or boot id can never be answered: the session fails closed */
    if (!qs_lowhex(s->challenge, QS_CHALLENGE_HEX) || !qs_lowhex(s->boot_id, QS_BOOT_ID_HEX)) s->challenge[0] = 0;
}

int qs_sess_challenge_line(const qs_sess_t *s, char *buf, size_t cap)
{
    int n = snprintf(buf, cap, "{\"challenge\":\"%s\",\"boot_id\":\"%s\"}\n", s->challenge, s->boot_id);
    return n < 0 || (size_t)n >= cap ? -1 : n;
}

int qs_sess_expired(qs_sess_t *s, uint64_t now)
{
    if (s->st != QS_SS_AUTH || now < s->deadline) return 0;
    s->st = QS_SS_CLOSED;
    qs_wipe(s->challenge, sizeof s->challenge);
    return 1;
}

/* The answer: exactly {"auth":"<64 hex>","cnonce":"<32 hex>"} (either key order). 1 if it verifies. */
static int auth_answer(qs_sess_t *s, const char *line, size_t len, const char *token, char *proof)
{
    static qs_json_t j;
    int ok = 0;
    char mac[QS_MAC_HEX + 2], cn[QS_NONCE_HEX + 2], want[QS_MAC_HEX + 1];
    mac[0] = cn[0] = want[0] = 0;
    if (s->challenge[0] && qs_json_parse(&j, line, len) == QS_JE_OK && j.tok[0].type == QS_JT_OBJ && j.tok[0].size == 2) {
        int va = qs_json_get(&j, 0, "auth"), vc = qs_json_get(&j, 0, "cnonce");
        int na = va > 0 && j.tok[va].type == QS_JT_STR ? qs_json_str(&j, va, mac, sizeof mac) : -1;
        int nc = vc > 0 && j.tok[vc].type == QS_JT_STR ? qs_json_str(&j, vc, cn, sizeof cn) : -1;
        if (na == QS_MAC_HEX && nc == QS_NONCE_HEX && qs_lowhex(mac, QS_MAC_HEX) && qs_lowhex(cn, QS_NONCE_HEX)) {
            qs_auth_client_mac(token, s->challenge, s->boot_id, want);
            ok = qs_ct_equal(mac, QS_MAC_HEX, want, QS_MAC_HEX);
            if (ok) qs_auth_server_mac(token, s->challenge, cn, s->boot_id, proof);
        }
    }
    qs_wipe(want, sizeof want);
    qs_wipe(mac, sizeof mac);
    qs_wipe(&j, sizeof j);
    return ok;
}

void qs_sess_line(qs_sess_t *s, const char *line, size_t len, const char *token, qs_sess_out_t *out)
{
    memset(out, 0, sizeof *out);
    if (len > QS_LINE_MAX) { out->err = QS_E_SIZE; out->close = 1; s->st = QS_SS_CLOSED; return; }
    if (len > 0 && line[len - 1] == '\r') len--;
    if (s->st == QS_SS_CLOSED) { out->err = QS_E_AUTH; out->close = 1; return; }
    if (s->st == QS_SS_AUTH) {
        int ok = 0;
        if (len > QS_PREAUTH_LINE_MAX) { out->err = QS_E_SIZE; out->close = 1; s->st = QS_SS_CLOSED; }
        else ok = auth_answer(s, line, len, token, out->proof);
        qs_wipe(s->challenge, sizeof s->challenge);     /* single use: one answer per challenge */
        if (out->err) return;
        if (ok) { s->st = QS_SS_OPEN; out->reply_ok = 1; }
        else { s->st = QS_SS_CLOSED; out->err = QS_E_AUTH; out->close = 1; }
        return;
    }
    int e = qs_cmd_parse(line, len, &out->cmd);
    if (e == QS_E_OK && out->cmd.op == QS_SC_RESET && out->cmd.force) {
        out->err = QS_E_ARG;                            /* H2a: a forced reset is root-only (qsctl) */
        out->detail = QS_FORCE_RESET_DETAIL;
        return;
    }
    if (e == QS_E_OK) out->has_cmd = 1;
    else out->err = e;
}

/* ------------------------------------------------------------------ per-peer delay */
void qs_peers_init(qs_peers_t *t) { memset(t, 0, sizeof *t); }

static qs_peer_t *peer_find(const qs_peers_t *t, uint32_t ip)
{
    for (int i = 0; i < QS_PEERS; i++) if (t->p[i].fails > 0 && t->p[i].ip == ip) return (qs_peer_t *)&t->p[i];
    return NULL;
}

void qs_peers_fail(qs_peers_t *t, uint32_t ip, uint64_t now)
{
    qs_peer_t *p = peer_find(t, ip);
    if (p && now - p->last_ns >= QS_PEER_FORGET_NS) p->fails = 0;
    if (!p) {                                           /* a free slot, else the least recent */
        p = &t->p[0];
        for (int i = 0; i < QS_PEERS; i++) {
            if (t->p[i].fails == 0) { p = &t->p[i]; break; }
            if (t->p[i].last_ns < p->last_ns) p = &t->p[i];
        }
        p->ip = ip;
        p->fails = 0;
    }
    if (p->fails < 30) p->fails++;
    p->last_ns = now;
}

void qs_peers_ok(qs_peers_t *t, uint32_t ip)
{
    qs_peer_t *p = peer_find(t, ip);
    if (p) memset(p, 0, sizeof *p);
}

uint64_t qs_peers_hold_until(const qs_peers_t *t, uint32_t ip, uint64_t now)
{
    const qs_peer_t *p = peer_find(t, ip);
    if (!p || now - p->last_ns >= QS_PEER_FORGET_NS) return 0;
    uint64_t d = QS_PEER_DELAY_MIN_NS;
    for (int i = 1; i < p->fails && d < QS_PEER_DELAY_MAX_NS; i++) d *= 2;
    if (d > QS_PEER_DELAY_MAX_NS) d = QS_PEER_DELAY_MAX_NS;
    uint64_t until = p->last_ns + d;
    return until > now ? until : 0;
}

/* ------------------------------------------------------------------ line assembly */
void qs_lineacc_init(qs_lineacc_t *a) { a->len = 0; a->max = QS_LINE_MAX; }

void qs_lineacc_set_max(qs_lineacc_t *a, size_t max) { a->max = max > QS_LINE_MAX ? QS_LINE_MAX : max; }

int qs_lineacc_feed(qs_lineacc_t *a, const char *data, size_t n, qs_line_fn fn, void *ctx)
{
    size_t i = 0;
    while (i < n) {
        const char *nl = memchr(data + i, '\n', n - i);
        size_t take = nl ? (size_t)(nl - (data + i)) : n - i;
        if (a->len + take > a->max) { qs_wipe(a->buf, a->len); a->len = 0; return QS_E_SIZE; }   /* cap while reading */
        memcpy(a->buf + a->len, data + i, take);
        a->len += take;
        i += take;
        if (!nl) break;
        i++;                                   /* the '\n' */
        size_t l = a->len;
        a->len = 0;
        a->buf[l] = 0;
        if (l == 0 || (l == 1 && a->buf[0] == '\r')) continue;
        int stop = fn(ctx, a->buf, l);
        qs_wipe(a->buf, l + 1);
        if (stop) return 1;
    }
    return 0;
}

/* ------------------------------------------------------------------ admission */
int qs_admit(const qs_slot_t *slots, int n, uint64_t now, int *evict)
{
    *evict = 0;
    for (int i = 0; i < n; i++) if (!slots[i].used) return i;
    int best = -1;
    for (int i = 0; i < n; i++) {
        const qs_slot_t *s = &slots[i];
        if (s->authed || !s->polled || now < s->since_ns || now - s->since_ns < QS_EVICT_MIN_AGE_NS) continue;
        if (best < 0 || s->since_ns < slots[best].since_ns) best = i;
    }
    if (best >= 0) *evict = 1;
    return best;
}
