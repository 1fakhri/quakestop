/* statusd core: binary status messages (qs_proto.h) -> JSON lines (docs/statusd-protocol.md).
 * Portable C11 (no QNX, no I/O, no malloc, no clock reads: every time is passed in); host-tested in
 * statusd/tests/test_state.c. statusd.c is the QNX glue: it serialises every call under one mutex.
 *
 * Lines go out through the broadcast callback (every authenticated client) or, for the lines a new
 * client gets right after auth, through qs_sd_connect()'s callback. Every line has type, seq (+1 per
 * line per process lifetime) and t (wall ns string), in that order.
 *
 * Events. A detector event (event_seq) opens on its first QS_ST_TRIGGER (or DECISION) and gets the
 * id ev-<event_ns / 1e6>-<boot_id[0..6]> (event_ns = sample time of its first station trigger).
 * During a replay it closes at the replay's END/ABORT (or when the detector opens another event);
 * outside a replay it closes at the detector's QS_DN_EVENT_END. Closing emits the final budget, then
 * the event (also kept in a ring of the last 32, resent after hello); at a replay end the core then
 * emits `replay {phase:"end"}`, so the order is budget -> event -> replay end. A detector event is
 * named by its event_seq AND event_ns (the detector restarts for every replay, so its seq starts at 1
 * again): messages of one of the last QS_SD_RING closed events (same seq and event_ns) are counted and
 * dropped; a message with the open event's seq but another event_ns is a new event (a restarted
 * detector), which closes the open one; a trigger or decision with event_ns 0 that names no open event
 * is counted and dropped (it cannot be told from a late one).
 *
 * Budget (per event): wave_s = first trigger (the first P pick, normally the nearest station) -
 * origin; link_ms = t_arrival - t_origin of the first-picked station's packets (measured by the wave
 * reader) else event.conf link_delay_ms; vote_s = first decision - first trigger;
 * decide_to_cmd_us[asset] = t_cmd - t_decision of the first decision that reached the asset's
 * cmd_level (assets whose level came from a heartbeat, cmd_src HEARTBEAT, are left out);
 * worst_us = max; warning_s = t_strong at the site - the first level-2 (stop) decision: absent
 * while there is no level-2 decision, null when the event never reaches strong shaking. origin and t_strong come from the replayed event's event.conf (offsets
 * from the record's sample 0, scaled by 1/speed onto the replay's wall clock). Provisional lines
 * (final:false) go out at each decision and whenever another asset's command lands; the final one
 * at close. Unknown values are null. */
#ifndef QS_STATE_H
#define QS_STATE_H
#include <stddef.h>
#include <stdint.h>
#include "qs_proto.h"
#include "qs_dsp.h"
#include "asset_core.h"
#include "detector_core.h"
#include "json.h"
#include "cmd.h"

#define QS_SD_MAX_ST    QS_DET_MAX_ST    /* seismic stations */
#define QS_SD_MAX_AS    QS_LINE_MAX_AS
#define QS_SD_RING      32               /* closed events resent after hello */
#define QS_SD_EV_MAX    12288            /* one serialised event object */
#define QS_SD_LINE_MAX  (16 * 1024)      /* one line, excluding '\n' */
#define QS_SD_MAX_PROC  32
/* Worst-case bytes of the burst qs_sd_connect() writes to one client (statusd's per-client output
 * ring must hold it, plus live lines arriving meanwhile): hello and settings (each bounded by one
 * line), 32 ring events (the event object is bounded by QS_SD_EV_MAX, its line header by 160 bytes)
 * and one process line per process slot, each with its '\n'. A process line is at most ~320 bytes:
 * name <= 31 chars of [A-Za-z0-9_.-] (no escapes), every number at its widest, all optional fields. */
#define QS_SD_EVLINE_MAX  (QS_SD_EV_MAX + 160)
#define QS_SD_PROCLINE_MAX 384
#define QS_SD_CONNECT_MAX (2 * (QS_SD_LINE_MAX + 1) + QS_SD_RING * (QS_SD_EVLINE_MAX + 1) + \
                           QS_SD_MAX_PROC * (QS_SD_PROCLINE_MAX + 1))
_Static_assert(QS_SD_EVLINE_MAX <= QS_SD_LINE_MAX, "an event line must fit one line");
#define QS_SD_ID_MAX    40               /* "ev-<13 digits>-<6>" */
#define QS_SD_ASSET_STALE_NS 1000000000ull   /* no asset status for 1 s -> state "offline" */
#define QS_SD_STATE_MIN_NS     50000000ull   /* state lines at most every 50 ms (10 Hz timer) */

/* ---- event.conf (corpus/<id>/event.conf, written by the corpus tool) ----
 * key=value, '#' comments; unknown keys, duplicates and bad values are errors. Times are ns after
 * the record's sample 0 (the replay's t0_ns at speed 1); "none" where the manifest has null.
 *   origin_ns, t_strong_ns, site_station (NET.STA), label (stop | no_stop), mag, name (printable
 *   ASCII without " \ , up to 47), site_mode ([a-z_]{1,15}), link_delay_ms (0..60000) */
typedef struct {
    int      have_origin, have_strong, have_mag, have_link;
    uint64_t origin_ns, t_strong_ns;
    double   mag;
    int      link_delay_ms;
    char     site_station[20];
    char     label[8];
    char     name[48];
    char     site_mode[16];
} qs_event_meta_t;
int qs_event_meta_parse(const char *text, qs_event_meta_t *m, char *err, size_t errlen);

/* ---- wave lines: 100 -> 50 Hz Z decimation and the station's STA/LTA ratio ----
 * Anti-alias: 7-tap half-band FIR h = [-1 0 9 16 9 0 -1] / 32 (unity DC gain, zero at 50 Hz),
 * every second output kept. The ratio is libqsdsp's STA/LTA on the 100 Hz Z samples with the active
 * sta_s / lta_s (the detector's own characteristic function), 0 during its warm-up. A packet that
 * does not follow the previous one (seq gap, QS_H_GAP) restarts the filter history. */
#define QS_WAVE_TAPS 7
typedef struct {
    float    x[QS_WAVE_TAPS];   /* newest first */
    int      nx;                /* valid history */
    int      phase;             /* 0: next input sample produces an output */
    uint32_t last_seq;
    int      have_seq;
    qs_stalta_t sl;
    float    ratio;
} qs_wave_t;
void qs_wave_init(qs_wave_t *w, float sta_s, float lta_s);
void qs_wave_retune(qs_wave_t *w, float sta_s, float lta_s);
/* One packet in; up to zcap decimated samples out (5 for a 10-sample packet). *t0 = wall ns of the
 * first output sample (the FIR's centre tap). Returns the number of samples. */
int  qs_wave_push(qs_wave_t *w, const qs_pkt_t *p, float *z, int zcap, uint64_t *t0);

/* ---- the core ---- */
typedef void (*qs_sd_emit_fn)(void *ctx, const char *line, size_t len);   /* line ends in '\n' */

typedef struct {
    int      have;
    uint64_t rx_ns;              /* wall ns the last status arrived */
    struct qs_asset_st a;
    char     last_state[24];     /* last emitted asset line */
    uint64_t last_t_cmd, last_t_safe;
    int      emitted;
} qs_sd_asset_t;

typedef struct {
    uint64_t t_cmd, t_safe;
    int      cmd_src, cmd_level;
    int      have_cmd, have_d2c;
    int64_t  d2c_us;
} qs_sd_evasset_t;

typedef struct {
    int      open, ended;        /* ended: QS_DN_EVENT_END seen (a replay keeps it open) */
    uint32_t seq;
    char     id[QS_SD_ID_MAX];
    uint64_t event_ns;           /* first trigger */
    int      replay;             /* source: replay (1) / live (0) */
    char     corpus_id[72];
    int      npick;
    struct { int st; uint64_t t; float ratio; } pick[QS_SD_MAX_ST];
    int      ndec, level, mode, fallback, escalated, vote_k, vote_n, final_level;
    uint64_t t_dec_first, t_dec_level[3];
    float    est_mmi, est_mmi_max;
    uint32_t settings_rev;
    int      have_link;
    double   link_ms;
    uint16_t health_or[QS_SD_MAX_ST];
    qs_sd_evasset_t as[QS_SD_MAX_AS];
    /* forecaster (QS_ST_FORECAST): the latest status for this event; changed = the detector accepted
     * an escalation for it (QS_DN_ESC_ACCEPTED or an escalated_by_ai decision), not the request */
    int      fc_have, fc_changed_sent, esc_accepted;
    qs_forecast_status_t fc;
} qs_sd_event_t;

typedef struct {
    int      used;
    char     name[32];
    uint32_t pid, restarts;
    int      prio, policy, state;
    uint64_t last_restart_ns;        /* supervisor fields (Task 7), each in the line only when set */
    uint32_t backoff_ms, flags;
} qs_sd_proc_t;

typedef struct {
    char     boot_id[17];        /* 16 hex chars */
    uint64_t seq;
    qs_line_t line;              /* hello.line, hello.assets, asset order */
    int      cfg_mode;           /* QS_CFG_*: hello.mode */
    /* seismic stations, in the detector's index order */
    int      n_st;
    char     st_id[QS_SD_MAX_ST][QS_DET_NAME_MAX];
    uint16_t st_flags[QS_SD_MAX_ST];
    float    st_ratio[QS_SD_MAX_ST];
    int64_t  st_link_ns[QS_SD_MAX_ST];
    int      st_link_have[QS_SD_MAX_ST];
    qs_sd_asset_t as[QS_SD_MAX_AS];
    /* settings: what the detector runs (active) and the last one sent to it (pending) */
    qs_det_settings_t set;       /* active */
    uint32_t settings_rev;       /* rev of the active settings */
    uint32_t rev_counter;        /* last rev handed out (each accepted settings command: +1) */
    int      pending;
    qs_det_settings_t set_pending;
    uint32_t rev_pending;
    int      want_conf_write;    /* glue: rewrite settings.conf from sd->set (a reload was rejected) */
    int      level;              /* current detector level (open event), 0 otherwise */
    uint32_t closed_seq;         /* last closed detector event (its late messages are dropped) ... */
    uint64_t closed_ns;          /* ... identified by seq AND event_ns: the supervisor restarts the
                                  * detector for every replay, so its seq starts at 1 again each time */
    uint32_t closed_hist_seq[QS_SD_RING];   /* the last QS_SD_RING closed events (seq, event_ns), */
    uint64_t closed_hist_ns[QS_SD_RING];    /* so an older one's late message is dropped too */
    int      closed_hist_next, closed_hist_n;
    qs_sd_event_t ev;
    /* replay / drill */
    int      replay_active;
    char     replay_corpus[72];
    uint64_t replay_t0_ns;
    float    replay_speed;
    int      meta_have;
    qs_event_meta_t meta;
    int      drill_active;
    qs_sd_proc_t proc[QS_SD_MAX_PROC];
    /* ring of closed events (serialised event objects) */
    int      ring_n, ring_next;
    char     ring_id[QS_SD_RING][QS_SD_ID_MAX];
    uint16_t ring_len[QS_SD_RING];
    char     ring_json[QS_SD_RING][QS_SD_EV_MAX];
    uint64_t last_state_ns;
    /* counters */
    uint32_t n_lines, n_overflow, n_bad, n_late;
    /* scratch */
    char     lbuf[QS_SD_LINE_MAX + 2];
    char     ebuf[QS_SD_EV_MAX];
    qs_sd_emit_fn emit;
    void    *emit_ctx;
} qs_sd_t;

/* boot_id: 16 hex characters (statusd: random per start). stations: n ids (NET.STA) in the
 * detector's index order. set/rev: the settings in force at start. */
void qs_sd_init(qs_sd_t *sd, const char *boot_id, const qs_line_t *line, int cfg_mode,
                const char st[][QS_DET_NAME_MAX], int n_st, const qs_det_settings_t *set, uint32_t rev,
                qs_sd_emit_fn emit, void *ctx);
void qs_sd_set_stations(qs_sd_t *sd, const char st[][QS_DET_NAME_MAX], int n_st);

/* Lines a new client gets right after its auth reply: hello, settings, the event ring (oldest
 * first), the process table. */
void qs_sd_connect(qs_sd_t *sd, uint64_t now, qs_sd_emit_fn fn, void *ctx);

/* One message received on qs/statusd (len = bytes received). REPLAY START needs the event's
 * metadata: the glue reads event.conf and calls qs_sd_on_replay() itself; through this function
 * it gets meta NULL. QS_ST_CMD is not handled here (the glue validates and executes it).
 * Returns 0, or -1 for a short / unknown / malformed message (counted in n_bad). */
int  qs_sd_dispatch(qs_sd_t *sd, const void *msg, size_t len, uint64_t now);
void qs_sd_on_replay(qs_sd_t *sd, const qs_replay_status_t *r, const qs_event_meta_t *meta, uint64_t now);

/* 10 Hz: the `state` line (skipped if the previous one is younger than 50 ms). */
void qs_sd_tick(qs_sd_t *sd, uint64_t now);
/* Wave reader: one station's decimated chunk and its link delay (t_arrival - t_origin). */
void qs_sd_wave(qs_sd_t *sd, uint64_t now, int st, uint64_t t0, const float *z, int nz, float ratio,
                int64_t link_ns);

/* Settings command: validated patch -> the merged settings to write (QS_E_OK) or E_ARG / E_BUSY. */
int  qs_sd_settings_prepare(qs_sd_t *sd, const qs_settings_patch_t *p, qs_det_settings_t *out,
                            const char **why);
/* The file holds `s` (rev = ++rev_counter, returned): pending until the detector's note.
 * detector_reached = 0 (no detector to pulse): applied at once (the detector reads the file at
 * start) and the `settings` line goes out now. */
uint32_t qs_sd_settings_commit(qs_sd_t *sd, const qs_det_settings_t *s, int detector_reached, uint64_t now);

/* Replay / drill running (commands then answer E_BUSY, except stop). */
int  qs_sd_busy(const qs_sd_t *sd);

/* A `reply` line into buf (with '\n'); detail / req may be NULL. Returns the length or -1. */
int  qs_sd_reply(qs_sd_t *sd, uint64_t now, int err, const char *detail, const char *req, char *buf, size_t cap);
/* The same with "server_proof" (the successful auth reply, docs/statusd-protocol.md) when proof != NULL. */
int  qs_sd_reply_proof(qs_sd_t *sd, uint64_t now, int err, const char *detail, const char *req, const char *proof,
                       char *buf, size_t cap);

/* Event id for event_ns: "ev-<ms>-<boot6>". */
void qs_sd_event_id(const char *boot_id, uint64_t event_ns, char *out, size_t cap);
#endif
