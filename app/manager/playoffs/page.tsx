import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import PlayoffOdds, { type PoLeague } from "@/components/manager/PlayoffOdds";
import { db } from "@/lib/db";
import { isBestBall, rosterPositionsFromSettings } from "@/lib/manager";

export const metadata: Metadata = {
  title: "Fantis — Playoff odds",
  robots: { index: false, follow: false },
};

function inner(settings: unknown, key: string): number | null {
  const s = settings as Record<string, unknown> | null;
  const i = s && typeof s.settings === "object" && s.settings ? (s.settings as Record<string, unknown>) : null;
  const v = i?.[key];
  return typeof v === "number" ? v : null;
}

// Playoff odds for every league at once. The server sends what's already synced (each team's roster and record — no
// Sleeper call, 3 database reads); the browser loads the remaining schedules and Sleeper's weekly projections and runs the
// season simulation (lib/seasonForecast.ts).
export default async function PlayoffsPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [myRosters, leagueRows, teamRows] = await Promise.all([
    db.roster.findMany({ select: { leagueId: true, rosterId: true } }),
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, name: true, group: true, settings: true }, orderBy: { name: "asc" } }),
    db.leagueRoster.findMany({ select: { leagueId: true, rosterId: true, players: true, wins: true, losses: true, ties: true, fpts: true, teamName: true } }),
  ]);
  const myRosterBy = new Map(myRosters.map((r) => [r.leagueId, r.rosterId]));
  const teamsBy = new Map<string, typeof teamRows>();
  for (const t of teamRows) {
    const list = teamsBy.get(t.leagueId);
    if (list) list.push(t);
    else teamsBy.set(t.leagueId, [t]);
  }

  const leagues: PoLeague[] = [];
  for (const lg of leagueRows) {
    const me = myRosterBy.get(lg.id);
    const teams = teamsBy.get(lg.id) ?? [];
    if (me == null || teams.length < 2 || isBestBall(lg.settings)) continue;
    const s = lg.settings as Record<string, unknown> | null;
    leagues.push({
      id: lg.id,
      name: lg.name,
      group: lg.group?.trim() || null,
      me,
      playoffTeams: inner(lg.settings, "playoff_teams") ?? 6,
      lastRegular: (inner(lg.settings, "playoff_week_start") ?? 15) - 1,
      slots: rosterPositionsFromSettings(lg.settings).filter((x) => x !== "BN" && x !== "IR" && x !== "TAXI"),
      scoring: { scoring_settings: (s?.scoring_settings as Record<string, number> | undefined) ?? null },
      teams: teams.map((t) => ({
        rosterId: t.rosterId,
        name: t.teamName ?? `Team ${t.rosterId}`,
        players: t.players,
        wins: t.wins,
        losses: t.losses,
        ties: t.ties,
        pf: t.fpts ?? 0,
      })),
    });
  }

  return <PlayoffOdds leagues={leagues} />;
}
