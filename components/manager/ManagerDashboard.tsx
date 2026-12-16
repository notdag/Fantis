"use client";

import { isLiveLeague } from "@/lib/leagueStatus";
import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  playoffFormat,
  formatRelative,
  automationConnected,
  type ManagedAccount,
  type ManagedDraft,
  type ManagedLeague,
  type ManagedSyncRun,
} from "@/lib/manager";
import { useTradeValues } from "@/lib/useTradeValues";
import { isBestBall } from "@/lib/manager";
import { useFantasyCalcValues, fantasyCalcValue } from "@/lib/fantasyCalc";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { posChipStyle } from "@/lib/players";
import { PlayerLeaguesHover, PlayerLeaguesPanel, type PlayerLeagueRef } from "./PlayerLeaguesPop";
import { computeStanding, type LeagueRosterRow } from "@/lib/leagueRank";
import { IconFlag, IconCheck, IconUsers, IconCalendar, IconStar, IconArrowUp } from "./MgrIcons";
import { StatCard, StatCardGrid } from "./StatCard";
import { BreakdownCard, BreakdownCardGrid } from "./BreakdownCard";
import { DataTable, TableRow, TableHeaderRow } from "./DataRow";
import { SectionHead } from "./PageHead";
import { LeagueAvatar, PlayerAvatar } from "./Avatar";
import { Badge } from "./Badge";

// Real, documented estimate — not a schedule simulation. Blends real
// standing (65%) and real roster-strength rank (35%) into a 0-100 score,
// scaled toward the extremes as the real season progresses (early-season
// results carry less signal), with a real bonus/penalty for being inside
// or outside the league's own real playoff cutoff line. Clamped 1-99 so
// it never claims false certainty. See "Playoff outlook" note in the UI.
const PLAYOFF_TIERS = [
  { key: "likely", label: "Likely In", min: 60 },
  { key: "bubble", label: "Bubble", min: 40 },
  { key: "outside", label: "Outside", min: 10 },
  { key: "longshot", label: "Longshot", min: 0 },
] as const;
type PlayoffTierKey = (typeof PLAYOFF_TIERS)[number]["key"];

function playoffTier(pct: number): (typeof PLAYOFF_TIERS)[number] {
  return PLAYOFF_TIERS.find((t) => pct >= t.min) ?? PLAYOFF_TIERS[PLAYOFF_TIERS.length - 1];
}

const TIER_COLOR: Record<PlayoffTierKey, string> = {
  likely: "var(--mint)",
  bubble: "var(--amber)",
  outside: "var(--muted)",
  longshot: "var(--red)",
};

function tierTone(color: string) {
  return {
    color,
    background: `color-mix(in srgb, ${color} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${color} 52%, transparent)`,
  };
}

function computePlayoffPct(
  standing: number | null,
  totalTeams: number,
  strengthRank: number | null,
  currentWeek: number,
  playoffWeekStart: number | null,
  playoffTeams: number | null
): number | null {
  if (standing == null || totalTeams <= 1) return null;
  const standingScore = 1 - (standing - 1) / (totalTeams - 1);
  const strengthScore = strengthRank != null ? 1 - (strengthRank - 1) / (totalTeams - 1) : standingScore;
  const combined = 0.65 * standingScore + 0.35 * strengthScore;
  const seasonProgress = playoffWeekStart && playoffWeekStart > 1
    ? Math.min(1, Math.max(0, (currentWeek - 1) / (playoffWeekStart - 1)))
    : 0;
  const raw = 50 + (combined - 0.5) * 100 * (0.4 + 0.6 * seasonProgress);
  const cutoffBonus = playoffTeams != null ? (standing <= playoffTeams ? 10 : -10) : 0;
  return Math.min(99, Math.max(1, Math.round(raw + cutoffBonus * seasonProgress)));
}

export default function ManagerDashboard({
  accounts,
  leagues: leaguesIn,
  lastRun,
  draftsByLeague,
  automationLastPingAt,
  rosters: rostersIn,
  leagueRostersByLeague,
  currentWeek,
  part = "all",
}: {
  /** "exposure" = only the Player Exposure section (Command Center → Portfolio); "overview" = everything else (/manager/overview). */
  part?: "all" | "exposure" | "overview";
  accounts: ManagedAccount[];
  leagues: ManagedLeague[];
  lastRun: ManagedSyncRun | null;
  draftsByLeague: Record<string, ManagedDraft>;
  automationLastPingAt: string | null;
  rosters: {
    leagueId: string;
    rosterId: number;
    wins: number;
    losses: number;
    ties: number;
    fpts: number | null;
    maxPtsFor: number | null;
  }[];
  leagueRostersByLeague: Record<string, LeagueRosterRow[]>;
  currentWeek: number;
}) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const rosters = usePlayoffRows(rostersIn, "leagueId");
  // Shared guard for every Date.now()-dependent render below
  // (automationConnected, formatRelative, formatUpcoming) —
  // each of those differs between the server render and the client
  // hydration pass a moment later, which is a real hydration mismatch
  // (React error #418), not just cosmetic, when it changes DOM structure
  // (the connected/not-connected branch) and still worth avoiding even for
  // plain text (a relative-time string silently "jumping" on load reads as
  // a bug). Rendering the same stable placeholder on both the server pass
  // and the client's first hydration pass keeps them identical; real values
  // only take effect after hydration finishes, via this effect.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  const connected = mounted && automationConnected(automationLastPingAt);
  const router = useRouter();

  const [username, setUsername] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState("");

  // Portfolio section (below) — same lightweight, already-proven client
  // hooks lib/usePortfolio.ts already uses for the legacy Portfolio page,
  // fed here by the Prisma props above instead of a second live-Sleeper
  // fetch.
  const { pmap } = usePlayerMap();
  const tradeValues = useTradeValues();
  const fcValues = useFantasyCalcValues();

  const [breakdownTierFilter, setBreakdownTierFilter] = useState<"ALL" | PlayoffTierKey>("ALL");
  const [showAllBreakdown, setShowAllBreakdown] = useState(false);
  const [exposureView, setExposureView] = useState<"map" | "table">("map");
  const [exposurePicked, setExposurePicked] = useState<string | null>(null);
  const [exposureQuery, setExposureQuery] = useState("");
  const [exposurePos, setExposurePos] = useState<"ALL" | "QB" | "RB" | "WR" | "TE">("ALL");
  const [exposureStatus, setExposureStatus] = useState<"ALL" | "INJURED" | "Questionable" | "Doubtful" | "Out" | "IR">("ALL");
  const [exposureLevel, setExposureLevel] = useState<"ALL" | "LOW" | "HIGH" | "OVER">("ALL");
  // Best ball leagues are left out of Player Exposure by default (owner, 2026-11-17: "be able to exclude best balls").
  const [exposureHideBB, setExposureHideBB] = useState(true);
  // The connect form is only useful once, for first-time setup — once at
  // least one account is already connected, it's just clutter above the
  // real "Sync now" action, so it starts collapsed behind a small link.
  const [showConnectForm, setShowConnectForm] = useState(accounts.length === 0);
  // The whole header/sync card block collapses to one compact line once
  // there's at least one connected account and nothing's actually wrong —
  // Daryl wants Today to be the first thing on screen, not setup chrome he
  // only ever needed once. Forced open on first-time setup or a real sync
  // failure, since those genuinely need to be seen, not hidden behind a click.
  const hasSyncFailure = (lastRun?.leaguesFailed ?? 0) > 0;
  const [detailsOpen, setDetailsOpen] = useState(accounts.length === 0 || hasSyncFailure);

  const connect = async () => {
    const u = username.trim();
    if (!u || connecting) return;
    setConnecting(true);
    setConnectError("");
    try {
      const res = await fetch("/api/manager/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: u }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setConnectError(body.error || "Couldn't connect that account.");
        return;
      }
      setUsername("");
      router.refresh();
    } catch {
      setConnectError("Couldn't reach the server.");
    } finally {
      setConnecting(false);
    }
  };

  const syncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    setSyncError("");
    try {
      const res = await fetch("/api/manager/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncError(body.error || "Sync failed.");
        return;
      }
      router.refresh();
    } catch {
      setSyncError("Couldn't reach the server.");
    } finally {
      setSyncing(false);
    }
  };

  // My Portfolio (2026-08c) — ported from lib/usePortfolio.ts's exact
  // formulas (already proven on the legacy Portfolio page), fed by the
  // same Prisma-backed props this page already has instead of a second
  // live-Sleeper fetch. Fantis's own curated trade value stays primary
  // (tradeValues, keyed by curated player name); FantasyCalc is always a
  // separate, labeled rank — never blended in.
  const rosterFantisValue = useMemo(() => {
    return (players: string[]): number => {
      let total = 0;
      for (const id of players) {
        const entry = pmap?.[id];
        if (!entry) continue;
        total += tradeValues[entry.n]?.value ?? 0;
      }
      return total;
    };
  }, [pmap, tradeValues]);

  const rosterFcValue = useMemo(() => {
    return (players: string[]): number => {
      if (!fcValues) return 0;
      let total = 0;
      for (const id of players) {
        const entry = pmap?.[id];
        if (!entry) continue;
        total += fantasyCalcValue(fcValues, { name: entry.n, pos: entry.p });
      }
      return total;
    };
  }, [pmap, fcValues]);

  // Real in-league rank (both by Fantis's own value and by FantasyCalc's)
  // — my roster's real value compared against every other real roster in
  // the SAME league, exact port of usePortfolio.ts's powerRank/fcPowerRank.
  const inLeagueRankByLeague = useMemo(() => {
    const map = new Map<
      string,
      { fantisRank: number | null; fcRank: number | null; standing: number | null; totalTeams: number }
    >();
    for (const r of rosters) {
      const leagueRosters = leagueRostersByLeague[r.leagueId] ?? [];
      const withTeam = leagueRosters.filter((lr) => lr.players.length > 0);
      let fantisRank: number | null = null;
      let fcRank: number | null = null;
      if (withTeam.length > 0) {
        const fantisRanked = withTeam
          .map((lr) => ({ rid: lr.rosterId, v: rosterFantisValue(lr.players) }))
          .sort((a, b) => b.v - a.v);
        const idx = fantisRanked.findIndex((row) => row.rid === r.rosterId);
        fantisRank = idx >= 0 ? idx + 1 : null;

        if (fcValues) {
          const fcRanked = withTeam
            .map((lr) => ({ rid: lr.rosterId, v: rosterFcValue(lr.players) }))
            .sort((a, b) => b.v - a.v);
          const fcIdx = fcRanked.findIndex((row) => row.rid === r.rosterId);
          fcRank = fcIdx >= 0 ? fcIdx + 1 : null;
        }
      }
      const standingResult = computeStanding(leagueRosters, r.rosterId);
      map.set(r.leagueId, {
        fantisRank,
        fcRank,
        standing: standingResult.standing,
        totalTeams: standingResult.totalTeams,
      });
    }
    return map;
  }, [rosters, leagueRostersByLeague, rosterFantisValue, rosterFcValue, fcValues]);

  // Real Playoff % estimate per league — see computePlayoffPct's own doc
  // comment above for the real inputs/weights. Real playoff_teams/
  // playoff_week_start parsed from each league's own real settings JSON.
  const playoffPctByLeague = useMemo(() => {
    const map = new Map<string, number | null>();
    for (const lg of leagues) {
      const rank = inLeagueRankByLeague.get(lg.id);
      if (!rank) continue;
      const { playoffTeams, playoffWeekStart } = playoffFormat(lg.settings);
      map.set(
        lg.id,
        computePlayoffPct(
          rank.standing,
          rank.totalTeams,
          rank.fantisRank,
          currentWeek,
          playoffWeekStart,
          playoffTeams
        )
      );
    }
    return map;
  }, [leagues, inLeagueRankByLeague, currentWeek]);

  const playoffOutlook = useMemo(() => {
    const counts: Record<PlayoffTierKey, number> = { likely: 0, bubble: 0, outside: 0, longshot: 0 };
    for (const pct of playoffPctByLeague.values()) {
      if (pct == null) continue;
      counts[playoffTier(pct).key] += 1;
    }
    return counts;
  }, [playoffPctByLeague]);

  // One-line real summary for the Playoff Outlook breakdown card — "still
  // simulating" is every league not yet in the Likely In (60%+) bucket,
  // i.e. still genuinely uncertain by this same real estimate.
  const playoffOutlookDesc = useMemo(() => {
    const stillSimulating = playoffOutlook.bubble + playoffOutlook.outside + playoffOutlook.longshot;
    return `${playoffOutlook.likely} team${playoffOutlook.likely === 1 ? "" : "s"} at 60%+ playoff odds. ${stillSimulating} still simulating.`;
  }, [playoffOutlook]);

  // Real per-player cross-league exposure — exact port of
  // usePortfolio.ts's exposure loop, restricted to QB/RB/WR/TE.
  const EXPOSURE_POS = useMemo(() => new Set(["QB", "RB", "WR", "TE"]), []);
  const exposure = useMemo(() => {
    const map = new Map<
      string,
      { playerId: string; name: string; pos: string; team: string; inj: string | null; count: number; fantisValue: number; fcValue: number; leagueRefs: PlayerLeagueRef[] }
    >();
    let leaguesWithRoster = 0;
    let bestBallLeagues = 0;
    for (const r of rosters) {
      const leagueRosters = leagueRostersByLeague[r.leagueId] ?? [];
      const mine = leagueRosters.find((lr) => lr.rosterId === r.rosterId);
      if (!mine) continue;
      const bb = leagues.find((l) => l.id === r.leagueId);
      if (!(bb && isBestBall(bb.settings) && exposureHideBB)) leaguesWithRoster += 1;
      const lg = leagues.find((l) => l.id === r.leagueId);
      if (lg && isBestBall(lg.settings)) {
        bestBallLeagues += 1;
        if (exposureHideBB) continue;
      }
      for (const id of mine.players) {
        const entry = pmap?.[id];
        if (!entry || !EXPOSURE_POS.has(entry.p)) continue;
        const row = map.get(id) ?? {
          playerId: id,
          name: entry.n,
          pos: entry.p,
          team: entry.t,
          inj: entry.inj ?? null,
          count: 0,
          fantisValue: tradeValues[entry.n]?.value ?? 0,
          fcValue: fcValues ? fantasyCalcValue(fcValues, { name: entry.n, pos: entry.p }) : 0,
          leagueRefs: [],
        };
        row.count += 1;
        if (lg) row.leagueRefs.push({ id: lg.id, name: lg.name });
        map.set(id, row);
      }
    }
    return { rows: [...map.values()].sort((a, b) => b.count - a.count), totalLeagues: leaguesWithRoster, bestBallLeagues };
  }, [rosters, leagueRostersByLeague, leagues, pmap, tradeValues, fcValues, EXPOSURE_POS, exposureHideBB]);

  // Real, self-relative positional depth — exact port of
  // usePortfolio.ts's ratio-vs-own-average tiering (not an external
  // league-wide benchmark; answers "which of my positions is
  // comparatively strong relative to my other positions").
  const positionalDepth = useMemo(() => {
    const posValueTotals: Record<string, number> = { QB: 0, RB: 0, WR: 0, TE: 0 };
    let leaguesCounted = 0;
    for (const r of rosters) {
      const mine = (leagueRostersByLeague[r.leagueId] ?? []).find((lr) => lr.rosterId === r.rosterId);
      if (!mine) continue;
      leaguesCounted += 1;
      for (const id of mine.players) {
        const entry = pmap?.[id];
        if (!entry || !EXPOSURE_POS.has(entry.p)) continue;
        posValueTotals[entry.p] += tradeValues[entry.n]?.value ?? 0;
      }
    }
    const avgByPos = (["QB", "RB", "WR", "TE"] as const).map((pos) => ({
      pos,
      avgValue: leaguesCounted > 0 ? posValueTotals[pos] / leaguesCounted : 0,
    }));
    const overallAvg = avgByPos.reduce((sum, r) => sum + r.avgValue, 0) / (avgByPos.length || 1);
    return avgByPos.map(({ pos, avgValue }) => {
      const ratio = overallAvg > 0 ? avgValue / overallAvg : 1;
      const tier = ratio >= 1.15 ? "Strong" : ratio <= 0.85 ? "Thin" : "Average";
      return { pos, avgValue, tier };
    });
  }, [rosters, leagueRostersByLeague, pmap, tradeValues, EXPOSURE_POS]);

  // One-line real summary for the Positional Depth breakdown card — lists
  // whichever positions are real Strong/Thin outliers (skips "Average"
  // since that's the non-notable default).
  const positionalDepthDesc = useMemo(() => {
    const strong = positionalDepth.filter((d) => d.tier === "Strong").map((d) => d.pos);
    const thin = positionalDepth.filter((d) => d.tier === "Thin").map((d) => d.pos);
    const parts: string[] = [];
    if (strong.length > 0) parts.push(`strong at ${strong.join(" and ")}`);
    if (thin.length > 0) parts.push(`thin at ${thin.join(" and ")}`);
    if (parts.length === 0) return "Evenly balanced across positions.";
    return parts.join(", ").replace(/^./, (c) => c.toUpperCase()) + ".";
  }, [positionalDepth]);

  // League Breakdown rows — one per league where I have a real roster,
  // real record/FC-rank/playoff%/points-for/max-points-for/standing.
  const leagueBreakdownRows = useMemo(() => {
    const rows = rosters
      .map((r) => {
        const lg = leagues.find((l) => l.id === r.leagueId);
        if (!lg) return null;
        const rank = inLeagueRankByLeague.get(r.leagueId);
        const pct = playoffPctByLeague.get(r.leagueId) ?? null;
        return {
          league: lg,
          roster: r,
          fcRank: rank?.fcRank ?? null,
          standing: rank?.standing ?? null,
          totalTeams: rank?.totalTeams ?? lg.totalRosters,
          playoffPct: pct,
          tier: pct != null ? playoffTier(pct).key : null,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r != null);
    rows.sort((a, b) => (a.standing ?? 999) - (b.standing ?? 999));
    return rows;
  }, [rosters, leagues, inLeagueRankByLeague, playoffPctByLeague]);

  const breakdownTierCounts = useMemo(() => {
    const counts: Record<PlayoffTierKey, number> = { likely: 0, bubble: 0, outside: 0, longshot: 0 };
    for (const row of leagueBreakdownRows) if (row.tier) counts[row.tier] += 1;
    return counts;
  }, [leagueBreakdownRows]);

  const filteredBreakdownRows = useMemo(
    () =>
      breakdownTierFilter === "ALL"
        ? leagueBreakdownRows
        : leagueBreakdownRows.filter((r) => r.tier === breakdownTierFilter),
    [leagueBreakdownRows, breakdownTierFilter]
  );

  // Real exposure-level thresholds — Low under 20% of your leagues, High
  // at 40%+, Over at 60%+ (a player on the majority of your rosters).
  // Documented, fixed thresholds, not fabricated significance.
  const exposureFiltered = useMemo(() => {
    const total = exposure.totalLeagues || 1;
    const q = exposureQuery.trim().toLowerCase();
    return exposure.rows.filter((row) => {
      if (q && !row.name.toLowerCase().includes(q)) return false;
      if (exposurePos !== "ALL" && row.pos !== exposurePos) return false;
      if (exposureStatus === "INJURED" && !row.inj) return false;
      if (exposureStatus !== "ALL" && exposureStatus !== "INJURED" && row.inj !== exposureStatus) return false;
      const pct = row.count / total;
      if (exposureLevel === "LOW" && pct >= 0.2) return false;
      if (exposureLevel === "HIGH" && pct < 0.4) return false;
      if (exposureLevel === "OVER" && pct < 0.6) return false;
      return true;
    });
  }, [exposure, exposureQuery, exposurePos, exposureStatus, exposureLevel]);

  const exposureStatusCounts = useMemo(() => {
    const counts = { injured: 0, Questionable: 0, Doubtful: 0, Out: 0, IR: 0 } as Record<string, number>;
    for (const row of exposure.rows) {
      if (!row.inj) continue;
      counts.injured += 1;
      if (row.inj in counts) counts[row.inj] += 1;
    }
    return counts;
  }, [exposure]);

  const mostRecentSync = leagues.reduce<string | null>((latest, lg) => {
    if (!lg.lastSyncedAt) return latest;
    if (!latest || lg.lastSyncedAt > latest) return lg.lastSyncedAt;
    return latest;
  }, null);

  // Real per-league win/loss bucketing across every synced roster — feeds
  // My Portfolio's Record Snapshot card.
  const portfolio = useMemo(() => {
    let winningLeagues = 0, evenLeagues = 0, losingLeagues = 0;
    for (const r of rosters) {
      if (r.wins > r.losses) winningLeagues += 1;
      else if (r.wins === r.losses) evenLeagues += 1;
      else losingLeagues += 1;
    }
    return { winningLeagues, evenLeagues, losingLeagues };
  }, [rosters]);

  // One-line real summary for the Record Snapshot breakdown card — a
  // simple real comparison of winning vs. losing league counts, not a
  // fabricated verdict.
  const recordSnapshotDesc = useMemo(() => {
    const { winningLeagues, losingLeagues } = portfolio;
    if (winningLeagues === losingLeagues) return "Evenly split between winning and losing.";
    return winningLeagues > losingLeagues
      ? "Leaning winning across your portfolio."
      : "Leaning losing across your portfolio.";
  }, [portfolio]);

  // Real portfolio composition — every number here is a plain count over
  // already-fetched leagues/draftsByLeague, no new data. draftsByLeague
  // includes every synced draft regardless of status (app/manager/page.tsx's
  // db.draft.findMany() has no status filter), so completed vs upcoming is
  // a real split of the same real Draft rows the "Drafts & deadlines"
  // section above already uses.
  const portfolioComposition = useMemo(() => {
    let activeLeagues = 0, upcomingDrafts = 0, completedDrafts = 0;
    for (const lg of leagues) {
      if (isLiveLeague(lg.status)) activeLeagues += 1;
      const draft = draftsByLeague[lg.id];
      if (draft) {
        if (draft.status === "complete") completedDrafts += 1;
        else upcomingDrafts += 1;
      }
    }
    return { totalLeagues: leagues.length, activeLeagues, upcomingDrafts, completedDrafts };
  }, [leagues, draftsByLeague]);

  const showOverview = part !== "exposure";
  const showExposure = part !== "overview";
  return (
    <>
      {showOverview && (
      <section className="sec" style={{ paddingTop: 12, paddingBottom: detailsOpen ? undefined : 12 }}>
        <div className="field" style={{ alignItems: "center", gap: 10 }}>
          <span className="hint" style={{ margin: 0 }}>
            {leagues.length} league{leagues.length === 1 ? "" : "s"} · synced{" "}
            {mounted ? formatRelative(mostRecentSync) : "—"}
            {hasSyncFailure && (
              <span style={{ color: "var(--red)" }}> · {lastRun!.leaguesFailed} failed</span>
            )}
            {" · "}
            {connected ? (
              <span style={{ color: "var(--mint)" }}>● connected</span>
            ) : (
              <span style={{ color: "var(--dim)" }}>○ not connected</span>
            )}
          </span>
          <button className="btn ghost sm" onClick={syncNow} disabled={syncing}>
            {syncing ? "Syncing…" : "Sync now"}
          </button>
          <button className="linklike" onClick={() => setDetailsOpen((v) => !v)} style={{ fontSize: 13 }}>
            {detailsOpen ? "Hide details" : "Details"}
          </button>
        </div>

        {detailsOpen && (
          <div className="card sync" style={{ marginTop: 12 }}>
            {showConnectForm ? (
              <div className="field">
                <input
                  className="input"
                  placeholder="Sleeper username to connect"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && connect()}
                />
                <button className="btn" onClick={connect} disabled={connecting || !username.trim()}>
                  {connecting ? "Connecting…" : "Connect"}
                </button>
                {accounts.length > 0 && (
                  <button className="btn ghost" onClick={() => setShowConnectForm(false)}>
                    Cancel
                  </button>
                )}
              </div>
            ) : (
              <button className="linklike" onClick={() => setShowConnectForm(true)} style={{ fontSize: 13 }}>
                + Connect another account
              </button>
            )}
            {connectError && <div className="err">{connectError}</div>}
            {syncError && <div className="err">{syncError}</div>}
            <div className="hint" style={{ marginTop: 8 }}>
              {accounts.length} connected account{accounts.length === 1 ? "" : "s"}
              {lastRun && (
                <>
                  {" "}
                  · last run: {lastRun.status} ({lastRun.leaguesOk}/{lastRun.leaguesSeen} leagues ok
                  {lastRun.leaguesFailed > 0 ? `, ${lastRun.leaguesFailed} failed` : ""}
                  {lastRun.finishedAt &&
                    ` in ${((new Date(lastRun.finishedAt).getTime() - new Date(lastRun.startedAt).getTime()) / 1000).toFixed(1)}s`}
                  )
                </>
              )}
            </div>
            {lastRun && (
              <div className="hint" style={{ marginTop: 2 }}>
                rosters {lastRun.rostersOk}/{lastRun.leaguesOk} · matchups {lastRun.matchupsOk}/
                {lastRun.leaguesOk} · drafts {lastRun.draftsOk}/{lastRun.leaguesOk} · transactions{" "}
                {lastRun.transactionsOk}/{lastRun.leaguesOk}
              </div>
            )}
            {!connected && (
              <div className="hint" style={{ marginTop: 4 }}>
                <a
                  className="link"
                  href="/automation/fantis-sleeper-manager.user.js"
                  target="_blank"
                  rel="noreferrer"
                >
                  Install the userscript
                </a>{" "}
                (requires Tampermonkey) to open leagues from an alert automatically.
              </div>
            )}
            {lastRun?.errors && lastRun.errors.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <DataTable>
                  {lastRun.errors.map((e, i) => (
                    <TableRow key={`${e.leagueId}-${i}`}>
                      <span className="tname" style={{ flex: 1 }}>{e.leagueName ?? e.leagueId}</span>
                      <span className="portmeta">{e.message}</span>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            )}
          </div>
        )}
      </section>
      )}

      {showOverview && leagues.length > 0 && (
        <section className="sec">
          <StatCardGrid variant="grid">
            <StatCard icon={IconUsers} color="var(--muted)" label="Total leagues" value={portfolioComposition.totalLeagues} />
            <StatCard icon={IconCheck} color="var(--mint)" label="Active leagues" value={portfolioComposition.activeLeagues} />
            <StatCard icon={IconCalendar} color="var(--amber)" label="Upcoming drafts" value={portfolioComposition.upcomingDrafts} />
            <StatCard icon={IconFlag} color="var(--muted)" label="Drafted" value={portfolioComposition.completedDrafts} />
          </StatCardGrid>
        </section>
      )}

      {rosters.length > 0 && (
        <section className="sec">
          {showOverview && (
          <>
          <SectionHead title="My Portfolio" right="playoff outlook and league breakdown across everything" />

          <BreakdownCardGrid>
            <BreakdownCard
              icon={IconStar}
              color="var(--amber)"
              label="Playoff Outlook"
              description={playoffOutlookDesc}
              rows={[
                { label: "Likely In (60%+)", value: playoffOutlook.likely },
                { label: "Bubble (40-60%)", value: playoffOutlook.bubble },
                { label: "Outside (10-40%)", value: playoffOutlook.outside },
                { label: "Longshots (<10%)", value: playoffOutlook.longshot },
              ]}
            />
            <BreakdownCard
              icon={IconArrowUp}
              color="var(--mint)"
              label="Record Snapshot"
              description={recordSnapshotDesc}
              rows={[
                { label: "Winning Record", value: portfolio.winningLeagues },
                { label: ".500 Teams", value: portfolio.evenLeagues },
                { label: "Losing Record", value: portfolio.losingLeagues },
              ]}
            />
            <BreakdownCard
              icon={IconUsers}
              color="var(--rb)"
              label="Positional Depth"
              description={positionalDepthDesc}
              rows={positionalDepth.map((d) => ({ label: d.pos, value: d.tier }))}
            />
          </BreakdownCardGrid>
          <p className="hint" style={{ marginTop: 8 }}>
            Playoff % is a real estimate from your current standing, roster strength, and how far
            into the season you are — not a full schedule simulation. Positional Depth compares
            your own positions against each other (real trade value), not the wider league.
          </p>

          <div style={{ marginTop: 20 }}>
            <SectionHead level={3} title="League Breakdown" style={{ marginBottom: 8 }} />
            <div className="field" style={{ marginBottom: 12, alignItems: "center" }}>
              <button
                className={`chip-filter ${breakdownTierFilter === "ALL" ? "on" : ""}`}
                onClick={() => setBreakdownTierFilter("ALL")}
              >
                All <span className="portmeta">{leagueBreakdownRows.length}</span>
              </button>
              {PLAYOFF_TIERS.map((t) => (
                <button
                  key={t.key}
                  className={`chip-filter ${breakdownTierFilter === t.key ? "on" : ""}`}
                  onClick={() => setBreakdownTierFilter(t.key)}
                >
                  {t.label} <span className="portmeta">{breakdownTierCounts[t.key]}</span>
                </button>
              ))}
            </div>
            <DataTable>
              <TableHeaderRow>
                <span style={{ flex: 1, marginLeft: 34 }}>League</span>
                <span style={{ minWidth: 55 }}>Record</span>
                <span style={{ minWidth: 55 }}>FC Rank</span>
                <span style={{ minWidth: 70 }}>Playoff %</span>
                <span style={{ minWidth: 70, textAlign: "right" }}>Points For</span>
                <span style={{ minWidth: 70, textAlign: "right" }}>Max PF</span>
                <span style={{ minWidth: 70 }}>Standing</span>
              </TableHeaderRow>
              {(showAllBreakdown ? filteredBreakdownRows : filteredBreakdownRows.slice(0, 10)).map((row) => (
                <TableRow as="link" href={`/manager/${row.league.id}`} key={row.league.id}>
                  <LeagueAvatar league={row.league} />
                  <span className="tname" style={{ flex: 1 }}>{row.league.name}</span>
                  <span className="portmeta" style={{ minWidth: 55 }}>
                    {row.roster.wins}-{row.roster.losses}{row.roster.ties > 0 ? `-${row.roster.ties}` : ""}
                  </span>
                  <span className="portmeta" style={{ minWidth: 55 }}>
                    {row.fcRank != null ? `#${row.fcRank}` : "—"}
                  </span>
                  <span style={{ minWidth: 70 }}>
                    {row.playoffPct != null ? (
                      <Badge tone={tierTone(TIER_COLOR[playoffTier(row.playoffPct).key])}>{row.playoffPct}%</Badge>
                    ) : (
                      "—"
                    )}
                  </span>
                  <span className="portvalue" style={{ minWidth: 70, textAlign: "right" }}>
                    {row.roster.fpts != null ? row.roster.fpts.toFixed(1) : "—"}
                  </span>
                  <span className="portmeta" style={{ minWidth: 70, textAlign: "right" }}>
                    {row.roster.maxPtsFor != null ? row.roster.maxPtsFor.toFixed(1) : "—"}
                  </span>
                  <span className="portmeta" style={{ minWidth: 70 }}>
                    {row.standing != null ? `#${row.standing} of ${row.totalTeams}` : "—"}
                  </span>
                </TableRow>
              ))}
            </DataTable>
            {filteredBreakdownRows.length > 10 && (
              <button
                className="linklike"
                style={{ marginTop: 8, fontSize: 13 }}
                onClick={() => setShowAllBreakdown((v) => !v)}
              >
                {showAllBreakdown ? "Show fewer" : `Show all ${filteredBreakdownRows.length} leagues`}
              </button>
            )}
          </div>

          </>
          )}

          {showExposure && (
          <div style={{ marginTop: showOverview ? 20 : 0 }}>
            <SectionHead
              level={3}
              title="Player Exposure"
              right={
                <span style={{ display: "flex", gap: 4 }}>
                  <button
                    className={`chip-filter ${exposureView === "map" ? "on" : ""}`}
                    onClick={() => setExposureView("map")}
                  >
                    Map
                  </button>
                  <button
                    className={`chip-filter ${exposureView === "table" ? "on" : ""}`}
                    onClick={() => setExposureView("table")}
                  >
                    Table
                  </button>
                </span>
              }
              style={{ marginBottom: 8 }}
            />
            <div className="field" style={{ marginBottom: 12, alignItems: "center" }}>
              <input
                className="input"
                placeholder="Search players…"
                value={exposureQuery}
                onChange={(e) => setExposureQuery(e.target.value)}
                style={{ maxWidth: 220 }}
              />
              {exposure.bestBallLeagues > 0 && (
                <button
                  type="button"
                  className={`chip-filter ${exposureHideBB ? "on" : ""}`}
                  aria-pressed={exposureHideBB}
                  onClick={() => setExposureHideBB((v) => !v)}
                  title={exposureHideBB ? "Best ball leagues are left out of these counts — click to include them" : "Click to leave best ball leagues out"}
                >
                  {exposureHideBB ? `Best ball hidden (${exposure.bestBallLeagues})` : `Best ball included (${exposure.bestBallLeagues})`}
                </button>
              )}
              <button
                className={`chip-filter ${exposurePos === "ALL" ? "on" : ""}`}
                onClick={() => setExposurePos("ALL")}
              >
                All
              </button>
              {(["QB", "RB", "WR", "TE"] as const).map((pos) => (
                <button
                  key={pos}
                  className={`chip-filter ${exposurePos === pos ? "on" : ""}`}
                  onClick={() => setExposurePos(pos)}
                  style={exposurePos === pos ? { color: posChipStyle(pos).color } : undefined}
                >
                  {pos}
                </button>
              ))}
              <span className="portmeta" style={{ marginLeft: 4 }}>Status</span>
              {(["ALL", "INJURED", "Questionable", "Doubtful", "Out", "IR"] as const).map((s) => (
                <button
                  key={s}
                  className={`chip-filter ${exposureStatus === s ? "on" : ""}`}
                  onClick={() => setExposureStatus(s)}
                >
                  {s === "ALL" ? "All" : s === "INJURED" ? "Injured" : s}{" "}
                  <span className="portmeta">
                    {s === "ALL"
                      ? exposure.rows.length
                      : s === "INJURED"
                        ? exposureStatusCounts.injured
                        : exposureStatusCounts[s] ?? 0}
                  </span>
                </button>
              ))}
              <select
                className="select sm"
                value={exposureLevel}
                onChange={(e) => setExposureLevel(e.target.value as typeof exposureLevel)}
              >
                <option value="ALL">Any exposure</option>
                <option value="LOW">Low (&lt;20%)</option>
                <option value="HIGH">High (40%+)</option>
                <option value="OVER">Over (60%+)</option>
              </select>
            </div>

            {(() => {
              const row = exposurePicked ? exposure.rows.find((r) => r.playerId === exposurePicked) : null;
              return row ? (
                <PlayerLeaguesPanel playerId={row.playerId} name={row.name} pos={row.pos} team={row.team} leagues={row.leagueRefs} onClose={() => setExposurePicked(null)} />
              ) : null;
            })()}
            {exposureFiltered.length === 0 ? (
              <p className="hint">No players match these filters.</p>
            ) : exposureView === "table" ? (
              <DataTable>
                <TableHeaderRow>
                  <span style={{ flex: 1, marginLeft: 34 }}>Player</span>
                  <span style={{ minWidth: 60, textAlign: "right" }}>Value</span>
                  <span style={{ minWidth: 70, textAlign: "right" }}>Portfolio Value</span>
                  <span style={{ minWidth: 60, textAlign: "right" }}>Exposure</span>
                  <span style={{ minWidth: 60, textAlign: "right" }}>Leagues</span>
                </TableHeaderRow>
                {exposureFiltered.map((row) => (
                  <TableRow key={row.playerId} as="button" highlight={exposurePicked === row.playerId} onClick={() => setExposurePicked((p) => (p === row.playerId ? null : row.playerId))}>
                    <PlayerAvatar playerId={row.playerId} pos={row.pos} size={26} />
                    <span className="tname" style={{ flex: 1 }}>{row.name}</span>
                    <span className="portmeta" style={{ minWidth: 60, textAlign: "right" }}>
                      {Math.round(row.fantisValue)}
                    </span>
                    <span className="portvalue" style={{ minWidth: 70, textAlign: "right" }}>
                      {Math.round(row.fantisValue * row.count)}
                    </span>
                    <span className="portmeta" style={{ minWidth: 60, textAlign: "right" }}>
                      {Math.round((row.count / (exposure.totalLeagues || 1)) * 100)}%
                    </span>
                    <span className="portmeta" style={{ minWidth: 60, textAlign: "right" }}>
                      {row.count}/{exposure.totalLeagues}
                    </span>
                  </TableRow>
                ))}
              </DataTable>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 16 }}>
                {(["QB", "RB", "WR", "TE"] as const)
                  .filter((pos) => exposurePos === "ALL" || exposurePos === pos)
                  .map((pos) => {
                    const rows = exposureFiltered.filter((r) => r.pos === pos);
                    if (rows.length === 0) return null;
                    return (
                      <div key={pos}>
                        <p className="mgrstatlabel" style={{ marginBottom: 8 }}>
                          <span className="pos" style={posChipStyle(pos)}>{pos}</span>{" "}
                          <span className="portmeta">{rows.length}</span>
                        </p>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                          {rows.map((row) => {
                            const size = row.count >= 6 ? 56 : row.count >= 3 ? 46 : 36;
                            return (
                              <PlayerLeaguesHover key={row.playerId} name={row.name} leagues={row.leagueRefs}>
                              <button
                                type="button"
                                className={`plp-icon${exposurePicked === row.playerId ? " on" : ""}`}
                                onClick={() => setExposurePicked((p) => (p === row.playerId ? null : row.playerId))}
                                aria-pressed={exposurePicked === row.playerId}
                                aria-label={`${row.name} — ${row.count} of ${exposure.totalLeagues} leagues. Show his leagues`}
                                style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, width: 64 }}
                              >
                                <div style={{ position: "relative" }}>
                                  <PlayerAvatar playerId={row.playerId} pos={row.pos} size={size} />
                                  <span
                                    style={{
                                      position: "absolute",
                                      bottom: -4,
                                      right: -4,
                                      background: "var(--amber)",
                                      color: "var(--ink)",
                                      borderRadius: 999,
                                      fontSize: 10,
                                      fontWeight: 700,
                                      padding: "1px 5px",
                                      lineHeight: 1.4,
                                    }}
                                  >
                                    {row.count}
                                  </span>
                                </div>
                                <span
                                  className="portmeta"
                                  style={{ fontSize: 11, textAlign: "center", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", width: "100%" }}
                                >
                                  {row.name}
                                </span>
                              </button>
                              </PlayerLeaguesHover>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
          )}
        </section>
      )}

    </>
  );
}
