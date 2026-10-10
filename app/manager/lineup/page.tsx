import type { Metadata } from "next";
import { db } from "@/lib/db";
import { currentProjectionWeek } from "@/lib/sleeper";
import { getStateCached } from "@/lib/stateCache";
import { isBestBall, rosterPositionsFromSettings, slimLeagueSettings } from "@/lib/manager";
import LineupDesk, { type DeskLeague } from "@/components/manager/LineupDesk";

export const metadata: Metadata = {
  title: "Fantis — Set lineups",
  robots: { index: false, follow: false },
};

export default async function SetLineupPage({ searchParams }: { searchParams: Promise<{ league?: string; walk?: string; player?: string }> }) {
  const { league: initialId, walk, player } = await searchParams;
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <h2>Set lineups</h2>
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [leagueRows, rosterRows, state] = await Promise.all([
    db.league.findMany({
      where: { status: "in_season" },
      select: { id: true, name: true, settings: true, group: true },
      orderBy: { name: "asc" },
    }),
    db.roster.findMany(),
    getStateCached(),
  ]);
  const rosterByLeague = new Map(rosterRows.map((r) => [r.leagueId, r]));
  const leagues: DeskLeague[] = [];
  for (const lg of leagueRows) {
    const r = rosterByLeague.get(lg.id);
    if (!r || isBestBall(lg.settings)) continue; // best ball sets itself
    leagues.push({
      id: lg.id,
      name: lg.name,
      group: lg.group,
      rosterId: r.rosterId,
      rosterPositions: rosterPositionsFromSettings(lg.settings),
      // Full scoring_settings so projections use this league exact scoring (lib/customScore.ts).
      settings: { ...(slimLeagueSettings(lg.settings) as object), scoring_settings: (lg.settings as { scoring_settings?: unknown } | null)?.scoring_settings },
      starters: r.starters,
      players: r.players,
      reserve: r.reserve,
      wins: r.wins,
      losses: r.losses,
      ties: r.ties,
    });
  }
  const week = state ? currentProjectionWeek(state) : 1;
  const season = state?.season ?? new Date().getFullYear().toString();
  return <LineupDesk leagues={leagues} week={week} season={season} initialId={initialId ?? null} initialWalk={walk === "alerts" || walk === "all" ? walk : null}
      initialPlayer={player && /^[A-Z0-9]{1,12}$/.test(player) ? player : null}
    />;
}
