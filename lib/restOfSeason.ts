"use client";

// Rest-of-season projected points: Sleeper's own weekly projections summed from this week through week 17, scored with
// each league's own scoring (lib/customScore.ts). Why not "season projection per game": that divides by the weeks a
// player still has a projection, so a player ruled out for the season (no projections left) kept a high per-game number
// and topped "best available". Dividing by the fixed number of remaining weeks instead means a season-ending injury
// projects ~0 and drops out by itself.
import { useEffect, useState } from "react";
import { currentProjectionWeek, getRawProjections, getState } from "./sleeper";
import { makeProjector, type RawProjection } from "./customScore";

export const ROS_LAST_WEEK = 17; // fantasy playoffs end here in nearly every league

export interface RosWeeks {
  season: string;
  from: number;
  to: number;
  byWeek: Record<number, Record<string, RawProjection>>;
}

export interface Ros {
  total: number; // projected points, this week → week 17
  perWeek: number; // total ÷ remaining weeks (byes and injuries count as 0 — that's the point)
  thisWeek: number;
  weeksWithProj: number;
}

export function useRosWeeks(): RosWeeks | null {
  const [data, setData] = useState<RosWeeks | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const st = await getState();
        const from = currentProjectionWeek(st);
        const to = Math.max(from, ROS_LAST_WEEK);
        const weeks = Array.from({ length: to - from + 1 }, (_, i) => from + i);
        const raws = await Promise.all(weeks.map((w) => getRawProjections(st.season, w).catch(() => ({}) as Record<string, RawProjection>)));
        const byWeek: Record<number, Record<string, RawProjection>> = {};
        weeks.forEach((w, i) => (byWeek[w] = raws[i]));
        if (live) setData({ season: st.season, from, to, byWeek });
      } catch {
        // callers show "loading"
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  return data;
}

// One map per distinct scoring setup (leagues sharing scoring share the work).
const cache = new WeakMap<RosWeeks, Map<string, Map<string, Ros>>>();

export function rosFor(data: RosWeeks, settings: unknown, ids: Iterable<string>): Map<string, Ros> {
  const sk = JSON.stringify((settings as { scoring_settings?: unknown } | null)?.scoring_settings ?? null);
  let byScoring = cache.get(data);
  if (!byScoring) cache.set(data, (byScoring = new Map()));
  let m = byScoring.get(sk);
  if (!m) byScoring.set(sk, (m = new Map()));
  const weeks = Object.keys(data.byWeek).map(Number);
  const projectors = weeks.map((w) => [w, makeProjector(data.byWeek[w], data.byWeek[w], settings)] as const);
  const n = data.to - data.from + 1;
  for (const id of ids) {
    if (m.has(id)) continue;
    let total = 0;
    let thisWeek = 0;
    let withProj = 0;
    for (const [w, P] of projectors) {
      const v = data.byWeek[w][id] ? P(id) : 0;
      if (v > 0) withProj++;
      total += v;
      if (w === data.from) thisWeek = v;
    }
    m.set(id, { total, perWeek: n > 0 ? total / n : 0, thisWeek, weeksWithProj: withProj });
  }
  return m;
}
