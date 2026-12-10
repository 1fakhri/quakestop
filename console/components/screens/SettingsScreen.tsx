"use client";
// Settings. Primary action: Save and apply (then run a validation from the Validation screen; no live preview). Left: the detector settings the target supports (statusd's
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
import { stationColor } from "@/lib/stations";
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
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-title font-medium text-ink">Settings</h1>
        <p className="text-body text-ink-2">
          {dev ? "Dev fixture · settings go to the fake target, not QNX." : "Detector settings on the QNX target. Saving sends them to statusd, which hands them to the detector."}
        </p>
      </div>
      {info && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-body text-ink-2 sm:ml-auto">
          <span>
            Active revision <span className="font-mono text-ink">{info.rev ?? "–"}</span>
          </span>
          <span>
            settings hash <span className="font-mono text-ink">{shortHash(info.hash)}</span>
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
    <div className="flex flex-col gap-4">
      {header}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr]">
        <Panel title="Seismic input" meta={<span>statusd <span aria-hidden>→</span> detector</span>} stamp={phase === "stale" ? <>Last known <span className="font-mono">{fmtClock(s.lastDataAt)}</span></> : undefined}>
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
            <p className="text-body text-ink-2">The target has not reported its settings yet. They arrive with its hello and after every change.</p>
          )}
        </Panel>
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="Stations and mode">
            <dl className="grid grid-cols-[96px_1fr] gap-x-3 gap-y-2 text-body">
              <dt className="text-ink-2">Mode</dt>
              <dd className="text-ink">{s.hello?.mode ? MODE_LABEL[s.hello.mode] : "–"}</dd>
              <dt className="text-ink-2">Stations</dt>
              <dd className="min-w-0">
                {stations.length === 0 ? (
                  <span className="text-ink-2">None reported</span>
                ) : (
                  <ul className="flex flex-wrap gap-x-3 gap-y-1">
                    {stations.map((st) => (
                      <li key={st.id} className="inline-flex items-center gap-1.5">
                        <span aria-hidden className="inline-block h-2 w-2 rounded-[2px]" style={{ background: stationColor(`${st.net}.${st.sta}`, stations.map((x) => `${x.net}.${x.sta}`)) }} />
                        <span className="font-mono text-ink">{`${st.net}.${st.sta}`}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </dl>
            <p className="mt-3 text-body text-ink-2">Mode and stations are set when the target is deployed (its settings.conf); the settings command does not change them.</p>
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
        <p className="text-body text-ink-2">
          The policy file <span className="font-mono">{policy.source}</span> is not readable here ({policy.error}). The asset controllers use their compiled defaults.
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {POLICY_GROUPS.map((g) => {
            const n = g.kind === "protection" ? undefined : count(g.kind);
            return (
              <section key={g.kind} aria-label={g.title}>
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="label-micro">{g.title}</h3>
                  {n !== undefined && (
                    <span className="text-body text-ink-2">
                      <span className="font-mono">{n}</span> on this line
                    </span>
                  )}
                </div>
                <dl className="mt-1.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-body">
                  {g.rows.map((r) => (
                    <div key={r.key} className="contents">
                      <dt className="text-ink-2" title={r.key}>{r.label}</dt>
                      <dd className={`text-right ${r.values ? "text-ink" : "font-mono text-ink"}`}>{fmt(policy.values[r.key], r.unit, r.values)}</dd>
                    </div>
                  ))}
                </dl>
                {g.note && <p className="mt-1 text-body text-ink-2">{g.note}</p>}
              </section>
            );
          })}
        </div>
      )}
      <p className="mt-4 border-t border-divider pt-3 text-body text-ink-2">
        Shipped defaults from <span className="font-mono text-ink-2">{policy.source}</span>. The settings command carries no asset policies, so they are not editable here: change{" "}
        <span className="font-mono text-ink-2">/data/quakestop/policy.conf</span> on the target and restart the asset controllers.
      </p>
    </div>
  );
}

function SettingsSkeleton() {
  return (
    <Loading label="Loading settings" title="Settings" className="flex flex-col gap-4">
      <Skel className="h-[26px] w-40" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr]">
        <div className="rounded-panel border border-hairline bg-panel p-4">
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
        <div className="flex flex-col gap-4">
          <Skel className="h-[120px] rounded-panel" />
          <Skel className="h-[360px] rounded-panel" />
        </div>
      </div>
    </Loading>
  );
}
