"use client";

// "I think he'll play" (owner, 2026-11-17: "some people are still out from last week, give me an option to select mark i
// think will play which will allow u to put them in lineup instead of auto bench"). Sleeper often keeps last week's Out
// tag until a new report; marking a player here makes every lineup tool (Lineups → Optimize, Set lineups) treat him as
// playable THIS WEEK. Byes and long-term statuses (IR / PUP / Sus / NA / DNR) still keep him out. Per browser, per week —
// a new week starts clean.
import { useCallback, useMemo, useSyncExternalStore } from "react";

const KEY = "fantis_will_play_v1";
const EVT = "fantis:will-play";

/** Statuses a "will play" mark can override: short-term ones that are often just last week's tag. */
export const OVERRIDABLE = new Set(["Out", "COV", "Doubtful"]);

function read(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function subscribe(cb: () => void) {
  const on = (e: Event) => {
    if (e instanceof StorageEvent && e.key !== KEY) return;
    cb();
  };
  window.addEventListener("storage", on);
  window.addEventListener(EVT, on);
  return () => {
    window.removeEventListener("storage", on);
    window.removeEventListener(EVT, on);
  };
}

function parse(raw: string, week: number): string[] {
  try {
    const v = JSON.parse(raw) as { week?: number; ids?: unknown };
    if (v?.week !== week || !Array.isArray(v.ids)) return [];
    return v.ids.filter((x): x is string => typeof x === "string").slice(0, 200);
  } catch {
    return [];
  }
}

export function useWillPlay(week: number) {
  const raw = useSyncExternalStore(subscribe, read, () => "");
  const ids = useMemo(() => parse(raw, week), [raw, week]);
  const set = useMemo(() => new Set(ids), [ids]);
  const toggle = useCallback(
    (id: string) => {
      const cur = parse(read(), week);
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      try {
        window.localStorage.setItem(KEY, JSON.stringify({ week, ids: next }));
      } catch {
        /* storage blocked: the mark just won't stick */
      }
      window.dispatchEvent(new Event(EVT));
    },
    [week]
  );
  /** True when a "will play" mark should override this player's injury tag. */
  const overrides = useCallback((id: string, inj: string | null | undefined) => !!inj && OVERRIDABLE.has(inj) && set.has(id), [set]);
  return { willPlay: set, toggleWillPlay: toggle, overrides };
}
