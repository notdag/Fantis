"use client";

// Waiver plan (owner, 2026-10-13: "today is waiver claim day, how can we efficiently improve it"). Every league on one
// screen with the claim already worked out — who to add (the same ranking as the Best available board,
// lib/waiverPicks.ts, from LIVE rosters), who to drop (your weakest bench player by rest-of-season points; nobody in a
// league with an open spot; never a Priority-list player), and a bid from that league's own past winning bids, capped at
// what you have left. Change any of it per row, then one confirm places them all.
// Sending: 3 leagues at a time, one claim per league. Each league is re-read from Sleeper first (player still free, drop
// still on your roster, room if there's no drop). Like Mass add: a free agent is added right away (his drop happens now);
// a player on waivers becomes a claim with the bid (his drop only happens if the claim wins).
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PlayerMap } from "@/lib/types";
import { rosFor, useRosWeeks } from "@/lib/restOfSeason";
import { rankFreeAgents, type WaiverPick } from "@/lib/waiverPicks";
import { suggestBid, type FaabStats } from "@/lib/faabHistory";
import { useLiveRosters } from "@/lib/useLiveRosters";
import { fetchLiveLeague } from "@/lib/liveRosters";
import { addDropFreeAgent, claimWaiver } from "@/lib/sleeperWrite";
import { runBulk, bulkResultTone, type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { logActivity } from "@/lib/bulkOps";
import { posChipStyle } from "@/lib/players";
import type { Claim } from "@/lib/inbox";
import type { FaabLeague, WaiverLeague } from "./WaiverAssistant";
import { BulkConfirm, StatusCell } from "./BulkConfirm";
import { PlayerAvatar } from "./Avatar";
import { WaiverTag } from "./WaiverUi";
import type { WaiverInfo } from "@/lib/useWaiverStatus";

const LONG_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);
const MIN_GAINS = [0, 0.5, 1, 2] as const;

// Auto-tick setting, remembered in this browser: -1 = off (start with nothing ticked), else the minimum pts/wk gain.
const AUTO_KEY = "fantis_waiverplan_autotick_v1";
const autoSubs = new Set<() => void>();
const readAuto = (): number => {
  try {
    const v = Number(localStorage.getItem(AUTO_KEY));
    return localStorage.getItem(AUTO_KEY) != null && (v === -1 || (MIN_GAINS as readonly number[]).includes(v)) ? v : 0.5;
  } catch {
    return 0.5;
  }
};
const writeAuto = (v: number) => {
  try {
    localStorage.setItem(AUTO_KEY, String(v));
  } catch {
    /* private window — the setting just won't stick */
  }
  autoSubs.forEach((f) => f());
};
const subAuto = (f: () => void) => {
  autoSubs.add(f);
  return () => autoSubs.delete(f);
};
// Players this widely rostered are never pre-picked as the drop, even when they project low right now (an injured star like
// Marvin Harrison would otherwise look like the "weakest" bench player). They can still be chosen by hand.
const KEEP_RANK = 150;

interface Row {
  leagueId: string;
  leagueName: string;
  rosterId: number;
  picks: WaiverPick[];
  open: number;
  bench: string[];
  faab: boolean;
  bidMin: number;
  left: number | null; // FAAB left
  pending: Claim[];
  perWeek: (id: string) => number;
  live: boolean;
  // Score any player as the add in this league (null = rostered there, claimed already, or no real projection).
  evalPick: (id: string) => WaiverPick | null;
  bestAt: (pos: string) => WaiverPick[]; // this league's best free agents at one position (for the Add menu's position switch)
}

const inner = (settings: unknown): Record<string, unknown> => {
  const s = settings && typeof settings === "object" ? (settings as Record<string, unknown>).settings : undefined;
  return s && typeof s === "object" ? (s as Record<string, unknown>) : {};
};

export default function WaiverPlan({
  leagues,
  faab,
  settingsBy,
  pmap,
  faabStats,
  token,
  claimsByLeague,
  claimsScanned,
  claimsScanning,
  onScanClaims,
  priority,
  onDone,
  preset,
  waiverOf,
}: {
  waiverOf?: (leagueId: string, playerId: string) => WaiverInfo;
  leagues: WaiverLeague[];
  faab: FaabLeague[];
  settingsBy: Map<string, unknown>;
  pmap: PlayerMap | null;
  faabStats: FaabStats | null;
  token: string | null;
  claimsByLeague: Map<string, Claim[]>;
  // From Best available's "Claim": set this league's add + drop, tick it, and scroll to it. `seq` makes repeat clicks apply.
  preset?: { leagueId: string; addId: string; dropId: string; seq: number } | null;
  claimsScanned: boolean;
  claimsScanning: boolean;
  onScanClaims: () => void;
  priority: string[];
  onDone: () => void;
}) {
  const ros = useRosWeeks();
  const targets = useMemo(() => leagues.map((l) => ({ leagueId: l.leagueId, rosterId: l.rosterId })), [leagues]);
  const liveState = useLiveRosters(targets);
  const faabBy = useMemo(() => new Map(faab.map((f) => [f.leagueId, f])), [faab]);
  const priSet = useMemo(() => new Set(priority), [priority]);

  // Candidate pool: offense, on an NFL team, not on a long-term status (same as the Best available board).
  const pool = useMemo(() => {
    if (!pmap || !ros) return null;
    const ids = new Set<string>();
    for (const w of Object.keys(ros.byWeek)) for (const id in ros.byWeek[Number(w)]) ids.add(id);
    return [...ids].filter((id) => {
      const e = pmap[id];
      return !!e && !!e.t && ["QB", "RB", "WR", "TE"].includes(e.p) && !(e.inj && LONG_OUT.has(e.inj));
    });
  }, [pmap, ros]);

  const rows = useMemo<Row[]>(() => {
    if (!pool || !pmap || !ros || liveState.loading) return [];
    const out: Row[] = [];
    for (const l of leagues) {
      const lv = liveState.live[l.leagueId];
      const players = lv?.players ?? l.players;
      const starters = lv?.starters ?? l.starters;
      const reserve = lv?.reserve ?? l.reserve;
      const rostered = lv?.allRostered ?? l.allRosteredPlayers;
      const settings = { scoring_settings: l.scoring ?? undefined };
      const active = players.filter((id) => !reserve.includes(id));
      const R = rosFor(ros, settings, [...pool, ...active]);
      const pending = claimsByLeague.get(l.leagueId) ?? [];
      const exclude = new Set(pending.map((c) => c.addId).filter((x): x is string => !!x));
      const lgIn = { players, starters, reserve, rosterSize: l.rosterSize, rosterPositions: l.rosterPositions, rostered };
      const opts = { posOf: (id: string) => pmap[id]?.p, R, sortBy: "ros" as const, exclude };
      // Top 25 for the add list; any other free player can still be searched (evalPick).
      const { picks, open, bench } = rankFreeAgents(lgIn, { ...opts, pool, top: 25 });
      if (picks.length === 0) continue;
      const cache = new Map<string, WaiverPick | null>();
      const evalPick = (id: string): WaiverPick | null => {
        if (!cache.has(id)) cache.set(id, picks.find((x) => x.id === id) ?? rankFreeAgents(lgIn, { ...opts, pool: [id], top: 1 }).picks[0] ?? null);
        return cache.get(id) ?? null;
      };
      const byPos = new Map<string, WaiverPick[]>();
      const bestAt = (pos: string): WaiverPick[] => {
        if (!byPos.has(pos))
          byPos.set(pos, rankFreeAgents(lgIn, { ...opts, pool: pool.filter((id) => pmap[id]?.p === pos), top: 12 }).picks);
        return byPos.get(pos)!;
      };
      const s = inner(settingsBy.get(l.leagueId));
      const f = faabBy.get(l.leagueId);
      out.push({
        leagueId: l.leagueId,
        leagueName: l.leagueName,
        rosterId: l.rosterId,
        picks,
        open,
        // Weakest first, but widely-rostered players (Sleeper top 150) go last so they're never the default drop.
        bench: (() => {
          const b = bench.filter((id) => !priSet.has(id) && pmap[id]);
          const big = (id: string) => (pmap[id]?.rk ?? 9999) <= KEEP_RANK;
          return [...b.filter((id) => !big(id)), ...b.filter(big)];
        })(),
        faab: s.waiver_type === 2,
        bidMin: typeof s.waiver_bid_min === "number" ? s.waiver_bid_min : 0,
        left: f ? f.remaining : null,
        pending,
        perWeek: (id: string) => R.get(id)?.perWeek ?? 0,
        live: !!lv,
        evalPick,
        bestAt,
      });
    }
    return out;
  }, [pool, pmap, ros, leagues, liveState.loading, liveState.live, claimsByLeague, settingsBy, faabBy, priSet]);

  // Per-row choices (default = the plan).
  const [addPick, setAddPick] = useState<Record<string, string>>({});
  const [dropPick, setDropPick] = useState<Record<string, string>>({}); // "" = no drop
  const [bidPick, setBidPick] = useState<Record<string, number>>({});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const minGain = useSyncExternalStore(subAuto, readAuto, () => 0.5);
  const setMinGain = writeAuto;
  const [q, setQ] = useState("");
  const [allBid, setAllBid] = useState("");
  // Which row's drop / add list is open (one at a time); closes on an outside click or Escape.
  const [dropOpen, setDropOpen] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState<string | null>(null);
  const [addQ, setAddQ] = useState("");
  // Position switch inside the Add menu ("" = best overall). Kept while you move between leagues.
  const [addPos, setAddPos] = useState("");
  useEffect(() => {
    if (!addOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.(".wpc-addwrap")) setAddOpen(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setAddOpen(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [addOpen]);
  // "Same add everywhere": one player as the add in every league where he's free.
  const [allOpen, setAllOpen] = useState(false);
  const [allQ, setAllQ] = useState("");
  const [allId, setAllId] = useState<string | null>(null);
  const [allMsg, setAllMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!dropOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.(".wpc-dropwrap")) setDropOpen(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDropOpen(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [dropOpen]);

  // Apply a hand-off from Best available (adjusting state during render, keyed on the hand-off's seq).
  const [presetSeq, setPresetSeq] = useState(0);
  if (preset && preset.seq !== presetSeq) {
    setPresetSeq(preset.seq);
    setAddPick((v) => ({ ...v, [preset.leagueId]: preset.addId }));
    setDropPick((v) => ({ ...v, [preset.leagueId]: preset.dropId }));
    setBidPick((v) => {
      const n = { ...v };
      delete n[preset.leagueId];
      return n;
    });
    setPicked((v) => ({ ...v, [preset.leagueId]: true }));
    setQ("");
  }
  useEffect(() => {
    if (!preset) return;
    const t = setTimeout(() => {
      const el = document.getElementById(`wpc-${preset.leagueId}`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.classList.add("flash");
      setTimeout(() => el?.classList.remove("flash"), 1600);
    }, 80);
    return () => clearTimeout(t);
  }, [preset]);

  const addOf = (r: Row) => addPick[r.leagueId] ?? r.picks[0].id;
  const pickOf = (r: Row) => r.evalPick(addOf(r)) ?? r.picks[0];
  const valued = (id: string) => (pmap?.[id]?.rk ?? 9999) <= KEEP_RANK;
  const dropOf = (r: Row) => {
    if (r.leagueId in dropPick) return dropPick[r.leagueId];
    if (r.open > 0) return "";
    const first = r.bench[0];
    return first && !valued(first) ? first : ""; // only widely-rostered players left → you pick
  };
  const suggested = (r: Row) => {
    if (!r.faab) return 0;
    const p = pickOf(r);
    const b = Math.max(r.bidMin, suggestBid(faabStats, r.leagueId, p.p, r.bidMin, r.bidMin).bid);
    return r.left != null ? Math.min(b, Math.max(r.bidMin, r.left)) : b;
  };
  const bidOf = (r: Row) => {
    const b = bidPick[r.leagueId] ?? suggested(r);
    return r.left != null ? Math.max(r.bidMin, Math.min(b, r.left)) : Math.max(r.bidMin, b);
  };
  // What the claim is worth: starts over someone (+gain/wk), or fills an open spot / replaces the drop.
  const gainOf = (r: Row) => {
    const p = pickOf(r);
    if (p.up) return p.up.gain;
    const d = dropOf(r);
    return d ? p.r.perWeek - r.perWeek(d) : p.r.perWeek;
  };
  // Worth a claim: he starts for you, fills an open spot, or is better than the player you'd drop (e.g. an Out bench player).
  const isUpgrade = (r: Row) => !!pickOf(r).up || r.open > 0 || (!!dropOf(r) && gainOf(r) > 0.05);
  const ready = (r: Row) => !!addOf(r) && (dropOf(r) !== "" || r.open > 0);
  // Ticked by default only for clear wins: he starts for you, fills an open spot, or replaces a hurt player. A plain bench-for-bench
  // swap is shown but left for you to decide.
  const dropHurt = (r: Row) => {
    const inj = pmap?.[dropOf(r)]?.inj;
    return !valued(dropOf(r)) && (!!inj && (LONG_OUT.has(inj) || inj === "Out"));
  };
  const clearWin = (r: Row) => !!pickOf(r).up || r.open > 0 || (!!dropOf(r) && dropHurt(r));
  const defaultOn = (r: Row) => minGain >= 0 && clearWin(r) && gainOf(r) >= minGain && r.pending.length === 0 && ready(r);
  const isOn = (r: Row) => (r.leagueId in picked ? picked[r.leagueId] : defaultOn(r)) && ready(r);

  const shown = rows.filter((r) => {
    if (!q.trim()) return true;
    const t = q.trim().toLowerCase();
    return r.leagueName.toLowerCase().includes(t) || r.picks.some((p) => pmap?.[p.id]?.n.toLowerCase().includes(t));
  });
  // With a search on, only the ticked rows you can see are placed (never hidden ones).
  const shownKeys = new Set(shown.map((r) => r.leagueId));
  const ticked = rows.filter(isOn);
  const selected = q.trim() ? ticked.filter((r) => shownKeys.has(r.leagueId)) : ticked;
  const hiddenTicked = ticked.length - selected.length;
  const totalBid = selected.reduce((s, r) => s + (r.faab ? bidOf(r) : 0), 0);
  const noUpgrade = rows.filter((r) => !isUpgrade(r)).length;
  const withPending = rows.filter((r) => r.pending.length > 0).length;
  const name = (id: string | null | undefined) => (id ? pmap?.[id]?.n ?? id : "");
  const pw = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}`;

  // ---- sending ----
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<Record<string, TaskStatus>>({});
  const [summary, setSummary] = useState<{ text: string; color: string } | null>(null);
  const abort = useRef({ aborted: false });

  const start = async () => {
    if (!token) return;
    setConfirming(false);
    setRunning(true);
    setSummary(null);
    abort.current = { aborted: false };
    const batch = selected.map((r) => ({ r, add: addOf(r), drop: dropOf(r) || undefined, bid: r.faab ? bidOf(r) : 0 }));
    const tasks: BulkTask[] = batch.map(({ r, add, drop, bid }) => ({
      key: r.leagueId,
      run: async () => {
        // Re-read this league from Sleeper right before sending.
        const live = await fetchLiveLeague(r.leagueId, r.rosterId);
        if (!live) throw new Error("Couldn't find your roster on Sleeper");
        if (live.allRostered?.includes(add)) throw new Error(`${name(add)} was taken since this plan was built — nothing sent`);
        if (drop && (!live.players.includes(drop) || live.reserve.includes(drop))) throw new Error(`${name(drop)} isn't on your active roster any more — nothing sent`);
        let how: string;
        try {
          await addDropFreeAgent(token, { leagueId: r.leagueId, rosterId: r.rosterId, addPlayerId: add, dropPlayerId: drop });
          how = `added ${name(add)} now${drop ? `, dropped ${name(drop)}` : ""} (free agent)`;
        } catch (e) {
          // A player still on waivers can't be a straight add — Sleeper says so; place a waiver claim instead.
          if (!(e instanceof Error) || !/waiver/i.test(e.message)) throw e;
          await claimWaiver(token, { leagueId: r.leagueId, rosterId: r.rosterId, addPlayerId: add, dropPlayerId: drop, bid });
          how = `claim placed: ${name(add)}${r.faab ? ` $${bid}` : ""}${drop ? `, drops ${name(drop)} if it wins` : ""}`;
        }
        void logActivity([{ kind: "execute", tool: "waiver_plan", status: how.startsWith("claim") ? "submitted" : "ok", leagueId: r.leagueId, leagueName: r.leagueName, playerId: add, playerName: name(add), action: how }]);
        return how;
      },
    }));
    const result = await runBulk(tasks, {
      concurrency: 3,
      gapMs: 150,
      signal: abort.current,
      onStatus: (key, s) => {
        setStatus((p) => ({ ...p, [key]: s }));
        if (s.kind === "failed") {
          const r = batch.find((b) => b.r.leagueId === key)?.r;
          void logActivity([{ kind: "execute", tool: "waiver_plan", status: "failed", leagueId: key, leagueName: r?.leagueName, action: "Waiver plan claim", message: s.message }]);
        }
      },
    });
    setRunning(false);
    const tone = bulkResultTone(result);
    setSummary({
      text: `${tone.prefix}${result.done} league${result.done === 1 ? "" : "s"} done${result.failed ? `, ${result.failed} failed` : ""}.${result.stoppedForAuth ? " Stopped — Sleeper rejected the login; reconnect above." : ""}`,
      color: tone.color,
    });
    onDone();
  };

  if (!pmap || !ros || !pool) return <p className="hint">Loading players and rest-of-season projections…</p>;
  if (liveState.loading)
    return <p className="hint">Reading your rosters live from Sleeper… {liveState.done}/{liveState.total}</p>;

  const setBid = (r: Row, v: number) => setBidPick((x) => ({ ...x, [r.leagueId]: Math.max(r.bidMin, r.left != null ? Math.min(v, r.left) : v) }));
  const reasonOf = (r: Row): { text: string; tone: "up" | "fill" | "hurt" | "flat" | "down" } => {
    const p = pickOf(r);
    if (p.up) return { text: `Starts over ${name(p.up.over)}`, tone: "up" };
    if (r.open > 0) return { text: "Fills an open spot", tone: "fill" };
    if (dropOf(r) && dropHurt(r)) return { text: `Replaces ${name(dropOf(r))} (${pmap?.[dropOf(r)]?.inj})`, tone: "hurt" };
    if (gainOf(r) < -0.05) return { text: "Projects less than who you'd drop", tone: "down" };
    return { text: "Bench upgrade", tone: "flat" };
  };

  const chooseAdd = (r: Row, id: string) => {
    setAddPick((v) => ({ ...v, [r.leagueId]: id }));
    setBidPick((v) => {
      const n = { ...v };
      delete n[r.leagueId];
      return n;
    });
  };
  // Free players in this league matching the search (by name), best rest-of-season first.
  const searchIn = (r: Row, text: string) => {
    const t = text.trim().toLowerCase();
    if (t.length < 2 || !pool) return [];
    const out: WaiverPick[] = [];
    for (const id of pool) {
      if (!pmap[id]?.n.toLowerCase().includes(t)) continue;
      if (addPos && pmap[id]?.p !== addPos) continue;
      const pk = r.evalPick(id);
      if (pk) out.push(pk);
      if (out.length >= 40) break;
    }
    return out.sort((a, b) => b.r.perWeek - a.r.perWeek).slice(0, 8);
  };
  // "Same add everywhere" candidates: players free somewhere, by name.
  const allMatches = (() => {
    const t = allQ.trim().toLowerCase();
    if (t.length < 2 || !pool) return [];
    return pool
      .filter((id) => pmap[id]?.n.toLowerCase().includes(t))
      .sort((a, b) => (pmap[a]?.rk ?? 9999) - (pmap[b]?.rk ?? 9999))
      .slice(0, 10) // best-known names first; keeps the per-league check cheap
      .map((id) => ({ id, leagues: rows.filter((r) => r.evalPick(id)).length }))
      .filter((x) => x.leagues > 0)
      .sort((a, b) => b.leagues - a.leagues)
      .slice(0, 6);
  })();
  const allRows = allId ? rows.filter((r) => r.evalPick(allId)) : [];
  const allUp = allId ? allRows.filter((r) => (r.evalPick(allId)?.up?.gain ?? 0) > 0.05).length : 0;
  const allGain = allId ? allRows.reduce((sum, r) => sum + (r.evalPick(allId)?.up?.gain ?? 0), 0) : 0;
  const applyAll = (onlyUpgrades: boolean) => {
    if (!allId) return;
    const target = onlyUpgrades ? allRows.filter((r) => (r.evalPick(allId)?.up?.gain ?? 0) > 0.05) : allRows;
    const ids = new Set(target.map((r) => r.leagueId));
    setAddPick((v) => ({ ...v, ...Object.fromEntries(target.map((r) => [r.leagueId, allId])) }));
    setBidPick((v) => Object.fromEntries(Object.entries(v).filter(([k]) => !ids.has(k))));
    setPicked((v) => ({ ...v, ...Object.fromEntries(target.map((r) => [r.leagueId, true])) }));
    setAllMsg(`${name(allId)} is now the add in ${target.length} league${target.length === 1 ? "" : "s"} and they're ticked. Leagues with no drop picked still need one before they can be placed.`);
    setAllId(null);
    setAllQ("");
  };
  const resetAdds = () => {
    setAddPick({});
    setBidPick({});
    setPicked({});
    setAllMsg("Back to the plan's own picks.");
  };

  return (
    <section className="sec wp">
      <div className="wpc-top">
        <div className="wpc-stats">
          <div><b>{rows.length - noUpgrade}</b><span>worth a claim</span></div>
          <div className="hl"><b>{selected.length}</b><span>ticked to place</span></div>
          <div><b>{totalBid ? `$${totalBid}` : "$0"}</b><span>in bids</span></div>
          <div className="mute"><b>{noUpgrade}</b><span>nothing better</span></div>
        </div>
        {!running ? (
          <button className="btn wp-go mob-go" disabled={!token || selected.length === 0 || confirming} onClick={() => setConfirming(true)}>
            Place {selected.length} claim{selected.length === 1 ? "" : "s"}
          </button>
        ) : (
          <button className="btn ghost sm" onClick={() => (abort.current.aborted = true)}>
            Stop
          </button>
        )}
      </div>

      {!token && <p className="wpc-note warn">Connect Sleeper (top right) to place claims. You can still look at the plan.</p>}
      {token && !claimsScanned && (
        <p className="wpc-note">
          Your pending claims aren&rsquo;t loaded yet, so leagues where you already claimed someone can&rsquo;t be skipped.{" "}
          <button type="button" className="link" disabled={claimsScanning} onClick={onScanClaims}>
            {claimsScanning ? "Scanning…" : "Scan pending claims"}
          </button>
        </p>
      )}
      {claimsScanned && withPending > 0 && (
        <p className="wpc-note">{withPending} league{withPending === 1 ? " has" : "s have"} a claim pending already — left unticked (you can still tick them).</p>
      )}
      {liveState.failed.length > 0 && (
        <p className="wpc-note warn">
          {liveState.failed.length} league{liveState.failed.length === 1 ? "" : "s"} couldn&rsquo;t be read live — using the last sync there (every claim is re-checked before sending).
        </p>
      )}

      <div className="wpc-bar">
        <div className="wpc-seg" role="group" aria-label="Tick upgrades worth at least">
          <span>Auto-tick</span>
          <button
            className={minGain === -1 ? "on" : ""}
            title="Start with nothing ticked — you tick the leagues you want"
            onClick={() => {
              setMinGain(-1);
              setPicked({});
            }}
          >
            Off
          </button>
          {MIN_GAINS.map((g) => (
            <button
              key={g}
              className={minGain === g ? "on" : ""}
              onClick={() => {
                setMinGain(g);
                setPicked({});
              }}
            >
              {g === 0 ? "any" : `${g}+`}
            </button>
          ))}
          <span>pts/wk</span>
        </div>
        <div className="wpc-seg" role="group" aria-label="Tick">
          <button onClick={() => setPicked(Object.fromEntries(rows.map((r) => [r.leagueId, ready(r)])))}>Tick all</button>
          <button onClick={() => setPicked(Object.fromEntries(rows.map((r) => [r.leagueId, false])))}>Untick all</button>
        </div>
        <div className="wpc-bidall">
          <span>Every bid</span>
          <span className="wpc-money">
            $<input inputMode="numeric" value={allBid} onChange={(e) => setAllBid(e.target.value.replace(/\D/g, ""))} placeholder="0" aria-label="Bid for every league" />
          </span>
          <button
            className="btn ghost sm"
            disabled={allBid === ""}
            onClick={() => setBidPick(Object.fromEntries(rows.filter((r) => r.faab).map((r) => [r.leagueId, Number(allBid)])))}
          >
            Apply
          </button>
        </div>
        <button type="button" className={`wpc-allbtn${allOpen ? " on" : ""}`} onClick={() => setAllOpen((v) => !v)} aria-expanded={allOpen}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden>
            <path d="M12 5v14M5 12h14" />
          </svg>
          Same add everywhere
        </button>
        {Object.keys(addPick).length > 0 && (
          <button type="button" className="link" onClick={resetAdds}>Reset to the plan</button>
        )}
        <span className="wp-sp" />
        <label className="wpc-search">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
            <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3" />
          </svg>
          <input placeholder="Search league or player…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      <p className="wpc-note">
        {minGain < 0
          ? "Auto-tick is off: nothing is ticked until you tick it. Remembered in this browser."
          : `Auto-ticked: leagues where the add would start for you, fills an open spot, or replaces an Out/IR player — worth ${
              minGain === 0 ? "any gain" : `${minGain}+ pts/wk`
            }, with no claim already pending. Pick Off to start with nothing ticked (remembered).`}
      </p>

      {allOpen && (
        <div className="wpc-all">
          <div className="wpc-allhead">
            <div>
              <b>Add one player in every league he&rsquo;s free in</b>
              <span>He becomes the add in those leagues (your drop and bid pick stay per league), and they get ticked.</span>
            </div>
            <button type="button" className="pf-x" onClick={() => setAllOpen(false)} aria-label="Close">×</button>
          </div>
          <label className="wpc-search wide">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
              <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3" />
            </svg>
            <input autoFocus placeholder="Search a player…" value={allQ} onChange={(e) => (setAllQ(e.target.value), setAllId(null))} />
          </label>
          {!allId && allMatches.length > 0 && (
            <div className="wpc-allopts">
              {allMatches.map((m) => {
                const e = pmap[m.id];
                return (
                  <button key={m.id} type="button" onClick={() => setAllId(m.id)}>
                    <PlayerAvatar playerId={m.id} pos={e?.p} size={32} />
                    <span className="wpc-menutxt">
                      <b>{e?.n}</b>
                      <small>
                        <i className="pos" style={posChipStyle(e?.p ?? "")}>{e?.p}</i> {e?.t}
                        {e?.inj ? <em> · {e.inj}</em> : null}
                      </small>
                    </span>
                    <span className="wpc-allcount"><b>{m.leagues}</b><small>free in</small></span>
                  </button>
                );
              })}
            </div>
          )}
          {!allId && allQ.trim().length >= 2 && allMatches.length === 0 && <p className="wpc-note">Nobody by that name is free in your leagues.</p>}
          {allId && (
            <div className="wpc-allpick">
              <PlayerAvatar playerId={allId} pos={pmap[allId]?.p} size={44} />
              <div className="wpc-pinfo">
                <b>{name(allId)}</b>
                <span>
                  <i className="pos" style={posChipStyle(pmap[allId]?.p ?? "")}>{pmap[allId]?.p}</i> {pmap[allId]?.t}
                  {pmap[allId]?.inj ? <em> {pmap[allId]?.inj}</em> : null}
                </span>
              </div>
              <div className="wpc-allnums">
                <div><b>{allRows.length}</b><small>leagues he&rsquo;s free in</small></div>
                <div><b className="up">{allUp}</b><small>he&rsquo;d start in</small></div>
                <div><b className="up">+{allGain.toFixed(1)}</b><small>pts/wk total</small></div>
              </div>
              <div className="wpc-allacts">
                <button className="btn sm" onClick={() => applyAll(false)}>Add him in all {allRows.length}</button>
                {allUp > 0 && allUp < allRows.length && (
                  <button className="btn ghost sm" onClick={() => applyAll(true)}>Only the {allUp} where he starts</button>
                )}
                <button className="btn ghost sm" onClick={() => setAllId(null)}>Pick someone else</button>
              </div>
            </div>
          )}
        </div>
      )}
      {allMsg && <p className="wpc-note ok">{allMsg}</p>}
      {confirming && (
        <BulkConfirm
          title={`Place ${selected.length} claim${selected.length === 1 ? "" : "s"} in ${selected.length} league${selected.length === 1 ? "" : "s"}${totalBid ? ` — $${totalBid} in bids` : ""}`}
          summary={
            <>
              Each league is re-read from Sleeper first. Players on waivers become claims (the drop only happens if the claim wins); a player who
              is a free agent is added right away and his drop happens now.
            </>
          }
          lines={selected.map((r) => (
            <span key={r.leagueId}>
              {r.leagueName}: add {name(addOf(r))}
              {dropOf(r) ? `, drop ${name(dropOf(r))}` : " (open spot)"}
              {r.faab ? ` · $${bidOf(r)}` : ""}
            </span>
          ))}
          confirmLabel={`Place ${selected.length} claim${selected.length === 1 ? "" : "s"}`}
          onConfirm={() => void start()}
          onCancel={() => setConfirming(false)}
        />
      )}
      {hiddenTicked > 0 && (
        <p className="wpc-note">Only the {selected.length} ticked league{selected.length === 1 ? "" : "s"} matching your search will be placed — {hiddenTicked} other ticked row{hiddenTicked === 1 ? " is" : "s are"} hidden and won&rsquo;t be.</p>
      )}
      {summary && <p className="wp-sum" style={{ color: summary.color }}>{summary.text}</p>}

      <div className="wpc-list">
        {shown.map((r) => {
          const p = pickOf(r);
          const on = isOn(r);
          const g = gainOf(r);
          const d = dropOf(r);
          const why = reasonOf(r);
          const pe = pmap[p.id];
          const de = d ? pmap[d] : undefined;
          const num = r.leagueName.match(/#\s?(\d{1,4})/);
          const rest = num ? r.leagueName.replace(num[0], "").replace(/\s{2,}/g, " ").trim() : r.leagueName;
          return (
            <article key={r.leagueId} id={`wpc-${r.leagueId}`} className={`wpc${on ? " on" : ""}${!isUpgrade(r) ? " dim" : ""}`}>
              <button
                type="button"
                role="checkbox"
                aria-checked={on}
                aria-label={`Claim in ${r.leagueName}`}
                className="wpc-check"
                disabled={running || !ready(r)}
                onClick={() => setPicked((x) => ({ ...x, [r.leagueId]: !on }))}
                title={ready(r) ? (on ? "Ticked — will be placed" : "Tick to place this claim") : "Pick who to drop first"}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M5 12.5l4.5 4.5L19 7.5" />
                </svg>
              </button>

              <div className="wpc-lg">
                <Link href={`/manager/${r.leagueId}/team`} title={r.leagueName}>
                  {num && <b>#{num[1]}</b>} <span>{rest}</span>
                </Link>
                <div className="wpc-tags">
                  <span className={r.open > 0 ? "t-open" : ""}>{r.open > 0 ? `${r.open} open spot${r.open === 1 ? "" : "s"}` : "Roster full"}</span>
                  {r.left != null ? <span>${r.left} FAAB</span> : !r.faab ? <span>Rolling waivers</span> : null}
                  {r.pending.length > 0 && (
                    <span className="t-pend" title={r.pending.map((c) => `${name(c.addId)}${c.bid != null ? ` $${c.bid}` : ""}`).join(", ")}>
                      {r.pending.length} pending: {r.pending.map((c) => name(c.addId)).join(", ")}
                    </span>
                  )}
                </div>
              </div>

              <div className="wpc-swap">
                <div className="wpc-addwrap">
                  <button
                    type="button"
                    className="wpc-player add"
                    disabled={running}
                    onClick={() => {
                      setAddQ("");
                      setDropOpen(null);
                      setAddOpen((o) => (o === r.leagueId ? null : r.leagueId));
                    }}
                    aria-expanded={addOpen === r.leagueId}
                    aria-haspopup="listbox"
                    title="Change who to add"
                  >
                    <span className="wpc-verb">Add</span>
                    <PlayerAvatar playerId={p.id} pos={p.p} size={40} />
                    <div className="wpc-pinfo">
                      <b>{name(p.id)} <WaiverTag info={waiverOf?.(r.leagueId, p.id)} /></b>
                      <span>
                        <i className="pos" style={posChipStyle(p.p)}>{p.p}</i> {pe?.t}
                        {pe?.inj ? <em> {pe.inj}</em> : null}
                      </span>
                    </div>
                    <div className="wpc-pts"><b>{p.r.perWeek.toFixed(1)}</b><small>pts/wk</small></div>
                    <svg className="wpc-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                      <path d="M6 9l6 6 6-6" />
                    </svg>
                  </button>
                  {addOpen === r.leagueId && (
                    <div className="wpc-menu wide" role="listbox" aria-label="Who to add">
                      <label className="wpc-menusearch">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
                          <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3" />
                        </svg>
                        <input autoFocus placeholder="Search anyone free in this league…" value={addQ} onChange={(e) => setAddQ(e.target.value)} />
                      </label>
                      <div className="wpc-seg sm wpc-posseg" role="group" aria-label="Position">
                        {["", "QB", "RB", "WR", "TE"].map((pos) => (
                          <button key={pos || "all"} type="button" className={addPos === pos ? "on" : ""} aria-pressed={addPos === pos} onClick={() => setAddPos(pos)}>
                            {pos || "All"}
                          </button>
                        ))}
                      </div>
                      {(addQ.trim().length >= 2 ? searchIn(r, addQ) : addPos ? r.bestAt(addPos) : r.picks.slice(0, 12)).map((x) => {
                        const e = pmap[x.id];
                        return (
                          <button key={x.id} role="option" aria-selected={x.id === p.id} className={x.id === p.id ? "on" : ""} onClick={() => (chooseAdd(r, x.id), setAddOpen(null))}>
                            <PlayerAvatar playerId={x.id} pos={x.p} size={28} />
                            <span className="wpc-menutxt">
                              <b>{e?.n ?? x.id} <WaiverTag info={waiverOf?.(r.leagueId, x.id)} /></b>
                              <small>
                                {x.p} · {e?.t}
                                {e?.inj ? <em> · {e.inj}</em> : null}
                                {x.up ? <span className="wpc-menuup"> · starts over {name(x.up.over)}</span> : " · bench"}
                              </small>
                            </span>
                            <span className="wpc-menupts">{x.r.perWeek.toFixed(1)}</span>
                          </button>
                        );
                      })}
                      {addQ.trim().length >= 2 && searchIn(r, addQ).length === 0 && <p className="wpc-menuempty">Nobody by that name is free here.</p>}
                      {addQ.trim().length < 2 && addPos && r.bestAt(addPos).length === 0 && <p className="wpc-menuempty">No free {addPos} with a projection here.</p>}
                      {addQ.trim().length < 2 && (
                        <p className="wpc-menuhint">
                          {addPos ? `Best free ${addPos}s in this league` : `Best ${Math.min(12, r.picks.length)} for this league`} · type to search everyone free
                        </p>
                      )}
                    </div>
                  )}
                </div>

                <svg className="wpc-arrow" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M7 7h11l-3-3M17 17H6l3 3" />
                </svg>

                <div className="wpc-dropwrap">
                  <button
                    type="button"
                    className={`wpc-player drop${d ? "" : r.open > 0 ? " open" : " need"}`}
                    disabled={running}
                    onClick={() => (setAddOpen(null), setDropOpen((o) => (o === r.leagueId ? null : r.leagueId)))}
                    aria-expanded={dropOpen === r.leagueId}
                    aria-haspopup="listbox"
                    title="Change who to drop"
                  >
                    <span className="wpc-verb">{d ? "Drop" : r.open > 0 ? "No drop" : "Drop"}</span>
                    {d ? (
                      <>
                        <PlayerAvatar playerId={d} pos={de?.p} size={40} />
                        <div className="wpc-pinfo">
                          <b>{name(d)}</b>
                          <span>
                            <i className="pos" style={posChipStyle(de?.p ?? "")}>{de?.p}</i> {de?.t || "FA"}
                            {de?.inj ? <em> {de.inj}</em> : null}
                          </span>
                        </div>
                        <div className="wpc-pts"><b>{r.perWeek(d).toFixed(1)}</b><small>pts/wk</small></div>
                      </>
                    ) : (
                      <div className="wpc-pinfo">
                        <b>{r.open > 0 ? "Open spot" : "Pick who to drop"}</b>
                        <span>{r.open > 0 ? "nobody leaves your roster" : "needed — your roster is full"}</span>
                      </div>
                    )}
                    <svg className="wpc-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
                      <path d="M6 9l6 6 6-6" />
                    </svg>
                  </button>
                  {dropOpen === r.leagueId && (
                    <div className="wpc-menu" role="listbox" aria-label="Who to drop">
                      {r.open > 0 && (
                        <button role="option" aria-selected={d === ""} className={d === "" ? "on" : ""} onClick={() => (setDropPick((x) => ({ ...x, [r.leagueId]: "" })), setDropOpen(null))}>
                          <span className="wpc-menunone">—</span>
                          <span className="wpc-menutxt"><b>No drop</b><small>use the open spot</small></span>
                        </button>
                      )}
                      {r.bench.map((id) => {
                        const e = pmap[id];
                        return (
                          <button key={id} role="option" aria-selected={d === id} className={d === id ? "on" : ""} onClick={() => (setDropPick((x) => ({ ...x, [r.leagueId]: id })), setDropOpen(null))}>
                            <PlayerAvatar playerId={id} pos={e?.p} size={28} />
                            <span className="wpc-menutxt">
                              <b>{name(id)}</b>
                              <small>
                                {e?.p} · {e?.t || "FA"}
                                {e?.inj ? <em> · {e.inj}</em> : null}
                                {valued(id) ? " · Sleeper top 150" : ""}
                              </small>
                            </span>
                            <span className="wpc-menupts">{r.perWeek(id).toFixed(1)}</span>
                          </button>
                        );
                      })}
                      {r.bench.length === 0 && <p className="wpc-menuempty">No bench player you can drop here.</p>}
                    </div>
                  )}
                </div>
              </div>

              <div className="wpc-side">
                {r.faab ? (
                  <div className="wpc-stepper" aria-label="Bid">
                    <button type="button" disabled={running || bidOf(r) <= r.bidMin} onClick={() => setBid(r, bidOf(r) - 1)} aria-label="Lower bid">−</button>
                    <span className="wpc-money">
                      $<input
                        inputMode="numeric"
                        value={bidOf(r)}
                        disabled={running}
                        aria-label={`Bid in ${r.leagueName}`}
                        onChange={(e) => setBidPick((x) => ({ ...x, [r.leagueId]: Number(e.target.value.replace(/\D/g, "") || 0) }))}
                      />
                    </span>
                    <button type="button" disabled={running || (r.left != null && bidOf(r) >= r.left)} onClick={() => setBid(r, bidOf(r) + 1)} aria-label="Raise bid">+</button>
                  </div>
                ) : (
                  <span className="wpc-nofaab">No FAAB</span>
                )}
                <div className={`wpc-gain${g > 0.05 ? " up" : g < -0.05 ? " down" : ""}`}>
                  <b>{pw(g)}</b>
                  <small>pts/wk</small>
                </div>
              </div>

              <div className="wpc-foot">
                <span className={`wpc-why ${why.tone}`}>{why.text}</span>
                {r.picks.length > 1 && (
                  <span className="wpc-alts">
                    <span className="wpc-altlbl">Or add</span>
                    {r.picks
                      .slice(0, 3)
                      .filter((x) => x.id !== p.id)
                      .slice(0, 2)
                      .map((x) => (
                        <button
                          key={x.id}
                          type="button"
                          disabled={running}
                          onClick={() => chooseAdd(r, x.id)}
                          title={x.up ? `Starts over ${name(x.up.over)}` : "Bench upgrade"}
                        >
                          <PlayerAvatar playerId={x.id} pos={x.p} size={20} />
                          {name(x.id)}
                          <i className="pos" style={posChipStyle(x.p)}>{x.p}</i>
                          <small>{x.r.perWeek.toFixed(1)}</small>
                        </button>
                      ))}
                  </span>
                )}
                <span className="wpc-status"><StatusCell status={status[r.leagueId]} /></span>
              </div>
            </article>
          );
        })}
        {shown.length === 0 && <p className="hint" style={{ padding: 12 }}>No leagues match.</p>}
      </div>
      <p className="hint wp-foot">
        Ranking = Sleeper&rsquo;s rest-of-season projections (this week → week 17, each league&rsquo;s own scoring), per remaining week. A pick that
        &ldquo;starts over&rdquo; someone beats your weakest starter he could replace; bids come from that league&rsquo;s own past winning bids for the
        position (minimum if there&rsquo;s no history), capped at what you have left. Priority-list players are never offered as drops.
      </p>
    </section>
  );
}
