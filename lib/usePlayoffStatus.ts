"use client";

// Live playoff status for every in-season league + the site-wide "Playoff leagues only" switch (owner, 2026-12-14).
// One load per page session (module cache, 10 min), shared by every page that asks. Reads: our own small route for each
// league's playoff settings, then Sleeper's public API in the browser (rosters for standings; this week's matchups once
// every NFL game of the week is final; the winners bracket only once the playoffs have started). No database writes,
// nothing sent to Sleeper. Pure rules: lib/playoffStatus.ts.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { getMatchups, getRosters, getState } from "./sleeper";
import { getWeekGameStates } from "./espnGames";
import { settledBracket } from "./playoffPairing";
import {
  applyWeek,
  bracketVerdict,
  roundName,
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
  byes: number; // managed leagues where you have a playoff bye this week
  placeKinds: number[]; // which placement games (3, 5, …) those are, ascending
  places: number; // managed leagues where you're out of the title race but still playing a placement game
  round: string | null; // this week's playoff round in most of your kept leagues ("Semifinal", "Final", …); null before the playoffs
}

// One shared result for the whole app (every page and the shell read the same store), so a page never sees "not loaded"
// while the shell already has it. Also kept in sessionStorage so a reload doesn't start over. Older than TTL → refreshed
// in the background while the last answer stays in use.
const TTL = 10 * 60_000;
const SS_KEY = "fantis_playoff_status_v7";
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
  const rounds = new Map<string, string>();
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
          const raw = (await br.json()) as BracketGame[];
          // Once every game of this week is final, look at the NEXT round straight away (semis over → Final / 3rd place),
          // without waiting for Sleeper to roll its week over (that happens hours later, around Tuesday morning).
          const lastRound = Array.isArray(raw) && raw.length ? Math.max(...raw.map((g) => g.r)) : 0;
          const round = week - pws + 1 + (weekFinal && week - pws + 1 < lastRound ? 1 : 0);
          // Rounds Sleeper hasn't written yet are settled from that week's final scores (fillBracket).
          const bracket = Array.isArray(raw) && raw.length ? await settledBracket(l.id, raw, pws, round) : null;
          if (bracket) rounds.set(l.id, roundName(bracket, round));
          map.set(l.id, bracket ? bracketVerdict(bracket, l.rosterId, round) : { state: "alive", seed: null, remaining: 0, note: "No bracket yet — not filtered out." });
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
  const tally = new Map<string, number>();
  for (const l of managed) {
    const n = rounds.get(l.id);
    if (n && map.get(l.id)?.state !== "out" && !map.get(l.id)?.place) tally.set(n, (tally.get(n) ?? 0) + 1);
  }
  const round = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { at: Date.now(), map, failed, round, kept: managed.filter((l) => map.get(l.id)?.state !== "out").length, total: managed.length, byes: managed.filter((l) => map.get(l.id)?.bye).length, places: managed.filter((l) => map.get(l.id)?.place).length, placeKinds: [...new Set(managed.map((l) => map.get(l.id)?.place).filter((p): p is number => !!p))].sort((a, b) => a - b) };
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
const subscribePrefs = (cb: () => void) => {
  subs.add(cb);
  const onStorage = (e: StorageEvent) => (e.key === KEY || e.key === VIEW_KEY) && cb();
  window.addEventListener("storage", onStorage);
  return () => {
    subs.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
};
export function usePlayoffOnly(): boolean {
  return useSyncExternalStore(subscribePrefs, readPref, () => false);
}

// Within "Playoffs only": every playoff league, only the ones with a game this week, or only the ones on a first-round bye.
// Ignored (= all) in any week without byes, so a leftover "bye" choice can't empty the site in week 16.
export type PlayoffView = "all" | "play" | "bye" | "title" | "place";
const VIEW_KEY = "fantis_playoff_view_v1";
const readView = (): PlayoffView => {
  try {
    const v = window.localStorage.getItem(VIEW_KEY);
    return v === "play" || v === "bye" || v === "title" || v === "place" ? v : "all";
  } catch {
    return "all";
  }
};
export function setPlayoffView(v: PlayoffView) {
  try {
    if (v === "all") window.localStorage.removeItem(VIEW_KEY);
    else window.localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* storage blocked */
  }
  subs.forEach((f) => f());
}

// The status map for a view: leagues outside it read as "out", so everything that follows the switch follows the view too.
// One Map object per (status, view), so pages don't re-read leagues on every render.
const viewMaps = new WeakMap<PlayoffMap, Partial<Record<PlayoffView, PlayoffMap>>>();
function mapFor(map: PlayoffMap, view: PlayoffView): PlayoffMap {
  if (view === "all") return map;
  const cached = viewMaps.get(map) ?? {};
  viewMaps.set(map, cached);
  const keep = (v: PlayoffVerdict) =>
    view === "bye" ? !!v.bye : view === "play" ? !v.bye : view === "title" ? !v.place : !!v.place;
  return (cached[view] ??= new Map([...map].map(([id, v]) => [id, v.state !== "out" && !keep(v) ? { ...v, state: "out" } : v])));
}

// Keep a league when its status is in/alive or unknown — never hide a league on uncertainty.
export const keepForPlayoffs = (map: PlayoffMap | null | undefined, id: string) => !map || map.get(id)?.state !== "out";

// The switch + its live data in one call, for pages that filter their league lists.
export function usePlayoffScope() {
  const on = usePlayoffOnly();
  const st = usePlayoffStatus(on);
  const picked = useSyncExternalStore(subscribePrefs, readView, () => "all" as PlayoffView);
  const byes = st.data?.byes ?? 0;
  const places = st.data?.places ?? 0;
  const kept = st.data?.kept ?? 0;
  // A view only counts in a week it applies to (byes → play/bye; placement games → title/place), so a leftover choice
  // can't empty the site later on.
  const view: PlayoffView = (picked === "play" || picked === "bye") && byes > 0 ? picked : (picked === "title" || picked === "place") && places > 0 ? picked : "all";
  const map = on && st.data ? mapFor(st.data.map, view) : null;
  const counts: Record<PlayoffView, number> = { all: kept, play: kept - byes, bye: byes, title: kept - places, place: places };
  return { on, ready: !on || !!st.data, map, view, counts, ...st };
}

// A page's list, narrowed to your playoff leagues when the switch is on; the same array otherwise. `key` is the field that
// holds the league id. The shell (ManagerShell's PlayoffGate) doesn't draw a page until the status is known, so a tool never
// runs over every league just because the check was still loading; anything outside that gate (the chat) gets an empty list
// until then.
export function usePlayoffRows<T, K extends keyof T>(rows: T[], key: K): T[] {
  const { on, map } = usePlayoffScope();
  return useMemo(() => (!on ? rows : map ? rows.filter((r) => r[key] == null || keepForPlayoffs(map, String(r[key]))) : []), [rows, on, map, key]);
}
