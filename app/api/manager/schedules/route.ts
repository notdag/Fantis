import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isValidToken } from "@/lib/adminAuth";

// Remaining regular-season schedule (who plays whom each week) for a batch of leagues, read from Sleeper's public
// matchups endpoint. The pairings for future weeks are fixed when a season starts, so each response is kept in the
// server's data cache for 6 hours — reloading the Playoff odds page doesn't re-ask Sleeper for ~2,000 week files.
// No database calls. Owner-only like the rest of /manager.
export const maxDuration = 60;

const ID = /^\d{5,25}$/;
const MAX_LEAGUES = 25;
const CONCURRENCY = 8;

export async function GET(req: Request) {
  const store = await cookies();
  if (!isValidToken(store.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: "Not authorized." }, { status: 401 });

  const url = new URL(req.url);
  const ids = (url.searchParams.get("ids") ?? "").split(",").filter((x) => ID.test(x)).slice(0, MAX_LEAGUES);
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  if (ids.length === 0 || !Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > 18 || from > to) {
    return NextResponse.json({ error: "ids, from and to (weeks 1–18) are required." }, { status: 400 });
  }

  const jobs: { id: string; week: number }[] = [];
  for (const id of ids) for (let w = from; w <= to; w++) jobs.push({ id, week: w });

  const schedules: Record<string, Record<number, [number, number][]>> = {};
  const failed = new Set<string>();
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { id, week } = jobs[next++];
      try {
        const res = await fetch(`https://api.sleeper.app/v1/league/${id}/matchups/${week}`, { next: { revalidate: 6 * 3600 } });
        if (!res.ok) throw new Error(String(res.status));
        const rows = (await res.json()) as { roster_id: number; matchup_id: number | null }[] | null;
        const byM = new Map<number, number[]>();
        for (const r of rows ?? []) {
          if (r.matchup_id == null) continue;
          byM.set(r.matchup_id, [...(byM.get(r.matchup_id) ?? []), r.roster_id]);
        }
        (schedules[id] ??= {})[week] = [...byM.values()].filter((p) => p.length === 2).map((p) => [p[0], p[1]] as [number, number]);
      } catch {
        failed.add(id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
  for (const id of failed) delete schedules[id]; // a partial schedule would give wrong odds — report the league instead
  return NextResponse.json({ schedules, failed: [...failed] });
}
