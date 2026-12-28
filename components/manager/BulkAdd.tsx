"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PlanLeague } from "@/lib/bulkPlan";
import { classifyTransactions, type Claim } from "@/lib/inbox";
import { fetchLeagueTransactions } from "@/lib/sleeperWrite";
import { buildMultiAddPlan, type LeagueBudgetWarning, type MultiAddRow } from "@/lib/multiAddPlan";
import { suggestBid, type FaabStats } from "@/lib/faabHistory";
import { getTrendingAdds } from "@/lib/sleeper";
import { bulkResultTone, type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { addDropFreeAgent, claimWaiver } from "@/lib/sleeperWrite";
import { preflightRosters, fetchLiveLeague } from "@/lib/liveRosters";
import { runBulkOps, opsSummaryExtra } from "@/lib/bulkOps";
import { posChipStyle } from "@/lib/players";
import type { PlayerMap } from "@/lib/types";
import type { PlayerPrefs } from "@/lib/playerPrefs";
import type { LineupLeague } from "./LineupManager";
import { PlayerAvatar } from "./Avatar";
import { StatCard, StatCardGrid } from "./StatCard";
import { BulkConfirm, StatusCell } from "./BulkConfirm";
import { BidStepper, CardCheck, LeagueHead, PickerCard, PlayerCard, SwapArrow } from "./WaiverUi";
import { useRefreshLeagues } from "./useRefreshLeagues";
import { useDropRank } from "./useDropRank";
import { rosFor, useRosWeeks } from "@/lib/restOfSeason";

interface Target {
  id: string;
  n: string;
  p: string;
  t: string;
}

const MAX_TARGETS = 8;

function nameOf(pmap: PlayerMap | null, id: string | null): string {
  if (!id) return "—";
  return pmap?.[id]?.n ?? id;
}

// Multi-target add/claim board: pick several players, see a grid of where
// each is available, and run every add/claim across every league in one
// pass. When two targets both land in a full roster in the same league,
// each proposed drop is a DISTINCT bench player (lib/multiAddPlan.ts) —
// nobody is ever proposed to drop the same player twice.
export default function BulkAdd({
  leagues,
  pmap,
  token,
  prefs,
  claimsByLeague,
  liveRostered,
}: {
  leagues: LineupLeague[];
  pmap: PlayerMap | null;
  token: string | null;
  prefs: PlayerPrefs;
  // Real pending waiver claims already sitting in each league, keyed by
  // leagueId — optional so callers that haven't scanned for claims (Lineups,
  // Open Spots) render exactly as before. Shown per-row here rather than
  // only in a separate collective list, since a claim only matters when
  // you can tell which specific row/league it belongs to.
  claimsByLeague?: Map<string, Claim[]>;
  // Everyone rostered by ANY team in each league, read live from Sleeper (the Lineups page supplies this). When present
  // it overrides the stored availability for those leagues, so "is he still free?" reflects right now, not the last sync.
  liveRostered?: Record<string, ReadonlySet<string>>;
}) {
  const valueRank = useDropRank(pmap);
  // Rest-of-season projection (Sleeper's weekly projections, this week → 17, ÷ weeks left; byes/injuries = 0). Used to
  // order "who's worst" for drops — the trade value alone kept a hurt star like Saquon looking weak and couldn't see starters.
  const ros = useRosWeeks();
  const rank = useCallback(
    (id: string): [number, number] => {
      const [fantis] = valueRank(id);
      if (!ros) return valueRank(id);
      return [rosFor(ros, null, [id]).get(id)?.perWeek ?? 0, fantis];
    },
    [ros, valueRank]
  );
  const isPriority = useMemo(() => new Set(prefs.priority), [prefs.priority]);
  const [query, setQuery] = useState("");
  const [targets, setTargets] = useState<Target[]>([]);
  const [rosteredByTarget, setRosteredByTarget] = useState<Record<string, Set<string>> | null>(null);
  // Stored availability, corrected by the live reads where we have them (a league without a live read keeps the stored answer).
  const rosteredEff = useMemo(() => {
    if (!rosteredByTarget) return null;
    if (!liveRostered) return rosteredByTarget;
    const out: Record<string, Set<string>> = {};
    for (const [pid, leagueIds] of Object.entries(rosteredByTarget)) {
      const s = new Set<string>();
      for (const lid of leagueIds) if (!liveRostered[lid]) s.add(lid);
      for (const [lid, all] of Object.entries(liveRostered)) if (all.has(pid)) s.add(lid);
      out[pid] = s;
    }
    return out;
  }, [rosteredByTarget, liveRostered]);
  const [loadingAvail, setLoadingAvail] = useState(false);
  const [availError, setAvailError] = useState("");

  const [faabStats, setFaabStats] = useState<FaabStats | null>(null);
  useEffect(() => {
    // Real past winning bids for this account's leagues — used to suggest a
    // starting bid instead of always defaulting to the league's minimum.
    fetch("/api/manager/faab-suggest")
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { stats?: FaabStats } | null) => setFaabStats(body?.stats ?? null))
      .catch(() => setFaabStats(null));
  }, []);

  const [trending, setTrending] = useState<{ id: string; n: string; p: string; t: string; count: number }[] | null>(null);
  const [trendingOpen, setTrendingOpen] = useState(false);
  const [trendingError, setTrendingError] = useState("");
  const trendingFetched = useRef(false);
  const loadTrending = () => {
    setTrendingOpen((v) => !v);
    if (trendingFetched.current || !pmap) return;
    trendingFetched.current = true;
    getTrendingAdds(24, 25)
      .then((rows) =>
        setTrending(
          rows
            .map((r) => {
              const e = pmap[r.player_id];
              return e ? { id: r.player_id, n: e.n, p: e.p, t: e.t, count: r.count } : null;
            })
            .filter((x): x is { id: string; n: string; p: string; t: string; count: number } => !!x)
        )
      )
      .catch(() => setTrendingError("Couldn't load trending adds from Sleeper."));
  };

  const [deselected, setDeselected] = useState<Set<string>>(new Set());
  const [dropOverride, setDropOverride] = useState<Record<string, string | null>>({});
  const [bidOverride, setBidOverride] = useState<Record<string, number>>({});
  const [rowFilter, setRowFilter] = useState("");
  const [bulkBid, setBulkBid] = useState<number | "">("");
  const [status, setStatus] = useState<Record<string, TaskStatus>>({});
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState("");
  const [summaryColor, setSummaryColor] = useState("var(--bone)");
  const abortRef = useRef({ aborted: false });
  const refresh = useRefreshLeagues();

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!pmap || q.length < 2) return [];
    const already = new Set(targets.map((t) => t.id));
    const out: Target[] = [];
    for (const [id, e] of Object.entries(pmap)) {
      if (already.has(id) || !e.t || !["QB", "RB", "WR", "TE", "K", "DEF"].includes(e.p)) continue;
      if (e.n.toLowerCase().includes(q)) out.push({ id, n: e.n, p: e.p, t: e.t });
      if (out.length >= 8) break;
    }
    return out;
  }, [pmap, query, targets]);

  // Availability is re-fetched from the event that actually changed the
  // target list (a click), never from an effect reacting to it — the same
  // pattern the rest of this file's fetches already use. A request id guards
  // against an older, slower request overwriting a newer one's result.
  const availReq = useRef(0);
  const refetchAvailability = async (list: Target[]) => {
    if (list.length === 0) return;
    const reqId = ++availReq.current;
    setLoadingAvail(true);
    setAvailError("");
    try {
      const res = await fetch(`/api/manager/availability?playerIds=${list.map((t) => encodeURIComponent(t.id)).join(",")}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Couldn't check availability.");
      if (reqId !== availReq.current) return; // superseded by a newer request
      const map: Record<string, Set<string>> = {};
      for (const [id, leagueIds] of Object.entries(body.rosteredLeagueIdsByPlayer as Record<string, string[]>)) {
        map[id] = new Set(leagueIds);
      }
      setRosteredByTarget(map);
    } catch (e) {
      if (reqId === availReq.current) setAvailError(e instanceof Error ? e.message : "Couldn't check availability.");
    } finally {
      if (reqId === availReq.current) setLoadingAvail(false);
    }
  };

  const addTarget = (t: Target) => {
    if (targets.some((x) => x.id === t.id) || targets.length >= MAX_TARGETS) {
      setQuery("");
      return;
    }
    const next = [...targets, t];
    setTargets(next);
    setQuery("");
    void refetchAvailability(next);
  };
  const removeTarget = (id: string) => {
    const next = targets.filter((t) => t.id !== id);
    setTargets(next);
    setDeselected(new Set());
    setDropOverride({});
    setBidOverride({});
    setStatus({});
    setSummary("");
    if (next.length > 0) void refetchAvailability(next);
    else setRosteredByTarget(null);
  };
  // Reorder targets (= claim priority in every league). Availability doesn't change, so no re-fetch.
  const moveTarget = (from: number, to: number) =>
    setTargets((prev) => {
      const next = prev.slice();
      const [t] = next.splice(from, 1);
      next.splice(to, 0, t);
      return next;
    });
  const clearTargets = () => {
    availReq.current++; // invalidate any in-flight request
    setTargets([]);
    setRosteredByTarget(null);
    setDeselected(new Set());
    setDropOverride({});
    setBidOverride({});
    setStatus({});
    setSummary("");
  };

  const planLeagues = useMemo<PlanLeague[]>(
    () =>
      leagues
        .filter((l) => l.roster)
        .map((l) => ({
          leagueId: l.league.id,
          leagueName: l.league.name,
          rosterId: l.roster!.rosterId,
          settings: l.league.settings,
          starters: l.roster!.starters,
          players: l.roster!.players,
          reserve: l.roster!.reserve,
          faabUsed: l.roster!.faabUsed,
        })),
    [leagues]
  );

  const { rows, budgetWarnings } = useMemo<{ rows: MultiAddRow[]; budgetWarnings: LeagueBudgetWarning[] }>(() => {
    if (targets.length === 0 || !rosteredEff) return { rows: [], budgetWarnings: [] };
    return buildMultiAddPlan(
      targets.map((t) => t.id),
      planLeagues,
      rosteredEff,
      rank,
      (leagueId, targetId, bidMin) => {
        const pos = pmap?.[targetId]?.p ?? "";
        return suggestBid(faabStats, leagueId, pos, bidMin, bidMin).bid;
      },
      (id) => isPriority.has(id)
    );
  }, [targets, rosteredEff, planLeagues, rank, faabStats, pmap, isPriority]);

  // League x target grid — only leagues where at least one target is either
  // addable or already rostered by you/someone else are worth a row.
  const gridLeagues = useMemo(() => {
    if (targets.length === 0 || !rosteredEff) return [];
    const rowByKey = new Map(rows.map((r) => [r.key, r]));
    return planLeagues
      .map((lg) => {
        const cells = targets.map((t) => {
          const already = rosteredEff[t.id]?.has(lg.leagueId);
          const r = rowByKey.get(`${lg.leagueId}:${t.id}`);
          return { target: t, already, row: r };
        });
        return { leagueId: lg.leagueId, leagueName: lg.leagueName, cells };
      })
      .filter((l) => l.cells.some((c) => c.row || c.already));
  }, [targets, rosteredEff, rows, planLeagues]);

  const dropFor = (r: MultiAddRow) => (r.key in dropOverride ? dropOverride[r.key] : r.dropId);
  // Drop menu = your WHOLE active roster (not just the bench), weakest rest-of-season projection first, scored with this
  // league's rules. Starters / Priority players are listed and labelled, never pre-picked. A player already picked as the
  // drop for another target in the same league is left out (one drop each).
  const leagueById = useMemo(() => new Map(planLeagues.map((l) => [l.leagueId, l])), [planLeagues]);
  const dropMenu = (r: MultiAddRow): { id: string; hint?: string; pts?: number | null; tone?: "bad" }[] => {
    const lg = leagueById.get(r.leagueId);
    if (!lg) return r.dropCandidates.map((id) => ({ id }));
    const usedElsewhere = new Set(rows.filter((o) => o.leagueId === r.leagueId && o.key !== r.key).map((o) => dropFor(o)).filter(Boolean) as string[]);
    const pool = lg.players.filter((id) => !lg.reserve.includes(id) && id !== r.targetId && !usedElsewhere.has(id));
    const m = ros ? rosFor(ros, lg.settings, pool) : null;
    const val = (id: string) => (m ? m.get(id)?.perWeek ?? 0 : rank(id)[0]);
    return pool
      .map((id) => ({ id, v: val(id) }))
      .sort((a, b) => a.v - b.v || rank(a.id)[1] - rank(b.id)[1])
      .map(({ id, v }, i) => {
        const tags = [i < 5 ? "worst " + (i + 1) : "", lg.starters.includes(id) ? "starting" : "", isPriority.has(id) ? "★ Priority" : ""].filter(Boolean);
        return { id, pts: m ? v : null, hint: tags.join(" · ") || undefined, tone: lg.starters.includes(id) || isPriority.has(id) ? ("bad" as const) : undefined };
      });
  };
  const bidFor = (r: MultiAddRow) => {
    const raw = r.key in bidOverride ? bidOverride[r.key] : r.bid;
    const capped = r.budgetLeft != null ? Math.min(raw, r.budgetLeft) : raw;
    return Math.max(r.bidMin, Math.trunc(capped));
  };
  const finished = (r: MultiAddRow) => status[r.key]?.kind === "done";
  // A league whose active roster really has room. A 2nd/3rd target there is planned as "needs a drop" (only one open spot),
  // but you may still send it with no drop: stacked claims compete for the spot when waivers run (a free agent can't be added
  // without room, so Sleeper refuses that one — the row says so).
  const hasRealOpen = (leagueId: string) => {
    const lg = planLeagues.find((l) => l.leagueId === leagueId);
    if (!lg) return false;
    const rp = (lg.settings as { roster_positions?: unknown } | null)?.roster_positions;
    const size = Array.isArray(rp) ? rp.length : 0;
    return size > 0 && lg.players.length - lg.reserve.length < size;
  };
  const allowNoDrop = (r: MultiAddRow) => !r.full || hasRealOpen(r.leagueId);
  const runnable = (r: MultiAddRow) => !finished(r) && (allowNoDrop(r) || !!dropFor(r));
  const tickedRows = rows.filter((r) => !deselected.has(r.key) && runnable(r));

  const toggle = (key: string) =>
    setDeselected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Your pending claims in every league on this board, read straight from Sleeper (needs the Sleeper connection), so each card
  // shows what you've ALREADY claimed there (owner, 2026-11-17: "show what i already waivered in those league"). Re-read after
  // every send. A caller's own scan (Waiver Assistant) is used until this one finishes.
  const [ownClaims, setOwnClaims] = useState<Map<string, Claim[]> | null>(null);
  const [claimRead, setClaimRead] = useState<{ busy: boolean; done: number; total: number; failed: number }>({ busy: false, done: 0, total: 0, failed: 0 });
  const rowLeagueKey = useMemo(() => [...new Set(rows.map((r) => r.leagueId))].sort().join(","), [rows]);
  const readClaims = useCallback(
    async (ids: string[]) => {
      if (!token || ids.length === 0) return;
      const list = ids.map((id) => planLeagues.find((l) => l.leagueId === id)).filter((l): l is PlanLeague => !!l);
      setClaimRead({ busy: true, done: 0, total: list.length, failed: 0 });
      const got = new Map<string, Claim[]>();
      let i = 0,
        failed = 0,
        auth = false;
      const worker = async () => {
        while (i < list.length && !auth) {
          const l = list[i++];
          try {
            const raw = await fetchLeagueTransactions(token, { leagueId: l.leagueId, rosterId: l.rosterId });
            got.set(l.leagueId, classifyTransactions(l.leagueId, l.rosterId, raw).claims);
          } catch (e) {
            failed++;
            if (/401|403|auth|token/i.test(String((e as Error)?.message ?? e))) auth = true;
          }
          setClaimRead((c) => ({ ...c, done: c.done + 1, failed }));
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      setOwnClaims((prev) => {
        const next = new Map(prev ?? []);
        for (const [k, v] of got) next.set(k, v);
        return next;
      });
      setClaimRead((c) => ({ ...c, busy: false }));
    },
    [token, planLeagues]
  );
  useEffect(() => {
    if (!rowLeagueKey || !token) return;
    const ids = rowLeagueKey.split(",").filter((id) => !ownClaims?.has(id));
    // Started on the next tick so no state is set synchronously inside the effect.
    if (ids.length) void Promise.resolve().then(() => readClaims(ids));
    // ownClaims deliberately not a dependency: only new leagues on the board trigger a read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowLeagueKey, token, readClaims]);
  const claimsOf = (leagueId: string): Claim[] => ownClaims?.get(leagueId) ?? claimsByLeague?.get(leagueId) ?? [];
  const claimsKnown = !!ownClaims || !!claimsByLeague;

  // Find a specific row in a long batch (a player across 50+ leagues, or
  // several targets at once) instead of scrolling to it. Filters the VIEW
  // only — Select all/none below act on whatever's currently filtered in,
  // real selection state for everything else is untouched.
  // "Empty spot, no waivers queued": only leagues where this add needs no drop AND you have no pending claim there yet.
  // Needs the claims scan (Waiver Assistant passes claimsByLeague); hidden where it isn't available.
  const [noClaimsOnly, setNoClaimsOnly] = useState(false);
  // "Open spots" (owner, 2026-11-17): only leagues whose active roster really has room, whatever is already queued there.
  const [openOnly, setOpenOnly] = useState(false);
  const visibleRows = useMemo(() => {
    const q = rowFilter.trim().toLowerCase();
    let out = rows;
    if (noClaimsOnly && claimsKnown) out = out.filter((r) => !r.full && claimsOf(r.leagueId).length === 0);
    if (openOnly) out = out.filter((r) => hasRealOpen(r.leagueId));
    if (!q) return out;
    return out.filter((r) => r.leagueName.toLowerCase().includes(q) || nameOf(pmap, r.targetId).toLowerCase().includes(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, rowFilter, pmap, noClaimsOnly, claimsByLeague, ownClaims, openOnly, planLeagues]);
  // What gets SENT: with a filter on (search or "Empty spot, no waivers queued"), only the ticked rows you can see. A filter
  // used to change only the view while the button still sent every ticked row (owner, 2026-10-13: "i filter for only teams with
  // empty spot and it still shows add 158 across 158 leagues").
  const filterOn = !!rowFilter.trim() || (noClaimsOnly && claimsKnown) || openOnly;
  const openRowCount = rows.filter((r) => hasRealOpen(r.leagueId)).length;
  const visibleKeys = useMemo(() => new Set(visibleRows.map((r) => r.key)), [visibleRows]);
  const selectedRows = filterOn ? tickedRows.filter((r) => visibleKeys.has(r.key)) : tickedRows;
  const hiddenTicked = tickedRows.length - selectedRows.length;

  const selectVisible = () =>
    setDeselected((prev) => {
      const next = new Set(prev);
      for (const r of visibleRows) next.delete(r.key);
      return next;
    });
  const deselectVisible = () =>
    setDeselected((prev) => {
      const next = new Set(prev);
      for (const r of visibleRows) next.add(r.key);
      return next;
    });

  // Set the same bid across every FAAB row in one click instead of editing
  // each one by hand — real per-row budget caps (bidFor's own min/budgetLeft
  // clamp) still apply when the row renders, so this can never push a bid
  // over what a specific league can actually support.
  const applyBulkBid = () => {
    if (bulkBid === "" || bulkBid < 0) return;
    setBidOverride((prev) => {
      const next = { ...prev };
      for (const r of rows) {
        if (r.faab && !finished(r)) next[r.key] = bulkBid;
      }
      return next;
    });
  };

  const start = async () => {
    if (!token) return;
    setConfirming(false);
    setRunning(true);
    setSummary("");
    abortRef.current = { aborted: false };

    // Pre-flight: before anything is sent, re-read every affected league from Sleeper and set aside any whose roster changed
    // since this plan was built, and any league where the player has since been taken by another team. The same read gives
    // us everyone's roster, so "is he still free?" is checked against right now. One check per league.
    setSummary("Checking every roster against Sleeper first…");
    const pre = await preflightRosters(
      selectedRows.map((r) => {
        const lg = planLeagues.find((l) => l.leagueId === r.leagueId);
        return {
          leagueId: r.leagueId,
          rosterId: r.rosterId,
          base: lg ? { starters: lg.starters, players: lg.players, reserve: lg.reserve } : null,
          strictStarters: false,
        };
      })
    );
    setSummary("");

    // Claim order: several picks in the SAME league are sent one after another, in target order (#1 first), so Sleeper's
    // claim priority follows it. Different leagues still go in parallel.
    const ordered = [...selectedRows].sort(
      (a, b) => a.leagueId.localeCompare(b.leagueId) || targets.findIndex((t) => t.id === a.targetId) - targets.findIndex((t) => t.id === b.targetId)
    );
    const chains = new Map<string, Promise<unknown>>();
    const inLeague = <T,>(leagueId: string, fn: () => Promise<T>): Promise<T> => {
      const p = (chains.get(leagueId) ?? Promise.resolve()).catch(() => undefined).then(fn);
      chains.set(leagueId, p);
      return p;
    };
    const tasks: BulkTask[] = ordered.map((r) => ({
      key: r.key,
      run: () => inLeague(r.leagueId, async () => {
        const blocked = pre[r.leagueId]?.blocked;
        if (blocked) throw new Error(blocked);
        if (pre[r.leagueId]?.fresh?.allRostered?.includes(r.targetId)) {
          throw new Error(`${nameOf(pmap, r.targetId)} was added by another team in this league since this page loaded — nothing was sent. Reload and review.`);
        }
        const drop = dropFor(r) ?? undefined; // open-spot rows can still name a drop (optional)
        try {
          await addDropFreeAgent(token, { leagueId: r.leagueId, rosterId: r.rosterId, addPlayerId: r.targetId, dropPlayerId: drop });
          return drop ? `added ${nameOf(pmap, r.targetId)}, dropped ${nameOf(pmap, drop)}` : `added ${nameOf(pmap, r.targetId)}`;
        } catch (e) {
          // A player still on waivers can't be a straight add — Sleeper says
          // so in its error text; fall back to a waiver claim with the bid.
          if (e instanceof Error && /waiver/i.test(e.message)) {
            await claimWaiver(token, {
              leagueId: r.leagueId,
              rosterId: r.rosterId,
              addPlayerId: r.targetId,
              dropPlayerId: drop,
              bid: bidFor(r),
            });
            return `waiver claim ${nameOf(pmap, r.targetId)}${r.faab ? ` $${bidFor(r)}` : ""}`;
          }
          throw e;
        }
      }),
    }));

    const doneKeys: string[] = [];
    const rowOf = new Map(selectedRows.map((r) => [r.key, r]));
    // Shared bulk framework: duplicate guard across reloads, honest uncertain/unverified outcomes, activity log.
    const result = await runBulkOps(
      tasks.map((t) => {
        const r = rowOf.get(t.key)!;
        const drop = dropFor(r) ?? undefined; // open-spot rows can still name a drop (optional)
        return {
          opKey: `mass_add:${r.leagueId}:add:${r.targetId}:drop:${drop ?? "-"}`,
          statusKey: t.key,
          tool: "mass_add",
          leagueId: r.leagueId,
          leagueName: r.leagueName,
          playerId: r.targetId,
          playerName: nameOf(pmap, r.targetId),
          action: `add ${nameOf(pmap, r.targetId)}${drop ? `, drop ${nameOf(pmap, drop)}` : ""}`,
          exec: t.run,
          // Re-read: he should now be on my roster (a waiver claim is only "submitted" and isn't checked).
          check: async () => {
            const f = await fetchLiveLeague(r.leagueId, r.rosterId);
            return f ? f.players.includes(r.targetId) : null;
          },
        };
      }),
      {
        signal: abortRef.current,
        onStatus: (key, s) => {
          if (s.kind === "done") doneKeys.push(key);
          setStatus((prev) => ({ ...prev, [key]: s }));
        },
      }
    );
    setRunning(false);
    // Re-sync just the leagues that changed so the Action Queue, banners and
    // rosters reflect it right away (keys are "leagueId:playerId").
    const refreshed = result.done > 0 ? await refresh(doneKeys.map((k) => k.split(":")[0])) : null;
    if (result.done > 0) void readClaims([...new Set(doneKeys.map((k) => k.split(":")[0]))]);
    const tone = bulkResultTone(result);
    setSummaryColor(tone.color);
    setSummary(
      `${tone.prefix}${result.done} succeeded${result.failed ? `, ${result.failed} failed` : ""}${
        result.skipped ? `, ${result.skipped} skipped` : ""
      }.${result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : ""}` +
        (refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : " Couldn't auto-refresh Fantis's data — press Refresh (top right).") +
        opsSummaryExtra(result)
    );
  };

  if (!pmap) return <p className="hint">Loading players…</p>;

  return (
    <>
      <p className="hint" style={{ margin: "0 0 12px" }}>
        Pick up to {MAX_TARGETS} players and see where each is available, side by side. If a league&rsquo;s
        active roster is full, Fantis proposes dropping your lowest-value bench player (never a starter or
        someone on IR) — and if two targets both need a drop in the same league, they&rsquo;re never
        proposed to drop the same player. Availability comes from Fantis&rsquo;s last sync — Sleeper has the
        final say when a move is sent.
      </p>
      <div className="field" style={{ marginBottom: 8, alignItems: "center" }}>
        <input
          className="input"
          placeholder={targets.length >= MAX_TARGETS ? `Up to ${MAX_TARGETS} targets — remove one to add another` : "Search a player…"}
          value={query}
          disabled={targets.length >= MAX_TARGETS}
          onChange={(e) => setQuery(e.target.value)}
          style={{ maxWidth: 280 }}
        />
        <button className="ccexample" onClick={loadTrending}>{trendingOpen ? "Hide trending" : "Trending adds"}</button>
        {targets.length > 0 && (
          <button className="ccexample" onClick={clearTargets}>Clear all targets</button>
        )}
      </div>
      {results.length > 0 && (
        <div className="wpc-allopts">
          {results.map((p) => (
            <button key={p.id} type="button" onClick={() => addTarget(p)}>
              <PlayerAvatar playerId={p.id} pos={p.p} size={32} />
              <span className="wpc-menutxt">
                <b>{p.n}</b>
                <small><i className="pos" style={posChipStyle(p.p)}>{p.p}</i> {p.t}</small>
              </span>
              <span className="wpc-plus" aria-hidden>+</span>
            </button>
          ))}
        </div>
      )}

      {trendingOpen && (
        <div className="card sync" style={{ marginTop: 8, marginBottom: 8, maxWidth: "none" }}>
          <p className="hint" style={{ margin: "0 0 8px" }}>
            Sleeper&rsquo;s own most-added players across the platform in the last 24h — a real signal, not
            Fantis&rsquo;s pick. Click one to add it as a target.
          </p>
          {trendingError && <div className="err">{trendingError}</div>}
          {!trending && !trendingError && <p className="hint">Loading…</p>}
          {trending && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {trending.map((t) => (
                <button
                  key={t.id}
                  className="ccexample"
                  disabled={targets.some((x) => x.id === t.id) || targets.length >= MAX_TARGETS}
                  onClick={() => addTarget(t)}
                  title={`${t.count.toLocaleString()} adds in the last 24h`}
                >
                  + {t.n} <span className="portmeta">{t.p} · {t.t}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {targets.length > 1 && (
        <p className="ba-order">
          <b>Claim order = this order.</b> In each league your picks are sent #1 first, then #2… so Sleeper tries them in that
          order when waivers run: if another team gets #1, your #2 claim still goes through. To use one open spot as a backup
          claim, leave #2 on &ldquo;No drop&rdquo;. A free agent is added instantly, not queued.
        </p>
      )}
      {targets.length > 0 && (
        <div className="field" style={{ margin: "10px 0", flexWrap: "wrap", gap: 8 }}>
          {targets.map((t, i) => (
            <span key={t.id} className="wpc-target">
              {targets.length > 1 && <span className="ba-ordnum">#{i + 1}</span>}
              {i > 0 && (
                <button type="button" aria-label={`Move ${t.n} earlier`} title="Claim him earlier" disabled={running} onClick={() => moveTarget(i, i - 1)}>
                  ◀
                </button>
              )}
              <PlayerAvatar playerId={t.id} pos={t.p} size={24} />
              <b>{t.n}</b>
              <i className="pos" style={posChipStyle(t.p)}>{t.p}</i>
              <button type="button" aria-label={`Remove ${t.n}`} onClick={() => removeTarget(t.id)}>×</button>
            </span>
          ))}
        </div>
      )}

      {targets.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <StatCardGrid variant="grid">
            <StatCard label="Targets" value={targets.length} />
            <StatCard label="Addable rows" value={loadingAvail ? "…" : rows.length} />
            <StatCard label="Need a drop" value={rows.filter((r) => r.full).length} valueColor={rows.some((r) => r.full) ? "var(--amber)" : undefined} />
          </StatCardGrid>
          {availError && <div className="err">{availError}</div>}

          {budgetWarnings.length > 0 && (
            <div className="card sync" style={{ marginTop: 10, marginBottom: 10, borderColor: "var(--amber)", maxWidth: "none" }}>
              <p className="hint" style={{ margin: 0, color: "var(--amber)", fontWeight: 600 }}>
                {budgetWarnings.length} league{budgetWarnings.length === 1 ? "" : "s"} where the combined suggested bids are more than what&rsquo;s left
              </p>
              {budgetWarnings.map((w) => (
                <p key={w.leagueId} className="hint" style={{ margin: "4px 0 0" }}>
                  {w.leagueName}: {w.targetCount} targets bidding ${w.totalBid} combined, only ${w.budgetLeft} left this season — adjust bids below before sending.
                </p>
              ))}
            </div>
          )}

          {gridLeagues.length > 0 && (
            <div style={{ marginTop: 10, marginBottom: 14, overflowX: "auto" }}>
              <table className="wpc-grid">
                <thead>
                  <tr>
                    <th style={{ textAlign: "left", padding: "6px 10px", borderBottom: "1px solid var(--line)" }} className="portmeta">League</th>
                    {targets.map((t) => (
                      <th key={t.id} style={{ textAlign: "center", padding: "6px 10px", borderBottom: "1px solid var(--line)" }} className="portmeta">{t.n}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {gridLeagues.map((l) => (
                    <tr key={l.leagueId}>
                      <td style={{ padding: "5px 10px", borderBottom: "1px solid var(--line-soft)" }} className="tname">{l.leagueName}</td>
                      {l.cells.map((c) => (
                        <td key={c.target.id} style={{ padding: "5px 10px", borderBottom: "1px solid var(--line-soft)", textAlign: "center" }}>
                          {c.already ? (
                            <span className="portmeta" title="Already rostered by someone">✕</span>
                          ) : c.row?.full ? (
                            <span title={`Needs a drop: ${nameOf(pmap, dropFor(c.row))}`} style={{ color: "var(--amber)" }}>drop</span>
                          ) : c.row ? (
                            <span title="Open roster spot" style={{ color: "var(--mint)" }}>✓</span>
                          ) : (
                            <span className="portmeta">—</span>
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {rows.length > 0 && (
            <>
              <div className="field" style={{ margin: "12px 0", alignItems: "center" }}>
                <input
                  className="input"
                  placeholder="Find a league or player…"
                  value={rowFilter}
                  onChange={(e) => setRowFilter(e.target.value)}
                  style={{ maxWidth: 220 }}
                />
                <button
                  className={`chip-filter ${openOnly ? "on" : ""}`}
                  aria-pressed={openOnly}
                  onClick={() => setOpenOnly((v) => !v)}
                  title="Only leagues where your active roster has an open spot (IR spots not counted)"
                >
                  Open spots ({openRowCount})
                </button>
                {claimsKnown && (
                  <button
                    className={`chip-filter ${noClaimsOnly ? "on" : ""}`}
                    onClick={() => setNoClaimsOnly((v) => !v)}
                    title="Only leagues where this add needs no drop and you have no waiver claim queued yet"
                  >
                    Empty spot, no waivers queued
                  </button>
                )}
                <button className="chip-filter" onClick={selectVisible}>Select all{rowFilter || noClaimsOnly || openOnly ? " shown" : ""}</button>
                <button className="chip-filter" onClick={deselectVisible}>Select none{rowFilter || noClaimsOnly || openOnly ? " shown" : ""}</button>
                {rows.some((r) => r.faab) && (
                  <>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      placeholder="Bid $"
                      value={bulkBid}
                      onChange={(e) => setBulkBid(e.target.value === "" ? "" : Number(e.target.value))}
                      style={{ width: 70 }}
                      title="Set this bid on every FAAB row below (still capped per league)"
                    />
                    <button className="chip-filter" disabled={bulkBid === ""} onClick={applyBulkBid}>Set all bids</button>
                  </>
                )}
                <span style={{ flex: 1 }} />
                {running ? (
                  <button className="btn ghost" onClick={() => (abortRef.current.aborted = true)}>Abort</button>
                ) : (
                  <button className="btn mob-go" disabled={!token || selectedRows.length === 0 || confirming} onClick={() => setConfirming(true)}>
                    Add {selectedRows.length} across {new Set(selectedRows.map((r) => r.leagueId)).size} leagues
                  </button>
                )}
              </div>
              {rowFilter && <p className="hint" style={{ margin: "0 0 8px" }}>{visibleRows.length} of {rows.length} rows match &ldquo;{rowFilter}&rdquo;</p>}
              {hiddenTicked > 0 && (
                <p className="hint" style={{ margin: "0 0 8px" }}>
                  Only the {selectedRows.length} ticked row{selectedRows.length === 1 ? "" : "s"} shown by the filter will be sent — {hiddenTicked} other ticked row{hiddenTicked === 1 ? " is" : "s are"} hidden and won&rsquo;t be.
                </p>
              )}
              {!token && <p className="hint" style={{ color: "var(--red)" }}>Connect write access above first.</p>}

              {confirming && (
                <BulkConfirm
                  title={`${selectedRows.length} adds/claims across ${new Set(selectedRows.map((r) => r.leagueId)).size} leagues`}
                  lines={selectedRows.map((r) => (
                    <span key={r.key}>
                      {r.leagueName}: {nameOf(pmap, r.targetId)}
                      {dropFor(r) && <strong> · drop {nameOf(pmap, dropFor(r))}</strong>}
                      {r.faab && ` · bid up to $${bidFor(r)} if on waivers`}
                    </span>
                  ))}
                  confirmLabel={`Send ${selectedRows.length} changes to Sleeper`}
                  onConfirm={start}
                  onCancel={() => setConfirming(false)}
                />
              )}
              {summary && <p className="hint" style={{ color: summaryColor, fontWeight: 600 }}>{summary}</p>}
              {!token ? (
                <p className="ba-claimread">Connect Sleeper to see the claims you already have in each league.</p>
              ) : claimRead.busy ? (
                <p className="ba-claimread">Reading your claims from Sleeper… {claimRead.done}/{claimRead.total}</p>
              ) : claimRead.failed ? (
                <p className="ba-claimread">
                  {claimRead.failed} league{claimRead.failed === 1 ? "" : "s"}&rsquo; claims couldn&rsquo;t be read.{" "}
                  <button type="button" className="link" onClick={() => void readClaims([...new Set(rows.map((r) => r.leagueId))])}>Try again</button>
                </p>
              ) : null}

              <div className="wpc-list">
                {visibleRows.map((r) => {
                  const on = !deselected.has(r.key) && runnable(r);
                  const cl = claimsOf(r.leagueId);
                  const drop = dropFor(r);
                  return (
                    <article key={r.key} className={`wpc${on ? " on" : ""}${finished(r) ? " dim" : ""}`}>
                      <CardCheck
                        on={on}
                        disabled={!runnable(r) || running}
                        onToggle={() => toggle(r.key)}
                        label={`Add ${nameOf(pmap, r.targetId)} in ${r.leagueName}`}
                        title={runnable(r) ? undefined : "Pick who to drop first"}
                      />
                      <LeagueHead
                        name={r.leagueName}
                        href={`/manager/${r.leagueId}/team`}
                        tags={[
                          r.full ? { text: "Roster full" } : { text: "Open spot", tone: "open" as const },
                          ...(r.budgetLeft != null ? [{ text: `$${r.budgetLeft} FAAB`, tone: r.budgetLeft < r.bidMin ? ("bad" as const) : undefined }] : []),
                        ]}
                      >
                        {cl.length > 0 ? (
                          <ol className="ba-claims" aria-label="Your claims already in this league">
                            <li className="ba-claimshd">Already claimed · {cl.length}</li>
                            {cl.map((c) => (
                              <li key={c.key} title={`${c.addId ? nameOf(pmap, c.addId) : "?"}${c.dropId ? ` — drops ${nameOf(pmap, c.dropId)}` : " — no drop"}${c.bid != null ? ` — $${c.bid}` : ""}`}>
                                <b>{c.addId ? nameOf(pmap, c.addId) : "?"}</b>
                                {c.bid != null && <span className="ba-claimbid">${c.bid}</span>}
                                <small>{c.dropId ? `drops ${nameOf(pmap, c.dropId)}` : "no drop"}</small>
                              </li>
                            ))}
                          </ol>
                        ) : ownClaims?.has(r.leagueId) ? (
                          <span className="ba-claimsnone">No claims yet</span>
                        ) : null}
                      </LeagueHead>
                      <div className="wpc-swap">
                        <PlayerCard id={r.targetId} pmap={pmap} verb="Add" variant="add" />
                        <SwapArrow />
                        {(() => {
                          // Open spot: "No drop" is the default, but you can still pick someone to drop (e.g. to stack several
                          // claims in one league — a claim WITH a drop doesn't need the open spot).
                          const none = r.full
                            ? { id: "", label: "No drop — stack as a claim", hint: "competes for the open spot when waivers run" }
                            : { id: "", label: "No drop — use the open spot", hint: "nobody leaves your roster" };
                          const menu = allowNoDrop(r) ? [none, ...dropMenu(r)] : dropMenu(r);
                          return (
                          <PickerCard
                            value={drop ?? ""}
                            options={menu}
                            searchable
                            searchFn={(q) => dropMenu(r).filter((o) => (pmap?.[o.id]?.n ?? "").toLowerCase().includes(q.trim().toLowerCase()))}
                            pts={drop && ros ? rosFor(ros, leagueById.get(r.leagueId)?.settings ?? null, [drop]).get(drop)?.perWeek ?? null : null}
                            ptsLabel="pts/wk"
                            onPick={(id) => setDropOverride((p) => ({ ...p, [r.key]: id || null }))}
                            pmap={pmap}
                            verb={r.full || drop ? "Drop" : "No drop"}
                            variant={r.full || drop ? "drop" : "open"}
                            emptyTitle={r.full && !allowNoDrop(r) ? "Pick who to drop" : r.full ? "No drop (claim)" : "Open spot"}
                            emptySub={r.full && !allowNoDrop(r) ? "needed — your roster is full" : r.full ? "your open spot is already used by another add here" : "no drop · tap to drop someone anyway"}
                            disabled={running || finished(r)}
                            hint="Your whole roster, weakest rest-of-season projection (pts/wk) first. Starters and Priority players are listed but never pre-picked."
                          />
                          );
                        })()}
                      </div>
                      <div className="wpc-side">
                        {r.faab ? (
                          <BidStepper
                            value={bidFor(r)}
                            min={r.bidMin}
                            max={r.budgetLeft}
                            onChange={(v) => setBidOverride((p) => ({ ...p, [r.key]: v }))}
                            disabled={running || finished(r)}
                            label={`Bid in ${r.leagueName}`}
                          />
                        ) : (
                          <span className="wpc-nofaab">No FAAB</span>
                        )}
                      </div>
                      {status[r.key] && (
                        <div className="wpc-foot">
                          <span className="wpc-status"><StatusCell status={status[r.key]} /></span>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
