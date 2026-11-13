"use client";

// "All league trades" tab on Trades & claims: every completed trade in every
// in-season league you're in — yours and everyone else's — from the synced
// LeagueTransaction table (no Sleeper call). Each trade is shown side by side:
// what each team got. Read-only.

import { useMemo, useState } from "react";
import type { ManagedTransactionPlayer } from "@/lib/manager";
import type { PlayerMap } from "@/lib/types";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";
import { LeagueHead } from "./WaiverUi";
import PendingLeagueTrades, { type PendingLeague } from "./PendingLeagueTrades";

export interface LeagueTrade {
  id: string;
  leagueId: string;
  leagueName: string;
  week: number;
  status: string;
  createdAt: string;
  rosterIds: number[];
  myRosterId: number;
  teams: Record<number, string | null>;
  adds: ManagedTransactionPlayer[];
  drops: ManagedTransactionPlayer[];
}

type Who = "any" | "mine" | "others";
type Sort = "new" | "old" | "big";
const PAGE = 40;

interface Side {
  rosterId: number;
  team: string;
  mine: boolean;
  gets: ManagedTransactionPlayer[];
}

function sidesOf(t: LeagueTrade): Side[] {
  const ids = new Set<number>(t.rosterIds);
  for (const p of t.adds) ids.add(p.rosterId);
  for (const p of t.drops) ids.add(p.rosterId);
  return [...ids]
    .map((r) => ({
      rosterId: r,
      team: t.teams[r] ?? t.adds.find((p) => p.rosterId === r)?.teamName ?? t.drops.find((p) => p.rosterId === r)?.teamName ?? `Team ${r}`,
      mine: r === t.myRosterId,
      gets: t.adds.filter((p) => p.rosterId === r),
    }))
    .sort((a, b) => Number(b.mine) - Number(a.mine));
}

const dateText = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" });

export default function AllLeagueTrades({ trades, pmap, token = null, leagues = [] }: { trades: LeagueTrade[]; pmap: PlayerMap | null; token?: string | null; leagues?: PendingLeague[] }) {
  const [who, setWho] = useState<Who>("any");
  const [week, setWeek] = useState<number | "all">("all");
  const [sort, setSort] = useState<Sort>("new");
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);

  const rows = useMemo(
    () => trades.map((t) => ({ t, sides: sidesOf(t), mine: t.rosterIds.includes(t.myRosterId) })),
    [trades],
  );
  const weeks = useMemo(() => [...new Set(trades.map((t) => t.week))].sort((a, b) => b - a), [trades]);
  const mineCount = rows.filter((r) => r.mine).length;
  const leagueCount = new Set(trades.map((t) => t.leagueId)).size;

  // Most-traded players across the shown period (week filter applies).
  const hot = useMemo(() => {
    const n = new Map<string, { name: string; pos: string | null; count: number }>();
    for (const { t } of rows) {
      if (week !== "all" && t.week !== week) continue;
      for (const p of t.adds) {
        const cur = n.get(p.playerId) ?? { name: p.playerName, pos: p.pos, count: 0 };
        cur.count++;
        n.set(p.playerId, cur);
      }
    }
    return [...n.entries()].filter(([, v]) => v.count >= 2).sort((a, b) => b[1].count - a[1].count).slice(0, 10);
  }, [rows, week]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    const out = rows.filter(({ t, sides, mine }) => {
      if (who === "mine" && !mine) return false;
      if (who === "others" && mine) return false;
      if (week !== "all" && t.week !== week) return false;
      if (!s) return true;
      return (
        t.leagueName.toLowerCase().includes(s) ||
        sides.some((sd) => sd.team.toLowerCase().includes(s)) ||
        t.adds.some((p) => p.playerName.toLowerCase().includes(s))
      );
    });
    out.sort((a, b) =>
      sort === "big"
        ? b.t.adds.length - a.t.adds.length || b.t.createdAt.localeCompare(a.t.createdAt)
        : sort === "old"
          ? a.t.createdAt.localeCompare(b.t.createdAt)
          : b.t.createdAt.localeCompare(a.t.createdAt),
    );
    return out;
  }, [rows, who, week, sort, q]);

  const pick = (fn: () => void) => {
    fn();
    setShown(PAGE);
  };

  return (
    <div className="alt">
      <PendingLeagueTrades leagues={leagues} token={token} pmap={pmap} />
      <h3 className="alt-h">Completed trades</h3>
      {trades.length === 0 ? <p className="hint">No trades synced yet in your in-season leagues.</p> : <>
      <p className="hint" style={{ margin: "0 0 12px" }}>
        Every completed trade in your {leagueCount} league{leagueCount === 1 ? "" : "s"} with one ({trades.length} total, {mineCount} yours),
        from the regular sync. Draft picks and FAAB sent in a trade aren&rsquo;t synced, so a side can show nothing received.
        A week the sync never ran in can be missing.
      </p>

      <div className="alt-controls">
        <div className="alt-seg" role="group" aria-label="Whose trades">
          {(
            [
              ["any", `All (${rows.length})`],
              ["mine", `Mine (${mineCount})`],
              ["others", `Other teams (${rows.length - mineCount})`],
            ] as [Who, string][]
          ).map(([k, label]) => (
            <button key={k} className={who === k ? "on" : ""} onClick={() => pick(() => setWho(k))}>
              {label}
            </button>
          ))}
        </div>
        <select className="input alt-sel" value={week} onChange={(e) => pick(() => setWeek(e.target.value === "all" ? "all" : Number(e.target.value)))}>
          <option value="all">All weeks</option>
          {weeks.map((w) => (
            <option key={w} value={w}>
              Week {w} ({trades.filter((t) => t.week === w).length})
            </option>
          ))}
        </select>
        <select className="input alt-sel" value={sort} onChange={(e) => pick(() => setSort(e.target.value as Sort))}>
          <option value="new">Newest first</option>
          <option value="old">Oldest first</option>
          <option value="big">Most players</option>
        </select>
        <input
          className="input alt-q"
          placeholder="Search player, team or league…"
          value={q}
          onChange={(e) => pick(() => setQ(e.target.value))}
        />
      </div>

      {hot.length > 0 && (
        <div className="alt-hot">
          <span className="alt-hotlabel">Most traded{week === "all" ? "" : ` · week ${week}`}</span>
          {hot.map(([id, v]) => (
            <button key={id} className="alt-hotchip" onClick={() => pick(() => setQ(v.name))} title={`Show trades with ${v.name}`}>
              <PlayerAvatar playerId={id} pos={v.pos ?? pmap?.[id]?.p} size={20} />
              {v.name}
              <b>×{v.count}</b>
            </button>
          ))}
        </div>
      )}

      <p className="portmeta" style={{ margin: "4px 0 10px" }}>
        Showing {Math.min(shown, filtered.length)} of {filtered.length}
        {q && (
          <>
            {" · "}
            <button className="link" onClick={() => pick(() => setQ(""))}>clear search</button>
          </>
        )}
      </p>

      {filtered.length === 0 ? (
        <p className="hint">No trades match.</p>
      ) : (
        <div className="alt-list">
          {filtered.slice(0, shown).map(({ t, sides, mine }) => (
            <article key={t.id} className={`alt-card${mine ? " mine" : ""}`}>
              <header className="alt-head">
                <LeagueHead
                  name={t.leagueName}
                  tags={[
                    { text: `Week ${t.week}` },
                    { text: dateText(t.createdAt) },
                    ...(mine ? [{ text: "Your trade", tone: "pend" as const }] : []),
                    ...(t.status !== "complete" ? [{ text: t.status, tone: "bad" as const }] : []),
                  ]}
                />
                <a
                  className="alt-sleeper"
                  href={`https://sleeper.com/leagues/${t.leagueId}/trade`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Sleeper ↗
                </a>
              </header>
              <div className={`alt-sides n${Math.min(sides.length, 3)}`}>
                {sides.map((sd, i) => (
                  <div key={sd.rosterId} className={`alt-side${sd.mine ? " me" : ""}`}>
                    {i > 0 && <span className="alt-x" aria-hidden>⇄</span>}
                    <div className="alt-team" title={sd.team}>
                      {sd.mine ? "You" : sd.team} <small>get{sd.mine ? "" : "s"}</small>
                    </div>
                    {sd.gets.length === 0 ? (
                      <div className="alt-none">No players (picks or FAAB)</div>
                    ) : (
                      sd.gets.map((p) => (
                        <div key={p.playerId} className="alt-pl">
                          <PlayerAvatar playerId={p.playerId} pos={p.pos ?? pmap?.[p.playerId]?.p} size={28} />
                          <span className="alt-plname">{p.playerName}</span>
                          {p.pos && <span className="pos" style={posChipStyle(p.pos)}>{p.pos}</span>}
                          {pmap?.[p.playerId]?.t && <span className="alt-plteam">{pmap[p.playerId].t}</span>}
                        </div>
                      ))
                    )}
                  </div>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}

      {shown < filtered.length && (
        <button className="btn ghost" style={{ marginTop: 12 }} onClick={() => setShown((n) => n + PAGE * 2)}>
          Show {Math.min(PAGE * 2, filtered.length - shown)} more
        </button>
      )}
      </>}
    </div>
  );
}
