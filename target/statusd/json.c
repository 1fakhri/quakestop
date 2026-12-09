/* statusd JSON: strict bounded parser and bounded writer (see json.h). */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "json.h"

/* ================================================================== parser */
typedef struct {
    qs_json_t  *j;
    const char *s;
    size_t      n, i;
    int         depth;
} jp_t;

static void ws(jp_t *p)
{
    while (p->i < p->n && (p->s[p->i] == ' ' || p->s[p->i] == '\t' || p->s[p->i] == '\n' || p->s[p->i] == '\r')) p->i++;
}

static int new_tok(jp_t *p, int type, int parent)
{
    if (p->j->ntok >= QS_JSON_MAX_TOK) return QS_JE_TOKENS;
    int k = p->j->ntok++;
    qs_jtok_t *t = &p->j->tok[k];
    memset(t, 0, sizeof *t);
    t->type = (uint8_t)type;
    t->parent = (int16_t)parent;
    t->start = (uint32_t)p->i;
    return k;
}

static int hexv(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int hex4(const char *s, unsigned *out)
{
    unsigned v = 0;
    for (int k = 0; k < 4; k++) {
        int h = hexv(s[k]);
        if (h < 0) return -1;
        v = (v << 4) | (unsigned)h;
    }
    *out = v;
    return 0;
}

/* Length of one well-formed UTF-8 sequence at s (n bytes available), or 0. Rejects overlongs,
 * surrogates and code points above U+10FFFF. */
static size_t utf8_len(const unsigned char *s, size_t n)
{
    unsigned c = s[0];
    if (c < 0x80) return 1;
    size_t len;
    unsigned cp, min;
    if ((c & 0xE0) == 0xC0) { len = 2; cp = c & 0x1F; min = 0x80; }
    else if ((c & 0xF0) == 0xE0) { len = 3; cp = c & 0x0F; min = 0x800; }
    else if ((c & 0xF8) == 0xF0) { len = 4; cp = c & 0x07; min = 0x10000; }
    else return 0;
    if (len > n) return 0;
    for (size_t k = 1; k < len; k++) {
        if ((s[k] & 0xC0) != 0x80) return 0;
        cp = (cp << 6) | (s[k] & 0x3F);
    }
    if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return 0;
    return len;
}

/* Validates a string starting after the opening quote; leaves p->i after the closing quote. */
static int scan_string(jp_t *p, uint32_t *end)
{
    while (p->i < p->n) {
        unsigned char c = (unsigned char)p->s[p->i];
        if (c == '"') { *end = (uint32_t)p->i; p->i++; return 0; }
        if (c < 0x20) return QS_JE_SYNTAX;
        if (c == '\\') {
            if (p->i + 1 >= p->n) return QS_JE_SYNTAX;
            char e = p->s[p->i + 1];
            if (e == 'u') {
                unsigned u;
                if (p->i + 6 > p->n || hex4(p->s + p->i + 2, &u)) return QS_JE_SYNTAX;
                p->i += 6;
                if (u >= 0xDC00 && u <= 0xDFFF) return QS_JE_SYNTAX;        /* lone low surrogate */
                if (u >= 0xD800 && u <= 0xDBFF) {                            /* needs a low surrogate */
                    unsigned lo;
                    if (p->i + 6 > p->n || p->s[p->i] != '\\' || p->s[p->i + 1] != 'u' ||
                        hex4(p->s + p->i + 2, &lo) || lo < 0xDC00 || lo > 0xDFFF) return QS_JE_SYNTAX;
                    p->i += 6;
                }
                continue;
            }
            if (!strchr("\"\\/bfnrt", e) || e == 0) return QS_JE_SYNTAX;
            p->i += 2;
            continue;
        }
        size_t l = utf8_len((const unsigned char *)p->s + p->i, p->n - p->i);
        if (!l) return QS_JE_SYNTAX;
        p->i += l;
    }
    return QS_JE_SYNTAX;
}

static int isdig(char c) { return c >= '0' && c <= '9'; }

static int scan_number(jp_t *p)
{
    size_t b = p->i;
    if (p->i < p->n && p->s[p->i] == '-') p->i++;
    if (p->i >= p->n) return QS_JE_SYNTAX;
    if (p->s[p->i] == '0') p->i++;
    else if (isdig(p->s[p->i])) while (p->i < p->n && isdig(p->s[p->i])) p->i++;
    else return QS_JE_SYNTAX;
    if (p->i < p->n && p->s[p->i] == '.') {
        p->i++;
        if (p->i >= p->n || !isdig(p->s[p->i])) return QS_JE_SYNTAX;
        while (p->i < p->n && isdig(p->s[p->i])) p->i++;
    }
    if (p->i < p->n && (p->s[p->i] == 'e' || p->s[p->i] == 'E')) {
        p->i++;
        if (p->i < p->n && (p->s[p->i] == '+' || p->s[p->i] == '-')) p->i++;
        if (p->i >= p->n || !isdig(p->s[p->i])) return QS_JE_SYNTAX;
        while (p->i < p->n && isdig(p->s[p->i])) p->i++;
    }
    if (p->i - b > QS_JSON_NUM_MAX) return QS_JE_NUMLEN;
    return 0;
}

static int lit(jp_t *p, const char *w)
{
    size_t l = strlen(w);
    if (p->n - p->i < l || memcmp(p->s + p->i, w, l)) return QS_JE_SYNTAX;
    p->i += l;
    return 0;
}

static int keys_equal(const qs_json_t *j, int a, int b)
{
    char x[QS_JSON_KEY_MAX + 1], y[QS_JSON_KEY_MAX + 1];
    int lx = qs_json_str(j, a, x, sizeof x), ly = qs_json_str(j, b, y, sizeof y);
    return lx >= 0 && lx == ly && !memcmp(x, y, (size_t)lx);
}

static int value(jp_t *p, int parent);

static int container(jp_t *p, int parent, int is_obj)
{
    if (++p->depth > QS_JSON_MAX_DEPTH) return QS_JE_DEPTH;
    int k = new_tok(p, is_obj ? QS_JT_OBJ : QS_JT_ARR, parent);
    if (k < 0) return k;
    p->i++;                                   /* { or [ */
    ws(p);
    char close = is_obj ? '}' : ']';
    if (p->i < p->n && p->s[p->i] == close) {
        p->i++;
        goto done;
    }
    for (;;) {
        ws(p);
        if (is_obj) {
            if (p->i >= p->n || p->s[p->i] != '"') return QS_JE_SYNTAX;
            int kk = new_tok(p, QS_JT_STR, k);
            if (kk < 0) return kk;
            p->i++;
            p->j->tok[kk].start = (uint32_t)p->i;
            int e = scan_string(p, &p->j->tok[kk].end);
            if (e) return e;
            p->j->tok[kk].next = (uint32_t)p->j->ntok;
            char tmp[QS_JSON_KEY_MAX + 1];
            if (qs_json_str(p->j, kk, tmp, sizeof tmp) < 0) return QS_JE_KEYLEN;
            /* unique within this object: compare with earlier keys of k */
            for (int q = k + 1; q < kk; q = (int)p->j->tok[q + 1].next)
                if (keys_equal(p->j, q, kk)) return QS_JE_DUPKEY;
            ws(p);
            if (p->i >= p->n || p->s[p->i] != ':') return QS_JE_SYNTAX;
            p->i++;
            ws(p);
        }
        int e = value(p, k);
        if (e) return e;
        p->j->tok[k].size++;
        ws(p);
        if (p->i >= p->n) return QS_JE_SYNTAX;
        if (p->s[p->i] == ',') { p->i++; continue; }
        if (p->s[p->i] == close) { p->i++; break; }
        return QS_JE_SYNTAX;
    }
done:
    p->j->tok[k].end = (uint32_t)p->i;
    p->j->tok[k].next = (uint32_t)p->j->ntok;
    p->depth--;
    return 0;
}

static int value(jp_t *p, int parent)
{
    ws(p);
    if (p->i >= p->n) return QS_JE_SYNTAX;
    char c = p->s[p->i];
    if (c == '{' || c == '[') return container(p, parent, c == '{');
    int k, e;
    if (c == '"') {
        k = new_tok(p, QS_JT_STR, parent);
        if (k < 0) return k;
        p->i++;
        p->j->tok[k].start = (uint32_t)p->i;
        e = scan_string(p, &p->j->tok[k].end);
    } else if (c == '-' || isdig(c)) {
        k = new_tok(p, QS_JT_NUM, parent);
        if (k < 0) return k;
        e = scan_number(p);
        p->j->tok[k].end = (uint32_t)p->i;
    } else {
        int type = c == 't' ? QS_JT_TRUE : c == 'f' ? QS_JT_FALSE : c == 'n' ? QS_JT_NULL : 0;
        if (!type) return QS_JE_SYNTAX;
        k = new_tok(p, type, parent);
        if (k < 0) return k;
        e = lit(p, type == QS_JT_TRUE ? "true" : type == QS_JT_FALSE ? "false" : "null");
        p->j->tok[k].end = (uint32_t)p->i;
    }
    if (e) return e;
    p->j->tok[k].next = (uint32_t)p->j->ntok;
    return 0;
}

int qs_json_parse(qs_json_t *j, const char *src, size_t len)
{
    j->src = src;
    j->len = len;
    j->ntok = 0;
    if (len > QS_JSON_MAX_IN) return QS_JE_SIZE;
    jp_t p = { j, src, len, 0, 0 };
    int e = value(&p, -1);
    if (e) { j->ntok = 0; return e; }
    ws(&p);
    if (p.i != len) { j->ntok = 0; return QS_JE_SYNTAX; }
    return QS_JE_OK;
}

const char *qs_json_err_name(int e)
{
    switch (e) {
    case QS_JE_OK: return "ok";
    case QS_JE_SYNTAX: return "syntax";
    case QS_JE_DEPTH: return "too deep";
    case QS_JE_TOKENS: return "too many values";
    case QS_JE_SIZE: return "too large";
    case QS_JE_DUPKEY: return "duplicate key";
    case QS_JE_KEYLEN: return "key too long";
    case QS_JE_NUMLEN: return "number too long";
    }
    return "?";
}

static size_t put_utf8(char *o, unsigned cp)
{
    if (cp < 0x80) { o[0] = (char)cp; return 1; }
    if (cp < 0x800) { o[0] = (char)(0xC0 | (cp >> 6)); o[1] = (char)(0x80 | (cp & 0x3F)); return 2; }
    if (cp < 0x10000) {
        o[0] = (char)(0xE0 | (cp >> 12)); o[1] = (char)(0x80 | ((cp >> 6) & 0x3F)); o[2] = (char)(0x80 | (cp & 0x3F));
        return 3;
    }
    o[0] = (char)(0xF0 | (cp >> 18)); o[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    o[2] = (char)(0x80 | ((cp >> 6) & 0x3F)); o[3] = (char)(0x80 | (cp & 0x3F));
    return 4;
}

int qs_json_str(const qs_json_t *j, int i, char *out, size_t cap)
{
    if (i < 0 || i >= j->ntok || j->tok[i].type != QS_JT_STR || cap == 0) return -1;
    const char *s = j->src + j->tok[i].start, *e = j->src + j->tok[i].end;
    size_t n = 0;
    while (s < e) {
        char tmp[4];
        size_t l;
        if (*s == '\\') {
            char c = s[1];
            if (c == 'u') {
                unsigned u = 0, lo = 0;
                hex4(s + 2, &u);
                s += 6;
                if (u >= 0xD800 && u <= 0xDBFF) {
                    hex4(s + 2, &lo);
                    s += 6;
                    u = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00);
                }
                l = put_utf8(tmp, u);
            } else {
                tmp[0] = c == 'b' ? '\b' : c == 'f' ? '\f' : c == 'n' ? '\n' : c == 'r' ? '\r' : c == 't' ? '\t' : c;
                l = 1;
                s += 2;
            }
        } else {
            tmp[0] = *s++;
            l = 1;
        }
        if (n + l + 1 > cap) return -1;
        memcpy(out + n, tmp, l);
        n += l;
    }
    out[n] = 0;
    return (int)n;
}

int qs_json_get(const qs_json_t *j, int obj, const char *key)
{
    if (obj < 0 || obj >= j->ntok || j->tok[obj].type != QS_JT_OBJ) return -1;
    char k[QS_JSON_KEY_MAX + 1];
    int c = qs_json_child(j, obj);
    for (int m = 0; m < j->tok[obj].size && c > 0; m++) {
        int v = c + 1;
        if (qs_json_str(j, c, k, sizeof k) >= 0 && !strcmp(k, key)) return v;
        c = qs_json_skip(j, v);
    }
    return -1;
}

int qs_json_num(const qs_json_t *j, int i, double *out)
{
    if (i < 0 || i >= j->ntok || j->tok[i].type != QS_JT_NUM) return 0;
    char b[QS_JSON_NUM_MAX + 1];
    size_t l = j->tok[i].end - j->tok[i].start;
    memcpy(b, j->src + j->tok[i].start, l);
    b[l] = 0;
    *out = strtod(b, NULL);        /* grammar already checked; overflow gives +-HUGE_VAL (inf) */
    return 1;
}

int qs_json_is_int(const qs_json_t *j, int i)
{
    if (i < 0 || i >= j->ntok || j->tok[i].type != QS_JT_NUM) return 0;
    for (uint32_t k = j->tok[i].start; k < j->tok[i].end; k++)
        if (j->src[k] == '.' || j->src[k] == 'e' || j->src[k] == 'E') return 0;
    return 1;
}

/* ================================================================== writer */
void qs_jw_init(qs_jw_t *w, char *buf, size_t cap)
{
    memset(w, 0, sizeof *w);
    w->buf = buf;
    w->cap = cap;
    if (cap) buf[0] = 0;
    else w->err = 1;
}

static void put(qs_jw_t *w, const char *s, size_t n)
{
    if (w->err) return;
    if (w->len + n + 2 > w->cap) { w->err = 1; return; }    /* keep room for "\n\0" */
    memcpy(w->buf + w->len, s, n);
    w->len += n;
}

static void putc_(qs_jw_t *w, char c) { put(w, &c, 1); }

/* comma before a value (unless right after a key) */
static void pre(qs_jw_t *w)
{
    if (w->after_key) { w->after_key = 0; return; }
    if (w->need_comma[w->depth]) putc_(w, ',');
    w->need_comma[w->depth] = 1;
}

static void open_(qs_jw_t *w, char c)
{
    pre(w);
    putc_(w, c);
    if (w->depth >= QS_JSON_MAX_DEPTH + 1) { w->err = 1; return; }
    w->depth++;
    w->need_comma[w->depth] = 0;
}

static void close_(qs_jw_t *w, char c)
{
    if (w->depth <= 0 || w->after_key) { w->err = 1; return; }
    w->depth--;
    putc_(w, c);
}

void qs_jw_obj(qs_jw_t *w) { open_(w, '{'); }
void qs_jw_obj_end(qs_jw_t *w) { close_(w, '}'); }
void qs_jw_arr(qs_jw_t *w) { open_(w, '['); }
void qs_jw_arr_end(qs_jw_t *w) { close_(w, ']'); }

static void esc(qs_jw_t *w, const char *s, size_t n)
{
    putc_(w, '"');
    for (size_t i = 0; i < n && !w->err;) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"') { put(w, "\\\"", 2); i++; }
        else if (c == '\\') { put(w, "\\\\", 2); i++; }
        else if (c == '\n') { put(w, "\\n", 2); i++; }
        else if (c == '\r') { put(w, "\\r", 2); i++; }
        else if (c == '\t') { put(w, "\\t", 2); i++; }
        else if (c < 0x20) {
            char u[8];
            snprintf(u, sizeof u, "\\u%04x", c);
            put(w, u, 6);
            i++;
        } else if (c < 0x80) { putc_(w, (char)c); i++; }
        else {
            size_t l = utf8_len((const unsigned char *)s + i, n - i);
            if (l) { put(w, s + i, l); i += l; }
            else { put(w, "\\ufffd", 6); i++; }
        }
    }
    putc_(w, '"');
}

void qs_jw_key(qs_jw_t *w, const char *k)
{
    if (w->after_key) { w->err = 1; return; }
    pre(w);
    esc(w, k, strlen(k));
    putc_(w, ':');
    w->after_key = 1;
}

void qs_jw_strn(qs_jw_t *w, const char *s, size_t n) { pre(w); esc(w, s, n); }
void qs_jw_str(qs_jw_t *w, const char *s) { qs_jw_strn(w, s, strlen(s)); }

void qs_jw_u64(qs_jw_t *w, uint64_t v)
{
    char b[24];
    int n = snprintf(b, sizeof b, "%llu", (unsigned long long)v);
    pre(w);
    put(w, b, (size_t)n);
}

void qs_jw_i64(qs_jw_t *w, int64_t v)
{
    char b[24];
    int n = snprintf(b, sizeof b, "%lld", (long long)v);
    pre(w);
    put(w, b, (size_t)n);
}

void qs_jw_u64s(qs_jw_t *w, uint64_t v)
{
    char b[24];
    int n = snprintf(b, sizeof b, "%llu", (unsigned long long)v);
    pre(w);
    putc_(w, '"');
    put(w, b, (size_t)n);
    putc_(w, '"');
}

void qs_jw_fix(qs_jw_t *w, double v, int decimals)
{
    if (!isfinite(v) || fabs(v) > 1e15) { qs_jw_null(w); return; }
    if (decimals < 0) decimals = 0;
    if (decimals > 9) decimals = 9;
    char b[48];
    int n = snprintf(b, sizeof b, "%.*f", decimals, v);
    if (n <= 0 || n >= (int)sizeof b) { qs_jw_null(w); return; }
    if (strchr(b, '.')) {
        while (n > 0 && b[n - 1] == '0') b[--n] = 0;
        if (n > 0 && b[n - 1] == '.') b[--n] = 0;
    }
    if (!strcmp(b, "-0")) { b[0] = '0'; b[1] = 0; n = 1; }
    pre(w);
    put(w, b, (size_t)n);
}

void qs_jw_sig(qs_jw_t *w, double v, int sig)
{
    if (!isfinite(v)) { qs_jw_null(w); return; }
    if (sig < 1) sig = 1;
    if (sig > 17) sig = 17;
    char b[48];
    int n = snprintf(b, sizeof b, "%.*g", sig, v);
    if (n <= 0 || n >= (int)sizeof b) { qs_jw_null(w); return; }
    if (!strcmp(b, "-0")) { b[0] = '0'; b[1] = 0; n = 1; }
    pre(w);
    put(w, b, (size_t)n);
}

void qs_jw_bool(qs_jw_t *w, int v) { pre(w); if (v) put(w, "true", 4); else put(w, "false", 5); }
void qs_jw_null(qs_jw_t *w) { pre(w); put(w, "null", 4); }
void qs_jw_raw(qs_jw_t *w, const char *json, size_t n) { pre(w); put(w, json, n); }

int qs_jw_finish(qs_jw_t *w, int nl)
{
    if (w->err || w->depth != 0 || w->after_key) return -1;
    if (nl) w->buf[w->len++] = '\n';
    w->buf[w->len] = 0;
    return (int)w->len;
}
