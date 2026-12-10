"use client";
// First run / no target: calm, exact, actionable. Left-aligned, no illustration.
import { useState } from "react";
import { ArrowClockwiseIcon, CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { StatusIcon, iconWeight } from "./Status";
import { Button } from "./ui";
import { useConsole, useConsoleStore } from "./ConsoleProvider";

export interface EmptyTargetProps {
  statusdAddr: string;
  bridgeAddr: string;
  bridgeUp: boolean;
  authFailed?: boolean;
  onCheckAgain: () => void;
}

/** The one first-run treatment every screen shows when no target was seen this session (UI gate 1 minor). */
export function FirstRun({ what }: { what?: string }) {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  return (
    <EmptyTarget
      statusdAddr={config.statusdAddr}
      bridgeAddr={`127.0.0.1:${config.bridgePort}`}
      bridgeUp={s.bridge === "open"}
      authFailed={s.conn?.status === "auth_failed"}
      onCheckAgain={() => store.retryNow()}
      what={what}
    />
  );
}

export function EmptyTarget({ statusdAddr, bridgeAddr, bridgeUp, authFailed, onCheckAgain, what }: EmptyTargetProps & { what?: string }) {
  const [checking, setChecking] = useState(false);
  return (
    <section aria-labelledby="empty-title" className="max-w-[680px] rounded-panel border border-hairline bg-panel p-6">
      <p className="label-micro">First run</p>
      <h2 id="empty-title" className="mt-2 text-title font-medium text-ink">No QNX target connected</h2>
      <p className="mt-2 max-w-[60ch] text-em text-ink-2">
        The console only shows what the QNX target reports. Start the target and this screen fills in on its own.
        {what && <> {what}</>}
      </p>

      <ol className="mt-6 flex flex-col divide-y divide-divider border-y border-divider">
        <Step n={1} title="Start the target" detail={`Boots QuakeStop on QNX 8.0 in QEMU and forwards statusd to ${statusdAddr}.`} command="./run-quakestop.sh"
          status={authFailed ? { kind: "fault", text: "Target rejected the token: QS_TOKEN must match on both sides" } : { kind: "normal", text: `Waiting for statusd at ${statusdAddr}` }} />
        <Step n={2} title="Start the bridge" detail="Relays statusd to this console on the host. Binds 127.0.0.1 only." command="pnpm bridge"
          status={bridgeUp ? { kind: "safe", text: `Bridge reachable at ${bridgeAddr}` } : { kind: "fault", text: `Bridge not reachable at ${bridgeAddr}` }} />
      </ol>

      <div className="mt-6 flex items-center gap-3">
        <Button
          variant="primary"
          onClick={() => {
            setChecking(true);
            onCheckAgain();
            setTimeout(() => setChecking(false), 1200);
          }}
          disabled={checking}
        >
          <ArrowClockwiseIcon size={14} weight={iconWeight(14)} aria-hidden />
          {checking ? "Checking…" : "Check again"}
        </Button>
        <span className="text-body text-ink-3">The console also retries on its own every few seconds.</span>
      </div>
    </section>
  );
}

function Step({ n, title, detail, command, status }: { n: number; title: string; detail: string; command: string; status: { kind: "normal" | "safe" | "fault"; text: string } }) {
  const [copied, setCopied] = useState(false);
  return (
    <li className="grid grid-cols-[24px_1fr] gap-x-3 py-4">
      <span className="font-mono text-body text-ink-3">{n}</span>
      <div className="min-w-0">
        <p className="text-body font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-body text-ink-2">{detail}</p>
        <div className="mt-2 flex max-w-full items-center gap-2 rounded-control border border-control-border bg-page py-1 pl-3 pr-1">
          <code className="min-w-0 flex-1 truncate font-mono text-body text-ink">{command}</code>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(command).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1200);
              });
            }}
            aria-label={`Copy ${command}`}
            className="grid h-7 w-7 place-items-center rounded-control text-ink-2 hover:bg-white/5 hover:text-ink"
          >
            {copied ? <CheckIcon size={14} weight={iconWeight(14)} aria-hidden /> : <CopyIcon size={14} weight={iconWeight(14)} aria-hidden />}
          </button>
        </div>
        <p className="mt-2 flex items-center gap-1.5 text-body text-ink-2">
          <StatusIcon kind={status.kind} size={14} />
          <span className="font-mono">{status.text}</span>
        </p>
      </div>
    </li>
  );
}
