/* sup_core: the QuakeStop supervisor's portable core. See sup_core.h; host-tested in
 * supervisor/tests/test_sup.c. No I/O, no malloc: the system is reached through qs_sup_ops_t. */
#include <ctype.h>
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sup_core.h"
#include "qs_devctl.h"
#include "qs_time.h"

/* ================================================================== small helpers */
static const char *const ROLE_NAMES[QS_ROLE_N] = { "other", "statusd", "asset", "forecaster", "station_rm", "detector",
                                                    "replayer", "hog" };
const char *qs_sup_role_name(int role) { return role >= 0 && role < QS_ROLE_N ? ROLE_NAMES[role] : "?"; }

int qs_sup_id_ok(const char *s)
{
    size_t n = 0;
    for (; s[n]; n++) {
        char c = s[n];
        if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-')) return 0;
        if (n >= 64) return 0;
    }
    return n >= 1 && n <= 64;
}

static int name_ok(const char *s, int dots)     /* [A-Za-z0-9_-] (+ '.') {1,31} */
{
    size_t n = 0;
    for (; s[n]; n++) {
        char c = s[n];
        if (!(isalnum((unsigned char)c) || c == '_' || c == '-' || (dots && c == '.'))) return 0;
        if (n >= QS_SUP_NAME_MAX - 1) return 0;
    }
    return n >= 1;
}

static int parse_long(const char *v, long lo, long hi, long *out)
{
    if (!*v) return -1;
    char *end;
    errno = 0;
    long x = strtol(v, &end, 10);
    if (errno || *end || x < lo || x > hi) return -1;
    *out = x;
    return 0;
}

static void bcopy_str(char *dst, size_t cap, const char *src, size_t srcmax)   /* bounded, NUL-terminated */
{
    size_t n = 0;
    while (n + 1 < cap && n < srcmax && src[n]) { dst[n] = src[n]; n++; }
    dst[n] = 0;
}

uint64_t qs_sup_backoff_ns(int streak)
{
    uint64_t d = QS_SUP_BACKOFF_MIN_NS;
    for (int i = 1; i < streak && d < QS_SUP_BACKOFF_MAX_NS; i++) d *= 2;
    return d > QS_SUP_BACKOFF_MAX_NS ? QS_SUP_BACKOFF_MAX_NS : d;
}

unsigned qs_sup_drill_faults(const char *name)
{
    static const struct { const char *n; unsigned f; } t[] = {
        { "cpu_hog", QS_DF_HOG }, { "kill_forecaster", QS_DF_KILL_FC }, { "flatline_station", QS_DF_FLAT },
        { "kill_asset", QS_DF_KILL_AS }, { "all", QS_DF_ALL },
    };
    for (size_t i = 0; i < sizeof t / sizeof t[0]; i++) if (!strcmp(name, t[i].n)) return t[i].f;
    return 0;
}

int qs_sup_qsr_station(const void *hdr, size_t len, char out[QS_SUP_ST_MAX])
{
    const unsigned char *h = hdr;
    out[0] = 0;
    if (len < 20 || memcmp(h, "QSR1", 4) != 0) return -1;
    char net[9], sta[9];
    for (int part = 0; part < 2; part++) {
        const unsigned char *f = h + 4 + 8 * part;
        char *o = part ? sta : net;
        int n = 0, end = 0;
        for (int i = 0; i < 8; i++) {
            unsigned char c = f[i];
            if (c == 0) { end = 1; continue; }
            if (end || !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) return -1;   /* NUL padding only at the end */
            o[n++] = (char)c;
        }
        o[n] = 0;
        if (n == 0) return -1;
    }
    snprintf(out, QS_SUP_ST_MAX, "%s.%s", net, sta);
    return 0;
}

static int cmp_st(const void *a, const void *b) { return strcmp((const char *)a, (const char *)b); }
void qs_sup_sort_stations(char st[][QS_SUP_ST_MAX], int n) { if (n > 1) qsort(st, (size_t)n, QS_SUP_ST_MAX, cmp_st); }

/* ================================================================== procs.conf */
static int role_of(const char *v)
{
    for (int i = 0; i < QS_ROLE_N; i++) if (!strcmp(v, ROLE_NAMES[i])) return i;
    return -1;
}

static int conf_err(char *err, size_t ecap, int line, const char *fmt, ...) __attribute__((format(printf, 4, 5)));
static int conf_err(char *err, size_t ecap, int line, const char *fmt, ...)
{
    char m[128];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(m, sizeof m, fmt, ap);
    va_end(ap);
    if (ecap) snprintf(err, ecap, "line %d: %s", line, m);
    return -1;
}

/* checks the {tokens} of an args text for a role */
static const char *args_check(const char *args, int role)
{
    const char *p = args;
    int ntok = 0, n_U = 0, n_d = 0, want_val = 0;
    while (*p) {
        const char *e = strchr(p, ' ');
        size_t n = e ? (size_t)(e - p) : strlen(p);
        ntok++;
        /* S2 L4: getopt also reads grouped short options (-vd 4242, -vU1004) and a -U/-d whose value is
         * another option (-d -U): refuse both, so the parsers above cannot see a different uid */
        if (want_val && p[0] == '-') return "-U / -d value starts with '-'";
        want_val = 0;
        if (n >= 3 && p[0] == '-' && isalpha((unsigned char)p[1]) && isalpha((unsigned char)p[2]))
            return "grouped short options (-vd, -vU1004) could hide -U / -d: one option per token";
        if (n == 2 && (!strncmp(p, "-U", 2) || !strncmp(p, "-d", 2))) want_val = 1;
        /* run 4: -U (the uid a process drops to) and -d (a sender uid) only as a separate token, once,
         * so the supervisor, statusd (qs_sup_conf_assets), deploy-target.sh and the program's own option
         * parsing can never read different values */
        if (n > 2 && (!strncmp(p, "-U", 2) || !strncmp(p, "-d", 2)) && p[2] >= '0' && p[2] <= '9')
            return "-U / -d with an attached value (write -U 1011)";
        if (n == 2 && !strncmp(p, "-U", 2) && ++n_U > 1) return "-U given twice";
        if (n == 2 && !strncmp(p, "-d", 2) && ++n_d > 1) return "-d given twice";
        if (n && p[0] == '{') {
            if (n == 10 && !strncmp(p, "{stations}", n)) { if (role != QS_ROLE_STATION_RM && role != QS_ROLE_DETECTOR && role != QS_ROLE_FORECASTER) return "{stations} is for station_rm, detector and forecaster"; }
            else if (n == 7 && !strncmp(p, "{event}", n)) { if (role != QS_ROLE_REPLAYER) return "{event} is for the replayer"; }
            else if (n == 7 && !strncmp(p, "{limit}", n)) { if (role != QS_ROLE_REPLAYER) return "{limit} is for the replayer"; }
            else if (n == 7 && !strncmp(p, "{asset}", n)) { if (role != QS_ROLE_ASSET) return "{asset} is for assets"; }
            else if (n == 8 && !strncmp(p, "{corpus}", n)) { }
            else return "unknown {token} in args";
        }
        p += n;
        if (*p == ' ') p++;
    }
    if (ntok > QS_SUP_ARGV_MAX - QS_SUP_MAX_ST - 4) return "too many args";
    return NULL;
}

static int parse_proc(char *rest, qs_sup_proc_cfg_t *p, int line, char *err, size_t ecap)
{
    memset(p, 0, sizeof *p);
    p->role = -1;
    p->policy = QS_POL_FIFO;
    p->prio = -1;
    p->restart = -1;
    p->gid = -1;
    unsigned seen = 0;
    enum { F_NAME = 1, F_ROLE = 2, F_PATH = 4, F_POL = 8, F_PRIO = 16, F_UID = 32, F_GID = 64, F_RST = 128, F_OPT = 256,
           F_ASSET = 512 };
    char *s = rest;
    for (;;) {
        while (*s == ' ' || *s == '\t') s++;
        if (!*s) break;
        char *eq = strchr(s, '=');
        char *sp = s + strcspn(s, " \t");
        if (!eq || eq > sp) return conf_err(err, ecap, line, "expected field=value at '%.20s'", s);
        *eq = 0;
        const char *key = s;
        char *v = eq + 1;
        if (!strcmp(key, "args")) {                       /* the rest of the line, whitespace-normalised */
            char *o = p->args;
            size_t n = 0;
            int pend = 0;
            for (char *q = v; *q; q++) {
                if (*q == ' ' || *q == '\t') { pend = n > 0; continue; }
                if (n + 2 >= sizeof p->args) return conf_err(err, ecap, line, "args too long");
                if (pend) { o[n++] = ' '; pend = 0; }
                o[n++] = *q;
            }
            o[n] = 0;
            break;
        }
        if (*sp) { *sp = 0; s = sp + 1; } else s = sp;
        unsigned bit;
        long x;
        if (!strcmp(key, "name")) {
            bit = F_NAME;
            if (!name_ok(v, 1)) return conf_err(err, ecap, line, "bad name '%s' ([A-Za-z0-9_.-]{1,31})", v);
            snprintf(p->name, sizeof p->name, "%s", v);
        } else if (!strcmp(key, "role")) {
            bit = F_ROLE;
            if ((p->role = role_of(v)) < 0) return conf_err(err, ecap, line, "unknown role '%s'", v);
        } else if (!strcmp(key, "path")) {
            bit = F_PATH;
            if (v[0] != '/' || strlen(v) >= sizeof p->path) return conf_err(err, ecap, line, "path must be absolute (< 128 chars)");
            snprintf(p->path, sizeof p->path, "%s", v);
        } else if (!strcmp(key, "policy")) {
            bit = F_POL;
            if (!strcmp(v, "fifo")) p->policy = QS_POL_FIFO;
            else if (!strcmp(v, "rr")) p->policy = QS_POL_RR;
            else if (!strcmp(v, "other")) p->policy = QS_POL_OTHER;
            else return conf_err(err, ecap, line, "policy must be fifo, rr or other");
        } else if (!strcmp(key, "prio")) {
            bit = F_PRIO;
            if (parse_long(v, 1, 254, &x)) return conf_err(err, ecap, line, "prio must be 1..254");
            p->prio = (int)x;
        } else if (!strcmp(key, "uid")) {
            bit = F_UID;
            if (parse_long(v, 0, 65535, &x)) return conf_err(err, ecap, line, "uid must be 0..65535");
            p->uid = (int)x;
        } else if (!strcmp(key, "gid")) {
            bit = F_GID;
            if (parse_long(v, 0, 65535, &x)) return conf_err(err, ecap, line, "gid must be 0..65535");
            p->gid = (int)x;
        } else if (!strcmp(key, "restart")) {
            bit = F_RST;
            if (!strcmp(v, "always")) p->restart = 1;
            else if (!strcmp(v, "never")) p->restart = 0;
            else return conf_err(err, ecap, line, "restart must be always or never");
        } else if (!strcmp(key, "optional")) {
            bit = F_OPT;
            if (parse_long(v, 0, 1, &x)) return conf_err(err, ecap, line, "optional must be 0 or 1");
            p->optional = (int)x;
        } else if (!strcmp(key, "asset")) {
            bit = F_ASSET;
            if (!name_ok(v, 0)) return conf_err(err, ecap, line, "bad asset id '%s'", v);
            snprintf(p->asset, sizeof p->asset, "%s", v);
        } else return conf_err(err, ecap, line, "unknown field '%s'", key);
        if (seen & bit) return conf_err(err, ecap, line, "duplicate field '%s'", key);
        seen |= bit;
    }
    if (!(seen & F_NAME)) return conf_err(err, ecap, line, "name= missing");
    if (!(seen & F_ROLE)) return conf_err(err, ecap, line, "%s: role= missing", p->name);
    if (!(seen & F_PATH)) return conf_err(err, ecap, line, "%s: path= missing", p->name);
    if (!(seen & F_PRIO)) return conf_err(err, ecap, line, "%s: prio= missing", p->name);
    int once = p->role == QS_ROLE_REPLAYER || p->role == QS_ROLE_HOG;
    if (p->restart < 0) p->restart = once ? 0 : 1;
    else if (once && p->restart) return conf_err(err, ecap, line, "%s: a %s runs once (restart=never)", p->name, qs_sup_role_name(p->role));
    if (p->role == QS_ROLE_ASSET && !p->asset[0]) return conf_err(err, ecap, line, "%s: role asset needs asset=<id>", p->name);
    if (p->role != QS_ROLE_ASSET && p->asset[0]) return conf_err(err, ecap, line, "%s: asset= only for role asset", p->name);
    if (p->gid < 0) p->gid = p->uid;
    const char *why = args_check(p->args, p->role);
    if (why) return conf_err(err, ecap, line, "%s: %s", p->name, why);
    return 0;
}

int qs_sup_conf_parse(const char *text, qs_sup_conf_t *c, char *err, size_t ecap)
{
    memset(c, 0, sizeof *c);
    snprintf(c->corpus, sizeof c->corpus, "/data/quakestop/corpus");
    snprintf(c->drill_event, sizeof c->drill_event, "hero-ridgecrest-38457511");
    c->drill_duration_s = QS_DRILL_DURATION_S;
    int boot_set = 0, lines[QS_SUP_MAX_PROC], line = 0;
    if (ecap) err[0] = 0;
    const char *p = text;
    while (*p) {
        line++;
        const char *e = strchr(p, '\n');
        size_t n = e ? (size_t)(e - p) : strlen(p);
        char buf[512];
        if (n >= sizeof buf) return conf_err(err, ecap, line, "line too long");
        memcpy(buf, p, n);
        buf[n] = 0;
        p += n + (e ? 1 : 0);
        while (n && (buf[n - 1] == '\r' || buf[n - 1] == ' ' || buf[n - 1] == '\t')) buf[--n] = 0;
        char *s = buf;
        while (*s == ' ' || *s == '\t') s++;
        if (!*s || *s == '#') continue;
        if (!strncmp(s, "proc", 4) && (s[4] == ' ' || s[4] == '\t')) {
            if (c->n >= QS_SUP_MAX_PROC) return conf_err(err, ecap, line, "more than %d processes", QS_SUP_MAX_PROC);
            if (parse_proc(s + 5, &c->p[c->n], line, err, ecap)) return -1;
            for (int i = 0; i < c->n; i++) {
                if (!strcmp(c->p[i].name, c->p[c->n].name)) return conf_err(err, ecap, line, "duplicate name '%s'", c->p[i].name);
                int r = c->p[i].role;
                if (r == c->p[c->n].role && r != QS_ROLE_ASSET && r != QS_ROLE_OTHER)
                    return conf_err(err, ecap, line, "a second %s", qs_sup_role_name(r));
                if (r == QS_ROLE_ASSET && c->p[c->n].role == QS_ROLE_ASSET && !strcmp(c->p[i].asset, c->p[c->n].asset))
                    return conf_err(err, ecap, line, "asset %s twice", c->p[i].asset);
            }
            lines[c->n++] = line;
            continue;
        }
        char *eq = strchr(s, '=');
        if (!eq) return conf_err(err, ecap, line, "expected key=value or proc ...");
        *eq = 0;
        char *k = s, *v = eq + 1;
        size_t kl = strlen(k);
        while (kl && (k[kl - 1] == ' ' || k[kl - 1] == '\t')) k[--kl] = 0;
        while (*v == ' ' || *v == '\t') v++;
        long x;
        if (!strcmp(k, "corpus")) {
            if (v[0] != '/' || strlen(v) >= sizeof c->corpus || strchr(v, ' ')) return conf_err(err, ecap, line, "corpus must be an absolute path");
            snprintf(c->corpus, sizeof c->corpus, "%s", v);
        } else if (!strcmp(k, "boot_event")) {
            if (!strcmp(v, "none")) c->boot_event[0] = 0;
            else if (!qs_sup_id_ok(v)) return conf_err(err, ecap, line, "bad boot_event (an event id or none)");
            else snprintf(c->boot_event, sizeof c->boot_event, "%s", v);
            boot_set = 1;
        } else if (!strcmp(k, "drill_event")) {
            if (!qs_sup_id_ok(v)) return conf_err(err, ecap, line, "bad drill_event ([a-z0-9_-]{1,64})");
            snprintf(c->drill_event, sizeof c->drill_event, "%s", v);
        } else if (!strcmp(k, "drill_asset")) {
            if (!name_ok(v, 0)) return conf_err(err, ecap, line, "bad drill_asset");
            snprintf(c->drill_asset, sizeof c->drill_asset, "%s", v);
        } else if (!strcmp(k, "drill_duration_s")) {
            if (parse_long(v, QS_DRILL_DURATION_MIN_S, 600, &x))
                return conf_err(err, ecap, line, "drill_duration_s must be %u..600", QS_DRILL_DURATION_MIN_S);
            c->drill_duration_s = (uint32_t)x;
        } else return conf_err(err, ecap, line, "unknown key '%s'", k);
    }
    if (!boot_set) snprintf(c->boot_event, sizeof c->boot_event, "%s", c->drill_event);
    if (c->drill_asset[0]) {
        int found = 0;
        for (int i = 0; i < c->n; i++) if (c->p[i].role == QS_ROLE_ASSET && !strcmp(c->p[i].asset, c->drill_asset)) found = 1;
        if (!found) return conf_err(err, ecap, line, "drill_asset %s is not an asset entry", c->drill_asset);
    }
    (void)lines;
    return 0;
}

int qs_sup_conf_assets(const qs_sup_conf_t *c, const char **ids, long *uids, int max)
{
    /* the parser (args_check) has refused attached or repeated -U already: the first -U is the only one */
    int n = 0;
    for (int i = 0; i < c->n && n < max; i++) {
        if (c->p[i].role != QS_ROLE_ASSET) continue;
        long u = -1;
        const char *a = c->p[i].args;                /* tokens separated by one space (the parser's form) */
        while (*a) {
            size_t tl = strcspn(a, " ");
            if (tl == 2 && !strncmp(a, "-U", 2)) {
                const char *v = a + tl + (a[tl] == ' ' ? 1 : 0);
                char *end;
                long x = strtol(v, &end, 10);
                if (end != v && (*end == ' ' || *end == 0) && x > 0) u = x;
                break;
            }
            a += tl;
            while (*a == ' ') a++;
        }
        ids[n] = c->p[i].asset;
        uids[n] = u;
        n++;
    }
    return n;
}

int qs_sup_conf_find_role(const qs_sup_conf_t *c, int role)
{
    for (int i = 0; i < c->n; i++) if (c->p[i].role == role) return i;
    return -1;
}

/* ================================================================== argv */
int qs_sup_argv(const qs_sup_proc_cfg_t *p, const qs_sup_subst_t *s, char *buf, size_t cap, char *argv[], int max)
{
    size_t used = 0;
    int argc = 0;
#define PUT(str) do { const char *x_ = (str); size_t l_ = strlen(x_); \
        if (argc + 2 > max || used + l_ + 1 > cap) return -1; \
        memcpy(buf + used, x_, l_ + 1); argv[argc++] = buf + used; used += l_ + 1; } while (0)
    PUT(p->path);
    const char *a = p->args;
    while (*a) {
        const char *e = strchr(a, ' ');
        size_t n = e ? (size_t)(e - a) : strlen(a);
        char tok[QS_SUP_ARGTXT_MAX];
        memcpy(tok, a, n);
        tok[n] = 0;
        a += n;
        if (*a == ' ') a++;
        if (!strcmp(tok, "{stations}")) { for (int i = 0; s && i < s->n_st; i++) PUT(s->st[i]); }
        else if (!strcmp(tok, "{event}")) PUT(s && s->event ? s->event : "");
        else if (!strcmp(tok, "{corpus}")) PUT(s && s->corpus ? s->corpus : "");
        else if (!strcmp(tok, "{asset}")) PUT(p->asset);
        else if (!strcmp(tok, "{limit}")) {
            if (s && s->limit_s) {
                char num[16];
                snprintf(num, sizeof num, "%u", (unsigned)s->limit_s);
                PUT("--duration");
                PUT(num);
            }
        } else PUT(tok);
    }
#undef PUT
    argv[argc] = NULL;
    return argc;
}

/* ================================================================== run records */
void qs_sup_rec_init(qs_sup_rec_t *r, const char *event, const char (*st)[QS_SUP_ST_MAX], int n_st, uint64_t wall)
{
    memset(r, 0, sizeof *r);
    snprintf(r->event, sizeof r->event, "%s", event ? event : "");
    r->t_start_wall = wall;
    if (n_st > QS_SUP_MAX_ST) n_st = QS_SUP_MAX_ST;
    for (int i = 0; i < n_st && st; i++) snprintf(r->st[i], QS_SUP_ST_MAX, "%s", st[i]);
    r->n_st = n_st < 0 ? 0 : n_st;
}

int qs_sup_rec_status(qs_sup_rec_t *r, const void *msg, size_t len)
{
    uint16_t type;
    if (len < sizeof type) return 0;
    memcpy(&type, msg, sizeof type);
    switch (type) {
    case QS_ST_REPLAY: {
        qs_replay_status_t m;
        if (len < sizeof m) return 0;
        memcpy(&m, msg, sizeof m);
        if (m.source == QS_REPLAY_SRC_SUPERVISOR) return 0;   /* our own prep-failure end, echoed back */
        char id[sizeof m.corpus_id + 1];
        bcopy_str(id, sizeof id, m.corpus_id, sizeof m.corpus_id);
        if (strcmp(id, r->event)) return 0;
        if (m.phase == QS_REPLAY_START) { r->started = 1; r->t0_ns = m.t0_ns; }
        else if (m.phase == QS_REPLAY_END) r->ended = 1;
        else if (m.phase == QS_REPLAY_ABORT) { r->ended = 1; r->aborted = 1; }
        return 1;
    }
    case QS_ST_DECISION: {
        qs_decision_status_t m;
        if (len < sizeof m || !r->started) return 0;
        memcpy(&m, msg, sizeof m);
        r->n_dec++;
        if (m.level > r->max_level) {
            r->max_level = m.level;
            r->dec_t_ns = m.t_ns;
            r->dec_event_ns = m.event_ns;
            r->dec_seq = m.event_seq;
        }
        return 1;
    }
    case QS_ST_TRIGGER: {
        qs_trigger_status_t m;
        if (len < sizeof m || !r->started) return 0;
        memcpy(&m, msg, sizeof m);
        if (r->n_tr < QS_SUP_MAX_TR) r->tr[r->n_tr++] = (qs_sup_trrec_t){ m.source, m.event_seq, m.t_ns };
        return 1;
    }
    case QS_ST_ASSET: {
        qs_status_t m;
        if (len < sizeof m) return 0;
        memcpy(&m, msg, sizeof m);
        char id[QS_ASSET_ID_MAX];
        bcopy_str(id, sizeof id, m.u.asset.id, sizeof m.u.asset.id);
        if (!id[0]) return 0;
        qs_sup_asrec_t *a = NULL;
        for (int i = 0; i < r->n_as; i++) if (!strcmp(r->as[i].id, id)) a = &r->as[i];
        if (!a) {
            if (r->n_as >= QS_SUP_MAX_AS) return 0;
            a = &r->as[r->n_as++];
            memset(a, 0, sizeof *a);
            snprintf(a->id, sizeof a->id, "%s", id);
        }
        a->kind = m.u.asset.kind;
        a->state = m.u.asset.state;
        a->level = m.u.asset.level;
        a->cmd_level = m.u.asset.cmd_level;
        a->wd = m.u.asset.wd;
        a->t_cmd_ns = m.u.asset.t_cmd_ns;
        a->t_safe_ns = m.u.asset.t_safe_ns;
        a->t_ns = m.t_ns;
        return 1;
    }
    }
    return 0;
}

int qs_sup_rec_offsets(const qs_sup_rec_t *r, uint64_t *first_rel, uint64_t *dec_rel, int *second_st)
{
    if (r->max_level <= 0 || !r->t0_ns || r->dec_t_ns < r->t0_ns) return -1;
    uint64_t first = r->dec_event_ns;
    int first_st = -1;
    for (int i = 0; i < r->n_tr; i++)
        if (r->tr[i].seq == r->dec_seq && (first_st < 0 || r->tr[i].t_ns < first)) { first = r->tr[i].t_ns; first_st = r->tr[i].st; }
    if (first < r->t0_ns) first = r->t0_ns;
    int second = -1;
    uint64_t t2 = 0;
    for (int i = 0; i < r->n_tr; i++)
        if (r->tr[i].seq == r->dec_seq && (int)r->tr[i].st != first_st && (second < 0 || r->tr[i].t_ns < t2)) {
            second = r->tr[i].st;
            t2 = r->tr[i].t_ns;
        }
    *first_rel = first - r->t0_ns;
    *dec_rel = r->dec_t_ns - r->t0_ns;
    *second_st = second;
    return 0;
}

int64_t qs_sup_rec_latency(const qs_sup_rec_t *r) { return (int64_t)(r->dec_t_ns - r->dec_event_ns); }

static const qs_sup_asrec_t *rec_asset(const qs_sup_rec_t *r, const char *id)
{
    for (int i = 0; i < r->n_as; i++) if (!strcmp(r->as[i].id, id)) return &r->as[i];
    return NULL;
}

static int asset_safe(const qs_sup_rec_t *r, const char *id)
{
    const qs_sup_asrec_t *a = rec_asset(r, id);
    return a && a->state == QS_AS_SAFE && a->t_safe_ns && a->t_safe_ns >= r->t_start_wall;
}

/* ================================================================== drill evaluation */
static void cat(char *d, size_t cap, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void cat(char *d, size_t cap, const char *fmt, ...)
{
    size_t l = strlen(d);
    if (l + 1 >= cap) return;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(d + l, cap - l, fmt, ap);
    va_end(ap);
}

uint64_t qs_sup_drill_need_ns(unsigned faults, uint64_t first_rel, uint64_t dec_rel)
{
    uint64_t last = dec_rel;
    uint64_t lead = first_rel > QS_DRILL_FAULT_LEAD_NS ? first_rel - QS_DRILL_FAULT_LEAD_NS : 0;
    if ((faults & (QS_DF_HOG | QS_DF_FLAT)) && lead > last) last = lead;
    if ((faults & QS_DF_KILL_FC) && first_rel + QS_DRILL_KILL_FC_NS > last) last = first_rel + QS_DRILL_KILL_FC_NS;
    if ((faults & QS_DF_KILL_AS) && dec_rel + QS_DRILL_KILL_AS_NS > last) last = dec_rel + QS_DRILL_KILL_AS_NS;
    return last + QS_DRILL_MARGIN_NS;
}

int qs_sup_drill_eval(const qs_sup_rec_t *base, const qs_sup_rec_t *run, const char (*assets)[QS_SUP_NAME_MAX],
                      int n_assets, const qs_sup_killed_t *k, int nk, const char *note, char *detail, size_t cap)
{
    char reason[80] = "";
    int64_t dt = qs_sup_rec_latency(run) - qs_sup_rec_latency(base);
    int n_safe = 0;
    const char *unsafe = NULL;
    for (int i = 0; i < n_assets; i++) {
        if (asset_safe(run, assets[i])) n_safe++;
        else if (!unsafe) unsafe = assets[i];
    }
    if (note && note[0]) snprintf(reason, sizeof reason, "%s", note);
    else if (run->aborted) snprintf(reason, sizeof reason, "replay aborted");
    else if (base->max_level <= 0) snprintf(reason, sizeof reason, "baseline: no decision");
    else if (run->max_level <= 0) snprintf(reason, sizeof reason, "no decision");
    else if (base->max_level < 2) snprintf(reason, sizeof reason, "baseline not a stop (level %d)", base->max_level);
    else if (run->max_level != base->max_level)
        snprintf(reason, sizeof reason, "level %d != baseline %d", run->max_level, base->max_level);
    else if (dt > QS_DRILL_DT_MAX_NS || dt < -QS_DRILL_DT_MAX_NS)
        snprintf(reason, sizeof reason, "dt > %d ms", (int)(QS_DRILL_DT_MAX_NS / 1000000));
    else if (unsafe) snprintf(reason, sizeof reason, "%s not safe", unsafe);
    else {
        for (int i = 0; i < nk; i++)
            if (k[i].restarts_after <= k[i].restarts_before || !k[i].running) {
                snprintf(reason, sizeof reason, "%s not restarted", k[i].name);
                break;
            }
    }
    if (!cap) return reason[0] ? QS_DRILL_FAIL : QS_DRILL_PASS;
    detail[0] = 0;
    /* the numbers first: a short status field cuts only the reason */
    if (run->max_level > 0 && base->max_level > 0)
        cat(detail, cap, "level %d=%d, dt %+.1f ms, %d/%d safe", run->max_level, base->max_level, (double)dt / 1e6, n_safe,
            n_assets);
    else cat(detail, cap, "level %d=%d, %d/%d safe", run->max_level, base->max_level, n_safe, n_assets);
    for (int i = 0; i < nk; i++)
        cat(detail, cap, "%s%s=%u", i ? " " : ", rst ", k[i].name,
            (unsigned)(k[i].restarts_after > k[i].restarts_before ? k[i].restarts_after - k[i].restarts_before : 0));
    if (reason[0]) cat(detail, cap, "; %s", reason);
    for (char *p = detail; *p; p++) if (*p < 0x20 || *p > 0x7e) *p = '?';
    return reason[0] ? QS_DRILL_FAIL : QS_DRILL_PASS;
}

/* ================================================================== the supervisor */
static void slog(qs_sup_t *s, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
static void slog(qs_sup_t *s, const char *fmt, ...)
{
    char line[240];
    int n = snprintf(line, sizeof line, "supervisor: ");
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line + n, sizeof line - (size_t)n, fmt, ap);
    va_end(ap);
    if (s->ops->log) s->ops->log(s->ctx, line);
}

static void set_time(qs_sup_t *s, uint64_t mono, uint64_t wall) { s->now = mono; s->wall = wall; }

static void report(qs_sup_t *s, int i)
{
    const qs_sup_proc_cfg_t *c = &s->cfg.p[i];
    const qs_sup_ps_t *p = &s->ps[i];
    qs_process_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_PROCESS;
    m.source = (uint16_t)i;
    m.pid = (uint32_t)(p->pid > 0 ? p->pid : 0);
    m.t_ns = s->wall;
    m.restarts = p->restarts;
    m.prio = (int16_t)c->prio;
    m.policy = (uint8_t)c->policy;
    m.state = (uint8_t)p->state;
    snprintf(m.name, sizeof m.name, "%s", c->name);
    m.last_restart_ns = p->last_restart_wall;
    m.backoff_ms = (p->state == QS_PROC_RESTARTING || p->state == QS_PROC_BACKOFF) ? (uint32_t)(p->backoff_ns / 1000000ull) : 0;
    m.flags = (p->storm ? QS_PROC_F_STORM : 0) | (c->optional ? QS_PROC_F_OPTIONAL : 0) | (p->missing ? QS_PROC_F_MISSING : 0);
    if (s->ops->process_status) s->ops->process_status(s->ctx, &m);
}

static int role_idx(const qs_sup_t *s, int role) { return qs_sup_conf_find_role(&s->cfg, role); }

static int drill_asset_idx(const qs_sup_t *s)
{
    if (!s->cfg.drill_asset[0]) return -1;
    for (int i = 0; i < s->cfg.n; i++)
        if (s->cfg.p[i].role == QS_ROLE_ASSET && !strcmp(s->cfg.p[i].asset, s->cfg.drill_asset)) return i;
    return -1;
}

static void proc_died(qs_sup_t *s, int i, int signaled, int code);

/* Spawn entry i with the current substitutions. 0 started; -1 failed (handled: backoff / missing). */
static int spawn_proc(qs_sup_t *s, int i)
{
    qs_sup_proc_cfg_t *c = &s->cfg.p[i];
    qs_sup_ps_t *p = &s->ps[i];
    qs_sup_subst_t sub = { (const char (*)[QS_SUP_ST_MAX])s->st, s->n_st, s->cur_event, s->cfg.corpus,
                           c->role == QS_ROLE_REPLAYER ? s->cur_limit : 0 };
    char buf[QS_SUP_ARGBUF_MAX], *argv[QS_SUP_ARGV_MAX];
    int argc = qs_sup_argv(c, &sub, buf, sizeof buf, argv, QS_SUP_ARGV_MAX);
    p->want = 1;
    int pid = argc < 0 ? -E2BIG : s->ops->spawn(s->ctx, c, argv);
    if (pid > 0) {
        p->pid = pid;
        p->alive = 1;
        p->stopping = p->killed = 0;
        p->started = 1;
        p->missing = 0;
        p->t_start = s->now;
        p->state = QS_PROC_RUNNING;
        p->respawn = 0;
        p->backoff_ns = 0;
        p->last_alive = 0;                 /* the stall watch counts from the spawn */
        p->alive_bits = 0;
        p->stalled_since = 0;
        slog(s, "spawn name=%s pid=%d prio=%d policy=%s uid=%d restarts=%u", c->name, pid, c->prio,
             c->policy == QS_POL_FIFO ? "fifo" : c->policy == QS_POL_RR ? "rr" : "other", c->uid, (unsigned)p->restarts);
        report(s, i);
        return 0;
    }
    if (pid == -ENOENT && c->optional) {
        p->missing = 1;
        p->want = 0;
        p->alive = 0;
        p->state = QS_PROC_DEAD;
        slog(s, "optional name=%s not installed (%s): not started", c->name, c->path);
        report(s, i);
        return -1;
    }
    slog(s, "spawn failed name=%s err=%d (%s)", c->name, -pid, argc < 0 ? "argv too long" : strerror(-pid));
    p->alive = 0;
    p->t_start = s->now;
    proc_died(s, i, 0, 127);
    return -1;
}

static void stop_proc(qs_sup_t *s, int i)
{
    qs_sup_ps_t *p = &s->ps[i];
    p->want = 0;
    if (!p->alive) {                       /* cancels a pending backoff restart */
        int st = p->respawn && !s->shutting_down ? QS_PROC_RESTARTING : QS_PROC_DEAD;
        if ((p->state == QS_PROC_RESTARTING || p->state == QS_PROC_BACKOFF) && p->state != st) { p->state = st; report(s, i); }
        return;
    }
    if (p->stopping) return;
    p->stopping = 1;
    p->killed = 0;
    p->t_stop = s->now;
    s->ops->kill(s->ctx, p->pid, SIGTERM);
    slog(s, "stop name=%s pid=%d (SIGTERM)", s->cfg.p[i].name, p->pid);
}

/* The forecaster with {stations} in its args follows the runs like the detector (stopped with it,
 * started right after it with the same list): the TRIGGER pulse's station index is the detector's
 * order, so both must read the same list. Without {stations} it is a plain boot process. */
static int fc_follows(const qs_sup_t *s)
{
    int i = role_idx(s, QS_ROLE_FORECASTER);
    return i >= 0 && strstr(s->cfg.p[i].args, "{stations}") != NULL ? i : -1;
}

static void storm_update(qs_sup_t *s, int i)
{
    qs_sup_ps_t *p = &s->ps[i];
    int n = 0;
    for (int k = 0; k < p->hist_n; k++) if (s->now - p->hist[k] <= QS_SUP_STORM_WINDOW_NS) n++;
    if (n >= QS_SUP_STORM_N && !p->storm) {
        p->storm = 1;
        slog(s, "restart_storm name=%s restarts_30s=%d restarts=%u backoff_ms=%u", s->cfg.p[i].name, n,
             (unsigned)p->restarts, (unsigned)(p->backoff_ns / 1000000ull));
    }
}

/* a death the supervisor did not ask for restarts with backoff; everything else ends dead */
static void proc_died(qs_sup_t *s, int i, int signaled, int code)
{
    qs_sup_proc_cfg_t *c = &s->cfg.p[i];
    qs_sup_ps_t *p = &s->ps[i];
    p->alive = 0;
    p->last_sig = signaled;
    p->last_code = code;
    if (c->role == QS_ROLE_HOG && s->run.active && !s->run.hog_exit_wall) {
        s->run.hog_exit_wall = s->wall;
        s->run.hog_exit_sig = signaled;
        s->run.hog_exit_code = code;
    }
    if (p->stopping) {
        p->stopping = p->killed = 0;
        p->state = p->respawn && !s->shutting_down ? QS_PROC_RESTARTING : QS_PROC_DEAD;
        slog(s, "stopped name=%s pid=%d %s=%d", c->name, p->pid, signaled ? "signal" : "exit", code);
        report(s, i);
        return;
    }
    if (s->shutting_down || !p->want || !c->restart) {
        p->want = 0;
        p->respawn = 0;
        p->state = QS_PROC_DEAD;
        slog(s, "exit name=%s pid=%d %s=%d", c->name, p->pid, signaled ? "signal" : "exit", code);
        report(s, i);
        return;
    }
    if (s->now - p->t_start >= QS_SUP_STABLE_NS) p->streak = 0;
    p->streak++;
    p->backoff_ns = qs_sup_backoff_ns(p->streak);
    p->t_due = s->now + p->backoff_ns;
    p->state = p->streak == 1 ? QS_PROC_RESTARTING : QS_PROC_BACKOFF;
    slog(s, "died name=%s pid=%d %s=%d up_ms=%llu restart_in_ms=%llu streak=%d", c->name, p->pid,
         signaled ? "signal" : "exit", code, (unsigned long long)((s->now - p->t_start) / 1000000ull),
         (unsigned long long)(p->backoff_ns / 1000000ull), p->streak);
    report(s, i);
}

static void procs_tick(qs_sup_t *s)
{
    for (int i = 0; i < s->cfg.n; i++) {
        qs_sup_ps_t *p = &s->ps[i];
        if (p->alive && p->stopping && !p->killed && s->now - p->t_stop >= QS_SUP_STOP_GRACE_NS) {
            p->killed = 1;
            s->ops->kill(s->ctx, p->pid, SIGKILL);
            slog(s, "stop name=%s pid=%d did not exit: SIGKILL", s->cfg.p[i].name, p->pid);
        }
        if (!p->alive && p->want && !s->shutting_down && (p->state == QS_PROC_RESTARTING || p->state == QS_PROC_BACKOFF) &&
            s->now >= p->t_due) {
            p->restarts++;
            p->last_restart_wall = s->wall;
            p->hist[p->hist_next] = s->now;
            p->hist_next = (p->hist_next + 1) % QS_SUP_STORM_N;
            if (p->hist_n < QS_SUP_STORM_N) p->hist_n++;
            storm_update(s, i);
            spawn_proc(s, i);
        }
        if (p->alive && (p->storm || p->streak) && s->now - p->t_start >= QS_SUP_STABLE_NS) {
            int was = p->storm;
            p->storm = 0;
            p->streak = 0;
            if (was) { slog(s, "restart_storm cleared name=%s (up 10 s)", s->cfg.p[i].name); report(s, i); }
        }
    }
}

/* Stalled assets (M4, N3): see qs_sup_on_alive in sup_core.h. */
static void stall_tick(qs_sup_t *s)
{
    if (s->shutting_down) return;
    for (int i = 0; i < s->cfg.n; i++) {
        if (s->cfg.p[i].role != QS_ROLE_ASSET) continue;
        qs_sup_ps_t *p = &s->ps[i];
        if (!p->alive || p->stopping) continue;
        if (p->state == QS_PROC_STALLED) {
            int busy = (p->alive_bits & (QS_ALIVE_LEVEL_MASK | QS_ALIVE_EVENT)) != 0;
            if (busy) continue;              /* an event on or a level latched: marked, never killed */
            if (s->now - p->stalled_since >= QS_SUP_STALL_KILL_NS && !p->killed) {
                p->killed = 1;              /* not `stopping`: its death is a crash, restarted with backoff */
                s->ops->kill(s->ctx, p->pid, SIGKILL);
                slog(s, "stalled name=%s pid=%d still silent after %llu ms: SIGKILL, restart", s->cfg.p[i].name, p->pid,
                     (unsigned long long)(QS_SUP_STALL_KILL_NS / 1000000ull));
            }
            continue;
        }
        if (p->state != QS_PROC_RUNNING) continue;
        uint64_t since = p->last_alive > p->t_start ? p->last_alive : p->t_start;
        uint64_t limit = p->last_alive > p->t_start ? QS_SUP_STALL_NS : QS_SUP_STALL_NS + QS_SUP_STALL_START_NS;
        if (s->now - since < limit) continue;
        p->state = QS_PROC_STALLED;
        p->stalled_since = s->now;
        int busy = (p->alive_bits & (QS_ALIVE_LEVEL_MASK | QS_ALIVE_EVENT)) != 0;
        if (busy)
            slog(s, "stalled name=%s pid=%d silent_ms=%llu (no QS_PC_ALIVE); its last pulse said level %u%s: marked, not killed",
                 s->cfg.p[i].name, p->pid, (unsigned long long)((s->now - since) / 1000000ull),
                 p->alive_bits & QS_ALIVE_LEVEL_MASK, (p->alive_bits & QS_ALIVE_EVENT) ? ", event on" : "");
        else
            slog(s, "stalled name=%s pid=%d silent_ms=%llu (no QS_PC_ALIVE): SIGKILL in %llu ms unless it pulses",
                 s->cfg.p[i].name, p->pid, (unsigned long long)((s->now - since) / 1000000ull),
                 (unsigned long long)(QS_SUP_STALL_KILL_NS / 1000000ull));
        report(s, i);
    }
}

static void shutdown_step(qs_sup_t *s)
{
    if (!s->shutting_down) return;
    for (int i = s->cfg.n - 1; i >= 0; i--) {
        qs_sup_ps_t *p = &s->ps[i];
        if (!p->alive) continue;
        if (!p->stopping) stop_proc(s, i);
        return;                                     /* one at a time, in reverse table order */
    }
}

/* ---------------------------------------------------------------- drills (forward) */
static void drill_end(qs_sup_t *s, int result, const char *detail);
static void run_done(qs_sup_t *s);

/* ---------------------------------------------------------------- replay runs */
static void run_start(qs_sup_t *s, const char *event, char st[][QS_SUP_ST_MAX], int n_st, int drill, unsigned faults,
                      uint32_t limit_s, int no_replay)
{
    qs_sup_run_t *r = &s->run;
    memset(r, 0, sizeof *r);
    r->active = 1;
    r->drill = drill;
    r->faults = faults;
    r->limit_s = limit_s;
    r->no_replay = no_replay;
    r->flat_st = -1;
    qs_sup_rec_init(&r->rec, event, (const char (*)[QS_SUP_ST_MAX])st, n_st, s->wall);
    r->rec.faulted = faults != 0;
    r->phase = QS_RP_STOP_OLD;
    r->t_phase = s->now;
    slog(s, "run start event=%s stations=%d drill=%d faults=0x%x limit_s=%u%s", event, n_st, drill, faults,
         (unsigned)limit_s, no_replay ? " (stations only)" : "");
}

static void enter(qs_sup_t *s, int phase)
{
    qs_sup_run_t *r = &s->run;
    r->phase = phase;
    r->t_phase = s->now;
    int i;
    switch (phase) {
    case QS_RP_START_RM:
        s->n_st = r->rec.n_st;
        memcpy(s->st, r->rec.st, sizeof s->st);
        snprintf(s->cur_event, sizeof s->cur_event, "%s", r->rec.event);
        s->cur_limit = r->limit_s;
        if ((i = role_idx(s, QS_ROLE_STATION_RM)) >= 0 && !s->ps[i].alive) spawn_proc(s, i);
        break;
    case QS_RP_START_DET:
        r->t_det_wall = s->wall;
        if ((i = role_idx(s, QS_ROLE_DETECTOR)) >= 0 && !s->ps[i].alive) spawn_proc(s, i);
        if ((i = fc_follows(s)) >= 0 && !s->ps[i].alive) spawn_proc(s, i);
        break;
    case QS_RP_RESET:
        r->resets = 1;
        slog(s, "reset assets (%d reached)", s->ops->reset_assets(s->ctx, (const char (*)[QS_SUP_NAME_MAX])s->assets, s->n_assets));
        break;
    case QS_RP_REPLAY:
        if (r->abort || r->no_replay) { run_done(s); return; }
        i = role_idx(s, QS_ROLE_REPLAYER);
        if (i < 0 || spawn_proc(s, i) != 0) {
            snprintf(r->note, sizeof r->note, "replayer did not start");
            r->rec.aborted = 1;
            run_done(s);
            return;
        }
        r->replayer_pid = s->ps[i].pid;
        r->t_spawn_wall = s->wall;
        r->phase = QS_RP_RUNNING;
        break;
    case QS_RP_SETTLE:
        r->t_exit = s->now;
        break;
    }
}

static int alive_role(const qs_sup_t *s, int role)
{
    int i = role_idx(s, role);
    return i >= 0 && s->ps[i].alive;
}

static void clear_flat(qs_sup_t *s)
{
    qs_sup_run_t *r = &s->run;
    if (r->flat_done && !r->flat_cleared && r->flat_st >= 0) {
        r->flat_cleared = 1;
        s->ops->inject(s->ctx, s->drill.base.st[r->flat_st], QS_INJ_CLEAR);
        slog(s, "drill flatline cleared station=%s", s->drill.base.st[r->flat_st]);
    }
}

static void run_note(qs_sup_run_t *r, const char *n) { if (!r->note[0]) snprintf(r->note, sizeof r->note, "%s", n); }

static void faults_tick(qs_sup_t *s)
{
    qs_sup_run_t *r = &s->run;
    if (!r->faults || r->abort || !r->rec.t0_ns) return;
    uint64_t t0 = r->rec.t0_ns;
    uint64_t lead = r->first_rel > QS_DRILL_FAULT_LEAD_NS ? r->first_rel - QS_DRILL_FAULT_LEAD_NS : 0;
    if ((r->faults & QS_DF_HOG) && !(r->f_done & QS_DF_HOG) && s->wall >= t0 + lead) {
        r->f_done |= QS_DF_HOG;
        int i = role_idx(s, QS_ROLE_HOG);
        if (i < 0) run_note(r, "no qs_hog configured");
        else if (spawn_proc(s, i) != 0) run_note(r, "qs_hog did not start");
        else {
            r->f_applied |= QS_DF_HOG;
            r->hog_spawn_wall = s->wall;
            r->hog_exit_wall = 0;
            slog(s, "drill fault cpu_hog pid=%d prio=%d", s->ps[i].pid, s->cfg.p[i].prio);
        }
    }
    if ((r->faults & QS_DF_FLAT) && !(r->f_done & QS_DF_FLAT) && s->wall >= t0 + lead) {
        r->f_done |= QS_DF_FLAT;
        if (r->flat_st < 0) run_note(r, "baseline has no second trigger");
        else if (s->ops->inject(s->ctx, s->drill.base.st[r->flat_st], QS_INJ_FLATLINE) != 0) run_note(r, "flatline inject failed");
        else {
            r->flat_done = 1;
            r->f_applied |= QS_DF_FLAT;
            slog(s, "drill fault flatline_station station=%s (second trigger of the baseline)", s->drill.base.st[r->flat_st]);
        }
    }
    if ((r->faults & QS_DF_KILL_FC) && !(r->f_done & QS_DF_KILL_FC) && s->wall >= t0 + r->first_rel + QS_DRILL_KILL_FC_NS) {
        r->f_done |= QS_DF_KILL_FC;
        int i = role_idx(s, QS_ROLE_FORECASTER);
        if (i < 0 || !s->ps[i].alive) run_note(r, "no forecaster");
        else {
            r->rst0_fc = s->ps[i].restarts;
            r->killed_fc = 1;
            r->f_applied |= QS_DF_KILL_FC;
            s->ops->kill(s->ctx, s->ps[i].pid, SIGKILL);
            slog(s, "drill fault kill_forecaster pid=%d (SIGKILL)", s->ps[i].pid);
        }
    }
    if ((r->faults & QS_DF_KILL_AS) && !(r->f_done & QS_DF_KILL_AS) && s->wall >= t0 + r->dec_rel + QS_DRILL_KILL_AS_NS) {
        r->f_done |= QS_DF_KILL_AS;
        int i = drill_asset_idx(s);
        if (i < 0) run_note(r, "no drill_asset configured");
        else if (!s->ps[i].alive) run_note(r, "drill asset not running");
        else {
            const qs_sup_asrec_t *a = rec_asset(&r->rec, s->cfg.drill_asset);
            r->rst0_as = s->ps[i].restarts;
            r->killed_as = 1;
            r->f_applied |= QS_DF_KILL_AS;
            s->ops->kill(s->ctx, s->ps[i].pid, SIGKILL);
            slog(s, "drill fault kill_asset name=%s pid=%d (SIGKILL) state=%d braking=%d", s->cfg.p[i].name, s->ps[i].pid,
                 a ? a->state : -1, a && a->state == QS_AS_COMMANDED);
        }
    }
}

static int killed_back(const qs_sup_t *s)
{
    const qs_sup_run_t *r = &s->run;
    int i;
    if (r->killed_fc && (i = role_idx(s, QS_ROLE_FORECASTER)) >= 0 && (!s->ps[i].alive || s->ps[i].restarts <= r->rst0_fc)) return 0;
    if (r->killed_as && (i = drill_asset_idx(s)) >= 0 && (!s->ps[i].alive || s->ps[i].restarts <= r->rst0_as)) return 0;
    return 1;
}

static int all_safe(const qs_sup_t *s)
{
    for (int i = 0; i < s->n_assets; i++) if (!asset_safe(&s->run.rec, s->assets[i])) return 0;
    return 1;
}

/* every asset has reported, at least QS_SUP_HB_FRESH_NS after the new detector's spawn, a status
 * with its watchdog clear: the detector's heartbeats reach it. The watchdog flag, not the state: an
 * asset latched in its safe state (stopped, parked, held) shows that state even with no heartbeats.
 * 1 fed; 0 and, if why, "asset <id> silent" (no fresh status) or "asset <id> watchdog tripped"
 * (the id cut to 16 chars, so the reason fits the run note). */
static int assets_fed(const qs_sup_t *s, char *why, size_t cap)
{
    const qs_sup_run_t *r = &s->run;
    for (int i = 0; i < s->n_assets; i++) {
        const qs_sup_asrec_t *a = rec_asset(&r->rec, s->assets[i]);
        int silent = !a || a->t_ns < r->t_det_wall + QS_SUP_HB_FRESH_NS;
        if (silent || a->wd || a->state == QS_AS_DEGRADED) {
            if (why) snprintf(why, cap, "asset %.16s %s", s->assets[i], silent ? "silent" : "watchdog tripped");
            return 0;
        }
    }
    return 1;
}

/* the run cannot go on: no replay; the reason is logged and, for a drill, its end detail */
static void run_fail(qs_sup_t *s, const char *why)
{
    qs_sup_run_t *r = &s->run;
    run_note(r, why);
    r->failed = 1;
    r->rec.aborted = 1;
    run_done(s);
}

static void run_step(qs_sup_t *s)
{
    qs_sup_run_t *r = &s->run;
    for (int guard = 0; r->active && guard < 8; guard++) {
        int ph = r->phase;
        switch (ph) {
        case QS_RP_STOP_OLD: {
            static const int roles[] = { QS_ROLE_REPLAYER, QS_ROLE_HOG, QS_ROLE_DETECTOR, QS_ROLE_STATION_RM };
            int any = 0;
            for (size_t k = 0; k < sizeof roles / sizeof roles[0]; k++) {
                int i = role_idx(s, roles[k]);
                if (i < 0) continue;
                /* station_rm and the detector come back with the run's stations: "restarting" */
                if (roles[k] == QS_ROLE_DETECTOR || roles[k] == QS_ROLE_STATION_RM) s->ps[i].respawn = 1;
                if (s->ps[i].alive) { any = 1; stop_proc(s, i); }
                else stop_proc(s, i);                           /* cancels a pending backoff restart */
            }
            int fi = fc_follows(s);
            if (fi >= 0) {                                      /* it comes back with the run's stations too */
                s->ps[fi].respawn = 1;
                if (s->ps[fi].alive) any = 1;
                stop_proc(s, fi);
            }
            if (!any) enter(s, QS_RP_START_RM);
            else if (s->now - r->t_phase >= 2 * QS_SUP_STOP_GRACE_NS + QS_NS_PER_S) {
                /* never replay on the wrong station set: the run fails; the line keeps a detector on
                 * the old stations */
                int rm = role_idx(s, QS_ROLE_STATION_RM), det = role_idx(s, QS_ROLE_DETECTOR), fcx = fc_follows(s);
                const char *who = rm >= 0 && s->ps[rm].alive ? "old station_rm did not exit" :
                                  det >= 0 && s->ps[det].alive ? "old detector did not exit" :
                                  fcx >= 0 && s->ps[fcx].alive ? "old forecaster did not exit" : "old replayer did not exit";
                if (rm >= 0) {
                    s->ps[rm].respawn = 0;
                    /* it did exit (another process did not): back on the old stations, not left down
                     * while its process line says restarting */
                    if (!s->ps[rm].alive && s->n_st > 0) spawn_proc(s, rm);
                    else if (!s->ps[rm].alive && s->ps[rm].state == QS_PROC_RESTARTING) {
                        s->ps[rm].state = QS_PROC_DEAD;
                        report(s, rm);
                    }
                }
                if (fcx >= 0) {
                    s->ps[fcx].respawn = 0;
                    if (!s->ps[fcx].alive) spawn_proc(s, fcx);  /* back on the old list, like the detector */
                }
                if (det >= 0) {
                    s->ps[det].respawn = 0;
                    if (!s->ps[det].alive) spawn_proc(s, det);
                }
                run_fail(s, who);
            }
            break;
        }
        case QS_RP_START_RM:
            if (s->ops->devs_ready(s->ctx, (const char (*)[QS_SUP_ST_MAX])s->st, s->n_st)) enter(s, QS_RP_START_DET);
            else if (s->now - r->t_phase >= QS_SUP_DEV_TIMEOUT_NS) {
                slog(s, "run: station devices not all present after 3 s: starting the detector anyway (it reopens them)");
                enter(s, QS_RP_START_DET);
            }
            break;
        case QS_RP_START_DET: {
            /* the replayer only once the new detector is up and its heartbeats reach every asset (no
             * protection_degraded line at replay start) */
            uint64_t since = s->now - r->t_phase;
            char fed_why[40] = "";                       /* "asset <id, 16 max> watchdog tripped" */
            int ready = r->abort || r->no_replay || assets_fed(s, fed_why, sizeof fed_why);
            if (since >= QS_SUP_DET_SETTLE_NS && ready) enter(s, r->drill && !r->abort && !r->no_replay ? QS_RP_RESET : QS_RP_REPLAY);
            else if (!ready && since >= QS_SUP_ASSET_WAIT_NS) {
                char why[sizeof s->run.note];                /* + " after detector restart": 62 max */
                snprintf(why, sizeof why, "%s after detector restart", fed_why);
                run_fail(s, why);
            }
            break;
        }
        case QS_RP_RESET:
            if (r->resets == 1 && s->now - r->t_phase >= QS_SUP_RESET_GAP_NS) {
                r->resets = 2;
                s->ops->reset_assets(s->ctx, (const char (*)[QS_SUP_NAME_MAX])s->assets, s->n_assets);
            }
            if (r->resets == 2 && s->now - r->t_phase >= QS_SUP_RESET_GAP_NS + QS_SUP_RESET_TAIL_NS) enter(s, QS_RP_REPLAY);
            break;
        case QS_RP_RUNNING: {
            if (!r->rec.started && s->now - r->t_phase >= QS_SUP_T0_WAIT_NS) {
                r->rec.started = 1;
                r->rec.t0_ns = r->t_spawn_wall + QS_SUP_REPLAY_LEAD_NS;
                r->rec.t0_est = 1;
                slog(s, "run: no replay START status within 3 s: t0 estimated from the spawn");
            }
            faults_tick(s);
            int i = role_idx(s, QS_ROLE_REPLAYER);
            if (i >= 0 && !s->ps[i].alive && s->ps[i].pid == r->replayer_pid) {
                r->rec.exit_ok = !s->ps[i].last_sig && s->ps[i].last_code == 0;
                if (!r->rec.exit_ok || r->abort) r->rec.aborted = 1;
                enter(s, QS_RP_SETTLE);
            }
            break;
        }
        case QS_RP_SETTLE: {
            uint64_t since = s->now - r->t_exit;
            if (!r->drill) { run_done(s); break; }
            if (s->drill.phase != QS_DP_FAULT) {
                if (since >= QS_DRILL_SETTLE_MIN_NS || r->abort) run_done(s);
                break;
            }
            int hi = role_idx(s, QS_ROLE_HOG);
            if (hi >= 0 && s->ps[hi].alive && (since >= QS_DRILL_SETTLE_MIN_NS || r->abort)) stop_proc(s, hi);
            int done = r->abort || since >= QS_DRILL_SETTLE_MAX_NS ||
                       (since >= QS_DRILL_SETTLE_MIN_NS && !alive_role(s, QS_ROLE_HOG) && killed_back(s) && all_safe(s));
            if (done) run_done(s);
            break;
        }
        }
        if (r->phase == ph) break;
    }
}

/* ---------------------------------------------------------------- drills */
static void drill_status(qs_sup_t *s, int phase, int result, const char *detail)
{
    qs_drill_status_t m;
    memset(&m, 0, sizeof m);
    m.type = QS_ST_DRILL;
    m.phase = (uint16_t)phase;
    m.result = (uint16_t)result;
    m.t_ns = s->wall;
    snprintf(m.name, sizeof m.name, "%s", s->drill.name);
    snprintf(m.detail, sizeof m.detail, "%s", detail ? detail : "");
    for (char *p = m.detail; *p; p++) if (*p < 0x20 || *p > 0x7e) *p = '?';
    if (s->ops->drill_status) s->ops->drill_status(s->ctx, &m);
}

static void drill_end(qs_sup_t *s, int result, const char *detail)
{
    if (!s->drill.active) return;
    slog(s, "drill end name=%s result=%s detail=%s", s->drill.name, result == QS_DRILL_PASS ? "pass" : "fail", detail);
    drill_status(s, QS_DRILL_END, result, detail);
    s->drill.active = 0;
    s->drill.phase = QS_DP_NONE;
}

/* "" if drill_duration_s covers the drill on this baseline, else why not */
static void duration_check(const qs_sup_t *s, unsigned faults, const qs_sup_rec_t *base, char *why, size_t cap)
{
    uint64_t first, dec;
    int second;
    why[0] = 0;
    if (qs_sup_rec_offsets(base, &first, &dec, &second) != 0) return;
    uint64_t need = qs_sup_drill_need_ns(faults, first, dec);
    if ((uint64_t)s->cfg.drill_duration_s * QS_NS_PER_S < need)
        snprintf(why, cap, "drill_duration_s %u < %u s needed", (unsigned)s->cfg.drill_duration_s,
                 (unsigned)((need + QS_NS_PER_S - 1) / QS_NS_PER_S));
}

static void start_fault_run(qs_sup_t *s, char st[][QS_SUP_ST_MAX], int n_st)
{
    qs_sup_drill_t *d = &s->drill;
    uint64_t first, dec;
    int second;
    if (qs_sup_rec_offsets(&d->base, &first, &dec, &second) != 0) { drill_end(s, QS_DRILL_FAIL, "baseline: no decision"); return; }
    char why[64];
    duration_check(s, d->faults, &d->base, why, sizeof why);
    if (why[0]) { drill_end(s, QS_DRILL_FAIL, why); return; }
    d->phase = QS_DP_FAULT;
    run_start(s, d->base.event, st, n_st, 1, d->faults, s->cfg.drill_duration_s, 0);
    s->run.first_rel = first;
    s->run.dec_rel = dec;
    s->run.flat_st = second;
    if (d->note[0]) run_note(&s->run, d->note);
    slog(s, "drill %s: faults 0x%x at first trigger %+.2f s / decision %+.2f s after t0 (baseline), flatline station %s",
         d->name, d->faults, (double)first / 1e9, (double)dec / 1e9, second >= 0 ? d->base.st[second] : "-");
}

static int rec_clean(const qs_sup_rec_t *r)
{
    return r->started && !r->t0_est && r->exit_ok && !r->aborted && !r->faulted && r->max_level > 0;
}

static const char *fault_name(unsigned bit)
{
    return bit == QS_DF_HOG ? "cpu_hog" : bit == QS_DF_FLAT ? "flatline_station" : bit == QS_DF_KILL_FC ? "kill_forecaster" : "kill_asset";
}

static void run_done(qs_sup_t *s)
{
    qs_sup_run_t *r = &s->run;
    clear_flat(s);
    r->active = 0;
    if (!r->no_replay && (!r->rec.started || r->rec.t0_est) && !r->rec.ended && s->ops->replay_status) {
        /* no START status ever came (no replayer spawned, or it died / stayed silent before START; an
         * estimated t0 is not a START) and no END: the console still gets the end line (aborted) */
        qs_replay_status_t m;
        memset(&m, 0, sizeof m);
        m.type = QS_ST_REPLAY;
        m.source = QS_REPLAY_SRC_SUPERVISOR;
        m.t_ns = s->wall;
        m.phase = QS_REPLAY_ABORT;
        m.n_stations = (uint32_t)r->rec.n_st;
        m.speed = 1.0f;
        snprintf(m.corpus_id, sizeof m.corpus_id, "%s", r->rec.event);
        s->ops->replay_status(s->ctx, &m);
        slog(s, "replay end sent: event=%s aborted (%s)", r->rec.event,
             r->replayer_pid ? "the replayer sent no START status" : "before the replayer started");
    }
    if (r->failed) slog(s, "run failed event=%s: %s", r->rec.event, r->note);
    else slog(s, "run done event=%s level=%d latency_ms=%.1f aborted=%d", r->rec.event, r->rec.max_level,
              r->rec.max_level ? (double)qs_sup_rec_latency(&r->rec) / 1e6 : 0.0, r->rec.aborted);
    if (!r->drill) {
        if (!r->no_replay && !strcmp(r->rec.event, s->cfg.drill_event)) {
            if (rec_clean(&r->rec)) {
                s->baseline = r->rec;
                s->have_baseline = 1;
                slog(s, "baseline recorded for drills (event %s, level %d)", r->rec.event, r->rec.max_level);
            } else if (r->rec.t0_est) slog(s, "replay of %s not a baseline (t0 estimated: no START status)", r->rec.event);
        }
        return;
    }
    qs_sup_drill_t *d = &s->drill;
    if (!d->active) return;
    if (d->phase == QS_DP_BASELINE) {
        if (r->abort) { drill_end(s, QS_DRILL_FAIL, "stopped by operator"); return; }
        if (!rec_clean(&r->rec)) {
            char why[96];
            snprintf(why, sizeof why, "baseline: %s",
                     r->failed ? r->note : r->rec.t0_est ? "t0 estimated (no START status)" :
                     r->rec.max_level > 0 ? "replay aborted" : "no decision");
            drill_end(s, QS_DRILL_FAIL, why);
            return;
        }
        s->baseline = r->rec;
        s->have_baseline = 1;
        d->base = r->rec;
        d->baseline_ran = 1;
        char st[QS_SUP_MAX_ST][QS_SUP_ST_MAX];
        memcpy(st, r->rec.st, sizeof st);
        start_fault_run(s, st, r->rec.n_st);
        return;
    }
    /* the faulted run: every requested fault must have been in effect */
    if ((r->f_applied & QS_DF_HOG) && !r->abort) {
        uint64_t f1, d1;
        int sec;
        if (qs_sup_rec_offsets(&r->rec, &f1, &d1, &sec) == 0 &&
            (r->hog_spawn_wall > r->rec.t0_ns + f1 || (r->hog_exit_wall && r->hog_exit_wall < r->rec.dec_t_ns))) {
            char why[64];
            if (r->hog_exit_wall) snprintf(why, sizeof why, "qs_hog not running during detection (%s %d)",
                                           r->hog_exit_sig ? "signal" : "exit", r->hog_exit_code);
            else snprintf(why, sizeof why, "qs_hog started after the first trigger");
            run_note(r, why);
        }
    }
    unsigned missing = r->faults & ~r->f_applied;
    for (unsigned bit = 1; bit <= QS_DF_KILL_AS && !r->abort; bit <<= 1)
        if (missing & bit) {
            char why[48];
            snprintf(why, sizeof why, "fault %s not applied", fault_name(bit));
            run_note(r, why);
        }
    qs_sup_killed_t k[2];
    int nk = 0, i;
    if (r->killed_fc && (i = role_idx(s, QS_ROLE_FORECASTER)) >= 0) {
        snprintf(k[nk].name, sizeof k[nk].name, "fc");
        k[nk].restarts_before = r->rst0_fc;
        k[nk].restarts_after = s->ps[i].restarts;
        k[nk].running = s->ps[i].alive && s->ps[i].state == QS_PROC_RUNNING;
        nk++;
    }
    if (r->killed_as && (i = drill_asset_idx(s)) >= 0) {
        snprintf(k[nk].name, sizeof k[nk].name, "%s", s->cfg.drill_asset);
        k[nk].restarts_before = r->rst0_as;
        k[nk].restarts_after = s->ps[i].restarts;
        k[nk].running = s->ps[i].alive && s->ps[i].state == QS_PROC_RUNNING;
        nk++;
    }
    char detail[200];
    int res = qs_sup_drill_eval(&d->base, &r->rec, (const char (*)[QS_SUP_NAME_MAX])s->assets, s->n_assets, k, nk,
                                r->note[0] ? r->note : NULL, detail, sizeof detail);
    drill_end(s, res, detail);
}

/* ================================================================== API */
void qs_sup_init(qs_sup_t *s, const qs_sup_conf_t *c, const qs_sup_ops_t *ops, void *ctx, uint64_t mono, uint64_t wall)
{
    memset(s, 0, sizeof *s);
    s->cfg = *c;
    s->ops = ops;
    s->ctx = ctx;
    set_time(s, mono, wall);
    for (int i = 0; i < c->n; i++) {
        s->ps[i].state = QS_PROC_DEAD;
        if (c->p[i].role == QS_ROLE_ASSET && s->n_assets < QS_SUP_MAX_AS)
            snprintf(s->assets[s->n_assets++], QS_SUP_NAME_MAX, "%s", c->p[i].asset);
    }
}

void qs_sup_boot(qs_sup_t *s, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    slog(s, "boot processes=%d assets=%d boot_event=%s drill_event=%s", s->cfg.n, s->n_assets,
         s->cfg.boot_event[0] ? s->cfg.boot_event : "none", s->cfg.drill_event);
    int fi = fc_follows(s), boot_run = 0;
    for (int i = 0; i < s->cfg.n; i++) {
        int r = s->cfg.p[i].role;
        if (i == fi) continue;                       /* started with the detector (below, or by the first run) */
        if (r == QS_ROLE_STATUSD || r == QS_ROLE_ASSET || r == QS_ROLE_FORECASTER || r == QS_ROLE_OTHER) spawn_proc(s, i);
    }
    if (s->cfg.boot_event[0] && role_idx(s, QS_ROLE_STATION_RM) >= 0 && role_idx(s, QS_ROLE_DETECTOR) >= 0) {
        char st[QS_SUP_MAX_ST][QS_SUP_ST_MAX];
        const char *why = "?";
        int n = s->ops->event_stations(s->ctx, s->cfg.corpus, s->cfg.boot_event, st, QS_SUP_MAX_ST, &why);
        if (n < 1) slog(s, "boot_event %s: %s: station_rm and the detector wait for the first replay", s->cfg.boot_event, why);
        else {
            run_start(s, s->cfg.boot_event, st, n, 0, 0, 0, 1);
            run_step(s);
            boot_run = 1;
        }
    }
    /* no boot run: start it now without stations ({stations} empty): it scans /dev/qs/station/ */
    if (fi >= 0 && !boot_run && !s->ps[fi].alive) spawn_proc(s, fi);
}

void qs_sup_on_death(qs_sup_t *s, int pid, int signaled, int code, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    if (pid <= 0) return;
    for (int i = 0; i < s->cfg.n; i++)
        if (s->ps[i].alive && s->ps[i].pid == pid) {
            proc_died(s, i, signaled, code);
            break;
        }
    shutdown_step(s);
    if (s->run.active) run_step(s);
}

int qs_sup_busy(const qs_sup_t *s) { return s->run.active || s->drill.active; }

static int need_replay_roles(qs_sup_t *s, char *detail, size_t dcap)
{
    if (role_idx(s, QS_ROLE_STATION_RM) < 0 || role_idx(s, QS_ROLE_DETECTOR) < 0 || role_idx(s, QS_ROLE_REPLAYER) < 0) {
        snprintf(detail, dcap, "no station_rm/detector/replayer configured");
        return -1;
    }
    return 0;
}

int qs_sup_command(qs_sup_t *s, int op, const char *arg, char *detail, size_t dcap, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    if (dcap) detail[0] = 0;
    if (!arg) arg = "";
    if (s->shutting_down) { snprintf(detail, dcap, "supervisor shutting down"); return QS_SUP_FAIL; }
    char st[QS_SUP_MAX_ST][QS_SUP_ST_MAX];
    const char *why = "?";
    switch (op) {
    case QS_SUP_REPLAY: {
        if (!qs_sup_id_ok(arg)) { snprintf(detail, dcap, "bad event id"); return QS_SUP_BADARG; }
        if (qs_sup_busy(s)) { snprintf(detail, dcap, "a replay or drill is running"); return QS_SUP_BUSY; }
        if (need_replay_roles(s, detail, dcap)) return QS_SUP_FAIL;
        int n = s->ops->event_stations(s->ctx, s->cfg.corpus, arg, st, QS_SUP_MAX_ST, &why);
        if (n < 1) { snprintf(detail, dcap, "%s", why); return QS_SUP_BADARG; }
        slog(s, "command replay %s (%d stations)", arg, n);
        run_start(s, arg, st, n, 0, 0, 0, 0);
        run_step(s);
        return QS_SUP_OK;
    }
    case QS_SUP_DRILL: {
        unsigned f = qs_sup_drill_faults(arg);
        if (!f) { snprintf(detail, dcap, "no such drill"); return QS_SUP_BADARG; }
        if (qs_sup_busy(s)) { snprintf(detail, dcap, "a replay or drill is running"); return QS_SUP_BUSY; }
        if (need_replay_roles(s, detail, dcap)) return QS_SUP_FAIL;
        int n = s->ops->event_stations(s->ctx, s->cfg.corpus, s->cfg.drill_event, st, QS_SUP_MAX_ST, &why);
        if (n < 1) { snprintf(detail, dcap, "drill event %.24s: %s", s->cfg.drill_event, why); return QS_SUP_FAIL; }
        if (s->have_baseline && !strcmp(s->baseline.event, s->cfg.drill_event)) {
            char short_why[64];
            duration_check(s, f, &s->baseline, short_why, sizeof short_why);   /* a config that cannot hold the faults */
            if (short_why[0]) {
                snprintf(detail, dcap, "%s", short_why);
                slog(s, "drill %s refused: %s", arg, short_why);
                return QS_SUP_FAIL;
            }
        }
        qs_sup_drill_t *d = &s->drill;
        memset(d, 0, sizeof *d);
        d->active = 1;
        d->faults = f;
        snprintf(d->name, sizeof d->name, "%s", arg);
        int fi = role_idx(s, QS_ROLE_FORECASTER), ai = drill_asset_idx(s);
        if ((f & QS_DF_KILL_FC) && (fi < 0 || !s->ps[fi].alive)) snprintf(d->note, sizeof d->note, "no forecaster");
        else if ((f & QS_DF_KILL_AS) && ai < 0) snprintf(d->note, sizeof d->note, "no drill_asset configured");
        else if ((f & QS_DF_KILL_AS) && !s->ps[ai].alive) snprintf(d->note, sizeof d->note, "drill asset not running");
        int reuse = s->have_baseline && !strcmp(s->baseline.event, s->cfg.drill_event);
        char sd[64];
        if (reuse) snprintf(sd, sizeof sd, "baseline: reused (clean replay %llu s ago)",
                            (unsigned long long)((s->wall - s->baseline.t_start_wall) / QS_NS_PER_S));
        else snprintf(sd, sizeof sd, "baseline: clean replay first");
        slog(s, "drill start name=%s faults=0x%x event=%s %s", arg, f, s->cfg.drill_event, sd);
        drill_status(s, QS_DRILL_START, QS_DRILL_NONE, sd);
        if (d->note[0] && (f & (f - 1)) == 0) {          /* the drill's only fault cannot be applied: honest fail now */
            drill_end(s, QS_DRILL_FAIL, d->note);
            return QS_SUP_OK;
        }
        if (reuse) {
            d->base = s->baseline;
            start_fault_run(s, st, n);
        } else {
            d->phase = QS_DP_BASELINE;
            run_start(s, s->cfg.drill_event, st, n, 1, 0, s->cfg.drill_duration_s, 0);
        }
        if (s->run.active) run_step(s);
        return QS_SUP_OK;
    }
    case QS_SUP_STOP: {
        if (!qs_sup_busy(s)) { snprintf(detail, dcap, "nothing running"); return QS_SUP_OK; }
        qs_sup_run_t *r = &s->run;
        if (r->active) {
            r->abort = 1;
            run_note(r, "stopped by operator");
            int i = role_idx(s, QS_ROLE_REPLAYER);
            if (i >= 0 && s->ps[i].alive) stop_proc(s, i);
            if ((i = role_idx(s, QS_ROLE_HOG)) >= 0 && s->ps[i].alive) stop_proc(s, i);
            clear_flat(s);
            run_step(s);
        }
        if (!s->run.active && s->drill.active) drill_end(s, QS_DRILL_FAIL, "stopped by operator");
        slog(s, "command stop");
        snprintf(detail, dcap, "stopping");
        return QS_SUP_OK;
    }
    }
    snprintf(detail, dcap, "unknown supervisor op");
    return QS_SUP_BADARG;
}

void qs_sup_on_status(qs_sup_t *s, const void *msg, size_t len, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    uint16_t type;
    if (len < sizeof type) return;
    memcpy(&type, msg, sizeof type);
    if (type == QS_ST_DETNOTE && len >= sizeof(qs_det_note_t)) {
        qs_det_note_t n;
        memcpy(&n, msg, sizeof n);
        if (n.kind == QS_DN_SETTINGS && n.a == 1 && s->have_baseline) {
            s->have_baseline = 0;
            slog(s, "settings rev %d applied: drill baseline dropped (the next drill runs a new one)", (int)n.b);
        }
        return;
    }
    if (s->run.active) qs_sup_rec_status(&s->run.rec, msg, len);
}

void qs_sup_on_alive(qs_sup_t *s, int pid, unsigned bits, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    if (pid <= 0) return;
    for (int i = 0; i < s->cfg.n; i++) {
        qs_sup_ps_t *p = &s->ps[i];
        if (s->cfg.p[i].role != QS_ROLE_ASSET || !p->alive || p->pid != pid) continue;
        p->last_alive = mono ? mono : 1;
        p->alive_bits = bits;
        if (p->state == QS_PROC_STALLED) {
            p->state = QS_PROC_RUNNING;
            slog(s, "stall cleared name=%s pid=%d (alive again)", s->cfg.p[i].name, p->pid);
            report(s, i);
        }
        return;
    }
}

void qs_sup_tick(qs_sup_t *s, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    procs_tick(s);
    stall_tick(s);
    shutdown_step(s);
    if (s->run.active) run_step(s);
}

void qs_sup_shutdown(qs_sup_t *s, uint64_t mono, uint64_t wall)
{
    set_time(s, mono, wall);
    if (s->shutting_down) return;
    s->shutting_down = 1;
    slog(s, "shutdown: stopping %d processes in reverse order", s->cfg.n);
    if (s->drill.active) drill_end(s, QS_DRILL_FAIL, "supervisor shutting down");
    s->run.active = 0;
    for (int i = 0; i < s->cfg.n; i++) {
        qs_sup_ps_t *p = &s->ps[i];
        p->want = 0;
        if (!p->alive && (p->state == QS_PROC_RESTARTING || p->state == QS_PROC_BACKOFF)) { p->state = QS_PROC_DEAD; report(s, i); }
    }
    shutdown_step(s);
}

int qs_sup_shutdown_done(const qs_sup_t *s)
{
    if (!s->shutting_down) return 0;
    for (int i = 0; i < s->cfg.n; i++) if (s->ps[i].alive) return 0;
    return 1;
}
