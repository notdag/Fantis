import { LIVE_WHERE, isLiveLeague } from "@/lib/leagueStatus";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isValidToken } from "@/lib/adminAuth";
import { db } from "@/lib/db";
import { isBestBall } from "@/lib/manager";

// What the playoff filter needs per in-season league: my roster id, how many teams make the playoffs and the week they
// start (from the synced league settings). DB-only (2 queries); standings themselves are read live from Sleeper in the
// browser (lib/usePlayoffStatus.ts). Leagues that aren't in season (pre-draft, finished) or have no roster of mine come
// back as `inactive`: the switch hides them too.
export async function GET() {
  const store = await cookies();
  if (!isValidToken(store.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  const [leagues, mine] = await Promise.all([
    db.league.findMany({ select: { id: true, name: true, status: true, settings: true } }),
    db.roster.findMany({ where: { league: { status: LIVE_WHERE } }, select: { leagueId: true, rosterId: true } }),
  ]);
  const rid = new Map(mine.map((r) => [r.leagueId, r.rosterId]));
  const out = leagues
    .filter((l) => isLiveLeague(l.status) && rid.has(l.id))
    .map((l) => {
      const s = (l.settings ?? {}) as Record<string, unknown>;
      const inner = (s.settings ?? {}) as Record<string, unknown>;
      return {
        id: l.id,
        name: l.name,
        bestBall: isBestBall(l.settings),
        rosterId: rid.get(l.id)!,
        playoffTeams: Number(inner.playoff_teams ?? 0) || 0,
        playoffWeekStart: Number(inner.playoff_week_start ?? 0) || 0,
      };
    });
  const active = new Set(out.map((l) => l.id));
  return NextResponse.json({ leagues: out, inactive: leagues.filter((l) => !active.has(l.id)).map((l) => l.id) });
}
