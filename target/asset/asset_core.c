/* QuakeStop asset controller core (see asset_core.h). Portable C11: no QNX, no I/O, no malloc.
 *
 * Simulated physics (disclosed: the physical world is simulated inside the asset controllers):
 *  - train: point mass on a 1-D line, constant-rate braking / acceleration integrated in closed
 *    form inside each step (so stop times and distances match physics.h exactly, independent of
 *    the 20 ms tick), no gradients, no jerk limit, no intermediate station stops;
 *  - elevator: constant car speed floor to floor (no acceleration profile), dwell with doors open;
 *  - escalator: constant-rate stop / start;
 *  - platform doors: a single actuation time to closed-and-locked. */
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "asset_core.h"
#include "physics.h"

#define END_EPS_M   0.01      /* a train within 1 cm of a line end is at it */
#define OVERRUN_M   0.05      /* passing a line end by more than 5 cm is an overrun */
#define OVERRUN_MS  0.5       /* so is reaching it faster than 0.5 m/s (the terminal curve arrives ~0) */
#define LINE_TEXT_MAX 160
#define T_EPS_S     1e-9      /* an in-step event within 1 ns of the step end happens in this step */

/* ==================================================================== policy */
void qs_asset_policy_default(qs_asset_policy_t *p)
{
    memset(p, 0, sizeof *p);
    /* Trains. cruise 80 km/h: the brief's default (a common metro line speed). slow 40 km/h at
     * level 1 and restricted 25 km/h on a watchdog trip: the plan's rulings. stop 1.0 m/s^2: the
     * brief's test value; guaranteed emergency-brake rates of metro stock are usually higher, so
     * the simulated stopping distances err long (safe side). service 0.8 m/s^2 and accel 0.8 m/s^2:
     * assumed, inside the usual ~0.7-1.1 m/s^2 metro service range (passenger comfort). */
    p->train_cruise_kmh = 80.0;
    p->train_slow_kmh = 40.0;
    p->train_restricted_kmh = 25.0;
    p->train_stop_decel = 1.0;
    p->train_service_decel = 0.8;
    p->train_accel = 0.8;
    p->train_turnaround_s = 20.0;          /* assumed terminal turnaround for the demo */
    /* Elevator. 1.0 m/s and 4 m floors: the ruling (a low-rise station lift); 3 floors = street,
     * concourse, platform (derived). dwell 6 s and door opening 2.0 s: assumed, typical for a
     * 900-1100 mm centre-opening car door. */
    p->elev_speed = 1.0;
    p->elev_floor_h = 4.0;
    p->elev_floors = 3;
    p->elev_dwell_s = 6.0;
    p->elev_door_open_s = 2.0;
    /* Escalator. 0.5 m/s nominal (EN 115-1 allows up to 0.75 m/s at <= 30 deg; 0.5 m/s is the
     * usual metro value). Stop 0.5 m/s^2: EN 115-1 (2008+A1:2010) 5.4.2.1.3 requires, at 0.5 m/s,
     * a stopping distance between 0.20 m and 1.00 m and a braking deceleration of at most 1 m/s^2
     * in the direction of travel; 0.5 m/s^2 gives 0.25 m in 1.0 s, inside both bounds. */
    p->esc_speed = 0.5;
    p->esc_stop_decel = 0.5;
    p->doors_actuation_s = 0.5;            /* the ruling's default platform-door actuation time */
    p->l1_elev_park = 0;                   /* level 1: elevator continues, escalator runs, doors normal */
    p->l1_esc_stop = 0;
    p->l1_doors_hold = 0;
    p->wd_recover_s = 0.5;                 /* 10 consecutive 50 ms heartbeats */
    p->fault_gap_s = 0.5;                  /* 25 missed 20 ms physics ticks (2.5 x the watchdog) */
}

enum { PK_D, PK_I, PK_E };
typedef struct {
    const char *key;
    int type;
    size_t off;
    double lo, hi;              /* range (PK_D / PK_I), in the file's unit */
    double scale;               /* stored = file value * scale (PK_D) */
    const char *e0, *e1;        /* PK_E names for 0 / 1 */
} pkey_t;

#define PD(k, f, lo, hi) { k, PK_D, offsetof(qs_asset_policy_t, f), lo, hi, 1.0, NULL, NULL }
static const pkey_t PKEYS[] = {
    PD("train.cruise_kmh", train_cruise_kmh, 20, 160),
    PD("train.slow_kmh", train_slow_kmh, 5, 120),
    PD("train.restricted_kmh", train_restricted_kmh, 5, 60),
    PD("train.stop_decel_ms2", train_stop_decel, 0.3, 3.0),
    PD("train.service_decel_ms2", train_service_decel, 0.3, 2.0),
    PD("train.accel_ms2", train_accel, 0.1, 2.0),
    PD("train.turnaround_s", train_turnaround_s, 0, 600),
    PD("elevator.speed_ms", elev_speed, 0.1, 10),
    PD("elevator.floor_h_m", elev_floor_h, 2, 20),
    { "elevator.floors", PK_I, offsetof(qs_asset_policy_t, elev_floors), 2, 100, 1.0, NULL, NULL },
    PD("elevator.dwell_s", elev_dwell_s, 0, 600),
    PD("elevator.door_open_s", elev_door_open_s, 0, 30),
    PD("escalator.speed_ms", esc_speed, 0.1, 0.75),
    PD("escalator.stop_decel_ms2", esc_stop_decel, 0.1, 1.0),
    PD("doors.actuation_s", doors_actuation_s, 0, 30),
    { "level1.elevator", PK_E, offsetof(qs_asset_policy_t, l1_elev_park), 0, 0, 0, "continue", "park" },
    { "level1.escalator", PK_E, offsetof(qs_asset_policy_t, l1_esc_stop), 0, 0, 0, "run", "stop" },
    { "level1.doors", PK_E, offsetof(qs_asset_policy_t, l1_doors_hold), 0, 0, 0, "normal", "hold" },
    PD("watchdog.recover_s", wd_recover_s, 0, 60),
    { "fault.tick_gap_ms", PK_D, offsetof(qs_asset_policy_t, fault_gap_s), 100, 10000, 0.001, NULL, NULL },
};

/* Copies the next line of text (no \r\n, trimmed) into buf. Returns the position after it, or
 * NULL at the end. *len_err = 1 if the line did not fit. */
static const char *next_line(const char *p, char *buf, size_t cap, int *len_err)
{
    if (!p || !*p) return NULL;
    const char *e = p;
    while (*e && *e != '\n') e++;
    const char *b = p, *t = e;
    while (b < t && isspace((unsigned char)*b)) b++;
    while (t > b && isspace((unsigned char)t[-1])) t--;
    size_t n = (size_t)(t - b);
    *len_err = n >= cap;
    if (n >= cap) n = cap - 1;
    memcpy(buf, b, n);
    buf[n] = 0;
    return *e ? e + 1 : e;
}

static char *trim(char *s)
{
    while (isspace((unsigned char)*s)) s++;
    char *e = s + strlen(s);
    while (e > s && isspace((unsigned char)e[-1])) *--e = 0;
    return s;
}

/* Splits "key=value" in place. -1 without '='. */
static int split_kv(char *line, char **k, char **v)
{
    char *eq = strchr(line, '=');
    if (!eq) return -1;
    *eq = 0;
    *k = trim(line);
    *v = trim(eq + 1);
    return 0;
}

static int parse_num(const char *s, double *out)
{
    if (!*s) return -1;
    errno = 0;
    char *end;
    double v = strtod(s, &end);
    if (errno || *end || !isfinite(v)) return -1;
    *out = v;
    return 0;
}

static int parse_int(const char *s, long *out)
{
    if (!*s) return -1;
    errno = 0;
    char *end;
    long v = strtol(s, &end, 10);
    if (errno || *end) return -1;
    *out = v;
    return 0;
}

int qs_asset_policy_parse(const char *text, qs_asset_policy_t *out, char *err, size_t errlen)
{
    qs_asset_policy_t p = *out;
    char line[LINE_TEXT_MAX];
    int lno = 0, lerr;
    for (const char *s = text; (s = next_line(s, line, sizeof line, &lerr)) != NULL;) {
        lno++;
        if (!line[0] || line[0] == '#') continue;
        if (lerr) { snprintf(err, errlen, "line %d: too long", lno); return -1; }
        char *k, *v;
        if (split_kv(line, &k, &v)) { snprintf(err, errlen, "line %d: expected key=value", lno); return -1; }
        const pkey_t *pk = NULL;
        for (size_t i = 0; i < sizeof PKEYS / sizeof PKEYS[0]; i++)
            if (!strcmp(PKEYS[i].key, k)) { pk = &PKEYS[i]; break; }
        if (!pk) { snprintf(err, errlen, "line %d: unknown key %.40s", lno, k); return -1; }
        char *field = (char *)&p + pk->off;
        if (pk->type == PK_E) {
            int e;
            if (!strcmp(v, pk->e0)) e = 0;
            else if (!strcmp(v, pk->e1)) e = 1;
            else { snprintf(err, errlen, "line %d: %s must be %s or %s", lno, pk->key, pk->e0, pk->e1); return -1; }
            memcpy(field, &e, sizeof e);
        } else if (pk->type == PK_I) {
            long n;
            if (parse_int(v, &n) || n < (long)pk->lo || n > (long)pk->hi) {
                snprintf(err, errlen, "line %d: %s must be an integer in [%g, %g]", lno, pk->key, pk->lo, pk->hi);
                return -1;
            }
            int iv = (int)n;
            memcpy(field, &iv, sizeof iv);
        } else {
            double d;
            if (parse_num(v, &d) || d < pk->lo || d > pk->hi) {
                snprintf(err, errlen, "line %d: %s must be a number in [%g, %g]", lno, pk->key, pk->lo, pk->hi);
                return -1;
            }
            d *= pk->scale;
            memcpy(field, &d, sizeof d);
        }
    }
    if (p.train_slow_kmh > p.train_cruise_kmh || p.train_restricted_kmh > p.train_cruise_kmh) {
        snprintf(err, errlen, "train.slow_kmh and train.restricted_kmh must not exceed train.cruise_kmh");
        return -1;
    }
    if (p.train_stop_decel < p.train_service_decel) {   /* the stop must never be gentler than service */
        snprintf(err, errlen, "train.stop_decel_ms2 must be >= train.service_decel_ms2");
        return -1;
    }
    *out = p;
    return 0;
}

/* ==================================================================== line.conf */
int qs_asset_kind_parse(const char *s)
{
    for (int k = 0; k <= QS_AK_DOORS; k++) if (!strcmp(s, qs_asset_kind_name(k))) return k;
    return -1;
}

static int valid_id(const char *s, size_t max)
{
    size_t n = strlen(s);
    if (n == 0 || n >= max) return 0;
    for (; *s; s++) if (!isalnum((unsigned char)*s) && *s != '_' && *s != '-') return 0;
    return 1;
}

/* Printable ASCII without '"', '\\' and ',' (statusd emits names into JSON verbatim). */
static int valid_name(const char *s)
{
    size_t n = strlen(s);
    if (n == 0 || n >= QS_LINE_NAME_MAX) return 0;
    for (; *s; s++) if (*s < 0x20 || *s > 0x7e || *s == '"' || *s == '\\' || *s == ',') return 0;
    return 1;
}

static int split_commas(char *s, char **f, int max)
{
    int n = 0;
    for (;;) {
        char *c = strchr(s, ',');
        if (c) *c = 0;
        if (n == max) return -1;
        f[n++] = trim(s);
        if (!c) return n;
        s = c + 1;
    }
}

int qs_line_find_asset(const qs_line_t *l, const char *id)
{
    for (int i = 0; i < l->n_as; i++) if (!strcmp(l->as[i].id, id)) return i;
    return -1;
}

int qs_line_find_station(const qs_line_t *l, const char *id)
{
    for (int i = 0; i < l->n_st; i++) if (!strcmp(l->st[i].id, id)) return i;
    return -1;
}

int qs_line_parse(const char *text, qs_line_t *out, char *err, size_t errlen)
{
    static qs_line_t l;                        /* ~5 KB: not on a small thread stack */
    char st_ref[QS_LINE_MAX_AS][QS_LINE_ID_MAX];
    memset(&l, 0, sizeof l);
    memset(st_ref, 0, sizeof st_ref);
    snprintf(l.id, sizeof l.id, "line");
    snprintf(l.name, sizeof l.name, "Line");
    char line[LINE_TEXT_MAX];
    int lno = 0, lerr;
    for (const char *s = text; (s = next_line(s, line, sizeof line, &lerr)) != NULL;) {
        lno++;
        if (!line[0] || line[0] == '#') continue;
        if (lerr) { snprintf(err, errlen, "line %d: too long", lno); return -1; }
        char *k, *v, *f[12];
        if (split_kv(line, &k, &v)) { snprintf(err, errlen, "line %d: expected key=value", lno); return -1; }
        int nf = split_commas(v, f, 12);
        if (nf < 0) { snprintf(err, errlen, "line %d: too many fields", lno); return -1; }
        if (!strcmp(k, "line")) {
            if (nf != 2 || !valid_id(f[0], QS_LINE_ID_MAX) || !valid_name(f[1])) {
                snprintf(err, errlen, "line %d: line=<id>,<name>", lno); return -1;
            }
            snprintf(l.id, sizeof l.id, "%s", f[0]);
            snprintf(l.name, sizeof l.name, "%s", f[1]);
        } else if (!strcmp(k, "station")) {
            double km;
            if (nf != 3 || !valid_id(f[0], QS_LINE_ID_MAX) || !valid_name(f[1]) || parse_num(f[2], &km) || km < 0 || km > 1000) {
                snprintf(err, errlen, "line %d: station=<id>,<name>,<km>", lno); return -1;
            }
            if (l.n_st == QS_LINE_MAX_ST) { snprintf(err, errlen, "line %d: more than %d stations", lno, QS_LINE_MAX_ST); return -1; }
            if (qs_line_find_station(&l, f[0]) >= 0) { snprintf(err, errlen, "line %d: duplicate station %s", lno, f[0]); return -1; }
            if (l.n_st && km <= l.st[l.n_st - 1].km) { snprintf(err, errlen, "line %d: stations must be in ascending km", lno); return -1; }
            qs_line_station_t *st = &l.st[l.n_st++];
            snprintf(st->id, sizeof st->id, "%s", f[0]);
            snprintf(st->name, sizeof st->name, "%s", f[1]);
            st->km = km;
        } else if (!strcmp(k, "asset")) {
            if (nf < 2 || !valid_id(f[0], QS_ASSET_ID_MAX)) { snprintf(err, errlen, "line %d: asset=<id>,<kind>[,key=value...]", lno); return -1; }
            int kind = qs_asset_kind_parse(f[1]);
            if (kind < 0) { snprintf(err, errlen, "line %d: kind must be train|elevator|escalator|doors", lno); return -1; }
            if (l.n_as == QS_LINE_MAX_AS) { snprintf(err, errlen, "line %d: more than %d assets", lno, QS_LINE_MAX_AS); return -1; }
            if (qs_line_find_asset(&l, f[0]) >= 0) { snprintf(err, errlen, "line %d: duplicate asset %s", lno, f[0]); return -1; }
            qs_line_asset_t *a = &l.as[l.n_as];
            memset(a, 0, sizeof *a);
            snprintf(a->id, sizeof a->id, "%s", f[0]);
            a->kind = kind;
            a->station = -1;
            for (int i = 2; i < nf; i++) {
                char *fk, *fv;
                if (split_kv(f[i], &fk, &fv)) { snprintf(err, errlen, "line %d: field %d: expected key=value", lno, i + 1); return -1; }
                double d;
                long n;
                int is_train = kind == QS_AK_TRAIN, is_elev = kind == QS_AK_ELEVATOR;
                if (!strcmp(fk, "station")) {
                    if (!valid_id(fv, QS_LINE_ID_MAX)) { snprintf(err, errlen, "line %d: bad station id", lno); return -1; }
                    snprintf(st_ref[l.n_as], QS_LINE_ID_MAX, "%s", fv);
                } else if (!strcmp(fk, "pos_km") && is_train) {
                    if (parse_num(fv, &d)) { snprintf(err, errlen, "line %d: pos_km", lno); return -1; }
                    a->pos_km = d; a->has_pos = 1;
                } else if (!strcmp(fk, "dir") && (is_train || is_elev)) {
                    if (parse_int(fv, &n) || n < -1 || n > 1 || (is_train && n == 0)) {
                        snprintf(err, errlen, "line %d: dir must be 1 or -1%s", lno, is_elev ? " or 0" : ""); return -1;
                    }
                    a->dir = (int)n; a->has_dir = 1;
                } else if (!strcmp(fk, "speed_kmh") && is_train) {
                    if (parse_num(fv, &d) || d < 0 || d > 160) { snprintf(err, errlen, "line %d: speed_kmh in [0, 160]", lno); return -1; }
                    a->speed_kmh = d; a->has_speed = 1;
                } else if (!strcmp(fk, "cruise_kmh") && is_train) {
                    if (parse_num(fv, &d) || d < 20 || d > 160) { snprintf(err, errlen, "line %d: cruise_kmh in [20, 160]", lno); return -1; }
                    a->cruise_kmh = d; a->has_cruise = 1;
                } else if (!strcmp(fk, "height_m") && is_elev) {
                    if (parse_num(fv, &d) || d < 0 || d > 2000) { snprintf(err, errlen, "line %d: height_m >= 0", lno); return -1; }
                    a->height_m = d; a->has_height = 1;
                } else if (!strcmp(fk, "floor") && is_elev) {
                    if (parse_int(fv, &n) || n < 0 || n > 99) { snprintf(err, errlen, "line %d: floor in [0, 99]", lno); return -1; }
                    a->floor = (int)n; a->has_height = 2;
                } else {
                    snprintf(err, errlen, "line %d: unknown field %.20s for %s", lno, fk, f[1]); return -1;
                }
            }
            l.n_as++;
        } else {
            snprintf(err, errlen, "line %d: unknown key %.40s", lno, k);
            return -1;
        }
    }
    if (l.n_st < 2) { snprintf(err, errlen, "a line needs at least 2 stations"); return -1; }
    double lo = l.st[0].km, hi = l.st[l.n_st - 1].km;
    for (int i = 0; i < l.n_as; i++) {
        qs_line_asset_t *a = &l.as[i];
        if (st_ref[i][0]) {
            a->station = qs_line_find_station(&l, st_ref[i]);
            if (a->station < 0) { snprintf(err, errlen, "asset %s: unknown station %s", a->id, st_ref[i]); return -1; }
        }
        if (a->kind == QS_AK_TRAIN) {
            if (a->station < 0 && !a->has_pos) { snprintf(err, errlen, "asset %s: a train needs station= or pos_km=", a->id); return -1; }
            double x = a->has_pos ? a->pos_km : l.st[a->station].km;
            if (x < lo || x > hi) { snprintf(err, errlen, "asset %s: pos_km %.3f off the line [%.3f, %.3f]", a->id, x, lo, hi); return -1; }
        } else if (a->station < 0) {
            snprintf(err, errlen, "asset %s: a %s needs station=", a->id, qs_asset_kind_name(a->kind)); return -1;
        }
    }
    *out = l;
    return 0;
}

int qs_asset_cfg_check(const qs_asset_cfg_t *c, const qs_asset_policy_t *p, char *err, size_t errlen)
{
    if (c->kind == QS_AK_TRAIN) {
        if (c->line_hi_km <= c->line_lo_km) { snprintf(err, errlen, "asset %s: empty line", c->id); return -1; }
        if (c->pos_km < c->line_lo_km || c->pos_km > c->line_hi_km) {
            snprintf(err, errlen, "asset %s: pos_km %.3f off the line [%.3f, %.3f]", c->id, c->pos_km, c->line_lo_km,
                     c->line_hi_km);
            return -1;
        }
        double cruise = c->cruise_kmh > 0.0 ? c->cruise_kmh : p->train_cruise_kmh;
        double v = c->speed_kmh >= 0.0 ? c->speed_kmh : cruise;
        double room = (c->dir < 0 ? c->pos_km - c->line_lo_km : c->line_hi_km - c->pos_km) * 1000.0;
        double need = qs_train_distance_m(v, p->train_stop_decel);
        if (need > room) {
            snprintf(err, errlen, "asset %s: cannot stop before the terminal (%.0f m at %.0f km/h, %.0f m left)", c->id,
                     need, v, room);
            return -1;
        }
    }
    if (c->kind == QS_AK_ELEVATOR && (c->height_m < 0.0 || c->height_m > (p->elev_floors - 1) * p->elev_floor_h + 1e-9)) {
        snprintf(err, errlen, "asset %s: height %.2f m outside the shaft (%d floors of %.1f m)", c->id, c->height_m,
                 p->elev_floors, p->elev_floor_h);
        return -1;
    }
    return 0;
}

int qs_asset_cfg_from_line(const qs_line_t *l, const char *id, const qs_asset_policy_t *p, qs_asset_cfg_t *c,
                           char *err, size_t errlen)
{
    int i = qs_line_find_asset(l, id);
    if (i < 0) { snprintf(err, errlen, "asset %.31s not in the line", id); return -1; }
    const qs_line_asset_t *a = &l->as[i];
    memset(c, 0, sizeof *c);
    snprintf(c->id, sizeof c->id, "%s", a->id);
    c->kind = a->kind;
    c->index = i;
    c->line_lo_km = l->st[0].km;
    c->line_hi_km = l->st[l->n_st - 1].km;
    c->station_km = a->station >= 0 ? l->st[a->station].km : (a->has_pos ? a->pos_km : c->line_lo_km);
    c->pos_km = a->has_pos ? a->pos_km : c->station_km;
    c->dir = a->has_dir ? a->dir : (a->kind == QS_AK_TRAIN ? 1 : 0);
    c->speed_kmh = a->has_speed ? a->speed_kmh : -1.0;
    c->cruise_kmh = a->has_cruise ? a->cruise_kmh : 0.0;
    c->height_m = a->has_height == 2 ? a->floor * p->elev_floor_h : a->has_height ? a->height_m : 0.0;
    return qs_asset_cfg_check(c, p, err, errlen);
}

/* ==================================================================== asset */
static int safe_cmd(const qs_asset_t *a)
{
    if (a->fault || a->level >= 2) return 1;
    if (a->level == 1) {
        switch (a->cfg.kind) {
        case QS_AK_ELEVATOR:  return a->pol.l1_elev_park;
        case QS_AK_ESCALATOR: return a->pol.l1_esc_stop;
        case QS_AK_DOORS:     return a->pol.l1_doors_hold;
        default:              return 0;   /* trains slow at level 1 */
        }
    }
    return 0;
}

/* -------- train */
static void train_move(qs_asset_t *a, double d) { a->x_m += a->dir * d; }

static void latch_fault(qs_asset_t *a, int why)
{
    if (a->fault) return;
    a->fault = 1;
    a->fault_why = why;
    a->n_faults++;
}

/* Clamp to the line. At (or past) the end the train is heading for: stopped there, and an
 * overrun (passed it by more than OVERRUN_M, or reached it faster than OVERRUN_MS) latches
 * QS_FAULT_OVERRUN. Returns 1 at that end. */
static int train_clamp(qs_asset_t *a)
{
    double lo = a->cfg.line_lo_km * 1000.0, hi = a->cfg.line_hi_km * 1000.0;
    double past = a->dir > 0 ? a->x_m - hi : lo - a->x_m;
    if (past < -END_EPS_M) {                   /* not at the end it heads for */
        if (a->x_m > hi) a->x_m = hi;
        if (a->x_m < lo) a->x_m = lo;
        return 0;
    }
    if (past > OVERRUN_M || a->v_ms > OVERRUN_MS) latch_fault(a, QS_FAULT_OVERRUN);
    a->x_m = a->dir > 0 ? hi : lo;
    a->v_ms = 0.0;
    return 1;
}

/* Move dt toward speed cap: brake at b above it, accelerate at acc (0 = never) below it. */
static void train_speed_to(qs_asset_t *a, double cap, double dt, double b, double acc)
{
    double v = a->v_ms;
    if (v > cap) {
        double t = (v - cap) / b;
        if (t >= dt) { train_move(a, v * dt - 0.5 * b * dt * dt); v -= b * dt; }
        else { train_move(a, v * t - 0.5 * b * t * t + cap * (dt - t)); v = cap; }
    } else if (v < cap && acc > 0.0) {
        double t = (cap - v) / acc;
        if (t >= dt) { train_move(a, v * dt + 0.5 * acc * dt * dt); v += acc * dt; }
        else { train_move(a, v * t + 0.5 * acc * t * t + cap * (dt - t)); v = cap; }
    } else {
        train_move(a, v * dt);
    }
    a->v_ms = v < 0.0 ? 0.0 : v;
}

static double train_adv(qs_asset_t *a, double dt)
{
    const qs_asset_policy_t *p = &a->pol;
    if (safe_cmd(a)) {                         /* stop at the stop rate, hold */
        double b = p->train_stop_decel, reached = -1.0;
        double t = a->v_ms / b;
        if (t <= dt + T_EPS_S) {
            if (t > dt) t = dt;
            train_move(a, a->v_ms * t - 0.5 * b * t * t);
            a->v_ms = 0.0;
            reached = t;
        } else {
            train_move(a, a->v_ms * dt - 0.5 * b * dt * dt);
            a->v_ms -= b * dt;
        }
        if (train_clamp(a) && reached < 0.0) reached = dt;   /* stopped by the line end: an overrun fault */
        return reached;
    }
    double hi = a->cfg.line_hi_km * 1000.0, lo = a->cfg.line_lo_km * 1000.0;
    double d_end = a->dir > 0 ? hi - a->x_m : a->x_m - lo;
    if (d_end < 0.0) d_end = 0.0;
    int event = a->level >= 1 || a->wd;      /* during an event / degraded: never accelerate */
    if (!event && d_end <= END_EPS_M && a->v_ms <= 0.0) {   /* at a terminal: turn around */
        a->turn_s += dt;
        if (a->turn_s >= p->train_turnaround_s) { a->dir = -a->dir; a->turn_s = 0.0; }
        return -1.0;
    }
    double cap = event ? a->v_ms : p->train_cruise_kmh / 3.6;
    if (a->level >= 1 && p->train_slow_kmh / 3.6 < cap) cap = p->train_slow_kmh / 3.6;
    if (a->wd && p->train_restricted_kmh / 3.6 < cap) cap = p->train_restricted_kmh / 3.6;
    double term = sqrt(2.0 * p->train_service_decel * d_end);   /* brake for the line end */
    if (term < cap) cap = term;
    /* already behind the service curve (a start close to the end): brake at the stop rate, which
     * qs_asset_cfg_check guaranteed is enough */
    double b = a->v_ms > term * 1.001 + 0.01 ? p->train_stop_decel : p->train_service_decel;
    train_speed_to(a, cap, dt, b, event ? 0.0 : p->train_accel);
    train_clamp(a);
    return -1.0;
}

/* -------- elevator */
static double elev_top(const qs_asset_t *a) { return (a->pol.elev_floors - 1) * a->pol.elev_floor_h; }

static double elev_clamp_h(const qs_asset_t *a, double h)
{
    double top = elev_top(a);
    return h < 0.0 ? 0.0 : h > top ? top : h;
}

static double elev_adv(qs_asset_t *a, double dt)
{
    const qs_asset_policy_t *p = &a->pol;
    double H = p->elev_floor_h, used = 0.0;
    int sc = safe_cmd(a);
    for (int guard = 0; guard < 16; guard++) {
        double rem = dt - used;
        if (rem < 0.0) rem = 0.0;
        if (a->edir != 0) {                    /* travelling to target_h */
            if (sc) a->target_h = elev_clamp_h(a, qs_elev_park_height_m(a->h_m, H, a->edir));   /* next floor */
            double t = fabs(a->target_h - a->h_m) / p->elev_speed;
            if (t > rem + T_EPS_S) { a->h_m += a->edir * p->elev_speed * rem; return -1.0; }
            if (t > rem) t = rem;
            a->h_m = a->target_h;
            used += t;
            a->last_edir = a->edir;
            a->edir = 0;
            a->door_t = 0.0;
            a->dwell_s = 0.0;
            a->door = sc ? QS_DOOR_CLOSED : QS_DOOR_OPEN;   /* parking opens the doors below */
            continue;
        }
        if (sc) {                              /* at a floor: open the doors -> parked */
            if (a->door == QS_DOOR_OPEN) return used;
            double need = p->elev_door_open_s - a->door_t;
            if (need > rem + T_EPS_S) { a->door_t += rem; return -1.0; }
            if (need > rem) need = rem;
            a->door_t = p->elev_door_open_s;
            a->door = QS_DOOR_OPEN;
            return used + need;
        }
        /* in service: dwell with the doors open, then on to the next floor (up and down the shaft) */
        if (a->door != QS_DOOR_OPEN) { a->door = QS_DOOR_OPEN; a->dwell_s = 0.0; }
        double need = p->elev_dwell_s - a->dwell_s;
        if (need > rem + T_EPS_S) { a->dwell_s += rem; return -1.0; }
        if (need > rem) need = rem;
        if (rem <= 0.0 && need <= 0.0 && dt <= 0.0) return -1.0;   /* zero-time call: leave on the next step */
        used += need;
        a->dwell_s = 0.0;
        a->door = QS_DOOR_CLOSED;
        int f = (int)floor(a->h_m / H + 0.5);
        int d = a->last_edir ? a->last_edir : 1;
        if (f + d > p->elev_floors - 1 || f + d < 0) d = -d;
        a->edir = d;
        a->target_h = (f + d) * H;
    }
    return -1.0;
}

/* -------- escalator, doors */
static double esc_adv(qs_asset_t *a, double dt)
{
    double b = a->pol.esc_stop_decel;
    if (safe_cmd(a)) {
        double t = a->v_ms / b;
        if (t <= dt + T_EPS_S) { a->v_ms = 0.0; return t > dt ? dt : t; }
        a->v_ms -= b * dt;
        return -1.0;
    }
    a->v_ms += b * dt;                         /* (re)start at the same bounded rate */
    if (a->v_ms > a->pol.esc_speed) a->v_ms = a->pol.esc_speed;
    return -1.0;
}

static double doors_adv(qs_asset_t *a, double dt)
{
    if (safe_cmd(a)) {
        if (a->door == QS_DOOR_LOCKED) return 0.0;
        double need = a->pol.doors_actuation_s - a->act_s;
        if (need > dt + T_EPS_S) { a->act_s += dt; return -1.0; }
        if (need > dt) need = dt;
        a->act_s = a->pol.doors_actuation_s;
        a->door = QS_DOOR_LOCKED;
        return need;
    }
    a->door = QS_DOOR_CLOSED;
    a->act_s = 0.0;
    return -1.0;
}

/* Advance the physics by dt; returns the offset (s) into the step at which the asset became
 * physically safe while commanded to its safe state, or -1. */
static double physics(qs_asset_t *a, double dt)
{
    switch (a->cfg.kind) {
    case QS_AK_TRAIN:     return train_adv(a, dt);
    case QS_AK_ELEVATOR:  return elev_adv(a, dt);
    case QS_AK_ESCALATOR: return esc_adv(a, dt);
    case QS_AK_DOORS:     return doors_adv(a, dt);
    default:              return -1.0;
    }
}

/* -------- state */
static void mark_safe(qs_asset_t *a, double back_s)
{
    if (!safe_cmd(a) || a->safe_reached) return;
    a->safe_reached = 1;
    uint64_t back = (uint64_t)(back_s * 1e9 + 0.5);
    a->t_safe_ns = a->wall_ns > back ? a->wall_ns - back : a->wall_ns;
}

static void derive(qs_asset_t *a)
{
    int st;
    if (a->fault) st = QS_AS_FAULT;
    else if (safe_cmd(a)) st = a->safe_reached ? QS_AS_SAFE : QS_AS_COMMANDED;
    else if (a->wd) st = QS_AS_DEGRADED;
    else if (a->cfg.kind == QS_AK_TRAIN && a->level == 1) st = QS_AS_SLOWING;
    else st = QS_AS_NORMAL;
    a->state = st;
    int sig = st | a->level << 4 | a->wd << 6 | a->fault << 7 | a->safe_reached << 8 | a->cmd_level << 9 |
              a->cmd_src << 11;
    if (sig != a->sig) { a->sig = sig; a->dirty = 1; }
}

/* Zero-time transitions (a command to an asset that is already safe), then the state. */
static void settle(qs_asset_t *a)
{
    double r = physics(a, 0.0);
    if (r >= 0.0) mark_safe(a, 0.0);
    derive(a);
}

static void wd_eval(qs_asset_t *a)
{
    uint64_t m = a->mono_ns;
    if (m - a->last_hb_mono >= QS_WD_TIMEOUT_NS) {
        if (!a->wd) { a->wd = 1; a->n_wd_trips++; }
    } else if (a->wd && a->hb_seen &&
               a->last_hb_mono - a->hb_streak_mono >= (uint64_t)(a->pol.wd_recover_s * 1e9 + 0.5)) {
        a->wd = 0;                             /* heartbeats continuous (no gap >= 200 ms) for recover_s */
    }
}

static void advance(qs_asset_t *a, uint64_t wall_ns, uint64_t mono_ns)
{
    if (mono_ns < a->mono_ns) mono_ns = a->mono_ns;   /* never backwards */
    double dt = (double)(mono_ns - a->mono_ns) / 1e9;
    a->mono_ns = mono_ns;
    a->wall_ns = wall_ns;
    if (dt > 0.0) {
        double r = physics(a, dt);
        if (r >= 0.0) mark_safe(a, dt - r);
    }
    if (dt > a->pol.fault_gap_s) latch_fault(a, QS_FAULT_DEADLINE);   /* missed control deadline */
    wd_eval(a);
    settle(a);
}

void qs_asset_init(qs_asset_t *a, const qs_asset_cfg_t *c, const qs_asset_policy_t *p, uint64_t wall_ns,
                   uint64_t mono_ns)
{
    memset(a, 0, sizeof *a);
    a->cfg = *c;
    a->pol = *p;
    a->wall_ns = wall_ns;
    a->mono_ns = mono_ns;
    a->last_hb_mono = mono_ns;                 /* the watchdog is armed from the start */
    a->hb_streak_mono = mono_ns;
    a->door = QS_DOOR_NA;
    a->hb_level = -1;
    switch (c->kind) {
    case QS_AK_TRAIN: {
        if (c->cruise_kmh > 0.0) a->pol.train_cruise_kmh = c->cruise_kmh;
        double lo = c->line_lo_km * 1000.0, hi = c->line_hi_km * 1000.0, x = c->pos_km * 1000.0;
        a->x_m = x < lo ? lo : x > hi ? hi : x;
        a->dir = c->dir < 0 ? -1 : 1;
        double v = c->speed_kmh >= 0.0 ? c->speed_kmh : a->pol.train_cruise_kmh;
        a->v_ms = v / 3.6;
        break;
    }
    case QS_AK_ELEVATOR: {
        double H = a->pol.elev_floor_h, h = elev_clamp_h(a, c->height_m);
        a->h_m = h;
        if (c->dir == 0) {                     /* at a floor, dwelling with the doors open */
            a->h_m = elev_clamp_h(a, floor(h / H + 0.5) * H);
            a->door = QS_DOOR_OPEN;
        } else {
            int d = c->dir > 0 ? 1 : -1;
            double t = qs_elev_park_height_m(h, H, d);
            if (fabs(t - h) < 1e-6) t = h + d * H;              /* departing from a floor */
            if (t > elev_top(a) + 1e-9 || t < -1e-9) { d = -d; t = qs_elev_park_height_m(h, H, d); if (fabs(t - h) < 1e-6) t = h + d * H; }
            a->edir = a->last_edir = d;
            a->target_h = elev_clamp_h(a, t);
            a->door = QS_DOOR_CLOSED;
        }
        break;
    }
    case QS_AK_ESCALATOR:
        a->v_ms = a->pol.esc_speed;
        break;
    case QS_AK_DOORS:
        a->door = QS_DOOR_CLOSED;
        break;
    default:
        break;
    }
    a->sig = -1;
    derive(a);
}

void qs_asset_step(qs_asset_t *a, uint64_t wall_ns, uint64_t mono_ns) { advance(a, wall_ns, mono_ns); }

static int raise_level(qs_asset_t *a, int level, int src)
{
    if (level <= a->level) return 0;
    a->level = level;
    a->cmd_level = level;
    a->cmd_src = src;
    a->t_cmd_ns = a->wall_ns;                  /* receipt time (advance() stored it) */
    a->n_raises++;
    return 1;
}

int qs_asset_decision(qs_asset_t *a, int level, uint64_t wall_ns, uint64_t mono_ns)
{
    advance(a, wall_ns, mono_ns);
    if (level < 0 || level > 2) return -1;
    if (level >= 1 && level >= a->hb_level) {      /* the detector is in this event: a stale lower */
        a->hb_level = level;                          /* heartbeat cannot undo it for QS_HB_LOWER_HOLD_NS */
        a->hb_hold_until_mono = a->mono_ns + QS_HB_LOWER_HOLD_NS;
    }
    int r = raise_level(a, level, QS_CMD_DECISION);
    settle(a);
    return r;
}

int qs_asset_heartbeat(qs_asset_t *a, int level, uint64_t wall_ns, uint64_t mono_ns)
{
    advance(a, wall_ns, mono_ns);              /* a gap >= 200 ms trips the watchdog here first */
    uint64_t m = a->mono_ns;
    if (!a->hb_seen || m - a->last_hb_mono >= QS_WD_TIMEOUT_NS) a->hb_streak_mono = m;   /* new streak */
    a->last_hb_mono = m;
    a->hb_seen = 1;
    if (level >= 0 && level <= 2 && (level >= a->hb_level || m >= a->hb_hold_until_mono)) a->hb_level = level;
    wd_eval(a);
    int r = level < 0 || level > 2 ? -1 : raise_level(a, level, QS_CMD_HEARTBEAT);
    settle(a);
    return r;
}

int qs_asset_reset_blocked(const qs_asset_t *a)
{
    if (a->level < 1) return QS_RESET_BLOCK_NONE;
    if (a->wd) return QS_RESET_BLOCK_DETECTOR_LOST;
    if (a->hb_level >= 1) return QS_RESET_BLOCK_EVENT_ACTIVE;
    return QS_RESET_BLOCK_NONE;
}

int qs_asset_reset(qs_asset_t *a, int force, uint64_t wall_ns, uint64_t mono_ns)
{
    advance(a, wall_ns, mono_ns);
    int why = qs_asset_reset_blocked(a);
    int blocked = why != QS_RESET_BLOCK_NONE;
    /* H2a: force overrides only a lost detector (watchdog tripped: nobody can say the event is over);
     * while the detector reports the event, nothing releases a safe state */
    if (blocked && (!force || why != QS_RESET_BLOCK_DETECTOR_LOST)) return QS_RESET_REFUSED;
    a->level = 0;
    a->fault = 0;
    a->fault_why = QS_FAULT_NONE;
    a->safe_reached = 0;
    a->t_cmd_ns = a->t_safe_ns = 0;
    a->cmd_level = 0;
    a->cmd_src = QS_CMD_NONE;
    if (a->cfg.kind == QS_AK_ELEVATOR && a->edir == 0) { a->door = QS_DOOR_OPEN; a->dwell_s = 0.0; }
    if (a->cfg.kind == QS_AK_TRAIN) a->turn_s = 0.0;
    settle(a);                                 /* the watchdog is untouched: trains stay restricted */
    return blocked ? QS_RESET_FORCED : QS_RESET_APPLIED;
}

void qs_asset_fault(qs_asset_t *a, int why, uint64_t wall_ns, uint64_t mono_ns)
{
    advance(a, wall_ns, mono_ns);
    latch_fault(a, why);
    settle(a);
}

/* -------- restart snapshot */
static uint32_t fnv1a(const void *p, size_t n)
{
    const unsigned char *b = p;
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; i++) { h ^= b[i]; h *= 16777619u; }
    return h;
}

static uint32_t snap_sum(const qs_asset_snap_t *s)
{
    qs_asset_snap_t t = *s;
    t.check = 0;
    return fnv1a(&t, sizeof t);
}

void qs_asset_snapshot(const qs_asset_t *a, qs_asset_snap_t *s, uint32_t seq)
{
    memset(s, 0, sizeof *s);
    s->magic = QS_SNAP_MAGIC;
    s->version = QS_SNAP_VERSION;
    s->seq = seq;
    memcpy(s->id, a->cfg.id, sizeof s->id);
    s->kind = a->cfg.kind;
    s->level = a->level;
    s->fault = a->fault;
    s->fault_why = a->fault_why;
    s->wd = a->wd;
    s->safe_reached = a->safe_reached;
    s->cmd_level = a->cmd_level;
    s->cmd_src = a->cmd_src;
    s->dir = a->dir;
    s->edir = a->edir;
    s->last_edir = a->last_edir;
    s->door = a->door;
    s->hb_level = a->hb_level;
    s->hb_hold_ms = a->hb_hold_until_mono > a->mono_ns
                    ? (int32_t)((a->hb_hold_until_mono - a->mono_ns + 999999ull) / 1000000ull) : 0;
    s->mono_ns = a->mono_ns;
    s->wall_ns = a->wall_ns;
    s->t_cmd_ns = a->t_cmd_ns;
    s->t_safe_ns = a->t_safe_ns;
    s->v_ms = a->v_ms;
    s->x_m = a->x_m;
    s->turn_s = a->turn_s;
    s->h_m = a->h_m;
    s->target_h = a->target_h;
    s->dwell_s = a->dwell_s;
    s->door_t = a->door_t;
    s->act_s = a->act_s;
    s->check = snap_sum(s);
}

int qs_asset_snap_valid(const qs_asset_snap_t *s)
{
    return s->magic == QS_SNAP_MAGIC && s->version == QS_SNAP_VERSION && s->check == snap_sum(s);
}

int qs_asset_resume(qs_asset_t *a, const qs_asset_snap_t *s, uint64_t wall_ns, uint64_t mono_ns, char *why,
                    size_t whylen)
{
    if (s->magic != QS_SNAP_MAGIC || s->version != QS_SNAP_VERSION) { snprintf(why, whylen, "no snapshot"); return -1; }
    if (s->check != snap_sum(s)) { snprintf(why, whylen, "checksum mismatch (torn or corrupt)"); return -1; }
    if (strncmp(s->id, a->cfg.id, sizeof s->id) || s->kind != a->cfg.kind) {
        snprintf(why, whylen, "snapshot of another asset or kind"); return -1;
    }
    if (s->mono_ns > mono_ns) { snprintf(why, whylen, "snapshot from the future (another boot)"); return -1; }
    if (mono_ns - s->mono_ns > QS_SNAP_MAX_AGE_NS) {
        snprintf(why, whylen, "snapshot %.1f s old", (double)(mono_ns - s->mono_ns) / 1e9); return -1;
    }
    if (s->level < 0 || s->level > 2 || s->door < QS_DOOR_NA || s->door > QS_DOOR_LOCKED || s->edir < -1 || s->edir > 1) {
        snprintf(why, whylen, "snapshot out of range"); return -1;
    }
    a->level = s->level;
    a->fault = s->fault != 0;
    a->fault_why = s->fault_why;
    a->wd = s->wd != 0;
    a->safe_reached = s->safe_reached != 0;
    a->cmd_level = s->cmd_level;
    a->cmd_src = s->cmd_src;
    a->t_cmd_ns = s->t_cmd_ns;
    a->t_safe_ns = s->t_safe_ns;
    a->v_ms = s->v_ms < 0.0 ? 0.0 : s->v_ms;
    a->x_m = s->x_m;
    a->dir = s->dir < 0 ? -1 : 1;
    a->turn_s = s->turn_s;
    a->h_m = elev_clamp_h(a, s->h_m);
    a->target_h = elev_clamp_h(a, s->target_h);
    a->edir = s->edir;
    a->last_edir = s->last_edir;
    a->dwell_s = s->dwell_s;
    a->door_t = s->door_t;
    a->door = s->door;
    a->act_s = s->act_s;
    if (a->cfg.kind == QS_AK_TRAIN) {
        double lo = a->cfg.line_lo_km * 1000.0, hi = a->cfg.line_hi_km * 1000.0;
        if (a->x_m < lo) a->x_m = lo;
        if (a->x_m > hi) a->x_m = hi;
    }
    /* the world went on while the controller was down: integrate that time in the latched mode
     * (it is not a missed deadline of this process) */
    a->mono_ns = mono_ns;
    a->wall_ns = wall_ns;
    double gap = (double)(mono_ns - s->mono_ns) / 1e9;
    if (gap > 0.0) {
        double r = physics(a, gap);
        if (r >= 0.0) mark_safe(a, gap - r);
    }
    a->last_hb_mono = a->hb_streak_mono = mono_ns;   /* the watchdog re-arms from now */
    a->hb_seen = 0;
    a->hb_level = s->hb_level >= 0 && s->hb_level <= 2 ? s->hb_level : -1;   /* until the next heartbeat */
    a->hb_hold_until_mono = s->hb_hold_ms > 0 && (uint64_t)s->hb_hold_ms * 1000000ull <= QS_HB_LOWER_HOLD_NS
                            ? s->mono_ns + (uint64_t)s->hb_hold_ms * 1000000ull : 0;   /* same deadline */
    a->sig = -1;
    settle(a);
    return 0;
}

int qs_asset_take_dirty(qs_asset_t *a)
{
    int d = a->dirty;
    a->dirty = 0;
    return d;
}

double qs_asset_speed_kmh(const qs_asset_t *a)
{
    switch (a->cfg.kind) {
    case QS_AK_TRAIN:
    case QS_AK_ESCALATOR: return a->v_ms * 3.6;
    case QS_AK_ELEVATOR:  return a->edir ? a->pol.elev_speed * 3.6 : 0.0;
    default:              return 0.0;
    }
}

double qs_asset_pos_km(const qs_asset_t *a)
{
    return a->cfg.kind == QS_AK_TRAIN ? a->x_m / 1000.0 : a->cfg.station_km;
}

int qs_asset_floor(const qs_asset_t *a)
{
    if (a->cfg.kind != QS_AK_ELEVATOR) return -1;
    return (int)floor(a->h_m / a->pol.elev_floor_h + 0.5);
}

const char *qs_asset_state_str(const qs_asset_t *a) { return qs_asset_state_name(a->cfg.kind, a->state); }

void qs_asset_status(const qs_asset_t *a, qs_status_t *st, uint64_t wall_ns)
{
    memset(st, 0, sizeof *st);
    st->type = QS_ST_ASSET;
    st->source = a->cfg.index >= 0 && a->cfg.index < 0xFFFF ? (uint16_t)a->cfg.index : 0xFFFF;
    st->t_ns = wall_ns;
    snprintf(st->u.asset.id, sizeof st->u.asset.id, "%s", a->cfg.id);
    st->u.asset.t_cmd_ns = a->t_cmd_ns;
    st->u.asset.t_safe_ns = a->t_safe_ns;
    st->u.asset.speed_kmh = (float)qs_asset_speed_kmh(a);
    st->u.asset.pos_km = (float)qs_asset_pos_km(a);
    st->u.asset.height_m = a->cfg.kind == QS_AK_ELEVATOR ? (float)a->h_m : 0.0f;
    uint64_t age = (a->mono_ns - a->last_hb_mono) / 1000000ull;
    st->u.asset.hb_age_ms = (uint16_t)(age > 65535 ? 65535 : age);
    st->u.asset.kind = (uint8_t)a->cfg.kind;
    st->u.asset.state = (uint8_t)a->state;
    st->u.asset.level = (uint8_t)a->level;
    st->u.asset.cmd_level = (uint8_t)a->cmd_level;
    st->u.asset.cmd_src = (uint8_t)a->cmd_src;
    st->u.asset.door = (uint8_t)a->door;
    st->u.asset.wd = (uint8_t)a->wd;
    st->u.asset.fault = (uint8_t)a->fault;
    st->u.asset.fault_why = (uint8_t)a->fault_why;
    st->u.asset.dir = (int8_t)(a->cfg.kind == QS_AK_TRAIN ? a->dir : a->cfg.kind == QS_AK_ELEVATOR ? a->edir : 0);
    st->u.asset.floor = (int8_t)qs_asset_floor(a);
}
