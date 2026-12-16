import { LIVE_WHERE } from "./leagueStatus";
import { after } from "next/server";
import { db } from "@/lib/db";
import { isBestBall } from "@/lib/manager";
import { VALUES_MAX_AGE_MS, ensureFresh, leagueFormats } from "@/lib/fantasyCalcSync";
import { computeMovers, type FcRow, type MarketLeague } from "@/lib/marketMovers";

// Server-only: the Market movers numbers, over every managed league or only the ids given (site-wide "Playoffs only").
// Reads our own database; FantasyCalc is only ever called by fantasyCalcSync within its limits.
export async function loadMarket(only?: Set<string>) {
  const { byLeague, keys } = await leagueFormats();
  const [leagueRows, myRosters, teams, valueRows, fetches] = await Promise.all([
    db.league.findMany({ where: { status: LIVE_WHERE }, select: { id: true, settings: true } }),
    db.roster.findMany({ select: { leagueId: true, players: true } }),
    db.leagueRoster.findMany({ select: { leagueId: true, players: true } }),
    db.fantasyCalcValue.findMany({
      where: { formatKey: { in: keys }, sleeperId: { not: null } },
      select: { formatKey: true, sleeperId: true, name: true, position: true, team: true, value: true, trend30Day: true },
    }),
    db.fantasyCalcFetch.findMany({ where: { key: { in: keys } } }),
  ]);

  const mineBy = new Map(myRosters.map((r) => [r.leagueId, r.players]));
  const rosteredBy = new Map<string, Set<string>>();
  for (const t of teams) {
    let s = rosteredBy.get(t.leagueId);
    if (!s) rosteredBy.set(t.leagueId, (s = new Set()));
    for (const p of t.players) s.add(p);
  }
  const leagues: MarketLeague[] = leagueRows
    .filter((l) => (!only || only.has(l.id)) && !isBestBall(l.settings) && mineBy.has(l.id) && byLeague[l.id])
    .map((l) => ({ id: l.id, format: byLeague[l.id], mine: mineBy.get(l.id)!, rostered: rosteredBy.get(l.id) ?? new Set(mineBy.get(l.id)) }));

  const values = new Map<string, Map<string, FcRow>>();
  for (const v of valueRows) {
    if (!v.sleeperId || v.trend30Day == null) continue;
    let m = values.get(v.formatKey);
    if (!m) values.set(v.formatKey, (m = new Map()));
    m.set(v.sleeperId, { value: v.value, trend: v.trend30Day, name: v.name, pos: v.position, team: v.team });
  }
  const { owned, free } = computeMovers(leagues, values);

  // Freshness: the oldest successful fetch among the formats in use; anything over an hour is refreshed after the
  // response (the DB-backed claim in fantasyCalcSync keeps it within FantasyCalc's limits however often this runs).
  const now = Date.now();
  const stale = keys.filter((k) => {
    const f = fetches.find((x) => x.key === k);
    return !f || now - f.fetchedAt.getTime() >= VALUES_MAX_AGE_MS;
  });
  if (stale.length > 0) after(() => ensureFresh(stale).then(() => undefined));
  const okTimes = fetches.filter((f) => f.ok).map((f) => f.fetchedAt.getTime());
  const asOf = okTimes.length ? new Date(Math.min(...okTimes)).toISOString() : null;

  return { owned, free, leagueCount: leagues.length, asOf, formats: keys.length };
}
