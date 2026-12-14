/* QuakeStop detector core (portable C11); the decision rules are documented in detector_core.h. */
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include "detector_core.h"
#include "qs_time.h"

#define SAMPLE_NS (QS_NS_PER_S / QS_RATE_HZ)

/* ------------------------------------------------------------------ settings */
void qs_det_settings_default(qs_det_settings_t *s)
{
    memset(s, 0, sizeof *s);
    s->sta_s = QS_STA_S_DEFAULT;
    s->lta_s = QS_LTA_S_DEFAULT;
    s->trig_ratio = QS_TRIG_RATIO_DEFAULT;
    s->detrig_ratio = QS_DETRIG_RATIO_DEFAULT;
    s->vote_k = QS_VOTE_K_DEFAULT;
    s->vote_window_s = (float)QS_VOTE_WINDOW_S;
    s->mmi_stop = QS_MMI_STOP_DEFAULT;
    s->mmi_slow = QS_MMI_SLOW_DEFAULT;
    s->mode = QS_CFG_DENSE;
    s->event_close_s = QS_DET_CLOSE_S_DEFAULT;
    s->spike_veto = 0;
    s->glitch_veto = 1;
    s->rev = 0;
}

static int in_range(float v, float lo, float hi) { return v >= lo && v <= hi; }   /* NaN -> 0 */

int qs_det_settings_validate(const qs_det_settings_t *s, const char **err)
{
    const char *e = NULL;
    if (!in_range(s->sta_s, 0.05f, 2.0f)) e = "sta_s out of range [0.05, 2]";
    else if (!in_range(s->lta_s, 2.0f, 120.0f) || s->lta_s < 5.0f * s->sta_s) e = "lta_s out of range [2, 120] or < 5 sta_s";
    else if (!in_range(s->trig_ratio, 2.0f, 10.0f)) e = "trig_ratio out of range [2, 10]";
    else if (!in_range(s->detrig_ratio, 1.0f, 10.0f) || !(s->detrig_ratio < s->trig_ratio)) e = "detrig_ratio out of range [1, trig_ratio)";
    else if (s->vote_k < 1 || s->vote_k > QS_DET_MAX_ST) e = "vote_k out of range [1, 32]";
    else if (!in_range(s->vote_window_s, 0.5f, 30.0f)) e = "vote_window_s out of range [0.5, 30]";
    else if (!in_range(s->mmi_slow, 3.0f, 6.0f)) e = "mmi_slow out of range [3, 6]";
    else if (!in_range(s->mmi_stop, 4.0f, 7.0f) || !(s->mmi_stop > s->mmi_slow)) e = "mmi_stop out of range [4, 7] or <= mmi_slow";
    else if (s->mode != QS_CFG_DENSE && s->mode != QS_CFG_ONSITE) e = "mode must be dense or onsite";
    else if (!in_range(s->event_close_s, 5.0f, 600.0f)) e = "event_close_s out of range [5, 600]";
    else if (s->spike_veto != 0 && s->spike_veto != 1) e = "spike_veto must be 0 or 1";
    else if (s->glitch_veto != 0 && s->glitch_veto != 1) e = "glitch_veto must be 0 or 1";
    if (err) *err = e;
    return e ? -1 : 0;
}

static char *trim(char *s)
{
    while (*s && isspace((unsigned char)*s)) s++;
    size_t n = strlen(s);
    while (n > 0 && isspace((unsigned char)s[n - 1])) s[--n] = 0;
    return s;
}

static int parse_float(const char *v, float *out)
{
    if (!*v) return -1;
    char *end;
    errno = 0;
    double x = strtod(v, &end);
    if (*end || errno || !isfinite(x)) return -1;
    *out = (float)x;
    return 0;
}

static int parse_int(const char *v, int *out)
{
    if (!*v) return -1;
    char *end;
    errno = 0;
    long x = strtol(v, &end, 10);
    if (*end || errno || x < -1000000 || x > 1000000) return -1;
    *out = (int)x;
    return 0;
}

/* NET.STA, [A-Z0-9]{1,8}.[A-Z0-9]{1,8} */
static int valid_station(const char *s)
{
    const char *dot = strchr(s, '.');
    if (!dot) return 0;
    size_t a = (size_t)(dot - s), b = strlen(dot + 1);
    if (a < 1 || a > 8 || b < 1 || b > 8) return 0;
    for (const char *p = s; *p; p++)
        if (p != dot && !((*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9'))) return 0;
    return 1;
}

/* asset id for qs/asset/<id>: [A-Za-z0-9_-]{1,31} */
static int valid_asset(const char *s)
{
    size_t n = strlen(s);
    if (n < 1 || n >= QS_DET_NAME_MAX) return 0;
    for (; *s; s++)
        if (!(isalnum((unsigned char)*s) || *s == '_' || *s == '-')) return 0;
    return 1;
}

static int parse_list(char *v, char out[][QS_DET_NAME_MAX], int *n, int (*valid)(const char *))
{
    int k = 0;
    char *save = NULL;
    for (char *tok = strtok_r(v, ",", &save); tok; tok = strtok_r(NULL, ",", &save)) {
        tok = trim(tok);
        if (!*tok) continue;
        if (k == QS_DET_MAX_ST || !valid(tok)) return -1;
        snprintf(out[k++], QS_DET_NAME_MAX, "%s", tok);
    }
    if (k == 0) return -1;
    *n = k;
    return 0;
}

int qs_det_conf_parse(const char *text, qs_det_conf_t *out, char *err, size_t errlen)
{
    char line[512];
    int lineno = 0;
    const char *p = text;
    while (*p) {
        size_t n = strcspn(p, "\n");
        lineno++;
        if (n >= sizeof line) { snprintf(err, errlen, "line %d: too long", lineno); return -1; }
        memcpy(line, p, n);
        line[n] = 0;
        p += n;
        if (*p == '\n') p++;
        char *l = trim(line);
        if (!strncmp(l, "# settings_rev=", 15)) {   /* statusd stamps the revision it wrote (cmd.c) */
            char *end;
            unsigned long v = strtoul(l + 15, &end, 10);
            if (end != l + 15 && !*end && v <= 0xFFFFFFFFul) out->s.rev = (uint32_t)v;
            continue;
        }
        if (!*l || *l == '#') continue;
        char *eq = strchr(l, '=');
        if (!eq) { snprintf(err, errlen, "line %d: expected key=value", lineno); return -1; }
        *eq = 0;
        char *k = trim(l), *v = trim(eq + 1);
        qs_det_settings_t *s = &out->s;
        int bad = 0;
        if (!strcmp(k, "sta_s")) bad = parse_float(v, &s->sta_s);
        else if (!strcmp(k, "lta_s")) bad = parse_float(v, &s->lta_s);
        else if (!strcmp(k, "trig_ratio")) bad = parse_float(v, &s->trig_ratio);
        else if (!strcmp(k, "detrig_ratio")) bad = parse_float(v, &s->detrig_ratio);
        else if (!strcmp(k, "vote_k")) bad = parse_int(v, &s->vote_k);
        else if (!strcmp(k, "vote_window_s")) bad = parse_float(v, &s->vote_window_s);
        else if (!strcmp(k, "mmi_stop")) bad = parse_float(v, &s->mmi_stop);
        else if (!strcmp(k, "mmi_slow")) bad = parse_float(v, &s->mmi_slow);
        else if (!strcmp(k, "event_close_s")) bad = parse_float(v, &s->event_close_s);
        else if (!strcmp(k, "spike_veto")) bad = parse_int(v, &s->spike_veto);
        else if (!strcmp(k, "glitch_veto")) bad = parse_int(v, &s->glitch_veto);
        else if (!strcmp(k, "mode")) {
            if (!strcmp(v, "dense")) s->mode = QS_CFG_DENSE;
            else if (!strcmp(v, "onsite") || !strcmp(v, "sparse")) s->mode = QS_CFG_ONSITE;
            else bad = -1;
        }
        else if (!strcmp(k, "stations")) bad = parse_list(v, out->stations, &out->n_stations, valid_station);
        else if (!strcmp(k, "assets")) bad = parse_list(v, out->assets, &out->n_assets, valid_asset);
        else { snprintf(err, errlen, "line %d: unknown key '%.40s'", lineno, k); return -1; }
        if (bad) { snprintf(err, errlen, "line %d: bad value for %.40s", lineno, k); return -1; }
    }
    const char *e = NULL;
    if (qs_det_settings_validate(&out->s, &e) != 0) { snprintf(err, errlen, "%s", e); return -1; }
    return 0;
}

/* ------------------------------------------------------------------ intensity */
float qs_det_pgv_from_pd(float pd_cm)
{
    if (!(pd_cm > 0.0f)) return 0.0f;
    /* Wu & Kanamori (2005), Pd (cm) of the first 3 s of P (0.075 Hz high-passed displacement):
     * log10(PGV) = 0.920 log10(Pd) + 1.642, PGV in cm/s. */
    return (float)pow(10.0, 0.920 * log10((double)pd_cm) + 1.642);
}

float qs_det_mmi_from_pgv(float pgv_cms)
{
    if (!(pgv_cms > 0.0f)) return 0.0f;
    /* Worden et al. (2012) PGV -> MMI (cm/s): 3.78 + 1.47 log10(PGV) for log10(PGV) <= 0.53,
     * else 2.89 + 3.16 log10(PGV). */
    double l = log10((double)pgv_cms);
    return (float)(l <= 0.53 ? 3.78 + 1.47 * l : 2.89 + 3.16 * l);
}

float qs_det_mmi_from_pd(float pd_cm) { return qs_det_mmi_from_pgv(qs_det_pgv_from_pd(pd_cm)); }

float qs_det_onsite_mmi_offset(float pd_cm, float log10_pgv_offset)
{
    float pgv = qs_det_pgv_from_pd(pd_cm);
    return pgv > 0.0f ? qs_det_mmi_from_pgv(pgv * (float)pow(10.0, (double)log10_pgv_offset)) : 0.0f;
}

float qs_det_onsite_mmi(float pd_cm) { return qs_det_onsite_mmi_offset(pd_cm, QS_DET_PGV_LOG10_CA); }

/* ------------------------------------------------------------------ output queue */
static qs_det_msg_t *push(qs_det_t *d)
{
    if (d->q_count == QS_DET_OUTQ) {           /* drop the oldest; the glue pops after every call */
        d->q_head = (d->q_head + 1) % QS_DET_OUTQ;
        d->q_count--;
        d->q_dropped++;
    }
    qs_det_msg_t *m = &d->q[(d->q_head + d->q_count) % QS_DET_OUTQ];
    d->q_count++;
    memset(m, 0, sizeof *m);
    return m;
}

int qs_det_pop(qs_det_t *d, qs_det_msg_t *m)
{
    if (d->q_count == 0) return 0;
    *m = d->q[d->q_head];
    d->q_head = (d->q_head + 1) % QS_DET_OUTQ;
    d->q_count--;
    return 1;
}

static void note(qs_det_t *d, uint16_t kind, uint16_t source, uint16_t reason, int32_t a, int32_t b,
                 uint64_t now_wall, const char *fmt, ...)
{
    qs_det_msg_t *m = push(d);
    m->n.type = QS_ST_DETNOTE;
    m->n.source = source;
    m->n.event_seq = d->ev_open ? d->ev_seq : 0;
    m->n.event_ns = d->ev_open ? d->ev_ns : 0;
    m->n.t_ns = now_wall;
    m->n.kind = kind;
    m->n.reason = reason;
    m->n.a = a;
    m->n.b = b;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(m->n.text, sizeof m->n.text, fmt, ap);
    va_end(ap);
}

/* ------------------------------------------------------------------ core */
static int popcount32(uint32_t x) { int c = 0; for (; x; x &= x - 1) c++; return c; }

void qs_det_init(qs_det_t *d, const qs_det_settings_t *s, int n_stations)
{
    memset(d, 0, sizeof *d);
    const char *err;
    if (n_stations < 1) n_stations = 1;
    if (n_stations > QS_DET_MAX_ST) n_stations = QS_DET_MAX_ST;
    err = NULL;
    if (s && qs_det_settings_validate(s, &err) == 0 && s->vote_k > n_stations) err = QS_DET_ERR_K_ABOVE_N;
    if (s && !err) d->cfg = *s;
    else qs_det_settings_default(&d->cfg);
    if (d->cfg.vote_k > n_stations) d->cfg.vote_k = n_stations;    /* defaults with fewer stations */
    d->pol.mmi_stop = d->cfg.mmi_stop;
    d->pol.mmi_slow = d->cfg.mmi_slow;
    d->n = n_stations;
    for (int i = 0; i < d->n; i++) {
        qs_stalta_init(&d->st[i].sl, d->cfg.sta_s, d->cfg.lta_s, (float)QS_RATE_HZ);
        qs_onsite_init(&d->st[i].on, (float)QS_RATE_HZ);
    }
    d->fallback_state = 1;    /* nothing heard yet: dense not possible (first change is noted) */
    d->pgv_log10_offset = QS_DET_PGV_LOG10_CA;
    if (s && err) qs_det_settings_rejected(d, s->rev, err, 0);   /* defaults in use: say why */
}

void qs_det_settings_rejected(qs_det_t *d, uint32_t rev, const char *why, uint64_t now_wall)
{
    note(d, QS_DN_SETTINGS, 0, 0, 0, (int32_t)rev, now_wall, "settings rev %u rejected: %s (kept rev %u)",
         rev, why, d->cfg.rev);
}

static void settings_now(qs_det_t *d, const qs_det_settings_t *s, uint64_t now_wall)
{
    if (s->sta_s != d->cfg.sta_s || s->lta_s != d->cfg.lta_s)
        for (int i = 0; i < d->n; i++) qs_stalta_retune(&d->st[i].sl, s->sta_s, s->lta_s, (float)QS_RATE_HZ);
    d->cfg = *s;
    d->pol.mmi_stop = s->mmi_stop;
    d->pol.mmi_slow = s->mmi_slow;
    note(d, QS_DN_SETTINGS, 0, 0, 1, (int32_t)s->rev, now_wall, "settings rev %u applied (%s, k=%d)", s->rev,
         s->mode == QS_CFG_DENSE ? "dense" : "onsite", s->vote_k);
}

int qs_det_apply_settings(qs_det_t *d, const qs_det_settings_t *s, uint64_t now_wall, const char **err)
{
    const char *e = NULL;
    if (qs_det_settings_validate(s, &e) == 0 && s->vote_k > d->n) e = QS_DET_ERR_K_ABOVE_N;
    if (e) {
        if (err) *err = e;
        qs_det_settings_rejected(d, s->rev, e, now_wall);
        return -1;
    }
    if (err) *err = NULL;
    if (d->ev_open) {                    /* H2b: never change the rules of an event in progress */
        d->pending = 1;                  /* a later reload replaces an earlier pending one */
        d->pending_s = *s;
        note(d, QS_DN_SETTINGS, 0, 0, QS_DN_SETTINGS_DEFERRED, (int32_t)s->rev, now_wall,
             "settings rev %u deferred: event %u open, applied when it closes", s->rev, d->ev_seq);
        return 1;
    }
    d->pending = 0;
    settings_now(d, s, now_wall);
    return 0;
}

uint32_t qs_det_healthy_mask(const qs_det_t *d, uint64_t now_mono)
{
    uint32_t m = 0;
    for (int i = 0; i < d->n; i++) {
        const qs_det_station_t *s = &d->st[i];
        if (!s->have_pkt) continue;
        if (now_mono > s->last_rx_mono && now_mono - s->last_rx_mono > QS_STALE_NS) continue;   /* stale */
        if (now_mono < s->bad_until_mono) continue;                                           /* health hold */
        m |= 1u << i;
    }
    return m;
}

int qs_det_level(const qs_det_t *d) { return d->ev_open ? d->level : 0; }
uint32_t qs_det_event_seq(const qs_det_t *d) { return d->ev_open ? d->ev_seq : 0; }

static uint32_t eligible_mask(const qs_det_t *d, uint32_t healthy);

static void emit_decision(qs_det_t *d, int prev, int est_station, float est, uint32_t healthy,
                          uint64_t now_wall, uint64_t t_data)
{
    qs_det_msg_t *m = push(d);
    qs_decision_status_t *x = &m->d;
    x->type = QS_ST_DECISION;
    x->source = (uint16_t)(est_station < 0 ? 0 : est_station);
    x->event_seq = d->ev_seq;
    x->t_ns = now_wall;
    x->event_ns = d->ev_ns;
    x->t_data_ns = t_data;
    x->level = d->level;
    x->prev_level = prev;
    x->est_mmi = est;
    if (est_station >= 0) { x->pd_cm = d->st[est_station].pd_cm; x->tau_c_s = d->st[est_station].tau_c_s; }
    uint32_t picks = 0;
    for (int i = 0; i < d->n; i++) if (d->st[i].trig_ns) picks |= 1u << i;
    x->picks_mask = picks;
    x->healthy_mask = healthy;
    x->n_picks = (uint16_t)popcount32(picks & eligible_mask(d, healthy));
    x->vote_k = (uint8_t)d->cfg.vote_k;
    x->vote_n = (uint8_t)d->n;
    x->mode = (uint8_t)d->mode;
    x->mode_fallback = (uint8_t)d->fallback;
    x->escalated_by_ai = (uint8_t)d->escalated;
    x->cfg_mode = (uint8_t)d->cfg.mode;
    x->settings_rev = d->cfg.rev;
}

/* max on-site estimate over healthy triggered stations with a full window; -1 if none */
static int best_estimate(const qs_det_t *d, uint32_t healthy, float *est)
{
    int best = -1;
    for (int i = 0; i < d->n; i++) {
        const qs_det_station_t *s = &d->st[i];
        if (!((healthy >> i) & 1u) || !s->trig_ns || !s->has_est) continue;
        if (best < 0 || s->est_mmi > *est) { best = i; *est = s->est_mmi; }
    }
    return best;
}

static void track_fallback(qs_det_t *d, uint32_t healthy, uint64_t now_wall)
{
    if (d->cfg.mode != QS_CFG_DENSE) { d->fallback_state = 0; return; }
    int fb = !qs_vote_possible(d->n, d->cfg.vote_k, healthy);
    if (fb == d->fallback_state) return;
    d->fallback_state = fb;
    int h = popcount32(healthy);
    if (fb) note(d, QS_DN_FALLBACK, 0, 0, 1, h, now_wall, "dense -> on-site fallback: %d healthy < k=%d", h, d->cfg.vote_k);
    else    note(d, QS_DN_FALLBACK, 0, 0, 0, h, now_wall, "dense mode restored: %d healthy >= k=%d", h, d->cfg.vote_k);
}

/* healthy stations whose current pick is not spike-vetoed: may decide and vote */
static uint32_t eligible_mask(const qs_det_t *d, uint32_t healthy)
{
    uint32_t m = healthy;
    for (int i = 0; i < d->n; i++) if (d->st[i].veto) m &= ~(1u << i);
    return m;
}

/* Vote: a passing cluster is >= k eligible picks within vote_window of the cluster's first pick
 * (picks no later than now). Only a member of a passing cluster may supply the estimate: a stray
 * pick (e.g. a glitch) outside every passing cluster cannot decide through someone else's vote.
 * Returns the member with the largest estimate over all passing clusters (-1 if none has one;
 * *passed tells whether any cluster passed). */
static int cluster_estimate(const qs_det_t *d, uint32_t elig, uint64_t now, float *est, int *passed)
{
    uint64_t w = qs_ns_from_s(d->cfg.vote_window_s);
    int best = -1;
    *passed = 0;
    for (int i = 0; i < d->n; i++) {
        uint64_t t0 = d->st[i].trig_ns;
        if (!((elig >> i) & 1u) || !t0 || t0 > now) continue;
        uint32_t members = 0;
        int cnt = 0;
        for (int j = 0; j < d->n; j++) {
            uint64_t tj = d->st[j].trig_ns;
            if (!((elig >> j) & 1u) || !tj || tj > now || tj < t0 || tj - t0 > w) continue;
            members |= 1u << j;
            cnt++;
        }
        if (cnt < d->cfg.vote_k) continue;
        *passed = 1;
        for (int j = 0; j < d->n; j++)
            if (((members >> j) & 1u) && d->st[j].has_est && (best < 0 || d->st[j].est_mmi > *est)) {
                best = j;
                *est = d->st[j].est_mmi;
            }
    }
    return best;
}

static void evaluate(qs_det_t *d, uint64_t now_wall, uint64_t now_mono, uint64_t t_data)
{
    uint32_t healthy = qs_det_healthy_mask(d, now_mono);
    d->last_healthy = healthy;
    track_fallback(d, healthy, now_wall);
    if (!d->ev_open) return;
    uint32_t elig = eligible_mask(d, healthy);
    int dense = d->cfg.mode == QS_CFG_DENSE;
    int vote = dense && qs_vote_possible(d->n, d->cfg.vote_k, healthy);
    float est = 0.0f;
    int src;
    if (vote) {
        /* the vote compares sample times: "now" is the newest sample (packets may be stamped on
         * arrival before their last sample's time) */
        uint64_t vnow = t_data > now_wall ? t_data : now_wall;
        int passed;
        src = cluster_estimate(d, elig, vnow, &est, &passed);
    } else {
        src = best_estimate(d, elig, &est);
    }
    if (src < 0) return;
    int lvl = qs_level(est, &d->pol);
    if (lvl <= d->level) return;                       /* never down, never the same twice */
    int prev = d->level;
    d->level = lvl;
    d->mode = vote ? QS_DMODE_VOTE : QS_DMODE_ONSITE;
    d->fallback = vote ? 0 : dense;
    d->decisions++;
    emit_decision(d, prev, src, est, healthy, now_wall, t_data);
}

static void clear_pick(qs_det_station_t *s)
{
    s->trig_ns = 0;
    s->window = 0;
    s->has_est = 0;
    s->veto = 0;
    s->pd_cm = s->tau_c_s = s->est_mmi = 0.0f;
}

static void close_event(qs_det_t *d, uint64_t now_wall, const char *why)
{
    note(d, QS_DN_EVENT_END, 0, 0, d->level, d->escalated, now_wall, "event %u closed at level %d: %s%s",
         d->ev_seq, d->level, why, d->escalated ? " (escalated by AI)" : "");
    d->ev_open = 0;
    d->level = 0;
    d->mode = 0;
    d->fallback = 0;
    d->escalated = 0;
    for (int i = 0; i < d->n; i++) clear_pick(&d->st[i]);
    if (d->pending) {                    /* the reload deferred during the event (validated then) */
        d->pending = 0;
        settings_now(d, &d->pending_s, now_wall);
    }
}

/* A pick must stay usable while a later pick can still join it in a vote (vote window) and
 * that later pick's on-site window completes: vote_window + on-site window + margin. */
static uint64_t pick_life_ns(const qs_det_t *d)
{
    return qs_ns_from_s(d->cfg.vote_window_s + QS_ONSITE_WINDOW_S + QS_DET_PICK_MARGIN_S);
}

/* Before anything is decided, a pick expires once it is older than the pick life, measured in its
 * own station's data time (that station's newest sample - the pick), so a station with a skewed
 * clock or extra latency cannot age the others' picks. A station that has gone silent (nothing for
 * > QS_STALE_NS) or is excluded is aged on the monotonic clock as well (pick processed + life). Expiry re-arms the station so it can
 * pick the next arrival afresh (e.g. the mainshock after a foreshock or a noise trigger). An
 * undecided event left with no live pick closes ("no consensus"). Picks of a decided event never
 * expire. */
static void expire_picks(qs_det_t *d, uint64_t now_mono, uint64_t now_wall)
{
    if (!d->ev_open || d->level > 0) return;
    uint64_t life = pick_life_ns(d);
    uint32_t healthy = qs_det_healthy_mask(d, now_mono);
    int live = 0;
    for (int i = 0; i < d->n; i++) {
        qs_det_station_t *s = &d->st[i];
        if (!s->trig_ns) continue;
        int old_data = s->last_sample_ns > s->trig_ns && s->last_sample_ns - s->trig_ns > life;
        /* silent (nothing for > QS_STALE_NS) or excluded (SKEW/STALE/GAP/FLAT): its data time is
         * stopped or untrusted, so the pick ages on mono */
        int silent = now_mono > s->last_rx_mono && now_mono - s->last_rx_mono > QS_STALE_NS;
        int excluded = !((healthy >> i) & 1u);
        int old_mono = (silent || excluded) && now_mono > s->pick_mono && now_mono - s->pick_mono > life;
        if (old_data || old_mono) {
            clear_pick(s);
            s->triggered = 0;   /* re-arm: the next ratio > trig_ratio is a new pick (e.g. the P
                                 * after a noise trigger whose ratio never fell below detrig) */
        } else live++;
    }
    if (!live) close_event(d, now_wall, "no consensus");
}

/* Impulse-duration statistics of |a| over [pick - 0.5 s, pick + 3 s] (a = z - running mean). */
static void impulse_stats(qs_det_station_t *s)
{
    int n = s->imp_n;
    float peak = 0.0f, top[5] = { 0 };
    double e_all = 0.0;
    for (int k = 0; k < n; k++) {
        float v = s->imp_win[k];
        if (v > peak) peak = v;
        e_all += (double)v * v;
        if (v > top[4]) {                 /* keep the 5 largest, descending */
            int j = 4;
            while (j > 0 && v > top[j - 1]) { top[j] = top[j - 1]; j--; }
            top[j] = v;
        }
    }
    int nh = 0;
    for (int k = 0; k < n; k++) if (s->imp_win[k] >= 0.5f * peak) nh++;
    double e5 = 0.0;
    for (int j = 0; j < 5; j++) e5 += (double)top[j] * top[j];
    s->imp_peak = peak;
    s->imp_nhalf = nh;
    s->imp_top5 = e_all > 0.0 ? (float)(e5 / e_all) : 0.0f;
    s->imp_done = 1;
}

static void spike_veto(qs_det_t *d, int i, uint64_t now_wall)
{
    qs_det_station_t *s = &d->st[i];
    if (!d->cfg.spike_veto || s->veto) return;
    s->veto = 1;
    d->vetoes++;
    note(d, QS_DN_SPIKE_VETO, (uint16_t)i, 0, 1, 0, now_wall,
         "station %d pick vetoed: QS_H_SPIKE within [pick - 0.5 s, pick + 3 s]", i);
}

static void on_trigger(qs_det_t *d, int i, uint64_t t_s, float ratio, uint64_t now_wall, uint64_t now_mono)
{
    qs_det_station_t *s = &d->st[i];
    /* an excluded station's trigger (e.g. the step after a data gap) is not a pick */
    if (!((qs_det_healthy_mask(d, now_mono) >> i) & 1u)) return;
    int first = 0;
    if (!d->ev_open) {
        d->ev_open = 1;
        d->ev_seq = d->ev_seq >= 0x7FFFFFu ? 1 : d->ev_seq + 1;
        d->ev_ns = t_s;
        d->level = 0;
        d->escalated = 0;
        d->events++;
        first = 1;
    }
    /* A re-trigger within QS_DET_FLUTTER_S of the pick is the same arrival (ratio flutter). A
     * later one (the station de-triggered and picked again: the real P after a noise pick, or the
     * mainshock after a foreshock that already decided) is a fresh pick with a fresh on-site
     * window. Decoupled from the (longer) pick life on purpose: a noise pick must not swallow a
     * real P arriving 3.5-6.5 s later. The level can only go up. */
    if (s->trig_ns && !(t_s > s->trig_ns && t_s - s->trig_ns > qs_ns_from_s(QS_DET_FLUTTER_S))) return;
    clear_pick(s);
    s->trig_ns = t_s;
    s->pick_mono = now_mono;
    s->window = qs_onsite_trigger(&s->on);
    /* glitch test buffer: the last 0.5 s (oldest first, the trigger sample last), then the window */
    s->imp_n = 0;
    s->imp_done = 0;
    for (uint32_t k = 0; k < QS_DET_IMP_PRE; k++)
        s->imp_win[s->imp_n++] = s->imp_pre[(s->imp_pre_i + k) % QS_DET_IMP_PRE];
    qs_det_msg_t *m = push(d);
    m->t.type = QS_ST_TRIGGER;
    m->t.source = (uint16_t)i;
    m->t.event_seq = d->ev_seq;
    m->t.t_ns = t_s;
    m->t.event_ns = d->ev_ns;
    m->t.ratio = ratio;
    m->t.flags = s->flags;
    m->t.first = (uint8_t)first;
    m->t.onsite_armed = (uint8_t)s->window;
    if (s->spike_end_ns && s->spike_end_ns + QS_DET_SPIKE_PRE_NS >= t_s) spike_veto(d, i, now_wall);
}

void qs_det_packet(qs_det_t *d, int i, const qs_pkt_t *p, uint64_t now_wall, uint64_t now_mono)
{
    if (i < 0 || i >= d->n || !p || p->n == 0 || p->n > QS_PKT_MAX) return;
    qs_det_station_t *s = &d->st[i];
    s->have_pkt = 1;
    s->last_rx_mono = now_mono;
    s->flags = p->flags;
    if (p->flags & QS_H_EXCLUDE_MASK) s->bad_until_mono = now_mono + QS_DET_HEALTH_HOLD_NS;
    if (p->flags & QS_H_SPIKE) {
        uint64_t p_end = p->t_origin_ns + (uint64_t)(p->n - 1) * SAMPLE_NS;
        s->spike_end_ns = p_end;
        /* a spike inside an existing pick's on-site window vetoes that pick */
        if (s->trig_ns && p_end + QS_DET_SPIKE_PRE_NS >= s->trig_ns &&
            p->t_origin_ns <= s->trig_ns + qs_ns_from_s(QS_ONSITE_WINDOW_S))
            spike_veto(d, i, now_wall);
    }
    for (uint16_t j = 0; j < p->n; j++) {
        float z = p->z[j];
        if (!isfinite(z)) continue;                    /* station_rm rejects these; belt and braces */
        uint64_t t_s = p->t_origin_ns + (uint64_t)j * SAMPLE_NS;
        float r = qs_stalta_push(&s->sl, z);
        qs_onsite_out_t out;
        qs_onsite_push(&s->on, z, &out);
        float a = fabsf(z - s->imp_mean);
        s->imp_mean += (z - s->imp_mean) * (1.0f / (10.0f * QS_RATE_HZ));
        if (s->trig_ns && !s->imp_done && s->imp_n >= QS_DET_IMP_PRE &&
            s->imp_n < QS_DET_IMP_PRE + QS_DET_IMP_POST)
            s->imp_win[s->imp_n++] = a;           /* after the pick */
        s->imp_pre[s->imp_pre_i] = a;
        s->imp_pre_i = (s->imp_pre_i + 1) % QS_DET_IMP_PRE;
        s->ratio = r;
        s->last_sample_ns = t_s;
        int changed = 0;
        if (s->window && s->trig_ns && !s->has_est && out.ready) {
            s->has_est = 1;
            impulse_stats(s);
            if (d->cfg.glitch_veto && s->imp_top5 >= QS_DET_GLITCH_TOP5 && !s->veto) {
                s->veto = 1;
                d->glitch_vetoes++;
                note(d, QS_DN_GLITCH_VETO, (uint16_t)i, 0, s->imp_nhalf, (int32_t)(s->imp_top5 * 1000.0f), now_wall,
                     "station %d pick vetoed: impulse (top-5 samples carry %.3f of the energy)", i, (double)s->imp_top5);
            }
            s->pd_cm = out.pd_cm;
            s->tau_c_s = out.tau_c_s;
            s->est_mmi = qs_det_onsite_mmi_offset(out.pd_cm, d->pgv_log10_offset);
            changed = 1;
        }
        if (!s->triggered && r > d->cfg.trig_ratio) {
            s->triggered = 1;
            on_trigger(d, i, t_s, r, now_wall, now_mono);
            changed = 1;
        } else if (s->triggered && r < d->cfg.detrig_ratio) {
            s->triggered = 0;
        }
        if (s->triggered) d->ev_active_mono = now_mono;
        if (changed) evaluate(d, now_wall, now_mono, t_s);
    }
    expire_picks(d, now_mono, now_wall);
}

void qs_det_tick(qs_det_t *d, uint64_t now_wall, uint64_t now_mono)
{
    /* newest sample of a HEALTHY station (a skewed, excluded clock must not set "now") */
    uint32_t h0 = qs_det_healthy_mask(d, now_mono);
    uint64_t t_data = 0;
    for (int i = 0; i < d->n; i++)
        if (((h0 >> i) & 1u) && d->st[i].last_sample_ns > t_data) t_data = d->st[i].last_sample_ns;
    evaluate(d, now_wall, now_mono, t_data);           /* health changes can enable a fallback decision */
    expire_picks(d, now_mono, now_wall);
    if (!d->ev_open) return;
    uint32_t healthy = qs_det_healthy_mask(d, now_mono);
    int active = 0;
    for (int i = 0; i < d->n; i++)
        if (d->st[i].triggered && ((healthy >> i) & 1u)) active = 1;   /* a stale station can't hold it open */
    if (active) { d->ev_active_mono = now_mono; return; }
    if (now_mono > d->ev_active_mono && now_mono - d->ev_active_mono >= qs_ns_from_s(d->cfg.event_close_s))
        close_event(d, now_wall, "quiet");
}

int qs_det_escalate(qs_det_t *d, int32_t value, uint64_t now_wall)
{
    uint32_t seq = QS_PV_SEQ(value);
    int req = (int)QS_PV_LO(value);
    int rc;
    if (!d->ev_open) rc = QS_ESC_NO_EVENT;
    else if (seq != 0 && seq != d->ev_seq) rc = QS_ESC_WRONG_EVENT;
    else if (d->level < 1) rc = QS_ESC_NO_DECISION;
    else if (req > 2) rc = QS_ESC_RANGE;
    else if (req <= d->level) rc = QS_ESC_NOT_HIGHER;
    else rc = QS_ESC_OK;
    static const char *why[] = { "accepted", "no event open", "no decision yet (the AI never creates one)",
                                 "not higher than the current level (the AI never lowers or cancels)",
                                 "level out of range", "pulse names another event" };
    if (rc != QS_ESC_OK) {
        d->esc_rejected++;
        note(d, QS_DN_ESC_REJECTED, 0, (uint16_t)rc, req, d->ev_open ? d->level : 0, now_wall,
             "escalate to %d (event %u) ignored: %s", req, seq, why[rc]);
        return rc;
    }
    int prev = d->level;
    d->level = req;
    d->mode = QS_DMODE_FORECAST;
    d->escalated = 1;
    d->esc_accepted++;
    note(d, QS_DN_ESC_ACCEPTED, 0, QS_ESC_OK, req, prev, now_wall, "escalate %d -> %d accepted (event %u)",
         prev, req, d->ev_seq);
    uint32_t healthy = d->last_healthy;              /* as of the last evaluation (<= 100 ms old) */
    float est = 0.0f;
    uint64_t t_data = 0;
    for (int i = 0; i < d->n; i++)
        if (((healthy >> i) & 1u) && d->st[i].last_sample_ns > t_data) t_data = d->st[i].last_sample_ns;
    int src = best_estimate(d, eligible_mask(d, healthy), &est);       /* the deterministic estimate, for the record */
    emit_decision(d, prev, src, est, healthy, now_wall, t_data);
    return QS_ESC_OK;
}

/* ------------------------------------------------------------------ settings.conf reading */
int qs_det_conf_read(const char *path, char *buf, size_t cap, char *err, size_t errlen)
{
    if (cap < 2) { snprintf(err, errlen, "%s: buffer too small", path); return -1; }
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (fd == -1) { snprintf(err, errlen, "%s: %s", path, strerror(errno)); return -1; }
    struct stat st;
    const char *bad = NULL;
    if (fstat(fd, &st) == -1) bad = strerror(errno);
    else if (!S_ISREG(st.st_mode)) bad = "not a regular file";
    else if (st.st_nlink != 1) bad = "has more than one link";
    else if ((unsigned long long)st.st_size >= cap) bad = "larger than the settings maximum";
    if (bad) { snprintf(err, errlen, "%s: %s", path, bad); close(fd); return -1; }
    size_t n = 0;
    for (;;) {
        if (n >= cap - 1) { snprintf(err, errlen, "%s: larger than the settings maximum", path); close(fd); return -1; }
        ssize_t r = read(fd, buf + n, cap - 1 - n);
        if (r < 0) { if (errno == EINTR) continue; snprintf(err, errlen, "%s: %s", path, strerror(errno)); close(fd); return -1; }
        if (r == 0) break;
        n += (size_t)r;
    }
    close(fd);
    buf[n] = 0;
    return (int)n;
}

int qs_det_heartbeat_ok(uint64_t now_mono, uint64_t last_pass_mono, uint64_t last_open_mono, int *why)
{
    uint64_t pass_age = now_mono > last_pass_mono ? now_mono - last_pass_mono : 0;
    uint64_t open_age = now_mono > last_open_mono ? now_mono - last_open_mono : 0;
    int w = pass_age > QS_DET_HB_STALL_NS ? 1 : open_age > QS_DET_NO_STATION_NS ? 2 : 0;
    if (why) *why = w;
    return w == 0;
}
