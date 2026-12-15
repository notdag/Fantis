"use client";

// Roster counts (owner, 2026-10-28: "a page where i can filter for all leagues i have 3 QBs"). Every in-season league's
// roster is read LIVE from Sleeper (cache-busted, 8 at a time, no database calls). Pick a position and a count; the list
// shows the leagues that match, with those players, a Set lineups link and a Sleeper link. Read-only.
import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRosters } from "@/lib/sleeper";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";
import { SleeperGlyph, sleeperTeamUrl } from "./SleeperLineup";

export interface CountLeague {
  id: string;
  name: string;
  rosterId: number;
  bestBall: boolean;
  superflex: boolean;
}

interface Mine {
  players: string[];
  starters: string[];
  reserve: string[];
}

const POSITIONS = ["QB", "RB", "WR", "TE", "K", "DEF"] as const;
type Cmp = "eq" | "ge" | "le";

export default function RosterCounts({ leagues: leaguesIn }: { leagues: CountLeague[] }) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap } = usePlayerMap();
  const [pos, setPos] = useState<string>("QB");
  const [n, setN] = useState(3);
  const [cmp, setCmp] = useState<Cmp>("eq");
  const [withIr, setWithIr] = useState(false);
  const [showBestBall, setShowBestBall] = useState(false);
  const [kind, setKind] = useState<"all" | "sf" | "1qb">("all");
  const [data, setData] = useState<Map<string, Mine | null> | null>(null);
  const [done, setDone] = useState(0);
  const runId = useRef(0);

  const load = useCallback(async () => {
    const my = ++runId.current;
    setDone(0);
    const out = new Map<string, Mine | null>();
    let i = 0;
    const worker = async () => {
      while (i < leagues.length) {
        const l = leagues[i++];
        let entry: Mine | null = null;
        try {
          const me = (await getRosters(l.id)).find((r) => r.roster_id === l.rosterId);
          if (me) entry = { players: me.players ?? [], starters: me.starters ?? [], reserve: me.reserve ?? [] };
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
    setData(new Map(out));
  }, [leagues]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one live read of every league when the page opens
    void load();
  }, [load]);

  const scoped = useMemo(
    () => leagues.filter((l) => (showBestBall || !l.bestBall) && (kind === "all" || (kind === "sf" ? l.superflex : !l.superflex))),
    [leagues, showBestBall, kind]
  );
  const bestBallCount = leagues.filter((l) => l.bestBall).length;

  const { dist, matches, unread } = useMemo(() => {
    const dist = new Map<number, number>();
    const matches: { l: CountLeague; ids: string[]; m: Mine }[] = [];
    let unread = 0;
    if (!data || !pmap) return { dist, matches, unread };
    for (const l of scoped) {
      const m = data.get(l.id);
      if (!m) {
        unread++;
        continue;
      }
      const ir = new Set(m.reserve);
      const ids = m.players.filter((id) => pmap[id]?.p === pos && (withIr || !ir.has(id)));
      const k = ids.length;
      dist.set(k, (dist.get(k) ?? 0) + 1);
      if (cmp === "eq" ? k === n : cmp === "ge" ? k >= n : k <= n) matches.push({ l, ids, m });
    }
    return { dist, matches, unread };
  }, [data, pmap, scoped, pos, withIr, cmp, n]);

  const loading = !data || !pmap;
  const word = (k: number) => `${k} ${pos}${k === 1 ? "" : "s"}`;

  return (
    <section className="sec rc">
      <div className="rc-controls">
        <div className="rc-row">
          <span className="rc-lbl">Position</span>
          {POSITIONS.map((p) => (
            <button key={p} type="button" className={`chip-filter ${pos === p ? "on" : ""}`} onClick={() => setPos(p)}>
              {p}
            </button>
          ))}
          <span className="rc-lbl rc-gap">Count</span>
          <select className="input rc-sel" value={cmp} onChange={(e) => setCmp(e.target.value as Cmp)} aria-label="Compare">
            <option value="eq">exactly</option>
            <option value="ge">or more</option>
            <option value="le">or fewer</option>
          </select>
          <button type="button" className="chip-filter" onClick={() => setN((v) => Math.max(0, v - 1))} aria-label="Fewer">−</button>
          <b className="rc-n">{n}</b>
          <button type="button" className="chip-filter" onClick={() => setN((v) => Math.min(15, v + 1))} aria-label="More">+</button>
        </div>
        <div className="rc-row">
          <span className="rc-lbl">Leagues</span>
          {(["all", "sf", "1qb"] as const).map((k) => (
            <button key={k} type="button" className={`chip-filter ${kind === k ? "on" : ""}`} onClick={() => setKind(k)}>
              {k === "all" ? "All" : k === "sf" ? "Superflex" : "1-QB"}
            </button>
          ))}
          {bestBallCount > 0 && (
            <button type="button" className={`chip-filter ${showBestBall ? "on" : ""}`} onClick={() => setShowBestBall((v) => !v)}>
              {showBestBall ? "Including best ball" : `Best ball hidden (${bestBallCount})`}
            </button>
          )}
          <label className="rc-check">
            <input type="checkbox" checked={withIr} onChange={(e) => setWithIr(e.target.checked)} /> count players in IR spots
          </label>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn ghost sm" disabled={!data} onClick={() => void load()}>↻ Check again</button>
        </div>
        {!loading && (
          <div className="rc-row">
            <span className="rc-lbl">You have</span>
            {[...dist.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([k, c]) => (
                <button
                  key={k}
                  type="button"
                  className={`chip-filter ${cmp === "eq" && n === k ? "on" : ""}`}
                  onClick={() => {
                    setCmp("eq");
                    setN(k);
                  }}
                >
                  {word(k)} · {c}
                </button>
              ))}
          </div>
        )}
      </div>

      {loading ? (
        <p className="hint">Reading your rosters live from Sleeper… {done}/{leagues.length}</p>
      ) : (
        <>
          <p className="rc-head">
            <b>{matches.length}</b> of {scoped.length - unread} leagues have {cmp === "eq" ? "exactly" : cmp === "ge" ? "at least" : "at most"} {word(n)}
            {withIr ? " (IR spots counted)" : " (not counting IR spots)"}
            {unread > 0 && <span className="hint"> · {unread} couldn&rsquo;t be read — press Check again</span>}
          </p>
          <div className="rc-list">
            {matches.map(({ l, ids, m }) => {
              const mm = l.name.match(/#\s?(\d+)/);
              const starters = new Set(m.starters);
              const ir = new Set(m.reserve);
              return (
                <div key={l.id} className="rc-item">
                  <div className="rc-name">
                    {mm ? (
                      <>
                        <b className="wd-num">#{mm[1]}</b> {l.name.replace(mm[0], "").replace(/\s{2,}/g, " ").trim()}
                      </>
                    ) : (
                      l.name
                    )}
                    {l.superflex && <span className="wd-pill ghost">SF</span>}
                  </div>
                  <div className="rc-players">
                    {ids.length === 0 && <span className="hint">none</span>}
                    {ids.map((id) => {
                      const p = pmap?.[id];
                      return (
                        <span key={id} className="rc-pl">
                          <PlayerAvatar playerId={id} pos={p?.p} size={22} />
                          <span>{p?.n ?? id}</span>
                          <span className="rc-team" style={posChipStyle(p?.p ?? "")}>{p?.t || "FA"}</span>
                          <em>{ir.has(id) ? "IR" : starters.has(id) ? "starting" : "bench"}</em>
                          {p?.inj && <i className="rc-inj">{p.inj}</i>}
                        </span>
                      );
                    })}
                  </div>
                  <div className="rc-links">
                    <Link className="btn ghost sm" href={`/manager/lineup?league=${l.id}`}>Lineup ›</Link>
                    <a className="ld-out" href={sleeperTeamUrl(l.id)} target="_blank" rel="noopener noreferrer" title="Open in Sleeper">
                      <SleeperGlyph size={14} />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
