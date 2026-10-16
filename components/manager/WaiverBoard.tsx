"use client";

import Link from "next/link";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { PlayerMap } from "@/lib/types";
import { getTrendingAdds } from "@/lib/sleeper";
import { rosFor, useRosWeeks } from "@/lib/restOfSeason";
import { rankFreeAgents } from "@/lib/waiverPicks";
import type { FaabLeague, WaiverLeague } from "./WaiverAssistant";
import { posChipStyle } from "@/lib/players";
import { LeagueHead, PickerCard, PlayerCard, WaiverTag } from "./WaiverUi";
import type { WaiverInfo } from "@/lib/useWaiverStatus";

// What "Claim" hands to the Waiver plan: this league, the player you picked and who you'd drop ("" = no drop).
export interface BoardClaim {
  leagueId: string;
  addId: string;
  dropId: string;
}

// Waiver Command overview (StatChasers-style): for every league, the best player still available, the weakest player
// you'd drop for him, and the difference — plus each league's real bidding tendencies on demand.
//
// "Best available" = most REST-OF-SEASON projected points (Sleeper's weekly projections, this week → week 17, scored with
// that league's own scoring), shown per remaining week. It used to be the season projection per game, which divided by
// the weeks a player still had a projection — so players ruled out for the season (Jaxon Dart, Jayden Reed) kept a high
// number and topped the list. Now byes/injuries count as zero, and long-term statuses (IR, PUP, suspended, NFI) are
// hidden unless you ask for stashes. Sort can switch to this week's projection or Sleeper's 24h most-added.
// Availability is from the last sync; the claim itself happens in Mass add, which re-checks Sleeper live before sending.
const POS = ["ALL", "QB", "RB", "WR", "TE"] as const;
const LONG_OUT = new Set(["IR", "PUP", "Sus", "NA", "DNR"]);
type SortBy = "ros" | "week" | "trend";
const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

interface Tendency {
  budget: number | null;
  claims: number;
  weeks?: number;
  avgPct?: number;
  maxPct?: number;
  perWeek?: number;
  bidders?: number;
  teams: number;
  managers: { name: string; claims: number; avgPct: number; maxPct: number; style: string }[];
}

export default function WaiverBoard({
  leagues,
  faab,
  pmap,
  onClaim,
  waiverOf,
}: {
  waiverOf?: (leagueId: string, playerId: string) => WaiverInfo;
  leagues: WaiverLeague[];
  faab: FaabLeague[];
  pmap: PlayerMap | null;
  onClaim?: (c: BoardClaim) => void;
}) {
  // Your picks per league: which of the three to add, and who to drop ("" = no drop). Default = the suggestion.
  const [sel, setSel] = useState<Record<string, string>>({});
  const [dropSel, setDropSel] = useState<Record<string, string>>({});
  const ros = useRosWeeks();
  const [pos, setPos] = useState<(typeof POS)[number]>("ALL");
  const [sortBy, setSortBy] = useState<SortBy>("ros");
  const [stashes, setStashes] = useState(false);
  const [trend, setTrend] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    let live = true;
    getTrendingAdds(24, 200)
      .then((t) => live && setTrend(new Map(t.map((x) => [x.player_id, x.count]))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const [open, setOpen] = useState<string | null>(null);
  const [tend, setTend] = useState<Record<string, Tendency | "loading" | "error">>({});
  const faabBy = useMemo(() => new Map(faab.map((f) => [f.leagueId, f])), [faab]);

  // Candidate pool: offense, on an NFL team, and (unless you want stashes) not on a long-term status.
  const pool = useMemo(() => {
    if (!pmap || !ros) return null;
    const ids = new Set<string>();
    for (const w of Object.keys(ros.byWeek)) for (const id in ros.byWeek[Number(w)]) ids.add(id);
    const out: string[] = [];
    for (const id of ids) {
      const e = pmap[id];
      if (!e || !e.t || !["QB", "RB", "WR", "TE"].includes(e.p)) continue;
      if (!stashes && e.inj && LONG_OUT.has(e.inj)) continue;
      out.push(id);
    }
    return out;
  }, [pmap, ros, stashes]);

  const rows = useMemo(() => {
    if (!pool || !pmap || !ros) return [];
    return leagues.map((l) => {
      const settings = { scoring_settings: l.scoring ?? undefined };
      const active = l.players.filter((id) => !l.reserve.includes(id));
      const R = rosFor(ros, settings, [...pool, ...active]);
      // Shared with the Waiver plan (lib/waiverPicks.ts) so both always pick the same player.
      const lgIn = { players: l.players, starters: l.starters, reserve: l.reserve, rosterSize: l.rosterSize, rosterPositions: l.rosterPositions, rostered: l.allRosteredPlayers };
      const { picks, open, bench } = rankFreeAgents(lgIn, { pool, posOf: (id) => pmap[id]?.p, R, sortBy, pos, trend });
      // League order always comes from the all-positions ranking, so a position filter keeps the same leagues on top.
      const allBest = pos === "ALL" ? picks[0] : rankFreeAgents(lgIn, { pool, posOf: (id) => pmap[id]?.p, R, sortBy, pos: "ALL", trend, top: 1 }).picks[0];
      const best = picks[0] ?? null;
      // Suggested drop: your weakest bench player by rest-of-season points (never a starter or someone on IR).
      const drop = open > 0 ? null : bench.find((id) => pmap[id]) ?? null;
      const dropR = drop ? R.get(drop) : undefined;
      const diff = best ? best.r.perWeek - (dropR?.perWeek ?? 0) : null;
      const orderKey = allBest ? allBest.r.perWeek - (dropR?.perWeek ?? 0) : -99;
      const f = faabBy.get(l.leagueId);
      return {
        l,
        best,
        picks,
        drop,
        dropR,
        open,
        diff,
        orderKey,
        bench: bench.filter((id) => pmap[id]),
        perWeek: (id: string) => R.get(id)?.perWeek ?? 0,
        faabPct: f ? Math.round((f.remaining / f.budget) * 100) : null,
      };
    });
  }, [leagues, pool, pmap, pos, faabBy, ros, sortBy, trend]);

  const loadTend = async (leagueId: string) => {
    setOpen((o) => (o === leagueId ? null : leagueId));
    if (tend[leagueId]) return;
    setTend((t) => ({ ...t, [leagueId]: "loading" }));
    try {
      const r = await fetch(`/api/manager/waiver-tendency?leagueId=${leagueId}`);
      if (!r.ok) throw new Error();
      const b = (await r.json()) as Tendency;
      setTend((t) => ({ ...t, [leagueId]: b }));
    } catch {
      setTend((t) => ({ ...t, [leagueId]: "error" }));
    }
  };

  const upgrades = rows.filter((r) => r.diff != null && r.diff > 0.5).length;
  const openSpots = rows.reduce((s, r) => s + Math.max(0, r.open), 0);
  const faabAvg = (() => {
    const v = rows.map((r) => r.faabPct).filter((x): x is number => x != null);
    return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null;
  })();
  const mostCommon = (() => {
    const c = new Map<string, number>();
    for (const r of rows) if (r.best) c.set(r.best.id, (c.get(r.best.id) ?? 0) + 1);
    const top = [...c.entries()].sort((a, b) => b[1] - a[1])[0];
    return top ? { id: top[0], n: top[1] } : null;
  })();

  if (!pmap || !ros) return <p className="hint">Loading players and rest-of-season projections…</p>;

  return (
    <section className="sec wb">
      <div className="wb-cards">
        <div><span>Worth a claim</span><b>{upgrades}</b><small>best available beats your weakest bench player by 0.5+ pts per remaining week</small></div>
        <div><span>Open roster spots</span><b>{openSpots}</b><small>across {rows.filter((r) => r.open > 0).length} leagues</small></div>
        <div><span>Avg FAAB remaining</span><b>{faabAvg == null ? "—" : `${faabAvg}%`}</b><small>FAAB leagues only</small></div>
        <div><span>Best available most often</span><b className="sm">{mostCommon ? pmap[mostCommon.id]?.n : "—"}</b><small>{mostCommon ? `top free agent in ${mostCommon.n} leagues` : ""}</small></div>
      </div>
      <div className="wb-bar">
        <span className="portmeta">Position</span>
        {POS.map((p) => (
          <button key={p} className={`chip-filter ${pos === p ? "on" : ""}`} onClick={() => setPos(p)}>{p === "ALL" ? "All" : p}</button>
        ))}
        <span className="portmeta" style={{ marginLeft: 12 }}>Rank by</span>
        {([["ros", "Rest of season"], ["week", `This week (wk ${ros.from})`], ["trend", "Most added (24h)"]] as const).map(([k, label]) => (
          <button key={k} className={`chip-filter ${sortBy === k ? "on" : ""}`} onClick={() => setSortBy(k)}>{label}</button>
        ))}
        <button
          className={`chip-filter ${stashes ? "on" : ""}`}
          onClick={() => setStashes((v) => !v)}
          title="Include players on IR / PUP / suspended / NFI who still have projections later in the season"
        >
          {stashes ? "Including IR stashes" : "IR stashes hidden"}
        </button>
      </div>
      <div className="wpc-list">
        {rows
          .slice()
          .sort((a, b) => b.orderKey - a.orderKey)
          .map((r) => {
            const lid = r.l.leagueId;
            const chosen = r.picks.find((p) => p.id === sel[lid]) ?? r.best;
            const dropId = lid in dropSel ? dropSel[lid] : r.drop ?? "";
            const gain = chosen ? chosen.r.perWeek - (dropId ? r.perWeek(dropId) : 0) : null;
            const canClaim = !!chosen && (r.open > 0 || !!dropId);
            return (
            <Fragment key={lid}>
              <article className="wpc wbc">
                <LeagueHead
                  name={r.l.leagueName}
                  href={`/manager/${r.l.leagueId}/team`}
                  tags={[
                    r.open > 0
                      ? { text: `${r.open} open spot${r.open === 1 ? "" : "s"}`, tone: "open" as const }
                      : r.open < 0
                        ? { text: `${-r.open} over the limit`, tone: "bad" as const }
                        : { text: "Roster full" },
                    ...(r.faabPct != null ? [{ text: `${r.faabPct}% FAAB left`, tone: r.faabPct < 25 ? ("bad" as const) : undefined }] : []),
                  ]}
                />
                <div className="wbc-picks">
                  {r.picks.length === 0 && <p className="wpc-note">Nobody available who beats your roster.</p>}
                  {r.picks.map((pk, i) => (
                    <button
                      key={pk.id}
                      type="button"
                      className={`wbc-pick${chosen?.id === pk.id ? " on" : ""}`}
                      aria-pressed={chosen?.id === pk.id}
                      title={chosen?.id === pk.id ? "Selected to claim" : "Claim this player instead"}
                      onClick={() => setSel((v) => ({ ...v, [lid]: pk.id }))}
                    >
                    <PlayerCard
                      key={pk.id}
                      id={pk.id}
                      pmap={pmap}
                      rank={i + 1}
                      tag={<WaiverTag info={waiverOf?.(lid, pk.id)} />}
                      verb={chosen?.id === pk.id ? (i === 0 ? "Best · claim" : "Claim") : i === 0 ? "Best" : undefined}
                      variant={chosen?.id === pk.id ? "add" : "plain"}
                      pts={sortBy === "week" ? pk.r.thisWeek : pk.r.perWeek}
                      ptsLabel={sortBy === "week" ? `wk ${ros.from}` : "pts/wk"}
                      sub={
                        <>
                          <i className="pos" style={posChipStyle(pk.p)}>{pk.p}</i> {pmap[pk.id]?.t}
                          {pmap[pk.id]?.inj ? <em> {pmap[pk.id]?.inj}</em> : null}
                          {pk.up ? (
                            <span className="wbc-up">
                              {" "}· over {pmap[pk.up.over ?? ""]?.n?.split(" ").slice(-1)[0] ?? "empty"} +{pk.up.gain.toFixed(1)}
                            </span>
                          ) : trend.get(pk.id) ? (
                            <span className="wbc-adds"> · +{fmtK(trend.get(pk.id)!)} adds</span>
                          ) : null}
                        </>
                      }
                    />
                    </button>
                  ))}
                </div>
                <div className="wbc-drop">
                  {r.bench.length === 0 && r.open > 0 ? (
                    <PlayerCard id={null} pmap={pmap} verb="No drop" variant="open" title="Open spot" sub="add without dropping" />
                  ) : r.bench.length === 0 ? (
                    <PlayerCard id={null} pmap={pmap} verb="Drop" variant="need" title="Nobody to drop" sub="no bench player" />
                  ) : (
                    <PickerCard
                      value={dropId}
                      options={[
                        ...(r.open > 0 ? [{ id: "", label: "No drop — use the open spot" }] : []),
                        ...r.bench.map((id) => ({ id, pts: r.perWeek(id) })),
                      ]}
                      onPick={(id) => setDropSel((v) => ({ ...v, [lid]: id }))}
                      pmap={pmap}
                      verb={dropId ? "Drop" : r.open > 0 ? "No drop" : "Drop"}
                      variant={dropId ? "drop" : r.open > 0 ? "open" : "drop"}
                      pts={dropId ? r.perWeek(dropId) : null}
                      emptyTitle={r.open > 0 ? "Open spot" : "Pick who to drop"}
                      emptySub={r.open > 0 ? "add without dropping" : "your bench, weakest first"}
                      hint="Your bench, weakest rest-of-season first"
                    />
                  )}
                </div>
                <div className="wbc-side">
                  <div className={`wpc-gain${gain != null && gain > 0.05 ? " up" : gain != null && gain < -0.05 ? " down" : ""}`}>
                    <b>{gain == null ? "—" : `${gain > 0 ? "+" : gain < 0 ? "−" : ""}${Math.abs(gain).toFixed(1)}`}</b>
                    <small>pts/wk</small>
                  </div>
                  <div className="wbc-acts">
                    {onClaim ? (
                      <button
                        type="button"
                        className="wb-claim"
                        disabled={!canClaim}
                        title={canClaim ? "Open this claim in the Waiver plan (bid, live checks, place)" : "Pick who to drop first"}
                        onClick={() => chosen && onClaim({ leagueId: lid, addId: chosen.id, dropId })}
                      >
                        Claim
                      </button>
                    ) : (
                      <Link className="wb-claim" href={`/manager/waiver?leagueId=${r.l.leagueId}`}>Claim</Link>
                    )}
                    <button className="wb-view" onClick={() => void loadTend(r.l.leagueId)} aria-expanded={open === r.l.leagueId}>Bidding</button>
                  </div>
                </div>
              </article>
              {open === r.l.leagueId && <TendencyRow t={tend[r.l.leagueId]} />}
            </Fragment>
            );
          })}
      </div>
      <p className="hint">
        Best available = the free agent who would most improve your starting lineup — rest-of-season points (Sleeper&rsquo;s weekly
        projections from week {ros.from} through {ros.to}, scored with each league&rsquo;s own scoring, per remaining week; byes and
        injuries count as zero, so a player out for the season drops off) over the weakest starter he could replace. If nobody
        would crack your lineup, it shows the best bench depth instead (a backup QB only counts in superflex leagues). IR / PUP / suspended / NFI players are hidden unless you include stashes. Only players no team
        rosters in that league (as of the last sync). Claim opens Mass add for that league, which re-checks Sleeper live and
        suggests a FAAB bid from the league&rsquo;s own history before anything is sent.
      </p>
    </section>
  );
}

function TendencyRow({ t }: { t: Tendency | "loading" | "error" | undefined }) {
  if (!t || t === "loading") return <div className="wb-tend"><p className="hint">Loading this league&rsquo;s bidding history…</p></div>;
  if (t === "error") return <div className="wb-tend"><p className="hint" style={{ color: "var(--red)" }}>Couldn&rsquo;t load bidding history.</p></div>;
  if (!t.budget) return <div className="wb-tend"><p className="hint">Not a FAAB league — no bids to analyse.</p></div>;
  if (!t.claims) return <div className="wb-tend"><p className="hint">No completed FAAB claims synced for this league yet.</p></div>;
  return (
    <div className="wb-tend">
      <div className="wb-tcards">
        <div className="a"><span>Avg winning bid</span><b>{Math.round(t.avgPct ?? 0)}%</b></div>
        <div className="b"><span>Active bidders</span><b>{t.bidders}/{t.teams}</b></div>
        <div className="c"><span>Claims / week</span><b>{(t.perWeek ?? 0).toFixed(1)}</b></div>
        <div className="d"><span>Highest bid</span><b>{Math.round(t.maxPct ?? 0)}%</b></div>
      </div>
      <div className="wb-mgrs">
        {t.managers.map((m) => (
          <div key={m.name}>
            <span className="nm">{m.name}</span>
            <span className={`st ${m.style.toLowerCase()}`}>{m.style}</span>
            <span>avg {Math.round(m.avgPct)}%</span>
            <span>peak {Math.round(m.maxPct)}%</span>
            <span>{m.claims} claim{m.claims === 1 ? "" : "s"}</span>
          </div>
        ))}
      </div>
      <p className="hint">Bids as % of the ${t.budget} budget, from {t.claims} completed claims over {t.weeks} week{t.weeks === 1 ? "" : "s"}. Style: 25%+ average = aggressive, 8–25% = balanced, under 8% = conservative.</p>
    </div>
  );
}
