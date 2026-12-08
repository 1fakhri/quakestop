"use client";
import { useSyncExternalStore } from "react";

/** matchMedia as a store; server snapshot = false (desktop-first markup). */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (f) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", f);
      return () => m.removeEventListener("change", f);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}
