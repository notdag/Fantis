"use client";

// "Same swap everywhere": start player A over player B in every league where A is on your bench and B starts in a slot
// A can fill. Preview first; then each league is re-read live from Sleeper right before its change (A must still be on
// the bench, B still in that slot, neither game started) and the lineup is saved with setStarters — one league at a
// time, every outcome shown on its row and logged to the Activity log.
import { useMemo, useState } from "react";
import { eligiblePositions, buildStartingSlots } from "@/lib/rosterSlots";
import { setStarters } from "@/lib/sleeperWrite";
import { fetchLiveLeague } from "@/lib/liveRosters";
import { logActivity } from "@/lib/bulkOps";
import { decodeJwtUnverified, getStoredToken, isExpired } from "@/lib/sleeperToken";
import type { PlayerMap } from "@/lib/types";
import type { LineupLeagueInfo } from "./SleeperLineup";
import { loadWeekEnv } from "./SleeperLineup";
import { PlayerAvatar } from "./Avatar";

const isEmpty = (id: string | undefined | null) => !id || id === "0";

interface Plan {
  league: LineupLeagueInfo;
  slot: number;
  slotCode: string;
}

export default function SameSwap({ leagues, pmap, season, week }: { leagues: LineupLeagueInfo[]; pmap: PlayerMap | null; season: string; week: number }) {
  const [open, setOpen] = useState(false);
  const [aQ, setAQ] = useState("");
  const [a, setA] = useState<string | null>(null);
  const [b, setB] = useState<string | null>(null);
  const [status, setStatus] = useState<Record<string, { tone: "ok" | "bad" | "busy"; text: string }>>({});
  const [running, setRunning] = useState(false);

  // Where each player sits across your leagues (from the loaded rosters).
  const benchCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of leagues) {
      const n = buildStartingSlots(l.rosterPositions).length;
      const starting = new Set(l.starters.slice(0, n));
      for (const id of l.players) if (!starting.has(id) && !l.reserve.includes(id)) m.set(id, (m.get(id) ?? 0) + 1);
    }
    return m;
  }, [leagues]);

  const aOptions = useMemo(() => {
    const t = aQ.trim().toLowerCase();
    if (!pmap || t.length < 2) return [];
    return [...benchCount.keys()].filter((id) => pmap[id]?.n.toLowerCase().includes(t)).slice(0, 8);
  }, [aQ, pmap, benchCount]);

  // For player A: every (league, slot) where A is benched and the starter there could be replaced by A, grouped by B.
  const byB = useMemo(() => {
    const m = new Map<string, Plan[]>();
    if (!a || !pmap) return m;
    const posA = pmap[a]?.p;
    for (const l of leagues) {
      const slots = buildStartingSlots(l.rosterPositions);
      const st = l.starters.slice(0, slots.length);
      if (!l.players.includes(a) || l.reserve.includes(a) || st.includes(a)) continue;
      slots.forEach((s, i) => {
        const occ = st[i];
        if (isEmpty(occ) || !posA || !eligiblePositions(s.code).includes(posA)) return;
        const arr = m.get(occ) ?? [];
        arr.push({ league: l, slot: i, slotCode: s.code });
        m.set(occ, arr);
      });
    }
    // A league can list A against several starters — that's fine, the owner picks which B.
    return m;
  }, [a, leagues, pmap]);

  const bList = useMemo(() => [...byB.entries()].sort((x, y) => y[1].length - x[1].length), [byB]);
  // One change per league: if B starts in two slots A fits (rare), use the first.
  const perLeague = useMemo(() => {
    const seen = new Set<string>();
    return (b ? byB.get(b) ?? [] : []).filter((p) => (seen.has(p.league.id) ? false : (seen.add(p.league.id), true)));
  }, [b, byB]);

  const name = (id: string | null) => (id ? pmap?.[id]?.n ?? id : "");

  const run = async () => {
    const t = getStoredToken();
    const d = t ? decodeJwtUnverified(t) : null;
    if (!t || !d || isExpired(d) || !a || !b) {
      setStatus({ _: { tone: "bad", text: "Connect Sleeper on the lineup screen first." } });
      return;
    }
    setRunning(true);
    const env = await loadWeekEnv(season, week).catch(() => null);
    const started = (id: string) => {
      const team = pmap?.[id]?.t;
      const k = team && env ? env.kick[team] : undefined;
      return !!k && new Date(k).getTime() <= Date.now();
    };
    for (const p of perLeague) {
      setStatus((s) => ({ ...s, [p.league.id]: { tone: "busy", text: "Checking Sleeper…" } }));
      try {
        if (started(a) || started(b)) throw new Error("a game has already started — Sleeper locks it");
        const fresh = await fetchLiveLeague(p.league.id, p.league.rosterId);
        if (!fresh) throw new Error("couldn't read this league from Sleeper");
        const n = buildStartingSlots(p.league.rosterPositions).length;
        const st = Array.from({ length: n }, (_, i) => (isEmpty(fresh.starters[i]) ? "0" : fresh.starters[i]));
        if (st[p.slot] !== b) throw new Error(`${name(b)} is no longer in that slot — skipped`);
        if (!fresh.players.includes(a) || fresh.reserve.includes(a) || st.includes(a)) throw new Error(`${name(a)} is no longer on your bench — skipped`);
        const next = [...st];
        next[p.slot] = a;
        await setStarters(t, { leagueId: p.league.id, rosterId: p.league.rosterId, starters: next, week });
        setStatus((s) => ({ ...s, [p.league.id]: { tone: "ok", text: "✓ Saved to Sleeper" } }));
        void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId: p.league.id, leagueName: p.league.name, playerId: a, playerName: name(a), action: `Start ${name(a)} over ${name(b)} (${p.slotCode})` }]);
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        setStatus((s) => ({ ...s, [p.league.id]: { tone: "bad", text: m } }));
        void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: p.league.id, leagueName: p.league.name, playerId: a, playerName: name(a), action: `Start ${name(a)} over ${name(b)}`, message: m }]);
        if (/token|unauth|401|login/i.test(m)) break;
      }
    }
    setRunning(false);
  };

  return (
    <div className="ss">
      <button type="button" className="ss-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span>⇄ Same swap everywhere</span>
        <small>Start one player over another in every league that has both</small>
        <i>{open ? "▴" : "▾"}</i>
      </button>
      {open && (
        <div className="ss-body">
          <label className="ss-step">
            <b>1 · Start</b>
            {a ? (
              <span className="ss-chip">
                <PlayerAvatar playerId={a} pos={pmap?.[a]?.p} size={22} /> {name(a)} <small>benched in {benchCount.get(a)}</small>
                <button type="button" onClick={() => { setA(null); setB(null); setStatus({}); }} aria-label="Change">×</button>
              </span>
            ) : (
              <input className="input" placeholder="Search a player on your bench…" value={aQ} onChange={(e) => setAQ(e.target.value)} />
            )}
          </label>
          {!a && aOptions.length > 0 && (
            <div className="ss-opts">
              {aOptions.map((id) => (
                <button key={id} type="button" onClick={() => { setA(id); setAQ(""); setB(null); setStatus({}); }}>
                  <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} /> {name(id)} <small>{pmap?.[id]?.p} · benched in {benchCount.get(id)}</small>
                </button>
              ))}
            </div>
          )}
          {a && (
            <div className="ss-step">
              <b>2 · Over</b>
              {bList.length === 0 ? (
                <span className="hint" style={{ margin: 0 }}>{name(a)} isn&rsquo;t behind any starter he can replace.</span>
              ) : (
                <div className="ss-opts">
                  {bList.map(([id, ps]) => (
                    <button key={id} type="button" className={b === id ? "on" : ""} onClick={() => { setB(id); setStatus({}); }}>
                      <PlayerAvatar playerId={id} pos={pmap?.[id]?.p} size={22} /> {name(id)} <small>{new Set(ps.map((p) => p.league.id)).size} league{ps.length === 1 ? "" : "s"}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {a && b && (
            <div className="ss-preview">
              <div className="ss-prev-head">
                Start <b>{name(a)}</b> over <b>{name(b)}</b> in {perLeague.length} league{perLeague.length === 1 ? "" : "s"}
                <button className="btn sm" disabled={running || perLeague.length === 0} onClick={() => void run()}>{running ? "Saving…" : `Apply to ${perLeague.length}`}</button>
              </div>
              {status._ && <div className="err">{status._.text}</div>}
              {perLeague.map((p) => (
                <div key={p.league.id} className="ss-row">
                  <span>{p.league.name}</span>
                  <small>{p.slotCode}</small>
                  {status[p.league.id] && <em className={status[p.league.id].tone}>{status[p.league.id].text}</em>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
