"use client";

// Free agent vs waiver claim, per league, for the waiver tools.
// Sleeper's public API doesn't say this directly; the rule lives in lib/waiverRule.ts (checked against every league's
// history). Without schedule settings (`settingsOf`) only the recent-drop rule applies. Drops come from Sleeper's public transactions
// for this week and last (cache-busted, read once per page load — 2 calls per league, 8 at a time, no database calls).
// If a league's transactions can't be read the answer is "unknown", never guessed. The send itself still checks with
// Sleeper (a free-agent add that Sleeper says is on waivers becomes a claim), so a wrong tag can't send the wrong thing.
import { useEffect, useMemo, useRef, useState } from "react";
import { getState, getTransactions } from "@/lib/sleeper";
import { getWeekKickoffs } from "@/lib/espnGames";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { inferRunDays, ptHour, ptWeekday, waiverUntil } from "@/lib/waiverRule";

interface Kicks {
  byTeam: Map<string, number[]>;
  finals: number[];
  sundays: number[];
}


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
  // Kickoffs for this week and last (ESPN): per team, each week's final kickoff, and main-slate Sunday kickoffs.
  // null = couldn't read ESPN.
  const [kicks, setKicks] = useState<Kicks | null | undefined>(undefined);
  const [drops, setDrops] = useState<Map<string, Map<string, number>> | null>(null);
  // Daily leagues: when completed claims were processed (to see which days waivers actually run).
  const [processed, setProcessed] = useState<Map<string, number[]>>(new Map());
  const [loadedAt, setLoadedAt] = useState(0); // "now" for every answer from this load (refreshed each page load)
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
        const byTeam = new Map<string, number[]>();
        const finals: number[] = [];
        const sundays: number[] = [];
        for (const w of week > 1 ? [week, week - 1] : [week]) {
          const ko = await getWeekKickoffs(season, w);
          const times = Object.values(ko).map((iso) => Date.parse(iso));
          if (times.length) finals.push(Math.max(...times));
          for (const t of times) if (ptWeekday(t) === 0 && ptHour(t) >= 9) sundays.push(t); // London 6:30 AM games don't count
          for (const [team, iso] of Object.entries(ko)) byTeam.set(team, [...(byTeam.get(team) ?? []), Date.parse(iso)]);
        }
        if (live) setKicks({ byTeam, finals, sundays });
      } catch {
        if (live) setKicks(null);
      }
      const out = new Map<string, Map<string, number>>();
      const proc = new Map<string, number[]>();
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
            proc.set(id, txs.filter((t) => t.type === "waiver" && t.status === "complete" && t.status_updated).map((t) => t.status_updated!));
          } catch {
            bad.add(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker));
      if (!live) return;
      setDrops(out);
      setProcessed(proc);
      setLoadedAt(Date.now());
      setFailed(bad);
    })();
    return () => {
      live = false;
    };
  }, [key]);

  // The callers pass inline callbacks; keep the latest in refs so statusOf stays stable between data loads.
  const clearRef = useRef(clearDaysOf);
  const settingsRef = useRef(settingsOf);
  useEffect(() => {
    clearRef.current = clearDaysOf;
    settingsRef.current = settingsOf;
  });
  const hasSettings = !!settingsOf;

  // One answer per (league, team, last drop) per data load — the board asks for hundreds of players × every league.
  // eslint-disable-next-line react-hooks/immutability -- the Map is a pure memo of waiverUntil for this data load, not render state
  const statusOf = useMemo(() => {
    const now = loadedAt;
    const cache = new Map<string, WaiverInfo>();
    const runDaysCache = new Map<string, number[] | null>();
    return (leagueId: string, playerId: string): WaiverInfo => {
      if (!drops || failed.has(leagueId)) return { kind: "unknown" };
      const m = drops.get(leagueId);
      if (!m) return { kind: "unknown" };
      const settings = hasSettings ? settingsRef.current?.(leagueId) : undefined;
      if (settings && kicks === undefined) return { kind: "unknown" }; // kickoffs still loading
      const team = pmap?.[playerId]?.t ?? "";
      const dropAt = m.get(playerId);
      const ck = `${leagueId}|${team}|${dropAt ?? ""}`;
      const hit = cache.get(ck);
      if (hit) return hit;
      let runDays = runDaysCache.get(leagueId);
      if (runDays === undefined) {
        runDays = settings ? inferRunDays(processed.get(leagueId) ?? [], settings) : null;
        runDaysCache.set(leagueId, runDays);
      }
      const until = waiverUntil({
        now,
        dropAt,
        clearDays: clearRef.current(leagueId) ?? 2,
        settings,
        runDays,
        kickoffs: team && kicks ? kicks.byTeam.get(team) : undefined,
        weekFinals: kicks?.finals,
        sundayFirsts: kicks?.sundays,
      });
      const leftMs = until - now;
      // ESPN unreadable: anyone might be game-locked, so don't claim "free agent".
      const res: WaiverInfo =
        leftMs > 0
          ? { kind: "waiver", hoursLeft: Math.max(1, Math.round(leftMs / 3_600_000)) }
          : settings && kicks === null
            ? { kind: "unknown" }
            : { kind: "fa" };
      cache.set(ck, res);
      return res;
    };
  }, [drops, failed, kicks, processed, pmap, hasSettings, loadedAt]);
  return { statusOf, loading: !!key && (drops === null || (hasSettings && kicks === undefined)), failedCount: failed.size };
}
