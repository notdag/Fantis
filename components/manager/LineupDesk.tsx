"use client";

import Link from "next/link";
// "Set lineups" — every league on the left, the Sleeper-style lineup screen on the right. Click a league (or use
// ‹ › / the ← → keys) to move through them without leaving the page; each league opens straight from Sleeper's
// live roster. The ↗ next to a league opens it in Sleeper.
//
// Game day: a check at the top lists starters who can't play (Out / IR / Doubtful / bye) and whose games haven't started,
// across every league, with one click to walk through just those leagues. Injury data refreshes itself every 10 minutes
// on game days while the tab is open. "Fix all" walks through leagues one by one: the suggested lineup is shown,
// Enter accepts (saved to Sleeper), → skips, leagues already set are passed by themselves.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { kickoffSlot } from "@/lib/kickoffSlot";
import { rememberLeague } from "@/lib/recentLeagues";
import { irSlots } from "@/lib/bulkPlan";
import { planIrSweep } from "@/lib/irSweep";
import IrSweep from "./IrSweep";
import { BYE_WEEKS_2026 } from "@/lib/byeWeeks";
import { buildStartingSlots } from "@/lib/rosterSlots";
import SleeperLineup, { SleeperGlyph, loadWeekEnv, sleeperTeamUrl, type LineupLeagueInfo, type WalkInfo } from "./SleeperLineup";
import SameSwap from "./SameSwap";
import { PlayerAvatar } from "./Avatar";
import { cantPlayStarters } from "@/lib/gameDay";
import { useLiveRosters } from "@/lib/useLiveRosters";
import { formatCountdown, formatPacific } from "@/lib/waiverSchedule";

export interface DeskLeague extends LineupLeagueInfo {
  group: string | null;
  wins: number | null;
  losses: number | null;
  ties: number | null;
}

const OUT = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV", "Doubtful"]);
// "Injured" list filter (owner, 2026-10-12): every IR-type designation, NOT Doubtful / Questionable.
const INJ = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV"]);
const REFRESH_MS = 10 * 60 * 1000;

// Thursday / Sunday / Monday in Pacific time — the days a lineup can break an hour before kickoff.
function isGameDay(ms: number) {
  const d = new Date(ms).toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Los_Angeles" });
  return d === "Thu" || d === "Sun" || d === "Mon";
}

interface Walk {
  ids: string[];
  i: number;
  changed: number;
  skipped: number;
  same: number;
  failed: number;
  failures: { id: string; msg: string }[];
  mode: "proj" | "rank" | "tiers";
  done: boolean;
  auto: boolean; // Auto-fix: every league accepted by itself
}

type Role = "start" | "bench" | "ir";

// Per-league tags for the player filter: one player → "starting"/"bench"/"on IR"; several → "✓ all N starting" or the
// ones who aren't ("Nacua bench · Kupp on IR").
function RoleTags({ rows, name, multi }: { rows: [string, Role][]; name: (id: string) => string; multi: boolean }) {
  const label = (r: Role) => (r === "start" ? "starting" : r === "ir" ? "on IR" : "bench");
  const last = (id: string) => name(id).split(" ").slice(-1)[0];
  if (!multi) return <em className={`pf-role ${rows[0][1]}`}>{label(rows[0][1])}</em>;
  const off = rows.filter(([, r]) => r !== "start");
  if (off.length === 0) return <em className="pf-role start">✓ {rows.length === 1 ? `${last(rows[0][0])} starting` : `all ${rows.length} starting`}</em>;
  return (
    <>
      {off.map(([id, r]) => (
        <em key={id} className={`pf-role ${r}`}>{last(id)} {label(r)}</em>
      ))}
    </>
  );
}

export default function LineupDesk({
  leagues,
  week,
  season,
  initialId,
  initialWalk = null,
  initialPlayers = [],
}: {
  leagues: DeskLeague[];
  week: number;
  season: string;
  initialId: string | null;
  initialWalk?: "alerts" | "all" | null;
  initialPlayers?: string[]; // ?player=<id>,<id>: show only the leagues where you have any of these players
}) {
  const { pmap, refresh, refreshing, updatedAt, newsAt } = usePlayerMap();
  const [q, setQ] = useState("");
  const [onlyIssues, setOnlyIssues] = useState(false);
  // Injured filter: leagues with at least injMin players listed Out / IR / PUP / Sus / NA / DNR / COV on the active roster
  // (players already in an IR spot only when injWithIr is on).
  const [onlyInj, setOnlyInj] = useState(false);
  const [injMin, setInjMin] = useState(3);
  const [injWithIr, setInjWithIr] = useState(false);
  // "or more" (default) or "or fewer" (owner: "leagues with only 3 or less OUT … make sure they are all in the IR").
  // "Or fewer" still needs at least one, so leagues with nobody hurt never show.
  const [injFewer, setInjFewer] = useState(false);
  // "IR not full": leagues with an open IR spot AND someone who can go into it (owner: "a filter for 3 or less IR, and then
  // move everyone to IR button").
  const [onlyRoom, setOnlyRoom] = useState(false);
  // Player filter: only the leagues where at least one of these players is on your roster (starting, bench or IR).
  // Several at once (owner: "filter for multiple players … confirm they are all starting for thurs games").
  const [players, setPlayers] = useState<string[]>(initialPlayers);
  const player = players.length > 0; // a player filter is on
  // "Not starting": only leagues where one of the picked players is on your bench instead of starting.
  const [pNotStart, setPNotStart] = useState(false);
  // One picked player tapped: only his leagues (and, with "Not starting", only where HE is on the bench).
  const [pFocus, setPFocus] = useState<string | null>(null);
  const [pQ, setPQ] = useState("");
  const [activeId, setActiveId] = useState<string | null>(() => {
    if (initialId && leagues.some((l) => l.id === initialId)) return initialId;
    if (initialPlayers.length) {
      const first = leagues.find((l) => initialPlayers.some((p) => l.players.includes(p)));
      if (first) return first.id;
    }
    return leagues[0]?.id ?? null;
  });
  const listRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const [kick, setKick] = useState<Record<string, string> | null>(null);
  const [walk, setWalk] = useState<Walk | null>(null);
  const [walkMode, setWalkMode] = useState<"proj" | "rank" | "tiers">("proj");

  useEffect(() => {
    let live = true;
    loadWeekEnv(season, week).then((e) => live && setKick(e.kick)).catch(() => {});
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [season, week]);

  // Game days: refresh injury designations every 10 minutes while this tab is visible (Sleeper's 2-minute floor still applies).
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible" && isGameDay(Date.now())) void refresh();
    }, REFRESH_MS);
    return () => window.clearInterval(t);
  }, [refresh]);

  // Starters on the stored roster that look like a problem (out / bye / empty). A hint for the list only — the
  // lineup screen itself always reads the live roster and reports back what it sees.
  // Live lineups for every league (the stored sync can be hours old — a starter you already benched in the Sleeper app
  // would otherwise still be flagged). The game-day strip and the red dots use these once loaded.
  const targets = useMemo(() => leagues.map((l) => ({ leagueId: l.id, rosterId: l.rosterId })), [leagues]);
  const liveState = useLiveRosters(targets);
  const liveLeagues = useMemo(
    () =>
      leagues.map((l) => {
        const lv = liveState.live[l.id];
        return lv ? { ...l, starters: lv.starters, players: lv.players, reserve: lv.reserve } : l;
      }),
    [leagues, liveState.live]
  );
  const [liveIssues, setLiveIssues] = useState<Record<string, number>>({});
  const reportIssues = useCallback((id: string, c: number) => setLiveIssues((m) => (m[id] === c ? m : { ...m, [id]: c })), []);
  const issues = useMemo(() => {
    const m = new Map<string, number>();
    if (!pmap) return m;
    for (const l of liveLeagues) {
      const n = buildStartingSlots(l.rosterPositions).length;
      let c = 0;
      for (let i = 0; i < n; i++) {
        const id = l.starters[i];
        if (!id || id === "0") { c++; continue; }
        const p = pmap[id];
        if ((p?.inj && OUT.has(p.inj)) || (p?.t && BYE_WEEKS_2026[p.t] === week)) c++;
      }
      const live = liveIssues[l.id];
      const v = live ?? c;
      if (v) m.set(l.id, v);
    }
    return m;
  }, [liveLeagues, pmap, week, liveIssues]);

  // Game-day check: which starters can't play, in how many leagues — only games that haven't kicked off (a started game
  // is locked, nothing to do there). Leagues already fixed on this screen drop off via the live report.
  const alert = useMemo(() => {
    if (!pmap || liveState.loading) return { players: [], leagueIds: new Set<string>() };
    return cantPlayStarters(liveLeagues, pmap, week, kick, now, (id) => liveIssues[id] === 0);
  }, [liveLeagues, pmap, week, kick, now, liveIssues, liveState.loading]);

  // Where each filtered player sits in each league (live lineups once loaded): league → [player, role] in pick order.
  const roleIn = useMemo(() => {
    const m = new Map<string, [string, Role][]>();
    if (!players.length) return m;
    for (const l of liveLeagues) {
      const n = buildStartingSlots(l.rosterPositions).length;
      const st = l.starters.slice(0, n);
      const rows: [string, Role][] = [];
      for (const p of players) {
        if (!l.players.includes(p)) continue;
        rows.push([p, l.reserve.includes(p) ? "ir" : st.includes(p) ? "start" : "bench"]);
      }
      if (rows.length) m.set(l.id, rows);
    }
    return m;
  }, [players, liveLeagues]);
  // Benched (healthy or not) — players sitting in an IR spot are not counted: they can't start anyway.
  const notStarting = useCallback((id: string) => !!roleIn.get(id)?.some(([, r]) => r === "bench"), [roleIn]);
  const notStartingCount = useMemo(() => [...roleIn.keys()].filter(notStarting).length, [roleIn, notStarting]);
  // Per picked player: how many leagues he's starting / on the bench / on IR.
  const perPlayer = useMemo(() => {
    const m = new Map<string, Record<Role, number>>(players.map((p) => [p, { start: 0, bench: 0, ir: 0 }]));
    roleIn.forEach((rows) => rows.forEach(([p, r]) => { const c = m.get(p); if (c) c[r]++; }));
    return m;
  }, [players, roleIn]);

  // Injured players per league (live rosters once loaded): who's listed Out/IR/etc. on the active roster, and on IR spots.
  const injured = useMemo(() => {
    const m = new Map<string, { active: string[]; onIr: string[] }>();
    if (!pmap) return m;
    for (const l of liveLeagues) {
      const active: string[] = [];
      const onIr: string[] = [];
      for (const id of l.players) {
        const inj = pmap[id]?.inj;
        if (!inj || !INJ.has(inj)) continue;
        (l.reserve.includes(id) ? onIr : active).push(id);
      }
      m.set(l.id, { active, onIr });
    }
    return m;
  }, [liveLeagues, pmap]);
  const injCount = useCallback(
    (id: string) => {
      const x = injured.get(id);
      return x ? x.active.length + (injWithIr ? x.onIr.length : 0) : 0;
    },
    [injured, injWithIr]
  );
  const injOk = useCallback(
    (id: string) => {
      const c = injCount(id);
      return injFewer ? c >= 1 && c <= injMin : c >= injMin;
    },
    [injCount, injFewer, injMin]
  );
  const injMatches = useMemo(() => leagues.filter((l) => injOk(l.id)).length, [leagues, injOk]);
  const anyInj = useMemo(() => leagues.filter((l) => injCount(l.id) >= 1).length, [leagues, injCount]);
  const threeInj = useMemo(() => leagues.filter((l) => injCount(l.id) >= 3).length, [leagues, injCount]);
  // Open IR spots per league (live), so "Move to IR" leagues stand out in the list.
  const irOpenOf = useCallback(
    (l: DeskLeague) => {
      const lv = liveLeagues.find((x) => x.id === l.id) ?? l;
      return Math.max(0, irSlots(l.settings) - lv.reserve.length);
    },
    [liveLeagues]
  );

  // Who could go to an open IR spot right now, per league (same plan the "Move everyone to IR" button sends).
  const sweepLocked = useCallback(
    (id: string) => {
      const t = pmap?.[id]?.t;
      const k = t && kick ? kick[t] : undefined;
      return !!k && Date.parse(k) <= now;
    },
    [pmap, kick, now]
  );
  const roomLeagues = useMemo(() => {
    if (!pmap) return new Set<string>();
    const plan = planIrSweep(liveLeagues, (id) => pmap[id]?.inj ?? null, { locked: sweepLocked });
    return new Set(plan.filter((r) => r.move.length > 0).map((r) => r.leagueId));
  }, [liveLeagues, pmap, sweepLocked]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return leagues.filter(
      (l) =>
        (!t || l.name.toLowerCase().includes(t)) &&
        (!onlyIssues || issues.has(l.id)) &&
        (!onlyInj || injOk(l.id)) &&
        (!onlyRoom || roomLeagues.has(l.id)) &&
        (!player ||
          (pFocus
            ? !!roleIn.get(l.id)?.some(([p, r]) => p === pFocus && (!pNotStart || r === "bench"))
            : roleIn.has(l.id) && (!pNotStart || notStarting(l.id))))
    );
  }, [leagues, q, onlyIssues, issues, onlyInj, injOk, onlyRoom, roomLeagues, player, roleIn, pNotStart, notStarting, pFocus]);

  // Players you roster anywhere, for the "Filter by player" search (most leagues first).
  const exposure = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of liveLeagues) for (const id of l.players) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [liveLeagues]);
  const pOptions = useMemo(() => {
    const t = pQ.trim().toLowerCase();
    if (!pmap || t.length < 2) return [];
    return [...exposure.entries()]
      .filter(([id]) => !players.includes(id) && pmap[id]?.n.toLowerCase().includes(t))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
  }, [pQ, pmap, exposure, players]);
  // Everyone you roster whose game is on Thursday this week (Pacific time) and hasn't kicked off yet.
  const thursdayIds = useMemo(() => {
    if (!pmap || !kick) return [];
    return [...exposure.entries()]
      .filter(([id]) => {
        const t = pmap[id]?.t;
        const k = t ? kick[t] : undefined;
        return !!k && kickoffSlot(k) === "THU" && Date.parse(k) > now;
      })
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
  }, [pmap, kick, exposure, now]);
  const thursdayOn = thursdayIds.length > 0 && players.length === thursdayIds.length && thursdayIds.every((id) => players.includes(id));

  const playerRef = useRef<string[]>(initialPlayers);
  const select = useCallback((id: string) => {
    setActiveId(id);
    // Update the address bar only (shareable / survives reload) — no server round-trip per league.
    const p = playerRef.current;
    window.history.replaceState(null, "", `${window.location.pathname}?${p.length ? `player=${p.map(encodeURIComponent).join(",")}&` : ""}league=${id}`);
  }, []);
  // Replace the picked players; jumps to the first league holding one of them (unless the open league already has one).
  const setPicked = (ids: string[]) => {
    playerRef.current = ids;
    setPlayers(ids);
    setPQ("");
    if (ids.length === 0) setPNotStart(false);
    if (pFocus && !ids.includes(pFocus)) setPFocus(null);
    const cur = liveLeagues.find((l) => l.id === activeId);
    if (ids.length && !(cur && ids.some((p) => cur.players.includes(p)))) {
      const first = liveLeagues.find((l) => ids.some((p) => l.players.includes(p)));
      if (first) return select(first.id);
    }
    if (activeId) select(activeId);
  };
  const choosePlayer = (id: string | null) => setPicked(id ? [id] : []);
  const addPlayers = (ids: string[]) => setPicked([...players, ...ids.filter((id) => !players.includes(id))].slice(0, 60));
  const removePlayer = (id: string) => setPicked(players.filter((p) => p !== id));

  const nav = shown.length ? shown : leagues;
  const idx = nav.findIndex((l) => l.id === activeId);
  const go = useCallback(
    (d: number) => {
      if (!nav.length) return;
      const i = idx < 0 ? 0 : (idx + d + nav.length) % nav.length;
      select(nav[i].id);
    },
    [nav, idx, select]
  );

  // Next league (after the current one, wrapping) whose lineup has an out / bye / empty starter.
  const nextFix = useMemo(() => {
    if (issues.size === 0) return null;
    const start = Math.max(0, leagues.findIndex((l) => l.id === activeId));
    for (let k = 1; k <= leagues.length; k++) {
      const l = leagues[(start + k) % leagues.length];
      if (issues.has(l.id) && l.id !== activeId) return l.id;
    }
    return null;
  }, [issues, leagues, activeId]);

  useEffect(() => {
    listRef.current?.querySelector(".ld-item.on")?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  // ---- "Fix all" walkthrough ----
  const startWalk = (ids: string[], mode: "proj" | "rank" | "tiers", auto = false) => {
    if (ids.length === 0) return;
    setWalk({ ids, i: 0, changed: 0, skipped: 0, same: 0, failed: 0, failures: [], mode, done: false, auto });
    select(ids[0]);
  };
  const advance = useCallback(
    (kind: "changed" | "skipped" | "same" | "failed", msg?: string) => {
      if (!walk || walk.done) return;
      const next = {
        ...walk,
        [kind]: walk[kind] + 1,
        i: walk.i + 1,
        failures: kind === "failed" ? [...walk.failures, { id: walk.ids[walk.i], msg: msg ?? "" }] : walk.failures,
      };
      if (next.i >= walk.ids.length) {
        setWalk({ ...next, done: true });
        return;
      }
      setWalk(next);
      select(next.ids[next.i]);
    },
    [walk, select]
  );
  const stopWalk = useCallback(() => setWalk((w) => (w ? { ...w, done: true } : w)), []);
  const onAccept = useCallback(() => advance("changed"), [advance]);
  const onSkip = useCallback(() => advance("skipped"), [advance]);
  const onSame = useCallback(() => advance("same"), [advance]);
  const onFail = useCallback((msg: string) => advance("failed", msg), [advance]);
  const walkInfo: WalkInfo | undefined =
    walk && !walk.done && walk.ids[walk.i] === activeId
      ? { mode: walk.mode, step: walk.i + 1, total: walk.ids.length, changed: walk.changed, skipped: walk.skipped, same: walk.same, onAccept, onSkip, onSame, onStop: stopWalk, auto: walk.auto, failed: walk.failed, onFail }
      : undefined;
  // Auto-fix needs one deliberate click to arm it (it saves every listed league without stopping).
  const [autoArmed, setAutoArmed] = useState(false);

  // Start a walkthrough requested by the link once the data it needs is in (alerts need injuries + kickoffs).
  const autoWalked = useRef(false);
  useEffect(() => {
    if (!initialWalk || autoWalked.current || !pmap) return;
    if (initialWalk === "alerts" && (!kick || liveState.loading)) return;
    autoWalked.current = true;
    const ids = initialWalk === "alerts" ? leagues.filter((l) => alert.leagueIds.has(l.id)).map((l) => l.id) : leagues.map((l) => l.id);
    window.history.replaceState(null, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time start requested by the URL
    if (ids.length) startWalk(ids, "proj");
  }, [initialWalk, pmap, kick, leagues, alert]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = leagues.find((l) => l.id === activeId) ?? null;
  const injAge = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 60000)) : null;

  if (leagues.length === 0) {
    return (
      <section className="sec">
        <p className="hint">No in-season leagues with a synced roster yet.</p>
      </section>
    );
  }

  const alertPlayers = alert.players.map((p) => [p.id, p] as const);

  // The filter chips + Move-everyone-to-IR panel: in the sidebar on wide screens, above the lineup on phones (the sidebar is hidden under 900px).
  const filterTools = (
    <>
    <div className="ldk-chips">
      <button className={`chip-filter ${!onlyIssues && !onlyInj && !onlyRoom ? "on" : ""}`} onClick={() => { setOnlyIssues(false); setOnlyInj(false); setOnlyRoom(false); }}>All ({leagues.length})</button>
      <button className={`chip-filter ${onlyIssues ? "on" : ""}`} onClick={() => { setOnlyIssues(true); setOnlyInj(false); setOnlyRoom(false); }}>Needs a fix ({issues.size})</button>
      <button
        className={`chip-filter ${onlyInj && injMin === 1 ? "on" : ""}`}
        onClick={() => { setOnlyInj(true); setInjMin(1); setInjFewer(false); setOnlyIssues(false); setOnlyRoom(false); }}
        title="Every league where at least one of your players is listed Out, IR, PUP, Suspended, NA, DNR or COVID (not Doubtful or Questionable)"
      >
        Any Out/IR ({liveState.loading ? "…" : anyInj})
      </button>
      <button
        className={`chip-filter ${onlyInj && injMin !== 1 ? "on" : ""}`}
        onClick={() => { setOnlyInj(true); setInjMin((v) => (v === 1 ? 3 : v)); setOnlyIssues(false); setOnlyRoom(false); }}
        title="Leagues where at least this many of your players are listed Out, IR, PUP, Suspended, NA, DNR or COVID (not Doubtful or Questionable)"
      >
        {onlyInj && injMin !== 1 ? (injFewer ? `1–${injMin}` : `${injMin}+`) : "3+"} Out/IR ({liveState.loading ? "…" : onlyInj && injMin !== 1 ? injMatches : threeInj})
      </button>
      <button
        className={`chip-filter ${onlyRoom ? "on" : ""}`}
        onClick={() => { setOnlyRoom(true); setOnlyInj(false); setOnlyIssues(false); }}
        title="Leagues where an Out / IR / PUP / Sus / NA player on your roster can go to IR without dropping anyone: an open IR spot (e.g. 2 of 3 used), or a spot held by someone who no longer qualifies (healthy / Questionable / Doubtful) who goes back to your bench"
      >
        Room on IR ({liveState.loading ? "…" : roomLeagues.size})
      </button>
    </div>
    {onlyInj && (
      <div className="ldk-inj">
        <span>At least</span>
        <button type="button" className="ldk-step" onClick={() => setInjMin((v) => Math.max(1, v - 1))} disabled={injMin <= 1} aria-label="Fewer">−</button>
        <b>{injMin}</b>
        <button type="button" className="ldk-step" onClick={() => setInjMin((v) => Math.min(10, v + 1))} disabled={injMin >= 10} aria-label="More">+</button>
        <span className="ldk-mode">
          <button type="button" className={!injFewer ? "on" : ""} onClick={() => setInjFewer(false)}>or more</button>
          <button type="button" className={injFewer ? "on" : ""} onClick={() => setInjFewer(true)}>or fewer</button>
        </span>
        <span>Out / IR / PUP / Sus / NA</span>
        <label className="ldk-irtoggle">
          <input type="checkbox" checked={injWithIr} onChange={(e) => setInjWithIr(e.target.checked)} /> count players already in IR spots
        </label>
        {shown.length > 0 && (
          <Link
            className="ldk-massir"
            href={`/manager/lineups?tab=ir&scope=ids&ids=${shown.map((l) => l.id).join(",")}`}
            title="Opens Mass IR with only these leagues: every eligible Out/IR player goes to an open IR spot, with a box to keep players on your bench, and one confirm before anything is sent"
          >
            Move them to IR in these {shown.length} league{shown.length === 1 ? "" : "s"} (Mass IR) ›
          </Link>
        )}
      </div>
    )}
    {(onlyInj || onlyRoom) && !liveState.loading && (
      <IrSweep
        leagues={liveLeagues.filter((l) => shown.some((x) => x.id === l.id))}
        pmap={pmap}
        week={week}
        locked={sweepLocked}
        onDone={liveState.reload}
        allLeagues={liveLeagues}
        onPickPlayer={(id) => {
          setOnlyRoom(false);
          setOnlyInj(false);
          setOnlyIssues(false);
          choosePlayer(id);
        }}
      />
    )}
    </>
  );

  // Player filter panel: in the sidebar on desktop, above the lineup on phones (the sidebar is hidden under 900px).
  const playerTools = (
    <>
          {thursdayIds.length > 0 && (
            <button
              type="button"
              className={`chip-filter pf-thu ${thursdayOn ? "on" : ""}`}
              onClick={() => setPicked(thursdayOn ? [] : thursdayIds)}
              title={"Every player you roster in a Thursday game that hasn't started:\n" + thursdayIds.map((id) => pmap?.[id]?.n ?? id).join("\n")}
            >
              Thursday games · {thursdayIds.length} player{thursdayIds.length === 1 ? "" : "s"}
            </button>
          )}
          {player && (
            <div className="pf pf-multi">
              <div className="pf-mhead">
                <b>{players.length} player{players.length === 1 ? "" : "s"} · {roleIn.size} league{roleIn.size === 1 ? "" : "s"}</b>
                <button type="button" className="link" onClick={() => setPicked([])}>Clear all</button>
              </div>
              <div className="pf-plist">
                {players.map((id) => {
                  const c = perPlayer.get(id) ?? { start: 0, bench: 0, ir: 0 };
                  const t = pmap?.[id]?.t;
                  const k = t && kick ? kick[t] : undefined;
                  return (
                    <div
                      key={id}
                      className={`pf-prow ${pFocus === id ? "on" : ""}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => setPFocus(pFocus === id ? null : id)}
                      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setPFocus(pFocus === id ? null : id))}
                      title={pFocus === id ? "Showing only his leagues — click to show all picked players again" : "Show only his leagues"}
                    >
                      <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={28} />
                      <div className="pf-txt">
                        <b>{pmap?.[id]?.n ?? id}</b>
                        <small>
                          {pmap?.[id]?.p} · {t || "FA"}
                          {pmap?.[id]?.inj ? <em> · {pmap[id].inj}</em> : null}
                          {k ? ` · ${formatPacific(new Date(k))}${Date.parse(k) > now ? ` (in ${formatCountdown(Date.parse(k) - now)})` : " · started"}` : ""}
                        </small>
                        <span className="pf-counts">
                          <i className="st">Starting {c.start}</i>
                          <i className={c.bench ? "bn" : ""}>Bench {c.bench}</i>
                          {c.ir > 0 && <i>IR {c.ir}</i>}
                        </span>
                      </div>
                      <button type="button" className="pf-x" onClick={(e) => { e.stopPropagation(); removePlayer(id); }} aria-label={`Remove ${pmap?.[id]?.n ?? id}`} title="Remove">×</button>
                    </div>
                  );
                })}
              </div>
              <div className="pf-mode">
                <button type="button" className={`chip-filter ${!pNotStart ? "on" : ""}`} onClick={() => setPNotStart(false)}>
                  All their leagues ({roleIn.size})
                </button>
                <button
                  type="button"
                  className={`chip-filter ${pNotStart ? "on" : ""}`}
                  onClick={() => setPNotStart(true)}
                  title="Only leagues where one of these players is on your bench instead of starting (IR spots not counted)"
                >
                  Not starting ({notStartingCount})
                </button>
              </div>
              {pFocus && (
                <p className="pf-focusnote">
                  Only {pmap?.[pFocus]?.n ?? pFocus}&rsquo;s {shown.length} league{shown.length === 1 ? "" : "s"}
                  {pNotStart ? " where he's on your bench" : ""} ·{" "}
                  <button type="button" className="link" onClick={() => setPFocus(null)}>show all {players.length}</button>
                </p>
              )}
              {!liveState.loading && notStartingCount === 0 && roleIn.size > 0 && <p className="pf-allok">✓ Starting in every league you have them</p>}
            </div>
          )}
          <div className="pf-search">
            <input className="input" placeholder={player ? "Add another player…" : "Filter by player…"} value={pQ} onChange={(e) => setPQ(e.target.value)} aria-label="Filter leagues by player" />
            {pOptions.length > 0 && (
              <div className="pf-opts">
                {pOptions.map(([id, n]) => (
                  <button key={id} type="button" onClick={() => addPlayers([id])}>
                    <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} />
                    <span>{pmap?.[id]?.n}</span>
                    <small>{pmap?.[id]?.p}{pmap?.[id]?.inj ? ` · ${pmap[id].inj}` : ""} · {n} league{n === 1 ? "" : "s"}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
    </>
  );

  return (
    <section className="sec">
      <div className={`gd ${liveState.loading ? "busy" : alertPlayers.length ? "warn" : "ok"}`}>
        <div className="gd-head">
          <span className="gd-ic" aria-hidden>{liveState.loading ? "…" : alertPlayers.length ? "!" : "✓"}</span>
          <b>
            {liveState.loading
              ? `Checking your live lineups on Sleeper… ${liveState.done}/${liveState.total}`
              : alertPlayers.length
              ? `${alertPlayers.length} starter${alertPlayers.length === 1 ? "" : "s"} can't play · ${alert.leagueIds.size} league${alert.leagueIds.size === 1 ? "" : "s"} to fix`
              : `Lineups clear — no Out, IR, Doubtful or bye starters across ${leagues.length} leagues`}
          </b>
          <span className="gd-age">
            Injury data {injAge == null ? "loading…" : injAge < 1 ? "just updated" : `${injAge} min old`}
            {newsAt ? ` · Sleeper's latest update ${new Date(newsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}
            {isGameDay(now) ? " · auto-refreshes every 10 min today" : ""}
          </span>
          <button className="btn ghost sm" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Refreshing…" : "Refresh injuries"}</button>
          {alertPlayers.length > 0 && (
            <>
              <button className="btn ghost sm" onClick={() => startWalk(leagues.filter((l) => alert.leagueIds.has(l.id)).map((l) => l.id), "proj")} disabled={!!walk && !walk.done}>
                Fix these {alert.leagueIds.size} one by one ›
              </button>
              {autoArmed ? (
                <span className="gd-autoconfirm">
                  Save the best-projected lineup in all {alert.leagueIds.size} league{alert.leagueIds.size === 1 ? "" : "s"} now?
                  <button
                    className="btn sm"
                    onClick={() => {
                      setAutoArmed(false);
                      startWalk(leagues.filter((l) => alert.leagueIds.has(l.id)).map((l) => l.id), "proj", true);
                    }}
                  >
                    Yes, auto-fix
                  </button>
                  <button className="btn ghost sm" onClick={() => setAutoArmed(false)}>Cancel</button>
                </span>
              ) : (
                <button
                  className="btn sm gd-auto"
                  onClick={() => setAutoArmed(true)}
                  disabled={!!walk && !walk.done}
                  title="Saves the best-projected lineup in every league listed here, one after another, without stopping for each (each save is still checked against Sleeper first and confirmed after)"
                >
                  ⚡ Auto-fix {alert.leagueIds.size}
                </button>
              )}
            </>
          )}
        </div>
        {alertPlayers.length > 0 && (
          <div className="gd-chips">
            {alertPlayers.slice(0, 14).map(([id, e]) => (
              <span key={id} className="gd-chip" title={`Starting in ${e.leagues.length} league(s)`}>
                <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} />
                {pmap?.[id]?.n ?? id}
                <em>{e.why === "Questionable" ? "Q" : e.why}</em>
                <small>×{e.leagues.length}</small>
              </span>
            ))}
            {alertPlayers.length > 14 && <span className="gd-more">+{alertPlayers.length - 14} more</span>}
          </div>
        )}
      </div>

      {walk?.done && (
        <div className="walk-done">
          <b>{walk.auto ? "Auto-fix finished" : "Walkthrough finished"}</b> · {walk.changed} lineup{walk.changed === 1 ? "" : "s"} updated · {walk.skipped} skipped · {walk.same} already set
          {walk.failed ? <span className="walk-failed"> · {walk.failed} failed</span> : null}
          {walk.i < walk.ids.length ? <span> · stopped after {walk.i} of {walk.ids.length}{walk.auto ? " (Stop was pressed, or Sleeper isn’t connected — connect on the lineup screen and press Auto-fix again; leagues already done are skipped)" : ""}</span> : null}
          <button className="btn ghost sm" onClick={() => setWalk(null)}>Dismiss</button>
          {walk.failures.length > 0 && (
            <ul className="walk-fails">
              {walk.failures.map((x) => (
                <li key={x.id}>
                  <button type="button" className="link" onClick={() => select(x.id)}>{leagues.find((l) => l.id === x.id)?.name ?? x.id}</button> — {x.msg}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="ldk">
        <aside className="ldk-side">
          <div className="fixall">
            <button className="btn sm" onClick={() => startWalk(shown.map((l) => l.id), walkMode)} disabled={!!walk && !walk.done}>
              ▶ Fix all {shown.length}
            </button>
            <select className="input" value={walkMode} onChange={(e) => setWalkMode(e.target.value as "proj" | "rank" | "tiers")} aria-label="Suggest by">
              <option value="proj">Best projected</option>
              <option value="rank">My rankings</option>
              <option value="tiers">My tiers + projection</option>
            </select>
          </div>
          {playerTools}
          <input className="input" placeholder={`Search ${player ? shown.length : leagues.length} leagues…`} value={q} onChange={(e) => setQ(e.target.value)} />
          {filterTools}
          <div className="ldk-list" ref={listRef}>
            {shown.map((l) => (
              <div key={l.id} className={`ld-item ${l.id === activeId ? "on" : ""} ${walk && !walk.done && walk.ids.indexOf(l.id) >= 0 && walk.ids.indexOf(l.id) < walk.i ? "walked" : ""}`} onClick={() => { select(l.id); rememberLeague(l.id); }}>
                <span className={`ld-dot ${issues.has(l.id) ? "bad" : ""}`} title={issues.has(l.id) ? `${issues.get(l.id)} starter(s) out / bye / empty` : "Lineup looks set"} />
                <span className="ld-n">
                  {l.name}
                  <small>
                    {l.wins != null ? `${l.wins}-${l.losses}${l.ties ? `-${l.ties}` : ""}` : ""}
                    {issues.has(l.id) ? ` · ${issues.get(l.id)} to fix` : ""}
                    {onlyInj && injured.get(l.id) ? (
                      <em
                        className="ld-inj"
                        title={[...(injured.get(l.id)!.active), ...(injWithIr ? injured.get(l.id)!.onIr : [])]
                          .map((id) => `${pmap?.[id]?.n ?? id} (${pmap?.[id]?.inj}${injured.get(l.id)!.onIr.includes(id) ? ", in IR spot" : ""})`)
                          .join("\n")}
                      >
                        {injured.get(l.id)!.active.length} injured on roster
                        {injured.get(l.id)!.onIr.length ? ` · ${injured.get(l.id)!.onIr.length} in IR spot${injured.get(l.id)!.onIr.length === 1 ? "" : "s"}` : ""}
                        {irOpenOf(l) > 0 ? <span className="ld-iropen"> · {irOpenOf(l)} IR open</span> : <span className="ld-irfull"> · IR full</span>}
                      </em>
                    ) : null}
                    {player && roleIn.has(l.id) ? <RoleTags rows={roleIn.get(l.id)!} name={(id) => pmap?.[id]?.n ?? id} multi={players.length > 1} /> : null}
                  </small>
                </span>
                <a className="ld-out" href={sleeperTeamUrl(l.id)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open in Sleeper">
                  <SleeperGlyph size={13} />
                </a>
              </div>
            ))}
            {shown.length === 0 && <p className="hint" style={{ padding: 12 }}>No leagues match.</p>}
          </div>
        </aside>
        <div className="ldk-main">
          <div className="ldk-mobtools">
            {playerTools}
            {filterTools}
          </div>
          <select className="input ldk-mobile" value={activeId ?? ""} onChange={(e) => select(e.target.value)}>
            {nav.map((l) => (
              <option key={l.id} value={l.id}>{issues.has(l.id) ? "● " : ""}{l.name}</option>
            ))}
          </select>
          {active && (
            <SleeperLineup
              league={active}
              season={season}
              week={week}
              onPrev={nav.length > 1 ? () => go(-1) : undefined}
              onNext={nav.length > 1 ? () => go(1) : undefined}
              onNextFix={nextFix ? () => select(nextFix) : undefined}
              onIssues={reportIssues}
              onRefreshAll={liveState.reload}
              walk={walkInfo}
              focusPlayers={players}
              position={idx >= 0 ? `${idx + 1} of ${nav.length}` : undefined}
            />
          )}
          <SameSwap leagues={leagues} pmap={pmap} season={season} week={week} />
        </div>
      </div>
    </section>
  );
}
