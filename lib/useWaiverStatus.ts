"use client";

// Free agent vs waiver claim, per league, for the waiver tools.
// Sleeper's public API doesn't say this directly. An unrostered player is on waivers (needs a claim) when either
//  (a) he was dropped within the league's `waiver_clear_days`, or
//  (b) his team's game has kicked off and that league's waivers haven't run since (Sleeper's game lock — checked on real
//      data: 536 free-agent adds over weeks 5–6, none after the player's kickoff; locked players are claimed at the next run).
// Anyone else unrostered is a free agent (instant add). Kickoffs come from ESPN (this week + last week, so Monday-night
// players stay locked until Wednesday's run); the next run comes from lib/waiverSchedule (needs the league's schedule
// settings via `settingsOf`; without them only rule (a) applies). Drops come from Sleeper's public transactions
// for this week and last (cache-busted, read once per page load — 2 calls per league, 8 at a time, no database calls).
// If a league's transactions can't be read the answer is "unknown", never guessed. The send itself still checks with
// Sleeper (a free-agent add that Sleeper says is on waivers becomes a claim), so a wrong tag can't send the wrong thing.
import { useEffect, useState } from "react";
import { getState, getTransactions } from "@/lib/sleeper";
import { getWeekKickoffs } from "@/lib/espnGames";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { nextWaiverRun } from "@/lib/waiverSchedule";

const DAY = 86_400_000;
const isDaily = (settings: unknown) =>
  !!settings && typeof settings === "object" && (settings as { settings?: { daily_waivers?: unknown } }).settings?.daily_waivers === 1;

export type WaiverKind = "fa" | "waiver" | "unknown";
export interface WaiverInfo {
  kind: WaiverKind;
  hoursLeft?: number; // waiver: about how long until he clears
}

export function useWaiverStatus(
  leagueIds: string[],
  clearDaysOf: (leagueId: string) => number | null,
  settingsOf?: (leagueId: string) => unknown
) {
  const key = leagueIds.join(",");
  const { pmap } = usePlayerMap();
  // team -> kickoffs (ms) for this week and last; null = couldn't read ESPN.
  const [kicks, setKicks] = useState<Map<string, number[]> | null | undefined>(undefined);
  const [drops, setDrops] = useState<Map<string, Map<string, number>> | null>(null);
  const [failed, setFailed] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!key) return;
    let live = true;
    (async () => {
      const ids = key.split(",");
      let week = 1;
      let season = String(new Date().getFullYear());
      try {
        const st = await getState();
        week = Math.max(1, st.week ?? 1);
        if (st.season) season = String(st.season);
      } catch {
        /* week 1 fallback still reads something */
      }
      // Kickoffs for the game-lock rule (sequential: getWeekKickoffs caches one week at a time).
      try {
        const km = new Map<string, number[]>();
        for (const w of week > 1 ? [week, week - 1] : [week]) {
          const ko = await getWeekKickoffs(season, w);
          for (const [team, iso] of Object.entries(ko)) km.set(team, [...(km.get(team) ?? []), Date.parse(iso)]);
        }
        if (live) setKicks(km);
      } catch {
        if (live) setKicks(null);
      }
      const out = new Map<string, Map<string, number>>();
      const bad = new Set<string>();
      let i = 0;
      const worker = async () => {
        while (i < ids.length) {
          const id = ids[i++];
          try {
            const rounds = week > 1 ? [week, week - 1] : [week];
            const txs = (await Promise.all(rounds.map((r) => getTransactions(id, r)))).flat();
            const m = new Map<string, number>();
            for (const t of txs) {
              if (t.status !== "complete" || !t.drops) continue;
              for (const pid of Object.keys(t.drops)) m.set(pid, Math.max(m.get(pid) ?? 0, t.status_updated ?? t.created));
            }
            out.set(id, m);
          } catch {
            bad.add(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker));
      if (!live) return;
      setDrops(out);
      setFailed(bad);
    })();
    return () => {
      live = false;
    };
  }, [key]);

  const statusOf = (leagueId: string, playerId: string): WaiverInfo => {
    if (!drops || failed.has(leagueId)) return { kind: "unknown" };
    const m = drops.get(leagueId);
    if (!m) return { kind: "unknown" };
    const now = Date.now();
    let leftMs = 0;
    // (a) dropped recently
    const settings = settingsOf?.(leagueId);
    const at = m.get(playerId);
    if (at != null) {
      let until = at + (clearDaysOf(leagueId) ?? 2) * DAY;
      // Daily-waiver leagues: he clears at the first daily run after his waiver days are up, not at that instant
      // (real data: 14 of 15 free-agent pickups of recently dropped players in daily leagues came after that run;
      // weekly leagues do clear at the instant — 419/412 pickups either side of the next run).
      if (isDaily(settings)) {
        const run = nextWaiverRun(settings, new Date(until));
        if (run) until = run.at.getTime();
      }
      leftMs = Math.max(leftMs, until - now);
    }
    // (b) game lock: his game has started and this league's waivers haven't run since.
    const team = pmap?.[playerId]?.t;
    if (settings && team) {
      if (kicks === undefined) return { kind: "unknown" }; // still loading
      if (kicks === null) return leftMs > 0 ? { kind: "waiver", hoursLeft: Math.max(1, Math.round(leftMs / 3_600_000)) } : { kind: "unknown" };
      const started = (kicks.get(team) ?? []).filter((k) => k <= now);
      if (started.length) {
        const run = nextWaiverRun(settings, new Date(Math.max(...started)));
        if (run && run.at.getTime() > now) leftMs = Math.max(leftMs, run.at.getTime() - now);
      }
    }
    return leftMs > 0 ? { kind: "waiver", hoursLeft: Math.max(1, Math.round(leftMs / 3_600_000)) } : { kind: "fa" };
  };
  return { statusOf, loading: !!key && (drops === null || (!!settingsOf && kicks === undefined)), failedCount: failed.size };
}
