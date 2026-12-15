"use client";

// A Sleeper-app style lineup screen for one league: tap a slot button (or a bench player's BN button), the players
// who can legally go there light up, tap one and they swap — saved straight to Sleeper (browser → sleeper.com, the
// same `setStarters` write every other lineup tool uses). Projections are Sleeper's own for the week; live points come
// from Sleeper's matchup feed once a game starts. Nothing here decides FOR you: "Best projected" / "My rankings" only
// fill the screen, and every swap is yours.
//
// Safety: before every save the roster is re-read from Sleeper; if the lineup or roster changed there (a move in the
// Sleeper app, a waiver, an IR move) nothing is sent and the screen reloads. A failed save reverts to the last lineup
// Sleeper confirmed. Started games are locked exactly like Sleeper locks them.
import { getPairedMatchups, playoffRules } from "@/lib/playoffPairing";
import { outTagIsStale } from "@/lib/injuryWindow";
import { useWillPlay } from "@/lib/willPlay";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { getLeagueUsers, getProjections, getRawProjections, getRosters } from "@/lib/sleeper";
import { makeProjector, type RawProjection } from "@/lib/customScore";
import { getWeekGameContext, getWeekGameStates, getWeekKickoffs, type GameState, type TeamGameContext } from "@/lib/espnGames";
import { BYE_WEEKS_2026 } from "@/lib/byeWeeks";
import { buildStartingSlots, eligiblePositions } from "@/lib/rosterSlots";
import { applyPick, diffLineups, type EditCtx } from "@/lib/lineupEdit";
import { optimizeLineup } from "@/lib/lineupOptimizer";
import { kickoffSlot } from "@/lib/kickoffSlot";
import { activateFromIR, addDropFreeAgent, setStarters, swapIR, SleeperGraphQLError, reserveFirst, updateReserve } from "@/lib/sleeperWrite";
import { irAllowed, irSlots } from "@/lib/bulkPlan";
import { waiverBudget } from "@/lib/manager";
import AddPlayerPanel from "./LineupAddPlayer";
import LineupClaims from "./LineupClaims";
import type { Claim } from "@/lib/inbox";
import { fetchLiveLeague, MSG_UNREADABLE } from "@/lib/liveRosters";
import { logActivity } from "@/lib/bulkOps";
import { winProb } from "@/lib/winProb";
import { decodeJwtUnverified, getStoredToken, isExpired } from "@/lib/sleeperToken";
import { usePlayerMap } from "@/lib/usePlayerMap";
import type { PlayerMap, ProjectionMap } from "@/lib/types";
import { useCuratedRanks, type CuratedRank } from "./useCuratedRanks";
import { PlayerAvatar } from "./Avatar";
import ConnectWriteAccess from "./ConnectWriteAccess";
import PlayerCard from "../PlayerCard";

// "Fix all leagues" walkthrough driven by the league list (LineupDesk): each league shows the suggested lineup; Enter
// accepts (saved to Sleeper, then the next league opens), → skips, Esc stops.
// How a lineup is filled: Sleeper's projection only; the owner's exact /admin order; or the owner's tiers, with Sleeper's
// projection deciding between players in the same tier (same modes as Lineups → Optimize).
export type FillMode = "proj" | "rank" | "tiers";
export const FILL_LABEL: Record<FillMode, string> = { proj: "Best projected", rank: "My rankings", tiers: "My tiers + projection" };

export interface WalkInfo {
  mode: FillMode;
  step: number;
  total: number;
  changed: number;
  skipped: number;
  same: number;
  onAccept: () => void;
  onSkip: () => void;
  onSame: () => void; // nothing to change in this league
  onStop: () => void;
  // Auto-fix: accept each league's suggestion by itself (same save + read-back check as pressing Enter).
  auto?: boolean;
  failed?: number;
  onFail?: (msg: string) => void;
  // Switch a running walkthrough between one-by-one and auto (owner, 2026-11-24: "needs an auto button, not just accept and next").
  onAuto?: (on: boolean) => void;
  // "Start them all": these players are forced into the lineup (in this order) unless Out/Doubtful/bye or their game started.
  force?: string[];
}

export interface LineupLeagueInfo {
  id: string;
  name: string;
  rosterId: number;
  rosterPositions: string[];
  settings: unknown;
  starters: string[];
  players: string[];
  reserve: string[];
}

export const sleeperTeamUrl = (leagueId: string) => `https://sleeper.com/leagues/${leagueId}/team`;

const EMPTY = "0";
const isEmpty = (id: string | undefined | null) => !id || id === EMPTY;
const OUT = new Set(["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV"]);
const POS_ORDER = ["QB", "RB", "WR", "TE", "K", "DEF", "DL", "LB", "DB"];
const AUTOSAVE_KEY = "fantis_lineup_autosave_v1";

// Sleeper's own slot colours (the owner asked for a 1:1 copy of the Sleeper lineup screen).
const SLOT_COLOR: Record<string, string> = {
  QB: "#ff2a6d",
  RB: "#00ceb8",
  WR: "#58a7ff",
  TE: "#ffae58",
  K: "#bd66ff",
  DEF: "#fe7e5a",
  DL: "#fa99cc",
  LB: "#ae9cff",
  DB: "#ff8f6b",
};
const FLEX_PARTS: Record<string, string[]> = {
  FLEX: ["WR", "RB", "TE"],
  WRRB_FLEX: ["WR", "RB"],
  REC_FLEX: ["WR", "TE"],
  SUPER_FLEX: ["QB", "WR", "RB", "TE"],
  IDP_FLEX: ["DL", "LB", "DB"],
};

function SlotBadge({ code, state, onClick, title }: { code: string; state: "idle" | "selected" | "target" | "locked"; onClick?: () => void; title?: string }) {
  const parts = FLEX_PARTS[code];
  const cls = `sl-badge sl-badge-${state}`;
  const body = parts ? (
    <span className="sl-flex">
      {parts.map((p) => (
        <span key={p} style={{ background: SLOT_COLOR[p] }}>{p === "QB" ? "Q" : p[0]}</span>
      ))}
    </span>
  ) : (
    <span className="sl-solid" style={{ background: code === "BN" ? undefined : SLOT_COLOR[code] ?? "#6b7385" }}>
      {code === "BN" ? "BN" : code}
    </span>
  );
  return (
    <button type="button" className={cls} onClick={(e) => { e.stopPropagation(); onClick?.(); }} disabled={!onClick} title={title} aria-label={title ?? code}>
      {body}
    </button>
  );
}

const shortName = (full: string) => {
  const parts = full.split(" ");
  if (parts.length < 2) return full;
  return `${parts[0][0]} ${parts.slice(1).join(" ")}`;
};

const injShort = (inj: string | null | undefined) =>
  !inj ? null : inj === "Questionable" ? "Q" : inj === "Doubtful" ? "D" : inj === "Out" ? "O" : inj;

function kickLabel(iso: string | undefined) {
  if (!iso) return null;
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Los_Angeles" });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" });
  return `${day} ${time}`;
}

const pad = (xs: string[], n: number) => Array.from({ length: n }, (_, i) => (isEmpty(xs[i]) ? EMPTY : xs[i]));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const setKey = (xs: string[]) => [...xs].sort().join(",");

type Sel = { t: "slot"; i: number } | { t: "bench"; id: string } | null;
// "saved" carries whether a fresh re-read from Sleeper confirmed the lineup (null = the re-read itself failed).
type SaveState =
  | { k: "idle" }
  | { k: "saving" }
  | { k: "verifying" }
  | { k: "saved"; at: number; confirmed: boolean | null }
  | { k: "error"; msg: string }
  | { k: "local" };

interface WeekEnv {
  proj: ProjectionMap;
  raw: Record<string, RawProjection> | null;
  kick: Record<string, string>;
  ctx: Record<string, TeamGameContext>;
}
const envCache = new Map<string, Promise<WeekEnv>>();
export function loadWeekEnv(season: string, week: number): Promise<WeekEnv> {
  const key = `${season}-${week}`;
  let p = envCache.get(key);
  if (!p) {
    p = Promise.all([
      getProjections(season, week),
      getWeekKickoffs(season, week).catch(() => ({})),
      getWeekGameContext(season, week).catch(() => ({})),
      getRawProjections(season, week).catch(() => null),
    ]).then(([proj, kick, rawCtx, raw]) => {
      // ESPN spells Washington "WSH"; Sleeper uses "WAS".
      const fix = (t: string) => (t === "WSH" ? "WAS" : t);
      const ctx: Record<string, TeamGameContext> = {};
      for (const [t, c] of Object.entries(rawCtx as Record<string, TeamGameContext>)) ctx[fix(t)] = { ...c, opponent: fix(c.opponent) };
      return { proj, raw, kick, ctx };
    });
    p.catch(() => envCache.delete(key));
    envCache.set(key, p);
  }
  return p;
}

interface MatchupInfo {
  oppName: string | null;
  oppStarters: string[];
  oppActual: number | null;
  myActual: number | null;
  playerPoints: Record<string, number>;
  oppPoints: Record<string, number>;
  noGame: string | null; // playoff week without an opponent: first-round bye, or the bracket hasn't filled in yet
}

export default function SleeperLineup(props: {
  league: LineupLeagueInfo;
  season: string;
  week: number;
  onPrev?: () => void;
  onNext?: () => void;
  onNextFix?: () => void;
  onIssues?: (leagueId: string, count: number) => void;
  onRefreshAll?: () => void; // re-read every league's live roster too (Set lineups list), not just this one
  walk?: WalkInfo;
  focusPlayers?: string[]; // highlight these players (Set lineups player filter)
  addPlayer?: string; // open "+ Add player" with this player picked (Set lineups add mode)
  onPlayerAdded?: (playerId: string) => void; // after a successful add / claim from + Add player
  position?: string; // "3 of 210"
  showSwitcher?: boolean;
}) {
  const { pmap } = usePlayerMap();
  const ranks = useCuratedRanks();
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    const t = getStoredToken();
    const d = t ? decodeJwtUnverified(t) : null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once from this browser's storage on mount
    setToken(t && d && !isExpired(d) ? t : null);
  }, []);
  const [autosave, setAutosave] = useState(true);
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- per-browser preference, read once
      if (window.localStorage.getItem(AUTOSAVE_KEY) === "0") setAutosave(false);
    } catch {}
  }, []);
  const toggleAutosave = () =>
    setAutosave((v) => {
      try {
        window.localStorage.setItem(AUTOSAVE_KEY, v ? "0" : "1");
      } catch {}
      return !v;
    });

  return (
    <LineupBody
      key={props.league.id}
      {...props}
      pmap={pmap}
      ranks={ranks}
      token={token}
      setToken={setToken}
      autosave={autosave}
      toggleAutosave={toggleAutosave}
    />
  );
}

function LineupBody({
  league,
  season,
  week,
  onPrev,
  onNext,
  onNextFix,
  onIssues,
  onRefreshAll,
  walk,
  focusPlayers,
  addPlayer,
  onPlayerAdded,
  position,
  pmap,
  ranks,
  token,
  setToken,
  autosave,
  toggleAutosave,
}: {
  league: LineupLeagueInfo;
  season: string;
  week: number;
  onPrev?: () => void;
  onNext?: () => void;
  onNextFix?: () => void;
  onIssues?: (leagueId: string, count: number) => void;
  onRefreshAll?: () => void; // re-read every league's live roster too (Set lineups list), not just this one
  walk?: WalkInfo;
  focusPlayers?: string[]; // highlight these players (Set lineups player filter)
  addPlayer?: string; // open "+ Add player" with this player picked (Set lineups add mode)
  onPlayerAdded?: (playerId: string) => void; // after a successful add / claim from + Add player
  position?: string;
  pmap: PlayerMap | null;
  ranks: Map<string, CuratedRank> | null;
  token: string | null;
  setToken: (t: string | null) => void;
  autosave: boolean;
  toggleAutosave: () => void;
}) {
  const slots = useMemo(() => buildStartingSlots(league.rosterPositions), [league.rosterPositions]);
  const n = slots.length;

  const [roster, setRoster] = useState({ players: league.players, reserve: league.reserve });
  const [lineup, setLineup] = useState<string[]>(() => pad(league.starters, n));
  const savedRef = useRef<string[]>(pad(league.starters, n));
  const [savedLineup, setSavedLineup] = useState<string[]>(() => pad(league.starters, n));
  const markSaved = useCallback((x: string[]) => {
    savedRef.current = x;
    setSavedLineup(x);
  }, []);
  const latestRef = useRef<string[]>(pad(league.starters, n));
  const rosterRef = useRef({ players: league.players, reserve: league.reserve });
  const inflight = useRef(false);
  const [live, setLive] = useState<"loading" | "live" | "stored">("loading");
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [env, setEnv] = useState<WeekEnv | null>(null);
  const [states, setStates] = useState<Record<string, GameState>>({});
  const [mu, setMu] = useState<MatchupInfo | null>(null);
  const [sel, setSel] = useState<Sel>(null);
  const [save, setSaveState] = useState<SaveState>({ k: "idle" });
  // The last save error, kept in a ref that's set SYNCHRONOUSLY: the auto-run reads it right after `await flush()`, before any
  // effect could run, and used to fall back to a generic "Sleeper didn't take the change" instead of Sleeper's real message.
  const saveMsgRef = useRef<string | null>(null);
  const setSave = (s: SaveState | ((p: SaveState) => SaveState)) => {
    if (typeof s !== "function") saveMsgRef.current = s.k === "error" ? s.msg : null;
    setSaveState(s);
  };
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [now, setNow] = useState(() => Date.now());
  const [allRostered, setAllRostered] = useState<Set<string> | null>(null);
  const [faabUsed, setFaabUsed] = useState<number | null>(null);
  const [toast, setToast] = useState<{ d: number; k: number } | null>(null);
  const [armed, setArmed] = useState<string | null>(null); // IR move awaiting a second click
  const [irBusy, setIrBusy] = useState<string | null>(null);
  const [irMsg, setIrMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [swapOpen, setSwapOpen] = useState<string | null>(null); // player whose IR-swap picker is open
  // Add mode (from "Where's he available"): each league opens with + Add player already open on that player
  // (LineupBody is keyed by league, so this runs per league).
  const [adding, setAdding] = useState(!!addPlayer);
  // This league's pending waiver claims (read by LineupClaims; null = not read / no token).
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [cardId, setCardId] = useState<string | null>(null);
  const [history, setHistory] = useState<{ at: number; from: string[]; to: string[] }[]>([]);
  const [showOpp, setShowOpp] = useState(false);
  const [walkBusy, setWalkBusy] = useState(false);
  const walkRef = useRef<{ accept: () => void; skip: () => void; stop: () => void } | null>(null);

  const applyFresh = useCallback(
    (fresh: { starters: string[]; players: string[]; reserve: string[] }) => {
      const st = pad(fresh.starters, n);
      markSaved(st);
      latestRef.current = st;
      rosterRef.current = { players: fresh.players, reserve: fresh.reserve };
      setRoster({ players: fresh.players, reserve: fresh.reserve });
      setLineup(st);
    },
    [n, markSaved]
  );

  // Live roster + matchup (opponent, live points) for this league.
  const loadLeague = useCallback(async () => {
    try {
      const [rosters, matchups, users] = await Promise.all([
        getRosters(league.id),
        // Bracket unreadable → no opponent shown, never the wrong one.
        getPairedMatchups(league.id, week, playoffRules(league.settings)).catch(() => [] as Record<string, unknown>[]),
        getLeagueUsers(league.id).catch(() => []),
      ]);
      const mine = rosters.find((r) => r.roster_id === league.rosterId);
      const all = new Set<string>();
      for (const t of rosters) for (const id of [...(t.players ?? []), ...(t.reserve ?? [])]) all.add(id);
      setAllRostered(all);
      if (mine) {
        const used = (mine.settings as { waiver_budget_used?: number } | undefined)?.waiver_budget_used;
        setFaabUsed(typeof used === "number" ? used : 0);
        applyFresh({ starters: mine.starters ?? [], players: mine.players ?? [], reserve: mine.reserve ?? [] });
        setLive("live");
        setLoadedAt(Date.now());
      } else setLive("stored");
      const rows = matchups as { roster_id: number; matchup_id: number | null; starters?: string[] | null; points?: number; players_points?: Record<string, number> }[];
      const my = rows.find((r) => r.roster_id === league.rosterId);
      const opp = my?.matchup_id != null ? rows.find((r) => r.matchup_id === my.matchup_id && r.roster_id !== league.rosterId) : undefined;
      const oppRoster = opp ? rosters.find((r) => r.roster_id === opp.roster_id) : undefined;
      const oppUser = oppRoster ? users.find((u) => u.user_id === oppRoster.owner_id) : undefined;
      const rules = playoffRules(league.settings);
      setMu({
        noGame: !!my && my.matchup_id == null && rules.start > 0 && week >= rules.start ? (week === rules.start ? "Playoff bye" : "Not set yet") : null,
        oppName: oppUser ? oppUser.metadata?.team_name || oppUser.display_name || null : opp ? `Team ${opp.roster_id}` : null,
        oppStarters: opp?.starters ?? [],
        oppActual: opp?.points ?? null,
        myActual: my?.points ?? null,
        playerPoints: my?.players_points ?? {},
        oppPoints: (opp as { players_points?: Record<string, number> } | undefined)?.players_points ?? {},
      });
    } catch {
      setLive("stored");
    }
  }, [league.id, league.rosterId, league.settings, week, applyFresh]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async load; state is set when the fetch resolves
    void loadLeague();
  }, [loadLeague]);

  useEffect(() => {
    let cancelled = false;
    loadWeekEnv(season, week).then((e) => !cancelled && setEnv(e)).catch(() => {});
    const tick = () =>
      getWeekGameStates(season, week)
        .then((s) => !cancelled && setStates(s))
        .catch(() => {});
    tick();
    const t = window.setInterval(() => {
      setNow(Date.now());
      tick();
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [season, week]);

  const teamOf = useCallback((id: string) => pmap?.[id]?.t ?? "", [pmap]);
  const locked = useCallback(
    (id: string) => {
      const t = teamOf(id);
      if (!t) return false;
      const st = states[t]?.state;
      if (st === "in" || st === "post") return true;
      const k = env?.kick[t];
      return !!k && new Date(k).getTime() <= now;
    },
    [teamOf, states, env, now]
  );
  const onBye = useCallback((id: string) => {
    const t = teamOf(id);
    return !!t && BYE_WEEKS_2026[t] === week;
  }, [teamOf, week]);
  // This league exact scoring when available (first downs, TE premium, IDP …), else Sleeper column (+6-pt TD fix).
  const projector = useMemo(() => makeProjector(env?.raw, env?.proj, league.settings), [env, league.settings]);
  const projOf = useCallback((id: string) => (isEmpty(id) ? 0 : projector(id)), [projector]);

  const candidates = useMemo(() => roster.players.filter((id) => !roster.reserve.includes(id)), [roster]);
  const ctx: EditCtx = useMemo(
    () => ({
      slotCodes: slots.map((s) => s.code),
      candidates,
      posOf: (id) => pmap?.[id]?.p ?? null,
      unavailable: () => false, // like the Sleeper app: you may start anyone; Out/bye players are flagged, not blocked
      locked,
    }),
    [slots, candidates, pmap, locked]
  );

  const bench = useMemo(() => {
    const b = candidates.filter((id) => !lineup.includes(id));
    return b.sort((a, c) => {
      const pa = POS_ORDER.indexOf(pmap?.[a]?.p ?? "") , pc = POS_ORDER.indexOf(pmap?.[c]?.p ?? "");
      return (pa < 0 ? 99 : pa) - (pc < 0 ? 99 : pc) || projOf(c) - projOf(a);
    });
  }, [candidates, lineup, pmap, projOf]);

  // ---- saving ----
  const flush = useCallback(async (): Promise<boolean> => {
    if (inflight.current || !token) return false;
    inflight.current = true;
    try {
      // Outer loop: after the writes, re-read Sleeper to confirm they stuck; moves made meanwhile are picked up after.
      for (;;) {
      let wrote = false;
      while (!same(latestRef.current, savedRef.current)) {
        const want = latestRef.current;
        setSave({ k: "saving" });
        const fresh = await fetchLiveLeague(league.id, league.rosterId);
        if (!fresh) throw new Error(MSG_UNREADABLE);
        const changed =
          setKey(fresh.players) !== setKey(rosterRef.current.players) ||
          setKey(fresh.reserve) !== setKey(rosterRef.current.reserve) ||
          !same(pad(fresh.starters, n), savedRef.current);
        if (changed) {
          applyFresh(fresh);
          setSave({ k: "error", msg: "This lineup was changed on Sleeper (or the roster changed) since it loaded — nothing was sent. The screen now shows what's on Sleeper; make your move again." });
          return false;
        }
        const before = savedRef.current;
        const r = await setStarters(token, { leagueId: league.id, rosterId: league.rosterId, starters: want, week });
        const got = pad(r.starters ?? want, n);
        markSaved(got);
        setHistory((h) => [{ at: Date.now(), from: before, to: got }, ...h].slice(0, 12));
        if (!same(got, want)) {
          latestRef.current = got;
          setLineup(got);
          setSave({ k: "error", msg: "Sleeper saved a slightly different lineup than requested — the screen now shows exactly what Sleeper has." });
          return false;
        }
        wrote = true;
        void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: league.id, leagueName: league.name, action: `Set week ${week} lineup` }]);
      }
      if (!wrote) break;
      // Confirm by reading it back fresh from Sleeper (not the CDN copy — see jgetFresh in lib/sleeper.ts).
      setSave({ k: "verifying" });
      const check = await fetchLiveLeague(league.id, league.rosterId).catch(() => null);
      const confirmed = check ? same(pad(check.starters, n), savedRef.current) : null;
      if (confirmed === false) {
        setSave({
          k: "error",
          msg: "Sleeper accepted the change, but a fresh read still shows a different lineup. Press ↻ Refresh from Sleeper in a few seconds to check what it has.",
        });
        return false;
      }
      setSave({ k: "saved", at: Date.now(), confirmed });
      if (same(latestRef.current, savedRef.current)) return true;
      }
      setSave((p) => (p.k === "saved" ? p : { k: "saved", at: Date.now(), confirmed: null }));
      return true;
    } catch (e) {
      const msg = e instanceof SleeperGraphQLError || e instanceof Error ? e.message : String(e);
      latestRef.current = savedRef.current;
      setLineup(savedRef.current);
      setSave({ k: "error", msg: `Not saved — ${msg}. The lineup was put back to what Sleeper has.` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: league.id, leagueName: league.name, action: `Set week ${week} lineup`, message: msg }]);
      return false;
    } finally {
      inflight.current = false;
    }
  }, [token, league.id, league.rosterId, league.name, week, n, applyFresh, markSaved]);

  // After a bench player comes in, keep the SAME starters but place them by kickoff order: earlier games in the
  // RB/WR/TE slots, the latest games in FLEX (the owner's rule for every lineup change). A slot-to-slot move you make
  // yourself is never re-slotted. Locked (started) players never move.
  const reslot = (next: string[]): string[] => {
    if (!pmap || !env) return next;
    const ids = next.filter((id) => !isEmpty(id));
    const res = optimizeLineup({
      slotCodes: slots.map((s) => s.code),
      starters: next,
      candidates: ids,
      posOf: (id) => pmap[id]?.p ?? null,
      points: projOf,
      unavailable: () => false,
      locked,
      gameDay: (id) => kickoffSlot(env.kick[teamOf(id)]) ?? undefined,
      kickoffMs: (id) => {
        const k = env.kick[teamOf(id)];
        const t = k ? Date.parse(k) : NaN;
        return Number.isFinite(t) ? t : undefined;
      },
    });
    const out = pad(res.starters, n);
    const a = [...ids].sort().join();
    const b = out.filter((id) => !isEmpty(id)).sort().join();
    return a === b ? out : next; // never changes WHO starts
  };

  const commit = (next: string[] | null, changedIds: string[], opts: { reslot?: boolean } = {}) => {
    setSel(null);
    if (next && opts.reslot) {
      const r = reslot(next);
      const before = next;
      if (!same(r, before)) changedIds = [...changedIds, ...r.filter((id, i) => id !== before[i])];
      next = r;
    }
    if (!next || same(next, lineup)) return;
    const d = totalOf(next) - totalOf(lineup);
    if (Math.abs(d) >= 0.05) setToast((t) => ({ d, k: (t?.k ?? 0) + 1 }));
    latestRef.current = next;
    setLineup(next);
    setFlash(new Set(changedIds.filter((x) => !isEmpty(x))));
    window.setTimeout(() => setFlash(new Set()), 900);
    if (!token) setSave({ k: "local" });
    else if (autosave) void flush();
    else setSave({ k: "local" });
  };

  // ---- targets for the current selection ----
  const targets = useMemo(() => {
    const slotT = new Set<number>();
    const benchT = new Set<string>();
    let toBench = false;
    if (!sel) return { slotT, benchT, toBench };
    if (sel.t === "slot") {
      const occ = lineup[sel.i];
      if (!isEmpty(occ) && locked(occ)) return { slotT, benchT, toBench };
      lineup.forEach((id, j) => {
        if (j === sel.i) return;
        if (!isEmpty(id) ? applyPick(ctx, lineup, sel.i, id) : !isEmpty(occ) && applyPick(ctx, lineup, j, occ)) slotT.add(j);
      });
      for (const id of bench) if (applyPick(ctx, lineup, sel.i, id)) benchT.add(id);
      toBench = !isEmpty(occ);
    } else {
      lineup.forEach((_, j) => {
        if (applyPick(ctx, lineup, j, sel.id)) slotT.add(j);
      });
    }
    return { slotT, benchT, toBench };
  }, [sel, lineup, bench, ctx, locked]);

  const clickSlot = (j: number) => {
    if (sel?.t === "slot" && sel.i === j) return setSel(null);
    if (sel && targets.slotT.has(j)) {
      if (sel.t === "slot") {
        const occ = lineup[sel.i];
        const id = lineup[j];
        commit(!isEmpty(id) ? applyPick(ctx, lineup, sel.i, id) : applyPick(ctx, lineup, j, occ), [occ, id]);
      } else {
        commit(applyPick(ctx, lineup, j, sel.id), [sel.id, lineup[j]], { reslot: !lineup.includes(sel.id) });
      }
      return;
    }
    const occ = lineup[j];
    if (!isEmpty(occ) && locked(occ)) return;
    setSel({ t: "slot", i: j });
  };
  const clickBench = (id: string) => {
    if (sel?.t === "bench" && sel.id === id) return setSel(null);
    if (sel?.t === "slot" && targets.benchT.has(id)) {
      commit(applyPick(ctx, lineup, sel.i, id), [id, lineup[sel.i]], { reslot: true });
      return;
    }
    if (locked(id)) return;
    setSel({ t: "bench", id });
  };
  const sendToBench = () => {
    if (sel?.t !== "slot") return;
    const next = [...lineup];
    const occ = next[sel.i];
    next[sel.i] = EMPTY;
    commit(next, [occ]);
  };

  // keyboard: Esc clears, ←/→ switch league
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (walkRef.current) {
        if (e.key === "Enter") { e.preventDefault(); walkRef.current.accept(); }
        else if (e.key === "ArrowRight") walkRef.current.skip();
        else if (e.key === "Escape") walkRef.current.stop();
        return;
      }
      if (e.key === "Escape") setSel(null);
      else if (e.key === "ArrowLeft" && onPrev) onPrev();
      else if (e.key === "ArrowRight" && onNext) onNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onPrev, onNext]);

  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  // Listed Out, but his game is days away and Sleeper projects him: last week's tag, so he can start (lib/injuryWindow.ts).
  // "Mark: will play" on Optimize's injury board: an Out tag you've overridden for this week counts as playable.
  const { overrides } = useWillPlay(week);
  const staleOut = (id: string) => !isEmpty(id) && !onBye(id) && outTagIsStale(pmap?.[id]?.inj, env?.kick[teamOf(id)], projOf(id), clock);
  const unavailable = (id: string) => {
    const inj = pmap?.[id]?.inj;
    return (!!inj && OUT.has(inj) && !staleOut(id) && !overrides(id, inj)) || onBye(id);
  };
  const eff = (id: string) => (isEmpty(id) || unavailable(id) ? 0 : projOf(id));
  const totalOf = (arr: string[]) => arr.reduce((t, id) => t + eff(id), 0);
  // What tapping this target would do to your projected total.
  const deltaFor = (target: { slot?: number; bench?: string }): number | null => {
    if (!sel) return null;
    if (sel.t === "bench" && target.slot != null) return eff(sel.id) - eff(lineup[target.slot]);
    if (sel.t === "slot" && target.bench) return eff(target.bench) - eff(lineup[sel.i]);
    return null;
  };

  // ---- IR ----
  const irOpen = irSlots(league.settings) - roster.reserve.length;
  const rosterSize = league.rosterPositions.length;
  const activeCount = roster.players.length - roster.reserve.length;
  const canIR = (id: string) => !!token && irSlots(league.settings) > 0 && !locked(id) && irAllowed(league.settings, pmap?.[id]?.inj);
  const irAction = async (id: string, dir: "in" | "out") => {
    if (!token) return;
    if (armed !== id) return setArmed(id);
    setArmed(null);
    // Into IR goes through moveInIr (open spot; with IR full the button opens the make-room choice instead).
    if (dir === "in") return void moveInIr(id, null);
    setIrBusy(id);
    setIrMsg(null);
    const name = pmap?.[id]?.n ?? id;
    try {
      await activateFromIR(token, { leagueId: league.id, rosterId: league.rosterId, playerId: id });
      setIrMsg({ ok: true, text: `${name} activated to your bench.` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action: "Activate from IR" }]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setIrMsg({ ok: false, text: `Couldn't activate ${name}: ${msg}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action: "Activate from IR", message: msg }]);
    } finally {
      setIrBusy(null);
      void loadLeague();
    }
  };
  // Move an Out / IR-eligible player to IR in one go (owner, 2026-10-23: "if someone's listed as out, have the ability to
  // move to IR, without needing to swap"). With an open IR spot he just goes in — if someone in IR no longer qualifies,
  // Sleeper refuses any IR write while he's there, so that player comes back to the bench in the same write. With IR full,
  // "room" says who makes room: { back: id } returns that IR player to the bench, { release: id } drops him first.
  // A starter's slot is left empty (reserveFirst clears it only if Sleeper insists).
  const moveInIr = async (id: string, room: { back?: string; release?: string } | null) => {
    if (!token) return;
    setSwapOpen(null);
    setIrBusy(id);
    setIrMsg(null);
    const name = pmap?.[id]?.n ?? id;
    const back = room?.back ?? (irOpen > 0 ? staleOnIr[0] : undefined);
    const rel = room?.release;
    const action = `Move to IR${back ? ` (${pmap?.[back]?.n ?? back} back to bench)` : ""}${rel ? ` (released ${pmap?.[rel]?.n ?? rel})` : ""}`;
    const slot = lineup.indexOf(id);
    const cleared = slot >= 0 ? lineup.map((x, i) => (i === slot ? EMPTY : x)) : null;
    let released = false;
    try {
      if (rel) {
        await addDropFreeAgent(token, { leagueId: league.id, rosterId: league.rosterId, dropPlayerId: rel });
        released = true;
      }
      await reserveFirst(token, { leagueId: league.id, rosterId: league.rosterId, week, clearedStarters: cleared }, () =>
        updateReserve(token, { leagueId: league.id, rosterId: league.rosterId, add: [id], remove: back ? [back] : [] })
      );
      if (cleared) {
        try {
          const r = await setStarters(token, { leagueId: league.id, rosterId: league.rosterId, starters: cleared, week });
          markSaved(pad(r.starters ?? cleared, n));
        } catch {
          /* he's on IR; Refresh shows Sleeper's lineup */
        }
      }
      setIrMsg({
        ok: true,
        text:
          `${name} moved to IR` +
          (back ? `, ${pmap?.[back]?.n ?? back} back on your bench` : "") +
          (rel ? `, ${pmap?.[rel]?.n ?? rel} released` : "") +
          (slot >= 0 ? `. Your ${slots[slot].label} slot is empty — fill it.` : back ? "." : " — a roster spot is open."),
      });
      void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action }]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setIrMsg({ ok: false, text: `Couldn't move ${name} to IR: ${msg}${released ? ` (${pmap?.[rel!]?.n ?? rel} WAS released already)` : ""}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action, message: msg }]);
    } finally {
      setIrBusy(null);
      void loadLeague();
    }
  };
  const irButton = (id: string, dir: "in" | "out") => (
    <button
      type="button"
      className={`sl-irbtn ${dir === "in" ? "to-ir" : ""} ${armed === id ? "armed" : ""}`}
      disabled={irBusy != null}
      onClick={(e) => {
        e.stopPropagation();
        if (dir === "in" && irOpen <= 0) {
          setArmed(null);
          setSwapOpen((o) => (o === id ? null : id));
          return;
        }
        void irAction(id, dir);
      }}
      title={dir === "in" ? (irOpen > 0 ? `Move to IR (frees a roster spot)${staleOnIr.length ? ` — ${nm(staleOnIr[0])} no longer qualifies and comes back to your bench` : ""}` : "IR is full — pick who makes room") : "Activate to your bench"}
    >
      {irBusy === id ? "…" : armed === id ? "Confirm" : dir === "in" ? (irOpen > 0 ? "Move to IR" : "Move to IR…") : "Activate"}
    </button>
  );

  // ---- IR swap (owner, 2026-10: "swap people out of IR … if they're out / IR") ----
  // One reserve-list write puts an Out/IR player on IR and brings an IR player back, so it works even when the IR
  // and the active roster are both full. Offered only where the plain "→ IR" / "Activate" isn't possible.
  const irEligibleActive = (id: string) => !locked(id) && irAllowed(league.settings, pmap?.[id]?.inj);
  const activeIds = roster.players.filter((id) => !roster.reserve.includes(id));
  // Players sitting in IR who don't qualify any more (healthy / Questionable / Doubtful, e.g. Keenan Allen healthy on IR).
  const staleOnIr = roster.reserve.filter((x) => !irAllowed(league.settings, pmap?.[x]?.inj));
  // IR players who could come back for this one: when IR is full, anyone (no-longer-eligible first, then higher
  // projection); when there's an open spot, only the no-longer-eligible ones (owner, 2026-10-13: "it didn't let me swap
  // Keenan for Monty … when it's perfectly able to on the app").
  const swapInFor = (id: string) =>
    !token || !irEligibleActive(id)
      ? []
      : irOpen > 0
        ? staleOnIr
        : [...roster.reserve].sort(
            (a, b) =>
              Number(irAllowed(league.settings, pmap?.[a]?.inj)) - Number(irAllowed(league.settings, pmap?.[b]?.inj)) ||
              projOf(b) - projOf(a)
          );
  // The IR controls for an active player: Move to IR (open spot) and/or ⇄ IR swap (a spot held by someone who no longer qualifies).
  // ---- Drop (owner, 2026-10-20: "add ability to drop player in set lineups") ----
  // Releases him to waivers right away (Sleeper has no queued drop). Two clicks; never once his game has started.
  const [dropArmed, setDropArmed] = useState<string | null>(null);
  const dropAction = async (id: string) => {
    if (!token) return;
    if (dropArmed !== id) {
      setDropArmed(id);
      return;
    }
    setDropArmed(null);
    setIrBusy(id);
    setIrMsg(null);
    const name = pmap?.[id]?.n ?? id;
    try {
      const rosters = await getRosters(league.id);
      const mine = rosters.find((r) => r.roster_id === league.rosterId);
      if (!mine || !(mine.players ?? []).includes(id)) throw new Error(`${name} is no longer on your roster.`);
      await addDropFreeAgent(token, { leagueId: league.id, rosterId: league.rosterId, dropPlayerId: id });
      const after = await getRosters(league.id).catch(() => null);
      const still = after?.find((r) => r.roster_id === league.rosterId)?.players?.includes(id);
      if (still) throw new Error(`Sleeper accepted the drop but still lists ${name} on your roster — press ↻ Refresh from Sleeper in a few seconds.`);
      setIrMsg({ ok: true, text: `${name} dropped — he's on waivers now.${lineup.includes(id) ? " His lineup slot is empty; fill it above." : ""}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action: "Drop" }]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setIrMsg({ ok: false, text: `${name} was not dropped: ${msg}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: league.id, leagueName: league.name, playerId: id, playerName: name, action: "Drop", message: msg }]);
    } finally {
      setIrBusy(null);
      void loadLeague();
    }
  };
  const dropButton = (id: string) =>
    !token || locked(id) ? null : (
      <button
        type="button"
        className={`sl-irbtn sl-dropbtn ${dropArmed === id ? "armed" : ""}`}
        disabled={irBusy != null}
        onClick={(e) => {
          e.stopPropagation();
          void dropAction(id);
        }}
        onBlur={() => setDropArmed((v) => (v === id ? null : v))}
        title={`Release ${pmap?.[id]?.n ?? id} to waivers now (not a claim)${lineup.includes(id) ? " — he's in your lineup, his slot will be empty" : ""}`}
      >
        {irBusy === id ? "…" : dropArmed === id ? `Drop ${(pmap?.[id]?.n ?? "").split(" ").slice(-1)[0]}?` : "Drop"}
      </button>
    );
  // An injured player (Out / IR / PUP / Sus / NA / DNR / COV / Doubtful) always gets a Move to IR button, greyed out with the
  // reason when it can't be used, so it never just vanishes (owner, 2026-10-23: "i dont see the button").
  const IR_STATUSES = ["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV", "Doubtful"];
  const irBlocked = (id: string) => {
    const inj = pmap?.[id]?.inj;
    if (!inj || !IR_STATUSES.includes(inj)) return null;
    const why = !token
      ? "Connect Sleeper (top of this screen) to move him"
      : locked(id)
        ? "His game has started — Sleeper locks him until it ends"
        : !irSlots(league.settings)
          ? "This league has no IR spots"
          : `This league's IR doesn't allow ${inj} players`;
    return (
      <button type="button" className="sl-irbtn to-ir off" disabled title={why} onClick={(e) => e.stopPropagation()}>
        {!token ? "Move to IR · connect Sleeper" : locked(id) ? "IR · game started" : "IR not allowed"}
      </button>
    );
  };
  const irControls = (id: string) => {
    const mv = canIR(id);
    const sw = swapInFor(id).length > 0;
    return (
      <>
        {mv && irButton(id, "in")}
        {!mv && sw && swapButton(id)}
        {!mv && !sw && irBlocked(id)}
        {dropButton(id)}
      </>
    );
  };
  // Active players who could go to IR so this IR player can come back: lowest projection (out / bye) first.
  const swapOutFor = (irId: string) =>
    !token || activeCount < rosterSize || !roster.reserve.includes(irId)
      ? []
      : activeIds.filter(irEligibleActive).sort((a, b) => eff(a) - eff(b) || projOf(a) - projOf(b));
  const swapAction = async (toIrId: string, activateId: string) => {
    if (!token) return;
    setSwapOpen(null);
    setIrBusy(toIrId);
    setIrMsg(null);
    const outName = pmap?.[toIrId]?.n ?? toIrId;
    const inName = pmap?.[activateId]?.n ?? activateId;
    const action = `IR swap: ${outName} → IR, ${inName} activated`;
    const slot = lineup.indexOf(toIrId);
    try {
      // IR write first (a player who no longer qualifies sitting in IR makes Sleeper refuse every lineup change); only if
      // Sleeper refuses it is the starter's slot cleared first and the swap tried again (lib/sleeperWrite.ts reserveFirst).
      const cleared = slot >= 0 ? lineup.map((x, i) => (i === slot ? EMPTY : x)) : null;
      await reserveFirst(token, { leagueId: league.id, rosterId: league.rosterId, week, clearedStarters: cleared }, () =>
        swapIR(token, { leagueId: league.id, rosterId: league.rosterId, toIrId, activateId })
      );
      const cur = cleared ? pad(cleared, n) : lineup;
      if (cleared) markSaved(cur);
      // If he left a starting slot, put the returning player straight into it when he fits and can play.
      let placed = false;
      const pos = pmap?.[activateId]?.p;
      if (slot >= 0 && pos && !unavailable(activateId) && !locked(activateId) && eligiblePositions(slots[slot].code).includes(pos)) {
        const next = [...cur];
        next[slot] = activateId;
        try {
          const r = await setStarters(token, { leagueId: league.id, rosterId: league.rosterId, starters: next, week });
          markSaved(pad(r.starters ?? next, n));
          placed = true;
        } catch {
          // the swap itself went through; the slot is just left empty (said below)
        }
      }
      // Not placed: make sure the lineup no longer lists the player who just went to IR (no-op if Sleeper already did).
      if (!placed && cleared) {
        try {
          await setStarters(token, { leagueId: league.id, rosterId: league.rosterId, starters: cleared, week });
        } catch {
          /* the swap went through; Refresh shows Sleeper's lineup */
        }
      }
      setIrMsg({
        ok: true,
        text:
          `${outName} moved to IR and ${inName} activated` +
          (placed
            ? ` and starting at ${slots[slot].label}.`
            : slot >= 0
              ? `. Your ${slots[slot].label} slot is empty now, fill it.`
              : " to your bench."),
      });
      void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: league.id, leagueName: league.name, playerId: toIrId, playerName: outName, action }]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setIrMsg({ ok: false, text: `Couldn't swap ${outName} onto IR for ${inName}: ${msg}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: league.id, leagueName: league.name, playerId: toIrId, playerName: outName, action, message: msg }]);
    } finally {
      setIrBusy(null);
      void loadLeague();
    }
  };
  const swapButton = (id: string) => (
    <button
      type="button"
      className={`sl-irbtn swap ${swapOpen === id ? "armed" : ""}`}
      disabled={irBusy != null}
      onClick={(e) => {
        e.stopPropagation();
        setArmed(null);
        setSwapOpen((o) => (o === id ? null : id));
      }}
      title={roster.reserve.includes(id) ? "Roster is full: swap him with an Out/IR player" : "IR is full: swap him with someone on IR"}
    >
      {irBusy === id ? "…" : "⇄ IR swap"}
    </button>
  );
  // Tap an Out / IR-eligible starter (or bench player), then an IR player who can play that slot: one IR swap puts the
  // first on IR and brings the second back into the same slot (owner, 2026-10-19: "in league 179 I can't swap Ladd for
  // O Cooper, even though he's healthy and Ladd is out"). Before this, IR players never lit up as swap targets.
  const irSwapFrom = (() => {
    if (!sel || !token) return null;
    const from = sel.t === "slot" ? lineup[sel.i] : sel.id;
    if (isEmpty(from) || !irEligibleActive(from)) return null;
    return from;
  })();
  const irT = new Set<string>(
    irSwapFrom
      ? roster.reserve.filter((x) => {
          if (locked(x) || unavailable(x)) return false; // he has to be able to play (not Out / IR / on bye)
          if (sel?.t !== "slot") return true; // a bench player swapped onto IR: the returning player goes to the bench
          const pos = pmap?.[x]?.p;
          return !!pos && eligiblePositions(slots[sel.i].code).includes(pos);
        })
      : []
  );
  const swapPanel = (id: string) => {
    if (swapOpen !== id) return null;
    const onIr = roster.reserve.includes(id);
    const partners = onIr ? swapOutFor(id) : swapInFor(id);
    if (!onIr && canIR(id) && irOpen <= 0) {
      return (
        <div className="sl-swaprow" onClick={(e) => e.stopPropagation()}>
          <span className="sl-swaplbl">IR is full — to put <b>{nm(id)}</b> on IR, make room by:</span>
          {partners.map((p) => {
            const ok = !irAllowed(league.settings, pmap?.[p]?.inj);
            return (
              <span key={p} className="sl-roomopt">
                <b>{nm(p)}</b>
                <small>{pmap?.[p]?.p} · {pmap?.[p]?.inj ?? "healthy"}{ok ? " · no longer IR-eligible" : ""}</small>
                <button type="button" className="sl-swapopt" disabled={irBusy != null} onClick={() => void moveInIr(id, { back: p })} title={`${nm(id)} goes to IR, ${nm(p)} comes back to your bench`}>
                  Back to bench
                </button>
                <button type="button" className="sl-swapopt rel" disabled={irBusy != null} onClick={() => void moveInIr(id, { release: p })} title={`Release ${nm(p)} to waivers, then ${nm(id)} goes to IR`}>
                  Release
                </button>
              </span>
            );
          })}
          <button type="button" className="sl-swapx" onClick={() => setSwapOpen(null)}>Cancel</button>
        </div>
      );
    }
    return (
      <div className="sl-swaprow" onClick={(e) => e.stopPropagation()}>
        <span className="sl-swaplbl">
          {onIr ? <>Roster full: activate <b>{nm(id)}</b> and put on IR</> : <>IR full: put <b>{nm(id)}</b> on IR and activate</>}
        </span>
        {partners.map((p) => (
          <button
            key={p}
            type="button"
            className="sl-swapopt"
            disabled={irBusy != null}
            onClick={() => void (onIr ? swapAction(p, id) : swapAction(id, p))}
            title={onIr ? `${pmap?.[p]?.n ?? p} goes to IR, ${pmap?.[id]?.n ?? id} comes back` : `${pmap?.[id]?.n ?? id} goes to IR, ${pmap?.[p]?.n ?? p} comes back`}
          >
            {nm(p)}
            <small>
              {pmap?.[p]?.p} · {pmap?.[p]?.inj ?? "healthy"}
              {onIr && lineup.includes(p) ? " · starting" : ""}
              {!onIr && !irAllowed(league.settings, pmap?.[p]?.inj) ? " · not IR-eligible now" : ""}
            </small>
          </button>
        ))}
        <button type="button" className="sl-swapx" onClick={() => setSwapOpen(null)}>Cancel</button>
      </div>
    );
  };

  const suggest = (mode: FillMode, force?: string[]): string[] | null => {
    if (!pmap || !env) return null;
    const res = optimizeLineup({
      slotCodes: slots.map((s) => s.code),
      starters: lineup,
      candidates,
      posOf: (id) => pmap[id]?.p ?? null,
      points: projOf,
      unavailable: (id) => unavailable(id) || pmap[id]?.inj === "Doubtful",
      locked,
      priorityRank: force?.length ? (id) => { const i = force.indexOf(id); return i >= 0 ? i : undefined; } : undefined,
      // "tiers": a tier step (100) is far bigger than any projection gap, so tiers never cross; same tier → projection decides.
      rankOrder:
        mode === "rank" && ranks
          ? (id) => ranks.get(id)?.order
          : mode === "tiers" && ranks
            ? (id) => {
                const t = ranks.get(id)?.tier;
                return t ? (t - 1) * 100 : undefined;
              }
            : undefined,
      gameDay: (id) => kickoffSlot(env.kick[teamOf(id)]) ?? undefined,
      kickoffMs: (id) => (() => { const k = env.kick[teamOf(id)]; const t = k ? Date.parse(k) : NaN; return Number.isFinite(t) ? t : undefined; })(),
    });
    return pad(res.starters, n);
  };
  // One-time fill (not a mode that stays on): says what it did, so it's clear whether anything changed.
  const [fillNote, setFillNote] = useState<{ text: string; k: number } | null>(null);
  const fill = (mode: FillMode) => {
    const next = suggest(mode);
    const say = (text: string) => {
      const k = Date.now();
      setFillNote({ text, k });
      window.setTimeout(() => setFillNote((n) => (n && n.k === k ? null : n)), 8000);
    };
    if (!next) return say("Still loading projections — try again in a second.");
    const changed = next.filter((id, i) => id !== lineup[i]).length;
    if (changed === 0) return say(`Already your ${FILL_LABEL[mode].toLowerCase()} lineup — no changes.`);
    const d = totalOf(next) - totalOf(lineup);
    const listedOut = next.filter((id) => staleOut(id) && !lineup.includes(id)).map(nm);
    say(`${FILL_LABEL[mode]}: ${changed} slot${changed === 1 ? "" : "s"} changed${Math.abs(d) >= 0.05 ? ` (${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)} projected)` : " (slot order only)"}.${listedOut.length ? ` Starts ${listedOut.join(", ")}, listed Out but projected this week.` : ""}`);
    commit(next, next.filter((id, i) => id !== lineup[i]));
  };

  const myProj = lineup.reduce((s, id) => s + (unavailable(id) ? 0 : projOf(id)), 0);
  const oppProj = mu && mu.oppStarters.length > 0 ? mu.oppStarters.reduce((s, id) => s + projOf(id), 0) : null;
  const wp = oppProj != null && oppProj > 0 ? winProb(myProj, oppProj) : null;
  const issues = lineup.filter((id) => isEmpty(id) || unavailable(id)).length;
  const dirty = !same(lineup, savedLineup);
  // Coming back to this tab (e.g. after changing something in the Sleeper app) re-reads this league from Sleeper — a
  // Sleeper read, no database call. Skipped while you have unsaved changes or a save is running, so edits are never lost.
  const refreshGuard = useRef({ dirty, saving: false, loadedAt: loadedAt ?? 0 });
  useEffect(() => {
    refreshGuard.current = { dirty, saving: (save.k === "saving" || save.k === "verifying"), loadedAt: loadedAt ?? 0 };
  }, [dirty, save.k, loadedAt]);
  useEffect(() => {
    const onVisible = () => {
      const g = refreshGuard.current;
      if (document.visibilityState === "visible" && !g.dirty && !g.saving && Date.now() - g.loadedAt > 20_000) {
        void loadLeague();
        onRefreshAll?.();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [loadLeague, onRefreshAll]);
  const checkedAgo = loadedAt == null ? "" : Math.max(0, clock - loadedAt) < 60_000 ? "just now" : `${Math.round((clock - loadedAt) / 60_000)} min ago`;
  // Tell the league list what this lineup looks like right now (live), so "Needs a fix" stays honest.
  useEffect(() => {
    if (live === "live" && env && pmap) onIssues?.(league.id, issues);
  }, [live, env, pmap, issues, league.id, onIssues]);

  // ---- "Fix all" walkthrough ----
  const ready = live === "live" && !!env && !!pmap;
  const walkNext = walk && ready ? suggest(walk.mode, walk.force) : null;
  const walkChanges = walkNext ? diffLineups(slots.map((x) => x.code), lineup, walkNext) : [];
  const walkGain = walkNext ? totalOf(walkNext) - totalOf(lineup) : 0;
  const walkNothing = !!walk && ready && walkChanges.length === 0;
  const walkSame = walk?.onSame;
  useEffect(() => {
    if (!walkNothing || walkBusy || !walkSame) return;
    const t = window.setTimeout(() => walkSame(), 700); // already set → move on by itself
    return () => window.clearTimeout(t);
  }, [walkNothing, walkBusy, walkSame]);
  const acceptWalk = async () => {
    if (!walk || !walkNext || walkBusy || !token) return;
    setWalkBusy(true);
    latestRef.current = walkNext;
    setLineup(walkNext);
    const saved = await flush();
    setWalkBusy(false);
    if (saved) walk.onAccept();
    else if (walk.auto) walk.onFail?.(saveMsgRef.current ?? "Sleeper didn't take the change");
  };
  // Auto-fix: once this league is read live and has a suggestion, accept it by itself — exactly once per league.
  const autoFired = useRef<string | null>(null);
  const autoReady = !!walk?.auto && ready && !!walkNext && walkChanges.length > 0 && !walkBusy;
  const walkStep = walk?.step;
  useEffect(() => {
    if (!autoReady || walkStep == null) return;
    const key = `${league.id}:${walkStep}`;
    if (autoFired.current === key) return;
    // Short pause so the suggested changes are on screen for a moment, then save (exactly once for this league).
    const t = window.setTimeout(() => {
      if (autoFired.current === key) return;
      autoFired.current = key;
      if (!token) walk?.onStop();
      else void acceptWalk();
    }, 350);
    return () => window.clearTimeout(t);
  }, [autoReady, league.id, walkStep]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    walkRef.current = walk ? { accept: () => void acceptWalk(), skip: walk.onSkip, stop: walk.onStop } : null;
  });

  // ---- recent moves (saved from this screen) ----
  const canRevert = (from: string[]) =>
    from.every((id) => isEmpty(id) || candidates.includes(id)) &&
    from.every((id, i) => id === lineup[i] || ((isEmpty(id) || !locked(id)) && (isEmpty(lineup[i]) || !locked(lineup[i]))));
  const nm = (id: string | null) => (id ? shortName(pmap?.[id]?.n ?? id) : "empty");

  const playerCells = (id: string, delta: number | null = null, extra: React.ReactNode = null) => {
    const p = pmap?.[id];
    const t = p?.t ?? "";
    const bye = onBye(id);
    const gc = env?.ctx[t];
    const st = states[t]?.state;
    const inj = injShort(p?.inj);
    const rk = ranks?.get(id);
    const actual = mu && (st === "in" || st === "post") ? mu.playerPoints[id] ?? mu.oppPoints[id] : undefined;
    const proj = projOf(id);
    const status = bye ? "BYE" : st === "post" ? "Final" : st === "in" ? "LIVE" : kickLabel(env?.kick[t]);
    return (
      <>
        <PlayerAvatar playerId={id} pos={p?.p} size={40} />
        <span className="sl-who">
          <span className="sl-name">
            <button type="button" className="sl-pname" title="Player card" onClick={(e) => { e.stopPropagation(); setCardId(id); }}>
              {p ? shortName(p.n) : id}
            </button>
            <span className="sl-meta">
              {p?.p}
              {t ? ` - ${t}` : " - FA"}
              {t && BYE_WEEKS_2026[t] ? ` (${BYE_WEEKS_2026[t]})` : ""}
            </span>
          </span>
          <span className="sl-game">
            <span className={st === "in" ? "sl-live" : bye ? "sl-bye" : undefined}>{status ?? "—"}</span>
            {!bye && gc && <span> {gc.homeAway === "away" ? "@" : "vs"} {gc.opponent}</span>}
            {inj && <span className={`sl-inj ${inj === "Q" ? "q" : ""}`}>{inj === "Q" ? "QUES" : inj === "D" ? "DOUBT" : inj === "O" ? "OUT" : inj}</span>}
          </span>
        </span>
        {delta != null && Math.abs(delta) >= 0.05 && (
          <span className={`sl-delta ${delta > 0 ? "up" : "down"}`}>{delta > 0 ? "+" : "−"}{Math.abs(delta).toFixed(1)}</span>
        )}
        {extra}
        <span className="sl-rank" title={rk ? `Your rankings: #${rk.order + 1} overall, tier ${rk.tier}` : "Not on your rankings"}>
          {rk ? <>{p?.p}{rk.posRank}<small>T{rk.tier}</small></> : <span className="sl-dim">—</span>}
        </span>
        <span className="sl-pts">
          <b>{actual != null ? actual.toFixed(2) : "-"}</b>
          <small>{proj > 0 ? proj.toFixed(2) : "0.00"}</small>
        </span>
      </>
    );
  };

  const sleeperUrl = sleeperTeamUrl(league.id);

  return (
    <div className="sl-wrap">
      <div className="sl-top">
        <div className="sl-league">
          {onPrev && (
            <button className="sl-nav" onClick={onPrev} aria-label="Previous league" title="Previous league (←)">‹</button>
          )}
          <div style={{ minWidth: 0 }}>
            <a className="sl-lname" href={sleeperUrl} target="_blank" rel="noreferrer" title="Open this league in Sleeper">
              {league.name}
              <SleeperGlyph />
            </a>
            <div className="sl-sub">
              Week {week}
              {position ? ` · ${position}` : ""}
              {live === "live" ? ` · live from Sleeper${checkedAgo ? ` · checked ${checkedAgo}` : ""}` : live === "stored" ? " · from last sync (couldn't read Sleeper)" : " · loading…"}
            </div>
          </div>
          {onNextFix && (
            <button className="sl-fixnext" onClick={onNextFix} title="Jump to the next league with an out / bye / empty starter">Next to fix ›</button>
          )}
          {onNext && (
            <button className="sl-nav" onClick={onNext} aria-label="Next league" title="Next league (→)">›</button>
          )}
        </div>
        <div className="sl-score">
          <div className="sl-me"><small>You</small><b>{myProj.toFixed(1)}</b>{toast && <span key={toast.k} className={`sl-toast ${toast.d > 0 ? "up" : "down"}`}>{toast.d > 0 ? "+" : "−"}{Math.abs(toast.d).toFixed(1)}</span>}{mu?.myActual ? <em>{mu.myActual.toFixed(1)} live</em> : null}</div>
          <div className="sl-vs">{wp != null ? <><b>{Math.round(wp * 100)}%</b><small>win est.</small></> : <small>vs</small>}</div>
          <div><small title={mu?.oppName ?? ""}>{mu?.noGame ? mu.noGame : mu?.oppName ? mu.oppName.slice(0, 18) : "Opponent"}</small><b>{oppProj != null ? oppProj.toFixed(1) : "—"}</b>{mu?.oppActual ? <em>{mu.oppActual.toFixed(1)} live</em> : null}</div>
        </div>
      </div>

      {walk && (
        <div className="sl-walk">
          <div className="sl-walk-top">
            <b>{walk.auto ? "Auto-fixing" : "Fix all leagues"} · {walk.step} of {walk.total}</b>
            <span>{walk.changed} updated · {walk.skipped} skipped · {walk.same} already set{walk.failed ? ` · ${walk.failed} failed` : ""}</span>
            <span className="sl-walk-bar"><i style={{ width: `${Math.round(((walk.step - 1) / Math.max(1, walk.total)) * 100)}%` }} /></span>
          </div>
          {!ready ? (
            <p className="sl-walk-msg">Reading this league from Sleeper…</p>
          ) : walkNothing ? (
            <p className="sl-walk-msg ok">✓ Already set the way you want — moving on…</p>
          ) : (
            <>
              <ul className="sl-walk-list">
                {walkChanges.map((c) => (
                  <li key={c.slotIndex}>
                    <SlotBadge code={c.slotCode} state="idle" />
                    <b>{nm(c.in)}</b> in for {nm(c.out)}
                    {c.in && staleOut(c.in) ? <small className="sl-walk-out" title="Sleeper still lists him Out, but his game is more than 2 days away and Sleeper projects him. If he's still Out about 2 days before kickoff, Fix all will bench him."> listed Out</small> : null}
                    {(() => { const d = eff(c.in ?? EMPTY) - eff(c.out ?? EMPTY); return Math.abs(d) >= 0.05 ? <em className={d > 0 ? "up" : "down"}>{d > 0 ? "+" : "−"}{Math.abs(d).toFixed(1)}</em> : null; })()}
                  </li>
                ))}
              </ul>
              <div className="sl-walk-act">
                {walk.auto ? (
                  <>
                    <span className="sl-walk-auto">{walkBusy ? "Saving to Sleeper…" : token ? "Saving…" : "Connect Sleeper to auto-fix"}</span>
                    {walk.onAuto && (
                      <button className="btn ghost sm" onClick={() => walk.onAuto!(false)} title="Stop saving by itself and go back to Accept / Skip for each league">
                        ⏸ One by one
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button className="btn sm" disabled={!token || walkBusy} onClick={() => void acceptWalk()}>{walkBusy ? "Saving…" : "Accept & next ⏎"}</button>
                    {walk.onAuto && (
                      <button
                        className="btn sm gd-auto"
                        disabled={!token || walkBusy}
                        onClick={() => walk.onAuto!(true)}
                        title={`Save this league and the remaining ${walk.total - walk.step} the same way, one after another — each checked against Sleeper before saving and read back after. Leagues Sleeper refuses are listed at the end; Stop / Esc halts it.`}
                      >
                        ⚡ Auto-run the rest ({walk.total - walk.step + 1})
                      </button>
                    )}
                    <button className="btn ghost sm" disabled={walkBusy} onClick={walk.onSkip}>Skip →</button>
                  </>
                )}
                <button className="btn ghost sm" disabled={walkBusy} onClick={walk.onStop}>Stop (Esc)</button>
                <span className={`sl-walk-gain ${walkGain >= 0 ? "up" : "down"}`}>{walkGain >= 0 ? "+" : "−"}{Math.abs(walkGain).toFixed(1)} projected</span>
                {!token && <span className="sl-add-hint" style={{ flexBasis: "auto" }}>Connect Sleeper below to accept.</span>}
              </div>
            </>
          )}
        </div>
      )}
      <div className="sl-actions">
        <span className="sl-fill" role="group" aria-label="Fill this lineup">
          <span className="sl-fill-l">Start by</span>
          <button className="btn ghost sm" onClick={() => fill("proj")} disabled={!env || !pmap} title="Highest Sleeper projection for this league's scoring">Best projected</button>
          <button className="btn ghost sm" onClick={() => fill("rank")} disabled={!env || !pmap || !ranks} title="Your exact /admin rankings order">My rankings</button>
          <button className="btn ghost sm" onClick={() => fill("tiers")} disabled={!env || !pmap || !ranks} title="Your tiers decide; within a tier the higher projection starts">My tiers + projection</button>
        </span>
        <button className={`btn sm ${adding ? "" : "ghost"}`} onClick={() => setAdding((v) => !v)}>{adding ? "Close add player" : "+ Add player"}</button>
        <button
          className="btn ghost sm"
          onClick={() => {
            if (dirty && !window.confirm("You have unsaved changes in this lineup. Refresh from Sleeper and discard them?")) return;
            void loadLeague();
            onRefreshAll?.();
          }}
          title="Re-read your lineups from Sleeper (e.g. after changing something in the Sleeper app). No sync, no database use."
        >
          ↻ Refresh from Sleeper
        </button>
        <a className="btn ghost sm" href={sleeperUrl} target="_blank" rel="noreferrer">Open in Sleeper ↗</a>
        <span style={{ flex: 1 }} />
        {issues > 0 && <span className="sl-issue">{issues} starter{issues === 1 ? "" : "s"} out / bye / empty</span>}
        <SaveChip save={save} token={token} />
        <label className="sl-auto" title="On: every swap is saved to Sleeper immediately, like the Sleeper app. Off: swaps stay here until you press Save.">
          <input type="checkbox" checked={autosave} onChange={toggleAutosave} /> Save each move
        </label>
        {(!autosave || save.k === "local") && dirty && (
          <>
            <button className="btn sm" disabled={!token || save.k === "saving" || save.k === "verifying"} onClick={() => void flush()}>Save to Sleeper</button>
            <button className="btn ghost sm" onClick={() => { latestRef.current = savedRef.current; setLineup(savedRef.current); setSave({ k: "idle" }); }}>Undo</button>
          </>
        )}
      </div>
      {fillNote && (
        <p className="sl-fillnote" key={fillNote.k} role="status">
          {fillNote.text}
        </p>
      )}
      {save.k === "error" && <div className="err" style={{ margin: "0 0 10px" }}>{save.msg}</div>}
      {irMsg && <div className={irMsg.ok ? "sl-note ok" : "err"} style={{ margin: "0 18px 10px" }}>{irMsg.text}</div>}
      {adding && (
        <AddPlayerPanel
          key={`${league.id}:${addPlayer ?? ""}`}
          initialPick={addPlayer ?? null}
          leagueId={league.id}
          leagueName={league.name}
          rosterId={league.rosterId}
          settings={league.settings}
          rosterPositions={league.rosterPositions}
          pmap={pmap}
          projOf={projOf}
          allRostered={allRostered}
          players={roster.players}
          reserve={roster.reserve}
          lineup={lineup}
          rosterSize={rosterSize}
          activeCount={activeCount}
          locked={locked}
          token={token}
          faabLeft={(() => { const b = waiverBudget(league.settings); return b == null ? null : Math.max(0, b - (faabUsed ?? 0)); })()}
          noDropClaims={claims ? claims.filter((c) => !c.dropId).length : null}
          onDone={(pid) => {
            void loadLeague();
            if (pid) onPlayerAdded?.(pid);
          }}
        />
      )}
      {!token && (
        <details className="sl-connect">
          <summary>Connect Sleeper to save lineups from here (moves stay on this screen until then)</summary>
          <ConnectWriteAccess onTokenReady={setToken} startOpen />
        </details>
      )}
      <LineupClaims leagueId={league.id} leagueName={league.name} rosterId={league.rosterId} token={token} pmap={pmap} refreshKey={loadedAt ?? 0} onClaims={setClaims} faabLeft={(() => { const b = waiverBudget(league.settings); return b == null ? null : Math.max(0, b - (faabUsed ?? 0)); })()} bidMin={(() => { const inner = (league.settings as { settings?: { waiver_bid_min?: number } } | null)?.settings; return typeof inner?.waiver_bid_min === "number" ? inner.waiver_bid_min : 0; })()} />

      <div className="sl-head">
        <span>STARTERS<small>Tap a position button, then the player to swap in</small></span>
        <span className="sl-col">MY RANK</span>
        <span className="sl-col">PTS</span>
      </div>
      <div className={`sl-list ${sel ? "sl-selecting" : ""}`}>
        {slots.map((s, j) => {
          const id = lineup[j];
          const isSel = sel?.t === "slot" && sel.i === j;
          const isTarget = targets.slotT.has(j);
          const lk = !isEmpty(id) && locked(id);
          const bad = isEmpty(id) || unavailable(id);
          return (
            <Fragment key={s.key}>
            <div
              className={`sl-row ${isSel ? "is-sel" : ""} ${isTarget ? "is-target" : ""} ${lk ? "is-locked" : ""} ${bad ? "is-bad" : ""} ${flash.has(id) ? "is-flash" : ""} ${focusPlayers?.includes(id) ? "is-focus" : ""}`}
              onClick={() => clickSlot(j)}
            >
              <SlotBadge code={s.code} state={isSel ? "selected" : isTarget ? "target" : lk ? "locked" : "idle"} onClick={() => clickSlot(j)} title={lk ? "Game started — locked" : `${s.label}: tap to move`} />
              {isEmpty(id) ? (
                <span className="sl-empty">Empty — tap to fill</span>
              ) : (
                <span className="sl-cells" key={id}>{playerCells(id, isTarget ? deltaFor({ slot: j }) : null, irControls(id))}</span>
              )}
            </div>
            {!isEmpty(id) && swapPanel(id)}
            </Fragment>
          );
        })}
      </div>

      <div className="sl-head">
        <span>BENCH</span>
        {targets.toBench && (
          <button className="sl-tobench" onClick={sendToBench}>Move to bench (leave slot empty)</button>
        )}
      </div>
      <div className={`sl-list ${sel ? "sl-selecting" : ""}`}>
        {bench.length === 0 && <div className="sl-row sl-none">No bench players.</div>}
        {bench.map((id) => {
          const isSel = sel?.t === "bench" && sel.id === id;
          const isTarget = targets.benchT.has(id);
          const lk = locked(id);
          return (
            <Fragment key={id}>
            <div className={`sl-row ${isSel ? "is-sel" : ""} ${isTarget ? "is-target" : ""} ${lk ? "is-locked" : ""} ${flash.has(id) ? "is-flash" : ""} ${focusPlayers?.includes(id) ? "is-focus" : ""}`} onClick={() => clickBench(id)}>
              <SlotBadge code="BN" state={isSel ? "selected" : isTarget ? "target" : lk ? "locked" : "idle"} onClick={() => clickBench(id)} title={lk ? "Game started — locked" : "Tap to start this player"} />
              <span className="sl-cells" key={id}>{playerCells(id, isTarget ? deltaFor({ bench: id }) : null, irControls(id))}</span>
            </div>
            {swapPanel(id)}
            </Fragment>
          );
        })}
      </div>

      {roster.reserve.length > 0 && (
        <>
          <div className="sl-head"><span>INJURED RESERVE<small>{irT.size > 0 && irSwapFrom ? <b className="sl-irhint">Tap a lit IR player to swap him in for {nm(irSwapFrom)} (who goes to IR) · </b> : null}{irSlots(league.settings) ? `${roster.reserve.length} of ${irSlots(league.settings)} IR spots used` : ""}{irSlots(league.settings) ? (irOpen > 0 ? ` · ${irOpen} open — tap "Move to IR" on an Out player` : " · IR full — “Move to IR…” on an Out player lets you send someone back to the bench or release him") : ""}{staleOnIr.length ? ` · ${staleOnIr.map((x) => nm(x)).join(", ")} no longer qualif${staleOnIr.length === 1 ? "ies" : "y"} for IR` : ""}{activeCount >= rosterSize ? (activeIds.some(irEligibleActive) ? " · roster full: to bring someone back, use ⇄ IR swap on him" : " · roster full: make room to activate") : ""}</small></span></div>
          <div className="sl-list">
            {roster.reserve.map((id) => (
              <Fragment key={id}>
              <div
                className={`sl-row ${irT.has(id) ? "is-target sl-irtarget" : "is-locked"}`}
                onClick={
                  irT.has(id) && irSwapFrom
                    ? () => {
                        const from = irSwapFrom;
                        setSel(null);
                        void swapAction(from, id);
                      }
                    : undefined
                }
                title={irT.has(id) && irSwapFrom ? `Put ${nm(irSwapFrom)} on IR and bring ${nm(id)} back${sel?.t === "slot" ? ` into ${slots[sel.i].label}` : " to your bench"}` : undefined}
              >
                <span className={`sl-badge ${irT.has(id) ? "sl-badge-target" : "sl-badge-locked"}`}><span className="sl-solid sl-ir">IR</span></span>
                <span className="sl-cells">{playerCells(id, null, <>{token && activeCount < rosterSize ? irButton(id, "out") : swapOutFor(id).length ? swapButton(id) : null}{dropButton(id)}</>)}</span>
              </div>
              {swapPanel(id)}
              </Fragment>
            ))}
          </div>
        </>
      )}
      {history.length > 0 && (
        <>
          <div className="sl-head"><span>RECENT MOVES<small>Saved to Sleeper from this screen. Undo puts the lineup back exactly as it was before that save.</small></span></div>
          <div className="sl-moves">
            {history.map((h, i) => {
              const ch = diffLineups(slots.map((x) => x.code), h.from, h.to);
              const mins = Math.max(0, Math.round((now - h.at) / 60000));
              return (
                <div key={h.at} className="sl-move">
                  <span className="sl-move-txt">{ch.length ? ch.map((c) => `${nm(c.in)} → ${c.slotCode}`).join(" · ") : "No change"}</span>
                  <small>{mins < 1 ? "just now" : `${mins} min ago`}</small>
                  {i === 0 && (
                    <button
                      type="button"
                      className="sl-irbtn"
                      disabled={!canRevert(h.from) || save.k === "saving" || save.k === "verifying"}
                      title={canRevert(h.from) ? "Put the lineup back the way it was before this save" : "Can't undo — a player involved has been dropped, moved to IR or his game has started"}
                      onClick={() => commit(h.from, ch.flatMap((c) => [c.in ?? EMPTY, c.out ?? EMPTY]))}
                    >
                      Undo
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {mu && mu.oppStarters.length > 0 && (
        <>
          <button type="button" className="sl-head sl-headbtn" onClick={() => setShowOpp((v) => !v)} aria-expanded={showOpp}>
            <span>
              OPPONENT · {mu.oppName ?? "Opponent"}
              <small>{oppProj != null ? `${oppProj.toFixed(1)} projected` : ""}{mu.oppActual ? ` · ${mu.oppActual.toFixed(1)} live` : ""}</small>
            </span>
            <span className="sl-col">{showOpp ? "Hide ▴" : "Show ▾"}</span>
          </button>
          {showOpp && (
            <div className="sl-list sl-opp">
              {slots.map((x, j) => {
                const id = mu.oppStarters[j];
                return (
                  <div key={"opp-" + x.key} className="sl-row is-locked">
                    <SlotBadge code={x.code} state="idle" />
                    {isEmpty(id) ? <span className="sl-empty">Empty</span> : <span className="sl-cells">{playerCells(id)}</span>}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {cardId && pmap?.[cardId] && (
        <PlayerCard
          id={cardId}
          entry={pmap[cardId]}
          adp={null}
          posRank={ranks?.get(cardId)?.posRank ?? null}
          tier={ranks?.get(cardId)?.tier ?? null}
          value={null}
          poolSize={0}
          onClose={() => setCardId(null)}
          extra={
            <div className="pcardextra">
              <span>
              <b>{league.name}</b> · {`week ${week}: ${projOf(cardId).toFixed(1)} projected with this league’s scoring`}
              {lineup.includes(cardId) ? " · starting" : roster.reserve.includes(cardId) ? " · on IR" : roster.players.includes(cardId) ? " · on your bench" : ""}
              </span>
            </div>
          }
        />
      )}

      <p className="sl-foot">
        Projections and live points are Sleeper&rsquo;s; win % is an estimate from both projections (±20% spread). Sleeper doesn&rsquo;t publish
        own % / start %, so MY RANK shows your own /admin rank and tier instead.{" "}
        <Link href={`/manager/${league.id}/team`} className="link">League page</Link>
      </p>
    </div>
  );
}

function SaveChip({ save, token }: { save: SaveState; token: string | null }) {
  if (!token) return <span className="sl-save off">Not connected</span>;
  if (save.k === "saving") return <span className="sl-save busy"><i />Saving to Sleeper…</span>;
  if (save.k === "verifying") return <span className="sl-save busy"><i />Checking it stuck…</span>;
  if (save.k === "saved") {
    const t = new Date(save.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return save.confirmed ? (
      <span className="sl-save ok" key={save.at} title="Saved, then read back fresh from Sleeper and matched">✓ Confirmed on Sleeper · {t}</span>
    ) : (
      <span className="sl-save ok" key={save.at} title="Sleeper accepted the save; the follow-up read failed, so it isn't double-checked">✓ Saved to Sleeper · {t}</span>
    );
  }
  if (save.k === "local") return <span className="sl-save warn">Unsaved changes</span>;
  if (save.k === "error") return <span className="sl-save bad">Not saved</span>;
  return <span className="sl-save">Synced with Sleeper</span>;
}

export function SleeperGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg className="sl-glyph" width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d="M6 3h7v7M13 3 5.5 10.5M11 9.5V13H3V5h3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
