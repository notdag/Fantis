import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isValidToken } from "@/lib/adminAuth";
import { db } from "@/lib/db";

// What the playoff filter needs per in-season league: my roster id, how many teams make the playoffs and the week they
// start (from the synced league settings). DB-only (2 queries); standings themselves are read live from Sleeper in the
// browser (lib/usePlayoffStatus.ts).
export async function GET() {
  const store = await cookies();
  if (!isValidToken(store.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  const [leagues, mine] = await Promise.all([
    db.league.findMany({ where: { status: "in_season" }, select: { id: true, name: true, settings: true } }),
    db.roster.findMany({ where: { league: { status: "in_season" } }, select: { leagueId: true, rosterId: true } }),
  ]);
  const rid = new Map(mine.map((r) => [r.leagueId, r.rosterId]));
  const out = leagues
    .filter((l) => rid.has(l.id))
    .map((l) => {
      const s = (l.settings ?? {}) as Record<string, unknown>;
      const inner = (s.settings ?? {}) as Record<string, unknown>;
      return {
        id: l.id,
        name: l.name,
        rosterId: rid.get(l.id)!,
        playoffTeams: Number(inner.playoff_teams ?? 0) || 0,
        playoffWeekStart: Number(inner.playoff_week_start ?? 0) || 0,
      };
    });
  return NextResponse.json({ leagues: out });
}
