import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import { db } from "@/lib/db";
import { isBestBall } from "@/lib/manager";
import { getStateCached } from "@/lib/stateCache";
import { sleeperLeagueOrder } from "@/lib/sleeperOrder";
import RosterCounts, { type CountLeague } from "@/components/manager/RosterCounts";

export const metadata: Metadata = {
  title: "Fantis — Roster counts",
  robots: { index: false, follow: false },
};

// Filter your leagues by how many players you roster at a position (owner, 2026-10-28: "a page where i can filter for all
// leagues i have 3 QBs"). The server sends league facts only (2 queries); the browser reads every roster live from Sleeper.
export default async function RosterCountsPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <h2>Roster counts</h2>
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [leagueRows, rosterRows, state] = await Promise.all([
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, name: true, settings: true, accountId: true }, orderBy: { name: "asc" } }),
    db.roster.findMany({ select: { leagueId: true, rosterId: true } }),
    getStateCached(),
  ]);
  const mine = new Map(rosterRows.map((r) => [r.leagueId, r.rosterId]));
  const leagues: CountLeague[] = [];
  for (const lg of leagueRows) {
    const rid = mine.get(lg.id);
    if (rid == null) continue;
    const s = lg.settings as { roster_positions?: string[] } | null;
    leagues.push({
      id: lg.id,
      name: lg.name,
      rosterId: rid,
      bestBall: isBestBall(lg.settings),
      superflex: (s?.roster_positions ?? []).includes("SUPER_FLEX"),
    });
  }
  const season = state?.season ?? new Date().getFullYear().toString();
  const order = await sleeperLeagueOrder([...new Set(leagueRows.map((l) => l.accountId).filter((x): x is string => !!x))], season);
  if (order.size > 0) leagues.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.name.localeCompare(b.name));
  return <RosterCounts leagues={leagues} />;
}
