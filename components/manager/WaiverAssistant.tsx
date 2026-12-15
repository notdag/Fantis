"use client";

import WaiverBoard, { type BoardClaim } from "./WaiverBoard";
import { useWaiverStatus } from "@/lib/useWaiverStatus";
import WaiverPlan from "./WaiverPlan";
import { ScopeBanner, useSelectionScope } from "./SelectionScope";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { posChipStyle } from "@/lib/players";
import { useSeasonTotals } from "@/lib/useDropCandidates";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { getTrendingAdds, getTrendingDrops, type TrendingPlayer } from "@/lib/sleeper";
import { EMPTY_PREFS, loadPrefs, type PlayerPrefs } from "@/lib/playerPrefs";
import { classifyTransactions, type Claim } from "@/lib/inbox";
import { addDropFreeAgent, cancelWaiverClaim, claimWaiver, fetchLeagueTransactions } from "@/lib/sleeperWrite";
import { runBulk, bulkResultTone, type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { suggestBid, type FaabStats } from "@/lib/faabHistory";
import { irSlots } from "@/lib/bulkPlan";
import { PlayerAvatar } from "./Avatar";
import { IconSearch } from "./MgrIcons";
import { SectionHead } from "./PageHead";
import { DataTable, TableRow } from "./DataRow";
import { BidStepper, CardCheck, LeagueHead, PickerCard, PlayerCard, SwapArrow } from "./WaiverUi";
import { StatusCell } from "./BulkConfirm";
import ConnectWriteAccess from "./ConnectWriteAccess";
import BulkAdd from "./BulkAdd";
import WaiverDeadlines from "./WaiverDeadlines";
import { useRefreshLeagues } from "./useRefreshLeagues";
import type { LineupLeague } from "./LineupManager";
import type { PlayerMapEntry } from "@/lib/types";

export interface WaiverLeague {
  leagueId: string;
  leagueName: string;
  group: string | null;
  rosterId: number;
  players: string[];
  starters: string[];
  reserve: string[];
  // roster_positions.length — 0 means unknown (roster settings not synced),
  // treated as "not full" rather than guessed.
  rosterSize: number;
  rosterPositions?: string[]; // starting slots (used by the Best available board to judge real lineup upgrades)
  // Every real player rostered by ANY team in this league — a true
  // "is he actually available" check, not just "not on my roster."
  allRosteredPlayers: string[];
  waiverPosition: number | null;
  faabUsed: number | null;
  scoring?: unknown; // full scoring_settings (optional — falls back to Sleeper's PPR column)
}

export interface FaabLeague {
  leagueId: string;
  leagueName: string;
  budget: number;
  used: number;
  remaining: number;
}

const OFFENSE_POS = new Set(["QB", "RB", "WR", "TE"]);


export interface WaiverHistoryEntry {
  leagueName: string;
  waiverPosition: number | null;
  faabUsed: number | null;
}

export default function WaiverAssistant({
  leagues: allLeagues,
  multiAddLeagues: allMultiAddLeagues,
  faabLeagues: allFaabLeagues,
  waiverHistoryBySeason,
}: {
  leagues: WaiverLeague[];
  multiAddLeagues: LineupLeague[];
  faabLeagues: FaabLeague[];
  waiverHistoryBySeason?: Record<string, WaiverHistoryEntry[]>;
}) {
  const router = useRouter();

  // Real, owner-set league group labels (League Info tab) as a page-wide
  // filter — narrows every section below (trending's multi-add, FAAB
  // remaining, pending claims, single-player lookup) to one group at once,
  // since a 200+ league account is otherwise one long undifferentiated
  // list everywhere on this page.
  const [groupFilter, setGroupFilter] = useState<string | null>(null);

  // Deep link from a league's own Overview page ("Waiver search for this
  // league") — ?leagueId=X scopes the WHOLE page to just that one league,
  // a tighter, league-specific override of the group filter above (they're
  // never combined: a single-league focus wins outright since it's more
  // specific). Lets "I'm looking at League X, let me waiver someone in it"
  // skip re-finding League X in a 200+ league search box.
  const searchParams = useSearchParams();
  const soloLeagueId = searchParams.get("leagueId");

  // Tabs (2026-09) — this page had grown into one long stacked scroll
  // (trending, claims, mass add, single lookup, history all one under the
  // other); splitting it the same way Lineups already does cuts the
  // scrolling down to whichever tool you actually came for. Each tab stays
  // mounted (hidden, not unmounted) once visited, same as Lineups, so
  // in-progress state (search targets, bid edits, a scan already run)
  // survives switching tabs. A ?leagueId= deep link starts on Mass Add —
  // the actual "execute a waiver" tool — instead of the default landing tab.
  // "plan" (2026-10-13) = every league's claim worked out on one screen, placed with one confirm — the default landing tab.
  type WaiverTab = "plan" | "board" | "trending" | "claims" | "add" | "lookup" | "history";
  const [tab, setTab] = useState<WaiverTab>(soloLeagueId ? "add" : "plan");
  // "Claim" on Best available hands that league's pick + drop to the Waiver plan (which places it after its live checks).
  const [boardClaim, setBoardClaim] = useState<(BoardClaim & { seq: number }) | null>(null);
  const [visited, setVisited] = useState<Set<WaiverTab>>(new Set<WaiverTab>([soloLeagueId ? "add" : "plan"]));
  const go = (t: WaiverTab) => {
    setTab(t);
    setVisited((prev) => (prev.has(t) ? prev : new Set(prev).add(t)));
  };
  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const lg of allLeagues) if (lg.group && lg.group.trim()) set.add(lg.group.trim());
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allLeagues]);
  // "Waivers for these" from the League Manager narrows the page to the selected leagues (a single-league link still wins).
  const scope = useSelectionScope();
  const leagues = useMemo(() => {
    if (soloLeagueId) return allLeagues.filter((lg) => lg.leagueId === soloLeagueId);
    const base = scope.on ? allLeagues.filter((lg) => scope.selection.has(lg.leagueId)) : allLeagues;
    return groupFilter ? base.filter((lg) => lg.group?.trim() === groupFilter) : base;
  }, [allLeagues, groupFilter, soloLeagueId, scope.on, scope.selection]);
  const groupLeagueIds = useMemo(() => new Set(leagues.map((l) => l.leagueId)), [leagues]);
  const multiAddLeagues = useMemo(
    () => (soloLeagueId || groupFilter || scope.on ? allMultiAddLeagues.filter((l) => groupLeagueIds.has(l.league.id)) : allMultiAddLeagues),
    [allMultiAddLeagues, groupFilter, soloLeagueId, groupLeagueIds, scope.on]
  );
  const faabLeagues = useMemo(
    () => (soloLeagueId || groupFilter || scope.on ? allFaabLeagues.filter((l) => groupLeagueIds.has(l.leagueId)) : allFaabLeagues),
    [allFaabLeagues, groupFilter, soloLeagueId, groupLeagueIds, scope.on]
  );
  const [syncingHistory, setSyncingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const syncWaiverHistory = async () => {
    if (syncingHistory) return;
    setSyncingHistory(true);
    setHistoryError("");
    try {
      const res = await fetch("/api/manager/waiver-history/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setHistoryError(body.error || "Couldn't sync waiver history.");
        return;
      }
      router.refresh();
    } catch {
      setHistoryError("Couldn't reach the server.");
    } finally {
      setSyncingHistory(false);
    }
  };
  const { pmap, loading: pmapLoading, error: pmapError, retry: retryPmap } = usePlayerMap();

  // Sleeper's own real "who's moving right now" — platform-wide, not scoped
  // to your leagues, so this is informational (who to look for), not a
  // per-league availability check. That's what the search box + multi-add
  // board below are for.
  const [trendingAdds, setTrendingAdds] = useState<TrendingPlayer[] | null>(null);
  const [trendingDrops, setTrendingDrops] = useState<TrendingPlayer[] | null>(null);
  useEffect(() => {
    getTrendingAdds(24, 5).then(setTrendingAdds).catch(() => setTrendingAdds([]));
    getTrendingDrops(24, 5).then(setTrendingDrops).catch(() => setTrendingDrops([]));
  }, []);

  const [multiAddToken, setMultiAddToken] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<PlayerPrefs>(EMPTY_PREFS);
  useEffect(() => {
    let cancelled = false;
    loadPrefs()
      .then((p) => { if (!cancelled) setPrefs(p); })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Real past winning bids for this account's leagues — same source the
  // multi-add board uses, so the single-player lookup's suggested bid is
  // never a blind guess either.
  const [faabStats, setFaabStats] = useState<FaabStats | null>(null);
  useEffect(() => {
    fetch("/api/manager/faab-suggest")
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { stats?: FaabStats } | null) => setFaabStats(body?.stats ?? null))
      .catch(() => setFaabStats(null));
  }, []);

  // Real pending waiver claims across every league — same underlying
  // parser as the Trades & Claims inbox (lib/inbox.ts's classifyTransactions,
  // reads Sleeper's private per-league transaction feed), just claims only
  // (no trades) and using the write-access token already connected above
  // for the multi-add board, so there's no second "connect" step. Nothing
  // is checked in the background — scan when you want a fresh look, same
  // as the inbox.
  const [claims, setClaims] = useState<Claim[]>([]);
  const [claimsScanned, setClaimsScanned] = useState(false);
  const [claimsScanning, setClaimsScanning] = useState(false);
  const [claimsProgress, setClaimsProgress] = useState({ done: 0, failed: 0 });
  const [claimsErrors, setClaimsErrors] = useState<string[]>([]);
  const claimsAbort = useRef({ aborted: false });
  const [claimSelected, setClaimSelected] = useState<Set<string>>(new Set());
  const [claimStatus, setClaimStatus] = useState<Record<string, TaskStatus>>({});
  const [cancelling, setCancelling] = useState(false);
  const [cancelSummary, setCancelSummary] = useState("");
  const cancelAbort = useRef({ aborted: false });
  const refreshLeagues = useRefreshLeagues();

  const scanClaims = async () => {
    if (!multiAddToken) return;
    setClaimsScanning(true);
    setClaimsScanned(false);
    setClaims([]);
    setClaimsErrors([]);
    setClaimsProgress({ done: 0, failed: 0 });
    setClaimSelected(new Set());
    setClaimStatus({});
    setCancelSummary("");
    claimsAbort.current = { aborted: false };
    const acc: Claim[] = [];
    const tasks: BulkTask[] = multiAddLeagues
      .filter((l) => l.roster)
      .map((l) => ({
        key: l.league.id,
        run: async () => {
          const raw = await fetchLeagueTransactions(multiAddToken, { leagueId: l.league.id, rosterId: l.roster!.rosterId });
          const { claims: c } = classifyTransactions(l.league.id, l.roster!.rosterId, raw);
          acc.push(...c);
        },
      }));
    const result = await runBulk(tasks, {
      concurrency: 5,
      gapMs: 50,
      signal: claimsAbort.current,
      onStatus: (key, s) => {
        if (s.kind === "done") {
          setClaimsProgress((p) => ({ ...p, done: p.done + 1 }));
          setClaims([...acc]);
        } else if (s.kind === "failed") {
          setClaimsProgress((p) => ({ done: p.done + 1, failed: p.failed + 1 }));
          const name = multiAddLeagues.find((l) => l.league.id === key)?.league.name ?? key;
          setClaimsErrors((prev) => (prev.length < 20 ? [...prev, `${name}: ${s.message}`] : prev));
        }
      },
    });
    setClaims([...acc]);
    setClaimsScanning(false);
    setClaimsScanned(true);
    if (result.stoppedForAuth) setClaimsErrors((p) => ["Stopped early — Sleeper rejected the login token; reconnect above.", ...p]);
  };

  const openClaims = claims.filter((c) => claimStatus[c.key]?.kind !== "done");
  const selectedClaims = openClaims.filter((c) => claimSelected.has(c.key));
  const claimLeagueName = (id: string) => multiAddLeagues.find((l) => l.league.id === id)?.league.name ?? id;
  // Grouped for the single-player lookup below — so a league already
  // waiting on other real claims is visible right where you're deciding
  // whether to add another one there, not just in the section above.
  const claimsByLeague = useMemo(() => {
    const m = new Map<string, Claim[]>();
    for (const c of openClaims) {
      const arr = m.get(c.leagueId);
      if (arr) arr.push(c);
      else m.set(c.leagueId, [c]);
    }
    return m;
  }, [openClaims]);
  // Which leagues' pending-claim detail is expanded in the single-player
  // lookup table below — click the count to see the real add/drop/bid list
  // instead of a truncated tooltip.
  const [expandedClaimLeagues, setExpandedClaimLeagues] = useState<Set<string>>(new Set());
  const toggleClaimsExpanded = (leagueId: string) =>
    setExpandedClaimLeagues((prev) => {
      const next = new Set(prev);
      if (next.has(leagueId)) next.delete(leagueId);
      else next.add(leagueId);
      return next;
    });
  // Same pattern for "show roster" — real starters/bench/IR for that
  // league, useful even (especially) when there's an open slot and no
  // drop dropdown to look at.
  const [expandedRosterLeagues, setExpandedRosterLeagues] = useState<Set<string>>(new Set());
  const toggleRosterExpanded = (leagueId: string) =>
    setExpandedRosterLeagues((prev) => {
      const next = new Set(prev);
      if (next.has(leagueId)) next.delete(leagueId);
      else next.add(leagueId);
      return next;
    });
  const toggleClaim = (key: string) =>
    setClaimSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const cancelSelectedClaims = async () => {
    if (!multiAddToken || cancelling) return;
    const list = selectedClaims;
    if (list.length === 0) return;
    setCancelling(true);
    setCancelSummary("");
    cancelAbort.current = { aborted: false };
    const doneLeagues: string[] = [];
    const tasks: BulkTask[] = list.map((c) => ({
      key: c.key,
      run: async () => {
        await cancelWaiverClaim(multiAddToken, { leagueId: c.leagueId, transactionId: c.transactionId, leg: c.leg });
        doneLeagues.push(c.leagueId);
      },
    }));
    const result = await runBulk(tasks, {
      concurrency: 3,
      signal: cancelAbort.current,
      onStatus: (key, s) => setClaimStatus((prev) => ({ ...prev, [key]: s })),
    });
    setCancelling(false);
    setClaimSelected(new Set());
    const refreshed = result.done > 0 ? await refreshLeagues(doneLeagues) : null;
    setCancelSummary(
      `Cancelled ${result.done}${result.failed ? `, ${result.failed} failed` : ""}.${
        result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : ""
      }${refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : ""}`
    );
  };

  const seasonTotals = useSeasonTotals();

  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [bidOverride, setBidOverride] = useState<Record<string, number>>({});
  const [dropOverride, setDropOverride] = useState<Record<string, string | null>>({});
  const [execStatus, setExecStatus] = useState<Record<string, TaskStatus>>({});
  const [executing, setExecuting] = useState(false);
  const [execSummary, setExecSummary] = useState("");
  const [execSummaryColor, setExecSummaryColor] = useState("var(--bone)");
  const execAbort = useRef({ aborted: false });
  const multiAddSettingsByLeague = useMemo(() => new Map(multiAddLeagues.map((l) => [l.league.id, l.league.settings])), [multiAddLeagues]);
  // Free agent vs waiver claim per league (live recent drops vs each league's waiver window) — shown on the Waiver plan and Best available.
  const waiverLeagueIds = useMemo(() => leagues.map((l) => l.leagueId), [leagues]);
  const { statusOf: waiverOf } = useWaiverStatus(waiverLeagueIds, (id) => {
    const st = multiAddSettingsByLeague.get(id);
    const inner = st && typeof st === "object" ? (st as Record<string, unknown>).settings : null;
    const v = inner && typeof inner === "object" ? (inner as Record<string, unknown>).waiver_clear_days : null;
    return typeof v === "number" ? v : null;
  }, (id) => multiAddSettingsByLeague.get(id));

  const searchResults = useMemo(() => {
    if (!pmap) return [];
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const matches: [string, PlayerMapEntry][] = [];
    for (const [id, p] of Object.entries(pmap)) {
      if (OFFENSE_POS.has(p.p) && p.n.toLowerCase().includes(q)) matches.push([id, p]);
    }
    matches.sort((a, b) => a[1].n.localeCompare(b[1].n));
    return matches.slice(0, 20);
  }, [pmap, query]);

  const selectedSeasonPts = selectedId ? seasonTotals?.[selectedId]?.pts ?? null : null;
  const remainingByLeague = useMemo(() => new Map(faabLeagues.map((l) => [l.leagueId, l.remaining])), [faabLeagues]);
  // Full roster lookup (starters/bench/reserve) for the "show roster"
  // toggle — separate from candidateLeagues, which only carries what the
  // add/drop flow itself needs.
  const leagueById = useMemo(() => new Map(leagues.map((lg) => [lg.leagueId, lg])), [leagues]);

  const candidateLeagues = useMemo(() => {
    if (!selectedId) return [];
    return leagues
      .filter((lg) => !lg.players.includes(selectedId))
      .map((lg) => {
        const settings = multiAddSettingsByLeague.get(lg.leagueId);
        const inner = settings && typeof settings === "object" ? (settings as Record<string, unknown>).settings : undefined;
        const s = inner && typeof inner === "object" ? (inner as Record<string, unknown>) : {};
        const faab = s.waiver_type === 2;
        const bidMin = typeof s.waiver_bid_min === "number" ? s.waiver_bid_min : 0;
        const pos = pmap?.[selectedId]?.p ?? "";
        const bid = Math.max(bidMin, suggestBid(faabStats, lg.leagueId, pos, bidMin, bidMin).bid);

        // Real roster math, same rule buildAddPlan uses elsewhere: only
        // propose a drop when the active roster (reserve/IR excluded) is
        // actually at its limit. rosterSize === 0 means roster settings
        // weren't synced — treated as "not full" rather than guessed.
        const active = lg.players.length - lg.reserve.length;
        const full = lg.rosterSize > 0 && active >= lg.rosterSize;
        // Every real rostered player is a choosable drop EXCEPT IR/reserve
        // (dropping one wouldn't free an active slot anyway, so offering it
        // would be misleading, not just unsafe) — a manual, per-league
        // override the owner explicitly asked to see more of. Bench players
        // sort first (weakest real season points first, so the safest pick
        // stays the default at index 0); starters are still offered, just
        // ranked after the bench and labelled, since dropping one is a
        // bigger call the owner should make deliberately, not by accident.
        const dropCandidates = lg.players
          .filter((id) => id !== selectedId && !lg.reserve.includes(id))
          .map((id) => ({
            playerId: id,
            value: seasonTotals?.[id]?.pts ?? null,
            isStarter: lg.starters.includes(id),
          }))
          .sort((a, b) => Number(a.isStarter) - Number(b.isStarter) || (a.value ?? Infinity) - (b.value ?? Infinity));

        // Real IR capacity, same reserve_slots read every IR planner
        // (buildIrPlan/buildActivateIrPlan) already uses — shown inline so
        // "is IR full in this league" doesn't require opening the roster
        // toggle. 0 total means roster settings weren't synced, same
        // "unknown, don't guess" treatment as rosterSize above.
        const irTotal = irSlots(settings);
        const irTaken = lg.reserve.length;

        return {
          leagueId: lg.leagueId,
          leagueName: lg.leagueName,
          rosterId: lg.rosterId,
          full,
          dropCandidates,
          irTotal,
          irTaken,
          // Real league-wide check, not just "not on my roster" — every
          // other team's roster in this league is real data now too (see
          // LeagueRoster in prisma/schema.prisma), so this is honest about
          // whether a claim could actually go through.
          takenByOther: lg.allRosteredPlayers.includes(selectedId),
          faab,
          bidMin,
          budgetLeft: faab ? remainingByLeague.get(lg.leagueId) ?? null : null,
          bid,
        };
      });
  }, [leagues, selectedId, seasonTotals, multiAddSettingsByLeague, faabStats, pmap, remainingByLeague]);

  // Reset selection to "every league where he's a true free agent" whenever
  // the target player changes — leagues where another team already has him
  // start unchecked (and disabled below), since sending those would be a
  // claim that can't go through.
  useEffect(() => {
    if (!selectedId) {
      setCheckedIds(new Set());
      setDropOverride({});
      return;
    }
    const ids = leagues
      .filter((lg) => !lg.players.includes(selectedId) && !lg.allRosteredPlayers.includes(selectedId))
      .map((lg) => lg.leagueId);
    setCheckedIds(new Set(ids));
    setDropOverride({});
    setExecStatus({});
    setExecSummary("");
  }, [selectedId, leagues]);

  const toggle = (leagueId: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(leagueId)) next.delete(leagueId);
      else next.add(leagueId);
      return next;
    });
  };

  const dropFor = (c: (typeof candidateLeagues)[number]): string | null =>
    c.leagueId in dropOverride ? dropOverride[c.leagueId] : c.dropCandidates[0]?.playerId ?? null;
  // A full roster with nobody eligible to drop can't be run; an open-slot
  // league never needs a drop at all.
  const runnable = (c: (typeof candidateLeagues)[number]) => !c.full || !!dropFor(c);

  const bidFor = (c: (typeof candidateLeagues)[number]) => {
    const raw = c.leagueId in bidOverride ? bidOverride[c.leagueId] : c.bid;
    const capped = c.budgetLeft != null ? Math.min(raw, c.budgetLeft) : raw;
    return Math.max(c.bidMin, Math.trunc(capped));
  };

  // Leagues where another team has him can't be claimed — listed last and folded away by default.
  const [showTaken, setShowTaken] = useState(false);
  const takenCount = candidateLeagues.filter((c) => c.takenByOther).length;
  const selectedCount = candidateLeagues.filter((c) => checkedIds.has(c.leagueId) && !c.takenByOther && runnable(c)).length;

  const runAdd = async () => {
    if (!multiAddToken || executing || selectedCount === 0 || !selectedId) return;
    setExecuting(true);
    setExecSummary("");
    execAbort.current = { aborted: false };
    const targets = candidateLeagues.filter((c) => checkedIds.has(c.leagueId) && !c.takenByOther && runnable(c));
    const doneLeagues: string[] = [];
    const tasks: BulkTask[] = targets.map((c) => ({
      key: c.leagueId,
      run: async () => {
        const drop = c.full ? dropFor(c) ?? undefined : undefined;
        try {
          await addDropFreeAgent(multiAddToken, { leagueId: c.leagueId, rosterId: c.rosterId, addPlayerId: selectedId, dropPlayerId: drop });
          doneLeagues.push(c.leagueId);
          return drop ? `added, dropped ${pmap?.[drop]?.n ?? drop}` : "added";
        } catch (e) {
          // A player still on waivers can't be a straight add — Sleeper says
          // so in its error text; fall back to a real waiver claim instead.
          if (e instanceof Error && /waiver/i.test(e.message)) {
            const bid = bidFor(c);
            await claimWaiver(multiAddToken, { leagueId: c.leagueId, rosterId: c.rosterId, addPlayerId: selectedId, dropPlayerId: drop, bid });
            doneLeagues.push(c.leagueId);
            return `waiver claim${c.faab ? ` $${bid}` : ""}`;
          }
          throw e;
        }
      },
    }));
    const result = await runBulk(tasks, {
      concurrency: 3,
      signal: execAbort.current,
      onStatus: (key, s) => setExecStatus((prev) => ({ ...prev, [key]: s })),
    });
    setExecuting(false);
    const refreshed = result.done > 0 ? await refreshLeagues(doneLeagues) : null;
    const tone = bulkResultTone(result);
    setExecSummaryColor(tone.color);
    setExecSummary(
      `${tone.prefix}${result.done} sent${result.failed ? `, ${result.failed} failed` : ""}.${
        result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : ""
      }${refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : ""}`
    );
  };

  return (
    <>
      <section className="sec" style={{ paddingBottom: 0 }}>
        {/* One compact row: league groups on the left, the Sleeper connection on the right — the tools start right below
            (owner, 2026-10: "get to the waivers easier without scrolling"). */}
        <div className="wa-top">
          {!soloLeagueId && groups.length > 0 ? (
            <div className="field" style={{ margin: 0, gap: 8 }}>
              <button className={`chip-filter ${groupFilter === null ? "on" : ""}`} onClick={() => setGroupFilter(null)}>
                All leagues
              </button>
              {groups.map((g) => (
                <button
                  key={g}
                  className={`chip-filter ${groupFilter === g ? "on" : ""}`}
                  onClick={() => setGroupFilter((cur) => (cur === g ? null : g))}
                >
                  {g}
                </button>
              ))}
            </div>
          ) : (
            <span />
          )}
          <ConnectWriteAccess onTokenReady={setMultiAddToken} compact />
        </div>

        {soloLeagueId && (
          <p className="hint" style={{ margin: "0 0 12px", color: "var(--amber)" }}>
            Showing only {leagues[0]?.leagueName ?? "this league"} (from its Overview page).{" "}
            <button type="button" className="link" onClick={() => router.push("/manager/waiver")}>
              View every league
            </button>
          </p>
        )}

        {!soloLeagueId && scope.on && <ScopeBanner shown={new Set(leagues.map((l) => l.leagueId)).size} total={allLeagues.length} kind={scope.kind} playoff={scope.playoff} />}
      </section>

      <WaiverDeadlines
        leagues={multiAddLeagues.map((l) => ({ leagueId: l.league.id, leagueName: l.league.name, settings: l.league.settings }))}
        faabRemaining={remainingByLeague}
        claimsByLeague={claimsByLeague}
        claimsScanned={claimsScanned}
        scanning={claimsScanning}
        canScan={!!multiAddToken}
        onScan={() => void scanClaims()}
      />

      <section className="sec" style={{ paddingBottom: 0 }}>
        <div className="field" style={{ marginBottom: 0 }}>
          <button className={`chip-filter ${tab === "plan" ? "on" : ""}`} onClick={() => go("plan")}>
            Waiver plan
          </button>
          <button className={`chip-filter ${tab === "board" ? "on" : ""}`} onClick={() => go("board")}>
            Best available
          </button>
          <button className={`chip-filter ${tab === "trending" ? "on" : ""}`} onClick={() => go("trending")}>
            Trending
          </button>
          <button className={`chip-filter ${tab === "claims" ? "on" : ""}`} onClick={() => go("claims")}>
            Pending claims{claimsScanned && openClaims.length > 0 ? ` (${openClaims.length})` : ""}
          </button>
          <button className={`chip-filter ${tab === "add" ? "on" : ""}`} onClick={() => go("add")}>
            Mass add
          </button>
          <button className={`chip-filter ${tab === "lookup" ? "on" : ""}`} onClick={() => go("lookup")}>
            Single lookup
          </button>
          <button className={`chip-filter ${tab === "history" ? "on" : ""}`} onClick={() => go("history")}>
            History
          </button>
        </div>
      </section>

      {visited.has("plan") && (
        <div hidden={tab !== "plan"}>
          <WaiverPlan
            leagues={leagues}
            faab={faabLeagues}
            settingsBy={multiAddSettingsByLeague}
            pmap={pmap}
            faabStats={faabStats}
            token={multiAddToken}
            claimsByLeague={claimsByLeague}
            claimsScanned={claimsScanned}
            claimsScanning={claimsScanning}
            onScanClaims={() => void scanClaims()}
            priority={prefs.priority}
            onDone={() => void scanClaims()}
            preset={boardClaim}
            waiverOf={waiverOf}
          />
        </div>
      )}
      {visited.has("board") && (
        <div hidden={tab !== "board"}>
          <WaiverBoard
            leagues={leagues}
            faab={faabLeagues}
            pmap={pmap}
            waiverOf={waiverOf}
            onClaim={(c) => {
              setBoardClaim((p) => ({ ...c, seq: (p?.seq ?? 0) + 1 }));
              go("plan");
            }}
          />
        </div>
      )}

      {visited.has("claims") && (
      <div hidden={tab !== "claims"}>
      <section className="sec">
        <SectionHead
          title="Pending waiver claims"
          right={claimsScanned ? `${openClaims.length} pending` : undefined}
        />
        <p className="hint" style={{ margin: "0 0 12px" }}>
          Every real waiver claim you&rsquo;ve submitted that Sleeper hasn&rsquo;t resolved yet, across
          every league — same real data the Trades &amp; Claims inbox reads, just scoped to claims and
          using the write access connected above. Nothing is checked in the background — scan for a
          fresh look.
        </p>
        <div className="field" style={{ marginBottom: 8, alignItems: "center" }}>
          {claimsScanning ? (
            <button className="btn ghost" onClick={() => (claimsAbort.current.aborted = true)}>Abort scan</button>
          ) : (
            <button className="btn" disabled={!multiAddToken || multiAddLeagues.length === 0} onClick={scanClaims}>
              {claimsScanned ? "Rescan" : `Scan ${multiAddLeagues.length} leagues`}
            </button>
          )}
          {claimsScanned && (
            <span className="portmeta">{claimsProgress.done}/{multiAddLeagues.length} leagues checked{claimsProgress.failed ? `, ${claimsProgress.failed} failed` : ""}</span>
          )}
        </div>
        {!multiAddToken && <p className="hint" style={{ color: "var(--red)" }}>Connect write access above first.</p>}
        {claimsErrors.length > 0 && (
          <div className="err">
            {claimsErrors.slice(0, 5).map((e, i) => <div key={i}>{e}</div>)}
            {claimsErrors.length > 5 && <div>…and {claimsErrors.length - 5} more league errors</div>}
          </div>
        )}
        {cancelSummary && <p className="hint" style={{ color: "var(--bone)" }}>{cancelSummary}</p>}
        {!claimsScanned && !claimsScanning && <p className="hint">Run a scan to load your pending claims.</p>}
        {claimsScanned && openClaims.length === 0 && <p className="hint">No pending waiver claims right now.</p>}
        {claimsScanned && openClaims.length > 0 && (
          <>
            <div className="field" style={{ marginBottom: 8 }}>
              <button
                className="btn ghost sm"
                disabled={!multiAddToken || cancelling || selectedClaims.length === 0}
                onClick={() => void cancelSelectedClaims()}
              >
                {cancelling ? "Cancelling…" : `Cancel selected (${selectedClaims.length})`}
              </button>
            </div>
            <div className="wpc-list">
              {openClaims.map((c) => {
                const on = claimSelected.has(c.key);
                return (
                  <article key={c.key} className={`wpc${on ? " on" : ""}`}>
                    <CardCheck on={on} disabled={cancelling} onToggle={() => toggleClaim(c.key)} label={`Select claim in ${claimLeagueName(c.leagueId)}`} />
                    <LeagueHead
                      name={claimLeagueName(c.leagueId)}
                      href={`/manager/${c.leagueId}/team`}
                      tags={[{ text: `Sleeper: ${c.status}`, tone: "pend" as const, title: "Sleeper's raw status" }]}
                    />
                    <div className="wpc-swap">
                      <PlayerCard id={c.addId ?? null} pmap={pmap} verb="Add" variant="add" title="Unknown player" />
                      <SwapArrow />
                      {c.dropId ? (
                        <PlayerCard id={c.dropId} pmap={pmap} verb="Drop" variant="drop" />
                      ) : (
                        <PlayerCard id={null} pmap={pmap} verb="No drop" variant="open" title="No drop" sub="uses an open spot" />
                      )}
                    </div>
                    <div className="wpc-side">
                      <div className="wpc-bidshow">
                        <b>{c.bid != null ? `$${c.bid}` : "—"}</b>
                        <small>bid</small>
                      </div>
                    </div>
                    {claimStatus[c.key] && (
                      <div className="wpc-foot">
                        <span className="wpc-status"><StatusCell status={claimStatus[c.key]} /></span>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </>
        )}
      </section>
      </div>
      )}

      {visited.has("trending") && (
      <div hidden={tab !== "trending"}>
      <section className="sec">
        <SectionHead title="Hottest adds &amp; drops" right="last 24h across Sleeper" />
        <p className="hint" style={{ margin: "0 0 12px" }}>
          Sleeper&rsquo;s own real trending list, platform-wide — not scoped to your leagues, so
          it&rsquo;s who to look for, not a guarantee he&rsquo;s actually available in yours. Search him
          below to check.
        </p>
        <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 260px", minWidth: 240 }}>
            <p className="portmeta" style={{ color: "var(--mint)", fontWeight: 600, margin: "0 0 6px" }}>Most added</p>
            {trendingAdds === null ? (
              <p className="hint">Loading…</p>
            ) : trendingAdds.length === 0 ? (
              <p className="hint">Couldn&rsquo;t load trending adds.</p>
            ) : (
              <div className="wpc-tlist">
                {trendingAdds.map((t, i) => {
                  const p = pmap?.[t.player_id];
                  const inner = (
                    <>
                      <span className="wpc-tnum">{i + 1}</span>
                      <PlayerAvatar playerId={t.player_id} pos={p?.p} size={32} />
                      <span className="wpc-menutxt">
                        <b>{p?.n ?? t.player_id}</b>
                        <small>{p?.p && <i className="pos" style={posChipStyle(p.p)}>{p.p}</i>} {p?.t ?? ""}{p?.inj ? <em> · {p.inj}</em> : null}</small>
                      </span>
                      <span className="wpc-tcount">{t.count >= 1000 ? `${Math.round(t.count / 100) / 10}k` : t.count}</span>
                    </>
                  );
                  return (
                    <button
                      key={t.player_id}
                      type="button"
                      title="Look him up in your leagues"
                      onClick={() => {
                        setSelectedId(t.player_id);
                        setQuery(p?.n ?? t.player_id);
                        go("lookup");
                      }}
                    >
                      {inner}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div style={{ flex: "1 1 260px", minWidth: 240 }}>
            <p className="portmeta" style={{ color: "var(--red)", fontWeight: 600, margin: "0 0 6px" }}>Most dropped</p>
            {trendingDrops === null ? (
              <p className="hint">Loading…</p>
            ) : trendingDrops.length === 0 ? (
              <p className="hint">Couldn&rsquo;t load trending drops.</p>
            ) : (
              <div className="wpc-tlist">
                {trendingDrops.map((t, i) => {
                  const p = pmap?.[t.player_id];
                  const inner = (
                    <>
                      <span className="wpc-tnum">{i + 1}</span>
                      <PlayerAvatar playerId={t.player_id} pos={p?.p} size={32} />
                      <span className="wpc-menutxt">
                        <b>{p?.n ?? t.player_id}</b>
                        <small>{p?.p && <i className="pos" style={posChipStyle(p.p)}>{p.p}</i>} {p?.t ?? ""}{p?.inj ? <em> · {p.inj}</em> : null}</small>
                      </span>
                      <span className="wpc-tcount">{t.count >= 1000 ? `${Math.round(t.count / 100) / 10}k` : t.count}</span>
                    </>
                  );
                  return <div key={t.player_id}>{inner}</div>;
                })}
              </div>
            )}
          </div>
        </div>
      </section>
      </div>
      )}

      {visited.has("add") && (
      <div hidden={tab !== "add"}>
      <section className="sec">
        <SectionHead
          title="Add several players at once"
          right={`${multiAddLeagues.length} league${multiAddLeagues.length === 1 ? "" : "s"}`}
        />
        {!claimsScanned ? (
          <p className="hint" style={{ margin: "0 0 10px" }}>
            Rows below won&rsquo;t show real pending claims until you scan for them —{" "}
            <button type="button" className="link" onClick={() => void scanClaims()} disabled={claimsScanning || !multiAddToken}>
              {claimsScanning ? "scanning…" : "scan now"}
            </button>
            , or switch to the Pending claims tab.
          </p>
        ) : openClaims.length > 0 ? (
          <p className="hint" style={{ margin: "0 0 10px" }}>
            {openClaims.length} real pending claim{openClaims.length === 1 ? "" : "s"} already in flight — shown per
            row below.{" "}
            <button type="button" className="link" onClick={() => void scanClaims()} disabled={claimsScanning}>
              Rescan
            </button>
          </p>
        ) : null}
        <BulkAdd leagues={multiAddLeagues} pmap={pmap} token={multiAddToken} prefs={prefs} claimsByLeague={claimsByLeague} />
      </section>
      </div>
      )}

      {visited.has("lookup") && (
      <div hidden={tab !== "lookup"}>
      <section className="sec" style={{ paddingBottom: 0 }}>
        <SectionHead title="Single-player lookup" right="adds or claims him directly, no trip to Sleeper" />
        <div className="field" style={{ maxWidth: 360, marginTop: 4 }}>
          <input
            className="input"
            placeholder="Search a player to add…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedId(null);
            }}
          />
        </div>

        {!selectedId && query.trim().length >= 2 && pmapError && (
          <p className="hint" style={{ marginTop: 8 }}>
            Couldn&rsquo;t load player data.{" "}
            <button type="button" className="link" onClick={retryPmap}>
              Retry
            </button>
          </p>
        )}
        {!selectedId && query.trim().length >= 2 && pmapLoading && !pmapError && (
          <p className="hint" style={{ marginTop: 8 }}>Loading real player data…</p>
        )}
        {!selectedId && !pmapLoading && !pmapError && searchResults.length > 0 && (
          <div style={{ marginTop: 8, maxWidth: 400 }}>
            <div className="wpc-allopts one">
              {searchResults.map(([id, p]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setSelectedId(id);
                    setQuery(p.n);
                  }}
                >
                  <PlayerAvatar playerId={id} pos={p.p} size={32} />
                  <span className="wpc-menutxt">
                    <b>{p.n}</b>
                    <small><i className="pos" style={posChipStyle(p.p)}>{p.p}</i> {p.t}{p.inj ? <em> · {p.inj}</em> : null}</small>
                  </span>
                  <span className="wpc-plus" aria-hidden>›</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {!selectedId && !pmapLoading && !pmapError && query.trim().length >= 2 && searchResults.length === 0 && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 6,
              padding: "24px 16px",
              marginTop: 8,
              maxWidth: 400,
              border: "1px solid var(--line)",
              borderRadius: 8,
            }}
          >
            <IconSearch width={20} height={20} style={{ color: "var(--dim)" }} />
            <span style={{ color: "var(--bone)", fontSize: 13, fontWeight: 600 }}>No players found</span>
            <span className="hint" style={{ margin: 0 }}>Try a different spelling.</span>
          </div>
        )}
      </section>

      {selectedId && (
        <section className="sec">
          <SectionHead
            title={
              <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <PlayerAvatar playerId={selectedId} pos={pmap?.[selectedId]?.p} size={40} />
                <span>
                  <span style={{ display: "block" }}>{pmap?.[selectedId]?.n ?? selectedId}</span>
                  <span className="portmeta">
                    {selectedSeasonPts != null ? `${Math.round(selectedSeasonPts)} proj season pts` : "no season projection"}
                  </span>
                </span>
              </span>
            }
            right={`${candidateLeagues.filter((c) => !c.takenByOther).length} of ${candidateLeagues.length} league${candidateLeagues.length === 1 ? "" : "s"} without him actually available`}
          />

          {!multiAddToken && (
            <p className="hint" style={{ color: "var(--dim)" }}>
              ○ Connect Sleeper write access above to add or claim directly.
            </p>
          )}

          {candidateLeagues.length === 0 ? (
            <p className="hint">Every league already has this player on your roster.</p>
          ) : (
            <>
              {takenCount > 0 && (
                <button type="button" className="wpc-showtaken" onClick={() => setShowTaken((v) => !v)} aria-expanded={showTaken}>
                  {showTaken ? "Hide" : "Show"} the {takenCount} league{takenCount === 1 ? "" : "s"} where another team has him
                </button>
              )}
              <div className="wpc-list">
                {candidateLeagues
                  .filter((c) => showTaken || !c.takenByOther)
                  .sort((a, b) => Number(a.takenByOther) - Number(b.takenByOther))
                  .map((c) => {
                  const { leagueId, leagueName, full, dropCandidates, takenByOther, faab, budgetLeft, irTotal, irTaken } = c;
                  const chosenDropId = full ? dropFor(c) : null;
                  const dropVal = chosenDropId ? seasonTotals?.[chosenDropId]?.pts ?? null : null;
                  const diff = selectedSeasonPts != null && dropVal != null ? selectedSeasonPts - dropVal : null;
                  const status = execStatus[leagueId];
                  const done = status?.kind === "done";
                  const noBench = full && dropCandidates.length === 0;
                  const leagueClaims = claimsByLeague.get(leagueId) ?? [];
                  const claimsOpen = expandedClaimLeagues.has(leagueId);
                  const lg = leagueById.get(leagueId);
                  const rosterOpen = expandedRosterLeagues.has(leagueId);
                  const on = checkedIds.has(leagueId) && runnable(c) && !takenByOther;
                  const blocked = takenByOther || noBench;
                  return (
                    <article key={leagueId} className={`wpc${on ? " on" : ""}${blocked || done ? " dim" : ""}`}>
                      <CardCheck
                        on={on}
                        disabled={blocked || done}
                        onToggle={() => toggle(leagueId)}
                        label={`Add in ${leagueName}`}
                        title={takenByOther ? "Another team already has him here" : noBench ? "Roster full and nobody can be dropped" : undefined}
                      />
                      <div className="wpc-lgcol">
                        <LeagueHead
                          name={leagueName}
                          href={`/manager/${leagueId}/team`}
                          tags={[
                            takenByOther
                              ? { text: "Taken by another team", tone: "bad" as const }
                              : full
                                ? { text: "Roster full" }
                                : { text: "Open spot", tone: "open" as const },
                            ...(irTotal > 0 ? [{ text: `IR ${irTaken}/${irTotal}`, tone: irTaken >= irTotal ? ("bad" as const) : undefined, title: `${irTaken} of ${irTotal} IR slots taken` }] : []),
                            ...(budgetLeft != null ? [{ text: `$${budgetLeft} FAAB`, tone: budgetLeft < c.bidMin ? ("bad" as const) : undefined }] : []),
                          ]}
                        />
                        <div className="wpc-toggles">
                          {lg && (
                            <button type="button" onClick={() => toggleRosterExpanded(leagueId)} aria-expanded={rosterOpen}>
                              Roster {rosterOpen ? "▲" : "▼"}
                            </button>
                          )}
                          {!claimsScanned ? (
                            <span>claims not scanned</span>
                          ) : leagueClaims.length === 0 ? (
                            <span>no pending claims</span>
                          ) : (
                            <button type="button" className="pend" onClick={() => toggleClaimsExpanded(leagueId)} aria-expanded={claimsOpen}>
                              {leagueClaims.length} pending {claimsOpen ? "▲" : "▼"}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="wpc-swap">
                        <PlayerCard id={selectedId} pmap={pmap} verb="Add" variant="add" pts={selectedSeasonPts} ptsLabel="season pts" />
                        <SwapArrow />
                        {takenByOther ? (
                          <PlayerCard id={null} pmap={pmap} verb="Not available" variant="need" title="Already on another team" sub="can't be claimed here" />
                        ) : !full ? (
                          <PlayerCard id={null} pmap={pmap} verb="No drop" variant="open" title="Open spot" sub="nobody leaves your roster" />
                        ) : noBench ? (
                          <PlayerCard id={null} pmap={pmap} verb="Drop" variant="need" title="Nobody to drop" sub="roster full, no one eligible" />
                        ) : (
                          <PickerCard
                            value={chosenDropId ?? ""}
                            options={dropCandidates.map((d) => ({
                              id: d.playerId,
                              pts: d.value,
                              hint: d.isStarter ? "starting" : undefined,
                              tone: d.isStarter ? ("bad" as const) : undefined,
                            }))}
                            onPick={(id) => setDropOverride((prev) => ({ ...prev, [leagueId]: id || null }))}
                            pmap={pmap}
                            verb="Drop"
                            variant="drop"
                            pts={dropVal}
                            ptsLabel="season pts"
                            emptyTitle="Pick who to drop"
                            emptySub="needed — your roster is full"
                            disabled={done || executing}
                            hint="Bench first (weakest season points first); starters are listed after, marked"
                          />
                        )}
                      </div>
                      <div className="wpc-side">
                        {!takenByOther && faab && (
                          <BidStepper
                            value={bidFor(c)}
                            min={c.bidMin}
                            max={budgetLeft}
                            onChange={(v) => setBidOverride((prev) => ({ ...prev, [leagueId]: v }))}
                            disabled={done || executing}
                            label={`Bid in ${leagueName}`}
                          />
                        )}
                        {!takenByOther && full && (
                          <div className={`wpc-gain${diff != null && diff > 0.5 ? " up" : diff != null && diff < -0.5 ? " down" : ""}`}>
                            <b>{diff == null ? "—" : `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${Math.abs(Math.round(diff))}`}</b>
                            <small>season pts</small>
                          </div>
                        )}
                      </div>
                      {(status || (claimsOpen && leagueClaims.length > 0) || (rosterOpen && lg)) && (
                        <div className="wpc-foot col">
                          {status && <span className="wpc-status"><StatusCell status={status} /></span>}
                          {claimsOpen && leagueClaims.length > 0 && (
                            <div className="wpc-claims">
                              {leagueClaims.map((cl) => (
                                <span key={cl.key} className="wpc-claim">
                                  {cl.addId && <PlayerAvatar playerId={cl.addId} pos={pmap?.[cl.addId]?.p} size={22} />}
                                  <b>{cl.addId ? pmap?.[cl.addId]?.n ?? cl.addId : "?"}</b>
                                  {cl.dropId && <small>drops {pmap?.[cl.dropId]?.n ?? cl.dropId}</small>}
                                  {cl.bid != null && <small className="amt">${cl.bid}</small>}
                                  <small className="st">{cl.status}</small>
                                </span>
                              ))}
                            </div>
                          )}
                          {rosterOpen && lg && (
                            <div className="wpc-roster">
                              {(
                                [
                                  ["Starters", lg.starters],
                                  ["Bench", lg.players.filter((id) => !lg.starters.includes(id) && !lg.reserve.includes(id))],
                                  ["IR / Reserve", lg.reserve],
                                ] as const
                              ).map(([label, ids]) => (
                                <div key={label}>
                                  <h5>{label} <small>{ids.length}</small></h5>
                                  {ids.length === 0 ? (
                                    <span className="wpc-none">—</span>
                                  ) : (
                                    ids.map((id) => (
                                      <span key={id} className="wpc-rp">
                                        {pmap?.[id]?.p && <i className="pos" style={posChipStyle(pmap[id].p)}>{pmap[id].p}</i>}
                                        {pmap?.[id]?.n ?? id}
                                        {pmap?.[id]?.inj ? <em> {pmap[id].inj}</em> : null}
                                      </span>
                                    ))
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>

              <p className="hint" style={{ marginTop: 10 }}>
                Greyed-out leagues can&rsquo;t be selected: another team has him, or the roster&rsquo;s full with nobody to drop. A league
                with an open spot never drops anyone. Tap the Drop card to choose who goes (bench first, weakest season points first;
                starters are listed after, marked). Sleeper decides whether it&rsquo;s an instant add or a waiver claim; the bid comes from
                this league&rsquo;s own past winning bids (or its minimum) and is capped at what you have left.
              </p>

              <button
                className="btn"
                style={{ marginTop: 10 }}
                onClick={runAdd}
                disabled={!multiAddToken || executing || selectedCount === 0}
              >
                {executing ? "Sending…" : `Add/claim in ${selectedCount} selected league${selectedCount === 1 ? "" : "s"}`}
              </button>
              {execSummary && (
                <p className="hint" style={{ marginTop: 8, color: execSummaryColor, fontWeight: 600 }}>
                  {execSummary}
                </p>
              )}
            </>
          )}
        </section>
      )}
      </div>
      )}

      {visited.has("history") && (
      <div hidden={tab !== "history"}>
      <section className="sec">
        <SectionHead
          title="Waiver history"
          right={
            <button className="btn ghost sm" onClick={syncWaiverHistory} disabled={syncingHistory}>
              {syncingHistory ? "Syncing…" : "Sync waiver history"}
            </button>
          }
        />
        {historyError && <div className="err">{historyError}</div>}
        {!waiverHistoryBySeason || Object.keys(waiverHistoryBySeason).length === 0 ? (
          <p className="hint">
            No past-season waiver data synced yet — real FAAB/waiver-position usage from prior
            seasons, not shown until you run a sync. This is a separate, on-demand sync (not part
            of the main Refresh button) since it covers real past-season leagues too.
          </p>
        ) : (
          Object.entries(waiverHistoryBySeason)
            .sort(([a], [b]) => b.localeCompare(a))
            .map(([season, entries]) => (
              <div key={season} style={{ marginTop: 12 }}>
                <SectionHead level={3} title={season} right={`${entries.length} leagues`} style={{ marginBottom: 8 }} />
                <DataTable>
                  {entries.map((e, i) => (
                    <TableRow key={`${e.leagueName}-${i}`}>
                      <span className="tname" style={{ flex: 1 }}>{e.leagueName}</span>
                      <span className="portmeta">
                        {e.waiverPosition != null ? `waiver #${e.waiverPosition}` : "—"}
                      </span>
                      <span className="portmeta">
                        {e.faabUsed != null ? `$${e.faabUsed} FAAB used` : "—"}
                      </span>
                    </TableRow>
                  ))}
                </DataTable>
              </div>
            ))
        )}
      </section>
      </div>
      )}
    </>
  );
}
