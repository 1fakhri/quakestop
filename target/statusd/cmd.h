/* statusd command layer: token rules, the per-client auth state machine, the input line cap and
 * the exact allow-list validation of client commands -> a typed command or an E_* code.
 * Portable C11 (no QNX, no malloc); host-tested in statusd/tests/test_cmd.c. The same code
 * validates TCP client lines (statusd.c) and qsctl's local commands (QS_ST_CMD).
 *
 * Client <-> server (docs/statusd-protocol.md, "Authentication"): mutual challenge-response; the
 * token never crosses the socket. H(m) = lowercase hex of HMAC-SHA-256(key = the token's bytes, m).
 *   0. statusd sends {"challenge":"<32 hex from /dev/urandom>","boot_id":"<16 hex>"} on accept.
 *   1. The client answers with exactly {"auth":"<H("qs-c|"+challenge+"|"+boot_id)>","cnonce":"<32 hex>"}
 *      (64 and 32 lowercase hex characters) within 2 s, in at most 300 bytes. Anything else, a
 *      wrong MAC, a late answer -> E_AUTH and the connection is closed. The MAC is compared in
 *      constant time (qs_ct_equal walks QS_TOKEN_MAX bytes). On success statusd replies
 *      {..."type":"reply","ok":true,"server_proof":"<H("qs-s|"+challenge+"|"+cnonce+"|"+boot_id)>"}.
 *      A challenge is good for one answer on one connection: the session wipes it at the first
 *      line, so a replayed answer (from another connection, or a second try) never verifies.
 *   2. {"cmd":"<name>","args":[...],"req":"<id>"} (args may be omitted for []; req optional,
 *      ^[a-z0-9_-]{1,64}$, echoed). Allow-list, validated exactly (reject, never sanitise):
 *        replay   [<id>]  ^[a-z0-9_-]{1,64}$
 *        drill    [<name>] cpu_hog | kill_forecaster | flatline_station | kill_asset | all
 *        settings [<object>] keys and per-key ranges below (console/bridge/validate.ts mirrors them)
 *        reset    []   (operator "reset line": QS_PC_RESET 0 to every asset). ["force"] parses, but
 *                 over TCP it is refused with E_ARG "force reset is target-local (qsctl)" (H2a):
 *                 only qsctl, as root on the target, may send QS_PC_RESET 1.
 *        stop     []
 *      validate is the bridge's own command: statusd answers E_CMD for it. Unknown command, a
 *      non-object, malformed JSON or an unknown top-level key -> E_CMD; bad args -> E_ARG; a line
 *      over 16 KB -> E_SIZE (connection closed).
 *
 * Settings (JSON key -> settings.conf key; per-key range = the detector's, qs_det_settings_validate,
 * tightened by security gate 1 H2b so that no setting can disable or force stops):
 *   sta_s [0.05, 2]  lta_s [2, 120]  trigger_ratio (trig_ratio) [2, 10]  detrig_ratio [1, 10]
 *   vote_k integer [1, 32]  vote_window_s [0.5, 30]  mmi_slow [3, 6]  mmi_stop [4, 7]
 *   event_close_s [5, 600]  spike_veto, glitch_veto: true/false (or 0/1)
 * 1 to 32 keys, each at most once. The patch is then merged over the active settings and the
 * merged set must pass qs_det_settings_validate() (lta_s >= 5 sta_s, detrig < trig, mmi_stop >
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
#define QS_CHALLENGE_HEX 32           /* 16 random bytes */
#define QS_NONCE_HEX     32           /* the client's cnonce */
#define QS_MAC_HEX       64           /* HMAC-SHA-256, hex */
#define QS_BOOT_ID_HEX   16
#define QS_AUTH_TIMEOUT_NS 2000000000ull   /* challenge sent -> answer */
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
/* Constant-time equality: always walks max(QS_TOKEN_MAX, na, nb) bytes, so the time does not depend
 * on where the inputs differ nor on their lengths up to QS_TOKEN_MAX (L1); qs_ct_last_walk reports
 * the count. */
int qs_ct_equal(const char *a, size_t na, const char *b, size_t nb);
extern size_t qs_ct_last_walk;

/* Overwrites n bytes so the compiler cannot drop it (presented tokens, parser copies). */
void qs_wipe(void *p, size_t n);

/* ---- authentication MACs ---- */
/* H(token, "qs-c|" + challenge + "|" + boot_id): what the client must answer. out: 65 bytes. */
void qs_auth_client_mac(const char *token, const char *challenge, const char *boot_id, char *out);
/* H(token, "qs-s|" + challenge + "|" + cnonce + "|" + boot_id): statusd's proof. out: 65 bytes. */
void qs_auth_server_mac(const char *token, const char *challenge, const char *cnonce, const char *boot_id, char *out);
int  qs_lowhex(const char *s, size_t n);   /* exactly n characters of [0-9a-f] and a NUL */

/* ---- per-client session ---- */
/* Before auth a line may be at most QS_PREAUTH_LINE_MAX bytes: longer -> E_SIZE and the connection
 * is closed. The one valid answer, {"auth":"<64 hex>","cnonce":"<32 hex>"}, is 119 bytes. */
#define QS_PREAUTH_LINE_MAX 300
enum { QS_SS_AUTH = 0, QS_SS_OPEN, QS_SS_CLOSED };
typedef struct {
    int      st;
    char     challenge[QS_CHALLENGE_HEX + 1];   /* wiped at the first line: single use */
    char     boot_id[QS_BOOT_ID_HEX + 1];
    uint64_t deadline;                           /* monotonic: the answer must come before */
} qs_sess_t;
typedef struct {
    int err;          /* QS_E_*: reply {ok:false,error} when != OK and not has_cmd */
    const char *detail;   /* with err: a fixed detail text, or NULL */
    int reply_ok;     /* auth accepted: reply {ok:true,server_proof} (then hello etc.) */
    char proof[QS_MAC_HEX + 1];                  /* reply_ok: the server_proof */
    int close;        /* close the connection after the reply */
    int has_cmd;      /* a validated command to execute (its reply comes later) */
    qs_cmd_t cmd;
} qs_sess_out_t;
/* A session whose challenge (QS_CHALLENGE_HEX lowercase hex, from /dev/urandom) was just sent at
 * monotonic time now. */
void qs_sess_init(qs_sess_t *s, const char *challenge, const char *boot_id, uint64_t now);
/* The challenge line, with its '\n'. Returns its length, or -1 if it does not fit. */
int  qs_sess_challenge_line(const qs_sess_t *s, char *buf, size_t cap);
/* One complete line (without '\n'; a trailing '\r' is ignored). Over TCP `reset ["force"]` is
 * refused: err E_ARG, detail QS_FORCE_RESET_DETAIL. */
#define QS_FORCE_RESET_DETAIL "force reset is target-local (qsctl)"
void qs_sess_line(qs_sess_t *s, const char *line, size_t len, const char *token, qs_sess_out_t *out);
/* 1 (and the session closed: reply E_AUTH "auth timeout", close) if it is still waiting for the
 * answer at monotonic time now >= its deadline. */
int  qs_sess_expired(qs_sess_t *s, uint64_t now);

/* ---- per-peer delay after a failed auth (L1) ---- */
/* After a failed authentication from an IPv4 peer, statusd holds that peer's next connections:
 * the challenge is sent only after a delay of 0.5 s, doubling per further failure, capped at 8 s.
 * A success, or QS_PEER_FORGET_NS without a failure, clears the peer. */
#define QS_PEERS            16
#define QS_PEER_DELAY_MIN_NS 500000000ull
#define QS_PEER_DELAY_MAX_NS 8000000000ull
#define QS_PEER_FORGET_NS    60000000000ull
typedef struct { uint32_t ip; int fails; uint64_t last_ns; } qs_peer_t;
typedef struct { qs_peer_t p[QS_PEERS]; } qs_peers_t;
void     qs_peers_init(qs_peers_t *t);
void     qs_peers_fail(qs_peers_t *t, uint32_t ip, uint64_t now);
void     qs_peers_ok(qs_peers_t *t, uint32_t ip);
/* monotonic time before which a new connection from ip gets no challenge (0 = at once) */
uint64_t qs_peers_hold_until(const qs_peers_t *t, uint32_t ip, uint64_t now);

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
