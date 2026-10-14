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
import { useMemo, useRef, useState } from "react";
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

const LONG_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);
const MIN_GAINS = [0, 0.5, 1, 2] as const;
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
}: {
  leagues: WaiverLeague[];
  faab: FaabLeague[];
  settingsBy: Map<string, unknown>;
  pmap: PlayerMap | null;
  faabStats: FaabStats | null;
  token: string | null;
  claimsByLeague: Map<string, Claim[]>;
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
      const { picks, open, bench } = rankFreeAgents(
        { players, starters, reserve, rosterSize: l.rosterSize, rosterPositions: l.rosterPositions, rostered },
        { pool, posOf: (id) => pmap[id]?.p, R, sortBy: "ros", top: 3, exclude }
      );
      if (picks.length === 0) continue;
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
      });
    }
    return out;
  }, [pool, pmap, ros, leagues, liveState.loading, liveState.live, claimsByLeague, settingsBy, faabBy, priSet]);

  // Per-row choices (default = the plan).
  const [addPick, setAddPick] = useState<Record<string, string>>({});
  const [dropPick, setDropPick] = useState<Record<string, string>>({}); // "" = no drop
  const [bidPick, setBidPick] = useState<Record<string, number>>({});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [minGain, setMinGain] = useState<number>(0.5);
  const [q, setQ] = useState("");
  const [allBid, setAllBid] = useState("");

  const addOf = (r: Row) => addPick[r.leagueId] ?? r.picks[0].id;
  const pickOf = (r: Row) => r.picks.find((p) => p.id === addOf(r)) ?? r.picks[0];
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
  const defaultOn = (r: Row) => clearWin(r) && gainOf(r) >= minGain && r.pending.length === 0 && ready(r);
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

  return (
    <section className="sec wp">
      <div className="wp-head">
        <div>
          <b>Waiver plan</b>
          <span>
            {rows.length} leagues · {rows.length - noUpgrade} with a claim worth making · {selected.length} ticked
            {totalBid ? ` · $${totalBid} in bids` : ""} · {noUpgrade} with nobody better than what you have
          </span>
        </div>
        {!running && (
          <button className="btn wp-go" disabled={!token || selected.length === 0 || confirming} onClick={() => setConfirming(true)}>
            Place {selected.length} claim{selected.length === 1 ? "" : "s"}
          </button>
        )}
        {running && (
          <button className="btn ghost sm" onClick={() => (abort.current.aborted = true)}>
            Stop
          </button>
        )}
      </div>

      {!token && <p className="hint" style={{ color: "var(--amber)" }}>Connect Sleeper (top right) to place claims. You can still look at the plan.</p>}
      {token && !claimsScanned && (
        <p className="hint">
          Your pending claims aren&rsquo;t loaded yet, so leagues where you already claimed someone can&rsquo;t be skipped.{" "}
          <button type="button" className="link" disabled={claimsScanning} onClick={onScanClaims}>
            {claimsScanning ? "Scanning…" : "Scan pending claims"}
          </button>
        </p>
      )}
      {claimsScanned && withPending > 0 && (
        <p className="hint">{withPending} league{withPending === 1 ? " has" : "s have"} a claim pending already — left unticked (you can still tick them).</p>
      )}
      {liveState.failed.length > 0 && (
        <p className="hint" style={{ color: "var(--amber)" }}>
          {liveState.failed.length} league{liveState.failed.length === 1 ? "" : "s"} couldn&rsquo;t be read live — using the last sync there (every claim is re-checked before sending).
        </p>
      )}

      <div className="wp-bar">
        <span className="portmeta">Tick upgrades worth at least</span>
        {MIN_GAINS.map((g) => (
          <button
            key={g}
            className={`chip-filter ${minGain === g ? "on" : ""}`}
            onClick={() => {
              setMinGain(g);
              setPicked({});
            }}
          >
            {g === 0 ? "any" : `${g}+ pts/wk`}
          </button>
        ))}
        <span className="wp-sp" />
        <button className="chip-filter" onClick={() => setPicked(Object.fromEntries(rows.map((r) => [r.leagueId, ready(r)])))}>All</button>
        <button className="chip-filter" onClick={() => setPicked(Object.fromEntries(rows.map((r) => [r.leagueId, false])))}>None</button>
        <span className="wp-bidall">
          $<input className="input" inputMode="numeric" value={allBid} onChange={(e) => setAllBid(e.target.value.replace(/\D/g, ""))} placeholder="bid" />
          <button
            className="chip-filter"
            disabled={allBid === ""}
            onClick={() => setBidPick(Object.fromEntries(rows.filter((r) => r.faab).map((r) => [r.leagueId, Number(allBid)])))}
          >
            Set all bids
          </button>
        </span>
        <input className="input wp-q" placeholder="Search league or player…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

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
        <p className="hint">Only the {selected.length} ticked league{selected.length === 1 ? "" : "s"} matching your search will be placed — {hiddenTicked} other ticked row{hiddenTicked === 1 ? " is" : "s are"} hidden and won&rsquo;t be.</p>
      )}
      {summary && <p className="wp-sum" style={{ color: summary.color }}>{summary.text}</p>}

      <div className="wp-table">
        <div className="wp-row wp-th">
          <span />
          <span>League</span>
          <span>Add</span>
          <span>Drop</span>
          <span>Bid</span>
          <span>Gain</span>
          <span />
        </div>
        {shown.map((r) => {
          const p = pickOf(r);
          const on = isOn(r);
          const g = gainOf(r);
          return (
            <div key={r.leagueId} className={`wp-row${on ? " on" : ""}${!isUpgrade(r) ? " dim" : ""}`}>
              <input
                type="checkbox"
                checked={on}
                disabled={running || !ready(r)}
                onChange={(e) => setPicked((s) => ({ ...s, [r.leagueId]: e.target.checked }))}
                aria-label={`Claim in ${r.leagueName}`}
              />
              <span className="wp-lg">
                <Link href={`/manager/${r.leagueId}/team`}>{r.leagueName}</Link>
                <small>
                  {r.open > 0 ? `${r.open} open spot${r.open === 1 ? "" : "s"}` : "roster full"}
                  {r.left != null ? ` · $${r.left} left` : r.faab ? "" : " · rolling waivers"}
                  {r.pending.length > 0 && (
                    <em title={r.pending.map((c) => `${name(c.addId)}${c.bid != null ? ` $${c.bid}` : ""}`).join(", ")}>
                      {" "}· {r.pending.length} claim{r.pending.length === 1 ? "" : "s"} pending: {r.pending.map((c) => name(c.addId)).join(", ")}
                    </em>
                  )}
                </small>
              </span>
              <span className="wp-add">
                <PlayerAvatar playerId={p.id} pos={p.p} size={28} />
                <select
                  className="input"
                  value={addOf(r)}
                  disabled={running}
                  onChange={(e) => {
                    setAddPick((s) => ({ ...s, [r.leagueId]: e.target.value }));
                    setBidPick((s) => {
                      const n = { ...s };
                      delete n[r.leagueId];
                      return n;
                    });
                  }}
                >
                  {r.picks.map((x) => (
                    <option key={x.id} value={x.id}>
                      {name(x.id)} ({x.p}) · {x.r.perWeek.toFixed(1)}/wk{x.up ? ` · starts over ${name(x.up.over)}` : ""}
                    </option>
                  ))}
                </select>
                <small>
                  <i style={posChipStyle(p.p)}>{p.p}</i> {pmap[p.id]?.t}
                  {pmap[p.id]?.inj ? ` · ${pmap[p.id]?.inj}` : ""}
                  {p.up ? ` · starts over ${name(p.up.over)}` : r.open > 0 ? " · fills an open spot" : dropOf(r) && dropHurt(r) ? ` · replaces ${name(dropOf(r))} (${pmap[dropOf(r)]?.inj})` : " · bench upgrade"}
                </small>
              </span>
              <span className="wp-drop">
                <select
                  className="input"
                  value={dropOf(r)}
                  disabled={running}
                  onChange={(e) => setDropPick((s) => ({ ...s, [r.leagueId]: e.target.value }))}
                >
                  {r.open > 0 ? <option value="">No drop (open spot)</option> : <option value="">— pick a drop —</option>}
                  {r.bench.map((id) => (
                    <option key={id} value={id}>
                      {name(id)} ({pmap[id]?.p}) · {r.perWeek(id).toFixed(1)}/wk{pmap[id]?.inj ? ` · ${pmap[id]?.inj}` : ""}{valued(id) ? " · Sleeper top 150" : ""}
                    </option>
                  ))}
                </select>
              </span>
              <span className="wp-bid">
                {r.faab ? (
                  <>
                    $
                    <input
                      className="input"
                      inputMode="numeric"
                      value={bidOf(r)}
                      disabled={running}
                      onChange={(e) => setBidPick((s) => ({ ...s, [r.leagueId]: Number(e.target.value.replace(/\D/g, "") || 0) }))}
                    />
                  </>
                ) : (
                  <small>no FAAB</small>
                )}
              </span>
              <span className={`wp-gain ${g > 0 ? "up" : ""}`}>{pw(g)}<small>/wk</small></span>
              <StatusCell status={status[r.leagueId]} />
            </div>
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
