/* Portable station core: ring with per-reader cursors, fault injection, health on ingest. */
#include <errno.h>
#include <math.h>
#include <string.h>
#include "station_core.h"

void qs_ring_init(qs_ring_t *r)
{
    memset(r, 0, sizeof *r);
}

void qs_ring_push(qs_ring_t *r, const qs_pkt_t *p)
{
    r->buf[r->head % QS_RING_LEN] = *p;
    r->head++;
}

int qs_ring_ready(const qs_ring_t *r, uint64_t cursor)
{
    return cursor < r->head;
}

int qs_ring_next(const qs_ring_t *r, uint64_t *cursor, qs_pkt_t *out, uint32_t *lost)
{
    if (*cursor >= r->head) return 0;
    int overrun = 0;
    if (r->head - *cursor > QS_RING_LEN) {
        uint64_t oldest = r->head - QS_RING_LEN;
        *lost += (uint32_t)(oldest - *cursor);
        *cursor = oldest;
        overrun = 1;
    }
    *out = r->buf[*cursor % QS_RING_LEN];
    if (overrun) out->flags |= QS_H_GAP;
    (*cursor)++;
    return 1;
}

void qs_station_init(qs_station_t *s)
{
    memset(s, 0, sizeof *s);
    qs_ring_init(&s->ring);
    qs_health_init(&s->health);
    s->inject = QS_INJ_CLEAR;
}

static int pkt_valid(const qs_pkt_t *p)
{
    if (p->n == 0 || p->n > QS_PKT_MAX) return 0;
    for (int i = 0; i < p->n; i++)
        if (!isfinite(p->z[i]) || !isfinite(p->n_[i]) || !isfinite(p->e[i])) return 0;
    return 1;
}

int qs_station_ingest(qs_station_t *s, const qs_pkt_t *in, uint64_t now_ns, uint64_t now_mono_ns)
{
    if (!pkt_valid(in)) { s->pkts_rejected++; return -1; }
    qs_pkt_t p = *in;
    if (p.t_arrival_ns == 0) p.t_arrival_ns = now_ns;

    /* Track the real signal before injection, so flat-line holds the true last value. */
    const int last = p.n - 1;
    float real_last[3] = { p.z[last], p.n_[last], p.e[last] };

    switch (s->inject) {
    case QS_INJ_GAP:
        s->pkts_dropped++;
        s->last[0] = real_last[0]; s->last[1] = real_last[1]; s->last[2] = real_last[2];
        s->have_last = 1;
        return 0;
    case QS_INJ_FLATLINE:
        for (int i = 0; i < p.n; i++) { p.z[i] = s->hold[0]; p.n_[i] = s->hold[1]; p.e[i] = s->hold[2]; }
        break;
    case QS_INJ_SPIKE:
        p.z[0] += QS_INJ_SPIKE_MS2;
        s->inject = QS_INJ_CLEAR;   /* one-shot */
        break;
    default:
        break;
    }
    s->last[0] = real_last[0]; s->last[1] = real_last[1]; s->last[2] = real_last[2];
    s->have_last = 1;

    p.flags = qs_health_update(&s->health, &p, now_ns);   /* writer flags ignored */
    qs_ring_push(&s->ring, &p);
    s->last_flags = p.flags;
    s->last_arrival_ns = now_ns;        /* receipt time here (wall, reported) */
    s->last_rx_mono_ns = now_mono_ns;   /* STALE clock; QS_INJ_GAP drops refresh neither */
    s->last_seq = p.seq;
    s->pkts_in++;
    if (p.flags & QS_H_GAP) s->pkts_gap++;
    return 1;
}

uint16_t qs_station_flags_now(const qs_station_t *s, uint64_t now_mono_ns)
{
    uint16_t f = s->last_flags;
    uint64_t last = s->last_rx_mono_ns;
    if (last && now_mono_ns > last && now_mono_ns - last > QS_STALE_NS) f |= QS_H_STALE;
    return f;
}

int qs_station_set_inject(qs_station_t *s, uint32_t mode)
{
    if (mode > QS_INJ_MAX) return -1;
    if (mode == QS_INJ_FLATLINE) {
        if (s->have_last) { s->hold[0] = s->last[0]; s->hold[1] = s->last[1]; s->hold[2] = s->last[2]; }
        else { s->hold[0] = s->hold[1] = s->hold[2] = 0.0f; }
    }
    s->inject = mode;
    return 0;
}

void qs_station_info(const qs_station_t *s, uint64_t now_mono_ns, qs_health_info_t *out)
{
    memset(out, 0, sizeof *out);
    out->flags = qs_station_flags_now(s, now_mono_ns);
    out->inject = (uint16_t)s->inject;
    out->last_seq = s->last_seq;
    out->t_last_arrival_ns = s->last_arrival_ns;
    out->pkts_in = s->pkts_in;
    out->pkts_gap = s->pkts_gap;
    out->pkts_dropped = s->pkts_dropped;
    out->pkts_rejected = s->pkts_rejected;
}

int qs_station_read_admit(long euid, const long *open_uids, int n, const qs_rm_uids_t *u)
{
    int is_det = u->detector > 0 && euid == u->detector;
    if (euid != 0 && !is_det && euid != u->forecaster && euid != u->service && euid != u->writer) return EACCES;
    int mine = 0, others = 0;
    for (int i = 0; i < n; i++) {
        if (open_uids[i] == euid) mine++;
        if (!(u->detector > 0 && open_uids[i] == u->detector)) others++;
    }
    if (is_det) return mine < QS_RM_DET_READERS ? 0 : EBUSY;
    if (euid != 0 && mine >= QS_RM_PER_UID) return EBUSY;
    return others < QS_RM_MAX_READERS - QS_RM_DET_READERS ? 0 : EBUSY;
}

int qs_station_open_admit(long euid, int mode, const long *open_uids, int n, const qs_rm_uids_t *u)
{
    if (mode == QS_OPEN_WRITE) return u->writer > 0 && euid == u->writer ? 0 : EACCES;
    return qs_station_read_admit(euid, open_uids, n, u);
}
