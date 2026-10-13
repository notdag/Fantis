// Which NFL week each kind of page should show (owner, 2026-10-12: "make sure week 5 is now week 6, and it will auto update
// after each Monday night game").
//
// Sleeper's /state/nfl has two numbers: `week` and `display_week`. Checked on Monday night of week 5 (Oct 12, 2026, BUF @ LAR
// in progress): `week` was already 6 and `display_week` still 5 — and every roster's `starters` on Sleeper had ALREADY become
// the week-6 lineup (identical to /matchups/6, different from /matchups/5).
//
// - Lineup tools (Set lineups, Lineups & weekly planner, Game day, My Team) follow `week`: it is the week whose lineup the
//   roster shows and that a save changes, and it moves on by itself on Monday night. Moving Fantis ahead of Sleeper (e.g.
//   from kickoff times) would edit a week whose lineup the roster doesn't show yet, so every save check would compare
//   against the wrong lineup — deliberately not done.
// - The live scoreboard follows `display_week`: the week being played, until Sleeper rolls it over.
import type { SleeperState } from "./types";

type WeekState = Pick<SleeperState, "week" | "display_week" | "season_type">;

export function lineupWeek(state: WeekState | null): number {
  if (!state || state.season_type !== "regular") return 1;
  return Math.max(1, state.week);
}

export function liveWeek(state: WeekState | null): number {
  if (!state || state.season_type !== "regular") return 1;
  return Math.max(1, state.display_week ?? state.week);
}

// Pure: once every game of the week being played is final, that week is over — move on to Sleeper's `week` straight away
// (owner: "week 5 is finished right after the game and the games over"), instead of waiting for Sleeper to roll
// `display_week` over (which happens later). `states` = that week's game states, or null if unknown.
export function pickLiveWeek(state: WeekState | null, states: { state: string }[] | null): number {
  const shown = liveWeek(state);
  const next = lineupWeek(state);
  if (next > shown && states && states.length > 0 && states.every((s) => s.state === "post")) return next;
  return shown;
}

// Server helper for the live scoreboard: reads the week's game states from ESPN only when Sleeper's two weeks differ.
export async function liveWeekNow(state: SleeperState | null): Promise<number> {
  const shown = liveWeek(state);
  if (!state || lineupWeek(state) <= shown) return shown;
  const { getWeekGameStates } = await import("./espnGames");
  const st = await getWeekGameStates(state.season, shown).catch(() => null);
  return pickLiveWeek(state, st ? Object.values(st) : null);
}
