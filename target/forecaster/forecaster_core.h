/* QuakeStop forecaster core: the escalation-only AI layer, as portable C11 (no QNX headers, no
 * malloc, no I/O, no clock reads except the optional clock_ns hook used only to time the model).
 * forecaster.c is the QNX glue; host tests run this same code against the detector core on real
 * corpus records (target/forecaster/tests/test_forecaster.c).
 *
 * What it may do: send QS_PC_ESCALATE(event_seq, 2) to qs/detector for an event the detector has
 * already decided at level 1, when the model's estimate is level 2. Nothing else reaches the
 * decision path: it never sends a level below 2, never before a DECISION(seq, 1) has arrived for
 * that event, never for another event, at most once per event. The detector's fence
 * (qs_det_escalate) re-checks all of that, so even a wrong forecaster cannot create, delay or
 * cancel a decision.
 *
 * Per station (every packet of every station, as an extra reader of /dev/qs/station/<id>):
 *   the detector's own trigger rule, with the detector's settings: STA/LTA (qs_stalta) on Z, trigger
 *   when the ratio > trig_ratio while not triggered, de-trigger below detrig_ratio; a re-trigger
 *   within QS_DET_FLUTTER_S of the window start is the same arrival. The feature extractor
 *   (qs_features.h, the code the training features came from) runs on every sample as pre-roll; a
 *   trigger opens its 3 s window at that sample (window = the next 300 samples, exactly what
 *   qs_feat_from_record and the detector's on-site layer use).
 * Per event:
 *   QS_PC_TRIGGER(seq, station) (the detector's first pick) opens the event at that station. If the
 *   station's newest window opened at most QS_FC_BIND_NS of its data ago, that window is the
 *   event's (the forecaster read the trigger sample already); otherwise the event waits for the
 *   station's next trigger (the forecaster is behind the detector). A bound window is never
 *   restarted. When the window is full (t = 3 s): the 15 features -> qs_gbm_predict -> log10 PGA ->
 *   qs_mmi_from_pga -> qs_level(policy) = forecast level; status QS_ST_FORECAST (kind GBM).
 *   Excluded window (ruling, fix round 1): if the window saw any flag of QS_H_EXCLUDE_MASK (GAP,
 *   FLAT, STALE, SKEW; a sequence gap of our own reader counts as GAP), the forecaster makes NO
 *   estimate: kind NONE with reason gap / flatline / stale, so no escalation. The detector excludes
 *   such a station from its own decision; escalating on data the deterministic path rejected would
 *   be a false-stop source with no validation evidence behind it.
 *   Fallback (kind FALLBACK), clean windows only: the table failed its check (no_model), the model
 *   output is not finite (invalid), or the timeout below; the detector's tau_c-Pd on-site
 *   intensity of the same window, qs_det_onsite_mmi(Pd) (detector_core, same constants). A
 *   non-finite fallback estimate is reported NONE / invalid.
 *   No estimate (kind NONE): an excluded window (above), the station's filters were not warm at its
 *   trigger, the station is unknown, non-finite features, or < 1 s of samples before the timeout.
 *   Timeout: 3 s of window samples not in within QS_FC_TIMEOUT_NS (monotonic) of the TRIGGER pulse:
 *   the partial window's tau_c-Pd estimate if it has >= 1 s of clean samples, else NONE.
 *   QS_PC_DECISION(seq, level) records the detector's level for the open event (other seq: ignored,
 *   counted). Escalation: forecast level 2 AND decided level exactly 1 -> one QS_PC_ESCALATE(seq, 2),
 *   whether the forecast or the decision came last; a fallback estimate escalates under the same
 *   rule (the fence applies to it like to the model). A new TRIGGER replaces the event (an unfinished
 *   one is reported NONE / SUPERSEDED); an event is forgotten QS_FC_KEEP_NS after its TRIGGER.
 * Settings: the detector's settings.conf (STA/LTA and trigger ratios, mmi_slow / mmi_stop);
 * qs_fc_settings retunes STA/LTA in place like the detector. */
#ifndef QS_FORECASTER_CORE_H
#define QS_FORECASTER_CORE_H
#include <stdint.h>
#include "qs_proto.h"
#include "qs_dsp.h"
#include "qs_features.h"
#include "detector_core.h"

#define QS_FC_MAX_ST      QS_DET_MAX_ST
#define QS_FC_OUTQ        16
#define QS_FC_TIMEOUT_NS  4000000000ull   /* 3 s of window samples must arrive within 4 s of TRIGGER */
#define QS_FC_BIND_NS     1500000000ull   /* a window opened this recently (station data time) is the trigger's */
#define QS_FC_KEEP_NS     120000000000ull /* an event is forgotten 120 s after its TRIGGER */
#define QS_FC_MIN_PARTIAL 100             /* a timed-out window needs >= 1 s of clean samples for a fallback estimate */

typedef struct {
    qs_stalta_t sl;
    qs_feat_t   ft;
    int      triggered;          /* above the de-trigger ratio */
    uint64_t trig_ns;            /* sample time of the newest window start (0 = none) */
    int      warm;               /* qs_feat_trigger accepted it (filters warm) */
    uint16_t win_flags;          /* QS_H_EXCLUDE_MASK flags seen in packets carrying window samples */
    int      bound;              /* the window belongs to the open event (never restarted) */
    int      await;              /* the open event waits for this station's next trigger */
    int      have_seq;
    uint32_t last_seq;
    uint64_t last_sample_ns;
} qs_fc_station_t;

typedef struct {
    int      open, done, esc_sent;
    uint32_t seq;
    int      st;                 /* trigger station (-1 unknown) */
    uint64_t pulse_mono;
    int      decided;            /* highest level from QS_PC_DECISION for this event */
    float    feat[QS_FEAT_N];    /* the features the GBM got (GBM forecasts; for tests and the log) */
    qs_forecast_status_t res;
} qs_fc_event_t;

#define QS_FC_OUT_ESCALATE 1     /* MsgSendPulse(qs/detector, QS_PC_ESCALATE, value) */
#define QS_FC_OUT_STATUS   2     /* qs_link_post(qs/statusd, &status) */
typedef struct {
    int kind;
    int32_t value;               /* ESCALATE: QS_PV_PACK(event_seq, 2) */
    qs_forecast_status_t st;     /* STATUS */
} qs_fc_out_t;

typedef struct {
    qs_det_settings_t cfg;
    qs_policy_t pol;
    int n;
    int model_ok;                /* qs_gbm_check() passed */
    qs_fc_station_t st[QS_FC_MAX_ST];
    qs_fc_event_t ev;
    qs_fc_out_t q[QS_FC_OUTQ];
    uint32_t q_head, q_count, q_dropped;
    uint64_t (*clock_ns)(void);  /* optional: times qs_gbm_predict (eval_ns); NULL -> 0 */
    /* counters */
    uint32_t triggers, decisions, wrong_seq, forecasts, gbm, fallbacks, nones, timeouts, escalations;
    uint32_t max_eval_ns;
    int pending;                 /* valid settings received while an event was open (run 2): applied at its close */
    qs_det_settings_t pending_s;
} qs_fc_t;

/* s: the detector's settings (invalid -> defaults); n_stations in [0, QS_FC_MAX_ST]. */
void qs_fc_init(qs_fc_t *f, const qs_det_settings_t *s, int n_stations, int model_ok);
/* New settings: STA/LTA retuned in place. Returns 0 applied, -1 invalid (ignored), or 1 deferred: an
 * event is open (ev.open), so they are held, like the detector's (security gate 1 run 2), and applied
 * when the event is forgotten (QS_FC_KEEP_NS after its TRIGGER); a newer reload replaces a held one. */
int  qs_fc_settings(qs_fc_t *f, const qs_det_settings_t *s);
/* Station i's stream restarted (device reopened): fresh filters; an event bound to it keeps waiting. */
void qs_fc_station_reset(qs_fc_t *f, int i);
void qs_fc_packet(qs_fc_t *f, int i, const qs_pkt_t *p, uint64_t now_wall, uint64_t now_mono);
/* A pulse from the detector: QS_PC_TRIGGER or QS_PC_DECISION (others ignored). */
void qs_fc_pulse(qs_fc_t *f, int code, int32_t value, uint64_t now_wall, uint64_t now_mono);
/* Timeout and event expiry. Call at >= 10 Hz. */
void qs_fc_tick(qs_fc_t *f, uint64_t now_wall, uint64_t now_mono);
/* Oldest output first; 1 if one was returned. */
int  qs_fc_pop(qs_fc_t *f, qs_fc_out_t *o);
/* Glue without a fixed station list (no argv list, no stations=): may it rescan /dev/qs/station/ and
 * re-initialise on a changed list now? Yes when a device is missing, or when no event is open (a
 * scan taken while station_rm was still creating its devices must not stay partial until a device
 * disappears). Never with a fixed list, never while an event is open (its station index would move). */
int  qs_fc_rescan_due(const qs_fc_t *f, int fixed_list, int any_missing);
#endif
