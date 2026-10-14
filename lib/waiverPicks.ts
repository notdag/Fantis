// "Who should I claim in this league?" — one ranking shared by the Waivers board (Best available) and the Waiver plan, so
// the two never disagree. Pure: the caller passes the rest-of-season numbers already scored with that league's scoring.
//
// Ranking: a free agent who would START over one of your starters (by the same yardstick) beats any bench-depth add;
// among upgrades the bigger gain wins. A backup QB only counts as depth in superflex leagues. Players with no real
// rest-of-season projection (out for the season) never appear.
import { buildStartingSlots, eligiblePositions } from "./rosterSlots";
import type { Ros } from "./restOfSeason";

export type PickSort = "ros" | "week" | "trend";

export interface PickLeague {
  players: string[];
  starters: string[];
  reserve: string[];
  rosterSize: number; // roster_positions.length — 0 = unknown (treated as not full)
  rosterPositions?: string[];
  rostered: string[]; // everyone rostered by ANY team in the league
}

export interface WaiverPick {
  id: string;
  p: string;
  r: Ros;
  up: { gain: number; over: string | null } | null; // starts over `over`, `gain` per week
  m: number; // ranking score (higher = better)
}

export interface LeaguePicks {
  picks: WaiverPick[]; // best first
  open: number; // open active-roster spots
  bench: string[]; // your bench (not starting, not on IR), weakest rest-of-season first — drop candidates
}

export function rankFreeAgents(
  l: PickLeague,
  opts: {
    pool: string[]; // candidate ids (offense, on a team, not long-term out unless you want stashes)
    posOf: (id: string) => string | undefined;
    R: Map<string, Ros>; // rest-of-season numbers for pool + your players, with this league's scoring
    sortBy?: PickSort;
    pos?: string; // "ALL" or one position
    trend?: Map<string, number>; // 24h adds (for sortBy "trend")
    top?: number;
    exclude?: ReadonlySet<string>; // e.g. players already claimed in this league
  }
): LeaguePicks {
  const { pool, posOf, R, sortBy = "ros", pos = "ALL", trend = new Map(), top = 3, exclude } = opts;
  const taken = new Set(l.rostered);
  const active = l.players.filter((id) => !l.reserve.includes(id));
  const val = (r: Ros | undefined) => (!r ? 0 : sortBy === "week" ? r.thisWeek : r.perWeek);
  const slotCodes = l.rosterPositions ? buildStartingSlots(l.rosterPositions).map((x) => x.code) : [];
  const starterPw = slotCodes.map((code, i) => ({ code, pw: val(R.get(l.starters[i])) }));
  const upgradeOf = (p: string, pw: number) => {
    let floor: number | null = null;
    let over: string | null = null;
    slotCodes.forEach((code, i) => {
      if (!eligiblePositions(code).includes(p)) return;
      if (floor === null || starterPw[i].pw < floor) {
        floor = starterPw[i].pw;
        over = l.starters[i] ?? null;
      }
    });
    return floor === null ? null : { gain: pw - floor, over };
  };
  const qbSlots = slotCodes.filter((c) => eligiblePositions(c).includes("QB")).length;
  const cands: WaiverPick[] = [];
  for (const id of pool) {
    if (taken.has(id) || exclude?.has(id)) continue;
    const p = posOf(id);
    if (!p) continue;
    if (pos !== "ALL" && p !== pos) continue;
    const r = R.get(id);
    if (!r || r.total <= 0.5) continue; // no real rest-of-season projection
    const up = upgradeOf(p, val(r));
    const isUp = !!up && up.gain > 0.05;
    const qbPenalty = pos === "ALL" && p === "QB" && qbSlots <= 1 ? 1e6 : 0;
    const m =
      sortBy === "trend" ? (isUp ? 1e7 : 0) + (trend.get(id) ?? 0) - qbPenalty : isUp ? 1e7 + up!.gain : val(r) - qbPenalty;
    cands.push({ id, p, r, up: isUp ? up : null, m });
  }
  const picks = cands.sort((a, b) => b.m - a.m || b.r.perWeek - a.r.perWeek).slice(0, top);
  const open = l.rosterSize > 0 ? l.rosterSize - active.length : 0;
  const bench = active
    .filter((id) => !l.starters.includes(id))
    .sort((a, b) => (R.get(a)?.perWeek ?? 0) - (R.get(b)?.perWeek ?? 0));
  return { picks, open, bench };
}
