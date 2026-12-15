"use client";

// Live playoff status for every in-season league + the site-wide "Playoff leagues only" switch (owner, 2026-12-14).
// One load per page session (module cache, 10 min), shared by every page that asks. Reads: our own small route for each
// league's playoff settings, then Sleeper's public API in the browser (rosters for standings; this week's matchups once
// every NFL game of the week is final; the winners bracket only once the playoffs have started). No database writes,
// nothing sent to Sleeper. Pure rules: lib/playoffStatus.ts.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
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
  week: number;
  weekFinal: boolean;
}

const TTL = 10 * 60_000;
let cache: Loaded | null = null;
let inflight: Promise<Loaded> | null = null;
let progress = { done: 0, total: 0 };
const progressSubs = new Set<() => void>();
const setProgress = (p: typeof progress) => {
  progress = p;
  progressSubs.forEach((f) => f());
};

async function load(): Promise<Loaded> {
  const r = await fetch("/api/manager/playoff-leagues", { cache: "no-store" });
  if (!r.ok) throw new Error(r.status === 401 ? "Admin session expired — reload the page." : `Couldn't load leagues (${r.status}).`);
  const { leagues } = (await r.json()) as { leagues: { id: string; rosterId: number; playoffTeams: number; playoffWeekStart: number }[] };
  const state = await getState();
  const week = state.season_type === "regular" ? state.week : 0;
  const season = state.season;
  // Is every NFL game of the current week over? Then this week's matchup scores are final.
  const states = week ? await getWeekGameStates(season, week).catch(() => null) : null;
  const weekFinal = !!states && Object.keys(states).length > 0 && Object.values(states).every((s) => s.state === "post");
  const map: PlayoffMap = new Map();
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
          const bracket = (br.ok ? await br.json() : []) as BracketGame[];
          map.set(l.id, Array.isArray(bracket) && bracket.length ? bracketVerdict(bracket, l.rosterId) : { state: "alive", seed: null, remaining: 0, note: "No bracket yet — not filtered out." });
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
        map.set(l.id, { state: "alive", seed: null, remaining: 0, note: "Couldn't read standings — not filtered out." });
      }
      setProgress({ done: progress.done + 1, total: leagues.length });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { at: Date.now(), map, failed, week, weekFinal };
}

export function usePlayoffStatus(enabled = true) {
  const [data, setData] = useState<Loaded | null>(() => (cache && Date.now() - cache.at < TTL ? cache : null));
  const [error, setError] = useState<string | null>(null);
  const prog = useSyncExternalStore(
    (cb) => {
      progressSubs.add(cb);
      return () => progressSubs.delete(cb);
    },
    () => progress,
    () => progress
  );
  const run = useCallback((force: boolean) => {
    if (!force && cache && Date.now() - cache.at < TTL) return Promise.resolve(cache);
    if (!inflight) {
      inflight = load()
        .then((d) => (cache = d))
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }, []);
  useEffect(() => {
    if (!enabled || data) return;
    let live = true;
    run(false).then(
      (d) => live && setData(d),
      (e) => live && setError(String((e as Error)?.message ?? e))
    );
    return () => {
      live = false;
    };
  }, [enabled, data, run]);
  const reload = useCallback(() => {
    setError(null);
    run(true).then(setData, (e) => setError(String((e as Error)?.message ?? e)));
  }, [run]);
  return { data, error, loading: enabled && !data && !error, progress: prog, reload };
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
