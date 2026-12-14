"use client";
// Detector settings form. Label above input, helper text, error text below; inline errors block the save.
// "Save and apply": POST settings (only the changed keys; statusd merges them), then wait for the next
// `settings` line: applied (new settings_rev) or rejected by the detector (old settings + rejected_rev).
// On applied it shows the settings hash the next validation run is recorded under and offers the run.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { CheckIcon, CircleNotchIcon, ClockIcon, WarningOctagonIcon } from "@/components/Glyphs";
import type { SettingsInfo } from "@/lib/types";
import { SETTINGS_SCHEMA } from "@/bridge/validate";
import { FIELD_LABEL, GROUPS, VETOES, fmtSetting, formFrom, patchOf, shortHash, validateForm, type FieldDef, type FormValues } from "@/lib/settings";
import { fmtDuration } from "@/lib/validation";
import { Button } from "./ui";
import { ConfirmBar, ConfirmButton } from "./Confirm";
import { iconWeight } from "./Status";

type CmdResult = { ok: boolean; status: number; error?: string; detail?: string };

export interface SettingsFormProps {
  /** active settings as the bridge last reported them */
  info: SettingsInfo | null;
  /** seismic stations (vote_k <= n) */
  stations: number;
  /** why saving is not possible right now (no target, replay running); disables the save */
  blocked?: string;
  onSave: (patch: Record<string, number | boolean>) => Promise<CmdResult>;
  onValidate: () => Promise<CmdResult>;
  /** the full validation set, for the offer after a save */
  fullRun?: { events: number; durationMs: number };
  /** the target's settings_rev from its state line: the baseline when only hello settings (no revision) are known */
  targetRev?: number;
  /** how long a save waits before it offers retry / stop waiting (ms) */
  confirmMs?: number;
  /** the event this console knows is open (a held revision waits for it, N19) */
  openEvent?: { href: string; name: string };
}

type Phase =
  | { k: "idle" }
  | { k: "sending" }
  // fromRev: the revision active when the save was sent; patch: what it asked for. Only a later revision that
  // carries the patch is "applied", only a later rejected_rev is "rejected"; a hello means "reconnected, check".
  | { k: "pending"; fromN: number; fromRev?: number; patch: Record<string, number | boolean>; slow: boolean; reconnected: boolean; detail?: string; deferredRev?: number }
  | { k: "applied"; rev?: number; hash: string }
  | { k: "rejected"; rev?: number; keptRev?: number; detail?: string }
  | { k: "refused"; message: string };

const CONFIRM_MS = 10_000;

function refusal(r: CmdResult): string {
  if (r.error === "E_ARG") return "The target refused these settings (E_ARG): statusd checks the same ranges and rules, and one of them failed. Nothing was changed.";
  if (r.error === "E_BUSY") return `The target is busy${r.detail ? ` (${r.detail})` : ": a replay or drill is running"}. Save again when it ends. Nothing was changed.`;
  if (r.status === 503 || r.status === 0) return "The QNX target is not connected. Nothing was changed.";
  if (r.status === 401) return "The bridge session ended (the bridge restarted). Open the link run-quakestop.sh printed.";
  return `The save failed (${r.error ?? `HTTP ${r.status}`}). Nothing was changed.`;
}

/** The active values carry every key of the patch (numbers compared to float precision: the target echoes f32s). */
export function carriesPatch(values: Record<string, unknown> | null, patch: Record<string, number | boolean>): boolean {
  if (!values) return false;
  return Object.entries(patch).every(([k, v]) => {
    const got = values[k];
    if (typeof v === "boolean") return got === v || got === (v ? 1 : 0);
    return typeof got === "number" && Math.abs(got - v) <= 1e-6 * Math.max(1, Math.abs(v));
  });
}

export function SettingsForm({ info, stations, blocked, onSave, onValidate, fullRun, targetRev, confirmMs = CONFIRM_MS, openEvent }: SettingsFormProps) {
  const active = info?.values ?? null;
  const [values, setValues] = useState<FormValues>(() => formFrom(active));
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [attempted, setAttempted] = useState(false);
  const [phase, setPhase] = useState<Phase>({ k: "idle" });
  const [runState, setRunState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const formRef = useRef<HTMLFormElement>(null);

  const errors = useMemo(() => validateForm(values, { stations }), [values, stations]);
  const patch = useMemo(() => patchOf(values, active), [values, active]);
  const changed = Object.keys(patch);
  const dirty = changed.length > 0;

  // a new settings message while no save is in flight: follow the target if the form is clean
  const lastN = useRef(info?.n ?? 0);
  useEffect(() => {
    if (!info || info.n === lastN.current) return;
    lastN.current = info.n;
    if (phase.k !== "pending" && phase.k !== "sending" && !dirty) setValues(formFrom(info.values));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info]);

  useEffect(() => {
    if (phase.k !== "pending" || phase.slow || phase.deferredRev !== undefined) return;
    const id = setTimeout(() => setPhase((p) => (p.k === "pending" ? { ...p, slow: true } : p)), confirmMs);
    return () => clearTimeout(id);
  }, [phase, confirmMs]);

  const set = (k: string, v: string | boolean) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setConfirming(false);
    if (phase.k === "applied" || phase.k === "refused" || phase.k === "rejected") setPhase({ k: "idle" });
  };
  const showErr = (k: string) => (attempted || touched[k]) && errors[k];
  // waiting blocks a second save only until the slow timeout or a reconnect; then retry or stop waiting
  const [confirming, setConfirming] = useState(false);
  const busy = phase.k === "sending" || (phase.k === "pending" && !phase.slow && !phase.reconnected && phase.deferredRev === undefined);
  const canSave = dirty && !blocked && !busy;
  // invalid values: the button looks disabled but stays focusable; pressing it moves focus to the first error (M23)
  const invalid = canSave && Object.keys(errors).length > 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAttempted(true);
    if (Object.keys(errors).length > 0) {
      const order = [...GROUPS.flatMap((g) => g.fields.map((f) => f.key)), ...VETOES.map((v) => v.key)];
      const key = order.find((k) => errors[k]) ?? Object.keys(errors)[0];
      formRef.current?.querySelector<HTMLElement>(`[name="${key}"]`)?.focus();
      return;
    }
    if (!canSave) return;
    // M3: Save and apply only arms the save; the confirm step in the footer sends it
    setConfirming(true);
  };

  const send = async () => {
    setConfirming(false);
    if (!canSave || Object.keys(errors).length > 0) return;
    // captured before the reply: the settings line can arrive first
    const fromN = info?.n ?? 0;
    const fromRev = info?.rev ?? targetRev;
    const sent = patch;
    setPhase({ k: "sending" });
    const r = await onSave(sent);
    if (!r.ok) {
      setPhase({ k: "refused", message: refusal(r) });
      return;
    }
    setPhase((p) => (p.k === "sending" ? { k: "pending", fromN, fromRev, patch: sent, slow: false, reconnected: false, detail: r.detail } : p));
  };

  // resolve a pending save from the settings messages that arrive after it was sent (one may land before the reply)
  const seenN = useRef(0);
  useEffect(() => {
    if (phase.k !== "pending" || !info || info.n <= Math.max(phase.fromN, seenN.current)) return;
    seenN.current = info.n;
    const later = (rev: number | undefined) => rev !== undefined && (phase.fromRev === undefined || rev > phase.fromRev);
    if (info.fromHello) {
      if (!phase.reconnected) setPhase({ ...phase, reconnected: true });
      return;
    }
    if (later(info.rejectedRev)) {
      setPhase({ k: "rejected", rev: info.rejectedRev, keptRev: info.rev, detail: info.detail });
      return;
    }
    // H2b: a valid revision held until the open event closes: saved, not yet applied (the plain line follows)
    if (info.rejectedRev === undefined && later(info.deferredRev) && phase.deferredRev === undefined) {
      setPhase({ ...phase, deferredRev: info.deferredRev });
      return;
    }
    if (info.rejectedRev === undefined && info.deferredRev === undefined && later(info.rev) && carriesPatch(info.values, phase.patch)) {
      setPhase({ k: "applied", rev: info.rev, hash: info.hash });
      setValues(formFrom(info.values));
      setTouched({});
      setAttempted(false);
    }
    // anything else (a resend, another client's save, an older rejection) leaves the save pending
  }, [phase, info]);

  const stopWaiting = () => setPhase({ k: "idle" });

  const discard = () => {
    setValues(formFrom(active));
    setTouched({});
    setAttempted(false);
    setPhase({ k: "idle" });
  };

  const startRun = async () => {
    setRunState({ busy: true });
    const r = await onValidate();
    setRunState(r.ok ? { busy: false } : { busy: false, error: r.error === "E_BUSY" ? "A validation run is already in progress." : refusal(r) });
  };

  const nErr = Object.keys(errors).length;
  const floating = dirty || confirming || busy || phase.k === "pending";
  // N19: a held revision: the fields it changes read "pending <new> · active <old>"
  const held = phase.k === "pending" && phase.deferredRev !== undefined ? phase.patch : undefined;

  return (
    <form ref={formRef} onSubmit={submit} noValidate aria-label="Detector settings" className="flex flex-col">
      {/* ruled sections on the page surface (v2: no slabs): each group opens with a full-width rule and a sentence-case
          title; the legend floats so the rule runs unbroken instead of being cut by the legend */}
      <div className="flex flex-col gap-7">
        {GROUPS.map((g, gi) => (
          <fieldset key={g.id} className={`min-w-0 ${gi > 0 ? "border-t border-divider pt-4" : ""}`}>
            <legend className="float-left w-full text-[16px] font-semibold leading-[22px] text-ink">{g.title}</legend>
            {g.note && <p className="clear-left pt-1 text-[14px] leading-5 text-ink-2">{g.note}</p>}
            <div className="clear-left grid grid-cols-1 gap-x-8 gap-y-5 pt-3 sm:grid-cols-2">
              {g.fields.map((f) => (
                <NumberField
                  key={f.key}
                  def={f}
                  value={String(values[f.key] ?? "")}
                  activeText={fmtSetting(f.key, active?.[f.key])}
                  pendingText={held && f.key in held ? fmtSetting(f.key, held[f.key]) : undefined}
                  changed={f.key in patch}
                  error={showErr(f.key) || undefined}
                  stations={stations}
                  onChange={(v) => set(f.key, v)}
                  onBlur={() => setTouched((t) => ({ ...t, [f.key]: true }))}
                />
              ))}
            </div>
          </fieldset>
        ))}
        <fieldset className="min-w-0 border-t border-divider pt-4">
          <legend className="float-left w-full text-[16px] font-semibold leading-[22px] text-ink">Vetoes</legend>
          <div className="clear-left flex flex-col divide-y divide-divider pt-1">
            {VETOES.map((v) => (
              <Toggle key={v.key} id={v.key} label={v.label} helper={v.helper} checked={values[v.key] === true} changed={v.key in patch}
                activeText={fmtSetting(v.key, active?.[v.key])} onChange={(b) => set(v.key, b)} />
            ))}
          </div>
        </fieldset>
      </div>

      {/* sticky only while there is something to save or a save is in flight (ruling 14 after UI review 5): then it
          floats on the raised surface with a 1 px rule over it, so the field it passes over never reads as cut off.
          At rest it sits at the end of the form, in the flow, and covers nothing. */}
      <div
        data-testid="settings-footer"
        data-sticky={floating || undefined}
        className={`mt-6 border-t pb-3 pt-3 ${floating ? "sticky bottom-0 z-[2] -mx-4 border-control-off bg-raised px-4 sm:-mx-3 sm:px-3" : "border-divider"}`}
      >
        <Outcome phase={phase} fullRun={fullRun} runState={runState} onRun={startRun} onStopWaiting={stopWaiting} activeRev={info?.rev ?? targetRev} openEvent={openEvent} />
        <div className="flex flex-col items-stretch gap-x-3 gap-y-2 sm:flex-row sm:flex-wrap sm:items-center">
          <p className="min-w-0 flex-1 text-[15px] leading-[22px] text-ink-2" aria-live="polite">
            {blocked ? (
              <span className="text-ink">{blocked}</span>
            ) : attempted && nErr > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-ink">
                <WarningOctagonIcon size={14} weight={iconWeight(14)} className="shrink-0 text-serious" aria-hidden />
                {nErr === 1 ? "1 value needs fixing" : `${nErr} values need fixing`} before saving.
              </span>
            ) : dirty ? (
              <>
                <span className="font-semibold text-ink">{changed.length} {changed.length === 1 ? "change" : "changes"}</span>: {changed.map((k) => FIELD_LABEL[k] ?? k).join(", ")}
              </>
            ) : (
              "No changes. The form shows the settings active on the target."
            )}
          </p>
          {confirming && canSave ? (
            <div className="w-full rounded-control border border-control-border bg-raised px-3 py-2.5 sm:w-auto sm:min-w-[360px]">
              <ConfirmBar
                testId="settings-confirm"
                question={<>Apply {changed.length === 1 ? "this change" : `these ${changed.length} changes`} to the detector on the target?</>}
                consequence={
                  <>
                    {changed.map((k, i) => (
                      <span key={k}>
                        {i > 0 && " · "}
                        {FIELD_LABEL[k] ?? k} {fmtSetting(k, active?.[k])} → <span className="font-semibold text-ink">{fmtSetting(k, patch[k])}</span>
                      </span>
                    ))}
                    {" · applies from the next event."}
                  </>
                }
                verb="Apply"
                onConfirm={() => void send()}
                onCancel={() => setConfirming(false)}
              />
            </div>
          ) : (
          <div className="flex items-center justify-end gap-2">
            {dirty && !busy && (
              <Button variant="ghost" onClick={discard}>
                Discard
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={!canSave}
              aria-disabled={invalid || undefined}
              data-testid="save"
              className="flex-1 sm:flex-none aria-disabled:border-control-off! aria-disabled:bg-transparent! aria-disabled:text-ink-off! aria-disabled:hover:bg-transparent!"
            >
              {busy ? <CircleNotchIcon size={14} weight={iconWeight(14)} aria-hidden /> : null}
              Save and apply
            </Button>
          </div>
          )}
        </div>
      </div>
    </form>
  );
}

/** an outcome line above the footer's actions: on the page surface, divided from the actions by a rule */
const OUTCOME = "mb-3 flex items-start gap-2 border-b border-divider pb-3 text-[15px] leading-[22px]";

function Outcome({
  phase,
  fullRun,
  runState,
  onRun,
  onStopWaiting,
  activeRev,
  openEvent,
}: {
  phase: Phase;
  fullRun?: SettingsFormProps["fullRun"];
  runState: { busy: boolean; error?: string };
  onRun: () => void;
  onStopWaiting: () => void;
  activeRev?: number;
  openEvent?: SettingsFormProps["openEvent"];
}) {
  if (phase.k === "pending" && phase.deferredRev !== undefined) {
    // N19: says which revision is saved and which stays active, so neither reads as applied
    return (
      <div data-testid="settings-deferred" role="status" className={OUTCOME}>
        <ClockIcon size={16} weight={iconWeight(16)} className="mt-[3px] shrink-0 text-ink-2" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-em font-semibold text-ink">
            Saved as revision {phase.deferredRev} · waits for the open event to close.
            {activeRev !== undefined && <> Revision {activeRev} stays active until then.</>}
          </p>
          <p className="mt-0.5 text-ink-2">
            The detector holds a new revision while an event is open, so a decision in progress keeps the settings it started with.{" "}
            {openEvent ? (
              <>
                Open event:{" "}
                <Link href={openEvent.href} className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">
                  {openEvent.name}
                </Link>
                .
              </>
            ) : (
              "The detector reports the open event; this console has not received it yet."
            )}
          </p>
        </div>
      </div>
    );
  }
  if (phase.k === "sending" || phase.k === "pending") {
    const pending = phase.k === "pending";
    const reconnected = pending && phase.reconnected;
    return (
      <div role="status" className={OUTCOME}>
        {reconnected ? (
          <WarningOctagonIcon size={16} weight={iconWeight(16)} className="mt-[3px] shrink-0 text-serious" aria-hidden />
        ) : (
          <CircleNotchIcon size={16} weight={iconWeight(16)} className="mt-[3px] shrink-0 text-ink-2" aria-hidden />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-ink">
            {!pending
              ? "Sending to statusd…"
              : reconnected
                ? "The target reconnected while this save was pending. Check whether it took effect: the active values are shown next to each field."
                : "Sent. Waiting for the detector to apply the new revision."}
          </p>
          {pending && phase.slow && !reconnected && (
            <p className="mt-0.5 text-ink-2">
              No confirmation yet. statusd accepted the command; the detector confirms when it reads its settings{phase.detail ? ` (${phase.detail})` : ""}. Save again to retry, or stop waiting.
            </p>
          )}
        </div>
        {pending && (phase.slow || reconnected) && (
          <Button size="sm" variant="ghost" onClick={onStopWaiting}>
            Stop waiting
          </Button>
        )}
      </div>
    );
  }
  if (phase.k === "applied") {
    return (
      // N18: neutral, on the page surface, with a plain check: it states a verified result (the detector applied the
      // revision). ShieldCheck and green mean an asset reached its safe state.
      <div data-testid="settings-applied" role="status" className="mb-3 border-b border-divider pb-3">
        <p className="flex items-center gap-2 text-em font-semibold text-ink">
          <CheckIcon size={16} weight={iconWeight(16)} className="shrink-0 text-ink" aria-hidden />
          Applied · revision {phase.rev ?? "–"}
        </p>
        <p className="mt-1 text-[15px] leading-[22px] text-ink-2">
          Validation runs started now are recorded under settings hash <code className="font-mono text-ink">{shortHash(phase.hash)}</code>.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {/* secondary: Save and apply is the form's one primary action */}
          <ConfirmButton
            testId="run-validation"
            disabled={runState.busy}
            question={<>Replay {fullRun ? <>{fullRun.events} recorded events</> : "the validation set"} on the target, one after another?</>}
            consequence={<>{fullRun ? <>{fullRun.events} events · about {fmtDuration(fullRun.durationMs)} · </> : null}each stop is commanded to every asset; Line shows REPLAY during the run.</>}
            confirmLabel="Run validation"
            onConfirm={onRun}
          >
            Run validation{fullRun ? <span className="font-normal"> · {fullRun.events} events · about {fmtDuration(fullRun.durationMs)}</span> : null}
          </ConfirmButton>
          <Link href="/validation" className="text-[15px] text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">
            or run one class on Validation
          </Link>
        </div>
        {runState.error && <p className="mt-2 text-[15px] text-ink">{runState.error}</p>}
      </div>
    );
  }
  if (phase.k === "rejected" || phase.k === "refused") {
    return (
      // no tinted slab: the fault glyph (shape, amber) and the words carry it
      <div role="alert" className={OUTCOME}>
        <WarningOctagonIcon size={16} weight={iconWeight(16)} className="mt-[3px] shrink-0 text-serious" aria-hidden />
        <div className="min-w-0 text-ink">
          {phase.k === "rejected" ? (
            <>
              <p className="text-em font-semibold">The detector rejected revision {phase.rev ?? "–"}</p>
              {phase.detail && <p className="mt-0.5 font-mono text-ink">{phase.detail}</p>}
              <p className="mt-0.5 text-ink-2">
                Revision {phase.keptRev ?? "–"} stays active. Your edits are still in the form: change them and save again.
              </p>
            </>
          ) : (
            <p>{phase.message}</p>
          )}
        </div>
      </div>
    );
  }
  return null;
}

function rangeText(def: FieldDef, stations: number): string {
  const [lo, hi] = SETTINGS_SCHEMA[def.key].range;
  const max = def.key === "vote_k" && stations > 0 ? Math.min(hi, stations) : hi;
  return `${lo}–${max}${def.unit ? ` ${def.unit}` : ""}`;
}

function NumberField({ def, value, activeText, pendingText, changed, error, stations, onChange, onBlur }: {
  def: FieldDef; value: string; activeText: string; pendingText?: string; changed: boolean; error?: string; stations: number; onChange: (v: string) => void; onBlur: () => void;
}) {
  const id = useId();
  const help = `${id}-help`;
  const err = `${id}-err`;
  return (
    <div className="min-w-0">
      {/* the active value only when the field differs from it ("was 5"); an unchanged field is the active value */}
      <div className="flex flex-wrap items-baseline gap-x-3">
        <label htmlFor={id} className="text-[15px] font-semibold leading-[22px] text-ink">
          {def.label}
        </label>
        {pendingText !== undefined ? (
          <span className="text-[14px] leading-5 text-ink-2">pending <span className="text-ink">{pendingText}</span> · active {activeText}</span>
        ) : changed ? (
          <span className="text-[14px] leading-5 text-ink-2">was {activeText}</span>
        ) : null}
      </div>
      {/* 184 px: values are 1–4 characters, with the unit inside the input (UI review 5, #26) */}
      <div className="relative mt-1.5 w-[184px] max-w-full">
        <input
          id={id}
          name={def.key}
          inputMode={def.key === "vote_k" ? "numeric" : "decimal"}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? `${err} ${help}` : help}
          className={`h-10 w-full scroll-mb-40 rounded-control border bg-page pl-3 text-[16px] tabular-nums text-ink transition-colors duration-150 placeholder:text-ink-3 ${def.unit ? "pr-9" : "pr-3"} ${
            error ? "border-serious" : changed ? "border-ink" : "border-control-border hover:border-ink-2"
          }`}
        />
        {def.unit && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[15px] text-ink-2">{def.unit}</span>}
      </div>
      <p id={help} className="mt-1.5 text-[14px] leading-5 text-ink-2">
        {def.helper} <span className="whitespace-nowrap">Range {rangeText(def, stations)}.</span>
      </p>
      {error && (
        <p id={err} className="mt-1 flex items-start gap-1.5 text-[14px] font-semibold leading-5 text-serious">
          <WarningOctagonIcon size={14} weight={iconWeight(14)} className="mt-[3px] shrink-0" aria-hidden />
          {error}
        </p>
      )}
    </div>
  );
}

function Toggle({ id, label, helper, checked, changed, activeText, onChange }: {
  id: string; label: string; helper: string; checked: boolean; changed: boolean; activeText: string; onChange: (b: boolean) => void;
}) {
  const uid = useId();
  return (
    <div className="flex items-start gap-6 py-3">
      <div className="min-w-0 flex-1">
        <p id={`${uid}-l`} className="text-[15px] font-semibold leading-[22px] text-ink">
          {label}
        </p>
        <p id={`${uid}-h`} className="mt-0.5 text-[14px] leading-5 text-ink-2">
          {helper}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        {/* a square switch (radius 2 like every control; no pill), with its state as a word beside it */}
        <span className="flex items-center gap-2.5">
          <span aria-hidden className="w-7 text-right text-[15px] text-ink">{checked ? "On" : "Off"}</span>
          <button
            type="button"
            role="switch"
            name={id}
            aria-checked={checked}
            aria-labelledby={`${uid}-l`}
            aria-describedby={`${uid}-h`}
            onClick={() => onChange(!checked)}
            className={`relative h-6 w-11 rounded-control border transition-colors duration-150 ${checked ? "border-ink bg-ink" : "border-control-border bg-page hover:border-ink-2"}`}
          >
            <span
              aria-hidden
              className={`absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 rounded-[1px] transition-transform duration-150 ${checked ? "translate-x-[22px] bg-page" : "translate-x-[3px] bg-ink-2"}`}
            />
          </button>
        </span>
        {changed && <span className="text-[14px] leading-5 text-ink-2">was {activeText}</span>}
      </div>
    </div>
  );
}
