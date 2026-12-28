"use client";

import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import Link from "next/link";
// "Set lineups" — every league on the left, the Sleeper-style lineup screen on the right. Click a league (or use
// ‹ › / the ← → keys) to move through them without leaving the page; each league opens straight from Sleeper's
// live roster. The ↗ next to a league opens it in Sleeper.
//
// Game day: a check at the top lists starters who can't play (Out / IR / Doubtful / bye) and whose games haven't started,
// across every league, with one click to walk through just those leagues. Injury data refreshes itself every 10 minutes
// on game days while the tab is open. "Fix all" walks through leagues one by one: the suggested lineup is shown,
// Enter accepts (saved to Sleeper), → skips, leagues already set are passed by themselves.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { checkLineup, type LineupFlag } from "@/lib/lineupCheck";
import { makeProjector } from "@/lib/customScore";
import { outTagIsStale } from "@/lib/injuryWindow";
import { useWillPlay } from "@/lib/willPlay";
import { fetchLeagueTransactions } from "@/lib/sleeperWrite";
import { classifyTransactions, type Claim } from "@/lib/inbox";
import { getStoredToken } from "@/lib/sleeperToken";
import { PlayoffViews } from "./PlayoffToggle";
import { keepForPlayoffs, setPlayoffOnly, usePlayoffScope } from "@/lib/usePlayoffStatus";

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
  force?: string[]; // "Start them all": players forced into each lineup
}

type Role = "start" | "bench" | "ir";

// Most leagues share a long prefix ("Fantic Redraft League … #181 $25 Draft"); the number is what tells them apart, so it
// leads and the rest is allowed to truncate.
function LeagueName({ name }: { name: string }) {
  const m = name.match(/#\s?(\d{1,4})/);
  if (!m) return <span className="ld-nm">{name}</span>;
  const rest = name.replace(m[0], "").replace(/\s{2,}/g, " ").trim();
  return (
    <span className="ld-nm" title={name}>
      <b className="ld-num">#{m[1]}</b> {rest}
    </span>
  );
}
const START_MAX = 12;
const FILTERS_KEY = "fantis_setlineups_filters_v1";
const GROUPS_KEY = "fantis_player_groups_v1";
type SavedFilters = { onlyIssues: boolean; onlyInj: boolean; injMin: number; injActiveOnly: boolean; injFewer: boolean; onlyRoom: boolean; walkMode: "proj" | "rank" | "tiers"; players: string[]; pNotStart: boolean };
const SLOT_NAME: Record<string, string> = { THU: "Thursday", FRI: "Friday", SAT: "Saturday", SUN_EARLY: "Sunday early", SUN_LATE: "Sunday late", MON: "Monday night" };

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

// "Projected more" swaps you've marked as fine ("my preference"), remembered in this browser for that week only.
// Key = week:league:in>out, so a DIFFERENT player out-projecting a starter later still shows up.
const OK_KEY = "fantis_projmore_ok_v1";
const okSubs = new Set<() => void>();
let okCache: { raw: string | null; set: Set<string> } = { raw: null, set: new Set() };
const readOk = (): Set<string> => {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(OK_KEY);
  } catch {
    /* blocked storage: nothing remembered */
  }
  if (raw !== okCache.raw) {
    let arr: string[] = [];
    try {
      arr = raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      arr = [];
    }
    okCache = { raw, set: new Set(Array.isArray(arr) ? arr : []) };
  }
  return okCache.set;
};
const EMPTY_OK = new Set<string>();
const writeOk = (next: Set<string>, week: number) => {
  // keep only this week's marks so the list never grows
  const keep = [...next].filter((k) => k.startsWith(`${week}:`));
  try {
    localStorage.setItem(OK_KEY, JSON.stringify(keep));
  } catch {
    /* private window: works for this visit only via the cache below */
    okCache = { raw: okCache.raw, set: new Set(keep) };
  }
  okSubs.forEach((f) => f());
};
const subOk = (f: () => void) => {
  okSubs.add(f);
  return () => okSubs.delete(f);
};
// The "starters can't play" banner can be closed (owner, 2026-10-23: "i still want it to pop up but make it so i can X
// it"). What's remembered is the exact set of player × league problems it showed; a new one makes it pop up again.
const GD_KEY = "fantis_gd_dismissed_v1";
const gdSubs = new Set<() => void>();
const readGd = (): string => {
  try {
    return localStorage.getItem(GD_KEY) ?? "";
  } catch {
    return "";
  }
};
const writeGd = (v: string) => {
  try {
    localStorage.setItem(GD_KEY, v);
  } catch {
    /* private window: the close still works for this visit */
  }
  gdSubs.forEach((f) => f());
};
const subGd = (f: () => void) => {
  gdSubs.add(f);
  return () => gdSubs.delete(f);
};
export const lookKey = (week: number, leagueId: string, f: { inId: string; outId: string | null }) => `${week}:${leagueId}:${f.inId}>${f.outId ?? "0"}`;

export default function LineupDesk({
  leagues: leaguesIn,
  week,
  season,
  initialId,
  initialWalk = null,
  initialPlayers = [],
  initialAdd = null,
}: {
  leagues: DeskLeague[];
  week: number;
  season: string;
  initialId: string | null;
  initialWalk?: "alerts" | "all" | "lock" | null;
  initialPlayers?: string[]; // ?player=<id>,<id>: show only the leagues where you have any of these players
  // ?add=<id>&leagues=a,b,c (from "Where's he available"): only those leagues, each opening with + Add player on him.
  initialAdd?: { player: string; leagues: string[] } | null;
}) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap, refresh, refreshing, updatedAt, newsAt } = usePlayerMap();
  // "Mark: will play" (Lineups → Optimize's injury board): players you think are playing despite an Out tag this week.
  const { overrides } = useWillPlay(week);
  // The same player map with those tags cleared, for the checks below (the list still shows the real tag).
  const pmapLogic = useMemo(() => {
    if (!pmap) return pmap;
    let copy: typeof pmap | null = null;
    for (const id of Object.keys(pmap)) {
      if (!overrides(id, pmap[id]?.inj)) continue;
      copy = copy ?? { ...pmap };
      copy[id] = { ...pmap[id], inj: null };
    }
    return copy ?? pmap;
  }, [pmap, overrides]);
  const [q, setQ] = useState("");
  // Filters panel can fold away so the league list gets the sidebar (owner, 2026-10-23: "the leagues on the left is
  // small … after i filter can u collapse"). Folds by itself when you open a league from a filtered list.
  const [toolsOpen, setToolsOpen] = useState(true);
  // Phones: the filters and player tools fold away so the lineup is right under the league picker.
  const [mobTools, setMobTools] = useState(false);
  const [onlyIssues, setOnlyIssues] = useState(false);
  // Injured filter: leagues with at least injMin players listed Out / IR / PUP / Sus / NA / DNR / COV
  // (players already in an IR spot count too, unless injActiveOnly is on — owner, 2026-11-03: "3+" read 0 once they'd moved everyone to IR).
  const [onlyInj, setOnlyInj] = useState(false);
  const [injMin, setInjMin] = useState(3);
  const [injActiveOnly, setInjActiveOnly] = useState(false);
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
  const [addMode, setAddMode] = useState(initialAdd);
  const addSet = useMemo(() => new Set(addMode?.leagues ?? []), [addMode]);
  // Add mode, "also the other leagues" (owner, 2026-11-10: "if i add a player for those 60, to also waiver in the other
  // leagues that the player is available in"): ignore the other filters and walk every league where he's free.
  const [addAll, setAddAll] = useState(false);
  // After adding a player with + Add player in one league: offer to queue him in every other league where he's free.
  const [justAdded, setJustAdded] = useState<{ pid: string; leagueId: string } | null>(null);
  const [pickedId, setActiveId] = useState<string | null>(() => {
    if (initialId && leagues.some((l) => l.id === initialId)) return initialId;
    if (initialAdd) {
      const first = leagues.find((l) => initialAdd.leagues.includes(l.id));
      if (first) return first.id;
    }
    if (initialPlayers.length) {
      const first = leagues.find((l) => initialPlayers.some((p) => l.players.includes(p)));
      if (first) return first.id;
    }
    return leagues[0]?.id ?? null;
  });
  // The open league can drop out of the list (site-wide "Playoffs only" switched on) — fall back to the first one left.
  const activeId = pickedId && leagues.some((l) => l.id === pickedId) ? pickedId : (leagues[0]?.id ?? null);
  const listRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const [kick, setKick] = useState<Record<string, string> | null>(null);
  const [wenv, setWenv] = useState<Awaited<ReturnType<typeof loadWeekEnv>> | null>(null);
  // "Projected more" filter: leagues where a bench / IR player out-projects a starter he can actually replace.
  const [onlyLook, setOnlyLook] = useState(false);
  // "3+ QBs" (owner, 2026-10-30): leagues where you roster at least 3 QBs (IR spots not counted). Combines with the other filters.
  const [onlyQb3, setOnlyQb3] = useState(false);
  // QB depth (owner, 2026-11-11: "filter for leagues with only 1 qb, or there's no startable qb this week").
  const [onlyQb1, setOnlyQb1] = useState(false);
  const [onlyTe1, setOnlyTe1] = useState(false); // one TE (or none) on the active roster
  const [onlyNoQb, setOnlyNoQb] = useState(false);
  // "Show these leagues" from a walkthrough's failure list (owner, 2026-11-28): only the leagues Sleeper refused, each with the
  // reason it gave. Combines with the other filters; Clear filters resets it.
  const [failFilter, setFailFilter] = useState<Map<string, string> | null>(null);
  // "Open roster spot" (owner, 2026-11-10: "where's the filter for empty bench / roster"): leagues where your active
  // roster (players not in IR spots) is below the league's roster size, from the live rosters. Combines with the others.
  const [onlyOpen, setOnlyOpen] = useState(false);
  // "Already claimed / No claim yet" (owner, 2026-11-10: "a filter for if there are already waivers in for those leagues,
  // like i already waivered in that league"): your pending waiver claims per league, read from Sleeper's private feed
  // with your connected token (same read as the lineup screen's claims panel), on demand.
  const [claimMode, setClaimMode] = useState<"any" | "has" | "none">("any");
  const [claimMap, setClaimMap] = useState<Map<string, Claim[]> | null>(null);
  const [claimScan, setClaimScan] = useState<{ busy: boolean; done: number; failed: number; msg?: string }>({ busy: false, done: 0, failed: 0 });
  const scanClaims = useCallback(async () => {
    const token = getStoredToken();
    if (!token) {
      setClaimScan({ busy: false, done: 0, failed: 0, msg: "Connect Sleeper on the lineup screen first (it's needed to read your claims)." });
      return;
    }
    setClaimScan({ busy: true, done: 0, failed: 0 });
    const out = new Map<string, Claim[]>();
    let i = 0, failed = 0, auth = false;
    const list = leagues.slice();
    const worker = async () => {
      while (i < list.length && !auth) {
        const l = list[i++];
        try {
          const raw = await fetchLeagueTransactions(token, { leagueId: l.id, rosterId: l.rosterId });
          out.set(l.id, classifyTransactions(l.id, l.rosterId, raw).claims);
        } catch (e) {
          failed++;
          if (/401|403|auth|token/i.test(String((e as Error)?.message ?? e))) auth = true;
        }
        setClaimScan((c) => ({ ...c, done: c.done + 1, failed }));
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    setClaimMap(out);
    setClaimScan({ busy: false, done: list.length, failed, msg: auth ? "Sleeper rejected the login token — reconnect on the lineup screen." : failed ? `${failed} league${failed === 1 ? "" : "s"} couldn't be read (left out of both lists).` : undefined });
  }, [leagues]);
  const pickClaimMode = (m: "any" | "has" | "none") => {
    setClaimMode(m);
    if (m !== "any" && !claimMap && !claimScan.busy) void scanClaims();
  };
  const claimHas = useMemo(() => {
    const s = new Set<string>();
    if (claimMap) for (const [id, c] of claimMap) if (c.length) s.add(id);
    return s;
  }, [claimMap]);
  // League type (owner, 2026-11-10: "a section to filter for only 1 qb leagues"). Superflex = a SUPER_FLEX slot or 2+ QB slots.
  const [qbKind, setQbKind] = useState<"all" | "1qb" | "sf">("all");
  // Site-wide "Playoff leagues only" switch (top menu) — same setting, also a chip here.
  const po = usePlayoffScope();
  const poMap = po.map;
  const [walk, setWalk] = useState<Walk | null>(null);
  const [walkMode, setWalkMode] = useState<"proj" | "rank" | "tiers">("proj");

  useEffect(() => {
    let live = true;
    loadWeekEnv(season, week)
      .then((e) => {
        if (!live) return;
        setKick(e.kick);
        setWenv(e);
      })
      .catch(() => {});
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
        if ((p?.inj && OUT.has(p.inj) && !overrides(id, p.inj) && !outTagIsStale(p.inj, kick?.[p.t ?? ""], wenv?.proj[id]?.pts_ppr ?? 0, now)) || (p?.t && BYE_WEEKS_2026[p.t] === week)) c++;
      }
      const live = liveIssues[l.id];
      const v = live ?? c;
      if (v) m.set(l.id, v);
    }
    return m;
  }, [liveLeagues, pmap, week, liveIssues, kick, now, wenv]);

  // "Projected more": every league's LIVE lineup against this week's projections (each league's own scoring), slot-aware.
  const lookOk = useSyncExternalStore(subOk, readOk, () => EMPTY_OK);
  const lookRaw = useMemo(() => {
    const m = new Map<string, LineupFlag[]>();
    if (!pmap || !wenv || liveState.loading) return m;
    const started = (id: string) => {
      const k = wenv.kick[pmap[id]?.t ?? ""];
      const at = k ? Date.parse(k) : NaN;
      return Number.isFinite(at) && at <= now;
    };
    for (const l of liveLeagues) {
      const proj = makeProjector(wenv.raw, wenv.proj, l.settings);
      const slotCodes = buildStartingSlots(l.rosterPositions).map((x) => x.code);
      const { flags } = checkLineup({
        slotCodes,
        starters: slotCodes.map((_, i) => l.starters[i] ?? "0"),
        players: l.players,
        reserve: l.reserve,
        posOf: (id) => pmap[id]?.p ?? null,
        // A stale Out tag doesn't count (lib/injuryWindow.ts), same as the lineup screen's suggestions.
        injOf: (id) => (overrides(id, pmap[id]?.inj) || outTagIsStale(pmap[id]?.inj, kick?.[pmap[id]?.t ?? ""], proj(id), now) ? null : pmap[id]?.inj ?? null),
        onBye: (id) => !!pmap[id]?.t && BYE_WEEKS_2026[pmap[id]!.t] === week,
        proj,
        locked: started,
      });
      if (flags.length) m.set(l.id, flags.sort((a, b) => b.gain - a.gain));
    }
    return m;
  }, [pmap, wenv, liveState.loading, liveLeagues, week, now, kick]);
  // What's left after the swaps you've marked fine.
  const lookMap = useMemo(() => {
    const m = new Map<string, LineupFlag[]>();
    for (const [id, flags] of lookRaw) {
      const left = flags.filter((f) => !lookOk.has(lookKey(week, id, f)));
      if (left.length) m.set(id, left);
    }
    return m;
  }, [lookRaw, lookOk, week]);
  const markFine = (ids: string[]) => {
    const next = new Set(lookOk);
    for (const id of ids) for (const f of lookMap.get(id) ?? []) next.add(lookKey(week, id, f));
    writeOk(next, week);
  };
  const markedFine = useMemo(() => {
    let n = 0;
    for (const [id, flags] of lookRaw) for (const f of flags) if (lookOk.has(lookKey(week, id, f))) n++;
    return n;
  }, [lookRaw, lookOk, week]);
  const [lookUndo, setLookUndo] = useState<Set<string> | null>(null);

  // Game-day check: which starters can't play, in how many leagues — only games that haven't kicked off (a started game
  // is locked, nothing to do there). Leagues already fixed on this screen drop off via the live report.
  const alert = useMemo(() => {
    if (!pmapLogic || liveState.loading) return { players: [], leagueIds: new Set<string>() };
    return cantPlayStarters(liveLeagues, pmapLogic, week, kick, now, (id) => liveIssues[id] === 0, (id) => (wenv?.proj[id]?.pts_ppr ?? 0) > 0);
  }, [liveLeagues, pmapLogic, week, kick, now, liveIssues, liveState.loading, wenv]);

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
      return x ? x.active.length + (injActiveOnly ? 0 : x.onIr.length) : 0;
    },
    [injured, injActiveOnly]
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

  const qbsOf = useMemo(() => {
    const m = new Map<string, string[]>();
    if (!pmap) return m;
    for (const l of liveLeagues) {
      const ir = new Set(l.reserve);
      m.set(l.id, l.players.filter((id) => pmap[id]?.p === "QB" && !ir.has(id)));
    }
    return m;
  }, [liveLeagues, pmap]);
  // Same for tight ends (IR spots not counted).
  const tesOf = useMemo(() => {
    const m = new Map<string, string[]>();
    if (!pmap) return m;
    for (const l of liveLeagues) {
      const ir = new Set(l.reserve);
      m.set(l.id, l.players.filter((id) => pmap[id]?.p === "TE" && !ir.has(id)));
    }
    return m;
  }, [liveLeagues, pmap]);
  const openOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of liveLeagues) {
      const size = l.rosterPositions.length;
      if (!size) continue;
      const ir = new Set(l.reserve);
      const active = l.players.filter((id) => !ir.has(id)).length;
      if (size - active > 0) m.set(l.id, size - active);
    }
    return m;
  }, [liveLeagues]);
  // A QB can't start this week: on bye, or Out/IR/PUP/Sus/NA/DNR/COV/Doubtful (a stale Out tag >48h before kickoff
  // with a projection counts as playable, same rule as the lineup screen).
  const qbCantPlay = useCallback(
    (id: string) => {
      const p = pmap?.[id];
      if (!p) return false;
      if (p.t && BYE_WEEKS_2026[p.t] === week) return true;
      return !!p.inj && OUT.has(p.inj) && !overrides(id, p.inj) && !outTagIsStale(p.inj, kick?.[p.t ?? ""], wenv?.proj[id]?.pts_ppr ?? 0, now);
    },
    [pmap, week, kick, wenv, now, overrides]
  );
  const noQbSet = useMemo(() => {
    const s = new Set<string>();
    for (const [id, qbs] of qbsOf) if (qbs.every((q) => qbCantPlay(q))) s.add(id);
    return s;
  }, [qbsOf, qbCantPlay]);
  const qb1Count = useMemo(() => [...qbsOf.values()].filter((x) => x.length <= 1).length, [qbsOf]);
  const te1Count = useMemo(() => [...tesOf.values()].filter((x) => x.length <= 1).length, [tesOf]);
  const qb3Count = useMemo(() => [...qbsOf.values()].filter((x) => x.length >= 3).length, [qbsOf]);

  const isSf = useCallback((l: { rosterPositions: string[] }) => l.rosterPositions.includes("SUPER_FLEX") || l.rosterPositions.filter((x) => x === "QB").length >= 2, []);
  const sfCount = useMemo(() => leagues.filter(isSf).length, [leagues, isSf]);

  const shownByFilters = useMemo(() => {
    const t = q.trim().toLowerCase();
    return leagues.filter(
      (l) =>
        (!t || l.name.toLowerCase().includes(t)) &&
        (!onlyIssues || issues.has(l.id)) &&
        (!onlyInj || injOk(l.id)) &&
        (!onlyRoom || roomLeagues.has(l.id)) &&
        (!onlyLook || lookMap.has(l.id)) &&
        (!onlyQb3 || (qbsOf.get(l.id)?.length ?? 0) >= 3) &&
        (!onlyTe1 || (tesOf.has(l.id) && (tesOf.get(l.id)?.length ?? 0) <= 1)) &&
        (!onlyQb1 || (qbsOf.has(l.id) && (qbsOf.get(l.id)?.length ?? 0) <= 1)) &&
        (!onlyNoQb || noQbSet.has(l.id)) &&
        (!onlyOpen || openOf.has(l.id)) &&
        keepForPlayoffs(poMap, l.id) &&
        (!failFilter || failFilter.has(l.id)) &&
        (claimMode === "any" || !claimMap || (claimMap.has(l.id) && (claimMode === "has") === claimHas.has(l.id))) &&
        (qbKind === "all" || (qbKind === "sf") === isSf(l)) &&
        (!addMode || addSet.has(l.id)) &&
        (!player ||
          (pFocus
            ? !!roleIn.get(l.id)?.some(([p, r]) => p === pFocus && (!pNotStart || r === "bench"))
            : roleIn.has(l.id) && (!pNotStart || notStarting(l.id))))
    );
  }, [leagues, q, onlyIssues, issues, onlyInj, injOk, onlyRoom, roomLeagues, onlyLook, lookMap, onlyQb3, qbsOf, onlyQb1, onlyTe1, tesOf, onlyNoQb, noQbSet, onlyOpen, openOf, poMap, failFilter, claimMode, claimMap, claimHas, qbKind, isSf, player, roleIn, pNotStart, notStarting, pFocus, addMode, addSet]);
  const addTotal = useMemo(() => (addMode ? leagues.filter((l) => addSet.has(l.id)) : []), [addMode, addSet, leagues]);
  const shown = addMode && addAll ? addTotal : shownByFilters;
  const addOthers = addMode && !addAll ? addTotal.length - shownByFilters.length : 0;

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
  // The next lineup lock: the earliest kickoff still ahead, and every game in that same window (Thursday night, Sunday
  // early, Sunday late, Monday night — Pacific time). Its players are everyone you roster on those teams.
  const nextLock = useMemo(() => {
    if (!pmap || !kick) return null;
    const future = Object.entries(kick)
      .map(([team, iso]) => ({ team, iso, t: Date.parse(iso) }))
      .filter((x) => Number.isFinite(x.t) && x.t > now)
      .sort((a, b) => a.t - b.t);
    if (!future.length) return null;
    const first = future[0];
    const slot = kickoffSlot(first.iso);
    const teams = new Set(future.filter((x) => kickoffSlot(x.iso) === slot && x.t - first.t < 20 * 3600_000).map((x) => x.team));
    const ids = [...exposure.entries()]
      .filter(([id]) => !!pmap[id]?.t && teams.has(pmap[id].t))
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
    const name = slot ? SLOT_NAME[slot] : "Next";
    return { at: first.t, iso: first.iso, name, ids };
  }, [pmap, kick, exposure, now]);
  const thursdayIds = nextLock?.ids ?? [];
  const thursdayOn = thursdayIds.length > 0 && players.length === thursdayIds.length && thursdayIds.every((id) => players.includes(id));
  // Leagues holding one of the next-lock players off IR (lockIds — "fix all the lineups for the list", owner 2026-11-07),
  // and those where one of them is sitting on your bench (lockBench).
  const { lockBench, lockIds } = useMemo(() => {
    if (!nextLock || liveState.loading) return { lockBench: 0, lockIds: [] as string[] };
    const set = new Set(nextLock.ids);
    let c = 0;
    const ids: string[] = [];
    for (const l of liveLeagues) {
      const st = l.starters.slice(0, buildStartingSlots(l.rosterPositions).length);
      if (l.players.some((id) => set.has(id) && !l.reserve.includes(id))) ids.push(l.id);
      if (l.players.some((id) => set.has(id) && !st.includes(id) && !l.reserve.includes(id))) c++;
    }
    const order = new Map(leagues.map((l, i) => [l.id, i]));
    ids.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    return { lockBench: c, lockIds: ids };
  }, [nextLock, liveLeagues, liveState.loading, leagues]);
  const [lockArmed, setLockArmed] = useState(false);

  // Every game this week that hasn't kicked off, with the players you roster in it — pick one game (or several) to see
  // exactly those players' leagues (owner, 2026-10-21: "I can't find each individual game for the Thursday players").
  const [gamesOpen, setGamesOpen] = useState(false);
  const games = useMemo(() => {
    if (!pmap || !kick) return [];
    const ctx = wenv?.ctx ?? {};
    const seen = new Set<string>();
    const out: { key: string; label: string; slot: string; t: number; iso: string; ids: string[] }[] = [];
    for (const [team, iso] of Object.entries(kick)) {
      const t = Date.parse(iso);
      if (!Number.isFinite(t) || t <= now) continue;
      const c = ctx[team];
      const opp = c?.opponent ?? null;
      const home = c ? (c.homeAway === "home" ? team : opp!) : team;
      const away = c ? (c.homeAway === "home" ? opp! : team) : null;
      const key = [home, away].filter(Boolean).sort().join("-");
      if (seen.has(key)) continue;
      seen.add(key);
      const teams = new Set([home, away].filter(Boolean) as string[]);
      const ids = [...exposure.entries()]
        .filter(([id]) => !!pmap[id]?.t && teams.has(pmap[id].t))
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id);
      out.push({ key, label: away ? `${away} @ ${home}` : home, slot: kickoffSlot(iso) ?? "", t, iso, ids });
    }
    return out.sort((a, b) => a.t - b.t || a.label.localeCompare(b.label));
  }, [pmap, kick, wenv, exposure, now]);
  const gameOn = (g: { ids: string[] }) => g.ids.length > 0 && g.ids.every((id) => players.includes(id));
  const toggleGame = (g: { ids: string[] }) => {
    if (gameOn(g)) setPicked(players.filter((id) => !g.ids.includes(id)));
    else setPicked([...players, ...g.ids.filter((id) => !players.includes(id))]);
  };

  // Saved player groups (browser-local): e.g. "Thursday guys", "Questionables".
  const [groups, setGroups] = useState<{ name: string; ids: string[] }[]>([]);
  const [groupName, setGroupName] = useState<string | null>(null);
  const saveGroups = (g: { name: string; ids: string[] }[]) => {
    setGroups(g);
    try { window.localStorage.setItem(GROUPS_KEY, JSON.stringify(g)); } catch { /* storage blocked — kept for this visit */ }
  };
  // "Start them all": one click saves a lineup that starts the picked players everywhere they're benched.
  const [startArmed, setStartArmed] = useState(false);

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
  const addPlayers = (ids: string[]) => setPicked([...players, ...ids.filter((id) => !players.includes(id))].slice(0, 150));
  const removePlayer = (id: string) => setPicked(players.filter((p) => p !== id));
  // Remember the filters between visits (browser-local). Restored once after load; a ?player= link wins over saved players.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    try {
      const g = JSON.parse(window.localStorage.getItem(GROUPS_KEY) ?? "[]");
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore from localStorage after hydration
      if (Array.isArray(g)) setGroups(g.filter((x) => x && typeof x.name === "string" && Array.isArray(x.ids)));
      const v = JSON.parse(window.localStorage.getItem(FILTERS_KEY) ?? "null") as SavedFilters | null;
      if (!v || initialAdd) return; // add mode shows exactly the leagues it was opened with
      setOnlyIssues(!!v.onlyIssues);
      setOnlyInj(!!v.onlyInj);
      if (typeof v.injMin === "number") setInjMin(v.injMin);
      setInjActiveOnly(!!v.injActiveOnly);
      setInjFewer(!!v.injFewer);
      setOnlyRoom(!!v.onlyRoom);
      if (v.walkMode === "proj" || v.walkMode === "rank" || v.walkMode === "tiers") setWalkMode(v.walkMode);
      if (!initialPlayers.length && !initialWalk && Array.isArray(v.players) && v.players.length) {
        playerRef.current = v.players;
        setPlayers(v.players);
        setPNotStart(!!v.pNotStart);
      }
    } catch {
      /* nothing saved, or storage blocked */
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!restored.current) return;
    const v: SavedFilters = { onlyIssues, onlyInj, injMin, injActiveOnly, injFewer, onlyRoom, walkMode, players, pNotStart };
    try { window.localStorage.setItem(FILTERS_KEY, JSON.stringify(v)); } catch { /* storage blocked */ }
  }, [onlyIssues, onlyInj, injMin, injActiveOnly, injFewer, onlyRoom, walkMode, players, pNotStart]);
  const filtersOn = onlyIssues || onlyInj || onlyRoom || onlyLook || onlyQb3 || onlyQb1 || onlyTe1 || onlyNoQb || onlyOpen || !!failFilter || claimMode !== "any" || qbKind !== "all" || player || pNotStart || !!q || !!addMode;
  const resetFilters = () => {
    setOnlyIssues(false);
    setOnlyInj(false);
    setOnlyRoom(false);
    setOnlyLook(false);
    setOnlyQb3(false);
    setOnlyQb1(false);
    setOnlyTe1(false);
    setOnlyNoQb(false);
    setOnlyOpen(false);
    setFailFilter(null);
    setClaimMode("any");
    setQbKind("all");
    setQ("");
    setPFocus(null);
    setPicked([]);
    setAddMode(null);
  };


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

  const [addQ, setAddQ] = useState("");
  const freeIn = useCallback(
    (pid: string) => leagues.filter((l) => { const lv = liveState.live[l.id]; return !!lv?.allRostered && !lv.allRostered.includes(pid); }).map((l) => l.id),
    [leagues, liveState.live]
  );
  const addOptions = useMemo(() => {
    const t = addQ.trim().toLowerCase();
    if (!pmap || t.length < 2) return [];
    return Object.entries(pmap)
      .filter(([, e]) => !!e.t && ["QB", "RB", "WR", "TE", "K", "DEF"].includes(e.p) && e.n.toLowerCase().includes(t))
      .sort((a, b) => (a[1].rk ?? 9999) - (b[1].rk ?? 9999))
      .slice(0, 8)
      .map(([id]) => ({ id, free: freeIn(id).length }));
  }, [addQ, pmap, freeIn]);
  // ---- "Fix all" walkthrough ----
  const startWalk = (ids: string[], mode: "proj" | "rank" | "tiers", auto = false, force?: string[]) => {
    if (ids.length === 0) return;
    setWalk({ ids, i: 0, changed: 0, skipped: 0, same: 0, failed: 0, failures: [], mode, done: false, auto, force });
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
      ? { mode: walk.mode, step: walk.i + 1, total: walk.ids.length, changed: walk.changed, skipped: walk.skipped, same: walk.same, onAccept, onSkip, onSame, onStop: stopWalk, onAuto: (on: boolean) => setWalk((w) => (w ? { ...w, auto: on } : w)), auto: walk.auto, failed: walk.failed, onFail, force: walk.force }
      : undefined;
  // Auto-fix needs one deliberate click to arm it (it saves every listed league without stopping).
  const [autoArmed, setAutoArmed] = useState(false);
  const [fixAllArmed, setFixAllArmed] = useState(false);
  // "Fix all 200+ to highest projected" (owner, 2026-11-17): one button at the top, every league (filters ignored).
  const [everyArmed, setEveryArmed] = useState(false);
  // Top "Mass move to IR" button (owner, 2026-12-22): the same "Move everyone to IR" panel, over every league on the page.
  const [massIr, setMassIr] = useState(false);

  // Start a walkthrough requested by the link once the data it needs is in (alerts need injuries + kickoffs).
  const autoWalked = useRef(false);
  const gdDismissed = useSyncExternalStore(subGd, readGd, () => "");
  useEffect(() => {
    if (!initialWalk || autoWalked.current || !pmap) return;
    if ((initialWalk === "alerts" || initialWalk === "lock") && (!kick || liveState.loading)) return;
    autoWalked.current = true;
    if (initialWalk === "lock" && nextLock) setPicked(nextLock.ids);
    const ids =
      initialWalk === "alerts" ? leagues.filter((l) => alert.leagueIds.has(l.id)).map((l) => l.id) : initialWalk === "lock" ? lockIds : leagues.map((l) => l.id);
    window.history.replaceState(null, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time start requested by the URL
    if (ids.length) startWalk(ids, "proj");
  }, [initialWalk, pmap, kick, leagues, alert]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = leagues.find((l) => l.id === activeId) ?? null;
  const injAge = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 60000)) : null;

  if (leagues.length === 0) {
    return (
      <section className="sec">
        <p className="hint">{po.on ? "No playoff leagues to show. Turn off Playoffs only in the top menu to see every league." : "No in-season leagues with a synced roster yet."}</p>
      </section>
    );
  }

  const alertPlayers = alert.players.map((p) => [p.id, p] as const);
  // Signature of what the banner shows: every player × league pair, or "clear" when nothing is wrong.
  const gdSig = alertPlayers.length
    ? alertPlayers.flatMap(([id, e]) => e.leagues.map((l) => `${id}@${l}`)).sort().join(",")
    : "clear";
  // Closed and nothing new since → hidden. Each problem the banner showed when closed stays acknowledged; any new one reopens it.
  const gdHidden =
    !liveState.loading &&
    !!gdDismissed &&
    (gdSig === "clear" ? gdDismissed === "clear" : gdSig.split(",").every((k) => gdDismissed.split(",").includes(k)));

  // The filter chips + Move-everyone-to-IR panel: in the sidebar on wide screens, above the lineup on phones (the sidebar is hidden under 900px).
  // "Player to add" (owner, 2026-11-10: "a way to filter for the player i want to add"): search anyone, see how many
  // of your leagues he is free in (live rosters: nobody has him there), pick him -> add mode: only those leagues,
  // with + Add player open on him in each (it sends an add, or a claim when he is on waivers).
  const justOthers = justAdded ? freeIn(justAdded.pid).filter((id) => id !== justAdded.leagueId) : [];
  const queueJustAdded = () => {
    if (!justAdded || !justOthers.length) return;
    setAddMode({ player: justAdded.pid, leagues: justOthers });
    setAddAll(true);
    setJustAdded(null);
    select(justOthers[0]);
  };
  const pickAdd = (pid: string) => {
    const ids = freeIn(pid);
    setAddQ("");
    if (!ids.length) return;
    setAddMode({ player: pid, leagues: ids });
    setAddAll(false);
    // Open the first league that also passes the other filters (e.g. Open roster spot), if any.
    select(shownByFilters.find((l) => ids.includes(l.id))?.id ?? ids[0]);
  };
  const addTools = (
    <div className="ld-addfind">
      <span className="ld-addfind-l">Player to add</span>
      <input
        className="input"
        placeholder={liveState.loading ? "Reading your leagues…" : "Search a player to add…"}
        value={addQ}
        onChange={(e) => setAddQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && addOptions[0]?.free) pickAdd(addOptions[0].id); }}
        aria-label="Find the leagues where a player is free to add"
      />
      {addQ.trim().length >= 2 && (
        <div className="ld-addfind-opts">
          {addOptions.length === 0 && <p className="hint">No player matches.</p>}
          {addOptions.map(({ id, free }) => (
            <button key={id} type="button" disabled={!free || liveState.loading} onClick={() => pickAdd(id)}
              title={free ? `Show the ${free} leagues where nobody has him` : "Rostered in every league (or rosters are still loading)"}>
              <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} />
              <span>{pmap?.[id]?.n}</span>
              <small>{pmap?.[id]?.p} · {pmap?.[id]?.t}{pmap?.[id]?.inj ? ` · ${pmap[id].inj}` : ""}</small>
              <em className={free ? "on" : ""}>{liveState.loading ? "…" : free ? `free in ${free}` : "taken everywhere"}</em>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const filterTools = (
    <>
    <div className="ldk-chips">
      <button className={`chip-filter ${!onlyIssues && !onlyInj && !onlyRoom && !onlyLook ? "on" : ""}`} onClick={() => { setOnlyIssues(false); setOnlyInj(false); setOnlyRoom(false); setOnlyLook(false); }}>All ({leagues.length})</button>
      <button className={`chip-filter ${onlyIssues ? "on" : ""}`} onClick={() => { setOnlyIssues(true); setOnlyInj(false); setOnlyRoom(false); setOnlyLook(false); }}>Needs a fix ({issues.size})</button>
      <button
        className={`chip-filter ${onlyInj && injMin === 1 ? "on" : ""}`}
        onClick={() => { setOnlyInj(true); setInjMin(1); setInjFewer(false); setOnlyIssues(false); setOnlyRoom(false); setOnlyLook(false); }}
        title="Every league where at least one of your players is listed Out, IR, PUP, Suspended, NA, DNR or COVID, including players already in IR spots (not Doubtful or Questionable)"
      >
        Any Out/IR ({liveState.loading ? "…" : anyInj})
      </button>
      <button
        className={`chip-filter ${onlyInj && injMin !== 1 ? "on" : ""}`}
        onClick={() => { setOnlyInj(true); setInjMin((v) => (v === 1 ? 3 : v)); setOnlyIssues(false); setOnlyRoom(false); setOnlyLook(false); }}
        title="Leagues where at least this many of your players are listed Out, IR, PUP, Suspended, NA, DNR or COVID, including players already in IR spots (not Doubtful or Questionable)"
      >
        {onlyInj && injMin !== 1 ? (injFewer ? `1–${injMin}` : `${injMin}+`) : "3+"} Out/IR ({liveState.loading ? "…" : onlyInj && injMin !== 1 ? injMatches : threeInj})
      </button>
      <button
        className={`chip-filter ${onlyRoom ? "on" : ""}`}
        onClick={() => { setOnlyRoom(true); setOnlyInj(false); setOnlyIssues(false); setOnlyLook(false); }}
        title="Leagues where an Out / IR / PUP / Sus / NA player on your roster can go to IR without dropping anyone: an open IR spot (e.g. 2 of 3 used), or a spot held by someone who no longer qualifies (healthy / Questionable / Doubtful) who goes back to your bench"
      >
        Room on IR ({liveState.loading ? "…" : roomLeagues.size})
      </button>
      <button
        className={`chip-filter ${onlyLook ? "on" : ""}`}
        onClick={() => { setOnlyLook((v) => !v); setOnlyInj(false); setOnlyIssues(false); setOnlyRoom(false); }}
        title="Quick check: leagues where someone on your bench or in an IR spot projects 1.5+ more than a starter he could actually replace (positions respected, games that started left out)"
      >
        Projected more ({liveState.loading || !wenv ? "…" : lookMap.size})
      </button>
      <button
        className={`chip-filter ${onlyQb3 ? "on" : ""}`}
        onClick={() => setOnlyQb3((v) => !v)}
        title="Leagues where you roster 3 or more QBs (players in IR spots not counted). Combines with the other filters."
      >
        3+ QBs ({liveState.loading || !pmap ? "…" : qb3Count})
      </button>
      <button
        className={`chip-filter ${onlyQb1 ? "on" : ""}`}
        onClick={() => setOnlyQb1((v) => !v)}
        title="Leagues where you roster only one QB (or none) — players in IR spots not counted. Combines with the other filters."
      >
        Only 1 QB ({liveState.loading || !pmap ? "…" : qb1Count})
      </button>
      <button
        className={`chip-filter ${onlyTe1 ? "on" : ""}`}
        onClick={() => setOnlyTe1((v) => !v)}
        title="Leagues where you have only one TE (or none) on your active roster — players in IR spots not counted. Combines with the other filters."
      >
        Only 1 TE ({liveState.loading || !pmap ? "…" : te1Count})
      </button>
      <button
        className={`chip-filter ${onlyNoQb ? "on" : ""}`}
        onClick={() => setOnlyNoQb((v) => !v)}
        title="Leagues where none of your QBs can start this week: on bye, or Out / IR / PUP / Sus / Doubtful (an old Out tag more than 48h before kickoff, with a projection, counts as playable). Combines with the other filters."
      >
        No QB to start ({liveState.loading || !pmap ? "…" : noQbSet.size})
      </button>
      {failFilter && (
        <button className="chip-filter on" onClick={() => setFailFilter(null)} title="Only the leagues Sleeper refused in the last run, each with Sleeper's reason under the name. Tap to clear.">
          Failed last run ({failFilter.size}) ×
        </button>
      )}
      <button
        className={`chip-filter ${onlyOpen ? "on" : ""}`}
        onClick={() => setOnlyOpen((v) => !v)}
        title="Leagues with an empty roster spot: your active roster (IR spots not counted) is below the league's roster size, so you can add without dropping. Combines with the other filters."
      >
        Open roster spot ({liveState.loading ? "…" : openOf.size})
      </button>
      <button
        className={`chip-filter ${po.on ? "on" : ""}`}
        onClick={() => setPlayoffOnly(!po.on)}
        title="Only leagues where you're still in the playoffs. Same switch as the trophy button in the top menu — it applies to every page."
      >
        Playoffs only {po.on && !po.loading ? `(${leagues.length})` : ""}
      </button>
    </div>
    <PlayoffViews />
    <div className="ld-qbkind" role="group" aria-label="Your waiver claims">
      <span>Your claims</span>
      {([["any", "Any"], ["has", "Already claimed"], ["none", "No claim yet"]] as const).map(([k, label]) => (
        <button key={k} className={`chip-filter ${claimMode === k ? "on" : ""}`} aria-pressed={claimMode === k} onClick={() => pickClaimMode(k)}
          title={k === "has" ? "Leagues where you already have a pending waiver claim" : k === "none" ? "Leagues where you have no pending waiver claim yet" : "Ignore waiver claims"}>
          {label}
          {k !== "any" && claimMap ? ` (${k === "has" ? claimHas.size : claimMap.size - claimHas.size})` : ""}
        </button>
      ))}
      {claimScan.busy ? (
        <em className="ld-claimscan">Reading your claims… {claimScan.done}/{leagues.length}</em>
      ) : claimMap ? (
        <button type="button" className="link ld-claimscan" onClick={() => void scanClaims()}>↻ re-check</button>
      ) : null}
      {claimScan.msg && <em className="ld-claimscan warn">{claimScan.msg}</em>}
    </div>
    <div className="ld-qbkind" role="group" aria-label="League type">
      <span>League type</span>
      {([["all", "All", leagues.length], ["1qb", "1-QB only", leagues.length - sfCount], ["sf", "Superflex / 2QB", sfCount]] as const).map(([k, label, n]) => (
        <button key={k} className={`chip-filter ${qbKind === k ? "on" : ""}`} aria-pressed={qbKind === k} onClick={() => setQbKind(k)}
          title={k === "1qb" ? "Leagues with one QB slot and no superflex" : k === "sf" ? "Leagues with a superflex slot or 2+ QB slots" : "Every league"}>
          {label} ({n})
        </button>
      ))}
    </div>
    {onlyLook && (
      <div className="ld-lookbar">
        {lookMap.size > 0 ? (
          <button
            type="button"
            className="btn sm"
            title="These lineups are how you want them — hide every swap listed here for the rest of this week (a different player projecting more later still shows up)"
            onClick={() => {
              setLookUndo(new Set(lookOk));
              markFine([...lookMap.keys()]);
            }}
          >
            ✓ All good · {lookMap.size}
          </button>
        ) : (
          <span className="ld-lookdone">✓ Nothing left to look at</span>
        )}
        {lookUndo ? (
          <button type="button" className="link" onClick={() => { writeOk(lookUndo, week); setLookUndo(null); }}>Undo</button>
        ) : markedFine > 0 ? (
          <button type="button" className="link" title="Show the swaps you marked fine this week again" onClick={() => writeOk(new Set(), week)}>
            Show {markedFine} marked fine
          </button>
        ) : null}
      </div>
    )}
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
          <input type="checkbox" checked={injActiveOnly} onChange={(e) => setInjActiveOnly(e.target.checked)} /> leave out players already in IR spots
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

  // "Start them all": the picked players (or just the tapped one), and the leagues where one of them is benched.
  const startForce = pFocus ? [pFocus] : players;
  const startSet = new Set(startForce);
  // Only for a short list: forcing 100 players (e.g. a whole Sunday window) would bench better players everywhere.
  const startTooMany = !pFocus && players.length > START_MAX;
  const startIds = startTooMany ? [] : liveLeagues.filter((l) => roleIn.get(l.id)?.some(([p, r]) => startSet.has(p) && r === "bench")).map((l) => l.id);
  const who = pFocus ? (pmap?.[pFocus]?.n ?? "him") : "them";

  // "Fix all N" for every league holding a player in the next lock window (one by one, or auto-run after one confirm).
  const busyWalk = !!walk && !walk.done;
  const lockName = nextLock?.name ?? "Next";
  const lockFix =
    lockIds.length > 0 ? (
      lockArmed ? (
        <span className="lockfix">
          <span className="lockfix-q">Save the {walkMode === "proj" ? "best-projected" : walkMode === "rank" ? "My rankings" : "tiers + projection"} lineup in all {lockIds.length}? Each is checked against Sleeper first.</span>
          <button className="btn sm" onClick={() => { setLockArmed(false); if (nextLock) setPicked(nextLock.ids); startWalk(lockIds, walkMode, true); }}>Yes, auto-run {lockIds.length}</button>
          <button className="btn ghost sm" onClick={() => setLockArmed(false)}>Cancel</button>
        </span>
      ) : (
        <span className="lockfix">
          <button className="btn sm" disabled={busyWalk} onClick={() => { if (nextLock) setPicked(nextLock.ids); startWalk(lockIds, walkMode); }} title={`Walk through every league with one of your ${lockName} players; accept or skip each suggested lineup`}>
            ▶ Fix all {lockIds.length} {lockName} lineups
          </button>
          <button className="btn ghost sm" disabled={busyWalk} onClick={() => setLockArmed(true)} title="Saves the suggested lineup in each of these leagues without stopping. Stop / Esc halts it.">
            ⚡ Auto-run
          </button>
        </span>
      )
    ) : null;

  // Player filter panel: in the sidebar on desktop, above the lineup on phones (the sidebar is hidden under 900px).
  const playerTools = (
    <>
          <div className="pf-quick">
            {nextLock && thursdayIds.length > 0 && (
              <button
                type="button"
                className={`chip-filter pf-thu ${thursdayOn ? "on" : ""}`}
                onClick={() => setPicked(thursdayOn ? [] : thursdayIds)}
                title={`Every player you roster in the ${nextLock.name} games (${formatPacific(new Date(nextLock.iso))}):\n` + thursdayIds.map((id) => pmap?.[id]?.n ?? id).join("\n")}
              >
                {nextLock.name} games · {thursdayIds.length} player{thursdayIds.length === 1 ? "" : "s"}
              </button>
            )}
            {thursdayOn && lockFix && <div className="pf-lockfix">{lockFix}</div>}
            {games.length > 0 && (
              <button
                type="button"
                className={`chip-filter ${gamesOpen ? "on" : ""}`}
                onClick={() => setGamesOpen((v) => !v)}
                aria-expanded={gamesOpen}
                title="Pick one game (or several) and see only those players' leagues"
              >
                Pick a game {gamesOpen ? "▴" : "▾"}
              </button>
            )}
            {groups.map((g) => {
              const on = g.ids.length === players.length && g.ids.every((id) => players.includes(id));
              return (
                <span key={g.name} className={`pf-group ${on ? "on" : ""}`}>
                  <button type="button" onClick={() => setPicked(on ? [] : g.ids)} title={g.ids.map((id) => pmap?.[id]?.n ?? id).join("\n")}>
                    {g.name} · {g.ids.length}
                  </button>
                  <button type="button" className="pf-gx" onClick={() => saveGroups(groups.filter((x) => x.name !== g.name))} aria-label={`Delete group ${g.name}`} title="Delete this group">×</button>
                </span>
              );
            })}
          </div>
          {gamesOpen && games.length > 0 && (
            <div className="pf-games">
              {games.map((g, i) => {
                const head = i === 0 || games[i - 1].slot !== g.slot;
                const on = gameOn(g);
                return (
                  <Fragment key={g.key}>
                    {head && <div className="pf-gslot">{SLOT_NAME[g.slot] ?? "Games"} · {formatPacific(new Date(g.iso))}</div>}
                    <button
                      type="button"
                      className={`pf-game ${on ? "on" : ""}`}
                      disabled={g.ids.length === 0}
                      onClick={() => toggleGame(g)}
                      title={g.ids.length ? g.ids.map((id) => pmap?.[id]?.n ?? id).join("\n") : "You don't roster anyone in this game"}
                    >
                      <b>{g.label}</b>
                      <span>{g.ids.length ? `${g.ids.length} player${g.ids.length === 1 ? "" : "s"}` : "none of yours"}</span>
                      {on && <i aria-hidden>✓</i>}
                    </button>
                  </Fragment>
                );
              })}
              <p className="pf-ghint">Tap a game to add its players to the filter (tap again to remove). Each player then shows Starting / Bench counts — tap one to see only his leagues.</p>
            </div>
          )}
          {player && (
            <div className="pf pf-multi">
              <div className="pf-mhead">
                <b>{players.length} player{players.length === 1 ? "" : "s"} · {roleIn.size} league{roleIn.size === 1 ? "" : "s"}</b>
                <span className="pf-mlinks">
                  {groupName === null ? (
                    <button type="button" className="link" onClick={() => setGroupName("")} title="Save these players as a group you can load in one tap">Save group</button>
                  ) : null}
                  <button type="button" className="link" onClick={() => setPicked([])}>Clear all</button>
                </span>
              </div>
              {groupName !== null && (
                <form
                  className="pf-gsave"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const name = groupName.trim().slice(0, 30);
                    if (!name) return;
                    saveGroups([{ name, ids: players }, ...groups.filter((g) => g.name !== name)].slice(0, 12));
                    setGroupName(null);
                  }}
                >
                  <input className="input" autoFocus placeholder="Group name, e.g. Thursday guys" value={groupName} onChange={(e) => setGroupName(e.target.value)} maxLength={30} />
                  <button className="btn sm" type="submit" disabled={!groupName.trim()}>Save</button>
                  <button className="btn ghost sm" type="button" onClick={() => setGroupName(null)}>Cancel</button>
                </form>
              )}
              <div className="pf-phead" aria-hidden>
                <span>Player · tap for his leagues</span>
                <span>Start</span>
                <span>Bench</span>
                <span>IR</span>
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
                      <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} />
                      <span
                        className="pf-txt"
                        title={`${pmap?.[id]?.n ?? id} · ${pmap?.[id]?.p} · ${t || "FA"}${pmap?.[id]?.inj ? ` · ${pmap[id].inj}` : ""}${k ? ` · ${formatPacific(new Date(k))}${Date.parse(k) > now ? ` (in ${formatCountdown(Date.parse(k) - now)})` : " · started"}` : ""}\nStarting in ${c.start} · Bench in ${c.bench} · IR in ${c.ir}`}
                      >
                        <b>{pmap?.[id]?.n ?? id}</b>
                        <small>
                          {pmap?.[id]?.p}
                          {pmap?.[id]?.inj ? <em> {pmap[id].inj}</em> : null}
                        </small>
                      </span>
                      <span className="pf-num st" title="Starting">{c.start}</span>
                      <span className={`pf-num ${c.bench ? "bn" : "zero"}`} title="On your bench">{c.bench}</span>
                      <span className={`pf-num ${c.ir ? "" : "zero"}`} title="In an IR spot">{c.ir}</span>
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
              {startTooMany && notStartingCount > 0 && (
                <p className="pf-focusnote">To start players everywhere in one click, pick up to {START_MAX} (or tap one player above).</p>
              )}
              {!liveState.loading && startIds.length > 0 && (startArmed ? (
                  <div className="pf-startconfirm">
                    <span>
                      Start {who} in all {startIds.length} league{startIds.length === 1 ? "" : "s"} where {pFocus ? "he's" : "one is"} benched? Each league is
                      read live, saved, then checked on Sleeper. Out / Doubtful / bye players and games already started are never forced; the
                      rest of each lineup follows &ldquo;{walkMode === "proj" ? "Best projected" : walkMode === "rank" ? "My rankings" : "My tiers + projection"}&rdquo;.
                    </span>
                    <span className="pf-startbtns">
                      <button className="btn sm" onClick={() => { setStartArmed(false); startWalk(startIds, walkMode, true, startForce); }}>Yes, start {who}</button>
                      <button className="btn ghost sm" onClick={() => setStartArmed(false)}>Cancel</button>
                    </span>
                  </div>
                ) : (
                  <button className="btn sm gd-auto pf-start" onClick={() => setStartArmed(true)} disabled={!!walk && !walk.done}>
                    ⚡ Start {who} in {startIds.length} league{startIds.length === 1 ? "" : "s"}
                  </button>
                ))}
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
      {!gdHidden && (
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
          <span className="gd-age mob-hide">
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
        {!liveState.loading && (
          <button
            type="button"
            className="gd-x"
            onClick={() => writeGd(alertPlayers.length ? Array.from(new Set([...gdSig.split(","), ...(gdDismissed && gdDismissed !== "clear" ? gdDismissed.split(",") : [])])).join(",") : "clear")}
            aria-label="Close this banner"
            title="Close — it pops up again when a new starter can't play"
          >
            ×
          </button>
        )}
      </div>
      )}

      {nextLock && lockIds.length > 0 && nextLock.at - now < 36 * 3600_000 && (
        <div className={`lockwarn ${nextLock.at - now < 3 * 3600_000 ? "soon" : ""}`}>
          <span className="lockwarn-ic" aria-hidden>⏱</span>
          <span>
            <b>{nextLock.name} games lock in {formatCountdown(nextLock.at - now)}</b> ({formatPacific(new Date(nextLock.iso))}) · {lockIds.length} league{lockIds.length === 1 ? "" : "s"} with your {nextLock.ids.length} {nextLock.name} players
            {lockBench > 0 && <> · {lockBench} with one on the bench</>}
          </span>
          {lockFix}
          <button
            className="btn ghost sm"
            hidden={lockBench === 0}
            onClick={() => {
              setPicked(nextLock.ids);
              setPNotStart(true);
              setPFocus(null);
            }}
          >
            Show benched ›
          </button>
        </div>
      )}
      {walk?.done && (
        <div className="walk-done">
          <b>{walk.auto ? "Auto-run finished" : "Walkthrough finished"}</b> · {walk.changed} lineup{walk.changed === 1 ? "" : "s"} updated · {walk.skipped} skipped · {walk.same} already set
          {walk.failed ? <span className="walk-failed"> · {walk.failed} failed</span> : null}
          {walk.i < walk.ids.length ? <span> · stopped after {walk.i} of {walk.ids.length}{walk.auto ? " (Stop was pressed, or Sleeper isn’t connected — connect on the lineup screen and press Auto-fix / Auto-run again; leagues already set are passed)" : ""}</span> : null}
          {walk.failures.length > 0 && (
            <button
              className="btn sm"
              onClick={() => {
                const m = new Map(walk.failures.map((x) => [x.id, x.msg] as [string, string]));
                setFailFilter(m);
                setToolsOpen(true);
                select(walk.failures[0].id);
              }}
              title="Narrow the league list to just these leagues, with Sleeper's reason under each name"
            >
              Show these {walk.failures.length} leagues ›
            </button>
          )}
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

      <div className={`ldk-every${everyArmed ? " armed" : ""}`}>
        {everyArmed ? (
          <>
            <span>
              Save the <b>highest-projected</b> lineup in <b>all {leagues.length} leagues</b> now? Each league is read live from Sleeper,
              saved, then read back to confirm. Leagues already set are passed; games already started are never touched. Stop / Esc halts it.
            </span>
            <button
              className="btn sm"
              onClick={() => {
                setEveryArmed(false);
                startWalk(leagues.map((l) => l.id), "proj", true);
              }}
            >
              Yes, set all {leagues.length}
            </button>
            <button className="btn ghost sm" onClick={() => setEveryArmed(false)}>Cancel</button>
          </>
        ) : (
          <>
            <span>
              <b>Every league to its highest projection</b><em className="mob-hide"> · this week, Sleeper projections with each league&rsquo;s scoring, early games in true
              slots and late games in FLEX</em>
            </span>
            <button
              className="btn sm"
              onClick={() => setEveryArmed(true)}
              disabled={(!!walk && !walk.done) || !leagues.length}
              title="Ignores the filters on the left — runs over every league on this page"
            >
              ⚡ Fix all {leagues.length} lineups
            </button>
          </>
        )}
      </div>

      <div className={`ldk-every ldk-massir-bar${massIr ? " armed" : ""}`}>
        <span>
          <b>Mass move to IR</b><em className="mob-hide"> · every Out / IR player in an open IR spot, in {roomLeagues.size} league{roomLeagues.size === 1 ? "" : "s"}
          {" "}(a healthy player sitting in IR comes back to your bench) · nobody dropped · one confirm first</em>
        </span>
        <button
          className={`btn ${massIr ? "ghost " : ""}sm`}
          onClick={() => setMassIr((v) => !v)}
          disabled={!pmap || liveState.loading}
          title="Ignores the filters on the left — every league on this page"
        >
          {massIr ? "Close" : `Move to IR in ${roomLeagues.size} league${roomLeagues.size === 1 ? "" : "s"}`}
        </button>
      </div>
      {massIr && pmap && !liveState.loading && (
        <IrSweep
          leagues={liveLeagues}
          pmap={pmap}
          week={week}
          locked={sweepLocked}
          onDone={liveState.reload}
          allLeagues={liveLeagues}
          startOpen
          flagOver={3}
          onOpenLeague={(id) => {
            select(id);
            rememberLeague(id);
          }}
          onPickPlayer={(id) => {
            setMassIr(false);
            choosePlayer(id);
          }}
        />
      )}

      <div className="ldk">
        <aside className="ldk-side">
          <div className="fixall">
            <button className="btn ghost sm" onClick={() => startWalk(shown.map((l) => l.id), walkMode)} disabled={!!walk && !walk.done} title="Shows each league's suggested lineup; you accept or skip each one">
              ▶ Fix all {shown.length}
            </button>
            <select className="input" value={walkMode} onChange={(e) => { setWalkMode(e.target.value as "proj" | "rank" | "tiers"); setFixAllArmed(false); }} aria-label="Suggest by">
              <option value="proj">Best projected</option>
              <option value="rank">My rankings</option>
              <option value="tiers">My tiers + projection</option>
            </select>
          </div>
          {fixAllArmed ? (
            <div className="fixall-confirm">
              <span>
                Save the {walkMode === "proj" ? "best-projected" : walkMode === "rank" ? "My rankings" : "tiers + projection"} lineup in all {shown.length} league{shown.length === 1 ? "" : "s"} now? Each is checked against Sleeper first and confirmed after; leagues already set are passed.
              </span>
              <div>
                <button
                  className="btn sm"
                  disabled={!shown.length}
                  onClick={() => {
                    setFixAllArmed(false);
                    startWalk(shown.map((l) => l.id), walkMode, true);
                  }}
                >
                  Yes, auto-run {shown.length}
                </button>
                <button className="btn ghost sm" onClick={() => setFixAllArmed(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <button
              className="btn sm gd-auto fixall-auto"
              onClick={() => setFixAllArmed(true)}
              disabled={(!!walk && !walk.done) || !shown.length}
              title="Saves the suggested lineup in every league in this list, one after another, without stopping for each. Stop / Esc halts it."
            >
              ⚡ Auto-run all {shown.length}
            </button>
          )}
          {week < 17 && (
            <Link
              href="/manager/lineups?tab=optimize&ahead=1"
              className="ldk-ahead"
              title={`Sets weeks ${week + 1}–17 in every league to the highest Sleeper projection. This week (week ${week}) is not touched. You review one summary before anything is sent.`}
            >
              <span>Set future weeks {week + 1}–17 by projection</span>
              <small>this week untouched ›</small>
            </Link>
          )}
          {gdHidden && alertPlayers.length > 0 && (
            <button type="button" className="gd-reopen" onClick={() => writeGd("")} title="Show the can't-play banner again">
              <span aria-hidden>!</span> {alertPlayers.length} starter{alertPlayers.length === 1 ? "" : "s"} can&apos;t play · {alert.leagueIds.size} league{alert.leagueIds.size === 1 ? "" : "s"}
            </button>
          )}
          <button type="button" className={`ldk-fold ${toolsOpen ? "open" : ""}`} onClick={() => setToolsOpen((o) => !o)} aria-expanded={toolsOpen}>
            <span>{toolsOpen ? "Hide filters" : "Filters & players"}</span>
            {!toolsOpen && filtersOn && <em>Showing {shown.length} of {leagues.length}</em>}
            <b aria-hidden>{toolsOpen ? "▴" : "▾"}</b>
          </button>
          {toolsOpen && (
            <>
              {playerTools}
              <input className="input" placeholder={`Search ${player ? shown.length : leagues.length} leagues…`} value={q} onChange={(e) => setQ(e.target.value)} />
              {filtersOn && (
                <button type="button" className="ldk-reset" onClick={resetFilters} title="Turn off every filter and show all leagues">
                  Showing {shown.length} of {leagues.length} · Clear filters ×
                </button>
              )}
              {addTools}
              {filterTools}
            </>
          )}
          {!toolsOpen && filtersOn && (
            <button type="button" className="ldk-reset" onClick={resetFilters} title="Turn off every filter and show all leagues">
              Clear filters ×
            </button>
          )}
          {toolsOpen && (
            <button type="button" className="ldk-fold ldk-fold-near" onClick={() => setToolsOpen(false)}>
              <span>▴ Hide filters to see more leagues</span>
              <em>{shown.length} shown</em>
            </button>
          )}
          <div className={`ldk-list ${toolsOpen ? "" : "tall"}`} ref={listRef}>
            {shown.map((l) => (
              <div key={l.id} className={`ld-item ${l.id === activeId ? "on" : ""} ${walk && !walk.done && walk.ids.indexOf(l.id) >= 0 && walk.ids.indexOf(l.id) < walk.i ? "walked" : ""}`} onClick={() => { select(l.id); rememberLeague(l.id); if (filtersOn) setToolsOpen(false); }}>
                <span className={`ld-dot ${issues.has(l.id) ? "bad" : ""}`} title={issues.has(l.id) ? `${issues.get(l.id)} starter(s) out / bye / empty` : "Lineup looks set"} />
                <span className="ld-n">
                  <LeagueName name={l.name} />
                  <small>
                    {l.wins != null ? `${l.wins}-${l.losses}${l.ties ? `-${l.ties}` : ""}` : ""}
                    {issues.has(l.id) ? ` · ${issues.get(l.id)} to fix` : ""}
                    {onlyInj && injured.get(l.id) ? (
                      <em
                        className="ld-inj"
                        title={[...(injured.get(l.id)!.active), ...(injActiveOnly ? [] : injured.get(l.id)!.onIr)]
                          .map((id) => `${pmap?.[id]?.n ?? id} (${pmap?.[id]?.inj}${injured.get(l.id)!.onIr.includes(id) ? ", in IR spot" : ""})`)
                          .join("\n")}
                      >
                        {injured.get(l.id)!.active.length} injured on roster
                        {injured.get(l.id)!.onIr.length ? ` · ${injured.get(l.id)!.onIr.length} in IR spot${injured.get(l.id)!.onIr.length === 1 ? "" : "s"}` : ""}
                        {irOpenOf(l) > 0 ? <span className="ld-iropen"> · {irOpenOf(l)} IR open</span> : <span className="ld-irfull"> · IR full</span>}
                      </em>
                    ) : null}
                    {claimMode !== "any" && claimMap?.get(l.id)?.length ? (
                      <em className="ld-claimtag" title={claimMap.get(l.id)!.map((c) => `+${pmap?.[c.addId ?? ""]?.n ?? c.addId}${c.dropId ? ` / −${pmap?.[c.dropId]?.n ?? c.dropId}` : ""}${c.bid != null ? ` ${c.bid}` : ""}`).join("\n")}>
                        Claimed: {claimMap.get(l.id)!.map((c) => `${pmap?.[c.addId ?? ""]?.n?.split(" ").slice(-1)[0] ?? "?"}${c.bid != null ? ` ${c.bid}` : ""}`).join(", ")}
                      </em>
                    ) : null}
                    {failFilter?.get(l.id) ? <em className="ld-failwhy" title={failFilter.get(l.id)}>{failFilter.get(l.id)}</em> : null}
                    {po.on && poMap?.get(l.id) ? (
                      <em className={`ld-po ${poMap.get(l.id)!.state}`} title={poMap.get(l.id)!.note}>
                        {poMap.get(l.id)!.bye ? "Bye this week" : poMap.get(l.id)!.place ? `For ${poMap.get(l.id)!.place === 3 ? "3rd" : `${poMap.get(l.id)!.place}th`} place` : poMap.get(l.id)!.state === "in" ? "Playoffs ✓" : poMap.get(l.id)!.state === "alive" ? "In contention" : "Out"}
                        {poMap.get(l.id)!.seed ? ` · #${poMap.get(l.id)!.seed}` : ""}
                      </em>
                    ) : null}
                    {onlyOpen && openOf.get(l.id) ? (
                      <em className="ld-open">{openOf.get(l.id)} open roster spot{openOf.get(l.id) === 1 ? "" : "s"} · add without a drop</em>
                    ) : null}
                    {onlyTe1 && tesOf.has(l.id) ? (
                      <em className="ld-qbs">
                        {tesOf.get(l.id)!.length === 0 ? "No TE on your active roster" : `TE: ${tesOf.get(l.id)!.map((id) => `${pmap?.[id]?.n ?? id}${pmap?.[id]?.inj ? ` (${pmap[id].inj})` : ""}`).join(", ")}`}
                      </em>
                    ) : null}
                    {(onlyQb1 || onlyNoQb) && qbsOf.has(l.id) ? (
                      <em className="ld-qbs">
                        {qbsOf.get(l.id)!.length === 0
                          ? "No QB on your roster"
                          : qbsOf.get(l.id)!.map((id) => {
                              const p = pmap?.[id];
                              const why = p?.t && BYE_WEEKS_2026[p.t] === week ? "bye" : qbCantPlay(id) ? p?.inj ?? "out" : "";
                              return `${p?.n?.split(" ").slice(-1)[0] ?? id}${why ? ` (${why})` : ""}`;
                            }).join(", ")}
                      </em>
                    ) : null}
                    {onlyQb3 && qbsOf.get(l.id)?.length ? (
                      <em className="ld-qbs" title={qbsOf.get(l.id)!.map((id) => `${pmap?.[id]?.n ?? id} (${pmap?.[id]?.t || "FA"})`).join(", ")}>
                        {qbsOf.get(l.id)!.length} QBs: {qbsOf.get(l.id)!.map((id) => pmap?.[id]?.n?.split(" ").slice(-1)[0] ?? id).join(", ")}
                      </em>
                    ) : null}
                    {onlyLook && lookMap.get(l.id) ? (
                      <em className="ld-look" title={lookMap.get(l.id)!.map((f) => `${f.kind === "ir" ? "On IR: " : ""}${pmap?.[f.inId]?.n} (${f.inPts}) → ${f.inSlot ?? ""} instead of ${f.outId ? pmap?.[f.outId]?.n : "an empty slot"} (${f.outNote ?? f.outPts})${f.shift && f.slideId ? `, ${pmap?.[f.slideId]?.n} moves to ${f.outSlot}` : ""} · +${f.gain}`).join("\n")}>
                        <button
                          type="button"
                          className="ld-lookok"
                          title="Fine as is — my preference. Hides this league's swaps for the rest of the week."
                          onClick={(e) => {
                            e.stopPropagation();
                            setLookUndo(new Set(lookOk));
                            markFine([l.id]);
                          }}
                        >
                          ✓ fine
                        </button>
                        {lookMap.get(l.id)!.slice(0, 2).map((f, i) => (
                          <span key={i} className={f.kind}>
                            {f.kind === "ir" ? "IR " : ""}
                            {pmap?.[f.inId]?.n?.split(" ").slice(-1)[0]} over {f.outId ? pmap?.[f.outId]?.n?.split(" ").slice(-1)[0] : "empty"} <b>+{f.gain}</b>
                          </span>
                        ))}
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
          {justAdded && !(addMode && addMode.player === justAdded.pid) && (() => {
            const others = justOthers;
            const nm = pmap?.[justAdded.pid]?.n ?? "him";
            return (
              <div className="ldk-addmode">
                <span>
                  <b>{nm}</b> added here.{" "}
                  {others.length
                    ? `He's also free in ${others.length} other league${others.length === 1 ? "" : "s"} (adds where he's a free agent, waiver claims where he's on waivers; full rosters ask who to drop).`
                    : "He isn't free in any of your other leagues."}
                </span>
                {others.length > 0 && (
                  <button type="button" className="btn sm ldk-addall" onClick={queueJustAdded}>
                    Queue him in the {others.length} other league{others.length === 1 ? "" : "s"} ›
                  </button>
                )}
                <button type="button" className="link" onClick={() => setJustAdded(null)}>Dismiss</button>
              </div>
            );
          })()}
          {addMode && (
            <div className="ldk-addmode">
              <span>
                Adding <b>{pmap?.[addMode.player]?.n ?? "player"}</b> · {shown.length} league{shown.length === 1 ? "" : "s"} where he was free
                {idx >= 0 ? ` · ${idx + 1} of ${nav.length}` : ""} — + Add player is open on him below; ‹ › for the next league
              </span>
              {addOthers > 0 && (
                <button type="button" className="btn sm ldk-addall" onClick={() => setAddAll(true)}
                  title="Your other filters (e.g. Open roster spot) are hiding these. They have no open spot, so + Add player will ask who to drop (or place a waiver claim with that drop).">
                  + Also the {addOthers} other league{addOthers === 1 ? "" : "s"} where he&rsquo;s free ›
                </button>
              )}
              {addMode && addAll && shownByFilters.length < addTotal.length && (
                <button type="button" className="link" onClick={() => setAddAll(false)}>Back to the {shownByFilters.length} filtered</button>
              )}
              <Link href={`/manager/available?player=${addMode.player}`} className="ldk-addback">FA / waivers per league ›</Link>
              <button type="button" className="link" onClick={() => setAddMode(null)}>Exit</button>
            </div>
          )}
          <button type="button" className={`ldk-mobfold ${mobTools ? "open" : ""}`} onClick={() => setMobTools((o) => !o)} aria-expanded={mobTools}>
            <span>{mobTools ? "Hide filters" : "Filters, players & add"}</span>
            <em>{filtersOn || players.length ? `Showing ${shown.length} of ${leagues.length}` : `${leagues.length} leagues`}</em>
            <b aria-hidden>{mobTools ? "▴" : "▾"}</b>
          </button>
          {mobTools && (
            <div className="ldk-mobtools">
              {playerTools}
              {addTools}
              {filterTools}
              <button type="button" className="btn ghost sm" onClick={() => setMobTools(false)}>Done — show the lineup ▴</button>
            </div>
          )}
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
              focusPlayers={addMode ? [addMode.player] : players}
              addPlayer={addMode && addSet.has(active.id) ? addMode.player : undefined}
              onPlayerAdded={(pid) => setJustAdded({ pid, leagueId: active.id })}
              position={idx >= 0 ? `${idx + 1} of ${nav.length}` : undefined}
            />
          )}
          <SameSwap leagues={leagues} pmap={pmap} season={season} week={week} />
        </div>
      </div>
    </section>
  );
}
