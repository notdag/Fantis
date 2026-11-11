"use client";

// "+ Add player" on the lineup screen: pick someone who's free in THIS league (Sleeper's most-added list, or search),
// choose who to drop if the roster is full, set a FAAB bid if the league uses FAAB, and send it. Sleeper decides
// whether it's an instant free-agent add or a waiver claim: we try the add first and, if Sleeper says the player is on
// waivers, place a claim with the bid instead (same pattern as Mass Add). Right before sending, the league is re-read
// so we never add someone who was just taken or drop someone who's already gone.
import { useEffect, useMemo, useRef, useState } from "react";
import { getRosters, getTrendingAdds, type TrendingPlayer } from "@/lib/sleeper";
import { addDropFreeAgent, claimWaiver } from "@/lib/sleeperWrite";
import { logActivity } from "@/lib/bulkOps";
import type { PlayerMap } from "@/lib/types";
import { PlayerAvatar } from "./Avatar";

import { eligiblePositions } from "@/lib/rosterSlots";

const LONG_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);
const POS_ORDER = ["QB", "RB", "WR", "TE", "K", "DEF", "DL", "LB", "DB"];
// Same Sleeper position colours as the lineup screen slot buttons.
const POS_TINT: Record<string, string> = { QB: "#ff2a6d", RB: "#00ceb8", WR: "#58a7ff", TE: "#ffae58", K: "#bd66ff", DEF: "#fe7e5a", DL: "#fa99cc", LB: "#ae9cff", DB: "#ff8f6b" };
// Positions this league can actually roster (from its own slots), in display order.
const leaguePositions = (rosterPositions: string[]) => {
  const set = new Set<string>();
  for (const code of rosterPositions) if (code !== "BN") for (const p of eligiblePositions(code)) set.add(p);
  return POS_ORDER.filter((p) => set.has(p));
};
let trendingCache: Promise<TrendingPlayer[]> | null = null;

function bidMinOf(settings: unknown): number {
  const inner = settings && typeof settings === "object" ? (settings as Record<string, unknown>).settings : null;
  const v = inner && typeof inner === "object" ? (inner as Record<string, unknown>).waiver_bid_min : null;
  return typeof v === "number" ? v : 0;
}

export default function AddPlayerPanel(props: {
  leagueId: string;
  leagueName: string;
  rosterId: number;
  settings: unknown;
  rosterPositions: string[];
  pmap: PlayerMap | null;
  projOf: (id: string) => number;
  allRostered: Set<string> | null;
  players: string[];
  reserve: string[];
  lineup: string[];
  rosterSize: number;
  activeCount: number;
  locked: (id: string) => boolean;
  token: string | null;
  faabLeft: number | null;
  /** Pending claims in this league that have NO drop (they're counting on an open spot); null = unknown. */
  noDropClaims?: number | null;
  /** Open with this player already picked (from "Where's he available" → Set lineups). */
  initialPick?: string | null;
  onDone: (addedId?: string) => void;
}) {
  const { pmap, projOf, allRostered, token, faabLeft, players, reserve, lineup, locked } = props;
  const [trending, setTrending] = useState<TrendingPlayer[]>([]);
  const [q, setQ] = useState("");
  const [pick, setPick] = useState<string | null>(props.initialPick ?? null);
  const [drop, setDrop] = useState<string>("");
  const [bid, setBid] = useState<number>(() => bidMinOf(props.settings));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const positions = useMemo(() => leaguePositions(props.rosterPositions), [props.rosterPositions]);
  const OFFENSE = useMemo(() => new Set(positions), [positions]);
  const [pos, setPos] = useState<string>("ALL");

  useEffect(() => {
    trendingCache ??= getTrendingAdds(24, 60).catch(() => {
      trendingCache = null;
      return [];
    });
    let live = true;
    trendingCache.then((t) => live && setTrending(t));
    return () => {
      live = false;
    };
  }, []);

  const isFree = (id: string) => !!allRostered && !allRostered.has(id) && OFFENSE.has(pmap?.[id]?.p ?? "");
  const trendCount = useMemo(() => new Map(trending.map((t) => [t.player_id, t.count])), [trending]);

  // Free players by position (this league, live) — powers the position menu counts and the "best available" lists.
  const freeByPos = useMemo(() => {
    const m = new Map<string, string[]>();
    if (!pmap || !allRostered) return m;
    for (const id in pmap) {
      const p = pmap[id];
      if (!OFFENSE.has(p.p) || allRostered.has(id)) continue;
      if (!p.t && p.p !== "DEF") continue; // no NFL team = not a real add
      if (p.inj && LONG_OUT.has(p.inj)) continue; // IR / PUP / suspended / NFI — never a "best available"
      const arr = m.get(p.p) ?? [];
      arr.push(id);
      m.set(p.p, arr);
    }
    // Projected this week first, then players actually on an NFL depth chart (keeps retired / practice-squad names that
    // still carry a team tag at the bottom), then Sleeper's own rank.
    const tier = (id: string) => (projOf(id) > 0 ? 0 : pmap[id].dc != null ? 1 : 2);
    for (const arr of m.values()) arr.sort((a, b) => tier(a) - tier(b) || projOf(b) - projOf(a) || (pmap[a].rk ?? 9999) - (pmap[b].rk ?? 9999));
    return m;
  }, [pmap, allRostered, OFFENSE, projOf]);

  const mode: "search" | "pos" | "trending" = q.trim().length >= 2 ? "search" : pos !== "ALL" ? "pos" : "trending";
  const list = useMemo(() => {
    if (!pmap || !allRostered) return [];
    const t = q.trim().toLowerCase();
    if (mode === "search") {
      const out: string[] = [];
      for (const id in pmap) {
        const p = pmap[id];
        if (!OFFENSE.has(p.p) || allRostered.has(id) || !p.n.toLowerCase().includes(t)) continue;
        if (pos !== "ALL" && p.p !== pos) continue;
        out.push(id);
      }
      const tier = (id: string) => (projOf(id) > 0 ? 0 : pmap[id].dc != null ? 1 : 2);
      return out.sort((a, b) => tier(a) - tier(b) || projOf(b) - projOf(a) || (pmap[a].rk ?? 9999) - (pmap[b].rk ?? 9999)).slice(0, 15);
    }
    if (mode === "pos") return (freeByPos.get(pos) ?? []).slice(0, 15);
    return trending.map((x) => x.player_id).filter((id) => !allRostered.has(id) && OFFENSE.has(pmap[id]?.p ?? "") && !LONG_OUT.has(pmap[id]?.inj ?? "")).slice(0, 15);
  }, [pmap, allRostered, q, trending, projOf, mode, pos, freeByPos, OFFENSE]);

  const full = props.activeCount >= props.rosterSize;
  const openSpots = Math.max(0, props.rosterSize - props.activeCount);
  // Open spots not already spoken for by a pending no-drop claim. When it's 0, an extra claim needs a drop to win too.
  const spotsLeft = openSpots - (props.noDropClaims ?? 0);
  const dropOptions = useMemo(() => {
    const active = players.filter((id) => !reserve.includes(id) && !locked(id));
    const benchFirst = (id: string) => (lineup.includes(id) ? 1 : 0);
    // Weakest first by overall value (Sleeper's own rank; unranked = weakest), NOT this week's projection, which is 0
    // for a star on bye and would put him at the top of the drop list.
    const rk = (id: string) => pmap?.[id]?.rk ?? 99999;
    return active.sort((a, b) => benchFirst(a) - benchFirst(b) || rk(b) - rk(a));
  }, [players, reserve, lineup, locked, pmap]);

  // A pre-picked player gets the same default drop as a tapped one.
  const preDropped = useRef(false);
  useEffect(() => {
    // Waits for the player list: before it loads every rank is "unranked" and the weakest-first order is meaningless.
    if (preDropped.current || !props.initialPick || !pmap || dropOptions.length === 0) return;
    preDropped.current = true;
    setDrop(full || spotsLeft <= 0 ? dropOptions[0] ?? "" : "");
  }, [props.initialPick, pmap, dropOptions, full, spotsLeft]);

  const choose = (id: string) => {
    setPick(id);
    setMsg(null);
    setDrop(full || spotsLeft <= 0 ? dropOptions[0] ?? "" : "");
  };

  const send = async () => {
    if (!token || !pick) return;
    if (full && !drop) return;
    setBusy(true);
    setMsg(null);
    const name = pmap?.[pick]?.n ?? pick;
    const dropName = drop ? pmap?.[drop]?.n ?? drop : null;
    try {
      // Pre-flight: still free? drop still mine?
      const rosters = await getRosters(props.leagueId);
      const taken = rosters.some((r) => (r.players ?? []).includes(pick) || (r.reserve ?? []).includes(pick));
      const mine = rosters.find((r) => r.roster_id === props.rosterId);
      if (taken) throw new Error(`${name} was just picked up by another team.`);
      if (drop && !(mine?.players ?? []).includes(drop)) throw new Error(`${dropName} is no longer on your roster — reload and pick again.`);
      let claimed = false;
      try {
        await addDropFreeAgent(token, { leagueId: props.leagueId, rosterId: props.rosterId, addPlayerId: pick, dropPlayerId: drop || undefined });
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        if (!/waiver/i.test(m)) throw e;
        await claimWaiver(token, { leagueId: props.leagueId, rosterId: props.rosterId, addPlayerId: pick, dropPlayerId: drop || undefined, bid: faabLeft == null ? 0 : Math.min(bid, faabLeft) });
        claimed = true;
      }
      const text = claimed
        ? `Waiver claim placed for ${name}${faabLeft != null ? ` ($${Math.min(bid, faabLeft)})` : ""}${dropName ? `, dropping ${dropName} if it wins` : ""}. It runs when the league's waivers process.`
        : `${name} added${dropName ? `, ${dropName} dropped` : ""}. He's on your bench — tap his BN button to start him.`;
      setMsg({ ok: true, text });
      void logActivity([{ kind: "execute", tool: "lineup", status: claimed ? "submitted" : "ok", leagueId: props.leagueId, leagueName: props.leagueName, playerId: pick, playerName: name, action: claimed ? `Waiver claim${dropName ? `, drop ${dropName}` : ""}` : `Add${dropName ? `, drop ${dropName}` : ""}` }]);
      setPick(null);
      props.onDone(pick);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setMsg({ ok: false, text: `Nothing was added: ${m}` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: props.leagueId, leagueName: props.leagueName, playerId: pick, playerName: name, action: "Add player", message: m }]);
    } finally {
      setBusy(false);
    }
  };

  const p = pick ? pmap?.[pick] : null;

  return (
    <div className="sl-add">
      <div className="sl-add-head">
        <b>Add a player</b>
        <span>
          {full ? "Roster full — you'll pick someone to drop" : `${openSpots} open roster spot${openSpots === 1 ? "" : "s"}`}
          {!full && props.noDropClaims ? ` · ${props.noDropClaims} pending claim${props.noDropClaims === 1 ? "" : "s"} already counting on ${props.noDropClaims === 1 ? "it" : "them"}` : ""}
          {faabLeft != null ? ` · $${faabLeft} FAAB left` : ""}
        </span>
        <input className="input" placeholder={`Search ${pos === "ALL" ? "free agents" : `free ${pos}s`} in this league…`} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="sl-add-pos" role="tablist" aria-label="Filter by position">
        <button type="button" role="tab" aria-selected={pos === "ALL"} className={pos === "ALL" ? "on" : ""} onClick={() => setPos("ALL")}>
          Trending
        </button>
        {positions.map((p) => (
          <button key={p} type="button" role="tab" aria-selected={pos === p} className={pos === p ? "on" : ""} onClick={() => setPos(pos === p ? "ALL" : p)} style={{ ["--pc" as string]: POS_TINT[p] ?? "var(--muted)" }}>
            {p}
            <small>{freeByPos.get(p)?.length ?? 0}</small>
            <i aria-hidden>▾</i>
          </button>
        ))}
      </div>
      {!allRostered ? (
        <p className="hint" style={{ margin: "8px 0" }}>Reading this league from Sleeper…</p>
      ) : list.length === 0 ? (
        <p className="hint" style={{ margin: "8px 0" }}>{q.trim().length >= 2 ? "No free agent matches." : "Loading Sleeper's most-added players…"}</p>
      ) : (
        <>
          <div className="sl-add-label">
            {mode === "search" ? `Free agents${pos !== "ALL" ? ` · ${pos}` : ""} matching “${q.trim()}”` : mode === "pos" ? `Best available ${pos}s in this league — by this week's projection` : "Most added on Sleeper (24h) — free in this league"}
          </div>
          <div className="sl-add-grid" key={mode + pos}>
            {list.map((id) => {
              const e = pmap?.[id];
              const tc = trendCount.get(id);
              return (
                <button key={id} type="button" className={`sl-add-card ${pick === id ? "on" : ""}`} onClick={() => choose(id)} disabled={!isFree(id)}>
                  <PlayerAvatar playerId={id} pos={e?.p} size={34} />
                  <span className="sl-add-who">
                    <b>{e?.n ?? id}</b>
                    <small>
                      {e?.p} · {e?.t || "FA"}
                      {e?.inj ? <em> {e.inj}</em> : null}
                    </small>
                  </span>
                  <span className="sl-add-num">
                    <b>{projOf(id) > 0 ? projOf(id).toFixed(1) : "—"}</b>
                    <small>{tc ? `+${tc >= 1000 ? `${Math.round(tc / 100) / 10}k` : tc}` : "proj"}</small>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {pick && p && (
        <div className="sl-add-confirm">
          <span className="sl-add-pick">
            <PlayerAvatar playerId={pick} pos={p.p} size={30} /> <b>{p.n}</b>
          </span>
          <label>
              Drop
              <select className="input" value={drop} onChange={(e) => setDrop(e.target.value)}>
                {!full && <option value="">No drop — use the open spot</option>}
                {dropOptions.map((id) => (
                  <option key={id} value={id}>
                    {pmap?.[id]?.n ?? id} · {pmap?.[id]?.p} · {pmap?.[id]?.rk ? `Sleeper #${pmap[id].rk}` : "unranked"}{props.lineup.includes(id) ? " · starting" : ""}
                  </option>
                ))}
              </select>
            </label>
          {!full && !drop && spotsLeft <= 0 && (
            <span className="sl-add-hint warn">Your pending claims already use the open spot{openSpots === 1 ? "" : "s"} — with no drop, this claim only goes through if one of them loses. Pick a drop to make it an add/drop claim.</span>
          )}
          {faabLeft != null && (
            <label title="Used only if he's on waivers">
              Bid $
              <input className="input" type="number" min={0} max={faabLeft} value={bid} onChange={(e) => setBid(Math.max(0, Math.min(faabLeft, Number(e.target.value) || 0)))} style={{ width: 70 }} />
            </label>
          )}
          <button className="btn sm" disabled={!token || busy || (full && !drop)} onClick={() => void send()}>
            {busy ? "Sending…" : drop ? `Add ${p.n.split(" ").slice(-1)[0]} · drop ${pmap?.[drop]?.n.split(" ").slice(-1)[0] ?? "…"}` : full ? "Pick a drop" : `Add ${p.n}`}
          </button>
          <button className="btn ghost sm" onClick={() => setPick(null)}>Cancel</button>
          {!token && <span className="sl-add-hint">Connect Sleeper above to send.</span>}
          <span className="sl-add-hint">If he&rsquo;s on waivers this becomes a claim{faabLeft != null ? " with your bid" : ""}; otherwise he&rsquo;s added right away.</span>
        </div>
      )}
      {msg && <div className={msg.ok ? "sl-note ok" : "err"} style={{ marginTop: 10 }}>{msg.text}</div>}
    </div>
  );
}
