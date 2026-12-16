import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import { db } from "@/lib/db";
import { isBestBall, rosterPositionsFromSettings, waiverBudget } from "@/lib/manager";
import { getStateCached } from "@/lib/stateCache";
import { sleeperLeagueOrder } from "@/lib/sleeperOrder";
import PlayerAvailability, { type AvailLeague } from "@/components/manager/PlayerAvailability";

export const metadata: Metadata = {
  title: "Fantis — Where's he available",
  robots: { index: false, follow: false },
};

// Key in a player → every league he's free or on waivers in (owner, 2026-10-24: "a page where it shows what league everyone
// is available in as long as I key in a player"). The server only sends league facts from the database (3 queries); the
// browser reads who owns him live from Sleeper.
export default async function AvailablePage({ searchParams }: { searchParams: Promise<{ player?: string }> }) {
  const { player } = await searchParams;
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <h2>Where&rsquo;s he available</h2>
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
  const mine = new Map(rosterRows.map((r) => [r.leagueId, r.rosterId]));
  const teams = new Map<string, Record<number, string>>();
  for (const t of teamRows) {
    if (!t.teamName) continue;
    const m = teams.get(t.leagueId) ?? {};
    m[t.rosterId] = t.teamName;
    teams.set(t.leagueId, m);
  }
  const leagues: AvailLeague[] = [];
  for (const lg of leagueRows) {
    const rid = mine.get(lg.id);
    if (rid == null) continue;
    const s = lg.settings as { settings?: { waiver_clear_days?: number; waiver_bid_min?: number } } | null;
    leagues.push({
      id: lg.id,
      name: lg.name,
      rosterId: rid,
      bestBall: isBestBall(lg.settings),
      clearDays: typeof s?.settings?.waiver_clear_days === "number" ? s.settings.waiver_clear_days : null,
      waiverSchedule: { settings: pickSchedule(lg.settings) },
      rosterSize: rosterPositionsFromSettings(lg.settings).length,
      faabBudget: waiverBudget(lg.settings),
      bidMin: typeof s?.settings?.waiver_bid_min === "number" ? s.settings.waiver_bid_min : 0,
      teams: teams.get(lg.id) ?? {},
    });
  }
  const season = state?.season ?? new Date().getFullYear().toString();
  const order = await sleeperLeagueOrder([...new Set(leagueRows.map((l) => l.accountId).filter((x): x is string => !!x))], season);
  if (order.size > 0) leagues.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || a.name.localeCompare(b.name));
  const initial = player && /^[A-Z0-9]{1,12}$/.test(player) ? player : null;
  return <PlayerAvailability leagues={leagues} initialPlayer={initial} />;
}

function pickSchedule(settings: unknown): Record<string, number> {
  const inner = settings && typeof settings === "object" ? (settings as { settings?: Record<string, unknown> }).settings : undefined;
  const out: Record<string, number> = {};
  for (const k of ["waiver_day_of_week", "daily_waivers", "daily_waivers_hour"]) {
    const v = inner?.[k];
    if (typeof v === "number") out[k] = v;
  }
  return out;
}
