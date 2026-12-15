"use client";

// Live scoreboard (owner, 2026-10: prototype of "one screen with every league in progress"). Every in-season, non-best-ball
// league's matchup this week, read live from Sleeper (cache-busted, no database): score now, what each side's starters are
// still projected to add, how many players are left, and a live win chance (lib/liveScore.ts — an estimate). Refreshes
// itself every 90s while games are on and this tab is visible. Read-only: fixes link to Set lineups.
import { getPairedMatchups, playoffRules } from "@/lib/playoffPairing";
import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getWeekGameStates } from "@/lib/espnGames";
import { makeProjector } from "@/lib/customScore";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { closeness, liveStatus, liveWinProb, sideLive, type GameStateLite, type LiveSide, type LiveStatus } from "@/lib/liveScore";
import { loadWeekEnv } from "./SleeperLineup";

export interface LiveLeague {
  id: string;
  name: string;
  rosterId: number;
  teamNames: Record<number, string>;
  settings: unknown;
}

interface Row {
  roster_id: number;
  matchup_id: number | null;
  starters: string[] | null;
  points: number | null;
  players_points?: Record<string, number> | null;
}
type Fetched = { ok: true; mine: Row | null; opp: Row | null } | { ok: false; error: string };
type Env = Awaited<ReturnType<typeof loadWeekEnv>>;
type PMap = NonNullable<ReturnType<typeof usePlayerMap>["pmap"]>;
interface Game {
  lg: LiveLeague;
  idx: number;
  kind: "game";
  mine: LiveSide;
  opp: LiveSide;
  p: number;
  status: LiveStatus;
  oppName: string;
  myRow: Row;
  oppRow: Row;
  proj: (id: string) => number;
}

type Filter = "all" | "close" | "losing" | "winning" | "final" | "upcoming";
type Sort = "closest" | "toplay" | "deficit" | "order";

const POLL_MS = 90_000;
const MIN_REFRESH_MS = 15_000;

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

const shortName = (full: string) => {
  const parts = full.split(" ");
  return parts.length < 2 ? full : `${parts[0][0]} ${parts.slice(1).join(" ")}`;
};
const pct = (p: number) => `${Math.round(p * 100)}%`;
const pts = (n: number) => n.toFixed(2);
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const sleeperMatchupUrl = (id: string) => `https://sleeper.com/leagues/${id}/matchup`;

const STATUS_LABEL: Record<LiveStatus, string> = {
  won: "Won",
  lost: "Lost",
  tied: "Tied",
  winning: "Winning",
  close: "Close",
  losing: "Losing",
  upcoming: "Not started",
};

export default function LiveScores({ leagues: leaguesIn, week, season }: { leagues: LiveLeague[]; week: number; season: string }) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap } = usePlayerMap();
  const [env, setEnv] = useState<Env | null>(null);
  const [states, setStates] = useState<Record<string, GameStateLite> | null>(null);
  const [data, setData] = useState<Record<string, Fetched>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("closest");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [q, setQ] = useState("");
  const busy = useRef(false);
  const lastRun = useRef(0);

  useEffect(() => {
    let live = true;
    loadWeekEnv(season, week).then((e) => live && setEnv(e)).catch(() => {});
    return () => {
      live = false;
    };
  }, [season, week]);

  // One pass: ESPN game states + every league's matchup (8 at a time, cache-busted so it's Sleeper's live number).
  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    lastRun.current = Date.now();
    setProgress({ done: 0, total: leagues.length });
    try {
      const st = await getWeekGameStates(season, week).catch(() => null);
      if (st) setStates(st);
      const next: Record<string, Fetched> = {};
      let done = 0;
      await pool(leagues, 8, async (lg) => {
        try {
          const rows = (await getPairedMatchups(lg.id, week, playoffRules(lg.settings))) as unknown as Row[];
          const mine = rows.find((r) => r.roster_id === lg.rosterId) ?? null;
          const opp = mine?.matchup_id != null ? rows.find((r) => r.matchup_id === mine.matchup_id && r.roster_id !== lg.rosterId) ?? null : null;
          next[lg.id] = { ok: true, mine, opp };
        } catch (e) {
          next[lg.id] = { ok: false, error: e instanceof Error ? e.message : "Couldn't read this league" };
        }
        done++;
        if (done % 10 === 0 || done === leagues.length) setProgress({ done, total: leagues.length });
      });
      setData(next);
      setUpdatedAt(Date.now());
    } finally {
      setProgress(null);
      busy.current = false;
    }
  }, [leagues, season, week]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const anyLive = useMemo(() => !!states && Object.values(states).some((s) => s.state === "in"), [states]);

  // Auto-refresh while games are on and this tab is visible; catch up when you come back to the tab.
  useEffect(() => {
    if (!anyLive) return;
    const tick = () => {
      if (document.visibilityState === "visible" && Date.now() - lastRun.current >= POLL_MS - 1000) void refresh();
    };
    const t = window.setInterval(tick, POLL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible" && Date.now() - lastRun.current >= MIN_REFRESH_MS * 2) void refresh();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [anyLive, refresh]);

  // Per league: both sides' live outlook and the win chance.
  const games = useMemo(() => {
    if (!pmap || !env || !states) return null;
    const teamOf = (id: string) => pmap[id]?.t || undefined;
    return leagues.map((lg, idx) => {
      const f = data[lg.id];
      if (!f) return { lg, idx, kind: "loading" as const };
      if (!f.ok) return { lg, idx, kind: "error" as const, error: f.error };
      if (!f.mine) return { lg, idx, kind: "none" as const, note: "No matchup this week" };
      if (!f.opp) return { lg, idx, kind: "none" as const, note: week > playoffRules(lg.settings).start ? "Opponent not set yet" : "Bye this week — nothing to win or lose" };
      const proj = makeProjector(env.raw, env.proj, lg.settings);
      const mine = sideLive(f.mine.starters ?? [], f.mine.points ?? 0, teamOf, states, proj);
      const opp = sideLive(f.opp.starters ?? [], f.opp.points ?? 0, teamOf, states, proj);
      const p = liveWinProb(mine, opp);
      return {
        lg,
        idx,
        kind: "game" as const,
        mine,
        opp,
        p,
        status: liveStatus(mine, opp, p),
        oppName: lg.teamNames[f.opp.roster_id] ?? `Team ${f.opp.roster_id}`,
        myRow: f.mine,
        oppRow: f.opp,
        proj,
      };
    });
  }, [leagues, data, pmap, env, states, week]);

  const played = useMemo(() => (games ?? []).filter((g): g is Game => g.kind === "game"), [games]);
  const others = useMemo(() => (games ?? []).filter((g) => g.kind === "error" || g.kind === "none"), [games]);

  const counts = useMemo(() => {
    const c = { won: 0, lost: 0, tied: 0, winning: 0, close: 0, losing: 0, upcoming: 0 } as Record<LiveStatus, number>;
    for (const g of played) c[g.status]++;
    return c;
  }, [played]);
  const expectedWins = played.reduce((s, g) => s + g.p, 0);
  const myToPlay = played.reduce((s, g) => s + g.mine.toPlay, 0);
  const myPlaying = played.reduce((s, g) => s + g.mine.playing, 0);

  const matches = (g: Game) => {
    if (q && !g.lg.name.toLowerCase().includes(q.toLowerCase()) && !g.oppName.toLowerCase().includes(q.toLowerCase())) return false;
    switch (filter) {
      case "close":
        return g.status === "close";
      case "losing":
        return g.status === "losing";
      case "winning":
        return g.status === "winning";
      case "final":
        return g.status === "won" || g.status === "lost" || g.status === "tied";
      case "upcoming":
        return g.status === "upcoming";
      default:
        return true;
    }
  };
  const shown = played.filter(matches).sort((a, b) => {
    if (sort === "order") return a.idx - b.idx;
    if (sort === "toplay") return b.mine.toPlay + b.mine.playing - (a.mine.toPlay + a.mine.playing) || a.idx - b.idx;
    if (sort === "deficit") return a.mine.points - a.opp.points - (b.mine.points - b.opp.points) || a.idx - b.idx;
    // closest: undecided games nearest a coin flip first, finished games last
    const fa = a.status === "won" || a.status === "lost" || a.status === "tied" ? 1 : 0;
    const fb = b.status === "won" || b.status === "lost" || b.status === "tied" ? 1 : 0;
    return fa - fb || closeness(a.p) - closeness(b.p) || a.idx - b.idx;
  });

  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const chips: [Filter, string, number][] = [
    ["all", "All", played.length],
    ["close", "Close", counts.close],
    ["losing", "Losing", counts.losing],
    ["winning", "Winning", counts.winning],
    ["final", "Final", counts.won + counts.lost + counts.tied],
    ["upcoming", "Not started", counts.upcoming],
  ];

  // Until the first read of every league finishes, show progress instead of half-filled numbers.
  const loading = !games || Object.keys(data).length === 0;
  return (
    <section className="sec lv">
      <div className="lv-top">
        <div className="lv-title">
          <span className={`lv-dot ${anyLive ? "on" : ""}`} aria-hidden />
          <b>Week {week}</b>
          <span className="lv-sub">
            {anyLive ? "Games in progress" : states ? "No games on right now" : "Checking games…"}
            {updatedAt ? ` · updated ${clock(updatedAt)}` : ""}
            {anyLive ? " · refreshes every 90s" : ""}
          </span>
        </div>
        <button
          type="button"
          className="btn ghost sm"
          disabled={!!progress}
          onClick={() => {
            if (Date.now() - lastRun.current >= MIN_REFRESH_MS) void refresh();
          }}
        >
          {progress ? `Reading ${progress.done}/${progress.total}…` : "↻ Refresh"}
        </button>
      </div>

      {loading ? (
        <p className="hint">{progress ? `Reading your matchups from Sleeper… ${progress.done}/${progress.total}` : "Loading players, projections and games…"}</p>
      ) : (
        <>
          <div className="lv-strip">
            <div className="lv-stat">
              <span>Final</span>
              <b>
                <i className="won">{counts.won}</i>–<i className="lost">{counts.lost}</i>
                {counts.tied ? `–${counts.tied}` : ""}
              </b>
            </div>
            <div className="lv-stat">
              <span>Winning now</span>
              <b className="won">{counts.winning}</b>
            </div>
            <div className="lv-stat">
              <span>Close</span>
              <b className="close">{counts.close}</b>
            </div>
            <div className="lv-stat">
              <span>Losing now</span>
              <b className="lost">{counts.losing}</b>
            </div>
            <div className="lv-stat">
              <span>Expected wins</span>
              <b>
                {expectedWins.toFixed(1)}
                <small> of {played.length}</small>
              </b>
            </div>
            <div className="lv-stat">
              <span>Your players left</span>
              <b>
                {myToPlay + myPlaying}
                <small>{myPlaying ? ` · ${myPlaying} live` : ""}</small>
              </b>
            </div>
          </div>
          <div className="lv-bar" aria-hidden>
            {(["won", "winning", "close", "upcoming", "losing", "lost"] as LiveStatus[]).map((k) =>
              counts[k] ? <span key={k} className={`lv-seg ${k}`} style={{ flexGrow: counts[k] }} title={`${STATUS_LABEL[k]}: ${counts[k]}`} /> : null
            )}
          </div>

          <div className="lv-controls">
            <div className="lv-chips">
              {chips.map(([k, label, n]) => (
                <button key={k} type="button" className={`chip-filter${filter === k ? " on" : ""}`} onClick={() => setFilter(k)} disabled={k !== "all" && n === 0}>
                  {label} <span className="lv-n">{n}</span>
                </button>
              ))}
            </div>
            <div className="lv-right">
              <input className="input lv-q" placeholder="Search league or opponent…" value={q} onChange={(e) => setQ(e.target.value)} />
              <select className="input lv-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
                <option value="closest">Closest first</option>
                <option value="toplay">Most players left</option>
                <option value="deficit">Furthest behind</option>
                <option value="order">Sleeper app order</option>
              </select>
            </div>
          </div>

          <div className="lv-list">
            {shown.length === 0 && <p className="hint" style={{ padding: "14px 0" }}>No leagues match.</p>}
            {shown.map((g) => {
              const isOpen = open.has(g.lg.id);
              const diff = g.mine.points - g.opp.points;
              const done = g.status === "won" || g.status === "lost" || g.status === "tied";
              return (
                <div key={g.lg.id} className={`lv-game ${g.status}${isOpen ? " open" : ""}`}>
                  <button type="button" className="lv-main" onClick={() => toggle(g.lg.id)} aria-expanded={isOpen}>
                    <span className="lv-lg">
                      <b>{g.lg.name}</b>
                      <small>vs {g.oppName}</small>
                    </span>
                    <span className="lv-score">
                      <b className={diff >= 0 ? "lead" : ""}>{pts(g.mine.points)}</b>
                      <i>–</i>
                      <b className={diff < 0 ? "lead" : ""}>{pts(g.opp.points)}</b>
                    </span>
                    <span className="lv-left">
                      {done ? (
                        <span className="lv-final">Final</span>
                      ) : (
                        <>
                          <span title="Your starters still to play / playing now">
                            You {g.mine.toPlay + g.mine.playing}
                            {g.mine.playing ? <em> ({g.mine.playing} live)</em> : null}
                          </span>
                          <span title="Their starters still to play / playing now">
                            Them {g.opp.toPlay + g.opp.playing}
                            {g.opp.playing ? <em> ({g.opp.playing} live)</em> : null}
                          </span>
                        </>
                      )}
                    </span>
                    <span className="lv-proj" title="Points so far + what the starters are still projected to add">
                      {done ? "" : `proj ${(g.mine.points + g.mine.remaining).toFixed(1)} – ${(g.opp.points + g.opp.remaining).toFixed(1)}`}
                    </span>
                    <span className="lv-prob">
                      <span className="lv-track">
                        <span className="lv-fill" style={{ width: pct(g.p) }} />
                      </span>
                      <b>{done ? STATUS_LABEL[g.status] : pct(g.p)}</b>
                    </span>
                    <span className={`lv-tag ${g.status}`}>{STATUS_LABEL[g.status]}</span>
                  </button>
                  {isOpen && <GameDetail g={g} pmap={pmap!} states={states!} />}
                </div>
              );
            })}
          </div>

          {others.length > 0 && (
            <details className="lv-others">
              <summary>
                {others.length} league{others.length === 1 ? "" : "s"} without a live game here
              </summary>
              <ul>
                {others.map((o) => (
                  <li key={o.lg.id}>
                    <b>{o.lg.name}</b> — {o.kind === "error" ? `couldn't read from Sleeper (${o.error})` : o.kind === "none" ? o.note : ""}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="hint lv-foot">
            Scores are Sleeper&rsquo;s live numbers. Win chance is an estimate: points so far plus what each side&rsquo;s starters are still projected to
            score (Sleeper projection, this league&rsquo;s scoring; a game in progress counts only the part left to play), with every score allowed to
            swing about ±20%. Nothing here changes anything on Sleeper.
          </p>
        </>
      )}
    </section>
  );

}

function GameDetail({ g, pmap, states }: { g: Game; pmap: PMap; states: Record<string, GameStateLite> }) {
  const side = (row: Row, label: string, s: LiveSide) => (
    <div className="lv-side">
      <div className="lv-sidehead">
        <b>{label}</b>
        <span>
          {pts(s.points)}
          {s.remaining > 0.05 ? <small> +{s.remaining.toFixed(1)} to come</small> : null}
        </span>
      </div>
      {(row.starters ?? []).map((id, i) => {
        if (!id || id === "0") {
          return (
            <div key={`e${i}`} className="lv-pl empty">
              <span>Empty slot</span>
            </div>
          );
        }
        const p = pmap[id];
        const st = p?.t ? states[p.t] : undefined;
        const live = row.players_points?.[id];
        const status = !st ? "Bye" : st.state === "pre" ? "Not started" : st.state === "in" ? "LIVE" : "Final";
        return (
          <div key={id + i} className={`lv-pl ${st?.state === "in" ? "live" : ""}`}>
            <span className="lv-plname">
              {p ? shortName(p.n) : id}
              <small>
                {p?.p} {p?.t ? `· ${p.t}` : ""}
                {p?.inj ? ` · ${p.inj}` : ""}
              </small>
            </span>
            <span className={`lv-plst ${st?.state === "in" ? "on" : ""}`}>{status}</span>
            <span className="lv-plpts">
              <b>{live != null ? live.toFixed(1) : "–"}</b>
              <small>{g.proj(id).toFixed(1)}</small>
            </span>
          </div>
        );
      })}
    </div>
  );
  return (
    <div className="lv-detail">
      <div className="lv-sides">
        {side(g.myRow, "You", g.mine)}
        {side(g.oppRow, g.oppName, g.opp)}
      </div>
      <div className="lv-actions">
        <Link className="btn ghost sm" href={`/manager/lineup?league=${g.lg.id}`}>
          Open in Set lineups
        </Link>
        <a className="btn ghost sm" href={sleeperMatchupUrl(g.lg.id)} target="_blank" rel="noopener noreferrer">
          Matchup on Sleeper ↗
        </a>
      </div>
    </div>
  );
}
