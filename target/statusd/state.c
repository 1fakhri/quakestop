/* statusd core: binary status -> JSON lines (see state.h). */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "state.h"

/* ================================================================== event.conf */
static char *trim(char *s)
{
    while (*s == ' ' || *s == '\t') s++;
    size_t n = strlen(s);
    while (n > 0 && (s[n - 1] == ' ' || s[n - 1] == '\t' || s[n - 1] == '\r')) s[--n] = 0;
    return s;
}

static int parse_u64(const char *v, uint64_t *out)
{
    if (!*v || strlen(v) > 19) return -1;
    uint64_t x = 0;
    for (const char *p = v; *p; p++) {
        if (*p < '0' || *p > '9') return -1;
        x = x * 10 + (uint64_t)(*p - '0');
    }
    *out = x;
    return 0;
}

static int name_ok(const char *s, size_t max)
{
    size_t n = strlen(s);
    if (n < 1 || n > max) return 0;
    for (; *s; s++) if (*s < 0x20 || *s > 0x7e || *s == '"' || *s == '\\' || *s == ',') return 0;
    return 1;
}

static int station_ok(const char *s)
{
    const char *dot = strchr(s, '.');
    if (!dot) return 0;
    size_t a = (size_t)(dot - s), b = strlen(dot + 1);
    if (a < 1 || a > 8 || b < 1 || b > 8) return 0;
    for (const char *p = s; *p; p++)
        if (p != dot && !((*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9'))) return 0;
    return 1;
}

int qs_event_meta_parse(const char *text, qs_event_meta_t *m, char *err, size_t errlen)
{
    memset(m, 0, sizeof *m);
    if (errlen) err[0] = 0;
    unsigned seen = 0;
    int lineno = 0;
    const char *p = text;
    while (*p) {
        size_t n = strcspn(p, "\n");
        char line[160];
        lineno++;
        if (n >= sizeof line) { snprintf(err, errlen, "line %d: too long", lineno); return -1; }
        memcpy(line, p, n);
        line[n] = 0;
        p += n;
        if (*p == '\n') p++;
        char *l = trim(line);
        if (!*l || *l == '#') continue;
        char *eq = strchr(l, '=');
        if (!eq) { snprintf(err, errlen, "line %d: expected key=value", lineno); return -1; }
        *eq = 0;
        char *k = trim(l), *v = trim(eq + 1);
        static const char *const keys[] = { "origin_ns", "t_strong_ns", "site_station", "label", "mag", "name",
                                            "site_mode", "link_delay_ms" };
        int idx = -1;
        for (int i = 0; i < 8; i++) if (!strcmp(k, keys[i])) idx = i;
        if (idx < 0) { snprintf(err, errlen, "line %d: unknown key '%.32s'", lineno, k); return -1; }
        if (seen & (1u << idx)) { snprintf(err, errlen, "line %d: duplicate %s", lineno, k); return -1; }
        seen |= 1u << idx;
        int none = !strcmp(v, "none"), bad = 0;
        switch (idx) {
        case 0: if (!none) { bad = parse_u64(v, &m->origin_ns); m->have_origin = !bad; } break;
        case 1: if (!none) { bad = parse_u64(v, &m->t_strong_ns); m->have_strong = !bad; } break;
        case 2: bad = !station_ok(v); if (!bad) snprintf(m->site_station, sizeof m->site_station, "%s", v); break;
        case 3: bad = strcmp(v, "stop") && strcmp(v, "no_stop"); if (!bad) snprintf(m->label, sizeof m->label, "%s", v); break;
        case 4:
            if (!none) {
                char *end;
                double x = strtod(v, &end);
                bad = !*v || *end || !isfinite(x) || x < -2 || x > 10;
                if (!bad) { m->mag = x; m->have_mag = 1; }
            }
            break;
        case 5: bad = !name_ok(v, sizeof m->name - 1); if (!bad) snprintf(m->name, sizeof m->name, "%s", v); break;
        case 6: {
            size_t vl = strlen(v);
            bad = vl < 1 || vl >= sizeof m->site_mode;
            for (const char *q = v; *q && !bad; q++) if (!((*q >= 'a' && *q <= 'z') || *q == '_')) bad = 1;
            if (!bad) snprintf(m->site_mode, sizeof m->site_mode, "%s", v);
            break;
        }
        case 7: {
            uint64_t x;
            bad = parse_u64(v, &x) || x > 60000;
            if (!bad) { m->link_delay_ms = (int)x; m->have_link = 1; }
            break;
        }
        }
        if (bad) { snprintf(err, errlen, "line %d: bad value for %s", lineno, k); return -1; }
    }
    return 0;
}

/* ================================================================== wave decimator */
static const float HB[QS_WAVE_TAPS] = { -1.0f / 32, 0, 9.0f / 32, 16.0f / 32, 9.0f / 32, 0, -1.0f / 32 };

void qs_wave_init(qs_wave_t *w, float sta_s, float lta_s)
{
    memset(w, 0, sizeof *w);
    qs_stalta_init(&w->sl, sta_s, lta_s, (float)QS_RATE_HZ);
}

void qs_wave_retune(qs_wave_t *w, float sta_s, float lta_s)
{
    qs_stalta_retune(&w->sl, sta_s, lta_s, (float)QS_RATE_HZ);
}

int qs_wave_push(qs_wave_t *w, const qs_pkt_t *p, float *z, int zcap, uint64_t *t0)
{
    int n = p->n > QS_PKT_MAX ? QS_PKT_MAX : p->n, out = 0;
    if (w->have_seq && (p->seq != w->last_seq + 1 || (p->flags & QS_H_GAP))) {   /* restart the history */
        memset(w->x, 0, sizeof w->x);
        w->nx = 0;
        w->phase = 0;
    }
    w->have_seq = 1;
    w->last_seq = p->seq;
    *t0 = 0;
    const uint64_t dt = 1000000000ull / QS_RATE_HZ;
    for (int i = 0; i < n; i++) {
        float x = p->z[i];
        if (!isfinite(x)) x = 0.0f;               /* station_rm rejects these; belt and braces */
        memmove(w->x + 1, w->x, (QS_WAVE_TAPS - 1) * sizeof w->x[0]);
        w->x[0] = x;
        if (w->nx < QS_WAVE_TAPS) w->nx++;
        w->ratio = qs_stalta_push(&w->sl, x);
        if (w->phase == 0) {
            if (out < zcap) {
                float y = 0;
                for (int k = 0; k < QS_WAVE_TAPS; k++) y += HB[k] * w->x[k];
                if (out == 0) {
                    uint64_t ti = p->t_origin_ns + (uint64_t)i * dt, back = (uint64_t)(QS_WAVE_TAPS / 2) * dt;
                    *t0 = ti > back ? ti - back : 0;
                }
                z[out++] = y;
            }
        }
        w->phase ^= 1;
    }
    return out;
}

/* ================================================================== core helpers */
static const char *mode_name(int m) { return m == QS_DMODE_ONSITE ? "onsite" : m == QS_DMODE_FORECAST ? "forecast" : "vote"; }

void qs_sd_event_id(const char *boot_id, uint64_t event_ns, char *out, size_t cap)
{
    snprintf(out, cap, "ev-%llu-%.6s", (unsigned long long)(event_ns / 1000000ull), boot_id);
}

static void begin(qs_sd_t *sd, qs_jw_t *w, char *buf, size_t cap, const char *type, uint64_t now)
{
    qs_jw_init(w, buf, cap);
    qs_jw_obj(w);
    qs_jw_key(w, "type");
    qs_jw_str(w, type);
    qs_jw_key(w, "seq");
    qs_jw_u64(w, sd->seq);
    qs_jw_key(w, "t");
    qs_jw_u64s(w, now);
}

static void end_to(qs_sd_t *sd, qs_jw_t *w, qs_sd_emit_fn fn, void *ctx)
{
    qs_jw_obj_end(w);
    int n = qs_jw_finish(w, 1);
    if (n < 0) { sd->n_overflow++; return; }      /* never a truncated line; the seq is reused */
    sd->seq++;
    sd->n_lines++;
    if (fn) fn(ctx, w->buf, (size_t)n);
}

#define BEGIN(type) qs_jw_t w_; qs_jw_t *w = &w_; begin(sd, w, sd->lbuf, sizeof sd->lbuf, (type), now)
#define BROADCAST() end_to(sd, w, sd->emit, sd->emit_ctx)

static int asset_index(const qs_sd_t *sd, const char *id)
{
    for (int i = 0; i < sd->line.n_as; i++) if (!strcmp(sd->line.as[i].id, id)) return i;
    return -1;
}

static void bounded(char *dst, size_t cap, const char *src, size_t srcmax)
{
    size_t n = 0;
    while (n < srcmax && n + 1 < cap && src[n]) n++;
    memcpy(dst, src, n);
    dst[n] = 0;
}

/* ================================================================== init */
void qs_sd_set_stations(qs_sd_t *sd, const char st[][QS_DET_NAME_MAX], int n_st)
{
    if (n_st < 0) n_st = 0;
    if (n_st > QS_SD_MAX_ST) n_st = QS_SD_MAX_ST;
    int same = n_st == sd->n_st;
    for (int i = 0; i < n_st && same; i++) if (strcmp(sd->st_id[i], st[i])) same = 0;
    if (same) return;
    sd->n_st = n_st;
    for (int i = 0; i < n_st; i++) {
        snprintf(sd->st_id[i], QS_DET_NAME_MAX, "%s", st[i]);
        sd->st_flags[i] = 0;
        sd->st_ratio[i] = 0;
        sd->st_link_have[i] = 0;
        sd->st_link_ns[i] = 0;
    }
}

void qs_sd_init(qs_sd_t *sd, const char *boot_id, const qs_line_t *line, int cfg_mode,
                const char st[][QS_DET_NAME_MAX], int n_st, const qs_det_settings_t *set, uint32_t rev,
                qs_sd_emit_fn emit, void *ctx)
{
    memset(sd, 0, sizeof *sd);
    snprintf(sd->boot_id, sizeof sd->boot_id, "%s", boot_id);
    if (line) sd->line = *line;
    sd->cfg_mode = cfg_mode;
    sd->n_st = -1;
    qs_sd_set_stations(sd, st, n_st);
    sd->set = *set;
    sd->settings_rev = rev;
    sd->rev_counter = rev;
    sd->emit = emit;
    sd->emit_ctx = ctx;
}

/* ================================================================== simple lines */
static void settings_line(qs_sd_t *sd, uint64_t now, qs_sd_emit_fn fn, void *ctx, const qs_det_settings_t *s,
                          uint32_t rev, int rejected, uint32_t rejected_rev, const char *detail)
{
    BEGIN("settings");
    qs_jw_key(w, "settings");
    qs_settings_json(w, s);
    qs_jw_key(w, "settings_rev");
    qs_jw_u64(w, rev);
    if (rejected) {                       /* 1: refused by the detector; 2: deferred until the event closes */
        qs_jw_key(w, rejected == 2 ? "deferred_rev" : "rejected_rev");
        qs_jw_u64(w, rejected_rev);
        if (detail && *detail) { qs_jw_key(w, "detail"); qs_jw_str(w, detail); }
    }
    end_to(sd, w, fn, ctx);
}

static void process_line(qs_sd_t *sd, uint64_t now, const qs_sd_proc_t *p, qs_sd_emit_fn fn, void *ctx)
{
    static const char *const st[] = { "running", "dead", "restarting", "backoff", "stalled" };
    BEGIN("process");
    qs_jw_key(w, "name");     qs_jw_str(w, p->name);
    qs_jw_key(w, "pid");      qs_jw_u64(w, p->pid);
    qs_jw_key(w, "prio");     qs_jw_i64(w, p->prio);
    qs_jw_key(w, "policy");   qs_jw_str(w, p->policy == QS_POL_FIFO ? "FIFO" : p->policy == QS_POL_RR ? "RR" : "OTHER");
    qs_jw_key(w, "state");    qs_jw_str(w, p->state >= 0 && p->state <= QS_PROC_STALLED ? st[p->state] : "dead");
    qs_jw_key(w, "restarts"); qs_jw_u64(w, p->restarts);
    if (p->last_restart_ns) { qs_jw_key(w, "last_restart"); qs_jw_u64s(w, p->last_restart_ns); }
    if (p->backoff_ms) { qs_jw_key(w, "backoff_ms"); qs_jw_u64(w, p->backoff_ms); }
    if (p->flags & QS_PROC_F_STORM) { qs_jw_key(w, "storm"); qs_jw_bool(w, 1); }
    if (p->flags & QS_PROC_F_OPTIONAL) { qs_jw_key(w, "optional"); qs_jw_bool(w, 1); }
    if (p->flags & QS_PROC_F_MISSING) { qs_jw_key(w, "missing"); qs_jw_bool(w, 1); }
    end_to(sd, w, fn, ctx);
}

void qs_sd_connect(qs_sd_t *sd, uint64_t now, qs_sd_emit_fn fn, void *ctx)
{
    {
        BEGIN("hello");
        qs_jw_key(w, "version"); qs_jw_u64(w, 1);
        qs_jw_key(w, "boot_id"); qs_jw_str(w, sd->boot_id);
        qs_jw_key(w, "mode");    qs_jw_str(w, sd->cfg_mode == QS_CFG_ONSITE ? "sparse" : "dense");
        qs_jw_key(w, "stations");
        qs_jw_arr(w);
        for (int i = 0; i < sd->n_st; i++) {
            const char *id = sd->st_id[i], *dot = strchr(id, '.');
            qs_jw_obj(w);
            qs_jw_key(w, "id");  qs_jw_str(w, id);
            qs_jw_key(w, "net"); qs_jw_strn(w, id, dot ? (size_t)(dot - id) : strlen(id));
            qs_jw_key(w, "sta"); qs_jw_str(w, dot ? dot + 1 : "");
            qs_jw_obj_end(w);
        }
        qs_jw_arr_end(w);
        qs_jw_key(w, "assets");
        qs_jw_arr(w);
        for (int i = 0; i < sd->line.n_as; i++) {
            const qs_line_asset_t *a = &sd->line.as[i];
            qs_jw_obj(w);
            qs_jw_key(w, "id");   qs_jw_str(w, a->id);
            qs_jw_key(w, "kind"); qs_jw_str(w, qs_asset_kind_name(a->kind));
            if (a->station >= 0 && a->station < sd->line.n_st) { qs_jw_key(w, "station"); qs_jw_str(w, sd->line.st[a->station].id); }
            qs_jw_obj_end(w);
        }
        qs_jw_arr_end(w);
        qs_jw_key(w, "settings");
        qs_settings_json(w, &sd->set);
        qs_jw_key(w, "line");
        qs_jw_obj(w);
        qs_jw_key(w, "id");   qs_jw_str(w, sd->line.id);
        qs_jw_key(w, "name"); qs_jw_str(w, sd->line.name);
        qs_jw_key(w, "stations");
        qs_jw_arr(w);
        for (int i = 0; i < sd->line.n_st; i++) {
            qs_jw_obj(w);
            qs_jw_key(w, "id");   qs_jw_str(w, sd->line.st[i].id);
            qs_jw_key(w, "name"); qs_jw_str(w, sd->line.st[i].name);
            qs_jw_key(w, "km");   qs_jw_fix(w, sd->line.st[i].km, 3);
            qs_jw_obj_end(w);
        }
        qs_jw_arr_end(w);
        qs_jw_obj_end(w);
        end_to(sd, w, fn, ctx);
    }
    settings_line(sd, now, fn, ctx, &sd->set, sd->settings_rev, 0, 0, NULL);
    for (int k = 0; k < sd->ring_n; k++) {
        int i = (sd->ring_next - sd->ring_n + k + QS_SD_RING) % QS_SD_RING;
        BEGIN("event");
        qs_jw_key(w, "id");
        qs_jw_str(w, sd->ring_id[i]);
        qs_jw_key(w, "event");
        qs_jw_raw(w, sd->ring_json[i], sd->ring_len[i]);
        end_to(sd, w, fn, ctx);
    }
    for (int i = 0; i < QS_SD_MAX_PROC; i++) if (sd->proc[i].used) process_line(sd, now, &sd->proc[i], fn, ctx);
}

int qs_sd_reply(qs_sd_t *sd, uint64_t now, int err, const char *detail, const char *req, char *buf, size_t cap)
{
    return qs_sd_reply_proof(sd, now, err, detail, req, NULL, buf, cap);
}

int qs_sd_reply_proof(qs_sd_t *sd, uint64_t now, int err, const char *detail, const char *req, const char *proof,
                      char *buf, size_t cap)
{
    qs_jw_t w_, *w = &w_;
    begin(sd, w, buf, cap, "reply", now);
    qs_jw_key(w, "ok");
    qs_jw_bool(w, err == QS_E_OK);
    if (proof && *proof) { qs_jw_key(w, "server_proof"); qs_jw_str(w, proof); }
    if (err != QS_E_OK) { qs_jw_key(w, "error"); qs_jw_str(w, qs_err_name(err) ? qs_err_name(err) : "E_CMD"); }
    if (detail && *detail) { qs_jw_key(w, "detail"); qs_jw_str(w, detail); }
    if (req && *req) { qs_jw_key(w, "req"); qs_jw_str(w, req); }
    qs_jw_obj_end(w);
    int n = qs_jw_finish(w, 1);
    if (n < 0) { sd->n_overflow++; return -1; }
    sd->seq++;
    sd->n_lines++;
    return n;
}

/* ================================================================== events and budgets */
static uint64_t replay_wall(const qs_sd_t *sd, uint64_t off_ns)
{
    double sp = sd->replay_speed > 0 ? sd->replay_speed : 1.0;
    return sd->replay_t0_ns + (uint64_t)((double)off_ns / sp + 0.5);
}

static int meta_ok(const qs_sd_t *sd) { return sd->ev.replay && sd->meta_have; }

static void take_link(qs_sd_t *sd)
{
    qs_sd_event_t *e = &sd->ev;
    if (e->have_link || e->npick == 0) return;
    int st = e->pick[0].st;
    if (st >= 0 && st < sd->n_st && sd->st_link_have[st]) {
        e->link_ms = (double)sd->st_link_ns[st] / 1e6;
        e->have_link = 1;
    }
}

/* wave_s, link_ms, vote_s, warning_s as numbers or null */
static void budget_fields(qs_sd_t *sd, qs_jw_t *w, int in_event)
{
    qs_sd_event_t *e = &sd->ev;
    take_link(sd);
    qs_jw_key(w, "wave_s");
    if (meta_ok(sd) && sd->meta.have_origin) qs_jw_fix(w, ((double)e->event_ns - (double)replay_wall(sd, sd->meta.origin_ns)) / 1e9, 3);
    else qs_jw_null(w);
    qs_jw_key(w, "link_ms");
    if (e->have_link) qs_jw_fix(w, e->link_ms, 1);
    else if (meta_ok(sd) && sd->meta.have_link) qs_jw_fix(w, sd->meta.link_delay_ms / (sd->replay_speed > 0 ? sd->replay_speed : 1.0), 1);
    else qs_jw_null(w);
    qs_jw_key(w, "vote_s");
    if (e->ndec) qs_jw_fix(w, ((double)e->t_dec_first - (double)e->event_ns) / 1e9, 3);
    else qs_jw_null(w);
    qs_jw_key(w, "decide_to_cmd_us");
    qs_jw_obj(w);
    int have = 0;
    int64_t worst = 0;
    for (int i = 0; i < sd->line.n_as; i++) {
        if (!e->as[i].have_d2c) continue;
        qs_jw_key(w, sd->line.as[i].id);
        qs_jw_i64(w, e->as[i].d2c_us);
        if (!have || e->as[i].d2c_us > worst) worst = e->as[i].d2c_us;
        have = 1;
    }
    qs_jw_obj_end(w);
    if (have) { qs_jw_key(w, in_event ? "decide_to_cmd_us_worst" : "worst_us"); qs_jw_i64(w, worst); }
    /* the warning a stop gave before strong shaking: from the level-2 decision; none yet -> absent */
    if (e->t_dec_level[2]) {
        qs_jw_key(w, "warning_s");
        if (meta_ok(sd) && sd->meta.have_strong)
            qs_jw_fix(w, ((double)replay_wall(sd, sd->meta.t_strong_ns) - (double)e->t_dec_level[2]) / 1e9, 3);
        else qs_jw_null(w);
    }
}

static void budget_line(qs_sd_t *sd, uint64_t now, int final)
{
    BEGIN("budget");
    qs_jw_key(w, "event_id");
    qs_jw_str(w, sd->ev.id);
    qs_jw_key(w, "final");
    qs_jw_bool(w, final);
    budget_fields(sd, w, 0);
    BROADCAST();
}

/* ---- forecaster ---- */
static int fc_model(const qs_forecast_status_t *f, char *buf, size_t cap)
{
    if (f->kind == QS_FC_GBM) snprintf(buf, cap, QS_FC_MODEL_GBM_PREFIX "%u", (unsigned)f->model_version);
    else if (f->kind == QS_FC_FALLBACK) snprintf(buf, cap, "%s", QS_FC_MODEL_FALLBACK);
    else if (f->kind == QS_FC_NONE) snprintf(buf, cap, "%s", QS_FC_MODEL_NONE);
    else return -1;
    return 0;
}

static int fc_changed(const qs_sd_event_t *e) { return e->esc_accepted || e->escalated; }

static void fc_est(qs_jw_t *w, float est)
{
    if (isfinite(est)) qs_jw_fix(w, est, 2);
    else qs_jw_null(w);
}

static const char *fc_station(const qs_sd_t *sd, int st) { return st < sd->n_st ? sd->st_id[st] : "?"; }

/* `forecast` line: event_id, est_mmi, model, changed, then station, level, escalation_sent, reason
 * (not for a GBM forecast), t_trigger (when known), t_forecast */
static void forecast_line(qs_sd_t *sd, uint64_t now)
{
    qs_sd_event_t *e = &sd->ev;
    const qs_forecast_status_t *f = &e->fc;
    char model[24];
    if (fc_model(f, model, sizeof model) < 0) return;
    int changed = fc_changed(e);
    BEGIN("forecast");
    qs_jw_key(w, "event_id");        qs_jw_str(w, e->id);
    qs_jw_key(w, "est_mmi");         fc_est(w, f->est_mmi);
    qs_jw_key(w, "model");           qs_jw_str(w, model);
    qs_jw_key(w, "changed");         qs_jw_bool(w, changed);
    qs_jw_key(w, "station");         qs_jw_str(w, fc_station(sd, f->source));
    qs_jw_key(w, "level");           qs_jw_i64(w, f->level);
    qs_jw_key(w, "escalation_sent"); qs_jw_bool(w, f->escalated);
    if (f->reason != QS_FCR_OK) { qs_jw_key(w, "reason"); qs_jw_str(w, qs_fc_reason_name(f->reason)); }
    if (f->t_trigger_ns) { qs_jw_key(w, "t_trigger"); qs_jw_u64s(w, f->t_trigger_ns); }
    qs_jw_key(w, "t_forecast");      qs_jw_u64s(w, f->t_ns);
    BROADCAST();
    e->fc_changed_sent = changed;
}

/* The detector accepted an escalation for the open event: the forecast line says so (once). */
static void fc_accepted(qs_sd_t *sd, uint64_t now)
{
    qs_sd_event_t *e = &sd->ev;
    e->esc_accepted = 1;
    if (e->fc_have && !e->fc_changed_sent) forecast_line(sd, now);
}

static int on_forecast(qs_sd_t *sd, const qs_forecast_status_t *f, uint64_t now)
{
    char model[24];
    if (fc_model(f, model, sizeof model) < 0 || f->reason > QS_FCR_MAX || f->level > 2) return -1;
    qs_sd_event_t *e = &sd->ev;
    /* never opens an event: the forecast belongs to the detector's open event, or is late / stray */
    if (!e->open || e->seq != f->event_seq) { sd->n_late++; return 0; }
    e->fc = *f;
    e->fc_have = 1;
    forecast_line(sd, now);
    return 0;
}

static int event_json(qs_sd_t *sd)
{
    qs_sd_event_t *e = &sd->ev;
    qs_jw_t w_, *w = &w_;
    qs_jw_init(w, sd->ebuf, sizeof sd->ebuf);
    qs_jw_obj(w);
    qs_jw_key(w, "id");     qs_jw_str(w, e->id);
    qs_jw_key(w, "source"); qs_jw_str(w, e->replay ? "replay" : "live");
    if (e->replay && e->corpus_id[0]) { qs_jw_key(w, "corpus_id"); qs_jw_str(w, e->corpus_id); }
    qs_jw_key(w, "started_at"); qs_jw_u64(w, e->event_ns / 1000000ull);
    qs_jw_key(w, "picks");
    qs_jw_arr(w);
    for (int i = 0; i < e->npick; i++) {
        qs_jw_obj(w);
        qs_jw_key(w, "station"); qs_jw_str(w, e->pick[i].st < sd->n_st ? sd->st_id[e->pick[i].st] : "?");
        qs_jw_key(w, "t");       qs_jw_u64s(w, e->pick[i].t);
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    int k = e->ndec ? e->vote_k : sd->set.vote_k, n = e->ndec ? e->vote_n : sd->n_st;
    qs_jw_key(w, "vote");
    qs_jw_obj(w);
    qs_jw_key(w, "k"); qs_jw_i64(w, k);
    qs_jw_key(w, "n"); qs_jw_i64(w, n);
    qs_jw_key(w, "stations");
    qs_jw_arr(w);
    for (int i = 0; i < e->npick && i < k; i++) qs_jw_str(w, e->pick[i].st < sd->n_st ? sd->st_id[e->pick[i].st] : "?");
    qs_jw_arr_end(w);
    qs_jw_obj_end(w);
    qs_jw_key(w, "forecast");
    qs_jw_arr(w);
    char model[24];
    if (e->fc_have && fc_model(&e->fc, model, sizeof model) == 0) {
        qs_jw_obj(w);
        qs_jw_key(w, "model");   qs_jw_str(w, model);
        qs_jw_key(w, "est_mmi"); fc_est(w, e->fc.est_mmi);
        qs_jw_key(w, "level");   qs_jw_i64(w, e->fc.level);
        qs_jw_key(w, "station"); qs_jw_str(w, fc_station(sd, e->fc.source));
        qs_jw_key(w, "changed"); qs_jw_bool(w, fc_changed(e));
        qs_jw_key(w, "t");       qs_jw_u64s(w, e->fc.t_ns);
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    if (e->ndec) {
        qs_jw_key(w, "decision");
        qs_jw_obj(w);
        qs_jw_key(w, "t");         qs_jw_u64s(w, e->t_dec_first);
        qs_jw_key(w, "mode");      qs_jw_str(w, mode_name(e->mode));
        qs_jw_key(w, "level");     qs_jw_i64(w, e->level);
        qs_jw_key(w, "intensity"); qs_jw_fix(w, e->est_mmi_max, 2);
        qs_jw_obj_end(w);
    }
    qs_jw_key(w, "commands");
    qs_jw_arr(w);
    for (int i = 0; i < sd->line.n_as; i++) {
        if (!e->as[i].have_cmd) continue;
        qs_jw_obj(w);
        qs_jw_key(w, "asset_id"); qs_jw_str(w, sd->line.as[i].id);
        qs_jw_key(w, "t_cmd");    qs_jw_u64s(w, e->as[i].t_cmd);
        if (e->as[i].t_safe) { qs_jw_key(w, "t_safe"); qs_jw_u64s(w, e->as[i].t_safe); }
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    qs_jw_key(w, "budget");
    qs_jw_obj(w);
    budget_fields(sd, w, 1);
    qs_jw_obj_end(w);
    qs_jw_key(w, "health_flags");
    qs_jw_arr(w);
    for (int i = 0; i < sd->n_st; i++) {
        if (!e->health_or[i]) continue;
        qs_jw_obj(w);
        qs_jw_key(w, "station"); qs_jw_str(w, sd->st_id[i]);
        qs_jw_key(w, "flags");   qs_jw_u64(w, e->health_or[i]);
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    qs_jw_key(w, "final_level");     qs_jw_i64(w, e->ended ? e->final_level : e->level);
    qs_jw_key(w, "escalated_by_ai"); qs_jw_bool(w, e->escalated);
    qs_jw_key(w, "mode_fallback");   qs_jw_bool(w, e->fallback);
    qs_jw_key(w, "settings_rev");    qs_jw_u64(w, e->settings_rev);
    if (meta_ok(sd)) {
        if (sd->meta.label[0]) { qs_jw_key(w, "label"); qs_jw_str(w, sd->meta.label); }
        if (sd->meta.have_mag) { qs_jw_key(w, "mag"); qs_jw_fix(w, sd->meta.mag, 2); }
        if (sd->meta.name[0]) { qs_jw_key(w, "name"); qs_jw_str(w, sd->meta.name); }
        if (sd->meta.site_mode[0]) { qs_jw_key(w, "site_mode"); qs_jw_str(w, sd->meta.site_mode); }
    }
    qs_jw_obj_end(w);
    return qs_jw_finish(w, 0);
}

/* final budget -> event (ring) */
static void ev_close(qs_sd_t *sd, uint64_t now)
{
    qs_sd_event_t *e = &sd->ev;
    if (!e->open) return;
    budget_line(sd, now, 1);
    int n = event_json(sd);
    if (n < 0) sd->n_overflow++;
    else {
        int i = sd->ring_next;
        memcpy(sd->ring_json[i], sd->ebuf, (size_t)n);
        sd->ring_len[i] = (uint16_t)n;
        snprintf(sd->ring_id[i], QS_SD_ID_MAX, "%s", e->id);
        sd->ring_next = (i + 1) % QS_SD_RING;
        if (sd->ring_n < QS_SD_RING) sd->ring_n++;
        BEGIN("event");
        qs_jw_key(w, "id");
        qs_jw_str(w, e->id);
        qs_jw_key(w, "event");
        qs_jw_raw(w, sd->ebuf, (size_t)n);
        BROADCAST();
    }
    sd->closed_seq = e->seq;
    sd->closed_ns = e->event_ns;
    sd->closed_hist_seq[sd->closed_hist_next] = e->seq;
    sd->closed_hist_ns[sd->closed_hist_next] = e->event_ns;
    sd->closed_hist_next = (sd->closed_hist_next + 1) % QS_SD_RING;
    if (sd->closed_hist_n < QS_SD_RING) sd->closed_hist_n++;
    e->open = 0;
    sd->level = 0;
}

/* A detector event is (seq, event_ns): the seq alone does not name one, because every replay
 * restarts the detector, whose first event is seq 1 again; event_ns (its first trigger's sample
 * time) tells them apart. */
/* the open event; a message with event_ns 0 (no sender of ours sends one) matches it by seq */
static int ev_is(const qs_sd_event_t *e, uint32_t seq, uint64_t event_ns)
{
    return e->open && e->seq == seq && (event_ns == 0 || e->event_ns == event_ns);
}

/* one of the last QS_SD_RING closed events (its late messages are dropped) */
static int ev_closed(const qs_sd_t *sd, uint32_t seq, uint64_t event_ns)
{
    if (seq == 0) return 0;
    for (int i = 0; i < sd->closed_hist_n; i++)
        if (sd->closed_hist_seq[i] == seq && sd->closed_hist_ns[i] == event_ns) return 1;
    return 0;
}

/* The open event for detector event (seq, event_ns), opening it if needed (raw event_ns, as sent).
 * -1: dropped and counted late: a closed event's message, or event_ns 0 naming no open event. Another
 * event_ns with the open event's seq is a new event (a detector restarted mid-event): the open one
 * closes first. */
static int ev_for(qs_sd_t *sd, uint32_t seq, uint64_t event_ns, uint64_t now)
{
    qs_sd_event_t *e = &sd->ev;
    if (ev_is(e, seq, event_ns)) return 0;
    if (event_ns == 0 || ev_closed(sd, seq, event_ns)) { sd->n_late++; return -1; }
    if (e->open) ev_close(sd, now);
    memset(e, 0, sizeof *e);
    e->open = 1;
    e->seq = seq;
    e->event_ns = event_ns;
    qs_sd_event_id(sd->boot_id, event_ns, e->id, sizeof e->id);
    e->replay = sd->replay_active;
    if (e->replay) snprintf(e->corpus_id, sizeof e->corpus_id, "%s", sd->replay_corpus);
    e->settings_rev = sd->settings_rev;
    e->vote_k = sd->set.vote_k;
    e->vote_n = sd->n_st;
    return 0;
}

/* d2c for asset i if its command belongs to a decision of this event; 1 if newly known */
static int compute_d2c(qs_sd_t *sd, int i)
{
    qs_sd_evasset_t *a = &sd->ev.as[i];
    if (!a->have_cmd || a->have_d2c || a->cmd_src != QS_CMD_DECISION) return 0;
    int L = a->cmd_level < 1 ? 1 : a->cmd_level > 2 ? 2 : a->cmd_level;
    uint64_t td = sd->ev.t_dec_level[L];
    if (!td) return 0;
    int64_t d = (int64_t)a->t_cmd - (int64_t)td;
    a->d2c_us = d >= 0 ? (d + 500) / 1000 : -((-d + 500) / 1000);
    a->have_d2c = 1;
    return 1;
}

/* ================================================================== handlers */
static void on_trigger(qs_sd_t *sd, const qs_trigger_status_t *m, uint64_t now)
{
    int st = m->source;
    if (st >= sd->n_st) { sd->n_bad++; return; }
    if (ev_for(sd, m->event_seq, m->event_ns, now) < 0) return;
    qs_sd_event_t *e = &sd->ev;
    int dup = 0;
    for (int i = 0; i < e->npick; i++) if (e->pick[i].st == st) dup = 1;
    if (!dup && e->npick < QS_SD_MAX_ST) {
        e->pick[e->npick].st = st;
        e->pick[e->npick].t = m->t_ns;
        e->pick[e->npick].ratio = m->ratio;
        e->npick++;
    }
    BEGIN("trigger");
    qs_jw_key(w, "event_id");  qs_jw_str(w, e->id);
    qs_jw_key(w, "station");   qs_jw_str(w, sd->st_id[st]);
    qs_jw_key(w, "t_trigger"); qs_jw_u64s(w, m->t_ns);
    qs_jw_key(w, "ratio");     qs_jw_fix(w, m->ratio, 2);
    BROADCAST();
}

static void on_decision(qs_sd_t *sd, const qs_decision_status_t *d, uint64_t now)
{
    if (ev_for(sd, d->event_seq, d->event_ns, now) < 0) return;
    qs_sd_event_t *e = &sd->ev;
    int L = d->level < 0 ? 0 : d->level > 2 ? 2 : d->level;
    if (e->ndec == 0) {
        e->t_dec_first = d->t_ns;
        e->vote_k = d->vote_k;
        e->vote_n = d->vote_n;
        take_link(sd);
    }
    e->ndec++;
    for (int l = 1; l <= L; l++) if (!e->t_dec_level[l]) e->t_dec_level[l] = d->t_ns;
    if (L >= e->level) { e->level = L; e->mode = d->mode; }
    if (isfinite(d->est_mmi) && d->est_mmi > e->est_mmi_max) e->est_mmi_max = d->est_mmi;
    e->est_mmi = d->est_mmi;
    if (d->mode_fallback) e->fallback = 1;
    int newly_ai = d->escalated_by_ai && !e->escalated;
    if (d->escalated_by_ai) e->escalated = 1;
    e->settings_rev = d->settings_rev;
    e->ended = 0;
    sd->level = e->level;
    {
        BEGIN("decision");
        qs_jw_key(w, "event_id");        qs_jw_str(w, e->id);
        qs_jw_key(w, "level");           qs_jw_i64(w, L);
        qs_jw_key(w, "mode");            qs_jw_str(w, mode_name(d->mode));
        qs_jw_key(w, "est_mmi");         qs_jw_fix(w, d->est_mmi, 2);
        qs_jw_key(w, "t_decision");      qs_jw_u64s(w, d->t_ns);
        qs_jw_key(w, "mode_fallback");   qs_jw_bool(w, d->mode_fallback);
        qs_jw_key(w, "escalated_by_ai"); qs_jw_bool(w, d->escalated_by_ai);
        qs_jw_key(w, "settings_rev");    qs_jw_u64(w, d->settings_rev);
        BROADCAST();
    }
    /* commands that reached statusd before the decision did (separate links) */
    for (int i = 0; i < sd->line.n_as; i++) compute_d2c(sd, i);
    budget_line(sd, now, 0);
    if (newly_ai) fc_accepted(sd, now);
}

static void asset_line(qs_sd_t *sd, uint64_t now, int i, int cmd_line)
{
    const struct qs_asset_st *a = &sd->as[i].a;
    const char *state = qs_asset_state_name(a->kind, a->state);
    BEGIN("asset");
    if (sd->ev.open) { qs_jw_key(w, "event_id"); qs_jw_str(w, sd->ev.id); }
    qs_jw_key(w, "asset"); qs_jw_str(w, sd->line.as[i].id);
    if (a->t_cmd_ns) { qs_jw_key(w, "t_cmd"); qs_jw_u64s(w, a->t_cmd_ns); }
    if (a->t_safe_ns) { qs_jw_key(w, "t_safe"); qs_jw_u64s(w, a->t_safe_ns); }
    if (cmd_line && sd->ev.open && sd->ev.as[i].have_d2c && sd->ev.as[i].t_cmd == a->t_cmd_ns) {
        qs_jw_key(w, "decide_to_cmd_us");
        qs_jw_i64(w, sd->ev.as[i].d2c_us);
    }
    qs_jw_key(w, "state"); qs_jw_str(w, state);
    if (a->kind == QS_AK_TRAIN || a->kind == QS_AK_ESCALATOR) { qs_jw_key(w, "speed_kmh"); qs_jw_fix(w, a->speed_kmh, 1); }
    if (a->kind == QS_AK_ELEVATOR && a->floor >= 0) { qs_jw_key(w, "floor"); qs_jw_i64(w, a->floor); }
    if (a->kind == QS_AK_TRAIN) {
        qs_jw_key(w, "pos_km"); qs_jw_fix(w, a->pos_km, 4);
        qs_jw_key(w, "dir");    qs_jw_i64(w, a->dir >= 0 ? 1 : -1);
    }
    if (a->state == QS_AS_FAULT) { qs_jw_key(w, "fault_why"); qs_jw_i64(w, a->fault_why); }
    BROADCAST();
    snprintf(sd->as[i].last_state, sizeof sd->as[i].last_state, "%s", state);
    sd->as[i].last_t_cmd = a->t_cmd_ns;
    sd->as[i].last_t_safe = a->t_safe_ns;
    sd->as[i].emitted = 1;
}

static int on_asset(qs_sd_t *sd, const qs_status_t *s, uint64_t now)
{
    char id[QS_ASSET_ID_MAX];
    bounded(id, sizeof id, s->u.asset.id, sizeof s->u.asset.id);
    int i = asset_index(sd, id);
    if (i < 0) return -1;
    qs_sd_asset_t *as = &sd->as[i];
    int first = !as->have;
    as->have = 1;
    as->rx_ns = now;
    as->a = s->u.asset;
    bounded(as->a.id, sizeof as->a.id, s->u.asset.id, sizeof s->u.asset.id);
    if (first) {
        snprintf(as->last_state, sizeof as->last_state, "%s", qs_asset_state_name(as->a.kind, as->a.state));
        as->last_t_cmd = as->a.t_cmd_ns;
        as->last_t_safe = as->a.t_safe_ns;
    }
    int newd2c = 0;
    qs_sd_event_t *e = &sd->ev;
    if (e->open && as->a.t_cmd_ns && as->a.t_cmd_ns >= e->event_ns) {
        qs_sd_evasset_t *ea = &e->as[i];
        if (!ea->have_cmd || ea->t_cmd != as->a.t_cmd_ns) {
            ea->have_cmd = 1;
            ea->have_d2c = 0;
            ea->t_cmd = as->a.t_cmd_ns;
            ea->cmd_src = as->a.cmd_src;
            ea->cmd_level = as->a.cmd_level;
        }
        if (as->a.t_safe_ns) ea->t_safe = as->a.t_safe_ns;
        newd2c = compute_d2c(sd, i);
    }
    const char *state = qs_asset_state_name(as->a.kind, as->a.state);
    int cmd_changed = as->a.t_cmd_ns != as->last_t_cmd;
    int changed = strcmp(state, as->last_state) || cmd_changed || as->a.t_safe_ns != as->last_t_safe;
    if ((first && e->open && as->a.t_cmd_ns && as->a.t_cmd_ns >= e->event_ns) || (!first && changed))
        asset_line(sd, now, i, cmd_changed || first);
    if (newd2c) budget_line(sd, now, 0);
    return 0;
}

static int on_health(qs_sd_t *sd, const qs_status_t *s, uint64_t now)
{
    int st = s->u.health.station;
    if (st >= sd->n_st) return -1;
    uint16_t f = s->u.health.flags;
    if (sd->ev.open) sd->ev.health_or[st] |= f;
    if (f == sd->st_flags[st]) return 0;
    sd->st_flags[st] = f;
    BEGIN("health");
    qs_jw_key(w, "station"); qs_jw_str(w, sd->st_id[st]);
    qs_jw_key(w, "flags");   qs_jw_u64(w, f);
    BROADCAST();
    return 0;
}

static void on_note(qs_sd_t *sd, const qs_det_note_t *n, uint64_t now)
{
    if (n->kind == QS_DN_SETTINGS) {
        if (!sd->pending || (uint32_t)n->b != sd->rev_pending) return;   /* not ours (e.g. start-up note) */
        if (n->a == QS_DN_SETTINGS_DEFERRED) {
            /* valid, held by the detector until its open event closes (H2b): still pending; the
             * settings line keeps the active object and says which revision waits */
            char text[sizeof n->text + 1];
            bounded(text, sizeof text, n->text, sizeof n->text);
            settings_line(sd, now, sd->emit, sd->emit_ctx, &sd->set, sd->settings_rev, 2, sd->rev_pending, text);
            return;
        }
        sd->pending = 0;
        if (n->a == 1) {
            sd->set = sd->set_pending;
            sd->settings_rev = sd->rev_pending;
            settings_line(sd, now, sd->emit, sd->emit_ctx, &sd->set, sd->settings_rev, 0, 0, NULL);
        } else {
            char text[sizeof n->text + 1];
            bounded(text, sizeof text, n->text, sizeof n->text);
            sd->want_conf_write = 1;      /* the file holds what the detector refused: put the old one back */
            settings_line(sd, now, sd->emit, sd->emit_ctx, &sd->set, sd->settings_rev, 1, sd->rev_pending, text);
        }
        return;
    }
    if (n->kind == QS_DN_ESC_ACCEPTED) {
        if (ev_is(&sd->ev, n->event_seq, n->event_ns)) fc_accepted(sd, now);
        return;
    }
    if (n->kind == QS_DN_EVENT_END) {
        qs_sd_event_t *e = &sd->ev;
        if (ev_is(e, n->event_seq, n->event_ns)) {
            e->ended = 1;
            e->final_level = n->a;
            sd->level = 0;
            if (!e->replay) ev_close(sd, now);
        } else if (ev_closed(sd, n->event_seq, n->event_ns)) sd->n_late++;
    }
}

void qs_sd_on_replay(qs_sd_t *sd, const qs_replay_status_t *r, const qs_event_meta_t *meta, uint64_t now)
{
    char corpus[sizeof sd->replay_corpus];
    bounded(corpus, sizeof corpus, r->corpus_id, sizeof r->corpus_id);
    if (r->phase == QS_REPLAY_START) {
        if (sd->ev.open) ev_close(sd, now);      /* a live event in progress */
        sd->replay_active = 1;
        snprintf(sd->replay_corpus, sizeof sd->replay_corpus, "%s", corpus);
        sd->replay_t0_ns = r->t0_ns;
        sd->replay_speed = isfinite(r->speed) && r->speed > 0 ? r->speed : 1.0f;
        sd->meta_have = meta != NULL;
        if (meta) sd->meta = *meta;
        else memset(&sd->meta, 0, sizeof sd->meta);
        BEGIN("replay");
        qs_jw_key(w, "phase");     qs_jw_str(w, "start");
        qs_jw_key(w, "corpus_id"); qs_jw_str(w, corpus);
        BROADCAST();
        return;
    }
    char evid[QS_SD_ID_MAX] = "";
    if (sd->ev.open) {
        snprintf(evid, sizeof evid, "%s", sd->ev.id);
        ev_close(sd, now);
    }
    sd->replay_active = 0;
    BEGIN("replay");
    qs_jw_key(w, "phase"); qs_jw_str(w, "end");
    if (evid[0]) { qs_jw_key(w, "event_id"); qs_jw_str(w, evid); }
    qs_jw_key(w, "corpus_id"); qs_jw_str(w, corpus);
    if (r->phase == QS_REPLAY_ABORT) { qs_jw_key(w, "aborted"); qs_jw_bool(w, 1); }
    BROADCAST();
}

static void on_process(qs_sd_t *sd, const qs_process_status_t *p, uint64_t now)
{
    char name[sizeof sd->proc[0].name];
    bounded(name, sizeof name, p->name, sizeof p->name);
    if (!name[0]) { sd->n_bad++; return; }
    for (const char *c = name; *c; c++)       /* procs.conf names: keeps the line within QS_SD_PROCLINE_MAX */
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '_' || *c == '.' ||
              *c == '-')) { sd->n_bad++; return; }
    int slot = -1, free_ = -1;
    for (int i = 0; i < QS_SD_MAX_PROC; i++) {
        if (sd->proc[i].used && !strcmp(sd->proc[i].name, name)) slot = i;
        if (!sd->proc[i].used && free_ < 0) free_ = i;
    }
    if (slot < 0) {
        if (free_ < 0) { sd->n_bad++; return; }
        slot = free_;
        memset(&sd->proc[slot], 0, sizeof sd->proc[slot]);
        sd->proc[slot].state = -1;
    }
    qs_sd_proc_t *q = &sd->proc[slot];
    if (q->used && q->pid == p->pid && q->prio == p->prio && q->policy == p->policy && q->state == p->state &&
        q->restarts == p->restarts && q->last_restart_ns == p->last_restart_ns && q->backoff_ms == p->backoff_ms &&
        q->flags == p->flags) return;
    q->used = 1;
    snprintf(q->name, sizeof q->name, "%s", name);
    q->pid = p->pid;
    q->prio = p->prio;
    q->policy = p->policy;
    q->state = p->state;
    q->restarts = p->restarts;
    q->last_restart_ns = p->last_restart_ns;
    q->backoff_ms = p->backoff_ms;
    q->flags = p->flags & (QS_PROC_F_STORM | QS_PROC_F_OPTIONAL | QS_PROC_F_MISSING);
    process_line(sd, now, q, sd->emit, sd->emit_ctx);
}

static void on_drill(qs_sd_t *sd, const qs_drill_status_t *d, uint64_t now)
{
    char name[sizeof d->name + 1], detail[sizeof d->detail + 1];
    bounded(name, sizeof name, d->name, sizeof d->name);
    bounded(detail, sizeof detail, d->detail, sizeof d->detail);
    sd->drill_active = d->phase == QS_DRILL_START;
    BEGIN("drill");
    qs_jw_key(w, "phase"); qs_jw_str(w, d->phase == QS_DRILL_START ? "start" : "end");
    qs_jw_key(w, "name");  qs_jw_str(w, name);
    if (d->phase != QS_DRILL_START && d->result != QS_DRILL_NONE) {
        qs_jw_key(w, "result");
        qs_jw_str(w, d->result == QS_DRILL_PASS ? "pass" : "fail");
    }
    if (detail[0]) { qs_jw_key(w, "detail"); qs_jw_str(w, detail); }
    BROADCAST();
}

int qs_sd_dispatch(qs_sd_t *sd, const void *msg, size_t len, uint64_t now)
{
    uint16_t type;
    if (len < sizeof type) { sd->n_bad++; return -1; }
    memcpy(&type, msg, sizeof type);
#define TAKE(T, var) T var; if (len < sizeof(T)) { sd->n_bad++; return -1; } memcpy(&var, msg, sizeof(T))
    switch (type) {
    case QS_ST_TRIGGER: { TAKE(qs_trigger_status_t, m); on_trigger(sd, &m, now); return 0; }
    case QS_ST_DECISION: { TAKE(qs_decision_status_t, m); on_decision(sd, &m, now); return 0; }
    case QS_ST_ASSET: { TAKE(qs_status_t, m); if (on_asset(sd, &m, now) < 0) { sd->n_bad++; return -1; } return 0; }
    case QS_ST_HEALTH: { TAKE(qs_status_t, m); if (on_health(sd, &m, now) < 0) { sd->n_bad++; return -1; } return 0; }
    case QS_ST_DETNOTE: { TAKE(qs_det_note_t, m); on_note(sd, &m, now); return 0; }
    case QS_ST_REPLAY: { TAKE(qs_replay_status_t, m); qs_sd_on_replay(sd, &m, NULL, now); return 0; }
    case QS_ST_PROCESS: { TAKE(qs_process_status_t, m); on_process(sd, &m, now); return 0; }
    case QS_ST_DRILL: { TAKE(qs_drill_status_t, m); on_drill(sd, &m, now); return 0; }
    case QS_ST_FORECAST: { TAKE(qs_forecast_status_t, m); if (on_forecast(sd, &m, now) < 0) { sd->n_bad++; return -1; } return 0; }
    case QS_ST_BUDGET: return 0;     /* reserved (scheduling budget report): not on the wire yet */
    }
#undef TAKE
    sd->n_bad++;
    return -1;
}

/* ================================================================== periodic */
void qs_sd_tick(qs_sd_t *sd, uint64_t now)
{
    if (sd->last_state_ns && now - sd->last_state_ns < QS_SD_STATE_MIN_NS) return;
    sd->last_state_ns = now;
    BEGIN("state");
    qs_jw_key(w, "level");     qs_jw_i64(w, sd->level);
    qs_jw_key(w, "detecting"); qs_jw_bool(w, sd->ev.open && !sd->ev.ended);
    if (sd->ev.open) { qs_jw_key(w, "event_id"); qs_jw_str(w, sd->ev.id); }
    qs_jw_key(w, "stations");
    qs_jw_arr(w);
    for (int i = 0; i < sd->n_st; i++) {
        qs_jw_obj(w);
        qs_jw_key(w, "id");    qs_jw_str(w, sd->st_id[i]);
        qs_jw_key(w, "flags"); qs_jw_u64(w, sd->st_flags[i]);
        qs_jw_key(w, "ratio"); qs_jw_fix(w, sd->st_ratio[i], 2);
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    qs_jw_key(w, "assets");
    qs_jw_arr(w);
    for (int i = 0; i < sd->line.n_as; i++) {
        const qs_sd_asset_t *as = &sd->as[i];
        if (!as->have) continue;
        qs_jw_obj(w);
        qs_jw_key(w, "id"); qs_jw_str(w, sd->line.as[i].id);
        if (now > as->rx_ns && now - as->rx_ns > QS_SD_ASSET_STALE_NS) {
            qs_jw_key(w, "state"); qs_jw_str(w, "offline");   /* no status for 1 s: the console shows it as a fault */
        } else {
            const struct qs_asset_st *a = &as->a;
            qs_jw_key(w, "state"); qs_jw_str(w, qs_asset_state_name(a->kind, a->state));
            if (a->kind == QS_AK_TRAIN || a->kind == QS_AK_ESCALATOR) { qs_jw_key(w, "speed_kmh"); qs_jw_fix(w, a->speed_kmh, 1); }
            if (a->kind == QS_AK_ELEVATOR && a->floor >= 0) { qs_jw_key(w, "floor"); qs_jw_i64(w, a->floor); }
            if (a->kind == QS_AK_TRAIN) {
                qs_jw_key(w, "pos_km"); qs_jw_fix(w, a->pos_km, 4);
                qs_jw_key(w, "dir");    qs_jw_i64(w, a->dir >= 0 ? 1 : -1);
            }
        }
        qs_jw_obj_end(w);
    }
    qs_jw_arr_end(w);
    qs_jw_key(w, "settings_rev"); qs_jw_u64(w, sd->settings_rev);
    BROADCAST();
}

void qs_sd_wave(qs_sd_t *sd, uint64_t now, int st, uint64_t t0, const float *z, int nz, float ratio, int64_t link_ns)
{
    if (st < 0 || st >= sd->n_st) return;
    sd->st_ratio[st] = isfinite(ratio) ? ratio : 0;
    if (link_ns >= 0) { sd->st_link_ns[st] = link_ns; sd->st_link_have[st] = 1; }
    if (nz <= 0) return;
    BEGIN("wave");
    qs_jw_key(w, "station"); qs_jw_str(w, sd->st_id[st]);
    qs_jw_key(w, "t0");      qs_jw_u64s(w, t0);
    qs_jw_key(w, "rate_hz"); qs_jw_u64(w, QS_RATE_HZ / 2);
    qs_jw_key(w, "z");
    qs_jw_arr(w);
    for (int i = 0; i < nz; i++) qs_jw_sig(w, z[i], 6);
    qs_jw_arr_end(w);
    qs_jw_key(w, "ratio");   qs_jw_fix(w, ratio, 2);
    BROADCAST();
}

/* ================================================================== settings / busy */
int qs_sd_busy(const qs_sd_t *sd) { return sd->replay_active || sd->drill_active; }

int qs_sd_settings_prepare(qs_sd_t *sd, const qs_settings_patch_t *p, qs_det_settings_t *out, const char **why)
{
    if (qs_sd_busy(sd)) { *why = "a replay or drill is running"; return QS_E_BUSY; }
    const qs_det_settings_t *base = sd->pending ? &sd->set_pending : &sd->set;
    return qs_settings_merge(base, p, sd->n_st, out, why);
}

uint32_t qs_sd_settings_commit(qs_sd_t *sd, const qs_det_settings_t *s, int detector_reached, uint64_t now)
{
    uint32_t rev = ++sd->rev_counter;
    if (detector_reached) {
        sd->pending = 1;
        sd->set_pending = *s;
        sd->set_pending.rev = rev;
        sd->rev_pending = rev;
    } else {
        sd->pending = 0;
        sd->set = *s;
        sd->set.rev = rev;
        sd->settings_rev = rev;
        settings_line(sd, now, sd->emit, sd->emit_ctx, &sd->set, rev, 0, 0, NULL);
    }
    return rev;
}
