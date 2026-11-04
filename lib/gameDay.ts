// Game-day checks shared by the Game day checklist and the Set lineups page. Pure — no fetching, no React.
// All from data already loaded: each league's stored starters (the lineup screen re-reads live before any change),
// Sleeper's injury designations, the bye table and ESPN kickoff times. A player whose game has started is skipped
// everywhere (Sleeper locks him — nothing to do).
import { outTagIsStale } from "./injuryWindow";
import { BYE_WEEKS_2026 } from "./byeWeeks";
import { buildStartingSlots } from "./rosterSlots";
import type { PlayerMap } from "./types";

export const CANT_PLAY = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV", "Doubtful"]);

export interface GameDayLeague {
  id: string;
  name: string;
  rosterPositions: string[];
  starters: string[];
  players: string[];
  reserve: string[];
}

export interface PlayerFlag {
  id: string;
  why: string; // "BYE" or the injury status
  leagues: string[];
  kickoff?: string;
}

const isEmpty = (id: string | undefined) => !id || id === "0";

function started(team: string | undefined, kick: Record<string, string> | null, now: number) {
  const k = team && kick ? kick[team] : undefined;
  return !!k && Date.parse(k) <= now;
}

// Starters who can't play this week (Out / IR / Doubtful … or on bye) in games that haven't started, by player.
// `skip` = leagues the lineup screen has already confirmed clean (live).
export function cantPlayStarters(
  leagues: GameDayLeague[],
  pmap: PlayerMap,
  week: number,
  kick: Record<string, string> | null,
  now: number,
  skip: (leagueId: string) => boolean = () => false,
  projected: (playerId: string) => boolean = () => true // a stale Out tag needs a projection; pages without projections pass nothing
): { players: PlayerFlag[]; leagueIds: Set<string> } {
  const by = new Map<string, PlayerFlag>();
  const leagueIds = new Set<string>();
  for (const l of leagues) {
    if (skip(l.id)) continue;
    const n = buildStartingSlots(l.rosterPositions).length;
    for (let i = 0; i < n; i++) {
      const id = l.starters[i];
      if (isEmpty(id)) continue;
      const p = pmap[id];
      if (!p) continue;
      const bye = !!p.t && BYE_WEEKS_2026[p.t] === week;
      const out = !!p.inj && CANT_PLAY.has(p.inj) && !outTagIsStale(p.inj, p.t ? kick?.[p.t] : undefined, projected(id) ? 1 : 0, now);
      if (!bye && !out) continue;
      if (started(p.t, kick, now)) continue;
      const e = by.get(id) ?? { id, why: bye ? "BYE" : p.inj ?? "", leagues: [] };
      e.leagues.push(l.id);
      by.set(id, e);
      leagueIds.add(l.id);
    }
  }
  return { players: [...by.values()].sort((a, b) => b.leagues.length - a.leagues.length), leagueIds };
}

// Questionable starters in games that haven't started — the game-time decisions — soonest kickoff first.
export function gameTimeDecisions(leagues: GameDayLeague[], pmap: PlayerMap, kick: Record<string, string> | null, now: number): PlayerFlag[] {
  const by = new Map<string, PlayerFlag>();
  for (const l of leagues) {
    const n = buildStartingSlots(l.rosterPositions).length;
    for (let i = 0; i < n; i++) {
      const id = l.starters[i];
      if (isEmpty(id)) continue;
      const p = pmap[id];
      if (!p || p.inj !== "Questionable") continue;
      if (started(p.t, kick, now)) continue;
      const e = by.get(id) ?? { id, why: "Questionable", leagues: [], kickoff: p.t && kick ? kick[p.t] : undefined };
      e.leagues.push(l.id);
      by.set(id, e);
    }
  }
  return [...by.values()].sort((a, b) => (a.kickoff ? Date.parse(a.kickoff) : Infinity) - (b.kickoff ? Date.parse(b.kickoff) : Infinity) || b.leagues.length - a.leagues.length);
}

// Leagues with open active-roster spots (stored roster; IR doesn't count against the limit).
export function openSpotLeagues(leagues: GameDayLeague[]): { id: string; open: number }[] {
  const out: { id: string; open: number }[] = [];
  for (const l of leagues) {
    const size = l.rosterPositions.length;
    if (!size) continue;
    const open = size - (l.players.length - l.reserve.length);
    if (open > 0) out.push({ id: l.id, open });
  }
  return out;
}

// The next kickoff that hasn't happened yet (the next time a lineup locks).
export function nextLock(kick: Record<string, string> | null, now: number): string | null {
  if (!kick) return null;
  let best: string | null = null;
  for (const iso of Object.values(kick)) {
    const t = Date.parse(iso);
    if (t > now && (!best || t < Date.parse(best))) best = iso;
  }
  return best;
}
