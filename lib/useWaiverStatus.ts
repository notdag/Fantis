"use client";

// Free agent vs waiver claim, per league, for the waiver tools.
// Sleeper's public API doesn't say this directly. A player dropped within the league's `waiver_clear_days` is on waivers
// (needs a claim); anyone else unrostered is a free agent (instant add). Drops come from Sleeper's public transactions
// for this week and last (cache-busted, read once per page load — 2 calls per league, 8 at a time, no database calls).
// If a league's transactions can't be read the answer is "unknown", never guessed. The send itself still checks with
// Sleeper (a free-agent add that Sleeper says is on waivers becomes a claim), so a wrong tag can't send the wrong thing.
import { useEffect, useState } from "react";
import { getState, getTransactions } from "@/lib/sleeper";

const DAY = 86_400_000;

export type WaiverKind = "fa" | "waiver" | "unknown";
export interface WaiverInfo {
  kind: WaiverKind;
  hoursLeft?: number; // waiver: about how long until he clears
}

export function useWaiverStatus(leagueIds: string[], clearDaysOf: (leagueId: string) => number | null) {
  const key = leagueIds.join(",");
  const [drops, setDrops] = useState<Map<string, Map<string, number>> | null>(null);
  const [failed, setFailed] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!key) return;
    let live = true;
    (async () => {
      const ids = key.split(",");
      let week = 1;
      try {
        week = Math.max(1, (await getState()).week ?? 1);
      } catch {
        /* week 1 fallback still reads something */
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
              for (const pid of Object.keys(t.drops)) m.set(pid, Math.max(m.get(pid) ?? 0, t.created));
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
    const at = m.get(playerId);
    if (at == null) return { kind: "fa" };
    const clear = clearDaysOf(leagueId) ?? 2;
    const left = at + clear * DAY - Date.now();
    return left > 0 ? { kind: "waiver", hoursLeft: Math.max(1, Math.round(left / 3_600_000)) } : { kind: "fa" };
  };
  return { statusOf, loading: !!key && drops === null, failedCount: failed.size };
}
