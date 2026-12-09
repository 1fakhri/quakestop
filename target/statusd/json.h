/* statusd JSON: a bounded writer with correct escaping (server -> client lines) and a small strict
 * bounded parser for client lines. Portable C11: no QNX, no malloc; host-tested in
 * statusd/tests/test_cmd.c and test_state.c.
 *
 * Parser (RFC 8259 grammar, strict): one value, whitespace around it only (trailing garbage is an
 * error); at most QS_JSON_MAX_TOK tokens and QS_JSON_MAX_DEPTH nesting levels; input at most
 * QS_JSON_MAX_IN bytes; strings must be valid UTF-8 with no raw control characters and valid
 * escapes (\uXXXX surrogate pairs must pair); object keys at most QS_JSON_KEY_MAX bytes decoded and
 * unique within their object; number literals at most QS_JSON_NUM_MAX characters. Numbers that
 * overflow a double parse as +-inf: the caller's range check rejects them (validate.ts treats a
 * non-finite number the same way). */
#ifndef QS_JSON_H
#define QS_JSON_H
#include <stddef.h>
#include <stdint.h>

#define QS_JSON_MAX_IN    (16 * 1024)
#define QS_JSON_MAX_TOK   512
#define QS_JSON_MAX_DEPTH 8
#define QS_JSON_KEY_MAX   64
#define QS_JSON_NUM_MAX   32

enum { QS_JT_NONE = 0, QS_JT_OBJ, QS_JT_ARR, QS_JT_STR, QS_JT_NUM, QS_JT_TRUE, QS_JT_FALSE, QS_JT_NULL };

/* Parse errors */
#define QS_JE_OK       0
#define QS_JE_SYNTAX  -1   /* grammar, bad escape, bad UTF-8, control character, trailing garbage */
#define QS_JE_DEPTH   -2
#define QS_JE_TOKENS  -3
#define QS_JE_SIZE    -4   /* input longer than QS_JSON_MAX_IN */
#define QS_JE_DUPKEY  -5
#define QS_JE_KEYLEN  -6
#define QS_JE_NUMLEN  -7

typedef struct {
    uint8_t  type;     /* QS_JT_* */
    uint16_t size;     /* OBJ: number of keys; ARR: number of elements */
    int16_t  parent;   /* token index, -1 for the root */
    uint32_t start, end;   /* byte span in the input; STR: inside the quotes */
    uint32_t next;     /* index of the token after this value and all its children */
} qs_jtok_t;

typedef struct {
    const char *src;
    size_t len;
    int ntok;
    qs_jtok_t tok[QS_JSON_MAX_TOK];   /* object members are stored key (STR) then value */
} qs_json_t;

int qs_json_parse(qs_json_t *j, const char *src, size_t len);   /* QS_JE_* */
const char *qs_json_err_name(int e);

/* Decode string token i into out (NUL-terminated). Returns the decoded length, or -1 if it does
 * not fit (or i is not a string). */
int qs_json_str(const qs_json_t *j, int i, char *out, size_t cap);
/* Object member lookup: index of the value token for key (exact, decoded), or -1. */
int qs_json_get(const qs_json_t *j, int obj, const char *key);
/* Number token as a double (+-inf on overflow); 0 if i is not a number. */
int qs_json_num(const qs_json_t *j, int i, double *out);
/* 1 if number token i is an integer literal (no fraction, no exponent). */
int qs_json_is_int(const qs_json_t *j, int i);
/* Child iteration: first child of a container (key token for objects), then qs_json_next(). */
static inline int qs_json_child(const qs_json_t *j, int i) { return j->tok[i].size ? i + 1 : -1; }
static inline int qs_json_skip(const qs_json_t *j, int i) { return (int)j->tok[i].next; }

/* ---------------------------------------------------------------- writer */
/* Every call is a no-op once err is set (overflow): the caller checks qs_jw_finish() and never
 * emits a truncated line. Commas and colons are inserted automatically. Strings are escaped per
 * RFC 8259 (", \, control characters); bytes >= 0x80 that are not valid UTF-8 become U+FFFD. */
typedef struct {
    char  *buf;
    size_t cap, len;
    int    err;
    int    depth;
    uint8_t need_comma[QS_JSON_MAX_DEPTH + 2];
    uint8_t after_key;
} qs_jw_t;

void qs_jw_init(qs_jw_t *w, char *buf, size_t cap);
void qs_jw_obj(qs_jw_t *w);           /* { */
void qs_jw_obj_end(qs_jw_t *w);       /* } */
void qs_jw_arr(qs_jw_t *w);           /* [ */
void qs_jw_arr_end(qs_jw_t *w);       /* ] */
void qs_jw_key(qs_jw_t *w, const char *k);
void qs_jw_str(qs_jw_t *w, const char *s);
void qs_jw_strn(qs_jw_t *w, const char *s, size_t n);
void qs_jw_u64(qs_jw_t *w, uint64_t v);
void qs_jw_i64(qs_jw_t *w, int64_t v);
void qs_jw_u64s(qs_jw_t *w, uint64_t v);   /* as a decimal string ("t", wall ns fields) */
/* Fixed decimals with trailing zeros trimmed ("2.3", "80", "-0.0004"); NaN/inf -> null. */
void qs_jw_fix(qs_jw_t *w, double v, int decimals);
/* %.<sig>g (wave samples); NaN/inf -> null. */
void qs_jw_sig(qs_jw_t *w, double v, int sig);
void qs_jw_bool(qs_jw_t *w, int v);
void qs_jw_null(qs_jw_t *w);
void qs_jw_raw(qs_jw_t *w, const char *json, size_t n);   /* an already-serialised value */
/* Terminates with "\n\0" when nl, else "\0". Returns the length (excluding NUL) or -1 on overflow
 * or unbalanced nesting. */
int  qs_jw_finish(qs_jw_t *w, int nl);
#endif
