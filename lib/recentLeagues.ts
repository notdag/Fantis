"use client";

import { useSyncExternalStore } from "react";

// Leagues you opened most recently (newest first, max 8), so the league switcher can offer them before the A–Z list.
// Browser-local only (localStorage), same external-store shape as lib/leagueFavorites.ts.
const KEY = "fantis_recent_leagues_v1";
const MAX = 8;
const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cached: string[] = [];
const EMPTY: string[] = [];

function read(): string[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === cachedRaw) return cached;
    cachedRaw = raw;
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    cached = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, MAX) : [];
    return cached;
  } catch {
    return EMPTY;
  }
}

export function rememberLeague(id: string) {
  if (!id) return;
  const cur = read();
  if (cur[0] === id) return;
  const next = [id, ...cur.filter((x) => x !== id)].slice(0, MAX);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    return;
  }
  listeners.forEach((l) => l());
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

export function useRecentLeagues(): string[] {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}
