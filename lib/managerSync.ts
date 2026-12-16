// Sleeper Manager's sync engine — the one place that calls Sleeper and
// writes League/SleeperAccount rows via Prisma. Shared by both the connect
// route (syncs the one newly-connected account) and the sync route (loops
// this over every connected account). Doesn't touch the SyncRun table
// itself — callers own that, since a single sync route call may span
// multiple accounts aggregated into one SyncRun row.
//
// Phase 2 additions (roster/matchup/draft/alerts) happen inside the same
// per-league batched closure that already fetches settings, rather than a
// second pass — a second pass would either re-chunk for no benefit or lose
// the deliberate batch-of-10 concurrency control below.
import { isLiveLeague } from "./leagueStatus";
import {
  getLeagues,
  getLeagueRaw,
  getRosters,
  getDraft,
  getLeagueUsers,
  getPlayers,
  getProjections,
  getTransactions,
} from "./sleeper";
import { computeAlerts } from "./managerAlerts";
import { getPairedMatchups, playoffRules } from "./playoffPairing";
import { db } from "./db";
import { Prisma } from "../generated/prisma/client";
import type { PlayerMap, ProjectionMap, SleeperMatchupRow, SleeperDraftRaw } from "./types";

// No documented Sleeper rate limit exists anywhere to tune against — this
// is a conservative, explicit, tunable constant, not a measured number.
const DETAIL_CONCURRENCY = 20;

// Run fn over items with at most `limit` in flight at once (a steady pool — no waiting for a whole batch to finish).
async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

// Real per-team weekly-result history (Standings' Streak column) backfills
// past weeks of the current season incrementally — capped per sync call so
// a league's first sync after this shipped can't push the route past its
// time budget. Subsequent syncs pick up where the last one left off; once
// every week is backfilled this drops to zero extra Sleeper calls, same as
// steady state today.
const BACKFILL_WEEKS_PER_SYNC = 4;

// Database usage (2026-10): the hosted Postgres plan bills per database call, and a full sync used to make ~4,400 of
// them, mostly rewriting rows that hadn't changed. Everything a sync compares against is now read in a handful of bulk
// queries up front, and a row is only written when its content actually changed. stableJson gives a key-order-independent
// comparison (Postgres jsonb stores object keys in its own order).
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  return JSON.stringify(v ?? null);
}
const sameJson = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);
function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}
type PrevWeekly = { week: number; rosterId: number; points: number; won: boolean | null };


// Real per-roster result for one league/week, derived from the full
// getMatchups() response (every roster, not just "mine"/opponent) — `won`
// is null for a tie or an unresolved pairing (bye, odd roster count), never
// guessed. Shared by both the current-week sync and the incremental
// backfill below so the win/loss logic isn't duplicated.
export async function persistWeeklyResults(
  leagueId: string,
  week: number,
  matchupRows: SleeperMatchupRow[],
  // What's stored for this league+week, when the caller already read it — identical results are not rewritten.
  existing?: PrevWeekly[]
) {
  const byMatchupId = new Map<number, SleeperMatchupRow[]>();
  for (const row of matchupRows) {
    if (row.matchup_id == null) continue;
    const list = byMatchupId.get(row.matchup_id) ?? [];
    list.push(row);
    byMatchupId.set(row.matchup_id, list);
  }

  const rows: { rosterId: number; points: number; won: boolean | null }[] = [];
  for (const pair of byMatchupId.values()) {
    for (const row of pair) {
      const opponent = pair.find((r) => r.roster_id !== row.roster_id);
      const points = row.points ?? 0;
      const won =
        pair.length === 2 && opponent
          ? points > (opponent.points ?? 0)
            ? true
            : points < (opponent.points ?? 0)
              ? false
              : null // tied
          : null; // bye / unresolved
      rows.push({ rosterId: row.roster_id, points, won });
    }
  }
  if (rows.length === 0) return;
  if (existing) {
    const key = (r: { rosterId: number; points: number; won: boolean | null }) => `${r.rosterId}:${r.points}:${r.won}`;
    const a = rows.map(key).sort().join("|");
    const b = existing.filter((e) => e.week === week).map(key).sort().join("|");
    if (a === b) return;
  }

  await db.$transaction([
    db.weeklyResult.deleteMany({ where: { leagueId, week } }),
    db.weeklyResult.createMany({
      data: rows.map((r) => ({
        leagueId,
        week,
        rosterId: r.rosterId,
        points: r.points,
        won: r.won,
        lastSyncedAt: new Date(),
      })),
    }),
  ]);
}

export interface SyncError {
  leagueId: string;
  leagueName?: string;
  message: string;
}

export interface SyncResult {
  leaguesSeen: number;
  leaguesOk: number;
  leaguesFailed: number;
  // Per-step counts within the leagues that succeeded overall — a league
  // can be "ok" while legitimately having no matchup (pre-draft) or no
  // draft (draft_id missing), so these are real sub-counts, not a second
  // pass/fail axis.
  rostersOk: number;
  matchupsOk: number;
  draftsOk: number;
  transactionsOk: number;
  errors: SyncError[];
  // Set only when the account-level league list itself couldn't be fetched
  // at all (nothing to batch yet) — distinct from a per-league failure.
  fatal?: string;
}

export async function syncAccount(
  accountId: string,
  season: string,
  week: number,
  // Re-sync only these leagues (used to refresh the leagues a lineup/IR/trade
  // change just touched). Every write inside the loop below is already scoped
  // to one league, so a subset is safe. Omit for the normal full sync.
  onlyLeagueIds?: string[]
): Promise<SyncResult> {
  let leagues: Awaited<ReturnType<typeof getLeagues>>;
  try {
    leagues = await getLeagues(accountId, season);
  } catch (e) {
    return {
      leaguesSeen: 0,
      leaguesOk: 0,
      leaguesFailed: 0,
      rostersOk: 0,
      matchupsOk: 0,
      draftsOk: 0,
      transactionsOk: 0,
      errors: [],
      fatal: e instanceof Error ? e.message : "Couldn't reach Sleeper for this account's leagues.",
    };
  }

  if (onlyLeagueIds) {
    const only = new Set(onlyLeagueIds);
    leagues = leagues.filter((lg) => only.has(lg.league_id));
  }

  // Player dump + this week's projections are fetched once per sync (not per league) and are independent of the summary
  // writes below, so they start now and are awaited after them.
  const pmapP: Promise<PlayerMap | null> = getPlayers().catch(() => null);
  const projP: Promise<ProjectionMap | null> = getProjections(season, week).catch(() => null);

  // Everything this sync compares against, read once (8 bulk queries instead of several per league).
  const ids = leagues.map((lg) => lg.league_id);
  const [prevLeagues, prevLeagueRosters, prevRosters, prevWeekly, prevTxns, prevDrafts, prevMatchups, prevAlerts] = await Promise.all([
    db.league.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, season: true, totalRosters: true, status: true, settings: true } }),
    db.leagueRoster.findMany({ where: { leagueId: { in: ids } } }),
    db.roster.findMany({ where: { leagueId: { in: ids } } }),
    db.weeklyResult.findMany({ where: { leagueId: { in: ids } }, select: { leagueId: true, week: true, rosterId: true, points: true, won: true } }),
    db.leagueTransaction.findMany({ where: { leagueId: { in: ids }, week }, select: { leagueId: true, sleeperTransactionId: true, status: true, type: true, waiverBid: true } }),
    db.draft.findMany({ where: { leagueId: { in: ids } } }),
    db.matchup.findMany({ where: { leagueId: { in: ids }, week } }),
    db.alert.findMany({ where: { leagueId: { in: ids }, resolvedAt: null } }),
  ]);
  const prevLeagueById = new Map(prevLeagues.map((l) => [l.id, l]));
  const prevLeagueRostersBy = groupBy(prevLeagueRosters, (r) => r.leagueId);
  const prevRosterBy = new Map(prevRosters.map((r) => [r.leagueId, r]));
  const prevWeeklyBy = groupBy(prevWeekly, (r) => r.leagueId);
  const prevTxnsBy = groupBy(prevTxns, (r) => r.leagueId);
  const prevDraftBy = new Map(prevDrafts.map((d) => [d.leagueId, d]));
  const prevMatchupBy = new Map(prevMatchups.map((m) => [m.leagueId, m]));
  const prevAlertsBy = groupBy(prevAlerts, (a) => a.leagueId);

  // League summaries: only new leagues or ones whose name/season/size/status changed are written, so every league row
  // exists before the per-league details below.
  const changedSummaries = leagues.filter((lg) => {
    const p = prevLeagueById.get(lg.league_id);
    return !p || p.name !== lg.name || p.season !== lg.season || p.totalRosters !== lg.total_rosters || p.status !== lg.status;
  });
  await runPool(changedSummaries, 20, (lg) =>
    db.league.upsert({
      where: { id: lg.league_id },
      create: {
        id: lg.league_id,
        accountId,
        name: lg.name,
        season: lg.season,
        totalRosters: lg.total_rosters,
        status: lg.status,
      },
      update: {
        name: lg.name,
        season: lg.season,
        totalRosters: lg.total_rosters,
        status: lg.status,
      },
    })
  );

  // Fetched once per sync call, not per league — getPlayers()'s localStorage
  // cache is silently skipped server-side, so a per-league call would mean
  // repeat multi-MB fetches. A failure here doesn't fail the run; it just
  // means the two alert checks that need real injury data are skipped.
  const pmap: PlayerMap | null = await pmapP;

  // Same reasoning as pmap above — fetched once per sync call, not per
  // league, since Sleeper's weekly projections apply to every league
  // equally (they're per-player, not per-league). A failure here doesn't
  // fail the run; matchups just sync with real scores and no projections
  // for this pass.
  const projMap: ProjectionMap | null = await projP;

  const errors: SyncError[] = [];
  const okIds: string[] = [];
  const rosterOkIds: string[] = [];
  let ok = 0;
  let rostersOk = 0;
  let matchupsOk = 0;
  let draftsOk = 0;
  let transactionsOk = 0;

  // A steady pool of DETAIL_CONCURRENCY leagues in flight (no batch barrier waiting on the slowest league of a round).
  // Each league is isolated: one bad league's fetch must not take down the others.
  await runPool(leagues, DETAIL_CONCURRENCY, async (lg) => {
    try {
        // Settings, rosters and team names are independent reads — fetched together.
        const [raw, rosters, users] = await Promise.all([
          getLeagueRaw(lg.league_id),
          getRosters(lg.league_id),
          getLeagueUsers(lg.league_id).catch(() => [] as Awaited<ReturnType<typeof getLeagueUsers>>),
        ]);
        // lastSyncedAt is stamped for every successful league in one bulk update at the end.
        if (!sameJson(prevLeagueById.get(lg.league_id)?.settings, raw)) {
          await db.league.update({ where: { id: lg.league_id }, data: { settings: raw as Prisma.InputJsonValue } });
        }

        const rosterPositions = (raw.roster_positions as string[] | undefined) ?? [];
        const draftId = raw.draft_id as string | undefined;
        const innerSettings = raw.settings as Record<string, unknown> | undefined;
        const tradeDeadlineWeek =
          typeof innerSettings?.trade_deadline === "number" ? innerSettings.trade_deadline : null;

        const myRoster = rosters.find((r) => r.owner_id === accountId) ?? null;

        // Every league member's real display/team name, fetched once per
        // league — one real Sleeper call, reused below for both the
        // LeagueRoster.teamName write and the opponent-name resolution
        // further down. Previously getLeagueUsers() only ran conditionally
        // (in-season leagues with a resolvable opponent this week), which
        // silently left every other team's name unresolved and skipped
        // pre_draft/drafting/complete leagues entirely.
        const nameByOwnerId = new Map(
          users.map((u) => [u.user_id, u.metadata?.team_name || u.display_name || null])
        );

        // Every roster in the league, not just mine — getRosters() above
        // already returned all of them in this one call, so wins/losses/
        // ties/fpts/fptsAgainst below are zero additional Sleeper calls
        // (same real "already fetched, discarded" pattern that motivated
        // this table in the first place). Full per-league replace (delete
        // + createMany) since `rosters` is always the complete current
        // list, never a partial diff — same reasoning as RankedPlayer's
        // save.
        const leagueRosterRows = rosters.map((r) => {
              const settings = r.settings ?? {};
              return {
                leagueId: lg.league_id,
                rosterId: r.roster_id,
                ownerId: r.owner_id ?? null,
                players: r.players ?? [],
                starters: r.starters ?? [],
                wins: settings.wins ?? 0,
                losses: settings.losses ?? 0,
                ties: settings.ties ?? 0,
                fpts: settings.fpts != null ? settings.fpts + (settings.fpts_decimal ?? 0) / 100 : null,
                fptsAgainst:
                  settings.fpts_against != null
                    ? settings.fpts_against + (settings.fpts_against_decimal ?? 0) / 100
                    : null,
                teamName: r.owner_id ? nameByOwnerId.get(r.owner_id) ?? null : null,
              };
            });
        const lrKey = (r: { rosterId: number; ownerId: string | null; players: string[]; starters: string[]; wins: number; losses: number; ties: number; fpts: number | null; fptsAgainst: number | null; teamName: string | null }) =>
          stableJson([r.rosterId, r.ownerId, r.players, r.starters, r.wins, r.losses, r.ties, r.fpts, r.fptsAgainst, r.teamName]);
        const prevLr = prevLeagueRostersBy.get(lg.league_id) ?? [];
        const lrChanged =
          prevLr.length !== leagueRosterRows.length || prevLr.map(lrKey).sort().join("|") !== leagueRosterRows.map(lrKey).sort().join("|");
        if (lrChanged) {
          await db.$transaction([
            db.leagueRoster.deleteMany({ where: { leagueId: lg.league_id } }),
            db.leagueRoster.createMany({ data: leagueRosterRows }),
          ]);
        }

        if (myRoster) {
          const settings = myRoster.settings ?? {};
          const nextRoster = {
            rosterId: myRoster.roster_id,
            starters: myRoster.starters ?? [],
            players: myRoster.players ?? [],
            reserve: myRoster.reserve ?? [],
            waiverPosition: settings.waiver_position ?? null,
            faabUsed: settings.waiver_budget_used ?? null,
            wins: settings.wins ?? 0,
            losses: settings.losses ?? 0,
            ties: settings.ties ?? 0,
            fpts: settings.fpts != null ? settings.fpts + (settings.fpts_decimal ?? 0) / 100 : null,
            fptsAgainst: settings.fpts_against != null ? settings.fpts_against + (settings.fpts_against_decimal ?? 0) / 100 : null,
            maxPtsFor: settings.ppts != null ? settings.ppts + (settings.ppts_decimal ?? 0) / 100 : null,
          };
          const prevR = prevRosterBy.get(lg.league_id);
          const rosterSame =
            !!prevR &&
            sameJson(
              { rosterId: prevR.rosterId, starters: prevR.starters, players: prevR.players, reserve: prevR.reserve, waiverPosition: prevR.waiverPosition, faabUsed: prevR.faabUsed, wins: prevR.wins, losses: prevR.losses, ties: prevR.ties, fpts: prevR.fpts, fptsAgainst: prevR.fptsAgainst, maxPtsFor: prevR.maxPtsFor },
              nextRoster
            );
          if (!rosterSame) await db.roster.upsert({
            where: { leagueId: lg.league_id },
            create: {
              leagueId: lg.league_id,
              rosterId: myRoster.roster_id,
              starters: myRoster.starters ?? [],
              players: myRoster.players ?? [],
              reserve: myRoster.reserve ?? [],
              waiverPosition: settings.waiver_position ?? null,
              faabUsed: settings.waiver_budget_used ?? null,
              wins: settings.wins ?? 0,
              losses: settings.losses ?? 0,
              ties: settings.ties ?? 0,
              fpts: settings.fpts != null ? settings.fpts + (settings.fpts_decimal ?? 0) / 100 : null,
              fptsAgainst:
                settings.fpts_against != null
                  ? settings.fpts_against + (settings.fpts_against_decimal ?? 0) / 100
                  : null,
              maxPtsFor: settings.ppts != null ? settings.ppts + (settings.ppts_decimal ?? 0) / 100 : null,
              lastSyncedAt: new Date(),
            },
            update: {
              rosterId: myRoster.roster_id,
              starters: myRoster.starters ?? [],
              players: myRoster.players ?? [],
              reserve: myRoster.reserve ?? [],
              waiverPosition: settings.waiver_position ?? null,
              faabUsed: settings.waiver_budget_used ?? null,
              wins: settings.wins ?? 0,
              losses: settings.losses ?? 0,
              ties: settings.ties ?? 0,
              fpts: settings.fpts != null ? settings.fpts + (settings.fpts_decimal ?? 0) / 100 : null,
              fptsAgainst:
                settings.fpts_against != null
                  ? settings.fpts_against + (settings.fpts_against_decimal ?? 0) / 100
                  : null,
              maxPtsFor: settings.ppts != null ? settings.ppts + (settings.ppts_decimal ?? 0) / 100 : null,
              lastSyncedAt: new Date(),
            },
          });
          rostersOk += 1;
          rosterOkIds.push(lg.league_id);
        }

        if (myRoster && isLiveLeague(lg.status)) {
          // This week's matchup, the past-week backfill and this week's transactions are independent — run together.
          await Promise.all([
          (async () => {
          const rules = playoffRules(raw);
          // Playoff weeks: opponents come from the bracket (lib/playoffPairing.ts). A playoff bye is stored with no opponent.
          const rawMatchups = await getPairedMatchups(lg.league_id, week, rules).catch(() => null);
          if (rawMatchups) {
            const matchupRows = rawMatchups as unknown as SleeperMatchupRow[];
            // Independent write from the Matchup upsert below (different
            // table, no shared data) — run concurrently rather than
            // serially blocking on it, so this doesn't add its own round
            // trip to every league's critical path.
            const weeklyResultsWrite = persistWeeklyResults(lg.league_id, week, matchupRows, prevWeeklyBy.get(lg.league_id) ?? []);
            const mine = matchupRows.find((r) => r.roster_id === myRoster.roster_id);
            const playoffBye = !!mine && mine.matchup_id == null && rules.start > 0 && week >= rules.start;
            if (mine && (mine.matchup_id != null || playoffBye)) {
              const myMatchupId = mine.matchup_id ?? 0;
              const opponentRow = matchupRows.find(
                (r) => mine.matchup_id != null && r.matchup_id === mine.matchup_id && r.roster_id !== mine.roster_id
              );
              let opponentTeamName: string | null = null;
              if (opponentRow) {
                const opponentRoster = rosters.find((r) => r.roster_id === opponentRow.roster_id);
                if (opponentRoster?.owner_id) {
                  opponentTeamName = nameByOwnerId.get(opponentRoster.owner_id) ?? null;
                }
              }

              // Real Sleeper weekly projections (same endpoint/field used
              // for season-total trade value elsewhere), aligned by index
              // to each side's starters array — empty slots ("0"/missing)
              // project as 0, same convention the roster UI already uses
              // for empty-slot detection.
              const projFor = (id: string | undefined) =>
                !id || id === "0" ? 0 : (projMap?.[id]?.pts_ppr ?? 0);
              const myStartersProjPoints = (mine.starters ?? []).map(projFor);
              const myProjPoints = myStartersProjPoints.reduce((a, b) => a + b, 0);
              const opponentStartersProjPoints = (opponentRow?.starters ?? []).map(projFor);
              const opponentProjPoints = opponentRow
                ? opponentStartersProjPoints.reduce((a, b) => a + b, 0)
                : null;

              const nextMatchup = {
                myRosterId: mine.roster_id,
                myMatchupId,
                myPoints: mine.points ?? 0,
                myStarters: mine.starters ?? [],
                myStartersPoints: mine.starters_points ?? [],
                myProjPoints,
                myStartersProjPoints,
                opponentRosterId: opponentRow?.roster_id ?? null,
                opponentTeamName,
                opponentPoints: opponentRow?.points ?? null,
                opponentStarters: opponentRow?.starters ?? [],
                opponentStartersPoints: opponentRow?.starters_points ?? [],
                opponentProjPoints,
                opponentStartersProjPoints,
              };
              const pm = prevMatchupBy.get(lg.league_id);
              const matchupSame =
                !!pm &&
                sameJson(
                  {
                    myRosterId: pm.myRosterId, myMatchupId: pm.myMatchupId, myPoints: pm.myPoints, myStarters: pm.myStarters, myStartersPoints: pm.myStartersPoints,
                    myProjPoints: pm.myProjPoints, myStartersProjPoints: pm.myStartersProjPoints, opponentRosterId: pm.opponentRosterId, opponentTeamName: pm.opponentTeamName,
                    opponentPoints: pm.opponentPoints, opponentStarters: pm.opponentStarters, opponentStartersPoints: pm.opponentStartersPoints,
                    opponentProjPoints: pm.opponentProjPoints, opponentStartersProjPoints: pm.opponentStartersProjPoints,
                  },
                  nextMatchup
                );
              await Promise.all([
                weeklyResultsWrite,
                matchupSame ? Promise.resolve() : db.matchup.upsert({
                  where: { leagueId_week: { leagueId: lg.league_id, week } },
                  create: {
                    leagueId: lg.league_id,
                    week,
                    myRosterId: mine.roster_id,
                    myMatchupId,
                    myPoints: mine.points ?? 0,
                    myStarters: mine.starters ?? [],
                    myStartersPoints: mine.starters_points ?? [],
                    myProjPoints,
                    myStartersProjPoints,
                    opponentRosterId: opponentRow?.roster_id ?? null,
                    opponentTeamName,
                    opponentPoints: opponentRow?.points ?? null,
                    opponentStarters: opponentRow?.starters ?? [],
                    opponentStartersPoints: opponentRow?.starters_points ?? [],
                    opponentProjPoints,
                    opponentStartersProjPoints,
                    lastSyncedAt: new Date(),
                  },
                  update: {
                    myRosterId: mine.roster_id,
                    myMatchupId,
                    myPoints: mine.points ?? 0,
                    myStarters: mine.starters ?? [],
                    myStartersPoints: mine.starters_points ?? [],
                    myProjPoints,
                    myStartersProjPoints,
                    opponentRosterId: opponentRow?.roster_id ?? null,
                    opponentTeamName,
                    opponentPoints: opponentRow?.points ?? null,
                    opponentStarters: opponentRow?.starters ?? [],
                    opponentStartersPoints: opponentRow?.starters_points ?? [],
                    opponentProjPoints,
                    opponentStartersProjPoints,
                    lastSyncedAt: new Date(),
                  },
                }),
              ]);
              matchupsOk += 1;
            } else {
              await weeklyResultsWrite;
            }
          }

          })(),
          (async () => {
          // Incremental backfill of past weeks' real results (Streak needs
          // more than just this week) — weeks not already in WeeklyResult,
          // capped per sync call. A Postgres read, not a Sleeper call, so
          // cheap to check every league every sync; the real Sleeper fetch
          // only happens for genuinely missing (or stale, see below) weeks.
          if (week > 1) {
            const existingWeeks = prevWeeklyBy.get(lg.league_id) ?? [];
            const pointsByWeek = new Map<number, number[]>();
            for (const w of existingWeeks) {
              const arr = pointsByWeek.get(w.week);
              if (arr) arr.push(w.points);
              else pointsByWeek.set(w.week, [w.points]);
            }
            const missing: number[] = [];
            for (let w = 1; w < week; w++) {
              const pts = pointsByWeek.get(w);
              // A COMPLETED past week where every roster shows exactly 0
              // points is never a real result (confirmed directly against
              // Sleeper's live API: leagues whose account-level sync
              // happened to run before that week's real scores existed got
              // stuck with a permanent 0-0 placeholder, since it counted as
              // "already synced" and was never revisited) — treated the
              // same as genuinely missing so it self-heals on the next sync
              // instead of staying wrong forever.
              // The two most recently finished weeks are always re-read: a sync that ran mid-week stored partial scores
              // (and wrong/blank winners) that "some row exists" alone would never refresh. Verified against
              // Sleeper's live matchups (2026-10, week 4: stored 37.2 pts / undecided vs real final results). Two weeks,
              // not one, so a week is re-read at least once after its Monday game has finished.
              if (!pts || pts.length === 0 || pts.every((p) => p === 0) || w >= week - 2) missing.push(w);
            }
            // Independent weeks — fetch/persist concurrently rather than
            // one round trip at a time.
            await Promise.all(
              missing.slice(0, BACKFILL_WEEKS_PER_SYNC).map(async (w) => {
                const rawPastWeek = await getPairedMatchups(lg.league_id, w, playoffRules(raw)).catch(() => null);
                if (rawPastWeek) {
                  await persistWeeklyResults(lg.league_id, w, rawPastWeek as unknown as SleeperMatchupRow[], existingWeeks);
                }
              })
            );
          }

          })(),
          (async () => {
          // Real trade/waiver/free-agent activity for this league's CURRENT
          // week only — one more real Sleeper call per in-season league
          // inside the same batch-of-10 concurrency this closure already
          // uses. Full replace scoped to {leagueId, week}: never touches
          // other weeks' already-synced rows, so history accumulates
          // naturally as each week gets synced once and never revisited
          // (see LeagueTransaction in prisma/schema.prisma).
          const rawTxns = await getTransactions(lg.league_id, week).catch(() => null);
          if (rawTxns) {
            const resolvePlayers = (m: Record<string, number> | null) =>
              m
                ? Object.entries(m).map(([playerId, rosterId]) => {
                    const r = rosters.find((rr) => rr.roster_id === rosterId);
                    return {
                      playerId,
                      playerName: pmap?.[playerId]?.n ?? playerId,
                      pos: pmap?.[playerId]?.p ?? null,
                      rosterId,
                      teamName: r?.owner_id ? nameByOwnerId.get(r.owner_id) ?? null : null,
                    };
                  })
                : null;

            const txnRows = rawTxns.map((t) => {
              const creatorRoster = t.creator ? rosters.find((r) => r.owner_id === t.creator) : undefined;
              return {
                leagueId: lg.league_id,
                week,
                sleeperTransactionId: t.transaction_id,
                type: t.type,
                status: t.status,
                createdAt: new Date(t.created),
                creatorTeamName: creatorRoster?.owner_id
                  ? nameByOwnerId.get(creatorRoster.owner_id) ?? null
                  : null,
                rosterIds: t.roster_ids ?? [],
                adds: (resolvePlayers(t.adds) ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                drops: (resolvePlayers(t.drops) ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                waiverBid: t.settings?.waiver_bid ?? null,
              };
            });

            const txKey = (t: { sleeperTransactionId: string; status: string; type: string; waiverBid: number | null }) =>
              `${t.sleeperTransactionId}:${t.status}:${t.type}:${t.waiverBid ?? ""}`;
            const prevTx = prevTxnsBy.get(lg.league_id) ?? [];
            const txChanged = prevTx.map(txKey).sort().join("|") !== txnRows.map(txKey).sort().join("|");
            if (txChanged) {
              await db.$transaction([
                db.leagueTransaction.deleteMany({ where: { leagueId: lg.league_id, week } }),
                ...(txnRows.length > 0 ? [db.leagueTransaction.createMany({ data: txnRows })] : []),
              ]);
            }
            transactionsOk += 1;
          }
          })(),
          ]);
        }

        let draftStatus: string | null = null;
        const prevDraft = prevDraftBy.get(lg.league_id);
        if (draftId && prevDraft && prevDraft.id === draftId && prevDraft.status === "complete") {
          // A finished draft never changes — no Sleeper call, no write.
          draftStatus = prevDraft.status;
          draftsOk += 1;
        } else if (draftId) {
          const rawDraft = await getDraft(draftId).catch(() => null);
          if (rawDraft) {
            const draft = rawDraft as unknown as SleeperDraftRaw;
            draftStatus = draft.status;
            const startTime = draft.start_time ? new Date(draft.start_time) : null;
            const draftSame =
              !!prevDraft && prevDraft.id === draftId && prevDraft.status === draft.status && (prevDraft.type ?? null) === (draft.type ?? null) &&
              (prevDraft.startTime?.getTime() ?? null) === (startTime?.getTime() ?? null);
            if (!draftSame) await db.draft.upsert({
              where: { id: draftId },
              create: {
                id: draftId,
                leagueId: lg.league_id,
                status: draft.status,
                type: draft.type ?? null,
                startTime: draft.start_time ? new Date(draft.start_time) : null,
                lastSyncedAt: new Date(),
              },
              update: {
                status: draft.status,
                type: draft.type ?? null,
                startTime: draft.start_time ? new Date(draft.start_time) : null,
                lastSyncedAt: new Date(),
              },
            });
            draftsOk += 1;
          }
        }

        const computed = computeAlerts({
          leagueStatus: lg.status,
          currentWeek: week,
          rosterPositions,
          starters: myRoster?.starters ?? [],
          pmap,
          rosterOwnerIds: rosters.map((r) => r.owner_id),
          draftStatus,
          tradeDeadlineWeek,
        });
        // Diff against currently-unresolved alerts (by dedupKey) instead of
        // wiping and recreating — this is what makes snooze survive across
        // syncs (an update never touches snoozedUntil) and gives real
        // history (a dedupKey that drops out of `computed` gets a real
        // resolvedAt instead of just vanishing). Only matches against
        // resolvedAt: null rows, so a condition that reoccurs after having
        // once resolved creates a fresh row rather than reactivating the
        // old one — the old resolved instance stays intact as its own
        // history entry.
        const existingAlerts = prevAlertsBy.get(lg.league_id) ?? [];
        const existingByKey = new Map(existingAlerts.map((a) => [a.dedupKey, a]));
        const computedKeys = new Set(computed.map((a) => a.dedupKey));

        await Promise.all([
          ...computed.map((a) => {
          const match = existingByKey.get(a.dedupKey);
          if (match) {
            if (match.message === a.message && match.severity === a.severity && match.week === week) return Promise.resolve();
            return db.alert.update({
              where: { id: match.id },
              data: { message: a.message, severity: a.severity, week },
            });
          } else {
            return db.alert.create({
              data: {
                leagueId: lg.league_id,
                type: a.type,
                severity: a.severity,
                message: a.message,
                playerId: a.playerId,
                week,
                dedupKey: a.dedupKey,
              },
            });
          }
          }),
          ...existingAlerts
            .filter((old) => !computedKeys.has(old.dedupKey))
            .map((old) => db.alert.update({ where: { id: old.id }, data: { resolvedAt: new Date() } })),
        ]);
      ok += 1;
      okIds.push(lg.league_id);
    } catch (e) {
      errors.push({
        leagueId: lg.league_id,
        leagueName: lg.name,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  });

  // "Synced N ago" for every league / roster that synced fine — one bulk write each instead of one per league.
  const syncedAt = new Date();
  await Promise.all([
    okIds.length > 0 ? db.league.updateMany({ where: { id: { in: okIds } }, data: { lastSyncedAt: syncedAt } }) : null,
    rosterOkIds.length > 0 ? db.roster.updateMany({ where: { leagueId: { in: rosterOkIds } }, data: { lastSyncedAt: syncedAt } }) : null,
    db.sleeperAccount.update({ where: { id: accountId }, data: { lastSyncedAt: syncedAt } }),
  ]);

  return {
    leaguesSeen: leagues.length,
    leaguesOk: ok,
    leaguesFailed: errors.length,
    rostersOk,
    matchupsOk,
    draftsOk,
    transactionsOk,
    errors,
  };
}
