"use client";

// "Where's he available" (owner, 2026-10-24: "a page where it shows what league everyone is available in as long as I key
// in a player — ex: Terrance Ferguson, I can't easily identify which league he's available in").
// Key in a player → every league is checked LIVE on Sleeper (rosters, cache-busted, 8 at a time; no database calls) and
// sorted into: free agent (instant add), on waivers (needs a claim — from Sleeper's public transactions, same rule as the
// waiver tools), on your team, or on another team (which one). A league that can't be read is listed as such, never
// guessed. Read-only: adding goes through Set lineups' + Add player or the chat's planned adds.
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRosters } from "@/lib/sleeper";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { useWaiverStatus } from "@/lib/useWaiverStatus";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";
import { openCommandCenter } from "./FloatingCommandCenter";
import { requestChatPrefill } from "./ccStore";
import { sleeperTeamUrl } from "./SleeperLineup";

export interface AvailLeague {
  id: string;
  name: string;
  rosterId: number;
  bestBall: boolean;
  clearDays: number | null;
  teams: Record<number, string>;
}

type Where =
  | { kind: "free" }
  | { kind: "mine"; spot: "starting" | "bench" | "IR" }
  | { kind: "other"; team: string }
  | { kind: "error" };

const SEARCH_POS = new Set(["QB", "RB", "WR", "TE", "K", "DEF"]);

function LeagueLabel({ name }: { name: string }) {
  const m = name.match(/#\s?(\d+)/);
  if (!m) return <b className="av-ln">{name}</b>;
  return (
    <b className="av-ln">
      <span className="av-num">#{m[1]}</span> {name.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
    </b>
  );
}

export default function PlayerAvailability({ leagues, initialPlayer }: { leagues: AvailLeague[]; initialPlayer: string | null }) {
  const { pmap } = usePlayerMap();
  const [q, setQ] = useState("");
  const [playerId, setPlayerId] = useState<string | null>(initialPlayer);
  const [where, setWhere] = useState<Map<string, Where> | null>(null);
  const [done, setDone] = useState(0);
  const [showBestBall, setShowBestBall] = useState(false);
  const [openTaken, setOpenTaken] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const runId = useRef(0);

  const shownLeagues = useMemo(() => leagues.filter((l) => showBestBall || !l.bestBall), [leagues, showBestBall]);
  const bestBallCount = leagues.filter((l) => l.bestBall).length;
  const clearOf = useMemo(() => new Map(leagues.map((l) => [l.id, l.clearDays])), [leagues]);
  const { statusOf, loading: waiverLoading } = useWaiverStatus(
    useMemo(() => leagues.map((l) => l.id), [leagues]),
    (id) => clearOf.get(id) ?? null
  );

  const check = useCallback(
    async (pid: string) => {
      const my = ++runId.current;
      setWhere(new Map());
      setDone(0);
      const out = new Map<string, Where>();
      let i = 0;
      const worker = async () => {
        while (i < leagues.length) {
          const l = leagues[i++];
          let w: Where = { kind: "error" };
          try {
            const rosters = await getRosters(l.id);
            const owner = rosters.find((r) => (r.players ?? []).includes(pid));
            if (!owner) w = { kind: "free" };
            else if (owner.roster_id === l.rosterId)
              w = { kind: "mine", spot: (owner.reserve ?? []).includes(pid) ? "IR" : (owner.starters ?? []).includes(pid) ? "starting" : "bench" };
            else w = { kind: "other", team: l.teams[owner.roster_id] ?? "another team" };
          } catch {
            /* stays "error" */
          }
          if (runId.current !== my) return;
          out.set(l.id, w);
          setDone((d) => d + 1);
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, leagues.length) }, worker));
      if (runId.current !== my) return;
      setWhere(new Map(out));
      setCheckedAt(Date.now());
    },
    [leagues]
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts the live check for the player in the URL / just picked
    if (playerId) void check(playerId);
  }, [playerId, check]);

  const pick = (id: string) => {
    setQ("");
    setOpenTaken(false);
    setPlayerId(id);
    const u = new URL(window.location.href);
    u.searchParams.set("player", id);
    window.history.replaceState(null, "", u.toString());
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

  const p = playerId ? pmap?.[playerId] : null;
  const rows = useMemo(() => {
    if (!where || !playerId) return null;
    const free: { l: AvailLeague; hours?: number; tag: "fa" | "waiver" | "unknown" }[] = [];
    const mine: { l: AvailLeague; spot: string }[] = [];
    const other: { l: AvailLeague; team: string }[] = [];
    const err: AvailLeague[] = [];
    for (const l of shownLeagues) {
      const w = where.get(l.id);
      if (!w) continue;
      if (w.kind === "free") {
        const s = statusOf(l.id, playerId);
        free.push({ l, tag: s.kind, hours: s.hoursLeft });
      } else if (w.kind === "mine") mine.push({ l, spot: w.spot });
      else if (w.kind === "other") other.push({ l, team: w.team });
      else err.push(l);
    }
    // Free agents (instant add) first, then waivers (soonest to clear first), then "couldn't tell".
    const rank = (x: (typeof free)[number]) => (x.tag === "fa" ? 0 : x.tag === "waiver" ? 1 : 2);
    free.sort((a, b) => rank(a) - rank(b) || (a.hours ?? 0) - (b.hours ?? 0));
    return { free, mine, other, err };
  }, [where, playerId, shownLeagues, statusOf]);

  const checking = !!playerId && (!where || done < leagues.length);
  const faCount = rows?.free.filter((x) => x.tag === "fa").length ?? 0;
  const wvCount = rows?.free.filter((x) => x.tag === "waiver").length ?? 0;

  return (
    <section className="sec av">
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

      {!playerId && <p className="hint">Pick a player and every one of your {leagues.length} leagues is checked live on Sleeper.</p>}

      {playerId && (
        <>
          <div className="av-head">
            <PlayerAvatar playerId={playerId} pos={p?.p} size={44} />
            <div>
              <h2>{p?.n ?? playerId}</h2>
              <span className="portmeta">
                {p?.p && <span className="pos" style={posChipStyle(p.p)}>{p.p}</span>} {p?.t || "no team"}
                {p?.inj ? <em className="av-inj"> · {p.inj}</em> : null}
                {checking ? ` · checking Sleeper… ${done}/${leagues.length}` : checkedAt ? ` · checked live on Sleeper at ${new Date(checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}
              </span>
            </div>
            <div className="av-headbtns">
              <button type="button" className="btn ghost sm" disabled={checking} onClick={() => void check(playerId)}>↻ Check again</button>
              {bestBallCount > 0 && (
                <button type="button" className={`chip-filter ${showBestBall ? "on" : ""}`} onClick={() => setShowBestBall((v) => !v)}>
                  {showBestBall ? "Including best ball" : `Best ball hidden (${bestBallCount})`}
                </button>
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
              {rows.free.length === 0 && !checking ? (
                <p className="hint">He&rsquo;s rostered in every league you checked.</p>
              ) : (
                <ul className="av-list">
                  {rows.free.map(({ l, tag, hours }) => (
                    <li key={l.id}>
                      <LeagueLabel name={l.name} />
                      {tag === "fa" ? (
                        <span className="av-tag fa" title="Not on waivers — he can be added right away">Free agent</span>
                      ) : tag === "waiver" ? (
                        <span className="av-tag wv" title="Dropped recently, so he's on waivers — needs a claim">Waivers · clears ~{hours}h</span>
                      ) : (
                        <span className="av-tag" title="Couldn't read this league's recent drops, so free agent vs waivers is unknown">Free or waivers</span>
                      )}
                      {l.bestBall && <span className="av-tag">best ball</span>}
                      <span className="av-acts">
                        <Link href={`/manager/lineup?league=${l.id}`} className="av-go" title="Open this league on Set lineups — use + Add player there">Add on Set lineups ›</Link>
                        <a href={sleeperTeamUrl(l.id)} target="_blank" rel="noopener noreferrer" className="av-go dim" title="Open this league in Sleeper">Sleeper ↗</a>
                      </span>
                    </li>
                  ))}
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
                    {rows.mine.map(({ l, spot }) => (
                      <li key={l.id}>
                        <LeagueLabel name={l.name} />
                        <span className="av-tag">{spot === "starting" ? "Starting" : spot === "IR" ? "On IR" : "Bench"}</span>
                        <span className="av-acts"><Link href={`/manager/lineup?league=${l.id}&player=${playerId}`} className="av-go dim">Open lineup ›</Link></span>
                      </li>
                    ))}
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
                          <LeagueLabel name={l.name} />
                          <span className="portmeta">{team}</span>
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
        </>
      )}
    </section>
  );
}
