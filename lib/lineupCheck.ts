// "Check all my lineups" (Set lineups): flags the uncertain spots in one league's lineup so a 200-league owner can scan
// them in one list instead of opening every league. Pure — the caller supplies projections, injuries, byes and which
// games have started. Nothing here changes a lineup; it only points at what's worth a look.
//
// What gets flagged (games that already kicked off are skipped — nothing can change there):
//  - empty       a starting slot with nobody in it
//  - cantPlay    a starter who is Out / IR / PUP / Sus / NA / DNR / COV / Doubtful, or on bye
//  - upgrade     a bench player projects clearly more than the starter he'd replace (the best-projected lineup gains ≥ UPGRADE_MIN in that slot)
//  - questionable a starter listed Questionable
//  - lowProj     a healthy starter Sleeper projects for almost nothing (< LOW_PROJ) — often a sign he isn't expected to play
//  - irActive    someone in an IR spot who no longer qualifies for IR, or whom Sleeper projects to play (≥ IR_PROJ)
import { optimizeLineup } from "./lineupOptimizer";
import { irAllowed } from "./bulkPlan";

export type FlagKind = "empty" | "cantPlay" | "upgrade" | "questionable" | "lowProj" | "irActive";
export interface LineupFlag {
  kind: FlagKind;
  severity: "high" | "med";
  slot?: string; // slot code (QB, FLEX …) for starter flags
  playerId: string | null; // who the flag is about (null for an empty slot)
  otherId?: string | null; // upgrade: the bench player who'd go in
  pts?: number; // playerId's projection
  otherPts?: number; // otherId's projection
  note: string;
}

export const UPGRADE_MIN = 1.5;
export const LOW_PROJ = 3;
export const IR_PROJ = 5;
const CANT = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV", "Doubtful"]);

export interface CheckInput {
  slotCodes: string[];
  starters: string[];
  players: string[];
  reserve: string[];
  settings: unknown; // league settings (IR rules)
  posOf: (id: string) => string | null;
  injOf: (id: string) => string | null | undefined;
  onBye: (id: string) => boolean;
  proj: (id: string) => number;
  locked: (id: string) => boolean; // his game already started
  hasTeam?: (id: string) => boolean; // on an NFL team (default: yes)
}

const empty = (id: string | undefined) => !id || id === "0";
const r1 = (n: number) => Math.round(n * 10) / 10;

export function checkLineup(c: CheckInput): { flags: LineupFlag[]; gain: number } {
  const flags: LineupFlag[] = [];
  const reserve = new Set(c.reserve);
  const cantPlay = (id: string) => {
    const inj = c.injOf(id);
    return (!!inj && CANT.has(inj)) || c.onBye(id);
  };

  c.slotCodes.forEach((slot, i) => {
    const id = c.starters[i];
    if (empty(id)) {
      flags.push({ kind: "empty", severity: "high", slot, playerId: null, note: `${slot} slot is empty` });
      return;
    }
    if (c.locked(id)) return;
    const inj = c.injOf(id);
    if (cantPlay(id)) {
      flags.push({ kind: "cantPlay", severity: "high", slot, playerId: id, pts: r1(c.proj(id)), note: c.onBye(id) ? "on bye" : `listed ${inj}` });
    } else if (inj === "Questionable") {
      flags.push({ kind: "questionable", severity: "med", slot, playerId: id, pts: r1(c.proj(id)), note: "Questionable — game-time decision" });
    } else if (c.proj(id) < LOW_PROJ) {
      flags.push({ kind: "lowProj", severity: "med", slot, playerId: id, pts: r1(c.proj(id)), note: `projected only ${r1(c.proj(id))}` });
    }
  });

  // Bench players who clearly out-project a starter, from the same best-projected lineup the screen's "Best projected" uses.
  const candidates = c.players.filter((id) => !reserve.has(id));
  const res = optimizeLineup({
    slotCodes: c.slotCodes,
    starters: c.starters,
    candidates,
    posOf: c.posOf,
    points: c.proj,
    unavailable: cantPlay,
    locked: c.locked,
  });
  for (const ch of res.changes) {
    if (!ch.in || c.starters.includes(ch.in)) continue; // a slot shuffle, not a bench player coming in
    const outPts = ch.out && !empty(ch.out) && !cantPlay(ch.out) ? c.proj(ch.out) : 0;
    const inPts = c.proj(ch.in);
    if (inPts - outPts < UPGRADE_MIN) continue;
    // Already flagged (can't play / empty / Questionable / low projection): attach the replacement there instead of a second line.
    const existing = flags.find((f) => f.slot === ch.slotCode && f.playerId === (empty(ch.out ?? "") ? null : ch.out));
    if (existing) {
      existing.otherId = ch.in;
      existing.otherPts = r1(inPts);
      if (existing.kind === "questionable" || existing.kind === "lowProj") existing.note += ` · bench player projects +${r1(inPts - outPts)} more`;
      continue;
    }
    flags.push({
      kind: "upgrade",
      severity: inPts - outPts >= 4 ? "high" : "med",
      slot: ch.slotCode,
      playerId: ch.out && !empty(ch.out) ? ch.out : null,
      otherId: ch.in,
      pts: r1(outPts),
      otherPts: r1(inPts),
      note: `bench player projects +${r1(inPts - outPts)} more`,
    });
  }

  // IR spots: someone healthy (or no longer IR-eligible) sitting there, or Sleeper projecting him to play.
  for (const id of c.reserve) {
    if (c.locked(id)) continue; // his game already started — nothing to decide this week
    const inj = c.injOf(id);
    const p = c.proj(id);
    // Doubtful counts as fine here: the bulk tools never move a Doubtful player to IR, but leaving one there is the league's call.
    if (!irAllowed(c.settings, inj) && inj !== "Doubtful") {
      flags.push({
        kind: "irActive",
        severity: "high",
        playerId: id,
        pts: r1(p),
        note:
          (c.hasTeam && !c.hasTeam(id) ? "in an IR spot with no NFL team — release him" : inj ? `in an IR spot but listed ${inj} — no longer IR-eligible` : "in an IR spot but healthy — bring him back") +
          " (Sleeper can block adds while he's there)",
      });
    } else if (p >= IR_PROJ) {
      flags.push({ kind: "irActive", severity: "med", playerId: id, pts: r1(p), note: `on IR but Sleeper projects ${r1(p)} — may be back` });
    }
  }

  return { flags, gain: r1(res.gain) };
}
