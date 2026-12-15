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
}

// During the playoffs: in the title bracket and not knocked out.
export function bracketVerdict(bracket: BracketGame[], myRosterId: number, round?: number): PlayoffVerdict {
  const inBracket = bracket.some((g) => g.t1 === myRosterId || g.t2 === myRosterId);
  if (!inBracket) return { state: "out", seed: null, remaining: 0, note: "Missed the playoffs." };
  const lost = bracket.some((g) => g.l === myRosterId && (!g.p || g.p === 1));
  if (lost) return { state: "out", seed: null, remaining: 0, note: "Knocked out of the title bracket." };
  const won = bracket.some((g) => g.w === myRosterId && g.p === 1);
  if (won) return { state: "out", seed: null, remaining: 0, note: "Champion — season over." };
  const bye = round != null && bracket.some((g) => g.r === round) && !bracket.some((g) => g.r === round && (g.t1 === myRosterId || g.t2 === myRosterId));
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
