"use client";

// Live playoff status for every in-season league + the site-wide "Playoff leagues only" switch (owner, 2026-12-14).
// One load per page session (module cache, 10 min), shared by every page that asks. Reads: our own small route for each
// league's playoff settings, then Sleeper's public API in the browser (rosters for standings; this week's matchups once
// every NFL game of the week is final; the winners bracket only once the playoffs have started). No database writes,
// nothing sent to Sleeper. Pure rules: lib/playoffStatus.ts.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { getMatchups, getRosters, getState } from "./sleeper";
import { getWeekGameStates } from "./espnGames";
import {
  applyWeek,
  bracketVerdict,
  regularSeasonVerdict,
  weekResults,
  type BracketGame,
  type PlayoffVerdict,
  type TeamRecord,
} from "./playoffStatus";

export type PlayoffMap = Map<string, PlayoffVerdict>;

interface Loaded {
  at: number;
  map: PlayoffMap;
  failed: number;
  kept: number; // managed (non-best-ball) leagues in or still alive
  total: number; // managed leagues checked
}

// One shared result for the whole app (every page and the shell read the same store), so a page never sees "not loaded"
// while the shell already has it. Also kept in sessionStorage so a reload doesn't start over. Older than TTL → refreshed
// in the background while the last answer stays in use.
const TTL = 10 * 60_000;
const SS_KEY = "fantis_playoff_status_v2";
const SS_MAX = 2 * 3600_000;
interface Store {
  data: Loaded | null;
  error: string | null;
  done: number;
  total: number;
}
const EMPTY: Store = { data: null, error: null, done: 0, total: 0 };
let store: Store = EMPTY;
let inflight: Promise<void> | null = null;
const storeSubs = new Set<() => void>();
const setStore = (p: Partial<Store>) => {
  store = { ...store, ...p };
  storeSubs.forEach((f) => f());
};
const subscribeStore = (cb: () => void) => {
  storeSubs.add(cb);
  return () => void storeSubs.delete(cb);
};
const setProgress = (p: { done: number; total: number }) => setStore(p);

const sameMap = (a: PlayoffMap, b: PlayoffMap) =>
  a.size === b.size && [...a].every(([id, v]) => b.get(id)?.state === v.state && b.get(id)?.seed === v.seed && b.get(id)?.note === v.note);

function restore(): Loaded | null {
  try {
    const d = JSON.parse(window.sessionStorage.getItem(SS_KEY) ?? "null") as (Omit<Loaded, "map"> & { map: [string, PlayoffVerdict][] }) | null;
    return d && Array.isArray(d.map) && Date.now() - d.at < SS_MAX ? { ...d, map: new Map(d.map) } : null;
  } catch {
    return null;
  }
}

function ensureLoaded(force: boolean) {
  if (!store.data) {
    const saved = restore();
    if (saved) setStore({ data: saved });
  }
  if (inflight || (!force && store.data && Date.now() - store.data.at < TTL)) return;
  setStore({ error: null });
  inflight = load()
    .then((d) => {
      // Same answer → keep the same Map object, so pages don't re-read every league for nothing.
      const data = store.data && sameMap(store.data.map, d.map) ? { ...d, map: store.data.map } : d;
      setStore({ data });
      try {
        window.sessionStorage.setItem(SS_KEY, JSON.stringify({ ...data, map: [...data.map] }));
      } catch {
        /* storage blocked */
      }
    })
    .catch((e) => setStore({ error: String((e as Error)?.message ?? e) }))
    .finally(() => {
      inflight = null;
    });
}

async function load(): Promise<Loaded> {
  const r = await fetch("/api/manager/playoff-leagues", { cache: "no-store" });
  if (!r.ok) throw new Error(r.status === 401 ? "Admin session expired — reload the page." : `Couldn't load leagues (${r.status}).`);
  const { leagues, inactive } = (await r.json()) as {
    leagues: { id: string; bestBall: boolean; rosterId: number; playoffTeams: number; playoffWeekStart: number }[];
    inactive: string[];
  };
  const state = await getState();
  const week = state.season_type === "regular" ? state.week : 0;
  const season = state.season;
  // Is every NFL game of the current week over? Then this week's matchup scores are final.
  const states = week ? await getWeekGameStates(season, week).catch(() => null) : null;
  const weekFinal = !!states && Object.keys(states).length > 0 && Object.values(states).every((s) => s.state === "post");
  const prev = store.data?.map;
  const map: PlayoffMap = new Map(inactive.map((id) => [id, { state: "out", seed: null, remaining: 0, note: "Not in season." } as PlayoffVerdict]));
  let done = 0;
  let failed = 0;
  let i = 0;
  setProgress({ done: 0, total: leagues.length });
  const worker = async () => {
    while (i < leagues.length) {
      const l = leagues[i++];
      try {
        const pws = l.playoffWeekStart || 15;
        if (week >= pws) {
          const br = await fetch(`https://api.sleeper.app/v1/league/${l.id}/winners_bracket?_=${Date.now()}`, { cache: "no-store" });
          if (!br.ok) throw new Error(`bracket ${br.status}`);
          const bracket = (await br.json()) as BracketGame[];
          map.set(l.id, Array.isArray(bracket) && bracket.length ? bracketVerdict(bracket, l.rosterId, week - pws + 1) : { state: "alive", seed: null, remaining: 0, note: "No bracket yet — not filtered out." });
        } else {
          const rosters = await getRosters(l.id);
          let teams: TeamRecord[] = rosters.map((x) => ({
            rosterId: x.roster_id,
            wins: x.settings?.wins ?? 0,
            losses: x.settings?.losses ?? 0,
            ties: x.settings?.ties ?? 0,
            pts: (x.settings?.fpts ?? 0) + (x.settings?.fpts_decimal ?? 0) / 100,
          }));
          const me = teams.find((t) => t.rosterId === l.rosterId);
          const played = me ? me.wins + me.losses + me.ties : 0;
          // This week's game isn't on the records yet but every NFL game is over → count it.
          if (weekFinal && week === played + 1 && week <= pws - 1) {
            const rows = (await getMatchups(l.id, week)) as { roster_id: number; matchup_id: number | null; points?: number | null }[];
            teams = applyWeek(teams, weekResults(rows));
          }
          map.set(l.id, regularSeasonVerdict(teams, l.rosterId, l.playoffTeams, pws - 1));
        }
      } catch {
        failed++;
        map.set(l.id, prev?.get(l.id) ?? { state: "alive", seed: null, remaining: 0, note: "Couldn't read standings — not filtered out." });
      }
      setProgress({ done: ++done, total: leagues.length });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  const managed = leagues.filter((l) => !l.bestBall);
  return { at: Date.now(), map, failed, kept: managed.filter((l) => map.get(l.id)?.state !== "out").length, total: managed.length };
}

export function usePlayoffStatus(enabled = true) {
  const st = useSyncExternalStore(subscribeStore, () => store, () => EMPTY);
  useEffect(() => {
    if (enabled) ensureLoaded(false);
  }, [enabled]);
  const reload = useCallback(() => ensureLoaded(true), []);
  return { data: st.data, error: st.error, loading: enabled && !st.data && !st.error, progress: { done: st.done, total: st.total }, reload };
}

// ── The site-wide switch (per browser) ──
const KEY = "fantis_playoff_only_v1";
const subs = new Set<() => void>();
const readPref = () => {
  try {
    return window.localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
};
export function setPlayoffOnly(on: boolean) {
  try {
    if (on) window.localStorage.setItem(KEY, "1");
    else window.localStorage.removeItem(KEY);
  } catch {
    /* storage blocked */
  }
  subs.forEach((f) => f());
}
export function usePlayoffOnly(): boolean {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      const onStorage = (e: StorageEvent) => e.key === KEY && cb();
      window.addEventListener("storage", onStorage);
      return () => {
        subs.delete(cb);
        window.removeEventListener("storage", onStorage);
      };
    },
    readPref,
    () => false
  );
}

// Keep a league when its status is in/alive or unknown — never hide a league on uncertainty.
export const keepForPlayoffs = (map: PlayoffMap | null | undefined, id: string) => !map || map.get(id)?.state !== "out";

// The switch + its live data in one call, for pages that filter their league lists.
export function usePlayoffScope() {
  const on = usePlayoffOnly();
  const st = usePlayoffStatus(on);
  const map = on ? (st.data?.map ?? null) : null;
  return { on, ready: !on || !!st.data, map, ...st };
}

// A page's list, narrowed to your playoff leagues when the switch is on; the same array otherwise. `key` is the field that
// holds the league id. The shell (ManagerShell's PlayoffGate) doesn't draw a page until the status is known, so a tool never
// runs over every league just because the check was still loading; anything outside that gate (the chat) gets an empty list
// until then.
export function usePlayoffRows<T, K extends keyof T>(rows: T[], key: K): T[] {
  const { on, map } = usePlayoffScope();
  return useMemo(() => (!on ? rows : map ? rows.filter((r) => r[key] == null || keepForPlayoffs(map, String(r[key]))) : []), [rows, on, map, key]);
}
