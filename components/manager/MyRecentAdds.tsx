"use client";

// "Which leagues did I add him in?" (owner, 2026-12-09: "i waivered for woody marks in 2 leagues, i forgot which league").
// Reads every in-season league's completed transactions LIVE from Sleeper's public API (this week's leg and the two
// before it, cache-busted) and keeps only adds made by YOUR roster: waiver claims that went through and free-agent
// pickups. Read-only, no database calls, no token needed. On demand (one button / typing a name) because it's
// about 3 calls per league.
import Link from "next/link";
import { useMemo, useState } from "react";
import { getTransactions } from "@/lib/sleeper";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";

export interface AddLeague {
  id: string;
  name: string;
  rosterId: number;
}

interface AddRow {
  leagueId: string;
  leagueName: string;
  playerId: string;
  type: "waiver" | "free_agent";
  bid: number | null;
  at: number;
  droppedId: string | null;
}

const WINDOWS = [3, 7, 14] as const;
const DAY = 86_400_000;

function leagueLabel(name: string) {
  const m = name.match(/#\s?(\d{1,4})/);
  if (!m) return <>{name}</>;
  return (
    <>
      <b className="mra-num">#{m[1]}</b> {name.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
    </>
  );
}

export default function MyRecentAdds({ leagues, week }: { leagues: AddLeague[]; week: number }) {
  const { pmap } = usePlayerMap();
  const [rows, setRows] = useState<AddRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [failed, setFailed] = useState<string[]>([]);
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [scannedAt, setScannedAt] = useState(0);

  const scan = async () => {
    if (busy) return;
    setBusy(true);
    setDone(0);
    const legs = [week, week - 1, week - 2].filter((w) => w >= 1);
    const out: AddRow[] = [];
    const bad: string[] = [];
    let i = 0;
    const worker = async () => {
      while (i < leagues.length) {
        const l = leagues[i++];
        try {
          const all = (await Promise.all(legs.map((w) => getTransactions(l.id, w)))).flat();
          const seen = new Set<string>();
          for (const t of all) {
            if (!t || seen.has(t.transaction_id)) continue;
            seen.add(t.transaction_id);
            if (t.status !== "complete" || (t.type !== "waiver" && t.type !== "free_agent") || !t.adds) continue;
            const myDrop = Object.entries(t.drops ?? {}).find(([, r]) => r === l.rosterId)?.[0] ?? null;
            for (const [pid, rid] of Object.entries(t.adds)) {
              if (rid !== l.rosterId) continue;
              out.push({
                leagueId: l.id,
                leagueName: l.name,
                playerId: pid,
                type: t.type,
                bid: t.type === "waiver" ? (t.settings?.waiver_bid ?? null) : null,
                at: t.status_updated ?? t.created,
                droppedId: myDrop,
              });
            }
          }
        } catch {
          bad.push(l.name);
        }
        setDone((d) => d + 1);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    setScannedAt(Date.now());
    setRows(out.sort((a, b) => b.at - a.at));
    setFailed(bad);
    setBusy(false);
  };

  const nameOf = (id: string) => pmap?.[id]?.n ?? `Player ${id}`;
  const posOf = (id: string) => pmap?.[id]?.p ?? "";

  const inWindow = useMemo(() => {
    if (!rows) return [] as AddRow[];
    const cut = scannedAt - days * DAY;
    return rows.filter((r) => r.at >= cut);
  }, [rows, days, scannedAt]);

  // One entry per added player, most leagues first.
  const players = useMemo(() => {
    const m = new Map<string, AddRow[]>();
    for (const r of inWindow) m.set(r.playerId, [...(m.get(r.playerId) ?? []), r]);
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length || b[1][0].at - a[1][0].at);
  }, [inWindow]);

  const needle = q.trim().toLowerCase();
  const shown = players.filter(([id]) => (picked ? id === picked : !needle || nameOf(id).toLowerCase().includes(needle)));

  const when = (ms: number) =>
    new Date(ms).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" });

  return (
    <section className="sec mra">
      <div className="mra-head">
        <div>
          <h3 className="mra-title">Which leagues did I add him in?</h3>
          <p className="hint mra-sub">
            Your own adds that went through — waiver claims you won and free-agent pickups — read live from Sleeper, not the last sync.
          </p>
        </div>
        <button className="btn sm" disabled={busy || leagues.length === 0} onClick={() => void scan()}>
          {busy ? `Checking ${done}/${leagues.length}…` : rows ? "↻ Check again" : `Check my adds in ${leagues.length} leagues`}
        </button>
      </div>

      <div className="mra-controls">
        <input
          className="input mra-search"
          placeholder="Search a player you added (e.g. Woody Marks)…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setPicked(null);
            if (!rows && !busy && e.target.value.trim().length >= 2) void scan();
          }}
          aria-label="Search a player you added"
        />
        <span className="mra-label">Last</span>
        {WINDOWS.map((d) => (
          <button key={d} className={`chip-filter ${days === d ? "on" : ""}`} aria-pressed={days === d} onClick={() => setDays(d)}>
            {d} days
          </button>
        ))}
        {picked && (
          <button className="chip-filter on" onClick={() => setPicked(null)}>
            {nameOf(picked)} ×
          </button>
        )}
      </div>

      {rows && players.length > 0 && !picked && !needle && (
        <div className="mra-chips" role="group" aria-label="Players you added">
          {players.map(([id, rs]) => (
            <button key={id} type="button" className="mra-chip" onClick={() => setPicked(id)} title={`Show the ${rs.length} league${rs.length === 1 ? "" : "s"} you added ${nameOf(id)} in`}>
              <PlayerAvatar playerId={id} pos={posOf(id)} size={22} />
              {nameOf(id)}
              <b>×{rs.length}</b>
            </button>
          ))}
        </div>
      )}

      {busy && !rows && <p className="hint">Reading your leagues from Sleeper… {done}/{leagues.length}</p>}
      {rows && inWindow.length === 0 && <p className="hint">No adds by you in the last {days} days.</p>}
      {rows && inWindow.length > 0 && shown.length === 0 && (
        <p className="hint">You didn&rsquo;t add anyone matching &ldquo;{q}&rdquo; in the last {days} days. Try a longer window.</p>
      )}

      {shown.map(([id, rs]) => (
        <div key={id} className="mra-player">
          <div className="mra-phead">
            <PlayerAvatar playerId={id} pos={posOf(id)} size={30} />
            <b>{nameOf(id)}</b>
            {posOf(id) && <span className="pos" style={posChipStyle(posOf(id))}>{posOf(id)}</span>}
            <span className="hint">{pmap?.[id]?.t ?? ""}</span>
            <span className="mra-count">
              added in {rs.length} league{rs.length === 1 ? "" : "s"}
            </span>
          </div>
          <ul className="mra-list">
            {rs.map((r) => (
              <li key={`${r.leagueId}:${r.at}`} className="mra-row">
                <span className="mra-league">{leagueLabel(r.leagueName)}</span>
                <span className={`mra-tag ${r.type === "waiver" ? "w" : "fa"}`}>
                  {r.type === "waiver" ? `Waiver${r.bid != null ? ` $${r.bid}` : ""}` : "Free agent"}
                </span>
                {r.droppedId && <span className="mra-drop">dropped {nameOf(r.droppedId)}</span>}
                <span className="mra-when">{when(r.at)} PT</span>
                <Link className="link" href={`/manager/lineup?league=${r.leagueId}&player=${r.playerId}`}>Lineup ›</Link>
                <a className="link" href={`https://sleeper.com/leagues/${r.leagueId}/team`} target="_blank" rel="noopener noreferrer">Sleeper ↗</a>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {failed.length > 0 && (
        <p className="hint" style={{ color: "var(--amber)" }}>
          {failed.length} league{failed.length === 1 ? "" : "s"} couldn&rsquo;t be read and {failed.length === 1 ? "isn't" : "aren't"} included: {failed.slice(0, 6).join(", ")}
          {failed.length > 6 ? "…" : ""}
        </p>
      )}
    </section>
  );
}
