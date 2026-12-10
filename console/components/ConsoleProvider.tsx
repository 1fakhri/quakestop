"use client";
// Owns the one bridge connection for the whole console. The console key arrives as a prop from a
// server component (derived from QS_TOKEN on the server); it is used only for the WS subprotocol and X-QS-Key.
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ConsoleStore, initialState, type ConsoleState } from "@/lib/ws";
import type { ProcsInfo } from "@/lib/procs";

export interface ConsoleConfig {
  bridgePort: number;
  consoleKey: string;
  /** host:port the bridge dials for statusd (display only) */
  statusdAddr: string;
  /** the shipped procs.conf (roles, run-once processes): lets the strip tell an idle replayer from a dead process */
  procs?: ProcsInfo;
}

const Ctx = createContext<{ store: ConsoleStore; config: ConsoleConfig } | null>(null);

/** `store` is for tests (a pre-filled store); the console creates its own. */
export function ConsoleProvider({ config, children, store: given }: { config: ConsoleConfig; children: ReactNode; store?: ConsoleStore }) {
  const [store] = useState(() => given ?? new ConsoleStore({ bridgePort: config.bridgePort, consoleKey: config.consoleKey }));
  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);
  return <Ctx.Provider value={{ store, config }}>{children}</Ctx.Provider>;
}

export function useConsoleStore() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useConsoleStore outside ConsoleProvider");
  return c;
}

export function useConsole(): ConsoleState {
  const { store } = useConsoleStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => initialState);
}
