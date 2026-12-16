import { LIVE_WHERE } from "@/lib/leagueStatus";
import type { Metadata } from "next";
import WeeklyRecord from "@/components/manager/WeeklyRecord";
import { db } from "@/lib/db";
import { isBestBall } from "@/lib/manager";
import { loadWeeklyResults } from "@/lib/weeklyRecords";
import type { WeeklyRecordLeague } from "@/components/manager/WeeklyRecord";

export const metadata: Metadata = {
  title: "Fantis — Weekly Record",
  robots: { index: false, follow: false },
};

export default async function RecordPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <h2>Weekly Record</h2>
        <p className="hint">
          No database configured yet — set <code>DATABASE_URL</code> in your environment to use
          Sleeper Manager. See <code>.env.example</code>.
        </p>
      </section>
    );
  }

  // Pure DB read, no Sleeper call. Same per-week results as Leagues & record (lib/weeklyRecords.ts): finished weeks
  // only, opponent's final score, fake 0-point rows skipped.
  const [leagueRows, weeksByLeague] = await Promise.all([
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, name: true, settings: true, group: true }, orderBy: { name: "asc" } }),
    loadWeeklyResults(),
  ]);

  const leagues: WeeklyRecordLeague[] = leagueRows
    .map((lg) => ({ leagueId: lg.id, leagueName: lg.name, group: lg.group, bestBall: isBestBall(lg.settings), weeks: weeksByLeague.get(lg.id) ?? [] }))
    .filter((l) => l.weeks.length > 0);

  return <WeeklyRecord leagues={leagues} />;
}
