/* QuakeStop detector core: every decision the detector makes, as portable C11 (no QNX headers,
 * no malloc, no I/O). detector.c is only QNX glue around it (select() over the station devices,
 * the qs/detector channel, timers, pulses); host tests run this same code on real corpus records.
 *
 * Per station, on every Z sample (in packet order):
 *   STA/LTA (qs_stalta, 0.1 Hz detrend) -> trigger when ratio > trig_ratio, de-trigger when
 *   ratio < detrig_ratio. The on-site tau_c-Pd filters (qs_onsite) run on every sample as pre-roll;
 *   a trigger opens the station's 3 s window (once the filters are warm, >= 20 s of data). When
 *   the window is full the station has an intensity estimate:
 *     Pd (cm) -> PGV (cm/s):  log10(PGV) = 0.920 log10(Pd) + 1.642        (Wu & Kanamori 2005)
 *     PGV -> MMI:  MMI = 3.78 + 1.47 log10(PGV)   if log10(PGV) <= 0.53
 *                  MMI = 2.89 + 3.16 log10(PGV)   otherwise                  (Worden et al. 2012)
 *   The PGV is then corrected for California by QS_DET_PGV_LOG10_CA (below): Wu & Kanamori fitted
 *   Taiwan data; one constant offset on log10 PGV, fitted on the TRAINING set only.
 * Health: a station is excluded (healthy_mask bit clear) while its packets carry a
 * QS_H_EXCLUDE_MASK flag and for QS_DET_HEALTH_HOLD_NS after the last one, when no packet has
 * arrived for > QS_STALE_NS (monotonic), and before its first packet.
 *
 * Spike veto: a pick whose station's packets carry QS_H_SPIKE anywhere in
 * [pick - 0.5 s, pick + 3 s] (the on-site window) may neither decide nor count as a vote; the
 * station stays healthy (SPIKE never excludes) and its next pick is judged afresh.
 * Picks age in their station's OWN data time (sample time of its newest sample minus the pick), so
 * a station with a skewed clock or extra latency cannot age anyone else's pick; a station that
 * has gone silent (> QS_STALE_NS) is aged on the monotonic clock instead.
 * Events: the first station trigger opens an event (event_seq++, event_ns = trigger sample time).
 * The event decides at most upward (0 -> 1 -> 2, never down) and closes when no station has been
 * triggered for event_close_s; the level then returns to 0.
 *   est_mmi = max on-site estimate over the healthy triggered stations whose window is full.
 *   dense (configured) and qs_vote_possible(n, k, healthy): decide when qs_vote passes (k of n
 *     healthy triggers within vote_window_s) AND qs_level(est_mmi) >= 1 -> mode VOTE.
 *   otherwise (configured on-site, or dense with < k healthy stations): decide when
 *     qs_level(est_mmi) >= 1 -> mode ONSITE, mode_fallback = 1 if dense was configured.
 *   A later, higher estimate (another station's window) raises the level the same way.
 * Escalation fence (qs_det_escalate): accepted only if the event named by the pulse is the
 * current one, a decision exists (level >= 1) and 0 < requested <= 2 and requested > level; so
 * the forecaster can only move 1 -> 2. It can never create, delay or cancel a decision.
 *
 * Clocks: packet times, now_wall and every time in the output messages are wall ns (qs_wall_ns());
 * now_mono (qs_now_ns()) is only used for staleness, health hold and event close. Host tests pass
 * the simulated arrival time for both. */
#ifndef QS_DETECTOR_CORE_H
#define QS_DETECTOR_CORE_H
#include <stddef.h>
#include <stdint.h>
#include "qs_proto.h"
#include "qs_dsp.h"

#define QS_DET_MAX_ST          32
#define QS_DET_OUTQ            32                 /* pending output messages */
#define QS_DET_HEALTH_HOLD_NS  1000000000ull      /* exclusion held 1 s after the last bad packet */
#define QS_DET_CLOSE_S_DEFAULT 20.0f
#define QS_DET_PICK_MARGIN_S   0.5f   /* pick life = vote_window_s + on-site window + margin */
#define QS_DET_FLUTTER_S       3.5f   /* a re-trigger this soon after the pick is the same arrival */
#define QS_DET_ERR_K_ABOVE_N   "vote_k larger than the number of stations"
#define QS_DET_SPIKE_PRE_NS    500000000ull       /* spike veto starts 0.5 s before the pick */
#define QS_DET_IMP_PRE         50                 /* glitch test: samples before the pick (0.5 s) */
#define QS_DET_IMP_POST        300                /* ... and after it (the 3 s on-site window) */
/* Glitch veto (impulse-duration test): when a pick's on-site window completes, the acceleration
 * a = z - (10 s running mean) over [pick - 0.5 s, pick + 3 s] (350 samples) is a GLITCH if its 5
 * largest |a| samples (50 ms) carry >= QS_DET_GLITCH_TOP5 of the energy sum(a^2). A GLITCH pick
 * may neither decide nor vote (QS_DN_GLITCH_VETO). Measured 2026-12-10 over every pick with a
 * completed window in validation + train (1091 station-picks, all modes): glitch fixtures 0.999;
 * largest real arrival 0.659 (train-scedc-37222092 CI.CCC, local_no_stop), largest local_stop 0.554,
 * largest teleseism 0.608. 0.9 sits between with margin both ways. The count of samples >= half
 * peak does NOT separate (fixtures 3, real arrivals down to 2), so it is not used. */
#define QS_DET_GLITCH_TOP5     0.9f

/* California correction of the Wu & Kanamori (2005) Pd -> PGV intercept, added to log10(PGV).
 * Fitted on corpus/out/train (held out from validation) so that the median residual
 * (largest on-site MMI estimate of the event - labelled site MMI) is zero; recomputed by
 * test_detector's fit_regional_correction_on_train (which fails if this constant drifts from the
 * refit by > 0.005). Value, n and residuals: see QS_DET_PGV_LOG10_CA_FIT. */
/* Fit 2026-12-10 (review round 2) on corpus/out/train (134 events, 131 local events with a
 * pick), dense mode, c = 0 run: median residual +0.299 MMI before -> c = -0.1843 -> +0.000 after
 * (re-run with c: +0.000). Round 1 gave +0.251 / -0.1618; the residuals moved because a station
 * that de-triggers and re-triggers 3.5-6.5 s after its pick now re-picks (QS_DET_FLUTTER_S; round 1
 * swallowed those for the 6.5 s pick life), which adds later, larger windows to "largest estimate
 * of the event". Choice: an offset on log10 PGV, not on MMI, because the Taiwan-derived piece is
 * the Pd -> PGV regression (Wu & Kanamori 2005); Worden et al. 2012 PGV -> MMI is already a
 * California relation, and its two slopes (1.47 / 3.16 MMI per log unit) stay intact. */
#define QS_DET_PGV_LOG10_CA    (-0.1843f)
#define QS_DET_PGV_LOG10_CA_FIT "train 2026-12-10 r2: n=131, median residual +0.299 -> +0.000 MMI"

typedef struct {
    float sta_s, lta_s;          /* STA/LTA time constants, s */
    float trig_ratio, detrig_ratio;
    int   vote_k;                /* k of n (n = number of stations) */
    float vote_window_s;
    float mmi_stop, mmi_slow;    /* policy: level 2 at >= mmi_stop, level 1 at >= mmi_slow */
    int   mode;                  /* QS_CFG_DENSE | QS_CFG_ONSITE */
    float event_close_s;         /* event closes after this long with no station triggered */
    int spike_veto;              /* 1: a pick with QS_H_SPIKE in [pick - 0.5 s, pick + 3 s] may neither
                                  * decide nor vote. Default 0: on the validation set it vetoes real
                                  * P onsets (near-field P exceeds 50x the pre-event RMS) and drops
                                  * dense TP from 19 to 8; see task-4-report.md fix round 1. */
    int glitch_veto;             /* 1 (default): impulse-duration glitch veto (see QS_DET_GLITCH_TOP5) */
    uint32_t rev;                /* settings revision (QS_PC_SETTINGS value); recorded per decision */
} qs_det_settings_t;

void qs_det_settings_default(qs_det_settings_t *s);
/* 0 if every value is in range, else -1 and *err (static string) names the first bad key.
 * Ranges (tightened by security gate 1, H2b, so that no setting can disable or force stops):
 * sta_s [0.05, 2]; lta_s [2, 120] and >= 5 sta_s; trig_ratio [2, 10]; detrig_ratio [1, trig_ratio);
 * vote_k [1, 32] (and <= the station count, checked by the caller); vote_window_s [0.5, 30];
 * mmi_slow [3, 6]; mmi_stop [4, 7] and > mmi_slow; event_close_s [5, 600]; spike_veto {0, 1};
 * glitch_veto {0, 1}. */
int  qs_det_settings_validate(const qs_det_settings_t *s, const char **err);

/* settings.conf: one key=value per line; blank lines and '#' comments ignored; whitespace around
 * keys/values trimmed. Keys: sta_s lta_s trig_ratio detrig_ratio vote_k vote_window_s mmi_stop
 * mmi_slow mode(dense|onsite|sparse) event_close_s spike_veto(0|1) glitch_veto(0|1), stations=NET.STA,... (detector station order),
 * assets=id,... (qs/asset/<id>). Unknown keys, bad numbers and out-of-range values are errors. */
#define QS_DET_NAME_MAX 32
typedef struct {
    qs_det_settings_t s;
    int  n_stations, n_assets;   /* 0 = key absent */
    char stations[QS_DET_MAX_ST][QS_DET_NAME_MAX];
    char assets[QS_DET_MAX_ST][QS_DET_NAME_MAX];
} qs_det_conf_t;
/* Parses text over *out (which the caller pre-fills, e.g. defaults). Returns 0, or -1 with a
 * message "line N: ..." in err; on error *out is unspecified (parse into a copy). */
int  qs_det_conf_parse(const char *text, qs_det_conf_t *out, char *err, size_t errlen);
/* Reads settings.conf into buf (NUL-terminated) and returns its length, or -1 with err set. Only a
 * regular file with one link is read: open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK) then fstat, so a
 * symlink, directory, FIFO, device or hard link planted in run/ (owned by statusd's service uid) is
 * refused without blocking, and so is a file of cap bytes or more. Callers keep their defaults /
 * old settings on -1. Used by the detector and statusd. */
int  qs_det_conf_read(const char *path, char *buf, size_t cap, char *err, size_t errlen);

/* Intensity from the on-site peak displacement (see the top of this file). */
float qs_det_pgv_from_pd(float pd_cm);     /* cm/s; 0 for pd <= 0 */
float qs_det_mmi_from_pgv(float pgv_cms);  /* 0 for pgv <= 0 */
float qs_det_mmi_from_pd(float pd_cm);     /* uncorrected WK2005 + Worden */
/* What the core uses: WK2005 with the California offset (QS_DET_PGV_LOG10_CA), then Worden. */
float qs_det_onsite_mmi(float pd_cm);
float qs_det_onsite_mmi_offset(float pd_cm, float log10_pgv_offset);

typedef union {
    uint16_t type;               /* QS_ST_DECISION | QS_ST_TRIGGER | QS_ST_DETNOTE */
    qs_decision_status_t d;
    qs_trigger_status_t t;
    qs_det_note_t n;
} qs_det_msg_t;

typedef struct {
    qs_stalta_t sl;
    qs_onsite_t on;
    float ratio;                 /* last STA/LTA */
    uint16_t flags;              /* last packet's flags */
    int have_pkt;
    uint64_t last_rx_mono;
    uint64_t bad_until_mono;     /* excluded until (health hold) */
    uint64_t last_sample_ns;     /* sample time of the newest sample */
    int triggered;               /* above the de-trigger ratio */
    uint64_t trig_ns;            /* first trigger in the current event (0 = none) */
    uint64_t pick_mono;          /* monotonic time the pick was processed */
    uint64_t spike_end_ns;       /* sample time of the end of the newest packet flagged QS_H_SPIKE */
    int veto;                    /* the current pick is vetoed (spike flag or glitch impulse) */
    /* impulse-duration test (glitch veto) on the acceleration around the pick */
    float imp_mean;              /* slow running mean of z (DC offset), 10 s */
    float imp_pre[QS_DET_IMP_PRE]; uint32_t imp_pre_i;    /* |z - mean| of the last 0.5 s */
    float imp_win[QS_DET_IMP_PRE + QS_DET_IMP_POST]; int imp_n;  /* [pick - 0.5 s, pick + 3 s] */
    int imp_done;                /* measured for the current pick */
    int imp_nhalf;               /* samples with |a| >= 0.5 peak */
    float imp_top5;              /* energy fraction of the 5 largest |a| */
    float imp_peak;              /* peak |a|, m/s^2 */
    int window;                  /* on-site window opened for this event */
    int has_est;
    float pd_cm, tau_c_s, est_mmi;
} qs_det_station_t;

typedef struct {
    qs_det_settings_t cfg;
    qs_policy_t pol;
    int n;
    qs_det_station_t st[QS_DET_MAX_ST];
    /* event */
    int ev_open;
    uint32_t ev_seq;
    uint64_t ev_ns;
    uint64_t ev_active_mono;     /* last time a station was triggered */
    int level, mode, fallback, escalated;
    int fallback_state;          /* dense configured: 1 while < k healthy stations (for notes) */
    uint32_t last_healthy;       /* healthy mask at the last evaluation */
    /* output queue */
    qs_det_msg_t q[QS_DET_OUTQ];
    uint32_t q_head, q_count, q_dropped;
    float pgv_log10_offset;      /* regional correction in use (QS_DET_PGV_LOG10_CA; tests vary it) */
    /* counters */
    uint32_t esc_accepted, esc_rejected, decisions, events, vetoes, glitch_vetoes;
    /* a valid settings reload received while an event was open: applied when it closes (H2b) */
    int pending;
    qs_det_settings_t pending_s;
} qs_det_t;

/* n_stations in [1, QS_DET_MAX_ST]; s must be valid (else defaults are used). */
/* Invalid settings, or vote_k > n_stations (QS_DET_ERR_K_ABOVE_N), fall back to the defaults
 * (vote_k capped at n_stations) and queue a QS_DN_SETTINGS "rejected" note saying why. */
void qs_det_init(qs_det_t *d, const qs_det_settings_t *s, int n_stations);
/* Validate and apply new settings without resetting the filters (STA/LTA retuned in place).
 * Also rejects vote_k > number of stations. Returns 0 (applied), -1 with *err (rejected, old settings
 * kept), or 1: valid but an event is open, so it is held and applied when the event closes (a later
 * reload replaces it); the QS_DN_SETTINGS note then says a = QS_DN_SETTINGS_DEFERRED, and a second
 * note (a = 1, same rev) follows when it is applied. Emits a QS_DN_SETTINGS note in every case. */
int  qs_det_apply_settings(qs_det_t *d, const qs_det_settings_t *s, uint64_t now_wall, const char **err);
/* Report a settings reload that failed before validation (unreadable file, parse error): emits
 * the same QS_DN_SETTINGS rejection note; the active settings are unchanged. */
void qs_det_settings_rejected(qs_det_t *d, uint32_t rev, const char *why, uint64_t now_wall);
/* The heartbeat rule (the assets' watchdogs trip without it, 200 ms): a heartbeat goes out only if
 * the station loop made a pass within QS_DET_HB_STALL_NS AND at least one station device was open
 * within QS_DET_NO_STATION_NS (security gate 1 run 3, L-b: with nothing readable the detector could
 * not decide, so it lets the assets go protection_degraded instead of looking healthy). 1 = send.
 * Returns the reason otherwise in *why: 1 the loop is wedged, 2 no station open. */
#define QS_DET_HB_STALL_NS    150000000ull
#define QS_DET_NO_STATION_NS  2000000000ull
int  qs_det_heartbeat_ok(uint64_t now_mono, uint64_t last_pass_mono, uint64_t last_open_mono, int *why);
/* Feed one station packet (flags = station_rm's health flags). */
void qs_det_packet(qs_det_t *d, int station, const qs_pkt_t *p, uint64_t now_wall, uint64_t now_mono);
/* Time-based checks without data (staleness, fallback, event close). Call at >= 10 Hz. */
void qs_det_tick(qs_det_t *d, uint64_t now_wall, uint64_t now_mono);
/* A QS_PC_ESCALATE pulse value (QS_PV_PACK(event_seq or 0, level)). Returns QS_ESC_*; emits a
 * QS_DN_ESC_* note, and on acceptance a QS_ST_DECISION with mode FORECAST. */
int  qs_det_escalate(qs_det_t *d, int32_t pulse_value, uint64_t now_wall);
/* Pop the oldest output message; 1 if one was returned, 0 if none. */
int  qs_det_pop(qs_det_t *d, qs_det_msg_t *m);

int      qs_det_level(const qs_det_t *d);           /* current level (0 if no event) */
uint32_t qs_det_event_seq(const qs_det_t *d);       /* current event (0 if none open) */
uint32_t qs_det_healthy_mask(const qs_det_t *d, uint64_t now_mono);
#endif
