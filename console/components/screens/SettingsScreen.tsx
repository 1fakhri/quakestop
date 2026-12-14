"use client";
// Settings (v2: a form on the page surface, ruled sections, labels above inputs). Primary action: Save and apply (then run a validation from the Validation screen; no live preview). Left: the detector settings the target supports (statusd's
// `settings` command), with the active revision. Right: stations and mode, and the asset policies, read-only
// with their source: the settings command carries no policy keys, so there is no control that would do nothing.
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { corpusTitle, isDevFixture, phaseOf } from "@/lib/derive";
import { shortHash } from "@/lib/settings";
import { setDurationMs } from "@/lib/validation";
import { POLICY_GROUPS, type PolicyInfo } from "@/lib/policy";
import { fmtClock } from "@/lib/format";
import type { HelloAsset, SetEventView, SettingsInfo } from "@/lib/types";
import { SettingsForm } from "../SettingsForm";
import { FirstRun } from "../EmptyTarget";
import { Loading, Panel, Skel } from "../ui";
import { SET_ID } from "./ValidationScreen";

const MODE_LABEL = { dense: "Dense · k-of-n station vote", sparse: "Sparse · on-site estimate" } as const;

export function SettingsScreen({ policy }: { policy: PolicyInfo }) {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  const router = useRouter();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const info: SettingsInfo | null = s.settings ?? (s.hello?.settings ? { values: s.hello.settings, hash: "", n: 0 } : null);
  const stations = s.hello?.stations ?? [];

  const [set, setSet] = useState<SetEventView[] | undefined>();
  useEffect(() => {
    let live = true;
    void store.getJson<{ events: SetEventView[] }>(`/api/sets/${SET_ID}`).then((r) => {
      if (live && r.ok && Array.isArray(r.data?.events)) setSet(r.data.events);
    });
    return () => {
      live = false;
    };
  }, [store]);
  const fullRun = useMemo(() => (set && set.length ? { events: set.length, durationMs: setDurationMs(set, s.corpus) } : undefined), [set, s.corpus]);

  const validating = s.runs.some((r) => r.status === "running");
  const blocked =
    phase === "stale"
      ? `Target disconnected · showing the settings last reported at ${fmtClock(s.lastDataAt)}. Saving resumes when it reconnects.`
      : phase !== "live"
        ? "Connect the QNX target to save settings."
        : s.live?.phase === "running"
          ? "A replay is running. Save when it ends."
          : validating
            ? "A validation run is using the target. Save when it finishes."
            : undefined;

  const header = (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-8 tracking-[-0.01em] text-ink md:text-[28px] md:leading-[34px]">Settings</h1>
        <p className="text-[15px] leading-[22px] text-ink-2">
          {dev ? "Dev fixture · settings go to the fake target, not QNX." : "Detector settings on the QNX target. Saving sends them to statusd, which hands them to the detector."}
        </p>
      </div>
      {info && (
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[15px] leading-[22px] text-ink-2 sm:ml-auto">
          <span>
            Active revision <span className="font-semibold text-ink">{info.rev ?? "–"}</span>
          </span>
          <span>
            · settings hash <span className="font-mono text-ink">{shortHash(info.hash)}</span>
          </span>
        </p>
      )}
    </div>
  );

  if (phase === "loading") return <SettingsSkeleton />;
  if (phase === "first-run") {
    return (
      <div className="flex flex-col gap-4">
        {header}
        <FirstRun />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {header}
      {/* the form on the page surface (ruled sections, labels above inputs), the read-only context beside it */}
      <div className="grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel title="Seismic input" meta={<span>statusd <span aria-hidden>→</span> detector</span>} stamp={phase === "stale" ? <>Last known {fmtClock(s.lastDataAt)}</> : undefined}>
          {info ? (
            <SettingsForm
              info={info}
              stations={stations.length}
              blocked={blocked}
              fullRun={fullRun}
              targetRev={s.state?.settings_rev}
              openEvent={
                s.live?.phase === "running" && s.live.event_id
                  ? { href: `/events/${encodeURIComponent(s.live.event_id)}`, name: corpusTitle(s.live.corpus_id, s.corpus)?.short ?? s.live.event_id }
                  : undefined
              }
              onSave={(patch) => store.command("settings", [patch])}
              onValidate={async () => {
                const r = await store.command("validate", [SET_ID]);
                if (r.ok) router.push("/validation");
                return r;
              }}
            />
          ) : (
            <p className="text-[15px] leading-[22px] text-ink-2">The target has not reported its settings yet. They arrive with its hello and after every change.</p>
          )}
        </Panel>
        <div className="flex min-w-0 flex-col gap-6">
          <Panel title="Stations and mode">
            <dl className="grid max-w-[420px] grid-cols-[88px_1fr] gap-x-3 gap-y-2 text-[15px] leading-[22px]">
              <dt className="text-ink-2">Mode</dt>
              <dd className="text-ink">{s.hello?.mode ? MODE_LABEL[s.hello.mode] : "–"}</dd>
              <dt className="text-ink-2">Stations</dt>
              <dd className="min-w-0">
                {stations.length === 0 ? (
                  <span className="text-ink-2">None reported</span>
                ) : (
                  // human codes in Barlow semibold; no station colours (withdrawn: identity is the label)
                  <ul className="flex flex-wrap gap-x-4 gap-y-1">
                    {stations.map((st) => (
                      <li key={st.id} className="font-semibold text-ink">{`${st.net}.${st.sta}`}</li>
                    ))}
                  </ul>
                )}
              </dd>
            </dl>
            <p className="mt-3 text-[14px] leading-5 text-ink-2">Mode and stations are set when the target is deployed (its settings.conf); the settings command does not change them.</p>
          </Panel>
          <Panel title="Line and asset policies" meta={<span>read-only</span>}>
            <AssetPolicies policy={policy} assets={s.hello?.assets ?? []} />
          </Panel>
        </div>
      </div>
    </div>
  );
}

function AssetPolicies({ policy, assets }: { policy: PolicyInfo; assets: HelloAsset[] }) {
  const count = (k: string) => assets.filter((a) => a.kind === k).length;
  const fmt = (v: string | undefined, unit?: string, values?: Record<string, string>) => (v === undefined ? "default" : values ? values[v] ?? v : `${v}${unit ? ` ${unit}` : ""}`);
  return (
    <div>
      {policy.error ? (
        <p className="text-[15px] leading-[22px] text-ink-2">
          The policy file <span className="font-mono">{policy.source}</span> is not readable here ({policy.error}). The asset controllers use their compiled defaults.
        </p>
      ) : (
        <div className="flex flex-col">
          {POLICY_GROUPS.map((g, gi) => {
            const n = g.kind === "protection" ? undefined : count(g.kind);
            return (
              <section key={g.kind} aria-label={g.title} className={gi > 0 ? "mt-4 border-t border-divider pt-3" : ""}>
                <div className="flex max-w-[420px] items-baseline justify-between gap-2">
                  <h3 className="text-[16px] font-semibold leading-[22px] text-ink">{g.title}</h3>
                  {n !== undefined && <span className="text-[14px] text-ink-2">{n} on this line</span>}
                </div>
                {/* capped at 420 px so a label and its value read as a pair (UI review 5, #26) */}
                <dl className="mt-1.5 grid max-w-[420px] grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-[15px] leading-[22px]">
                  {g.rows.map((r) => (
                    <div key={r.key} className="contents">
                      <dt className="text-ink-2" title={r.key}>{r.label}</dt>
                      <dd className="text-right text-ink">{fmt(policy.values[r.key], r.unit, r.values)}</dd>
                    </div>
                  ))}
                </dl>
                {g.note && <p className="mt-1 text-[14px] leading-5 text-ink-2">{g.note}</p>}
              </section>
            );
          })}
        </div>
      )}
      <p className="mt-4 border-t border-divider pt-3 text-[14px] leading-5 text-ink-2">
        Shipped defaults from <span className="font-mono text-ink-2">{policy.source}</span>. The settings command carries no asset policies, so they are not editable here: change{" "}
        <span className="font-mono text-ink-2">/data/quakestop/policy.conf</span> on the target and restart the asset controllers.
      </p>
    </div>
  );
}

function SettingsSkeleton() {
  return (
    <Loading label="Loading settings" title="Settings" className="flex flex-col gap-6">
      <Skel className="h-[34px] w-40" />
      <div className="grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-[3fr_2fr]">
        <div className="border-t border-divider pt-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="flex flex-col gap-1.5">
                <Skel className="h-4 w-40" />
                <Skel className="h-8" />
                <Skel className="h-4 w-56" />
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-6">
          <Skel className="h-[120px]" />
          <Skel className="h-[360px]" />
        </div>
      </div>
    </Loading>
  );
}
