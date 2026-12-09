/* statusd command layer: token rules, the per-client auth state machine, the input line cap and
 * the exact allow-list validation of client commands -> a typed command or an E_* code.
 * Portable C11 (no QNX, no malloc); host-tested in statusd/tests/test_cmd.c. The same code
 * validates TCP client lines (statusd.c) and qsctl's local commands (QS_ST_CMD).
 *
 * Client -> server (docs/statusd-protocol.md):
 *   1. {"auth":"<QS_TOKEN>"} first. Anything else, or a wrong token -> E_AUTH and the connection
 *      is closed. The comparison is constant-time over the longer of the two strings.
 *   2. {"cmd":"<name>","args":[...],"req":"<id>"} (args may be omitted for []; req optional,
 *      ^[a-z0-9_-]{1,64}$, echoed). Allow-list, validated exactly (reject, never sanitise):
 *        replay   [<id>]  ^[a-z0-9_-]{1,64}$
 *        drill    [<name>] cpu_hog | kill_forecaster | flatline_station | kill_asset | all
 *        settings [<object>] keys and per-key ranges below (console/bridge/validate.ts mirrors them)
 *        reset    [] or ["force"]   (operator "reset line": QS_PC_RESET value 0 / 1 to every asset)
 *        stop     []
 *      validate is the bridge's own command: statusd answers E_CMD for it. Unknown command, a
 *      non-object, malformed JSON or an unknown top-level key -> E_CMD; bad args -> E_ARG; a line
 *      over 16 KB -> E_SIZE (connection closed).
 *
 * Settings (JSON key -> settings.conf key; per-key range = the detector's, qs_det_settings_validate):
 *   sta_s [0.05, 2]  lta_s [2, 120]  trigger_ratio (trig_ratio) [1.5, 50]  detrig_ratio [1, 50]
 *   vote_k integer [1, 32]  vote_window_s [0.5, 30]  mmi_slow [1, 10]  mmi_stop [1, 12]
 *   event_close_s [5, 600]  spike_veto, glitch_veto: true/false (or 0/1)
 * 1 to 32 keys, each at most once. The patch is then merged over the active settings and the
 * merged set must pass qs_det_settings_validate() (lta_s >= 5 sta_s, detrig < trig, mmi_stop >=
 * mmi_slow) and vote_k <= the number of stations, else E_ARG: the detector would reject it. */
#ifndef QS_CMD_H
#define QS_CMD_H
#include <stddef.h>
#include <stdint.h>
#include "detector_core.h"
#include "json.h"

#define QS_LINE_MAX     (16 * 1024)   /* bytes per line, excluding the '\n' */
#define QS_TOKEN_MIN    32
#define QS_TOKEN_MAX    256
#define QS_TOKEN_EXAMPLE "replace-with-at-least-32-random-characters"   /* .env.example */
#define QS_ID_MAX       64
#define QS_REQ_MAX      64

/* Error codes (reply.error) */
enum { QS_E_OK = 0, QS_E_AUTH, QS_E_CMD, QS_E_ARG, QS_E_SIZE, QS_E_BUSY };
const char *qs_err_name(int e);    /* "E_AUTH" ...; NULL for QS_E_OK */

/* Commands */
enum { QS_SC_NONE = 0, QS_SC_REPLAY, QS_SC_DRILL, QS_SC_SETTINGS, QS_SC_STOP, QS_SC_RESET };
const char *qs_sc_name(int op);

/* Settings patch: one bit per key present */
enum {
    QS_SK_STA = 0, QS_SK_LTA, QS_SK_TRIG, QS_SK_DETRIG, QS_SK_VOTE_K, QS_SK_VOTE_WIN, QS_SK_MMI_SLOW,
    QS_SK_MMI_STOP, QS_SK_CLOSE, QS_SK_SPIKE, QS_SK_GLITCH, QS_SK_N
};
typedef struct {
    uint32_t mask;              /* bit QS_SK_* */
    double   v[QS_SK_N];
} qs_settings_patch_t;

typedef struct {
    int  op;                    /* QS_SC_* */
    char arg[QS_ID_MAX + 1];    /* replay id / drill name */
    int  force;                 /* reset ["force"] */
    qs_settings_patch_t set;    /* settings */
    int  has_req;
    char req[QS_REQ_MAX + 1];
} qs_cmd_t;

int qs_id_valid(const char *s);          /* ^[a-z0-9_-]{1,64}$ */
int qs_drill_valid(const char *s);
int qs_req_valid(const char *s);         /* ^[a-z0-9_-]{1,64}$ (the bridge sends "b<n>") */

/* Parse and validate one authenticated command line. Returns QS_E_OK with *out filled, or an
 * error code; out->req/has_req are filled whenever the line had a valid req (so the error reply
 * can echo it). */
int qs_cmd_parse(const char *line, size_t len, qs_cmd_t *out);

/* Settings JSON <-> detector settings */
int  qs_settings_patch_from_json(const qs_json_t *j, int obj, qs_settings_patch_t *p);   /* QS_E_OK/ARG */
/* Merge p over cur into *out (rev untouched) and validate like the detector. n_stations 0 skips
 * the vote_k <= n check. Returns QS_E_OK, or QS_E_ARG with *why (static string). */
int  qs_settings_merge(const qs_det_settings_t *cur, const qs_settings_patch_t *p, int n_stations,
                       qs_det_settings_t *out, const char **why);
void qs_settings_json(qs_jw_t *w, const qs_det_settings_t *s);   /* the settings object */
/* settings.conf text for the detector: "# settings_rev=N" header, every key, then mode /
 * stations / assets from *c when present. Returns the length or -1 if it does not fit. */
int  qs_settings_conf_format(const qs_det_conf_t *c, uint32_t rev, char *buf, size_t cap);
/* "# settings_rev=N" from a settings.conf written by statusd; 0 if absent. */
uint32_t qs_settings_conf_rev(const char *text);

/* ---- token ---- */
/* Extract QS_TOKEN from qs.env text (KEY=VALUE lines, # comments, optional matching quotes).
 * Returns 0, or -1 with *why. */
int qs_token_from_env(const char *text, char *out, size_t cap, const char **why);
/* statusd refuses to start unless this returns 0. Refused: missing, shorter than QS_TOKEN_MIN (32)
 * or longer than QS_TOKEN_MAX (256) bytes, any whitespace or control character, '"' or '\\' (so the
 * auth line never needs escaping and fits QS_PREAUTH_LINE_MAX), or the .env.example value. The
 * bridge's console/bridge/token.ts applies the same rules. */
int qs_token_ok(const char *tok, const char **why);
/* Constant-time equality: always walks max(na, nb) bytes; qs_ct_last_walk reports that count. */
int qs_ct_equal(const char *a, size_t na, const char *b, size_t nb);
extern size_t qs_ct_last_walk;

/* Overwrites n bytes so the compiler cannot drop it (presented tokens, parser copies). */
void qs_wipe(void *p, size_t n);

/* ---- per-client session ---- */
/* Before auth a line may be at most QS_PREAUTH_LINE_MAX bytes: longer -> E_SIZE and the connection
 * is closed. The largest valid auth line is {"auth":"<token>"} = QS_TOKEN_MAX + 11 = 267 bytes,
 * because a token never needs escaping: qs_token_ok() rejects '"', '\\', whitespace and control
 * characters (and the bridge's token.ts the same), and JSON leaves other bytes as they are. */
#define QS_PREAUTH_LINE_MAX 300
enum { QS_SS_AUTH = 0, QS_SS_OPEN, QS_SS_CLOSED };
typedef struct { int st; } qs_sess_t;
typedef struct {
    int err;          /* QS_E_*: reply {ok:false,error} when != OK and not has_cmd */
    int reply_ok;     /* auth accepted: reply {ok:true} (then hello etc.) */
    int close;        /* close the connection after the reply */
    int has_cmd;      /* a validated command to execute (its reply comes later) */
    qs_cmd_t cmd;
} qs_sess_out_t;
void qs_sess_init(qs_sess_t *s);
/* One complete line (without '\n'; a trailing '\r' is ignored). */
void qs_sess_line(qs_sess_t *s, const char *line, size_t len, const char *token, qs_sess_out_t *out);

/* ---- input line assembly with the 16 KB cap ---- */
typedef struct {
    char   buf[QS_LINE_MAX + 1];
    size_t len;
    size_t max;          /* QS_LINE_MAX after init; QS_PREAUTH_LINE_MAX until the client authenticated */
} qs_lineacc_t;
typedef int (*qs_line_fn)(void *ctx, const char *line, size_t len);   /* nonzero: stop feeding */
void qs_lineacc_init(qs_lineacc_t *a);
void qs_lineacc_set_max(qs_lineacc_t *a, size_t max);   /* <= QS_LINE_MAX; applies from the next line on */
/* Feeds bytes; calls fn per complete line. Returns QS_E_SIZE as soon as a line exceeds a->max
 * bytes (the caller replies E_SIZE and closes), 1 if fn asked to stop, else 0. A consumed line is
 * wiped from the buffer after fn returns (fn must copy what it keeps). */
int  qs_lineacc_feed(qs_lineacc_t *a, const char *data, size_t n, qs_line_fn fn, void *ctx);

/* ---- admission of a new TCP connection ---- */
typedef struct {
    int      used, authed;
    int      polled;      /* the client has had at least one read pass since it was accepted */
    uint64_t since_ns;    /* accept time (monotonic) */
} qs_slot_t;
/* A pending (unauthenticated) client is evictable only once it has had a read pass and is at least
 * this old, so a connect flood cannot evict the bridge before its auth line (written on connect,
 * already in the socket) is read. */
#define QS_EVICT_MIN_AGE_NS 250000000ull
/* The slot for a new connection at monotonic time now: a free one (*evict = 0); else the slot of the
 * oldest evictable pending client (*evict = 1: close it first), so silent or slow peers cannot
 * lock the bridge out; else -1 (refuse the newcomer with E_BUSY and close it). */
int qs_admit(const qs_slot_t *slots, int n, uint64_t now, int *evict);
#endif
