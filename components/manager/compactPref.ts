"use client";

import { useSyncExternalStore } from "react";

// "Compact" manager header: the top bar and the menu row collapse into one slim bar (the menu opens as a dropdown).
// A per-browser preference in localStorage; same tiny external-store shape as lib/leagueFavorites.ts.
const KEY = "fantis_mgr_compact_v1";
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setCompact(v: boolean) {
  try {
    window.localStorage.setItem(KEY, v ? "1" : "0");
  } catch {}
  listeners.forEach((l) => l());
}

export function useCompact(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    read,
    () => false
  );
}
