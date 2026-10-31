"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getPlayers, playersUpdatedAt, refreshPlayers } from "./sleeper";
import type { PlayerMap } from "./types";

type Status = "loading" | "error" | "success";

// Every mounted usePlayerMap() listens here. When any one of them loads a newer copy (a refresh, or the hourly reload),
// all of them switch to it — otherwise components that didn't press Refresh kept showing old injuries and each held
// its own multi-MB copy of the dump alive for as long as the page stayed open.
const subs = new Set<(m: PlayerMap, at: number | null) => void>();
function broadcast(m: PlayerMap, at: number | null) {
  subs.forEach((f) => f(m, at));
}

export function usePlayerMap() {
  const [pmap, setPmap] = useState<PlayerMap | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [attempt, setAttempt] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const onNew = (m: PlayerMap, at: number | null) => {
      setPmap(m);
      setUpdatedAt(at);
      setStatus("success");
    };
    subs.add(onNew);
    return () => {
      subs.delete(onNew);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getPlayers()
      .then((m) => {
        if (!cancelled) broadcast(m, playersUpdatedAt());
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = () => {
    setStatus("loading");
    setAttempt((a) => a + 1);
  };

  // Pull a fresh copy now (injury designations, teams). Resolves to a short human message for the UI.
  const refresh = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    setRefreshing(true);
    try {
      const res = await refreshPlayers();
      broadcast(res.map, res.at);
      return {
        ok: true,
        message: res.refreshed ? "Injuries and player data refreshed from Sleeper." : "Already refreshed in the last 2 minutes — up to date.",
      };
    } catch {
      return { ok: false, message: "Couldn't reach Sleeper to refresh injuries — still showing the previous data." };
    } finally {
      setRefreshing(false);
    }
  }, []);

  // The newest news/injury change in this copy (Sleeper's news_updated) — how fresh Sleeper's own data really is.
  // Sleeper's CDN may hand out a copy up to ~15 min old, and the response headers don't tell a browser that, so "fetched
  // N min ago" alone can mislead on game morning.
  const newsAt = useMemo(() => {
    if (!pmap) return null;
    let max = 0;
    for (const id in pmap) {
      const t = pmap[id].newsUpdated;
      if (typeof t === "number" && t > max) max = t;
    }
    return max || null;
  }, [pmap]);

  return { pmap, loading: status === "loading", error: status === "error", retry, refresh, refreshing, updatedAt, newsAt };
}
