/* Forecaster core (see forecaster_core.h for the rules). */
#include "forecaster_core.h"
#include "gbm.h"
#include "qs_time.h"
#include <math.h>
#include <string.h>

#define SAMPLE_NS (QS_NS_PER_S / QS_RATE_HZ)

static qs_fc_out_t *push(qs_fc_t *f)
{
    if (f->q_count == QS_FC_OUTQ) {            /* drained after every call: cannot fill in practice */
        f->q_head = (f->q_head + 1) % QS_FC_OUTQ;
        f->q_count--;
        f->q_dropped++;
    }
    qs_fc_out_t *o = &f->q[(f->q_head + f->q_count) % QS_FC_OUTQ];
    f->q_count++;
    memset(o, 0, sizeof *o);
    return o;
}

int qs_fc_pop(qs_fc_t *f, qs_fc_out_t *o)
{
    if (!f->q_count) return 0;
    *o = f->q[f->q_head];
    f->q_head = (f->q_head + 1) % QS_FC_OUTQ;
    f->q_count--;
    return 1;
}

static void set_policy(qs_fc_t *f)
{
    f->pol.mmi_stop = f->cfg.mmi_stop;
    f->pol.mmi_slow = f->cfg.mmi_slow;
}

void qs_fc_station_reset(qs_fc_t *f, int i)
{
    if (i < 0 || i >= f->n) return;
    qs_fc_station_t *s = &f->st[i];
    int had = s->bound;
    memset(s, 0, sizeof *s);
    qs_stalta_init(&s->sl, f->cfg.sta_s, f->cfg.lta_s, (float)QS_RATE_HZ);
    qs_feat_init(&s->ft, (float)QS_RATE_HZ);
    if (had && f->ev.open && !f->ev.done && f->ev.st == i) s->await = 1;   /* its window is gone: wait again */
}

void qs_fc_init(qs_fc_t *f, const qs_det_settings_t *s, int n_stations, int model_ok)
{
    memset(f, 0, sizeof *f);
    const char *err;
    if (s && qs_det_settings_validate(s, &err) == 0) f->cfg = *s;
    else qs_det_settings_default(&f->cfg);
    set_policy(f);
    f->n = n_stations < 0 ? 0 : n_stations > QS_FC_MAX_ST ? QS_FC_MAX_ST : n_stations;
    f->model_ok = model_ok;
    f->ev.st = -1;
    for (int i = 0; i < f->n; i++) qs_fc_station_reset(f, i);
}

static void settings_now(qs_fc_t *f, const qs_det_settings_t *s)
{
    f->cfg = *s;
    set_policy(f);
    for (int i = 0; i < f->n; i++) qs_stalta_retune(&f->st[i].sl, f->cfg.sta_s, f->cfg.lta_s, (float)QS_RATE_HZ);
}

int qs_fc_settings(qs_fc_t *f, const qs_det_settings_t *s)
{
    const char *err;
    if (!s || qs_det_settings_validate(s, &err) != 0) return -1;
    if (f->ev.open) {                    /* never change the rules of an event in progress */
        f->pending = 1;
        f->pending_s = *s;
        return 1;
    }
    f->pending = 0;
    settings_now(f, s);
    return 0;
}

/* ------------------------------------------------------------------ event results */
static void push_status(qs_fc_t *f, uint64_t now_wall)
{
    qs_fc_event_t *ev = &f->ev;
    ev->res.t_ns = now_wall;
    ev->res.decided = (uint8_t)ev->decided;
    qs_fc_out_t *o = push(f);
    o->kind = QS_FC_OUT_STATUS;
    o->st = ev->res;
}

/* One escalation per event: forecast level 2 and the detector's level exactly 1. */
static int maybe_escalate(qs_fc_t *f)
{
    qs_fc_event_t *ev = &f->ev;
    if (!ev->open || !ev->done || ev->esc_sent || ev->res.level < 2 || ev->decided != 1) return 0;
    qs_fc_out_t *o = push(f);
    o->kind = QS_FC_OUT_ESCALATE;
    o->value = QS_PV_PACK(ev->seq, 2);
    ev->esc_sent = 1;
    ev->res.escalated = 1;
    f->escalations++;
    return 1;
}

static void finish_none(qs_fc_t *f, uint64_t now_wall, int reason)
{
    qs_fc_event_t *ev = &f->ev;
    ev->res.kind = QS_FC_NONE;
    ev->res.reason = (uint8_t)reason;
    ev->res.est_mmi = NAN;
    ev->res.log10_pga = NAN;
    ev->res.level = 0;
    ev->done = 1;
    f->forecasts++;
    f->nones++;
    push_status(f, now_wall);
}

/* the detector's health exclusion (QS_H_EXCLUDE_MASK) as a reason; 0 = clean */
static int excluded_reason(uint16_t fl)
{
    if (fl & QS_H_GAP) return QS_FCR_GAP;
    if (fl & QS_H_FLAT) return QS_FCR_FLAT;
    if (fl & (QS_H_STALE | QS_H_SKEW)) return QS_FCR_STALE;
    return 0;
}

static int all_finite(const float *x, int n)
{
    for (int k = 0; k < n; k++) if (!isfinite(x[k])) return 0;
    return 1;
}

/* The bound window is full (reason OK) or timed out (QS_FCR_TIMEOUT): GBM, tau_c-Pd fallback (clean
 * windows only), or no estimate for a window the detector's health rules exclude. */
static void finish(qs_fc_t *f, uint64_t now_wall, int reason)
{
    qs_fc_event_t *ev = &f->ev;
    qs_fc_station_t *s = &f->st[ev->st];
    qs_forecast_status_t *r = &ev->res;
    const qs_onsite_t *on = &s->ft.on;
    r->t_trigger_ns = s->trig_ns;
    r->t_data_ns = s->last_sample_ns;
    r->pd_cm = on->pd_m * 100.0f;
    r->tau_c_s = on->sum_v2 > 1e-30 ? (float)(6.283185307179586 * sqrt(on->sum_u2 / on->sum_v2)) : 0.0f;
    r->log10_pga = NAN;
    int ex = excluded_reason(s->win_flags);
    if (ex) { finish_none(f, now_wall, ex); return; }              /* never estimate on excluded data */
    if (reason == QS_FCR_OK) {
        if (!f->model_ok) reason = QS_FCR_NO_MODEL;
        else if (!all_finite(s->ft.f, QS_FEAT_N)) { finish_none(f, now_wall, QS_FCR_INVALID); return; }
    }
    if (reason == QS_FCR_OK) {
        uint64_t t0 = f->clock_ns ? f->clock_ns() : 0;
        float y = qs_gbm_predict(s->ft.f);
        uint64_t t1 = f->clock_ns ? f->clock_ns() : 0;
        r->eval_ns = t1 > t0 ? (uint32_t)(t1 - t0 > 0xFFFFFFFFull ? 0xFFFFFFFFull : t1 - t0) : 0;
        if (r->eval_ns > f->max_eval_ns) f->max_eval_ns = r->eval_ns;
        if (isfinite(y)) {
            r->kind = QS_FC_GBM;
            r->log10_pga = y;
            r->est_mmi = qs_mmi_from_pga((float)pow(10.0, (double)y));
            memcpy(ev->feat, s->ft.f, sizeof ev->feat);
            f->gbm++;
        } else reason = QS_FCR_INVALID;
    }
    if (reason != QS_FCR_OK) {
        /* the detector's on-site layer on the same window: WK2005 + California offset + Worden */
        float est = qs_det_onsite_mmi(r->pd_cm);
        if (!isfinite(est)) { finish_none(f, now_wall, QS_FCR_INVALID); return; }
        r->kind = QS_FC_FALLBACK;
        r->est_mmi = est;
        f->fallbacks++;
    }
    r->reason = (uint8_t)reason;
    r->level = (uint8_t)qs_level(r->est_mmi, &f->pol);
    ev->done = 1;
    f->forecasts++;
    maybe_escalate(f);
    push_status(f, now_wall);
}

static void bind(qs_fc_t *f, int i, uint64_t now_wall)
{
    qs_fc_station_t *s = &f->st[i];
    s->bound = 1;
    s->await = 0;
    if (!s->warm) finish_none(f, now_wall, QS_FCR_WARMUP);
    else if (s->ft.ready) finish(f, now_wall, QS_FCR_OK);
}

static void close_event(qs_fc_t *f)
{
    if (f->ev.st >= 0 && f->ev.st < f->n) { f->st[f->ev.st].bound = 0; f->st[f->ev.st].await = 0; }
    memset(&f->ev, 0, sizeof f->ev);
    f->ev.st = -1;
    if (f->pending) { f->pending = 0; settings_now(f, &f->pending_s); }   /* the reload held during it */
}

/* ------------------------------------------------------------------ data */
static uint64_t pick_life_ns(const qs_fc_t *f)
{
    return qs_ns_from_s(f->cfg.vote_window_s + QS_ONSITE_WINDOW_S + QS_DET_PICK_MARGIN_S);
}

static void on_edge(qs_fc_t *f, int i, uint64_t t, uint16_t flags, uint64_t now_wall)
{
    qs_fc_station_t *s = &f->st[i];
    if (s->bound) return;                                   /* the event's window is never restarted */
    /* the detector's flutter rule: a re-trigger this soon after the window start is the same arrival */
    if (!s->await && s->trig_ns && !(t > s->trig_ns && t - s->trig_ns > qs_ns_from_s(QS_DET_FLUTTER_S))) return;
    s->trig_ns = t;
    s->warm = qs_feat_trigger(&s->ft);
    s->win_flags = flags;
    if (s->await && f->ev.open && !f->ev.done && f->ev.st == i) bind(f, i, now_wall);
}

void qs_fc_packet(qs_fc_t *f, int i, const qs_pkt_t *p, uint64_t now_wall, uint64_t now_mono)
{
    (void)now_mono;
    if (i < 0 || i >= f->n || !p || p->n == 0 || p->n > QS_PKT_MAX) return;
    qs_fc_station_t *s = &f->st[i];
    uint16_t fl = p->flags;
    if (s->have_seq && p->seq != s->last_seq + 1u) fl |= QS_H_GAP;   /* our own reader skipped packets too */
    s->have_seq = 1;
    s->last_seq = p->seq;
    fl &= QS_H_EXCLUDE_MASK;
    if (s->trig_ns && s->warm && !s->ft.ready) s->win_flags |= fl;  /* this packet carries window samples */
    uint64_t life = pick_life_ns(f);
    for (uint16_t j = 0; j < p->n; j++) {
        float z = p->z[j];
        if (!isfinite(z)) continue;                                  /* station_rm rejects these anyway */
        uint64_t t = p->t_origin_ns + (uint64_t)j * SAMPLE_NS;
        float r = qs_stalta_push(&s->sl, z);
        qs_feat_push(&s->ft, z);
        s->last_sample_ns = t;
        int edge = 0;
        if (!s->triggered && r > f->cfg.trig_ratio) { s->triggered = 1; edge = 1; }
        else if (s->triggered && r < f->cfg.detrig_ratio) s->triggered = 0;
        else if (s->await && s->triggered && r > f->cfg.trig_ratio && s->trig_ns && t > s->trig_ns && t - s->trig_ns > life)
            edge = 1;   /* the detector re-arms a station whose undecided pick expired: its next pick */
        if (edge) on_edge(f, i, t, fl, now_wall);
        if (s->bound && f->ev.open && !f->ev.done && f->ev.st == i && s->warm && s->ft.ready) finish(f, now_wall, QS_FCR_OK);
    }
}

/* ------------------------------------------------------------------ pulses, time */
void qs_fc_pulse(qs_fc_t *f, int code, int32_t value, uint64_t now_wall, uint64_t now_mono)
{
    uint32_t seq = QS_PV_SEQ(value);
    int lo = (int)QS_PV_LO(value);
    if (code == QS_PC_TRIGGER) {
        f->triggers++;
        if (f->ev.open && !f->ev.done) finish_none(f, now_wall, QS_FCR_SUPERSEDED);
        close_event(f);
        qs_fc_event_t *ev = &f->ev;
        ev->open = 1;
        ev->seq = seq;
        ev->st = lo < f->n ? lo : -1;
        ev->pulse_mono = now_mono;
        ev->res.type = QS_ST_FORECAST;
        ev->res.source = (uint16_t)lo;
        ev->res.event_seq = seq;
        ev->res.model_version = QS_GBM_VERSION;
        ev->res.est_mmi = NAN;
        ev->res.log10_pga = NAN;
        if (ev->st < 0) { finish_none(f, now_wall, QS_FCR_NO_STATION); return; }
        qs_fc_station_t *s = &f->st[ev->st];
        if (s->trig_ns && s->last_sample_ns >= s->trig_ns && s->last_sample_ns - s->trig_ns <= QS_FC_BIND_NS)
            bind(f, ev->st, now_wall);       /* we already read the trigger sample */
        else s->await = 1;                   /* we are behind the detector: its next trigger */
        return;
    }
    if (code == QS_PC_DECISION) {
        f->decisions++;
        qs_fc_event_t *ev = &f->ev;
        if (!ev->open || seq == 0 || seq != ev->seq || lo > 2) { f->wrong_seq++; return; }
        if (lo > ev->decided) ev->decided = lo;
        if (maybe_escalate(f)) push_status(f, now_wall);   /* the forecast came first: say we escalated */
    }
}

int qs_fc_rescan_due(const qs_fc_t *f, int fixed_list, int any_missing)
{
    if (fixed_list) return 0;
    return any_missing || !f->ev.open;
}

void qs_fc_tick(qs_fc_t *f, uint64_t now_wall, uint64_t now_mono)
{
    qs_fc_event_t *ev = &f->ev;
    if (!ev->open) return;
    uint64_t age = now_mono > ev->pulse_mono ? now_mono - ev->pulse_mono : 0;
    if (!ev->done && age >= QS_FC_TIMEOUT_NS) {
        f->timeouts++;
        const qs_fc_station_t *s = &f->st[ev->st];
        if (s->bound && s->warm && s->ft.on.n >= QS_FC_MIN_PARTIAL) finish(f, now_wall, QS_FCR_TIMEOUT);
        else finish_none(f, now_wall, QS_FCR_TIMEOUT);
    }
    if (age >= QS_FC_KEEP_NS) close_event(f);
}
