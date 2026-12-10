"use client";
import { useSyncExternalStore } from "react";

const mm = (q: string) => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(q) : undefined);

/** matchMedia as a store; server snapshot = false (desktop-first markup). Without matchMedia (tests): false. */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (f) => {
      const m = mm(query);
      m?.addEventListener("change", f);
      return () => m?.removeEventListener("change", f);
    },
    () => mm(query)?.matches ?? false,
    () => false,
  );
}
