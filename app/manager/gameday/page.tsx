import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import { db } from "@/lib/db";
import { lineupWeek } from "@/lib/weekClock";
import { getStateCached } from "@/lib/stateCache";
import { isBestBall, rosterPositionsFromSettings, slimLeagueSettings } from "@/lib/manager";
import GameDay, { type GameDayInput } from "@/components/manager/GameDay";

export const metadata: Metadata = {
  title: "Fantis — Game day",
  robots: { index: false, follow: false },
};

export default async function GameDayPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [leagueRows, rosterRows, state] = await Promise.all([
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, name: true, settings: true }, orderBy: { name: "asc" } }),
    db.roster.findMany(),
    getStateCached(),
  ]);
  const rosterByLeague = new Map(rosterRows.map((r) => [r.leagueId, r]));
  const leagues: GameDayInput[] = [];
  for (const lg of leagueRows) {
    const r = rosterByLeague.get(lg.id);
    if (!r || isBestBall(lg.settings)) continue; // best ball sets itself
    leagues.push({
      id: lg.id,
      name: lg.name,
      rosterId: r.rosterId,
      rosterPositions: rosterPositionsFromSettings(lg.settings),
      starters: r.starters,
      players: r.players,
      reserve: r.reserve,
      settings: slimLeagueSettings(lg.settings), // waiver schedule keys
    });
  }
  const week = lineupWeek(state);
  const season = state?.season ?? new Date().getFullYear().toString();
  return <GameDay leagues={leagues} week={week} season={season} />;
}
