// Playoff status per league (owner, 2026-12-14: "filter to only include playoff teams / playoff eligible teams … trying to
// filter which leagues are worth making moves on"). Pure; the hook (lib/usePlayoffStatus.ts) feeds it live Sleeper data.
//
// Facts checked on the owner's real leagues (Mon of week 14): every league is a 6-team playoff from week 15, no divisions,
// no median games; every roster had played 13 games, so one game (week 14) was left. Sleeper ALREADY returns a
// winners_bracket during the regular season, filled from the current standings — a projection, not the real bracket —
// so the bracket is only trusted once the playoffs have started (current week >= playoff_week_start).
//
// Regular season: seeds go by wins (a tie counts half), then points for (Sleeper's default). Remaining games are worked out
// from games already counted on the rosters (wins + losses + ties), so it doesn't matter when Sleeper updates records.
// A game being played this week counts once every NFL game of that week is final (pass `thisWeek`).
//   in    = clinched: even losing out, too few teams can pass you.
//   alive = can still make it (or tied on wins where points for will decide).
//   out   = can't make it, or eliminated from the title bracket.

export type PlayoffState = "in" | "alive" | "out";

export interface TeamRecord {
  rosterId: number;
  wins: number;
  losses: number;
  ties: number;
  pts: number; // points for
}

export interface WeekResult {
  rosterId: number;
  pts: number;
  oppPts: number | null; // null = bye / no opponent
}

export interface PlayoffVerdict {
  state: PlayoffState;
  seed: number | null; // current rank by wins, then points (1 = best)
  remaining: number; // regular-season games still to count for you
  note: string;
  bye?: boolean; // playoffs: no game this round
  place?: number; // playoffs: out of the title race but playing the 3rd-place game
}

const winUnits = (t: TeamRecord) => t.wins + t.ties / 2;

export function rankTeams(teams: TeamRecord[]): TeamRecord[] {
  return [...teams].sort((a, b) => winUnits(b) - winUnits(a) || b.pts - a.pts || a.rosterId - b.rosterId);
}

// Fold this week's final results into the records.
export function applyWeek(teams: TeamRecord[], results: WeekResult[]): TeamRecord[] {
  const by = new Map(results.map((r) => [r.rosterId, r]));
  return teams.map((t) => {
    const r = by.get(t.rosterId);
    if (!r || r.oppPts == null) return t;
    return {
      ...t,
      pts: t.pts + r.pts,
      wins: t.wins + (r.pts > r.oppPts ? 1 : 0),
      losses: t.losses + (r.pts < r.oppPts ? 1 : 0),
      ties: t.ties + (r.pts === r.oppPts ? 1 : 0),
    };
  });
}

export function regularSeasonVerdict(teams: TeamRecord[], myRosterId: number, playoffTeams: number, regularWeeks: number): PlayoffVerdict {
  const me = teams.find((t) => t.rosterId === myRosterId);
  if (!me || playoffTeams <= 0) return { state: "alive", seed: null, remaining: 0, note: "No standings found — not filtered out." };
  const ranked = rankTeams(teams);
  const seed = ranked.findIndex((t) => t.rosterId === myRosterId) + 1;
  const played = (t: TeamRecord) => t.wins + t.losses + t.ties;
  const left = (t: TeamRecord) => Math.max(0, regularWeeks - played(t));
  const remaining = left(me);
  if (playoffTeams >= teams.length) return { state: "in", seed, remaining, note: "Everyone makes the playoffs." };
  const others = teams.filter((t) => t.rosterId !== myRosterId);
  if (others.every((t) => left(t) === 0) && remaining === 0) {
    return seed <= playoffTeams
      ? { state: "in", seed, remaining, note: `Final standings: #${seed} of ${teams.length}.` }
      : { state: "out", seed, remaining, note: `Final standings: #${seed} — top ${playoffTeams} make it.` };
  }
  const myMin = winUnits(me);
  const myMax = myMin + remaining;
  // Ahead of you no matter what: more wins than your best case, or level with your best case but already more points
  // when neither of you has games left.
  const surelyAhead = others.filter((t) => winUnits(t) > myMax || (winUnits(t) === myMax && remaining === 0 && left(t) === 0 && t.pts > me.pts)).length;
  // Could still finish ahead of (or level with) you.
  const couldPass = others.filter((t) => winUnits(t) + left(t) >= myMin).length;
  if (surelyAhead >= playoffTeams) return { state: "out", seed, remaining, note: `Eliminated: ${surelyAhead} teams finish ahead whatever happens.` };
  if (couldPass < playoffTeams) return { state: "in", seed, remaining, note: `Clinched (#${seed} now).` };
  return { state: "alive", seed, remaining, note: `#${seed} now, ${remaining} game${remaining === 1 ? "" : "s"} left — still in play.` };
}

export interface BracketGame {
  r: number;
  m: number;
  t1: number | null;
  t2: number | null;
  w: number | null;
  l: number | null;
  p?: number | null; // placement game (3rd, 5th) — not the title path
  t1_from?: { w?: number; l?: number } | null; // filled from another game's winner/loser
  t2_from?: { w?: number; l?: number } | null;
}

// Sleeper is slow to write finished rounds into the bracket: checked Tue Dec 22, 2026 (week 16), all 237 of the owner's
// brackets still had round 1 blank — no winners, semifinal opponents unknown. So a finished round is settled here from
// that week's final matchup points, and later games' teams are filled from it. A tie (or missing points) stays unsettled.
// pointsByRound: round → (roster → points). Games Sleeper has already settled are never changed.
export function fillBracket(bracket: BracketGame[], pointsByRound: Map<number, Map<number, number>>): BracketGame[] {
  const games = bracket.map((g) => ({ ...g })).sort((a, b) => a.r - b.r || a.m - b.m);
  const byM = new Map(games.map((g) => [g.m, g]));
  const from = (f: { w?: number; l?: number } | null | undefined): number | null => {
    if (!f) return null;
    const g = f.w != null ? byM.get(f.w) : f.l != null ? byM.get(f.l) : undefined;
    return g ? (f.w != null ? g.w : g.l) ?? null : null;
  };
  for (const g of games) {
    if (g.t1 == null) g.t1 = from(g.t1_from);
    if (g.t2 == null) g.t2 = from(g.t2_from);
    if (g.w != null || g.t1 == null || g.t2 == null) continue;
    const pts = pointsByRound.get(g.r);
    const a = pts?.get(g.t1);
    const b = pts?.get(g.t2);
    if (a == null || b == null || a === b) continue;
    g.w = a > b ? g.t1 : g.t2;
    g.l = a > b ? g.t2 : g.t1;
  }
  return games;
}

// Rounds before `round` that Sleeper hasn't settled yet (a game with both teams known, or still to be filled, and no winner).
export function unsettledRounds(bracket: BracketGame[], round: number): number[] {
  return [...new Set(bracket.filter((g) => g.r < round && g.w == null).map((g) => g.r))].sort((a, b) => a - b);
}

// What this playoff round is called, from the bracket's title path (6-team: round 1, semifinal, final).
export function roundName(bracket: BracketGame[], round: number): string {
  const last = Math.max(0, ...bracket.filter((g) => !g.p || g.p === 1).map((g) => g.r));
  if (!last || round > last) return "Playoffs";
  if (round === last) return "Final";
  if (round === last - 1) return "Semifinal";
  return `Round ${round}`;
}

const ordinal = (n: number) => `${n}${n === 1 ? "st" : n === 2 ? "nd" : n === 3 ? "rd" : "th"}`;

// During the playoffs: in the title bracket and not knocked out, or still to play the 3rd-place game.
export function bracketVerdict(bracket: BracketGame[], myRosterId: number, round?: number): PlayoffVerdict {
  const inBracket = bracket.some((g) => g.t1 === myRosterId || g.t2 === myRosterId);
  if (!inBracket) return { state: "out", seed: null, remaining: 0, note: "Missed the playoffs." };
  const lost = bracket.some((g) => g.l === myRosterId && (!g.p || g.p === 1));
  if (lost) {
    // Knocked out of the title race. Only the 3rd-place game (semifinal losers) still counts — owner, Dec 22: "no need for
    // 5th place". A 5th-place game (round-1 losers) is out.
    const next = bracket.filter((g) => g.p === 3 && g.w == null && (g.t1 === myRosterId || g.t2 === myRosterId)).sort((a, b) => a.r - b.r)[0];
    if (next) return { state: "in", seed: null, remaining: 0, place: next.p ?? undefined, note: `Out of the title race — playing for ${ordinal(next.p ?? 0)} place.` };
    return { state: "out", seed: null, remaining: 0, note: "Knocked out of the title bracket." };
  }
  const won = bracket.some((g) => g.w === myRosterId && g.p === 1);
  if (won) return { state: "out", seed: null, remaining: 0, note: "Champion — season over." };
  // A bye only counts once every game of this round has both teams set. While an earlier round is still unsettled
  // (Monday night not final yet) the next round's slots are blank, and that is NOT a bye.
  const roundGames = round == null ? [] : bracket.filter((g) => g.r === round);
  const bye = roundGames.length > 0 && roundGames.every((g) => g.t1 != null && g.t2 != null) && !roundGames.some((g) => g.t1 === myRosterId || g.t2 === myRosterId);
  return { state: "in", seed: null, remaining: 0, bye, note: bye ? "In the playoffs — bye this week, so this week's lineup doesn't count." : "Still alive in the playoffs." };
}

// Pair this week's matchup rows (Sleeper /matchups/{week}) into results.
export function weekResults(rows: { roster_id: number; matchup_id: number | null; points?: number | null }[]): WeekResult[] {
  const groups = new Map<number, { roster_id: number; points?: number | null }[]>();
  for (const r of rows) if (r.matchup_id != null) groups.set(r.matchup_id, [...(groups.get(r.matchup_id) ?? []), r]);
  return rows.map((r) => {
    const opp = r.matchup_id == null ? null : (groups.get(r.matchup_id) ?? []).find((o) => o.roster_id !== r.roster_id);
    return { rosterId: r.roster_id, pts: r.points ?? 0, oppPts: opp ? (opp.points ?? 0) : null };
  });
}
