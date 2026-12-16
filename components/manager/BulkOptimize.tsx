"use client";

import { isLiveLeague } from "@/lib/leagueStatus";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { getProjections, getRawProjections } from "@/lib/sleeper";
import { makeProjector, type RawProjection } from "@/lib/customScore";
import { getWeekKickoffs } from "@/lib/espnGames";
import { BYE_WEEKS_2026 } from "@/lib/byeWeeks";
import { buildStartingSlots, eligiblePositions } from "@/lib/rosterSlots";
import { optimizeLineup, type OptimizeResult } from "@/lib/lineupOptimizer";
import { applyPick, diffLineups, slotLocked, slotOptions, type EditCtx } from "@/lib/lineupEdit";
import { TIER_LABELS } from "@/lib/players";
import { type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { setStarters } from "@/lib/sleeperWrite";
import { irAllowed } from "@/lib/bulkPlan";
import { preflightRosters, fetchLiveLeague } from "@/lib/liveRosters";
import { runBulkOps, opsSummaryExtra } from "@/lib/bulkOps";
import { kickoffSlot, kickoffSlotLabel } from "@/lib/kickoffSlot";
import type { PlayerMap, ProjectionMap } from "@/lib/types";
import { scoringKey } from "@/lib/scoringKey";
import type { PlayerPrefs } from "@/lib/playerPrefs";
import type { LineupLeague } from "./LineupManager";
import { StatCard, StatCardGrid } from "./StatCard";
import { CardCheck, LeagueHead, SwapLine } from "./WaiverUi";
import { BulkConfirm, StatusCell } from "./BulkConfirm";
import { useRefreshLeagues } from "./useRefreshLeagues";
import { useCuratedRanks } from "./useCuratedRanks";
import { useWillPlay } from "@/lib/willPlay";

// Statuses that score nothing this week. Doubtful/Questionable stay
// eligible (they might play) and are just flagged next to the name.
const OUT_STATUSES = new Set(["Out", "IR", "PUP", "Sus", "COV", "NA", "DNR"]);

// NFL regular season is 18 weeks (17 games + 1 bye per team) — the practical
// ceiling for "which week", including "All weeks".
const LAST_WEEK = 18;

// Real kickoff window (Thu / Fri / Sat / Sun early / Sun late / Mon), judged in Pacific time from the same ISO kickoff
// times used for lock checks — see lib/kickoffSlot.ts. (It used to use the browser's own time zone.)
const dayOfWeek = kickoffSlot;

// Long-term designations that keep a player out of LATER weeks' lineups. "Out" / "COV" are this week's status and
// are assumed over by a later week (toggle below), so they're not in here.
const LONG_TERM_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);
// Out tags a "Mark: will play" can override (short-term — often last week's tag). Long-term statuses can't.
const OVERRIDABLE_TAGS = new Set(["Out", "COV"]);

// "Set ahead" covers the rest of the regular season. Week 18 is deliberately excluded (most leagues' playoffs end by 17).
const AHEAD_LAST = 17;

interface WeekData {
  proj: ProjectionMap;
  raw: Record<string, RawProjection> | null; // full feed → each league scored with its own scoring_settings
  kickoffs: Record<string, string>;
  loadedAt: number;
}

interface Row {
  key: string;
  week: number;
  leagueId: string;
  leagueName: string;
  rosterId: number;
  slotCodes: string[];
  scoring: "pts_ppr" | "pts_half_ppr" | "pts_std";
  proj: (id: string) => number; // this league projected points for this week (its own scoring)
  result: OptimizeResult;
}


export default function BulkOptimize({
  leagues: allLeagues,
  pmap,
  token,
  currentWeek,
  season,
  prefs,
  prefsDirty,
  onEditPrefs,
  onSent,
  autoAhead = false,
}: {
  leagues: LineupLeague[];
  pmap: PlayerMap | null;
  token: string | null;
  currentWeek: number;
  season: string;
  prefs: PlayerPrefs;
  prefsDirty: boolean;
  onEditPrefs: () => void;
  // Called after at least one lineup was sent, so the page can re-read live rosters.
  onSent?: () => void;
  // Opened from Set lineups' "Set future weeks" button: start the one-click flow by highest projection straight away.
  autoAhead?: boolean;
}) {
  // Which week(s) to optimize: a single real week number, or every remaining
  // week of the season (currentWeek..18) at once — e.g. setting lineups a
  // week or more ahead of time from this week's projections, to revisit
  // closer to game time as they firm up.
  // Optionally limit everything below (Set weeks, the table, the boards, what is sent) to a few leagues you pick.
  const [onlyIds, setOnlyIds] = useState<string[]>([]);
  const [leagueQuery, setLeagueQuery] = useState("");
  const leagues = useMemo(() => (onlyIds.length === 0 ? allLeagues : allLeagues.filter((l) => onlyIds.includes(l.league.id))), [allLeagues, onlyIds]);
  const leagueMatches = useMemo(() => {
    const q = leagueQuery.trim().toLowerCase();
    if (!q) return [];
    return allLeagues.filter((l) => l.roster && !onlyIds.includes(l.league.id) && l.league.name.toLowerCase().includes(q)).slice(0, 8);
  }, [allLeagues, leagueQuery, onlyIds]);
  // Leagues whose active roster (everyone not on IR) is bigger than the league allows — Sleeper won't accept a lineup change there
  // until a player is dropped, so the batch would fail for them. Uses the live-merged rosters.
  const overLimit = useMemo(
    () =>
      allLeagues
        .filter((l) => l.roster && isLiveLeague(l.league.status) && l.rosterPositions.length > 0)
        .map((l) => ({ l, over: l.roster!.players.length - l.roster!.reserve.length - l.rosterPositions.length }))
        .filter((x) => x.over > 0)
        .sort((a, b) => b.over - a.over),
    [allLeagues]
  );
  const [selectedWeek, setSelectedWeek] = useState<number | "all" | "ahead">(currentWeek);
  const weeksToShow = useMemo(
    () =>
      selectedWeek === "all"
        ? Array.from({ length: Math.max(0, LAST_WEEK - currentWeek + 1) }, (_, i) => currentWeek + i)
        : selectedWeek === "ahead"
          ? Array.from({ length: Math.max(0, AHEAD_LAST - currentWeek) }, (_, i) => currentWeek + 1 + i)
          : [Math.max(selectedWeek, currentWeek)], // a week that has since been played rolls forward to the current one
    [selectedWeek, currentWeek]
  );

  const [weekData, setWeekData] = useState<Record<number, WeekData>>({});
  const [loadError, setLoadError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const missing = weeksToShow.filter((w) => !(w in weekData));
    if (missing.length === 0) return;
    let cancelled = false;
    Promise.all(
      missing.map((w) =>
        Promise.all([getProjections(season, w), getWeekKickoffs(season, w).catch(() => ({})), getRawProjections(season, w).catch(() => null)]).then(
          ([proj, kickoffs, raw]): [number, WeekData] => [w, { proj, raw, kickoffs, loadedAt: Date.now() }]
        )
      )
    )
      .then((entries) => {
        if (cancelled) return;
        setWeekData((prev) => {
          const next = { ...prev };
          for (const [w, data] of entries) next[w] = data;
          return next;
        });
        setLoadError("");
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : "Couldn't load projections.");
      });
    return () => {
      cancelled = true;
    };
    // reloadTick forces a refetch of the currently-selected week(s) by
    // clearing them from weekData first (see the Reload handler below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, weeksToShow, reloadTick]);

  const reload = () => {
    setWeekData((prev) => {
      const next = { ...prev };
      for (const w of weeksToShow) delete next[w];
      return next;
    });
    setReloadTick((t) => t + 1);
  };

  const [deselected, setDeselected] = useState<Set<string>>(new Set());
  const [status, setStatus] = useState<Record<string, TaskStatus>>({});
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState("");
  const abortRef = useRef({ aborted: false });
  const refresh = useRefreshLeagues();

  // "rankings": your /admin order decides who starts (projections only order
  // players you haven't ranked); "projections": pure best projection. The
  // My players priority/avoid lists apply in both.
  const [mode, setMode] = useState<"rankings" | "tiers" | "projections">("rankings");
  const ranks = useCuratedRanks();
  // Hides lineup changes whose net projection goes DOWN (a ranking or priority
  // is being followed at a projected cost). Off by default so nothing is
  // hidden without you choosing it.
  const [hideLosing, setHideLosing] = useState(false);
  // Keeps a real Thu/Fri/Sat RB/WR out of FLEX (that slot is only ever filled
  // by a Sun/Mon player) and, among close calls, prefers starting the
  // earlier-locking player in his own slot first — Thu > Fri > Sat > Sun >
  // Mon. On by default per the roster-lock strategy this exists for; off
  // reverts to a pure points/rank optimizer with no day awareness, to
  // compare side by side.
  const [lockEarlyFlex, setLockEarlyFlex] = useState(true);
  // For weeks AFTER the current one, a player listed Out/COV today is assumed to be back (only IR/PUP/Sus/NA/DNR keep him
  // out) — otherwise one short injury would bench him for the whole rest of the season. Visible, and switchable.
  const [futureHealthy, setFutureHealthy] = useState(true);
  // The one-click "set the rest of the season" flow: after the lineups are computed, open the single confirm automatically.
  const [autoConfirm, setAutoConfirm] = useState(false);
  // How the one-click "Set weeks" ranks players. Highest projection by default; pick your tiers / exact rankings to follow your own order.
  // Default = highest projection (owner, 2026-10: "set my lineups … with highest projections … 1 button").
  const [aheadMode, setAheadMode] = useState<"rankings" | "tiers" | "projections">("projections");
  const isOutStatus = (week: number, inj: string | null | undefined, id?: string) =>
    !!inj && !(week === currentWeek && id && overrides(id, inj)) && (week > currentWeek && futureHealthy ? LONG_TERM_OUT.has(inj) : OUT_STATUSES.has(inj));
  const unavailableForWeek = (week: number, id: string) => {
    const e = pmap?.[id];
    if (!e) return true;
    if (week === currentWeek && doubts.has(id)) return true;
    if (isOutStatus(week, e.inj, id)) return true;
    return !!e.t && BYE_WEEKS_2026[e.t] === week;
  };
  const ranksPending = mode !== "projections" && !ranks;
  const allWeeksLoading = weeksToShow.some((w) => !(w in weekData));

  // "Your call" answers for this run: when the optimizer starts a player you rank BELOW a bench player, you pick who you
  // prefer. Keyed "inId>benchId" (same two players decide every league at once); value = who you chose.
  const [calls, setCalls] = useState<Record<string, string>>({});
  // Players YOU think won't play this week (usually Questionable/Doubtful): treated as unavailable for the current week, so the
  // optimizer picks the best replacement from your rankings + Sleeper projections. Per-run only.
  const [doubtIds, setDoubtIds] = useState<string[]>([]);
  const doubts = useMemo(() => new Set(doubtIds), [doubtIds]);
  // Players YOU think WILL play despite an Out / Doubtful tag (often last week's tag): treated as playable this week, here and on
  // Set lineups. Saved per browser for this week (lib/willPlay.ts).
  const { willPlay, toggleWillPlay, overrides } = useWillPlay(currentWeek);
  // A ticking clock (once a minute) so "has his game started yet?" stays current while the page is open.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const toggleDoubt = (id: string) => setDoubtIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  // For a "won't play" player you can also pick the replacement yourself (otherwise the optimizer's recommendation is used).
  const [replaceWith, setReplaceWith] = useState<Record<string, string>>({});
  const forcedStart = useMemo(() => {
    const m = new Set<string>();
    for (const [d, rid] of Object.entries(replaceWith)) if (rid && doubts.has(d)) m.add(rid);
    for (const [k, winner] of Object.entries(calls)) {
      const [inId, benchId] = k.split(">");
      if (winner === benchId) m.add(benchId);
      else if (winner === inId) m.add(inId);
    }
    return m;
  }, [calls, replaceWith, doubts]);
  const priorityIndex = useMemo(() => new Map(prefs.priority.map((id, i) => [id, i])), [prefs.priority]);
  const avoidSet = useMemo(() => new Set(prefs.avoid), [prefs.avoid]);
  const flexFirstIndex = useMemo(() => new Map(prefs.flexFirst.map((id, i) => [id, i])), [prefs.flexFirst]);
  const neverStartSet = useMemo(() => new Set(prefs.neverStart), [prefs.neverStart]);

  const { rows, lockedCount, unavailableCount } = useMemo(() => {
    const out: Row[] = [];
    let locked = 0;
    let unavailable = 0;
    if (!pmap || allWeeksLoading || ranksPending) return { rows: out, lockedCount: 0, unavailableCount: 0 };

    for (const week of weeksToShow) {
      const wd = weekData[week];
      if (!wd) continue;
      // Without that week's projections or schedule there is nothing safe to compute: no projections would rank everyone at
      // 0 points, and no kickoff times would hide started games and the Thu/Fri/Sat FLEX rule. Skip the week (and say so).
      if (Object.keys(wd.proj).length === 0 || Object.keys(wd.kickoffs).length === 0) continue;
      const { proj, kickoffs, loadedAt } = wd;
      const isUnavailable = (id: string) => {
        const e = pmap[id];
        if (!e) return true;
        if (week === currentWeek && doubts.has(id)) return true;
        if (e.inj && !(week === currentWeek && overrides(id, e.inj)) && (week > currentWeek && futureHealthy ? LONG_TERM_OUT.has(e.inj) : OUT_STATUSES.has(e.inj))) return true;
        return !!e.t && BYE_WEEKS_2026[e.t] === week;
      };
      const isLocked = (id: string) => {
        const team = pmap[id]?.t;
        const ko = team ? kickoffs[team] : undefined;
        return !!ko && Date.parse(ko) <= loadedAt;
      };
      const gameDay = (id: string) => {
        const team = pmap[id]?.t;
        return dayOfWeek(team ? kickoffs[team] : undefined);
      };

      for (const l of leagues) {
        if (!l.roster) continue;
        const key = scoringKey(l.league.settings);
        const slotCodes = buildStartingSlots(l.rosterPositions).map((s) => s.code);
        if (slotCodes.length === 0) continue;
        const candidates = l.roster.players.filter((id) => !l.roster!.reserve.includes(id));
        const P = makeProjector(wd.raw, proj, l.league.settings);
        const result = optimizeLineup({
          slotCodes,
          starters: l.roster.starters,
          candidates,
          posOf: (id) => pmap[id]?.p ?? null,
          points: P,
          // A player projected 0 (inactive / no projection) is never swapped in — and one already starting is replaced if anyone
          // else can play. (Sleeper projects 0 for players it expects to miss the game.)
          unavailable: (id) => isUnavailable(id) || P(id) <= 0,
          locked: isLocked,
          priorityRank: (id) => (forcedStart.has(id) ? 0 : priorityIndex.get(id)),
          avoid: (id) => avoidSet.has(id),
          neverStart: (id) => neverStartSet.has(id),
          flexFirst: (id) => flexFirstIndex.get(id),
          // "rankings" = your exact list order; "tiers" = only your TIER decides, so players in the same tier are split by
          // projection (a tier step is 100 positions, far larger than any projection gap, so tiers never cross).
          rankOrder:
            mode === "rankings"
              ? (id) => ranks?.get(id)?.order
              : mode === "tiers"
                ? (id) => {
                    const t = ranks?.get(id)?.tier;
                    return t ? (t - 1) * 100 : undefined;
                  }
                : undefined,
          gameDay: lockEarlyFlex ? gameDay : undefined,
          kickoffMs: lockEarlyFlex ? (id) => (() => { const k = pmap[id]?.t ? kickoffs[pmap[id].t] : undefined; const t = k ? Date.parse(k) : NaN; return Number.isFinite(t) ? t : undefined; })() : undefined,
        });
        for (const id of candidates) {
          if (isLocked(id)) locked += 1;
          else if (isUnavailable(id)) unavailable += 1;
        }
        // A change can come from a preference even when it costs projected
        // points, so key on "is there a change", not on positive gain.
        if (result.changes.length > 0 && !(hideLosing && result.gain < -0.05)) {
          out.push({ key: `${l.league.id}:${week}`, week, leagueId: l.league.id, leagueName: l.league.name, rosterId: l.roster.rosterId, slotCodes, scoring: key, proj: P, result });
        }
      }
    }
    out.sort((a, b) => a.week - b.week || b.result.gain - a.result.gain);
    return { rows: out, lockedCount: locked, unavailableCount: unavailable };
  }, [leagues, pmap, weekData, weeksToShow, allWeeksLoading, doubts, forcedStart, priorityIndex, avoidSet, neverStartSet, flexFirstIndex, mode, ranks, ranksPending, hideLosing, lockEarlyFlex, futureHealthy, currentWeek, overrides]);

  // Players the optimizer starts although you rank someone at the same position HIGHER who sits (and is healthy). Grouped by the
  // pair so one answer settles every league; skipped once answered.
  const conflicts = useMemo(() => {
    if (!pmap || !ranks) return [];
    // Ask when it's a toss-up on YOUR board: same tier, or within a few spots of each other (then your order alone is a coin flip).
    const CLOSE = 6;
    const tossUp = (a: string, b: string) => {
      const ra = ranks.get(a), rb = ranks.get(b);
      return !!ra && !!rb && (ra.tier === rb.tier || Math.abs(ra.order - rb.order) <= CLOSE);
    };
    const better = (a: string, b: string) => {
      const ra = ranks.get(a), rb = ranks.get(b);
      if (!ra) return false;
      if (!rb) return true;
      return mode === "tiers" ? ra.tier < rb.tier : ra.order < rb.order;
    };
    const groups = new Map<string, { inId: string; benchId: string; leagues: Set<string>; weeks: Set<number> }>();
    for (const r of rows) {
      const lg = leagues.find((l) => l.league.id === r.leagueId);
      if (!lg?.roster) continue;
      const wd = weekData[r.week];
      if (!wd) continue;
      const starting = new Set(r.result.starters);
      const bench = lg.roster.players.filter((id) => !lg.roster!.reserve.includes(id) && !starting.has(id));
      for (const c of r.result.changes) {
        if (!c.in) continue;
        for (const b of bench) {
          if (pmap[b]?.p !== pmap[c.in]?.p) continue;
          if (neverStartSet.has(b) || avoidSet.has(b) || priorityIndex.has(c.in)) continue;
          if (unavailableForWeek(r.week, b)) continue;
          // A player whose game has started or finished is already decided — never ask about him (or the player he'd replace).
          const started = (id: string) => {
            const t = pmap[id]?.t;
            const ko = t ? wd.kickoffs[t] : undefined;
            return !!ko && Date.parse(ko) <= Math.max(nowMs, wd.loadedAt);
          };
          if (started(b) || started(c.in)) continue;
          // Projections-only mode: ask whenever you rank the bench player higher. Your-rankings / tiers modes already follow your
          // order, so only ask when the two are a toss-up (same tier or close).
          if (mode === "projections" ? !(better(b, c.in) || tossUp(b, c.in)) : !tossUp(b, c.in)) continue;
          const key = c.in + ">" + b;
          if (key in calls) continue;
          const g = groups.get(key) ?? { inId: c.in, benchId: b, leagues: new Set<string>(), weeks: new Set<number>() };
          g.leagues.add(r.leagueId);
          g.weeks.add(r.week);
          groups.set(key, g);
        }
      }
    }
    return [...groups.entries()].map(([key, g]) => ({ key, ...g })).sort((a, b) => b.leagues.size - a.leagues.size).slice(0, 12);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, ranks, mode, pmap, leagues, weekData, calls, neverStartSet, avoidSet, priorityIndex, futureHealthy, nowMs]);

  // The Questionable/Doubtful board: every such player on your rosters (current week, game not started), how many leagues start him, and —
  // once you mark him "won't play" — who the optimizer starts in his place and in how many leagues.
  const doubtBoard = useMemo(() => {
    const wd = weekData[currentWeek];
    if (!pmap || !wd) return [];
    const info = new Map<string, { id: string; leagues: number; starting: number }>();
    // Who the proposed lineups start this week, so a Questionable/Doubtful player the optimizer is ABOUT to start shows up too.
    const proposed = new Map<string, Set<string>>();
    for (const r of rows) if (r.week === currentWeek) proposed.set(r.leagueId, new Set(r.result.starters));
    for (const l of leagues) {
      if (!l.roster) continue;
      for (const id of l.roster.players) {
        if (l.roster.reserve.includes(id)) continue;
        const inj = pmap[id]?.inj;
        if (!(inj || doubts.has(id))) continue; // any injury designation — Questionable, Doubtful, Out, …
        const t = pmap[id]?.t;
        const ko = t ? wd.kickoffs[t] : undefined;
        if (ko && Date.parse(ko) <= Math.max(nowMs, wd.loadedAt)) continue;
        if (t && BYE_WEEKS_2026[t] === currentWeek) continue;
        const e = info.get(id) ?? { id, leagues: 0, starting: 0 };
        e.leagues += 1;
        if (l.roster.starters.includes(id) || proposed.get(l.league.id)?.has(id)) e.starting += 1;
        info.set(id, e);
      }
    }
    return [...info.values()].filter((e) => e.starting > 0 || doubts.has(e.id) || willPlay.has(e.id)).sort((a, b) => b.starting - a.starting).slice(0, 40);
  }, [leagues, pmap, weekData, currentWeek, doubts, nowMs, rows, willPlay]);
  // Candidate replacements for each doubted player: healthy bench players at his position across the leagues that start him.
  const replacementOptions = useMemo(() => {
    const out = new Map<string, { id: string; n: number }[]>();
    if (!pmap) return out;
    for (const d of doubtBoard) {
      const tally = new Map<string, number>();
      for (const l of leagues) {
        if (!l.roster || !l.roster.starters.includes(d.id)) continue;
        for (const id of l.roster.players) {
          if (id === d.id || l.roster.reserve.includes(id) || l.roster.starters.includes(id)) continue;
          if (pmap[id]?.p !== pmap[d.id]?.p) continue;
          if (neverStartSet.has(id) || doubts.has(id) || unavailableForWeek(currentWeek, id)) continue;
          tally.set(id, (tally.get(id) ?? 0) + 1);
        }
      }
      const rankOf = (id: string) => ranks?.get(id)?.order ?? 9999;
      out.set(d.id, [...tally.entries()].map(([id, n]) => ({ id, n })).sort((a, b) => rankOf(a.id) - rankOf(b.id) || b.n - a.n).slice(0, 10));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doubtBoard, leagues, pmap, ranks, neverStartSet, doubts, overrides]);
  const replacementsFor = (id: string) => {
    const tally = new Map<string, number>();
    let empty = 0;
    for (const r of rows) {
      if (r.week !== currentWeek) continue;
      for (const c of r.result.changes) {
        if (c.out !== id) continue;
        if (c.in) tally.set(c.in, (tally.get(c.in) ?? 0) + 1);
        else empty += 1;
      }
    }
    return { list: [...tally.entries()].sort((a, b) => b[1] - a[1]), empty };
  };

  // This week, every league where a player you rank higher is stuck on the bench because the slot he'd take is held by a starter whose
  // game already kicked off. Independent of whether Optimize proposes anything for that league.
  const lockedOut = useMemo(() => {
    const wd = weekData[currentWeek];
    if (!pmap || !ranks || !wd || Object.keys(wd.kickoffs).length === 0) return [];
    const isLockedNow = (id: string) => {
      const t = pmap[id]?.t;
      const ko = t ? wd.kickoffs[t] : undefined;
      return !!ko && Date.parse(ko) <= Math.max(nowMs, wd.loadedAt);
    };
    const res: { leagueId: string; leagueName: string; notes: string[] }[] = [];
    for (const l of leagues) {
      if (!l.roster || !isLiveLeague(l.league.status)) continue;
      const slotCodes = buildStartingSlots(l.rosterPositions).map((s) => s.code);
      if (slotCodes.length === 0) continue;
      const key = scoringKey(l.league.settings);
      const reserve = new Set(l.roster.reserve);
      const cands = l.roster.players.filter((id) => !reserve.has(id));
      const lineup = l.roster.starters;
      const notes: string[] = [];
      lineup.slice(0, slotCodes.length).forEach((occ, idx) => {
        if (!occ || occ === "0" || !isLockedNow(occ)) return;
        const occRank = ranks.get(occ)?.order ?? 9999;
        const elig = eligiblePositions(slotCodes[idx]);
        const best = cands
          .filter((id) => !lineup.includes(id) && !isLockedNow(id) && !neverStartSet.has(id) && !unavailableForWeek(currentWeek, id) && (wd.proj[id]?.[key] ?? 0) > 0 && elig.includes(pmap[id]?.p ?? ""))
          .filter((id) => (ranks.get(id)?.order ?? 9999) < occRank)
          .sort((a, b) => (ranks.get(a)?.order ?? 9999) - (ranks.get(b)?.order ?? 9999))[0];
        if (best) notes.push(`${pmap[best]?.n ?? best} (#${(ranks.get(best)?.order ?? 0) + 1}) is on your bench behind ${pmap[occ]?.n ?? occ} (#${(ranks.get(occ)?.order ?? 0) + 1}) in ${slotCodes[idx]}`);
      });
      if (notes.length) res.push({ leagueId: l.league.id, leagueName: l.league.name, notes });
    }
    return res;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leagues, pmap, ranks, weekData, currentWeek, nowMs, neverStartSet, doubts, futureHealthy, overrides]);
  const unusableWeeks = weeksToShow.filter((w) => {
    const wd = weekData[w];
    return !!wd && (Object.keys(wd.proj).length === 0 || Object.keys(wd.kickoffs).length === 0);
  });

  // ── Manual lineup edits: "put THIS player in my FLEX" ──
  // The optimizer proposes; any unlocked slot can be overridden from a dropdown, and every pick is checked by
  // lib/lineupEdit.ts (healthy, not locked, not never-start, position-eligible, swap-legal). Edits are keyed by
  // row and discarded when the mode / week / FLEX-lock setting changes, since the proposal underneath changed.
  const leagueById = useMemo(() => new Map(leagues.map((l) => [l.league.id, l])), [leagues]);
  const editSig = `${mode}|${lockEarlyFlex}|${selectedWeek}|${futureHealthy}`;
  const [edits, setEdits] = useState<{ sig: string; byKey: Record<string, { starters: string[]; roster: string }> }>({ sig: "", byKey: {} });
  const rosterSigOf = (leagueId: string) => {
    const ro = leagueById.get(leagueId)?.roster;
    return ro ? [...ro.players].sort().join(",") + "|" + [...ro.reserve].sort().join(",") + "|" + ro.starters.join(",") : "";
  };
  // An edit is only valid for the roster it was made on: if a live reload changed the roster, it is dropped.
  const editsByKey = edits.sig === editSig ? edits.byKey : {};
  const [openEdit, setOpenEdit] = useState<Set<string>>(new Set());
  const unavailableFor = (week: number, id: string) => {
    const e = pmap?.[id];
    if (!e) return true;
    if (week === currentWeek && doubts.has(id)) return true;
    if (isOutStatus(week, e.inj, id)) return true;
    return !!e.t && BYE_WEEKS_2026[e.t] === week;
  };
  const lockedFor = (week: number, id: string) => {
    const wd = weekData[week];
    const team = pmap?.[id]?.t;
    const ko = team && wd ? wd.kickoffs[team] : undefined;
    return !!ko && !!wd && Date.parse(ko) <= wd.loadedAt;
  };
  const ctxFor = (r: Row): EditCtx | null => {
    const l = leagueById.get(r.leagueId);
    if (!l?.roster || !pmap) return null;
    const reserve = new Set(l.roster.reserve);
    return {
      slotCodes: r.slotCodes,
      candidates: l.roster.players.filter((id) => !reserve.has(id)),
      posOf: (id) => pmap[id]?.p ?? null,
      unavailable: (id) => unavailableFor(r.week, id) || r.proj(id) <= 0,
      locked: (id) => lockedFor(r.week, id),
      neverStart: (id) => neverStartSet.has(id),
    };
  };
  // What will actually be sent for a row: the optimizer's lineup, or the owner's hand-edited one.
  const view = (r: Row) => {
    const edit = editsByKey[r.key];
    const starters = edit && edit.roster === rosterSigOf(r.leagueId) ? edit.starters : undefined;
    if (!starters) {
      return { starters: r.result.starters, changes: r.result.changes, currentPoints: r.result.currentPoints, optimalPoints: r.result.optimalPoints, gain: r.result.gain, edited: false };
    }
    const current = leagueById.get(r.leagueId)?.roster?.starters ?? [];
    const pts = (ids: string[]) =>
      ids.slice(0, r.slotCodes.length).reduce(
        (sum, id) => sum + (!id || id === "0" || unavailableFor(r.week, id) ? 0 : r.proj(id)),
        0
      );
    const cur = pts(current);
    const opt = pts(starters);
    return { starters, changes: diffLineups(r.slotCodes, current, starters), currentPoints: cur, optimalPoints: opt, gain: opt - cur, edited: true };
  };
  const pickSlot = (r: Row, slotIdx: number, id: string) => {
    const ctx = ctxFor(r);
    if (!ctx) return;
    const next = applyPick(ctx, view(r).starters, slotIdx, id);
    if (next) setEdits({ sig: editSig, byKey: { ...editsByKey, [r.key]: { starters: next, roster: rosterSigOf(r.leagueId) } } });
  };
  const resetEdit = (r: Row) => {
    const rest = { ...editsByKey };
    delete rest[r.key];
    setEdits({ sig: editSig, byKey: rest });
  };

  // "Why wasn't my better-ranked player started?" — a slot whose occupant's game already kicked off can't change, even when a
  // bench player you rank higher could play there. Spell those out so a locked starter never looks like the tool's choice.
  const lockedNotes = (r: Row): string[] => {
    if (!ranks) return [];
    const ctx = ctxFor(r);
    if (!ctx) return [];
    const lineup = view(r).starters;
    const out: string[] = [];
    lineup.slice(0, r.slotCodes.length).forEach((occ, idx) => {
      if (!occ || occ === "0" || !slotLocked(ctx, lineup, idx)) return;
      const occRank = ranks.get(occ)?.order ?? 9999;
      const elig = eligiblePositions(r.slotCodes[idx]);
      const better = ctx.candidates
        .filter((id) => !lineup.includes(id) && !ctx.unavailable(id) && !ctx.locked(id) && !ctx.neverStart?.(id) && elig.includes(ctx.posOf(id) ?? ""))
        .filter((id) => (ranks.get(id)?.order ?? 9999) < occRank)
        .sort((a, b) => (ranks.get(a)?.order ?? 9999) - (ranks.get(b)?.order ?? 9999))[0];
      if (better) out.push(`${name(better)} (${rankLabel(better)}) sits behind ${name(occ)} (${rankLabel(occ)}) in ${r.slotCodes[idx]} — ${name(occ)}'s game already started, so that slot is locked and can't be changed.`);
    });
    return out.slice(0, 3);
  };

  const finished = (r: Row) => status[r.key]?.kind === "done";
  // Only draw a page of cards at a time: "weeks N–17" is 2,000+ league-weeks, and drawing every card (with photos) froze/crashed the browser.
  const PAGE = 40;
  const [cardPage, setCardPage] = useState<{ rows: typeof rows; n: number }>({ rows, n: PAGE });
  const cardsShown = cardPage.rows === rows ? cardPage.n : PAGE;
  const selectedRows = rows.filter((r) => !deselected.has(r.key) && !finished(r) && view(r).changes.length > 0);
  const totalGain = rows.reduce((s, r) => s + view(r).gain, 0);
  const swapCount = rows.reduce((s, r) => s + view(r).changes.length, 0);
  // Current lineups (as set on Sleeper right now) with a starter who can't score this week.
  const lineupIssues = (() => {
    const out = { leagues: 0, out: 0, bye: 0, empty: 0 };
    if (!pmap) return out;
    for (const l of leagues) {
      if (!l.roster) continue;
      let hit = false;
      for (const id of l.roster.starters) {
        if (!id || id === "0") {
          out.empty++;
          hit = true;
          continue;
        }
        const p = pmap[id];
        if (p && BYE_WEEKS_2026[p.t] === currentWeek) {
          out.bye++;
          hit = true;
        } else if (p?.inj && /^(out|ir|pup|sus|doubtful)/i.test(p.inj)) {
          out.out++;
          hit = true;
        }
      }
      if (hit) out.leagues++;
    }
    return out;
  })();
  const questionableStarting = doubtBoard.filter((d) => pmap?.[d.id]?.inj === "Questionable").reduce((s, d) => s + d.starting, 0);
  // The one-click flow opens the confirm by itself as soon as the lineups are ready.
  const aheadReady = !allWeeksLoading && !ranksPending;
  // The one-click flow opens the confirm as soon as the lineups are computed. Close / same-tier picks ("Your call") are
  // optional: over 2,000+ league-weeks there are always some (12 shown at a time, more appear as you answer), so waiting on
  // them made the button look dead (owner, 2026-10-11: "i click and nothing happens").
  const showConfirm = (confirming || autoConfirm) && !running && aheadReady && selectedRows.length > 0;
  const confirmRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (autoConfirm && showConfirm) confirmRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [autoConfirm, showConfirm]);
  const runAhead = (modeOverride?: "rankings" | "tiers" | "projections") => {
    const m = modeOverride ?? aheadMode;
    if (modeOverride) setAheadMode(modeOverride);
    // Highest Sleeper projection each week, FLEX never holding a Thu–Sat game (hard rule), early-Sunday games leaning to
    // true slots and later Sunday / Monday leaning to FLEX (tie-breaks only). Your Priority / Avoid / Never-start lists
    // still apply; nothing is sent until you confirm the summary.
    setMode(m);
    setLockEarlyFlex(true);
    setHideLosing(false);
    setDeselected(new Set());
    setSelectedWeek("ahead");
    setAutoConfirm(true);
  };
  // ?ahead=1 (from Set lineups): weeks after this one only, highest projection; still nothing sends until the confirm.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoAhead || autoStarted.current || !token || currentWeek >= AHEAD_LAST) return;
    autoStarted.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time start requested by the link
    runAhead("projections");
  }, [autoAhead, token, currentWeek]); // eslint-disable-line react-hooks/exhaustive-deps
  const name = (id: string | null) => (id ? pmap?.[id]?.n ?? id : "empty");
  const flag = (id: string | null) => {
    if (!id) return "";
    const inj = pmap?.[id]?.inj;
    const health = inj === "Questionable" ? " (Q)" : inj === "Doubtful" ? " (D)" : "";
    return `${priorityIndex.has(id) ? " ★" : neverStartSet.has(id) ? " ⛔" : avoidSet.has(id) ? " ⊘" : flexFirstIndex.has(id) ? " ⇄" : ""}${health}`;
  };
  // Show both sides of every swap with the numbers behind it (your ranking
  // and Sleeper's projection), so it's clear why each move is proposed.
  const rankLabel = (id: string) => {
    const rk = ranks?.get(id);
    return rk ? `#${rk.order + 1}` : "unranked";
  };
  const who = (r: Row, id: string | null) =>
    id ? `${name(id)}${flag(id)} (${rankLabel(id)} · ${r.proj(id).toFixed(1)})` : "empty";
  const reason = (r: Row, c: { out: string | null; in: string | null }) => {
    if (c.in && priorityIndex.has(c.in)) return "your priority";
    if (c.out && neverStartSet.has(c.out)) return "never start";
    if (c.out && avoidSet.has(c.out)) return "avoid list";
    const outInj = c.out ? pmap?.[c.out]?.inj : null;
    const outTeam = c.out ? pmap?.[c.out]?.t : null;
    if (c.out && ((outInj && OUT_STATUSES.has(outInj)) || (outTeam && BYE_WEEKS_2026[outTeam] === r.week))) {
      return "replacing an unavailable player";
    }
    if (mode === "tiers" && c.in) {
      const ti = ranks?.get(c.in)?.tier;
      const to = c.out ? ranks?.get(c.out)?.tier : undefined;
      if (ti !== undefined && (to === undefined || ti < to)) return "better tier";
      return "same tier — higher projection";
    }
    if (mode === "rankings" && c.in) {
      const ri = ranks?.get(c.in)?.order;
      const ro = c.out ? ranks?.get(c.out)?.order : undefined;
      if (ri !== undefined && (ro === undefined || ri < ro)) return "ranked higher";
    }
    return "higher projection";
  };
  const swapItems = (r: Row) =>
    view(r).changes.map((c, _i, all) => {
      const moved = !!c.in && all.some((o) => o.out === c.in);
      const why = view(r).edited ? "your pick" : moved ? "slot move" : reason(r, c);
      const tone: "up" | "hurt" | "down" | "" =
        why === "replacing an unavailable player" || why === "never start" ? "hurt" : why === "slot move" || why === "your pick" ? "" : "up";
      return { c, why, tone, moved };
    });
  const subOf = (r: Row, id: string | null) =>
    id ? `${pmap?.[id]?.p ?? ""} · ${rankLabel(id)} · ${r.proj(id).toFixed(1)} pts${flag(id)}` : undefined;
  const swapText = (r: Row) =>
    view(r).changes.map((c, _i, all) => {
      // A player who leaves one slot and shows up in another is a slot shuffle (e.g. RB ↔ FLEX), not a bench/start change.
      const moved = !!c.in && all.some((o) => o.out === c.in);
      const why = view(r).edited ? "your pick" : moved ? "slot move — he's still starting, just in a different slot (kickoff-day / FLEX preference)" : reason(r, c);
      return `${c.slotCode}: ${who(r, c.out)} → ${who(r, c.in)} — ${why}`;
    });

  const toggle = (key: string) =>
    setDeselected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const start = async () => {
    if (!token) return;
    setConfirming(false);
    setAutoConfirm(false);
    setRunning(true);
    setSummary("");
    abortRef.current = { aborted: false };
    // Pre-flight: before anything is sent, re-read every affected roster from Sleeper and set aside any league that changed
    // since the proposal was built (a drop, add, IR move, or a lineup edit made in the Sleeper app) — one check per league.
    // Only the CURRENT week's lineup depends on the current starters; future-week lineups just need the same players.
    setSummary("");
    setStatus({});
    const pre = await preflightRosters(
      selectedRows.map((r) => {
        const b = leagueById.get(r.leagueId)?.roster;
        return {
          leagueId: r.leagueId,
          rosterId: r.rosterId,
          base: b ? { starters: b.starters, players: b.players, reserve: b.reserve } : null,
          strictStarters: r.week === currentWeek,
        };
      })
    );
    setSummary("");
    // Leagues Sleeper refuses ANY lineup change in until something is fixed there (owner, 2026-10-23: "this broke the whole
    // script … just skip it"): over the roster limit, or someone in an IR spot who no longer qualifies. They're skipped up
    // front (nothing sent, one clear reason per league) instead of failing once per week. Read from the fresh pre-flight
    // roster when there is one. If Sleeper still refuses a league for one of these reasons mid-run, its remaining weeks are
    // skipped too.
    const nm = (id: string) => pmap?.[id]?.n ?? id;
    const leagueBlock = new Map<string, string>();
    for (const leagueId of new Set(selectedRows.map((r) => r.leagueId))) {
      const l = leagueById.get(leagueId);
      const ro = pre[leagueId]?.fresh ?? l?.roster;
      if (!l || !ro) continue;
      const active = ro.players.length - ro.reserve.length;
      const allowed = l.rosterPositions.length;
      const stale = ro.reserve.filter((id) => !irAllowed(l.league.settings, pmap?.[id]?.inj));
      if (allowed > 0 && active > allowed)
        leagueBlock.set(leagueId, `over the roster limit (${active} active, ${allowed} allowed) — drop someone or move him to IR first`);
      else if (stale.length)
        leagueBlock.set(leagueId, `${stale.map(nm).join(", ")} ${stale.length === 1 ? "is" : "are"} in an IR spot but no longer qualif${stale.length === 1 ? "ies" : "y"} — move ${stale.length === 1 ? "him" : "them"} off IR first`);
    }
    const blockedRe = /over the roster limit|no longer IR eligible|do not own/i;
    const runtimeBlock = new Map<string, string>();
    const runRows = selectedRows.filter((r) => !leagueBlock.has(r.leagueId));
    const preSkipped = selectedRows.filter((r) => leagueBlock.has(r.leagueId));
    const tasks: BulkTask[] = runRows.map((r) => ({
      key: r.key,
      run: async () => {
        const already = runtimeBlock.get(r.leagueId);
        if (already) throw new Error(`Skipped — Sleeper refused this league earlier in the run: ${already}`);
        const p = pre[r.leagueId];
        let starters = view(r).starters;
        let note = "";
        if (p?.blocked) {
          // Later weeks don't depend on this week's lineup: if the roster changed (a drop / add / IR move), still send what we
          // can — any player who is no longer active on the roster is left out of his slot instead of skipping the whole league.
          if (r.week > currentWeek && p.fresh) {
            const active = new Set(p.fresh.players.filter((id) => !p.fresh!.reserve.includes(id)));
            let removed = 0;
            starters = starters.map((id) => (id && id !== "0" && !active.has(id) ? (removed++, "0") : id));
            if (removed > 0) note = `, ${removed} slot${removed === 1 ? "" : "s"} left empty (player no longer on roster)`;
          } else throw new Error(p.blocked);
        }
        try {
          await setStarters(token, {
            leagueId: r.leagueId,
            rosterId: r.rosterId,
            starters,
            week: r.week,
          });
        } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          if (blockedRe.test(m) && !runtimeBlock.has(r.leagueId)) runtimeBlock.set(r.leagueId, m);
          throw e;
        }
        const n = view(r).changes.length;
        return `${n} swap${n === 1 ? "" : "s"}${note}`;
      },
    }));
    const doneKeys: string[] = [];
    const rowOf = new Map(selectedRows.map((r) => [r.key, r]));
    if (preSkipped.length) {
      setStatus((prev) => {
        const next = { ...prev };
        for (const r of preSkipped) next[r.key] = { kind: "skipped", reason: `Not sent — ${leagueBlock.get(r.leagueId)}` };
        return next;
      });
    }
    const norm = (a: string[]) => a.map((id) => id || "0").join(",");
    // Shared bulk framework: duplicate guard across reloads, honest uncertain/unverified outcomes, activity log.
    // The current week is re-read to confirm the lineup stuck; later weeks aren't re-read (Sleeper has no roster for a
    // future week until it starts — checking would only add a request per league-week and report nothing useful).
    const result = await runBulkOps(
      tasks.map((t) => {
        const r = rowOf.get(t.key)!;
        const sent = view(r).starters;
        return {
          opKey: `lineup:${r.leagueId}:w${r.week}:${norm(sent)}`,
          statusKey: t.key,
          tool: "optimize",
          leagueId: r.leagueId,
          leagueName: r.leagueName,
          action: `set week ${r.week} lineup (${view(r).changes.length} change${view(r).changes.length === 1 ? "" : "s"})`,
          exec: t.run,
          check:
            r.week === currentWeek
              ? async () => {
                  const f = await fetchLiveLeague(r.leagueId, r.rosterId);
                  if (!f) return null;
                  const want = sent.filter((id) => id && id !== "0");
                  return want.every((id) => f.starters.includes(id));
                }
              : undefined,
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
    if (result.done > 0) onSent?.();
    // Re-sync just the leagues that changed so the Action Queue, banners and
    // rosters reflect it right away (keys are "leagueId" or "leagueId:playerId").
    const refreshed = result.done > 0 ? await refresh(doneKeys.map((k) => k.split(":")[0])) : null;
    const blockedNames = [...new Map([...leagueBlock.keys(), ...runtimeBlock.keys()].map((id) => [id, leagueById.get(id)?.league.name ?? id])).values()];
    const skippedAll = result.skipped + preSkipped.length;
    setSummary(
      `${result.done} lineups set${result.failed ? `, ${result.failed} failed` : ""}${
        skippedAll ? `, ${skippedAll} skipped` : ""
      }.${result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : ""}` +
        (blockedNames.length
          ? ` Skipped ${blockedNames.length} league${blockedNames.length === 1 ? "" : "s"} Sleeper won't change until you fix something there (over the roster limit, or a player in IR who no longer qualifies): ${blockedNames.slice(0, 12).join(", ")}${blockedNames.length > 12 ? ` and ${blockedNames.length - 12} more` : ""}. Fix those, then run again — the rest went through.`
          : "") +
        (refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : " Couldn't auto-refresh Fantis's data — press Refresh (top right).") +
        opsSummaryExtra(result)
    );
  };

  // The per-league editor: every unlocked slot gets a dropdown of the players who can legally go there, each shown
  // with tier · projection (· THU/FRI/SAT when his game locks early) so tier-mates are easy to tell apart.
  const renderEditor = (r: Row) => {
    const ctx = ctxFor(r);
    if (!ctx || finished(r)) return null;
    const v = view(r);
    const open = openEdit.has(r.key);
    const projOf = (id: string) => r.proj(id);
    const optionLabel = (id: string) => {
      const rk = ranks?.get(id);
      const tierTxt = rk ? `Tier ${TIER_LABELS[rk.tier - 1] ?? rk.tier}` : "unranked";
      const day = dayOfWeek(weekData[r.week]?.kickoffs[pmap?.[id]?.t ?? ""]);
      const dayTxt = day ? ` · ${kickoffSlotLabel(day)}` : "";
      return `${name(id)}${flag(id)} · ${tierTxt} · ${projOf(id).toFixed(1)}${dayTxt}`;
    };
    const tierRank = (id: string) => ranks?.get(id)?.tier ?? 99;
    return (
      <span style={{ display: "block", marginTop: 4, fontWeight: 400 }}>
        <button
          type="button"
          className="linklike"
          style={{ fontSize: 12.5 }}
          onClick={() =>
            setOpenEdit((prev) => {
              const next = new Set(prev);
              if (next.has(r.key)) next.delete(r.key);
              else next.add(r.key);
              return next;
            })
          }
        >
          {open ? "Hide lineup ▴" : "Choose players ▾"}
        </button>
        {v.edited && (
          <>
            <span className="portmeta" style={{ color: "var(--amber)", marginLeft: 8 }}>edited by you</span>{" "}
            <button type="button" className="linklike" style={{ fontSize: 12.5 }} onClick={() => resetEdit(r)}>
              Reset
            </button>
          </>
        )}
        {open && (
          <span style={{ display: "grid", gap: 6, marginTop: 8 }}>
            {r.slotCodes.map((code, i) => {
              const cur = v.starters[i];
              const locked = slotLocked(ctx, v.starters, i);
              const opts = slotOptions(ctx, v.starters, i).sort((a, b) => tierRank(a) - tierRank(b) || projOf(b) - projOf(a));
              return (
                <label key={i} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="portmeta" style={{ width: 52, flex: "none" }}>{code}</span>
                  {locked ? (
                    <span className="portmeta">{name(cur)} — game started, locked</span>
                  ) : (
                    <select
                      className="select sm"
                      style={{ flex: 1, minWidth: 0 }}
                      value={cur && cur !== "0" ? cur : "0"}
                      disabled={running}
                      onChange={(e) => pickSlot(r, i, e.target.value)}
                    >
                      {(!cur || cur === "0") && <option value="0">(empty)</option>}
                      {opts.map((id) => (
                        <option key={id} value={id}>
                          {optionLabel(id)}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
              );
            })}
          </span>
        )}
      </span>
    );
  };

  if (!pmap) return <p className="hint">Loading players…</p>;
  if (loadError) {
    return (
      <p className="hint" style={{ color: "var(--red)" }}>
        {loadError}{" "}
        <button className="linklike" onClick={reload}>Retry</button>
      </p>
    );
  }

  const weekLabel =
    selectedWeek === "all" ? `weeks ${currentWeek}–${LAST_WEEK}` : selectedWeek === "ahead" ? `weeks ${currentWeek + 1}–${AHEAD_LAST}` : `week ${selectedWeek}`;

  return (
    <>
      {overLimit.length > 0 && (
        <div className="card sync" style={{ maxWidth: "none", margin: "0 0 14px", padding: "12px 16px", borderColor: "var(--amber)" }}>
          <b style={{ color: "var(--amber)" }}>
            ⚠ {overLimit.length} league{overLimit.length === 1 ? "" : "s"} over the roster limit — {overLimit.length === 1 ? "it" : "they"}&rsquo;ll be skipped (the rest still go through)
          </b>
          <span className="portmeta" style={{ display: "block", margin: "2px 0 8px" }}>
            Active roster (not counting IR) is bigger than the league allows, so Sleeper refuses lineup changes there. Drop or move a player to IR, then Reload rosters to include it again. Counts update live.
          </span>
          {overLimit.slice(0, 40).map(({ l, over }) => (
            <div key={l.league.id} style={{ display: "flex", gap: 10, alignItems: "baseline", padding: "3px 0", borderTop: "1px solid var(--line-soft)" }}>
              <Link href={`/manager/${l.league.id}`} style={{ flex: 1 }}>
                {l.league.name}
              </Link>
              <span className="portmeta">
                {l.roster!.players.length - l.roster!.reserve.length} / {l.rosterPositions.length} — drop {over}
              </span>
            </div>
          ))}
          {overLimit.length > 40 && <span className="portmeta">…and {overLimit.length - 40} more</span>}
          <div style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="chip-filter" disabled={running} onClick={() => setOnlyIds(overLimit.map((x) => x.l.league.id))}>
              Show only these leagues
            </button>
          </div>
        </div>
      )}
      <div className="card sync" style={{ maxWidth: "none", margin: "0 0 14px", padding: "14px 16px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 360px", minWidth: 0 }}>
            <b style={{ fontSize: 15 }}>Set weeks {currentWeek + 1}–{AHEAD_LAST} in one click</b>
            <p className="hint" style={{ margin: "4px 0 0" }}>
              {aheadMode === "projections" ? "Highest Sleeper projection each week" : aheadMode === "tiers" ? "Your tiers first, then highest projection within a tier" : "Your exact rankings, then projection for anyone unranked"}. FLEX never holds a Thursday/Friday/Saturday game; early-Sunday (10 AM PT) players go in your RB/WR/TE
              slots, and later-Sunday / Monday players go in FLEX when it&rsquo;s a tie. Your Priority / Avoid / Never-start lists still apply. You&rsquo;ll see one summary
              to confirm, then it sends.
            </p>
          </div>
          <button className="btn" onClick={() => runAhead()} disabled={!token || running || currentWeek >= AHEAD_LAST}>
            {autoConfirm && !aheadReady ? "Preparing…" : `Set weeks ${currentWeek + 1}–${AHEAD_LAST}${onlyIds.length ? ` (${onlyIds.length} league${onlyIds.length === 1 ? "" : "s"})` : ""}`}
          </button>
        </div>
        {/* What the button is doing right now, next to the button (the summary itself sits further down the page). */}
        {!token ? (
          <p className="hint" style={{ margin: "8px 0 0", color: "var(--amber)" }}>Connect Sleeper (write access, top of the page) to use this button.</p>
        ) : autoConfirm && !aheadReady ? (
          <p className="hint" style={{ margin: "8px 0 0" }}>Calculating weeks {currentWeek + 1}–{AHEAD_LAST} for every league… (a few seconds)</p>
        ) : autoConfirm && selectedRows.length === 0 ? (
          <p className="hint" style={{ margin: "8px 0 0", color: "var(--mint)" }}>Every lineup for weeks {currentWeek + 1}–{AHEAD_LAST} already matches — nothing to send.</p>
        ) : showConfirm && autoConfirm ? (
          <p className="hint" style={{ margin: "8px 0 0", color: "var(--mint)" }}>
            {selectedRows.length} lineups ready.{" "}
            <button type="button" className="link" onClick={() => confirmRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>
              Review and send ↓
            </button>
          </p>
        ) : null}
        <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span className="portmeta">Rank players by (default: highest projection):</span>
          {([["projections", "Highest projection"], ["tiers", "My tiers, then projection"], ["rankings", "My exact rankings"]] as const).map(([m, label]) => (
            <button key={m} type="button" className={`chip-filter${aheadMode === m ? " on" : ""}`} disabled={running} onClick={() => setAheadMode(m)}>
              {label}
            </button>
          ))}
        </div>
        <div style={{ marginTop: 10 }}>
          <span className="portmeta">
            Leagues: <b>{onlyIds.length === 0 ? `all ${allLeagues.length}` : `only the ${onlyIds.length} you picked`}</b> — to fix just a few, search and add them:
          </span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
            <input
              className="input"
              style={{ maxWidth: 280 }}
              placeholder="Search a league to add…"
              value={leagueQuery}
              disabled={running}
              onChange={(e) => setLeagueQuery(e.target.value)}
              aria-label="Search leagues to limit Optimize to"
            />
            {onlyIds.map((id) => (
              <button key={id} type="button" className="chip-filter on" disabled={running} onClick={() => setOnlyIds((p) => p.filter((x) => x !== id))} title="Remove from the selection">
                {allLeagues.find((l) => l.league.id === id)?.league.name ?? id} ✕
              </button>
            ))}
            {onlyIds.length > 0 && (
              <button type="button" className="chip-filter" disabled={running} onClick={() => setOnlyIds([])}>
                All leagues
              </button>
            )}
          </div>
          {leagueMatches.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
              {leagueMatches.map((l) => (
                <button
                  key={l.league.id}
                  type="button"
                  className="chip-filter"
                  onClick={() => {
                    setOnlyIds((p) => [...p, l.league.id]);
                    setLeagueQuery("");
                  }}
                >
                  + {l.league.name}
                </button>
              ))}
            </div>
          )}
        </div>
        {!token && <p className="hint" style={{ margin: "8px 0 0", color: "var(--red)" }}>Connect write access above first.</p>}
      </div>
      <div className="field" style={{ margin: "0 0 12px", alignItems: "center" }}>
        <span className="portmeta">Week</span>
        <select
          className="select sm"
          value={String(selectedWeek)}
          onChange={(e) => setSelectedWeek(e.target.value === "all" ? "all" : e.target.value === "ahead" ? "ahead" : Number(e.target.value))}
        >
          {Array.from({ length: LAST_WEEK - currentWeek + 1 }, (_, i) => currentWeek + i).map((w) => (
            <option key={w} value={w}>Week {w}{w === currentWeek ? " (current)" : ""}</option>
          ))}
          <option value="ahead">Weeks {currentWeek + 1}–{AHEAD_LAST} (set ahead)</option>
          <option value="all">All weeks ({currentWeek}–{LAST_WEEK})</option>
        </select>
        {selectedWeek !== currentWeek && (
          <button
            className={`chip-filter ${futureHealthy ? "on" : ""}`}
            onClick={() => setFutureHealthy((v) => !v)}
            title="A player listed Out today is probably not out for every later week. On: only IR/PUP/Sus/NA/DNR keep a player out of later weeks."
          >
            {futureHealthy ? "Later weeks: Out/Doubtful count as healthy" : "Later weeks: Out players stay benched"}
          </button>
        )}
        <button
          className={`chip-filter ${lockEarlyFlex ? "on" : ""}`}
          onClick={() => setLockEarlyFlex((v) => !v)}
          title="Thu/Fri/Sat RB/WR go in their own slot, never FLEX — FLEX is reserved for Sun/Mon, so it stays open as long as possible"
        >
          {lockEarlyFlex ? "Locking Thu–Sat starters out of FLEX" : "Not locking early starters out of FLEX"}
        </button>
      </div>
      {allWeeksLoading ? (
        <p className="hint">Loading {weekLabel}&rsquo;s projections…</p>
      ) : (
        <>
          {/* Lineup Command summary (StatChasers-style): what's wrong now, what the optimizer would change, and one
              button that opens the same reviewed confirm as "Set N lineups" below — nothing sends without it. */}
          <StatCardGrid variant="grid">
            <StatCard
              label="Lineup issues"
              value={lineupIssues.leagues}
              valueColor={lineupIssues.leagues ? "var(--red)" : "var(--mint)"}
              sub={lineupIssues.leagues ? `${lineupIssues.out} out/IR · ${lineupIssues.bye} bye · ${lineupIssues.empty} empty` : "no starter out, on bye or empty"}
            />
            <StatCard label="Swaps available" value={swapCount} sub={`in ${rows.length} lineup${rows.length === 1 ? "" : "s"}`} />
            <StatCard
              label="Points gain"
              value={`${totalGain >= 0 ? "+" : ""}${totalGain.toFixed(1)}`}
              valueColor={totalGain > 0 ? "var(--mint)" : totalGain < 0 ? "var(--amber)" : undefined}
              sub={prefs.priority.length + prefs.avoid.length > 0 ? "projected, after your preferences" : "projected"}
            />
            <StatCard label="Questionable starters" value={questionableStarting} valueColor={questionableStarting ? "var(--amber)" : undefined} sub={`locked ${lockedCount} · out/bye ${unavailableCount}`} />
          </StatCardGrid>
          <div className="field" style={{ margin: "10px 0 0", alignItems: "center", gap: 10 }}>
            <button
              className="btn"
              disabled={!token || running || rows.filter((r) => !finished(r) && view(r).changes.length > 0).length === 0}
              onClick={() => {
                setDeselected(new Set());
                setConfirming(true);
              }}
              title={token ? "Selects every lineup with a change and opens the confirm" : "Connect write access first"}
            >
              Optimize all {rows.filter((r) => !finished(r) && view(r).changes.length > 0).length}
            </button>
            <span className="portmeta">Opens a review of every change first — nothing is sent until you confirm.</span>
          </div>
          <p className="hint" style={{ margin: "8px 0 12px" }}>
            {mode === "rankings"
              ? "Starts your highest-ranked healthy players (your exact /admin order); anyone you haven't ranked is ordered by Sleeper's projection and sits below ranked players."
              : mode === "tiers"
                ? "Starts players from your best tiers first; when several players share a tier, the higher Sleeper projection decides. Anyone you haven't ranked sits below ranked players."
                : "Starts the highest Sleeper projection at each slot, ignoring your /admin rankings."}{" "}
            Want a different player (say, who takes FLEX)? Open <b>Choose players</b> on any league and pick — every option is checked against injuries, locked games and slot rules.{" "}
            Projections are Sleeper&rsquo;s {weekLabel} numbers for each league&rsquo;s PPR / half /
            standard scoring (custom scoring like TE premium is approximated). Players whose game has
            started are locked in place; injured (Out/IR) and bye-week players are skipped. Each swap
            shows (your rank · projection) for both players. (Q) / (D) = Questionable / Doubtful.
            {selectedWeek !== currentWeek && (
              <>
                {" "}A future week&rsquo;s roster, byes and projections can still change before it&rsquo;s
                actually played. One thing that WON&rsquo;T update automatically: injury status (Out/IR/
                Doubtful/etc.) is today&rsquo;s real designation, not a forecast — a player marked out
                right now may well be healthy again by {weekLabel}, and vice versa, so a big swing here can
                just mean this week&rsquo;s injury list doesn&rsquo;t apply yet. Re-check closer to kickoff.
              </>
            )}
          </p>
          <div className="field" style={{ margin: "0 0 12px", alignItems: "center" }}>
            <span className="portmeta">Choose by</span>
            <button
              className={`chip-filter ${mode === "tiers" ? "on" : ""}`}
              onClick={() => setMode("tiers")}
              title="Your tiers decide who's preferred; players in the same tier are split by projection"
            >
              My tiers, then projection
            </button>
            <button
              className={`chip-filter ${mode === "rankings" ? "on" : ""}`}
              onClick={() => setMode("rankings")}
              title="Your exact list order decides, even between players in the same tier"
            >
              My exact rankings
            </button>
            <button className={`chip-filter ${mode === "projections" ? "on" : ""}`} onClick={() => setMode("projections")}>
              Projections only
            </button>
            <span style={{ flex: 1 }} />
            <button
              className={`chip-filter ${hideLosing ? "on" : ""}`}
              onClick={() => setHideLosing((v) => !v)}
              title="Hide lineup changes that would lower this week's projected points"
            >
              {hideLosing ? "Hiding lineups that lose projection" : "Hide lineups that lose projection"}
            </button>
          </div>
          <p className="hint" style={{ margin: "0 0 12px" }}>
            {prefs.priority.length + prefs.avoid.length + prefs.neverStart.length > 0 ? (
              <>
                Following your player preferences ({prefs.priority.length} priority, {prefs.avoid.length}{" "}
                avoid, {prefs.neverStart.length} never start): ★ = priority, ⊘ = avoid, ⛔ = never start, ⇄ = flex first.{" "}
                {prefsDirty && <span style={{ color: "var(--amber)" }}>Unsaved edits are included. </span>}
              </>
            ) : (
              <>No player preferences set — choosing purely by projection. </>
            )}
            <button className="linklike" style={{ fontSize: 13 }} onClick={onEditPrefs}>Edit My players</button>
          </p>

          {ranksPending ? (
            <p className="hint">Loading your rankings…</p>
          ) : rows.length === 0 ? (
            unusableWeeks.length > 0 ? (
              <p className="hint" style={{ color: "var(--amber)" }}>
                ⚠ Nothing computed: Sleeper projections or the game schedule couldn&rsquo;t be loaded for week{unusableWeeks.length === 1 ? "" : "s"} {unusableWeeks.join(", ")}. Press Reload to retry.
              </p>
            ) : (
              <p className="hint">Every lineup already matches your preferences and the best projections.</p>
            )
          ) : (
            <>
              {lockedOut.length > 0 && (
                <div className="card" style={{ maxWidth: "none", margin: "0 0 12px", padding: "10px 14px" }}>
                  <b>🔒 Locked out by games that already started — {lockedOut.length} league{lockedOut.length === 1 ? "" : "s"} (week {currentWeek})</b>
                  <span className="portmeta" style={{ display: "block", marginBottom: 6 }}>
                    A player you rank higher is on the bench, but the slot he&rsquo;d fill is held by a starter whose game has kicked off. Sleeper locks that slot, so
                    neither this tool nor you can change it now — this is not a ranking mistake.
                  </span>
                  {lockedOut.slice(0, 25).map((x) => (
                    <div key={x.leagueId} style={{ padding: "3px 0", borderTop: "1px solid var(--line-soft)" }}>
                      <b>{x.leagueName}</b>
                      {x.notes.map((n, i) => (
                        <span key={i} className="portmeta" style={{ display: "block" }}>{n}</span>
                      ))}
                    </div>
                  ))}
                  {lockedOut.length > 25 && <span className="portmeta">…and {lockedOut.length - 25} more</span>}
                </div>
              )}
              {doubtBoard.length > 0 && (
                <div className="card" style={{ maxWidth: "none", margin: "0 0 12px", padding: "12px 14px" }}>
                  <b>Injury board — week {currentWeek}</b>
                  <span className="portmeta" style={{ display: "block", marginBottom: 8 }}>
                    Players on your rosters with an injury designation (Questionable, Doubtful, Out…) who are starting, or are about to be started, and whose game hasn&rsquo;t started. Players listed Out are benched automatically — press &ldquo;Mark: will play&rdquo; if you think one is playing (Sleeper often keeps last week&rsquo;s tag) and he&rsquo;s started on his projection, here and on Set lineups (saved for this week). Press &ldquo;Mark: won&rsquo;t play&rdquo; for anyone you think is sitting:
                    he&rsquo;s treated as out this week and the best replacement from your rankings + Sleeper projections is started instead (shown here and in the
                    lineups below). Press it again to undo. Applies to this week only and isn&rsquo;t saved.
                  </span>
                  {doubtBoard.map((d) => {
                    const on = doubts.has(d.id);
                    const rep = on ? replacementsFor(d.id) : null;
                    const inj = pmap?.[d.id]?.inj;
                    const pr = weekData[currentWeek]?.proj[d.id];
                    return (
                      <div key={d.id} style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", padding: "8px 0", borderTop: "1px solid var(--line-soft)" }}>
                        {!on && inj && OUT_STATUSES.has(inj) ? (
                          OVERRIDABLE_TAGS.has(inj) ? (
                            <button
                              type="button"
                              className="chip-filter"
                              disabled={running}
                              aria-pressed={willPlay.has(d.id)}
                              onClick={() => toggleWillPlay(d.id)}
                              title={willPlay.has(d.id) ? "Back to benching him automatically" : `Treat ${name(d.id)} as playing this week — started on his projection instead of benched for the ${inj} tag`}
                              style={{ minWidth: 150, fontWeight: 650, ...(willPlay.has(d.id) ? { background: "var(--mint)", color: "#10131A", borderColor: "var(--mint)" } : {}) }}
                            >
                              {willPlay.has(d.id) ? "✓ Will play (undo)" : "Mark: will play"}
                            </button>
                          ) : (
                            <span className="portmeta" style={{ minWidth: 150 }}>Already out — benched automatically</span>
                          )
                        ) : (
                        <button
                          type="button"
                          className="chip-filter"
                          disabled={running}
                          aria-pressed={on}
                          onClick={() => toggleDoubt(d.id)}
                          style={{ minWidth: 150, fontWeight: 650, ...(on ? { background: "var(--red)", color: "#10131A", borderColor: "var(--red)" } : {}) }}
                        >
                          {on ? "✕ Won't play (undo)" : "Mark: won't play"}
                        </button>
                        )}
                        <span style={{ flex: 1, minWidth: 240 }}>
                          <b>{name(d.id)}</b> ({inj ?? "—"}) · {pmap?.[d.id]?.p} {pmap?.[d.id]?.t} · {rankLabel(d.id)}
                          {ranks?.get(d.id) ? ` · tier ${ranks.get(d.id)!.tier}` : ""} · {(pr?.pts_ppr ?? 0).toFixed(1)} proj
                          <span className="portmeta" style={{ display: "block" }}>
                            starting in {d.starting} of {d.leagues} league{d.leagues === 1 ? "" : "s"}
                            {rep && (rep.list.length > 0 || rep.empty > 0) && (
                              <>
                                {" "}— replaced by:{" "}
                                {rep.list.map(([id, n]) => `${name(id)} (${rankLabel(id)} · ${(weekData[currentWeek]?.proj[id]?.pts_ppr ?? 0).toFixed(1)}) ×${n}`).join(", ")}
                                {rep.empty > 0 ? `, empty slot ×${rep.empty}` : ""}
                              </>
                            )}
                            {rep && rep.list.length === 0 && rep.empty === 0 && " — no lineup change needed"}
                          </span>
                        </span>
                        {on && (replacementOptions.get(d.id)?.length ?? 0) > 0 && (
                          <select
                            value={replaceWith[d.id] ?? ""}
                            disabled={running}
                            onChange={(e) => setReplaceWith((p) => ({ ...p, [d.id]: e.target.value }))}
                            style={{ maxWidth: 320 }}
                            aria-label={`Replacement for ${name(d.id)}`}
                          >
                            <option value="">Recommended — best per league</option>
                            {replacementOptions.get(d.id)!.map((o) => (
                              <option key={o.id} value={o.id}>
                                Start {name(o.id)} ({rankLabel(o.id)}
                                {ranks?.get(o.id) ? ` · tier ${ranks.get(o.id)!.tier}` : ""} · {(weekData[currentWeek]?.proj[o.id]?.pts_ppr ?? 0).toFixed(1)}) — on {o.n} bench{o.n === 1 ? "" : "es"}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {conflicts.length > 0 && (
                <div className="card" style={{ maxWidth: "none", margin: "0 0 12px", padding: "12px 14px" }}>
                  <b>Your call — {conflicts.length} close or conflicting pick{conflicts.length === 1 ? "" : "s"}</b>
                  <span className="portmeta" style={{ display: "block", marginBottom: 8 }}>
                    These two are in the same tier or close on your board (or the projection picked someone you rank lower), so I won&rsquo;t guess. Choose who you prefer — one answer applies to every league and
                    week shown, and the lineups below update. Not answering keeps the optimizer&rsquo;s pick.
                  </span>
                  {conflicts.map((c) => {
                    const line = (id: string) => `${name(id)} (${rankLabel(id)}${ranks?.get(id) ? ` · tier ${ranks.get(id)!.tier}` : ""})`;
                    return (
                      <div key={c.key} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", padding: "6px 0", borderTop: "1px solid var(--line-soft)" }}>
                        <span style={{ flex: 1, minWidth: 240 }}>
                          <b>{line(c.inId)}</b> starts over <b>{line(c.benchId)}</b>
                          <span className="portmeta" style={{ display: "block" }}>
                            in {c.leagues.size} league{c.leagues.size === 1 ? "" : "s"} · who do you prefer?
                          </span>
                        </span>
                        <button className="chip-filter" disabled={running} onClick={() => setCalls((p) => ({ ...p, [c.key]: c.inId }))}>
                          Keep {name(c.inId)}
                        </button>
                        <button className="chip-filter" disabled={running} onClick={() => setCalls((p) => ({ ...p, [c.key]: c.benchId }))}>
                          Start {name(c.benchId)}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="field" style={{ marginBottom: 12, alignItems: "center" }}>
                <button className="chip-filter" onClick={() => setDeselected(new Set())}>Select all</button>
                <button className="chip-filter" onClick={() => setDeselected(new Set(rows.map((r) => r.key)))}>Select none</button>
                <button className="chip-filter" onClick={reload}>Reload</button>
                <span style={{ flex: 1 }} />
                {running ? (
                  <button className="btn ghost" onClick={() => (abortRef.current.aborted = true)}>Abort</button>
                ) : (
                  <button className="btn" disabled={!token || selectedRows.length === 0 || confirming} onClick={() => setConfirming(true)}>
                    Set {selectedRows.length} lineups
                  </button>
                )}
              </div>
              {!token && <p className="hint" style={{ color: "var(--red)" }}>Connect write access above first.</p>}

              <div ref={confirmRef} style={{ scrollMarginTop: 80 }} />
              {showConfirm && selectedWeek === "ahead" && conflicts.length > 0 && (
                <p className="hint" style={{ margin: "0 0 8px" }}>
                  Optional: {conflicts.length}{conflicts.length >= 12 ? "+" : ""} close pick{conflicts.length === 1 ? "" : "s"} on your board are listed under &ldquo;Your call&rdquo;
                  above. Answering one updates those lineups here before you send; or just send as is.
                </p>
              )}
              {showConfirm && (
                <BulkConfirm
                  title={`Set ${selectedRows.length} lineups (${selectedRows.reduce((s, r) => s + view(r).gain, 0) >= 0 ? "+" : ""}${selectedRows.reduce((s, r) => s + view(r).gain, 0).toFixed(1)} projected points)`}
                  lines={selectedRows.map((r) => (
                    <span key={r.key}>
                      {r.leagueName}: {swapText(r).join("; ")}
                    </span>
                  ))}
                  summary={
                    selectedWeek === "ahead" ? (
                      <>
                        {new Set(selectedRows.map((r) => r.leagueId)).size} leagues · {weekLabel} · {mode === "projections" ? "highest Sleeper projection each week" : mode === "tiers" ? "your tiers first, then projection" : "your exact rankings"} · FLEX never holds a
                        Thu/Fri/Sat game · early-Sunday (10 AM PT) players go in RB/WR/TE slots, later Sunday &amp; Monday players prefer FLEX · sent about 3 at a
                        time, so a big batch can take several minutes (a week Sleeper won&rsquo;t accept yet just shows as failed for that league).{" "}
                        {futureHealthy ? "Players listed Out/Doubtful today are treated as healthy for later weeks (IR stays benched)." : "Players listed Out today stay benched in every week."}
                        {(() => {
                          // The flex rule is absolute: if a roster has nobody eligible without a Thu–Sat game, the slot goes empty.
                          const empties = selectedRows.filter((r) => view(r).starters.slice(0, r.slotCodes.length).includes("0")).length;
                          return empties > 0 ? (
                            <b style={{ color: "var(--amber)", display: "block", marginTop: 4 }}>
                              ⚠ {empties} lineup{empties === 1 ? "" : "s"} leave a slot EMPTY because no eligible player there avoids a Thu/Fri/Sat game (or all are out/on bye). Open
                              Choose players on those rows to fill them by hand if you&rsquo;d rather.
                            </b>
                          ) : null;
                        })()}
                      </>
                    ) : undefined
                  }
                  confirmLabel={`Send ${selectedRows.length} lineups to Sleeper`}
                  onConfirm={start}
                  onCancel={() => {
                    setConfirming(false);
                    setAutoConfirm(false);
                  }}
                />
              )}
              {(running || (summary && Object.keys(status).length > 0)) && (() => {
                const sts = rows.map((r) => status[r.key]).filter(Boolean);
                const total = sts.length;
                if (total === 0) return null;
                const ok = sts.filter((x) => x.kind === "done").length;
                const bad = sts.filter((x) => x.kind === "failed").length;
                const doneAll = !running;
                return (
                  <div
                    role="status"
                    aria-live="polite"
                    style={{ position: "fixed", right: 16, bottom: 16, zIndex: 60, background: "var(--panel)", border: "1px solid var(--line)", borderRadius: 10, padding: "12px 16px", minWidth: 150, textAlign: "center" }}
                  >
                    <div style={{ fontSize: 28, fontWeight: 700, color: doneAll ? (bad ? "var(--amber)" : "var(--mint)") : "var(--amber)", fontVariantNumeric: "tabular-nums" }}>
                      {ok} / {total}
                    </div>
                    <div className="portmeta">{doneAll ? "lineups sent — finished" : "lineups sent — running"}</div>
                    {bad > 0 && <div className="portmeta" style={{ color: "var(--red)" }}>{bad} failed</div>}
                  </div>
                );
              })()}
              {running && (() => {
                const sts = rows.map((r) => status[r.key]).filter(Boolean);
                const total = sts.length;
                const ok = sts.filter((x) => x.kind === "done").length;
                const bad = sts.filter((x) => x.kind === "failed").length;
                const now = sts.filter((x) => x.kind === "running").length;
                const finishedN = ok + bad + sts.filter((x) => x.kind === "skipped").length;
                return (
                  <div className="card" style={{ maxWidth: "none", margin: "0 0 12px", padding: "10px 14px" }}>
                    <b style={{ color: "var(--amber)" }}>
                      {total === 0 ? "Starting… checking every roster against Sleeper first" : `Sending lineups to Sleeper… ${finishedN} of ${total} finished`}
                    </b>
                    {total > 0 && (
                      <span className="portmeta" style={{ display: "block" }}>
                        {ok} sent · {bad} failed · {now} in progress · {total - finishedN - now} waiting. Keep this tab open; press Abort to stop the rest.
                      </span>
                    )}
                    {total > 0 && (
                      <div style={{ height: 4, background: "var(--line)", borderRadius: 2, marginTop: 6 }}>
                        <div style={{ height: 4, width: `${Math.round((finishedN / total) * 100)}%`, background: "var(--amber)", borderRadius: 2 }} />
                      </div>
                    )}
                  </div>
                );
              })()}
              {unusableWeeks.length > 0 && (
                <p className="hint" style={{ color: "var(--amber)" }}>
                  ⚠ Week{unusableWeeks.length === 1 ? "" : "s"} {unusableWeeks.join(", ")} skipped: Sleeper projections or the game schedule couldn&rsquo;t be loaded
                  (needed to rank players, freeze started games and keep Thu–Sat players out of FLEX). Press Reload to retry.
                </p>
              )}
              {summary && <p className="hint" style={{ color: "var(--bone)" }}>{summary}</p>}

              <div className="wpc-list">
                {rows.slice(0, cardsShown).map((r) => {
                  const v = view(r);
                  const on = !deselected.has(r.key) && !finished(r);
                  const multi = selectedWeek === "all" || selectedWeek === "ahead";
                  const locks = r.week === currentWeek ? lockedNotes(r) : [];
                  return (
                    <article key={r.key} className={`wpc${on ? " on" : ""}${finished(r) ? " dim" : ""}`}>
                      <CardCheck
                        on={on}
                        disabled={finished(r) || running}
                        onToggle={() => toggle(r.key)}
                        label={`Set the lineup in ${r.leagueName}${multi ? ` for week ${r.week}` : ""}`}
                      />
                      <div>
                        {multi && <span className="wpc-wk">WEEK {r.week}</span>}
                        <LeagueHead
                          name={r.leagueName}
                          href={`/manager/lineup?league=${r.leagueId}`}
                          tags={[
                            { text: `${v.changes.length} change${v.changes.length === 1 ? "" : "s"}` },
                            ...(v.edited ? [{ text: "edited by you", tone: "pend" as const }] : []),
                          ]}
                        />
                      </div>
                      <div className="wpc-swaps">
                        {swapItems(r).map(({ c, why, tone }, i) => (
                          <SwapLine
                            key={i}
                            slot={c.slotCode}
                            outId={c.out}
                            inId={c.in}
                            pmap={pmap}
                            outSub={subOf(r, c.out)}
                            inSub={subOf(r, c.in)}
                            why={why}
                            whyTone={tone}
                          />
                        ))}
                        {v.changes.length === 0 && <div className="wpc-sw none">No changes — matches what&rsquo;s on Sleeper now.</div>}
                      </div>
                      <div className="wpc-side">
                        <div className={`wpc-gain${v.gain > 0.05 ? " up" : v.gain < -0.05 ? " down" : ""}`}>
                          <b>{v.gain >= 0 ? "+" : ""}{v.gain.toFixed(1)}</b>
                          <small>{v.currentPoints.toFixed(1)} → {v.optimalPoints.toFixed(1)}</small>
                        </div>
                      </div>
                      <div className="wpc-foot col">
                        {locks.map((t, i) => (
                          <span key={"lk" + i} className="wpc-note lock">🔒 {t}</span>
                        ))}
                        {renderEditor(r)}
                        {status[r.key] && <span className="wpc-status"><StatusCell status={status[r.key]} /></span>}
                      </div>
                    </article>
                  );
                })}
              </div>
              {rows.length > cardsShown && (
                <div className="field" style={{ justifyContent: "center", margin: "12px 0" }}>
                  <span className="hint">Showing {cardsShown} of {rows.length} — everything is still selected and will be sent; this only limits what&rsquo;s drawn.</span>
                  <button className="chip-filter" onClick={() => setCardPage({ rows, n: cardsShown + 80 })}>Show 80 more</button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
