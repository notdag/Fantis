// Per-league, per-week results for MY roster, from the synced WeeklyResult / Matchup tables (server-only, DB read,
// no Sleeper call). Used by the Leagues & record page (/manager/teams).
import { db } from "@/lib/db";
import { getStateCached } from "@/lib/stateCache";

export interface WeekResult {
  week: number;
  points: number;
  won: boolean | null; // null = a real tie OR a bye/unresolved pairing — Sleeper's data doesn't distinguish them
  opponentTeamName: string | null;
  opponentPoints: number | null;
}

export async function loadWeeklyResults(): Promise<Map<string, WeekResult[]>> {
  const rosterRows = await db.roster.findMany({ select: { leagueId: true, rosterId: true } });
  const leagueIds = rosterRows.map((r) => r.leagueId);
  const myRosterByLeague = new Map(rosterRows.map((r) => [r.leagueId, r.rosterId]));
  const [weeklyRows, matchupRows, state] = await Promise.all([
    db.weeklyResult.findMany({ where: { leagueId: { in: leagueIds } }, select: { leagueId: true, week: true, rosterId: true, points: true, won: true } }),
    db.matchup.findMany({ where: { leagueId: { in: leagueIds } }, select: { leagueId: true, week: true, opponentTeamName: true, opponentPoints: true, opponentRosterId: true } }),
    getStateCached(),
  ]);
  // Only finished weeks: Sleeper's current week holds live, partial scores. It shows up once Sleeper rolls over (Tuesday).
  const currentWeek = state?.week ?? null;
  const matchupByKey = new Map(matchupRows.map((m) => [`${m.leagueId}:${m.week}`, m]));
  // The opponent's FINAL score comes from WeeklyResult (re-read after the week ends); Matchup rows can be a mid-week snapshot.
  const pointsByRoster = new Map(weeklyRows.map((w) => [`${w.leagueId}:${w.week}:${w.rosterId}`, w.points]));

  const out = new Map<string, WeekResult[]>();
  for (const w of weeklyRows) {
    if (w.rosterId !== myRosterByLeague.get(w.leagueId)) continue;
    if (currentWeek != null && w.week >= currentWeek) continue;
    const m = matchupByKey.get(`${w.leagueId}:${w.week}`);
    const oppFinal = m?.opponentRosterId != null ? pointsByRoster.get(`${w.leagueId}:${w.week}:${m.opponentRosterId}`) : undefined;
    const r: WeekResult = { week: w.week, points: w.points, won: w.won, opponentTeamName: m?.opponentTeamName ?? null, opponentPoints: oppFinal ?? m?.opponentPoints ?? null };
    // A finished week where I scored 0 and nobody scored against me is never a real game (a stale sync row, or a week
    // before that league drafted).
    if (r.won === null && r.points === 0 && !r.opponentPoints) continue;
    const list = out.get(w.leagueId) ?? [];
    list.push(r);
    out.set(w.leagueId, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.week - b.week);
  return out;
}
