import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import { db } from "@/lib/db";
import { liveWeekNow } from "@/lib/weekClock";
import { getStateCached } from "@/lib/stateCache";
import { isBestBall, slimLeagueSettings } from "@/lib/manager";
import { sleeperLeagueOrder } from "@/lib/sleeperOrder";
import LiveScores, { type LiveLeague } from "@/components/manager/LiveScores";

export const metadata: Metadata = {
  title: "Fantis — Live scores",
  robots: { index: false, follow: false },
};

// Live scoreboard: every in-season, non-best-ball league's matchup this week. The server only sends what the database
// already has (which roster is mine, team names, scoring); scores are read live from Sleeper in the browser.
export default async function LivePage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [leagueRows, rosterRows, teamRows, state] = await Promise.all([
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, name: true, settings: true, accountId: true }, orderBy: { name: "asc" } }),
    db.roster.findMany({ select: { leagueId: true, rosterId: true } }),
    db.leagueRoster.findMany({ select: { leagueId: true, rosterId: true, teamName: true } }),
    getStateCached(),
  ]);
  const myRoster = new Map(rosterRows.map((r) => [r.leagueId, r.rosterId]));
  const teamNames = new Map<string, Record<number, string>>();
  for (const t of teamRows) {
    if (!t.teamName) continue;
    const m = teamNames.get(t.leagueId) ?? {};
    m[t.rosterId] = t.teamName;
    teamNames.set(t.leagueId, m);
  }
  const leagues: LiveLeague[] = [];
  for (const lg of leagueRows) {
    const rosterId = myRoster.get(lg.id);
    if (rosterId == null || isBestBall(lg.settings)) continue;
    leagues.push({
      id: lg.id,
      name: lg.name,
      rosterId,
      teamNames: teamNames.get(lg.id) ?? {},
      // Full scoring_settings so projections use this league's exact scoring (lib/customScore.ts).
      settings: { ...(slimLeagueSettings(lg.settings) as object), scoring_settings: (lg.settings as { scoring_settings?: unknown } | null)?.scoring_settings },
    });
  }
  const week = await liveWeekNow(state);
  const season = state?.season ?? new Date().getFullYear().toString();
  const order = await sleeperLeagueOrder([...new Set(leagueRows.map((l) => l.accountId).filter((x): x is string => !!x))], season);
  if (order.size > 0) leagues.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.name.localeCompare(b.name));
  return <LiveScores leagues={leagues} week={week} season={season} />;
}
