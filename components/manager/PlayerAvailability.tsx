"use client";

// "Where's he available" (owner, 2026-10-24: "a page where it shows what league everyone is available in as long as I key
// in a player — ex: Terrance Ferguson, I can't easily identify which league he's available in").
// Key in a player → every league is checked LIVE on Sleeper (rosters, cache-busted, 8 at a time; no database calls) and
// sorted into: free agent (instant add), on waivers (needs a claim — from Sleeper's public transactions, same rule as the
// waiver tools), on your team, or on another team (which one). A league that can't be read is listed as such, never
// guessed. Each available league has an Add / Claim button (owner, same day: "add an Add player / claim button … be able
// to click drop down to see my current lineup … click on a player and it directs to set lineups") and a Lineup ▾ view of
// your roster there; "Open on Set lineups" opens those leagues with + Add player already on him.
import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRosters } from "@/lib/sleeper";
import { addDropFreeAgent, claimWaiver } from "@/lib/sleeperWrite";
import { logActivity } from "@/lib/bulkOps";
import { decodeJwtUnverified, getStoredToken, isExpired } from "@/lib/sleeperToken";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { useWaiverStatus } from "@/lib/useWaiverStatus";
import { posChipStyle } from "@/lib/players";
import type { PlayerMap } from "@/lib/types";
import { PlayerAvatar } from "./Avatar";
import ConnectWriteAccess from "./ConnectWriteAccess";
import { openCommandCenter } from "./FloatingCommandCenter";
import { requestChatPrefill } from "./ccStore";
import { sleeperTeamUrl } from "./SleeperLineup";

export interface AvailLeague {
  id: string;
  name: string;
  rosterId: number;
  bestBall: boolean;
  clearDays: number | null;
  waiverSchedule: unknown; // { settings: { waiver_day_of_week, daily_waivers, daily_waivers_hour } } for the game-lock rule
  teams: Record<number, string>;
  rosterSize: number; // roster spots not counting IR (0 = unknown)
  faabBudget: number | null; // null = not a FAAB league
  bidMin: number;
}

interface MyRoster {
  starters: string[];
  players: string[];
  reserve: string[];
  faabUsed: number;
}

const SEARCH_POS = new Set(["QB", "RB", "WR", "TE", "K", "DEF"]);
const isEmpty = (id: string | null | undefined) => !id || id === "0";

function LeagueLabel({ name }: { name: string }) {
  const m = name.match(/#\s?(\d+)/);
  if (!m) return <b className="av-ln">{name}</b>;
  return (
    <b className="av-ln">
      <span className="av-num">#{m[1]}</span> {name.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
    </b>
  );
}

function RosterView({ roster, pmap, highlight }: { roster: MyRoster; pmap: PlayerMap | null; highlight?: string }) {
  const starters = roster.starters.filter((id) => !isEmpty(id));
  const bench = roster.players.filter((id) => !roster.starters.includes(id) && !roster.reserve.includes(id));
  const empty = roster.starters.filter((id) => isEmpty(id)).length;
  const group = (label: string, ids: string[]) =>
    ids.length > 0 && (
      <div className="av-rgroup">
        <span className="av-rlabel">{label}</span>
        <span className="av-rnames">
          {ids.map((id) => {
            const e = pmap?.[id];
            return (
              <span key={id} className={`av-rp${id === highlight ? " hl" : ""}`} title={`${e?.n ?? id} · ${e?.p ?? ""} ${e?.t ?? ""}${e?.inj ? ` · ${e.inj}` : ""}`}>
                {e?.p && <span className="pos" style={posChipStyle(e.p)}>{e.p}</span>}
                {e?.n ?? id}
                {e?.inj && <em>{e.inj === "Questionable" ? "Q" : e.inj}</em>}
              </span>
            );
          })}
        </span>
      </div>
    );
  return (
    <div className="av-roster">
      {group(`Starting${empty ? ` · ${empty} empty` : ""}`, starters)}
      {group("Bench", bench)}
      {group("IR", roster.reserve)}
    </div>
  );
}

// Add / claim him in ONE league: who to drop (required when the active roster is full), the FAAB bid (FAAB leagues),
// then send. Right before sending the league is re-read: he must still be free and the drop still yours. A free agent is
// added straight away; if Sleeper says he's on waivers (or the page already knows he is) it becomes a claim with the bid.
function AddPanel({
  l,
  playerId,
  roster,
  pmap,
  token,
  onWaivers,
  onDone,
}: {
  l: AvailLeague;
  playerId: string;
  roster: MyRoster;
  pmap: PlayerMap | null;
  token: string | null;
  onWaivers: boolean;
  onDone: (text: string, nowMine: boolean) => void;
}) {
  const active = roster.players.filter((id) => !roster.reserve.includes(id));
  const full = l.rosterSize > 0 && active.length >= l.rosterSize;
  const dropOptions = useMemo(() => {
    const rk = (id: string) => pmap?.[id]?.rk ?? 99999;
    const starting = (id: string) => (roster.starters.includes(id) ? 1 : 0);
    // Bench first, weakest by Sleeper's own rank (unranked = weakest) — never by this week's projection.
    return [...active].sort((a, b) => starting(a) - starting(b) || rk(b) - rk(a));
  }, [active, roster.starters, pmap]);
  const [drop, setDrop] = useState(full ? dropOptions[0] ?? "" : "");
  const faabLeft = l.faabBudget == null ? null : Math.max(0, l.faabBudget - roster.faabUsed);
  const [bid, setBid] = useState(l.bidMin);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const name = pmap?.[playerId]?.n ?? playerId;

  const send = async () => {
    if (!token) return;
    if (full && !drop) return setErr("Pick someone to drop — your roster is full.");
    setBusy(true);
    setErr("");
    const dropName = drop ? pmap?.[drop]?.n ?? drop : "";
    try {
      const rosters = await getRosters(l.id);
      if (rosters.some((r) => (r.players ?? []).includes(playerId))) throw new Error(`${name} was just taken in this league.`);
      const mine = rosters.find((r) => r.roster_id === l.rosterId);
      if (drop && !(mine?.players ?? []).includes(drop)) throw new Error(`${dropName} is no longer on your roster here — press Check again.`);
      const claimBid = faabLeft == null ? 0 : Math.max(l.bidMin, Math.min(bid, faabLeft));
      let claimed = false;
      if (onWaivers) {
        await claimWaiver(token, { leagueId: l.id, rosterId: l.rosterId, addPlayerId: playerId, dropPlayerId: drop || undefined, bid: claimBid });
        claimed = true;
      } else {
        try {
          await addDropFreeAgent(token, { leagueId: l.id, rosterId: l.rosterId, addPlayerId: playerId, dropPlayerId: drop || undefined });
        } catch (e) {
          if (!/waiver/i.test(e instanceof Error ? e.message : String(e))) throw e;
          await claimWaiver(token, { leagueId: l.id, rosterId: l.rosterId, addPlayerId: playerId, dropPlayerId: drop || undefined, bid: claimBid });
          claimed = true;
        }
      }
      void logActivity([
        {
          kind: "execute",
          tool: "available",
          status: claimed ? "submitted" : "ok",
          leagueId: l.id,
          leagueName: l.name,
          playerId,
          playerName: name,
          action: claimed ? `Waiver claim${claimBid ? ` $${claimBid}` : ""}${dropName ? `, drop ${dropName}` : ""}` : `Add${dropName ? `, drop ${dropName}` : ""}`,
        },
      ]);
      onDone(
        claimed
          ? `✓ Claim placed${faabLeft != null ? ` ($${claimBid})` : ""}${dropName ? ` — drops ${dropName} if it wins` : ""}`
          : `✓ Added${dropName ? `, dropped ${dropName}` : ""}`,
        !claimed
      );
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setErr(m);
      void logActivity([{ kind: "execute", tool: "available", status: "failed", leagueId: l.id, leagueName: l.name, playerId, playerName: name, action: "Add / claim", message: m }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="av-add">
      <label>
        <span>Drop</span>
        <select className="input" value={drop} onChange={(e) => setDrop(e.target.value)} disabled={busy}>
          {!full && <option value="">No drop — uses an open spot ({l.rosterSize - active.length} open)</option>}
          {full && !drop && <option value="">Pick who to drop…</option>}
          {dropOptions.map((id) => (
            <option key={id} value={id}>
              {pmap?.[id]?.n ?? id} · {pmap?.[id]?.p}
              {pmap?.[id]?.inj ? ` · ${pmap[id].inj}` : ""}
              {roster.starters.includes(id) ? " · starting" : ""}
            </option>
          ))}
        </select>
      </label>
      {faabLeft != null && (
        <label className="av-bid">
          <span>Bid</span>
          <span className="av-bidbox">
            $
            <input
              type="number"
              inputMode="numeric"
              min={l.bidMin}
              max={faabLeft}
              value={bid}
              disabled={busy}
              onChange={(e) => setBid(Math.max(l.bidMin, Math.min(faabLeft, Math.floor(Number(e.target.value) || 0))))}
            />
          </span>
          <small>${faabLeft} left{onWaivers ? "" : " · used only if he's on waivers"}</small>
        </label>
      )}
      <button type="button" className="btn sm" disabled={busy || !token || (full && !drop)} onClick={() => void send()}>
        {busy ? "Sending…" : onWaivers ? `Place claim` : `Add ${name.split(" ").slice(-1)[0]}`}
      </button>
      {!token && <span className="portmeta">Connect Sleeper (top of the page) to add from here.</span>}
      {err && <div className="err" style={{ width: "100%" }}>{err}</div>}
    </div>
  );
}


// One live read of every league (owner, 2026-10-24: "also display a group of players, ex: by rostered %, so I know who's
// valuable"). Each league's rosters are read once (cache-busted, 8 at a time, no database calls); both the Player board and
// a single player's league list are computed from that same read, so picking a player is instant.
interface LeaguePool {
  owners: Map<string, number>; // playerId → roster id that has him
  mine: MyRoster | null;
}
type BoardSort = "rostered" | "free" | "rank" | "you";
type FreeSpot = { l: AvailLeague; kind: "fa" | "waiver" | "unknown"; hours?: number };
type BoardRow = { id: string; n: string; p: string; t: string; inj: string | null; rk: number; rostered: number; mine: number; free: number; fa: number; wv: number; where: FreeSpot[]; pct: number };
const BOARD_POS = ["QB", "RB", "WR", "TE"] as const;
const LONG_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);

function hoursText(h?: number) {
  if (h == null) return "on waivers";
  return h < 1 ? "clears < 1h" : `clears ~${Math.round(h)}h`;
}

/** The leagues a board player is free in: FA first, then waivers, each with a Sleeper link. */
function FreeList({ r, checking, onOpenPlayer }: { r: BoardRow; checking: boolean; onOpenPlayer: () => void }) {
  return (
    <div className="av-fl">
      <div className="av-pophead">
        <b>Free in {r.free} of your leagues</b>
        <span>
          {r.fa > 0 && <span className="av-tag fa">{r.fa} free agent</span>}
          {r.wv > 0 && <span className="av-tag wv">{r.wv} on waivers</span>}
        </span>
      </div>
      <ul className="av-poplist">
        {r.where.map((w) => (
          <li key={w.l.id}>
            <span className={`av-dot ${w.kind}`} aria-hidden />
            <LeagueLabel name={w.l.name} />
            <span className={`av-ptag ${w.kind}`}>{w.kind === "fa" ? "FA · add now" : w.kind === "waiver" ? `Claim · ${hoursText(w.hours)}` : checking ? "checking…" : "free"}</span>
            <a className="av-plink" href={sleeperTeamUrl(w.l.id)} target="_blank" rel="noopener noreferrer" title="Open this league in Sleeper">
              Sleeper ↗
            </a>
          </li>
        ))}
      </ul>
      <button type="button" className="av-popgo" onClick={onOpenPlayer}>
        Add / Claim from Fantis ›
      </button>
    </div>
  );
}

/** "Free in" cell on the board: FA / waiver counts, with a hover (or tap) list of those leagues + Sleeper links. */
function FreeCell({ r, total, checking, open, onToggle, onOpenPlayer }: { r: BoardRow; total: number; checking: boolean; open: boolean; onToggle: () => void; onOpenPlayer: () => void }) {
  const unknown = r.free - r.fa - r.wv;
  return (
    <div className={`av-free${open ? " open" : ""}`}>
      <button type="button" className="av-freebtn" onClick={onToggle} aria-expanded={open} title={open ? "Hide the league list" : "Show the leagues he's free in"}>
        {r.fa > 0 && <span className="av-cnt fa">{r.fa} FA</span>}
        {r.wv > 0 && <span className="av-cnt wv">{r.wv} claim</span>}
        {unknown > 0 && <span className="av-cnt">{unknown}{checking ? " …" : " ?"}</span>}
        <span className="av-of">of {total}</span>
        <span className="av-chev" aria-hidden>{open ? "▴" : "▾"}</span>
      </button>
      {!open && (
        <div className="av-pop" role="tooltip">
          <FreeList r={r} checking={checking} onOpenPlayer={onOpenPlayer} />
        </div>
      )}
    </div>
  );
}

export default function PlayerAvailability({ leagues: leaguesIn, initialPlayer }: { leagues: AvailLeague[]; initialPlayer: string | null }) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap } = usePlayerMap();
  const [q, setQ] = useState("");
  const [playerId, setPlayerId] = useState<string | null>(initialPlayer);
  const [pool, setPool] = useState<Map<string, LeaguePool | null> | null>(null);
  const [done, setDone] = useState(0);
  const [showBestBall, setShowBestBall] = useState(false);
  const [openTaken, setOpenTaken] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [openAdd, setOpenAdd] = useState<string | null>(null);
  const [openLineup, setOpenLineup] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, string>>({});
  const [token, setToken] = useState<string | null>(null);
  // Player board filters.
  const [bq, setBq] = useState("");
  const [bpos, setBpos] = useState<Set<string>>(new Set());
  const [minFree, setMinFree] = useState(1);
  const [hideHurt, setHideHurt] = useState(true);
  const [notMine, setNotMine] = useState(false);
  const [sortBy, setSortBy] = useState<BoardSort>("rostered");
  const [limit, setLimit] = useState(60);
  const [onlyFa, setOnlyFa] = useState(false);
  const [popFor, setPopFor] = useState<string | null>(null);
  const runId = useRef(0);

  useEffect(() => {
    const t = getStoredToken();
    const d = t ? decodeJwtUnverified(t) : null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once from this browser's storage on mount
    setToken(t && d && !isExpired(d) ? t : null);
  }, []);

  useEffect(() => {
    if (!popFor) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopFor(null);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [popFor]);

  const shownLeagues = useMemo(() => leagues.filter((l) => showBestBall || !l.bestBall), [leagues, showBestBall]);
  const bestBallCount = leagues.filter((l) => l.bestBall).length;
  const clearOf = useMemo(() => new Map(leagues.map((l) => [l.id, l.clearDays])), [leagues]);
  const schedOf = useMemo(() => new Map(leagues.map((l) => [l.id, l.waiverSchedule])), [leagues]);
  const { statusOf, loading: waiverLoading } = useWaiverStatus(
    useMemo(() => leagues.map((l) => l.id), [leagues]),
    (id) => clearOf.get(id) ?? null,
    (id) => schedOf.get(id)
  );

  const loadPool = useCallback(async () => {
    const my = ++runId.current;
    setDone(0);
    setResult({});
    setOpenAdd(null);
    const out = new Map<string, LeaguePool | null>();
    let i = 0;
    const worker = async () => {
      while (i < leagues.length) {
        const l = leagues[i++];
        let entry: LeaguePool | null = null;
        try {
          const rosters = await getRosters(l.id);
          const owners = new Map<string, number>();
          for (const r of rosters) for (const pid of r.players ?? []) owners.set(pid, r.roster_id);
          const me = rosters.find((r) => r.roster_id === l.rosterId);
          entry = {
            owners,
            mine: me
              ? { starters: me.starters ?? [], players: me.players ?? [], reserve: me.reserve ?? [], faabUsed: me.settings?.waiver_budget_used ?? 0 }
              : null,
          };
        } catch {
          /* null = couldn't read this league */
        }
        if (runId.current !== my) return;
        out.set(l.id, entry);
        setDone((d) => d + 1);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, leagues.length) }, worker));
    if (runId.current !== my) return;
    setPool(new Map(out));
    setCheckedAt(Date.now());
  }, [leagues]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one live read of every league when the page opens
    void loadPool();
  }, [loadPool]);

  const loading = !pool;
  const rosterOf = (id: string) => pool?.get(id)?.mine ?? null;

  const setUrlPlayer = (id: string | null) => {
    const u = new URL(window.location.href);
    if (id) u.searchParams.set("player", id);
    else u.searchParams.delete("player");
    window.history.replaceState(null, "", u.toString());
  };
  const pick = (id: string) => {
    setQ("");
    setOpenTaken(false);
    setOpenLineup(null);
    setOpenAdd(null);
    setPlayerId(id);
    setUrlPlayer(id);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const backToBoard = () => {
    setPlayerId(null);
    setUrlPlayer(null);
  };

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!pmap || t.length < 2) return [];
    const out: { id: string; n: string; p: string; t: string; rk: number }[] = [];
    for (const [id, e] of Object.entries(pmap)) {
      if (!SEARCH_POS.has(e.p) || !e.n.toLowerCase().includes(t)) continue;
      out.push({ id, n: e.n, p: e.p, t: e.t, rk: e.rk ?? 99999 });
    }
    return out.sort((a, b) => Number(!b.t) - Number(!a.t) || a.rk - b.rk || a.n.localeCompare(b.n)).slice(0, 8);
  }, [q, pmap]);

  // ---- Player board ----
  const readLeagues = useMemo(() => shownLeagues.filter((l) => pool?.get(l.id)), [shownLeagues, pool]);
  const board = useMemo(() => {
    if (!pool || !pmap || readLeagues.length === 0) return [];
    const total = readLeagues.length;
    const stats = new Map<string, { rostered: number; mine: number; fa: number; wv: number }>();
    const s = (id: string) => {
      let x = stats.get(id);
      if (!x) stats.set(id, (x = { rostered: 0, mine: 0, fa: 0, wv: 0 }));
      return x;
    };
    // Count rostered / yours from every league read, then "free" = total − rostered.
    for (const l of readLeagues) {
      const e = pool.get(l.id)!;
      for (const [pid, rid] of e.owners) {
        const x = s(pid);
        x.rostered++;
        if (rid === l.rosterId) x.mine++;
      }
    }
    const out: BoardRow[] = [];
    for (const [id, x] of stats) {
      const e = pmap[id];
      if (!e || !(BOARD_POS as readonly string[]).includes(e.p)) continue;
      const free = total - x.rostered;
      if (free <= 0) continue;
      // Which leagues he's free in, split into instant adds (free agent) and waiver claims.
      const where: FreeSpot[] = [];
      for (const l of readLeagues) {
        if (pool.get(l.id)!.owners.has(id)) continue;
        const st = statusOf(l.id, id);
        where.push({ l, kind: st.kind, hours: st.hoursLeft });
      }
      const rankK = (k: FreeSpot["kind"]) => (k === "fa" ? 0 : k === "waiver" ? 1 : 2);
      where.sort((a, b) => rankK(a.kind) - rankK(b.kind) || (a.hours ?? 0) - (b.hours ?? 0));
      const fa = where.filter((w) => w.kind === "fa").length;
      const wv = where.filter((w) => w.kind === "waiver").length;
      out.push({ id, n: e.n, p: e.p, t: e.t, inj: e.inj ?? null, rk: e.rk ?? 99999, rostered: x.rostered, mine: x.mine, free, fa, wv, where, pct: Math.floor((x.rostered / total) * 100) });
    }
    return out;
  }, [pool, pmap, readLeagues, statusOf]);

  const boardShown = useMemo(() => {
    const t = bq.trim().toLowerCase();
    const list = board.filter(
      (r) =>
        r.free >= minFree &&
        (!onlyFa || r.fa > 0) &&
        (bpos.size === 0 || bpos.has(r.p)) &&
        (!hideHurt || !LONG_OUT.has(r.inj ?? "")) &&
        (!notMine || r.mine === 0) &&
        (!t || r.n.toLowerCase().includes(t) || r.t.toLowerCase() === t)
    );
    const by: Record<BoardSort, (a: (typeof list)[number], b: (typeof list)[number]) => number> = {
      rostered: (a, b) => b.pct - a.pct || a.rk - b.rk,
      free: (a, b) => b.free - a.free || b.fa - a.fa || b.pct - a.pct,
      rank: (a, b) => a.rk - b.rk,
      you: (a, b) => b.mine - a.mine || b.pct - a.pct,
    };
    return list.sort(by[sortBy]);
  }, [board, bq, minFree, bpos, hideHurt, notMine, sortBy, onlyFa]);

  // ---- One player ----
  const p = playerId ? pmap?.[playerId] : null;
  const rows = useMemo(() => {
    if (!pool || !playerId) return null;
    const free: { l: AvailLeague; hours?: number; tag: "fa" | "waiver" | "unknown" }[] = [];
    const mine: { l: AvailLeague; spot: string }[] = [];
    const other: { l: AvailLeague; team: string }[] = [];
    const err: AvailLeague[] = [];
    for (const l of shownLeagues) {
      const e = pool.get(l.id);
      if (!e) {
        err.push(l);
        continue;
      }
      const owner = e.owners.get(playerId);
      if (owner == null) {
        const st = statusOf(l.id, playerId);
        free.push({ l, tag: st.kind, hours: st.hoursLeft });
      } else if (owner === l.rosterId) {
        const m = e.mine;
        mine.push({ l, spot: m?.reserve.includes(playerId) ? "IR" : m?.starters.includes(playerId) ? "starting" : "bench" });
      } else other.push({ l, team: l.teams[owner] ?? "another team" });
    }
    // Free agents (instant add) first, then waivers (soonest to clear first), then "couldn't tell".
    const rank = (x: (typeof free)[number]) => (x.tag === "fa" ? 0 : x.tag === "waiver" ? 1 : 2);
    free.sort((a, b) => rank(a) - rank(b) || (a.hours ?? 0) - (b.hours ?? 0));
    return { free, mine, other, err };
  }, [pool, playerId, shownLeagues, statusOf]);

  const faCount = rows?.free.filter((x) => x.tag === "fa").length ?? 0;
  const wvCount = rows?.free.filter((x) => x.tag === "waiver").length ?? 0;
  const freeIds = rows?.free.filter((x) => !result[x.l.id]).map((x) => x.l.id) ?? [];
  const setLineupsHref = playerId && freeIds.length ? `/manager/lineup?add=${playerId}&leagues=${freeIds.join(",")}` : null;

  const lineupToggle = (id: string) => (
    <button type="button" className={`av-go dim av-btn${openLineup === id ? " on" : ""}`} onClick={() => setOpenLineup((o) => (o === id ? null : id))} disabled={!rosterOf(id)}>
      Lineup {openLineup === id ? "▴" : "▾"}
    </button>
  );
  const status = loading
    ? `Reading your ${leagues.length} leagues on Sleeper… ${done}/${leagues.length}`
    : checkedAt
      ? `Read live from Sleeper at ${new Date(checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : "";
  const sortHead = (key: BoardSort, label: string, title: string) => (
    <button type="button" className={`av-th${sortBy === key ? " on" : ""}`} onClick={() => setSortBy(key)} title={title}>
      {label}
      {sortBy === key ? " ▾" : ""}
    </button>
  );

  return (
    <section className="sec av">
      <div className="av-top">
        <div className="av-search">
          <input
            className="input"
            autoFocus={!initialPlayer}
            placeholder={pmap ? "Type a player — e.g. Terrance Ferguson" : "Loading players…"}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches[0]) pick(matches[0].id);
            }}
          />
          {matches.length > 0 && (
            <ul className="av-sugg">
              {matches.map((m) => (
                <li key={m.id}>
                  <button type="button" onClick={() => pick(m.id)}>
                    <PlayerAvatar playerId={m.id} pos={m.p} size={26} />
                    <b>{m.n}</b>
                    <span className="pos" style={posChipStyle(m.p)}>{m.p}</span>
                    <small>{m.t || "no team"}</small>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {q.trim().length >= 2 && pmap && matches.length === 0 && <p className="hint">No player matches &ldquo;{q.trim()}&rdquo;.</p>}
        </div>
        <div className="av-topright">
          <span className="portmeta">{status}</span>
          <button type="button" className="btn ghost sm" disabled={loading} onClick={() => void loadPool()}>↻ Check again</button>
          {bestBallCount > 0 && (
            <button type="button" className={`chip-filter ${showBestBall ? "on" : ""}`} onClick={() => setShowBestBall((v) => !v)}>
              {showBestBall ? "Including best ball" : `Best ball hidden (${bestBallCount})`}
            </button>
          )}
          <ConnectWriteAccess onTokenReady={setToken} compact />
        </div>
      </div>

      {!playerId && (
        <>
          <div className="av-boardhead">
            <h3 className="av-h3">Player board</h3>
            <span className="portmeta">
              Every QB/RB/WR/TE free in at least one of your {readLeagues.length || shownLeagues.length} leagues · &ldquo;Rostered&rdquo; = share of your leagues where
              someone has him (Sleeper doesn&rsquo;t publish a site-wide rostered %) · click a player for his leagues and Add / Claim
            </span>
          </div>
          <div className="av-filters">
            <input className="input" placeholder="Search the board…" value={bq} onChange={(e) => setBq(e.target.value)} />
            <span className="av-flabel">Positions</span>
            {BOARD_POS.map((pp) => (
              <button
                key={pp}
                type="button"
                className={`av-pos${bpos.has(pp) ? " on" : ""}`}
                style={posChipStyle(pp)}
                onClick={() =>
                  setBpos((s) => {
                    const n = new Set(s);
                    if (n.has(pp)) n.delete(pp);
                    else n.add(pp);
                    return n;
                  })
                }
              >
                {pp}
              </button>
            ))}
            <span className="av-flabel">Free in</span>
            <select className="input av-sel" value={minFree} onChange={(e) => setMinFree(Number(e.target.value))}>
              <option value={1}>1+ league</option>
              <option value={3}>3+ leagues</option>
              <option value={5}>5+ leagues</option>
              <option value={10}>10+ leagues</option>
              <option value={25}>25+ leagues</option>
            </select>
            <button type="button" className={`chip-filter ${onlyFa ? "on" : ""}`} onClick={() => setOnlyFa((v) => !v)} title="Only players who are a free agent (instant add, no claim) in at least one league">
              Free agent somewhere
            </button>
            <button type="button" className={`chip-filter ${notMine ? "on" : ""}`} onClick={() => setNotMine((v) => !v)} title="Only players you don't have in any league">
              New to me
            </button>
            <button type="button" className={`chip-filter ${hideHurt ? "on" : ""}`} onClick={() => setHideHurt((v) => !v)} title="Hide players listed IR / PUP / Sus / NA">
              {hideHurt ? "Long-term injured hidden" : "Showing long-term injured"}
            </button>
          </div>

          {loading ? (
            <p className="hint">{status}</p>
          ) : (
            <>
              <div className="av-board">
                <div className="av-brow av-bhead">
                  <span>Player</span>
                  {sortHead("free", "Free in", "How many of your leagues he's free in")}
                  {sortHead("you", "You have", "How many of your leagues you already have him in")}
                  {sortHead("rostered", "Rostered", "Share of your leagues where some team has him")}
                  {sortHead("rank", "Sleeper rank", "Sleeper's own popularity rank (lower = more widely rostered)")}
                  <span className="av-r">Claim</span>
                </div>
                {boardShown.slice(0, limit).map((r) => (
                  <Fragment key={r.id}>
                  <div className={`av-brow av-bitem${popFor === r.id ? " popped" : ""}`}>
                    <button type="button" className="av-bp" onClick={() => pick(r.id)} title="See every league he's free in, with Add / Claim">
                      <PlayerAvatar playerId={r.id} pos={r.p} size={34} />
                      <span>
                        <b>{r.n}</b>
                        <small>
                          <span className="pos" style={posChipStyle(r.p)}>{r.p}</span> {r.t || "FA"}
                          {r.inj && <em className="av-inj"> {r.inj === "Questionable" ? "Q" : r.inj}</em>}
                        </small>
                      </span>
                    </button>
                    <FreeCell r={r} total={readLeagues.length} checking={waiverLoading} open={popFor === r.id} onToggle={() => setPopFor((o) => (o === r.id ? null : r.id))} onOpenPlayer={() => pick(r.id)} />
                    <span className={`av-num2${r.mine ? " mint" : " dim"}`}>{r.mine || "—"}</span>
                    <span className="av-num2 pct">
                      <span className="av-bar"><i style={{ width: `${r.pct}%` }} /></span>
                      {r.pct}%
                    </span>
                    <span className="av-num2 dim">{r.rk < 99999 ? <span className="av-rk">#{r.rk}</span> : "unranked"}</span>
                    <span className="av-r">
                      <button type="button" className="av-addbtn" onClick={() => pick(r.id)} title="Open his leagues with Add / Claim buttons">
                        {r.fa > 0 && r.wv > 0 ? `Add ${r.fa} · Claim ${r.wv}` : r.fa > 0 ? `+ Add in ${r.fa}` : r.wv > 0 ? `Claim in ${r.wv}` : `+ Add / Claim ${r.free}`}
                      </button>
                    </span>
                  </div>
                  {popFor === r.id && (
                    <div className="av-bexp">
                      <FreeList r={r} checking={waiverLoading} onOpenPlayer={() => pick(r.id)} />
                      <button type="button" className="av-bexpx" onClick={() => setPopFor(null)}>Close ✕</button>
                    </div>
                  )}
                  </Fragment>
                ))}
                {boardShown.length === 0 && <p className="hint" style={{ padding: 14 }}>No player matches these filters.</p>}
              </div>
              {boardShown.length > limit && (
                <button type="button" className="btn ghost sm" style={{ marginTop: 10 }} onClick={() => setLimit((n) => n + 60)}>
                  Show more ({boardShown.length - limit} left)
                </button>
              )}
            </>
          )}
        </>
      )}

      {playerId && (
        <>
          <button type="button" className="av-back" onClick={backToBoard}>‹ Player board</button>
          <div className="av-head">
            <PlayerAvatar playerId={playerId} pos={p?.p} size={44} />
            <div>
              {setLineupsHref ? (
                <Link href={setLineupsHref} className="av-pname" title="Open Set lineups with only the leagues he's free in, + Add player already on him">
                  <h2>{p?.n ?? playerId} ›</h2>
                </Link>
              ) : (
                <h2>{p?.n ?? playerId}</h2>
              )}
              <span className="portmeta">
                {p?.p && <span className="pos" style={posChipStyle(p.p)}>{p.p}</span>} {p?.t || "no team"}
                {p?.inj ? <em className="av-inj"> · {p.inj}</em> : null}
                {status ? ` · ${status}` : ""}
              </span>
            </div>
            <div className="av-headbtns">
              {setLineupsHref && (
                <Link href={setLineupsHref} className="btn sm">
                  Open on Set lineups · {freeIds.length} league{freeIds.length === 1 ? "" : "s"} ›
                </Link>
              )}
            </div>
          </div>

          {rows && (
            <>
              <div className="av-stats">
                <div className="av-stat ok"><b>{faCount}</b><span>Free agent · add now</span></div>
                <div className="av-stat wv"><b>{wvCount}</b><span>On waivers · claim</span></div>
                <div className="av-stat"><b>{rows.mine.length}</b><span>On your team</span></div>
                <div className="av-stat dim"><b>{rows.other.length}</b><span>On another team</span></div>
              </div>

              <h3 className="av-h3">
                Available in {rows.free.length} league{rows.free.length === 1 ? "" : "s"}
                {waiverLoading && <small> · checking who&rsquo;s on waivers…</small>}
              </h3>
              {rows.free.length === 0 ? (
                <p className="hint">He&rsquo;s rostered in every league you checked.</p>
              ) : (
                <ul className="av-list">
                  {rows.free.map(({ l, tag, hours }) => {
                    const ro = rosterOf(l.id);
                    const res = result[l.id];
                    const waivers = tag === "waiver";
                    return (
                      <li key={l.id} className={res ? "done" : ""}>
                        <div className="av-row">
                          <LeagueLabel name={l.name} />
                          {tag === "fa" ? (
                            <span className="av-tag fa" title="Not on waivers — he can be added right away">Free agent</span>
                          ) : waivers ? (
                            <span className="av-tag wv" title="Dropped recently, so he's on waivers — needs a claim">Waivers · clears ~{hours}h</span>
                          ) : (
                            <span className="av-tag" title="Couldn't read this league's recent drops, so free agent vs waivers is unknown">Free or waivers</span>
                          )}
                          {ro && l.rosterSize > 0 && (
                            <span className="av-tag">
                              {(() => {
                                const open = l.rosterSize - (ro.players.length - ro.reserve.length);
                                return open > 0 ? `${open} open spot${open === 1 ? "" : "s"}` : "roster full";
                              })()}
                            </span>
                          )}
                          {l.bestBall && <span className="av-tag">best ball</span>}
                          <span className="av-acts">
                            {res ? (
                              <span className="av-res">{res}</span>
                            ) : (
                              <button type="button" className={`av-addbtn${openAdd === l.id ? " on" : ""}`} onClick={() => setOpenAdd((o) => (o === l.id ? null : l.id))} disabled={!ro}>
                                {waivers ? "Claim" : "Add"} {openAdd === l.id ? "▴" : "▾"}
                              </button>
                            )}
                            {lineupToggle(l.id)}
                            <Link href={`/manager/lineup?add=${playerId}&leagues=${l.id}`} className="av-go dim" title="Open this league on Set lineups with + Add player on him">Set lineups ›</Link>
                            <a href={sleeperTeamUrl(l.id)} target="_blank" rel="noopener noreferrer" className="av-go dim" title="Open this league in Sleeper">Sleeper ↗</a>
                          </span>
                        </div>
                        {openAdd === l.id && ro && !res && (
                          <AddPanel
                            l={l}
                            playerId={playerId}
                            roster={ro}
                            pmap={pmap}
                            token={token}
                            onWaivers={waivers}
                            onDone={(text) => {
                              setResult((r) => ({ ...r, [l.id]: text }));
                              setOpenAdd(null);
                            }}
                          />
                        )}
                        {openLineup === l.id && ro && <RosterView roster={ro} pmap={pmap} />}
                      </li>
                    );
                  })}
                </ul>
              )}
              {rows.free.length > 0 && p && (
                <p className="portmeta" style={{ marginTop: 8 }}>
                  Want him in all of them?{" "}
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      requestChatPrefill(`add ${p.n} everywhere`);
                      openCommandCenter();
                    }}
                  >
                    Plan adds in every league ›
                  </button>{" "}
                  (drafts each add with a drop and FAAB bid for you to review before anything is sent)
                </p>
              )}

              {rows.mine.length > 0 && (
                <>
                  <h3 className="av-h3">On your team ({rows.mine.length})</h3>
                  <ul className="av-list">
                    {rows.mine.map(({ l, spot }) => {
                      const ro = rosterOf(l.id);
                      return (
                        <li key={l.id}>
                          <div className="av-row">
                            <LeagueLabel name={l.name} />
                            <span className="av-tag">{spot === "starting" ? "Starting" : spot === "IR" ? "On IR" : "Bench"}</span>
                            <span className="av-acts">
                              {lineupToggle(l.id)}
                              <Link href={`/manager/lineup?league=${l.id}&player=${playerId}`} className="av-go dim">Open lineup ›</Link>
                            </span>
                          </div>
                          {openLineup === l.id && ro && <RosterView roster={ro} pmap={pmap} highlight={playerId} />}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}

              {rows.other.length > 0 && (
                <>
                  <button type="button" className="av-h3 av-fold" onClick={() => setOpenTaken((v) => !v)}>
                    On another team ({rows.other.length}) {openTaken ? "▴" : "▾"}
                  </button>
                  {openTaken && (
                    <ul className="av-list">
                      {rows.other.map(({ l, team }) => (
                        <li key={l.id}>
                          <div className="av-row">
                            <LeagueLabel name={l.name} />
                            <span className="portmeta">{team}</span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}

              {rows.err.length > 0 && (
                <p className="hint" style={{ color: "var(--amber)" }}>
                  Couldn&rsquo;t read {rows.err.length} league{rows.err.length === 1 ? "" : "s"} from Sleeper ({rows.err.slice(0, 4).map((l) => l.name).join(", ")}
                  {rows.err.length > 4 ? "…" : ""}) — press Check again.
                </p>
              )}
            </>
          )}
          {!rows && <p className="hint">{status}</p>}
        </>
      )}
    </section>
  );
}
