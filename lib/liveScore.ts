// Live scoreboard math (owner, 2026-10: "live Sunday scoreboard"). Pure functions so they can be tested without React.
//
// A side's live outlook = points already scored (Sleeper's own live total) + what its starters are still projected to add:
// a starter whose game hasn't started adds his full projection, one whose game is in progress adds the share of the game
// still to play (ESPN's period + clock), a finished game or a bye adds nothing. The win chance uses the same "each score
// is ±20% around its projection" assumption as lib/winProb.ts, applied only to the points still to come — so it starts
// where the pre-game estimate does and narrows to a certainty as games finish. It is an estimate and is labelled as one.
import { SPREAD, normalCdf } from "./winProb";

export interface GameStateLite {
  state: "pre" | "in" | "post";
  elapsed: number; // 0–1 share of regulation played
}

export interface LiveSide {
  points: number; // scored so far (Sleeper)
  remaining: number; // projected points still to come
  toPlay: number; // starters whose game hasn't started
  playing: number; // starters in a game right now
}

const isEmpty = (id: string | null | undefined) => !id || id === "0";

export function sideLive(
  starters: (string | null)[],
  points: number,
  teamOf: (id: string) => string | undefined,
  states: Record<string, GameStateLite>,
  proj: (id: string) => number
): LiveSide {
  let remaining = 0;
  let toPlay = 0;
  let playing = 0;
  for (const id of starters) {
    if (isEmpty(id)) continue;
    const team = teamOf(id as string);
    const st = team ? states[team] : undefined;
    if (!st || st.state === "post") continue; // bye / no game / finished
    const p = Math.max(0, proj(id as string) || 0);
    if (st.state === "pre") {
      remaining += p;
      toPlay++;
    } else {
      remaining += p * (1 - Math.min(1, Math.max(0, st.elapsed)));
      playing++;
    }
  }
  return { points: points || 0, remaining, toPlay, playing };
}

// Chance my side ends ahead. Certain (1 / 0 / 0.5 for a tie) once nothing is left to play.
export function liveWinProb(mine: LiveSide, theirs: LiveSide): number {
  const diff = mine.points + mine.remaining - (theirs.points + theirs.remaining);
  const sd = Math.sqrt((SPREAD * mine.remaining) ** 2 + (SPREAD * theirs.remaining) ** 2);
  if (sd < 0.25) return diff > 0.005 ? 1 : diff < -0.005 ? 0 : 0.5;
  return normalCdf(diff / sd);
}

export type LiveStatus = "won" | "lost" | "tied" | "winning" | "close" | "losing" | "upcoming";

export function liveStatus(mine: LiveSide, theirs: LiveSide, p: number): LiveStatus {
  const done = mine.toPlay + mine.playing + theirs.toPlay + theirs.playing === 0;
  if (done) {
    const d = mine.points - theirs.points;
    return d > 0.005 ? "won" : d < -0.005 ? "lost" : "tied";
  }
  const started = mine.points > 0 || theirs.points > 0 || mine.playing + theirs.playing > 0;
  if (!started) return "upcoming";
  return p >= 0.65 ? "winning" : p <= 0.35 ? "losing" : "close";
}

// "Close" for sorting: how near the chance is to a coin flip (0 = dead even, 0.5 = decided).
export const closeness = (p: number) => Math.abs(p - 0.5);
