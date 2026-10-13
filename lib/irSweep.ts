// "Move everyone to IR" on Set lineups (owner, 2026-10-12: "need a filter for 3 or less IR, and then move everyone to IR
// button"). Pure planning, so it can be tested without React.
//
// Per league: every player on the ACTIVE roster whose Sleeper status is an IR-type designation (never Doubtful or
// Questionable) and that this league's own IR rules allow, minus players you chose to keep on the bench and players whose
// game has started. Nobody is ever dropped. They go, in this order:
//   1. into the IR spot of a player who NO LONGER qualifies for IR (healthy / Questionable / Doubtful — e.g. Keenan Allen
//      healthy but still on IR): that player comes back to the bench in the same change (owner, 2026-10-13: "it didn't let
//      me swap Keenan for Monty … when it's perfectly able to on the app"). Roster size is unchanged.
//   2. into an open IR spot.
// If there are more of them than spots, the longest-term statuses go first (IR, PUP, Sus, NA, DNR, COV, then Out) and the
// rest are listed as "IR full" so nothing is silently skipped.
import { irAllowed, irSlots } from "./bulkPlan";

export const SWEEP_ORDER = ["IR", "PUP", "Sus", "NA", "DNR", "COV", "Out"];
const SWEEP_SET = new Set(SWEEP_ORDER);

export interface SweepLeague {
  id: string;
  name: string;
  rosterId: number;
  settings: unknown;
  players: string[];
  reserve: string[];
  starters: string[];
}

export interface SweepRow {
  leagueId: string;
  leagueName: string;
  rosterId: number;
  open: number; // open IR spots right now
  move: string[]; // players going onto IR, best first (swaps first, then open spots)
  swaps: { toIr: string; back: string }[]; // the part of `move` that takes a no-longer-eligible player's spot
  starting: string[]; // the ones in `move` that are in the lineup (taken out of it first)
  left: { id: string; why: "IR full" | "kept on bench" | "game started" }[];
}

// IR occupants who don't qualify for IR in this league any more (healthy, Questionable, Doubtful, or a status the
// league's rules don't allow) — they can come back to the bench.
export function staleIr(l: Pick<SweepLeague, "settings" | "reserve">, injOf: (id: string) => string | null | undefined): string[] {
  return l.reserve.filter((id) => !irAllowed(l.settings, injOf(id)));
}

export function planIrSweep(
  leagues: SweepLeague[],
  injOf: (id: string) => string | null | undefined,
  opts: { keep?: ReadonlySet<string>; locked?: (id: string) => boolean } = {}
): SweepRow[] {
  const keep = opts.keep ?? new Set<string>();
  const locked = opts.locked ?? (() => false);
  const out: SweepRow[] = [];
  for (const l of leagues) {
    const open = Math.max(0, irSlots(l.settings) - l.reserve.length);
    const eligible = l.players.filter((id) => {
      if (l.reserve.includes(id)) return false;
      const inj = injOf(id);
      return !!inj && SWEEP_SET.has(inj) && irAllowed(l.settings, inj);
    });
    if (eligible.length === 0) continue;
    const left: SweepRow["left"] = [];
    const ready: string[] = [];
    for (const id of eligible) {
      if (keep.has(id)) left.push({ id, why: "kept on bench" });
      else if (locked(id)) left.push({ id, why: "game started" });
      else ready.push(id);
    }
    // Stable sort: longest-term status first, roster order otherwise.
    ready.sort((a, b) => SWEEP_ORDER.indexOf(injOf(a) ?? "") - SWEEP_ORDER.indexOf(injOf(b) ?? ""));
    const stale = staleIr(l, injOf);
    const swaps = ready.slice(0, stale.length).map((toIr, i) => ({ toIr, back: stale[i] }));
    const rest = ready.slice(swaps.length);
    const move = [...swaps.map((s) => s.toIr), ...rest.slice(0, open)];
    for (const id of rest.slice(open)) left.push({ id, why: "IR full" });
    out.push({
      leagueId: l.id,
      leagueName: l.name,
      rosterId: l.rosterId,
      open,
      move,
      swaps,
      starting: move.filter((id) => l.starters.includes(id)),
      left,
    });
  }
  return out;
}
