"use client";

import { useMemo, useState, useEffect } from "react";
import { usePlayoffScope, type PlayoffMap } from "@/lib/usePlayoffStatus";
import Link from "next/link";
import { posChipStyle } from "@/lib/players";
import type { Mover } from "@/lib/marketMovers";
import { PlayerAvatar } from "./Avatar";

// Market movers (lib/marketMovers.ts): who's gaining or losing trade value over the last 30 days, weighted by how many
// of your leagues it touches. Fallers you own = sell / hold decisions; risers you own = sell-high candidates; risers
// nobody rosters in your leagues = pickup targets. Values from FantasyCalc (credited below, as their terms require).

type View = "falling" | "rising" | "free";
type Sort = "pct" | "impact" | "leagues";
const POS = ["QB", "RB", "WR", "TE"] as const;
const PAGE = 40;

function ago(iso: string | null, now: number): string {
  if (!iso) return "not loaded yet";
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}
const signed = (n: number, d = 0) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}`;

interface MarketProps {
  owned: Mover[];
  free: Mover[];
  leagueCount: number;
  asOf: string | null;
  formats: number;
}

// The server sends numbers over every league; with the site-wide "Playoffs only" switch on they're recomputed over just
// your playoff leagues before anything is shown.
export default function MarketMovers(props: MarketProps) {
  const { map } = usePlayoffScope();
  const [got, setGot] = useState<{ map: PlayoffMap; data?: MarketProps; error?: string } | null>(null);
  useEffect(() => {
    if (!map) return;
    let live = true;
    const leagueIds = [...map].filter(([, v]) => v.state !== "out").map(([id]) => id);
    fetch("/api/manager/market", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ leagueIds }) })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = (await r.json()) as MarketProps;
        if (live) setGot({ map, data });
      })
      .catch((e) => live && setGot({ map, error: String((e as Error)?.message ?? e) }));
    return () => {
      live = false;
    };
  }, [map]);
  if (!map) return <MarketView {...props} />;
  const cur = got?.map === map ? got : null;
  if (cur?.data) return <MarketView {...cur.data} />;
  return (
    <section className="sec">
      <p className="hint">{cur?.error ? `Couldn't work out the numbers for your playoff leagues (${cur.error}). Reload to try again.` : "Working out the numbers for your playoff leagues…"}</p>
    </section>
  );
}

function MarketView({ owned, free, leagueCount, asOf, formats }: MarketProps) {
  const [view, setView] = useState<View>("falling");
  const [sort, setSort] = useState<Sort>("impact");
  const [pos, setPos] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [now] = useState(() => Date.now());

  const lists = useMemo(
    () => ({
      falling: owned.filter((m) => m.trend < 0),
      rising: owned.filter((m) => m.trend > 0),
      free: free.filter((m) => m.trend > 0),
    }),
    [owned, free]
  );

  const rows = useMemo(() => {
    const base = lists[view].filter((m) => !pos || m.pos === pos);
    const dir = view === "falling" ? 1 : -1; // falling: most negative first
    return [...base].sort((a, b) => {
      if (sort === "pct") return dir * (a.pct - b.pct);
      if (sort === "leagues") return b.leagues - a.leagues || dir * (a.pct - b.pct);
      return dir * (a.impact - b.impact);
    });
  }, [lists, view, pos, sort]);
  const maxPct = useMemo(() => Math.max(0.01, ...rows.map((m) => Math.abs(m.pct))), [rows]);

  const VIEWS: { key: View; label: string; hint: string }[] = [
    { key: "falling", label: `Falling on your teams (${lists.falling.length})`, hint: "Losing value — decide before it drops further: hold, sell, or bench." },
    { key: "rising", label: `Rising on your teams (${lists.rising.length})`, hint: "Gaining value — sell-high candidates, or players to keep starting." },
    { key: "free", label: `Rising & free in your leagues (${lists.free.length})`, hint: "Nobody rosters them in these leagues — waiver targets while they climb." },
  ];

  return (
    <section className="sec mm">
      <div className="mm-tabs" role="tablist">
        {VIEWS.map((v) => (
          <button key={v.key} role="tab" aria-selected={view === v.key} className={`mm-tab ${v.key} ${view === v.key ? "on" : ""}`} onClick={() => { setView(v.key); setLimit(PAGE); }}>
            {v.label}
          </button>
        ))}
      </div>
      <p className="hint" style={{ margin: "8px 0 12px" }}>{VIEWS.find((v) => v.key === view)!.hint}</p>

      <div className="field" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap", alignItems: "center" }}>
        <button className={`chip-filter ${pos === null ? "on" : ""}`} onClick={() => setPos(null)}>All</button>
        {POS.map((p) => (
          <button key={p} className={`chip-filter ${pos === p ? "on" : ""}`} onClick={() => setPos((c) => (c === p ? null : p))}>{p}</button>
        ))}
        <span style={{ flex: 1 }} />
        <select className="input" value={sort} onChange={(e) => setSort(e.target.value as Sort)} style={{ maxWidth: 240 }} aria-label="Sort">
          <option value="impact">{view === "free" ? "Most value across these leagues" : "Biggest effect on your leagues"}</option>
          <option value="pct">Biggest % change</option>
          <option value="leagues">{view === "free" ? "Free in the most leagues" : "In the most of your leagues"}</option>
        </select>
      </div>

      <div className="mm-table">
        <div className="mm-row mm-head">
          <span>Player</span>
          <span>{view === "free" ? "Free in" : "On your teams"}</span>
          <span>Value</span>
          <span>30-day change</span>
        </div>
        {rows.slice(0, limit).map((m) => (
          <div key={m.id} className="mm-row">
            <span className="mm-player">
              <PlayerAvatar playerId={m.id} pos={m.pos} size={30} />
              <span className="mm-name">
                <Link href={`/manager/player?playerId=${m.id}`}>{m.name}</Link>
                <small>
                  <span className="pos" style={posChipStyle(m.pos)}>{m.pos}</span> {m.team ?? "FA"}
                </small>
              </span>
            </span>
            <span className="mm-lg">
              <b>{m.leagues}</b> league{m.leagues === 1 ? "" : "s"}
            </span>
            <span className="mm-val">{Math.round(m.value).toLocaleString()}</span>
            <span className={`mm-chg ${m.trend >= 0 ? "up" : "down"}`}>
              <span className="mm-bar" aria-hidden><i style={{ width: `${Math.max(3, (Math.abs(m.pct) / maxPct) * 100)}%` }} /></span>
              <b>{signed(m.pct * 100)}%</b>
              <small>{signed(m.trend)} pts</small>
            </span>
          </div>
        ))}
        {rows.length === 0 && <p className="hint" style={{ padding: "16px 4px" }}>Nobody here right now.</p>}
      </div>
      {rows.length > limit && (
        <p className="hint" style={{ marginTop: 8 }}>
          {limit} of {rows.length} shown ·{" "}
          <button type="button" className="link" onClick={() => setLimit(rows.length)}>Show all</button>
        </p>
      )}

      <p className="hint" style={{ marginTop: 12 }}>
        Values and 30-day trends from{" "}
        <a className="link" href="https://fantasycalc.com" target="_blank" rel="noreferrer">FantasyCalc</a> (not affiliated), each
        league valued in its nearest FantasyCalc format ({formats} format{formats === 1 ? "" : "s"} across your {leagueCount} leagues).
        Players worth under 250 a month ago are left out so tiny values don&rsquo;t show as huge percentages. Updated{" "}
        <span suppressHydrationWarning>{ago(asOf, now)}</span>; refreshed at most hourly.
      </p>
    </section>
  );
}
