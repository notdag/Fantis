import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import { db } from "@/lib/db";
import { lineupWeek } from "@/lib/weekClock";
import { getStateCached } from "@/lib/stateCache";
import { isBestBall, rosterPositionsFromSettings, slimLeagueSettings } from "@/lib/manager";
import LineupDesk, { type DeskLeague } from "@/components/manager/LineupDesk";
import { sleeperLeagueOrder } from "@/lib/sleeperOrder";

export const metadata: Metadata = {
  title: "Fantis — Set lineups",
  robots: { index: false, follow: false },
};

export default async function SetLineupPage({ searchParams }: { searchParams: Promise<{ league?: string; walk?: string; player?: string; add?: string; leagues?: string }> }) {
  const { league: initialId, walk, player, add, leagues: addLeagues } = await searchParams;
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
      where: { status: LIVE_WHERE },
      select: { id: true, name: true, settings: true, group: true, accountId: true },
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
  const week = lineupWeek(state);
  const season = state?.season ?? new Date().getFullYear().toString();

  // Same order as your Sleeper app (owner, 2026-10: "the order of my sleeper leagues … on my phone"). Sleeper returns each
  // league with the display_order you arranged in the app; read fresh (one public Sleeper call per account, no database),
  // so re-ordering in the app shows here on the next load. Falls back to A–Z when Sleeper can't be reached.
  const order = await sleeperLeagueOrder([...new Set(leagueRows.map((l) => l.accountId).filter((x): x is string => !!x))], season);
  if (order.size > 0) leagues.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.name.localeCompare(b.name));
  return <LineupDesk leagues={leagues} week={week} season={season} initialId={initialId ?? null} initialWalk={walk === "alerts" || walk === "all" || walk === "lock" ? walk : null}
      initialPlayers={(player ?? "").split(",").filter((p) => /^[A-Z0-9]{1,12}$/.test(p)).slice(0, 30)}
      initialAdd={
        add && /^[A-Z0-9]{1,12}$/.test(add)
          ? { player: add, leagues: (addLeagues ?? "").split(",").filter((x) => /^[0-9]{1,25}$/.test(x)).slice(0, 300) }
          : null
      }
    />;
}

