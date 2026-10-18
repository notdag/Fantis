// "Check all my lineups" (Set lineups): a QUICK look for one thing — somebody not starting who projects more than a starter
// he could actually replace. Pure — the caller supplies projections, injuries, byes and which games have started.
// Nothing here changes a lineup.
//
// Positions matter (owner: "just because a 10-pt WR is projected more than an 8.5 TE doesn't mean anything — I need to play
// him for that position"): comparisons come from the same best-projected lineup the screen's "Best projected" button builds,
// slot eligibility included. A WR only counts against a starter in a slot a WR can fill (WR / FLEX …), never the TE slot.
//
// Two kinds:
//  - bench  a bench player would start in the best lineup, projecting ≥ MIN_GAIN more than the starter he pushes out
//           (a starter who's Out / on bye / an empty slot counts as 0)
//  - ir     a player in an IR spot would start if activated (best lineup with IR players allowed in), projecting ≥ MIN_GAIN
//           more than the starter he'd push out — compared against the best bench lineup, so it's only flagged when
//           activating him beats every bench option
// Anyone whose game has started is left out entirely (can't move him, can't move anyone in for him).
import { optimizeLineup } from "./lineupOptimizer";

export type FlagKind = "bench" | "ir";
export interface LineupFlag {
  kind: FlagKind;
  inId: string; // who should start
  inPts: number;
  outId: string | null; // who he'd replace (null = empty slot)
  outPts: number; // 0 when out / bye / empty
  outNote?: string; // "listed Out", "on bye", "empty slot"
  outSlot?: string; // the slot he's in now (FLEX, WR …)
  inSlot?: string; // the slot the newcomer takes in the better lineup
  slideId?: string; // with shift: the starter who moves into the vacated slot
  shift?: boolean; // the two slots differ — other starters slide over to make it work (e.g. QB to SUPER_FLEX, its WR to FLEX)
  gain: number; // inPts − outPts
}

export const MIN_GAIN = 1.5;
const CANT = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV", "Doubtful"]);

export interface CheckInput {
  slotCodes: string[];
  starters: string[];
  players: string[];
  reserve: string[];
  posOf: (id: string) => string | null;
  injOf: (id: string) => string | null | undefined;
  onBye: (id: string) => boolean;
  proj: (id: string) => number;
  locked: (id: string) => boolean; // his game already started
}

const empty = (id: string | undefined) => !id || id === "0";
const r1 = (n: number) => Math.round(n * 10) / 10;

export function checkLineup(c: CheckInput): { flags: LineupFlag[] } {
  const reserve = new Set(c.reserve);
  const cantPlay = (id: string) => {
    const inj = c.injOf(id);
    return (!!inj && CANT.has(inj)) || c.onBye(id);
  };
  const eff = (id: string) => (cantPlay(id) ? 0 : c.proj(id));
  const outNote = (id: string | null) => (id == null ? "empty slot" : c.onBye(id) ? "on bye" : cantPlay(id) ? `listed ${c.injOf(id)}` : undefined);

  // Pair who comes in with who goes out. Prefer the starter whose slot the newcomer takes directly; otherwise the weakest
  // leaving starter (then other starters slide over — the lineup total changes by exactly in − out either way).
  const pairUp = (
    entering: string[],
    leaving: string[],
    kind: FlagKind,
    inPts: (id: string) => number,
    before: string[], // lineup the leaving players are in
    after: string[] // lineup the newcomers are in
  ): LineupFlag[] => {
    const ins = [...entering].sort((x, y) => inPts(y) - inPts(x));
    const outs = [...leaving].sort((x, y) => eff(x) - eff(y));
    const slotIn = (list: string[], id: string) => {
      const i = list.indexOf(id);
      return i >= 0 ? c.slotCodes[i] : undefined;
    };
    const out: LineupFlag[] = [];
    for (const inId of ins) {
      const inSlot = slotIn(after, inId);
      const direct = outs.findIndex((o) => slotIn(before, o) === inSlot);
      const pick = direct >= 0 ? direct : outs.length ? 0 : -1;
      const outId = pick >= 0 ? outs.splice(pick, 1)[0] : null;
      const outPts = outId ? eff(outId) : 0;
      const outSlot = outId ? slotIn(before, outId) : inSlot;
      out.push({
        kind,
        inId,
        inPts: r1(inPts(inId)),
        outId,
        outPts: r1(outPts),
        outNote: outNote(outId),
        outSlot,
        inSlot,
        shift: !!outId && !!inSlot && !!outSlot && inSlot !== outSlot,
        slideId: outId && inSlot !== outSlot ? after[before.indexOf(outId)] : undefined,
        gain: r1(inPts(inId) - outPts),
      });
    }
    return out.filter((x) => x.gain >= MIN_GAIN);
  };

  // 1. Bench: best lineup from the active roster.
  const current = c.starters.filter((id) => !empty(id));
  const active = c.players.filter((id) => !reserve.has(id));
  const best = optimizeLineup({ slotCodes: c.slotCodes, starters: c.starters, candidates: active, posOf: c.posOf, points: c.proj, unavailable: cantPlay, locked: c.locked });
  const bestIds = best.starters.filter((id) => !empty(id));
  const flags = pairUp(
    bestIds.filter((id) => !current.includes(id)),
    current.filter((id) => !bestIds.includes(id)),
    "bench",
    eff,
    c.starters,
    best.starters
  );

  // 2. IR: same, but IR players are allowed in (judged by Sleeper's projection — 0 for someone not expected to play),
  //    compared against the best bench lineup.
  const irIds = c.reserve.filter((id) => !c.locked(id) && !c.onBye(id) && c.proj(id) > 0);
  if (irIds.length) {
    const irSet = new Set(irIds);
    const withIr = optimizeLineup({
      slotCodes: c.slotCodes,
      starters: best.starters,
      candidates: [...active, ...irIds],
      posOf: c.posOf,
      points: c.proj,
      unavailable: (id) => (irSet.has(id) ? false : cantPlay(id)),
      locked: c.locked,
    });
    const withIds = withIr.starters.filter((id) => !empty(id));
    const enteringIr = withIds.filter((id) => irSet.has(id));
    if (enteringIr.length) {
      const leaving = bestIds.filter((id) => !withIds.includes(id));
      flags.push(...pairUp(enteringIr, leaving, "ir", (id) => c.proj(id), best.starters, withIr.starters));
    }
  }
  return { flags };
}
