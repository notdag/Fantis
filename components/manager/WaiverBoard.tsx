"use client";

import Link from "next/link";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { PlayerMap } from "@/lib/types";
import { getTrendingAdds, playerPhotoUrl } from "@/lib/sleeper";
import { rosFor, useRosWeeks, type Ros } from "@/lib/restOfSeason";
import { buildStartingSlots, eligiblePositions } from "@/lib/rosterSlots";
import type { FaabLeague, WaiverLeague } from "./WaiverAssistant";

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
interface Pick {
  id: string;
  p: string;
  r: Ros;
  up: { gain: number; over: string | null } | null;
  m: number;
}
const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));
const POS_COLOR: Record<string, string> = { QB: "#5FDA9C", RB: "#59B4E8", WR: "#F0808A", TE: "#F0B876" };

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

export default function WaiverBoard({ leagues, faab, pmap }: { leagues: WaiverLeague[]; faab: FaabLeague[]; pmap: PlayerMap | null }) {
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
      const taken = new Set(l.allRosteredPlayers);
      const active = l.players.filter((id) => !l.reserve.includes(id));
      const bench = active.filter((id) => !l.starters.includes(id) && pmap[id]);
      const R = rosFor(ros, settings, [...pool, ...active]);
      // Lineup upgrade: how much a free agent beats the weakest of YOUR starters he could replace (same rest-of-season
      // measure). In a 1-QB league a backup QB can only replace your QB, so he rarely qualifies; in superflex he can.
      const slotCodes = l.rosterPositions ? buildStartingSlots(l.rosterPositions).map((x) => x.code) : [];
      // Same yardstick on both sides: per remaining week (Rest of season / Most added) or this week only (This week).
      const val = (r: Ros | undefined) => (!r ? 0 : sortBy === "week" ? r.thisWeek : r.perWeek);
      const starterPw = slotCodes.map((code, i) => ({ code, pw: val(R.get(l.starters[i])) }));
      const upgradeOf = (p: string, pw: number) => {
        let floor: number | null = null;
        let over: string | null = null;
        slotCodes.forEach((code, i) => {
          if (!eligiblePositions(code).includes(p)) return;
          if (floor === null || starterPw[i].pw < floor) {
            floor = starterPw[i].pw;
            over = l.starters[i] ?? null;
          }
        });
        return floor === null ? null : { gain: pw - floor, over };
      };
      const qbSlots = slotCodes.filter((c) => eligiblePositions(c).includes("QB")).length;
      const cands: Pick[] = [];
      for (const id of pool) {
        if (taken.has(id)) continue;
        const p = pmap[id].p;
        if (pos !== "ALL" && p !== pos) continue;
        const r = R.get(id);
        if (!r || r.total <= 0.5) continue; // no real rest-of-season projection (e.g. out for the season)
        const up = upgradeOf(p, val(r));
        const isUp = !!up && up.gain > 0.05;
        // Real lineup upgrades first; otherwise bench depth — where a backup QB only counts in superflex leagues.
        const qbPenalty = pos === "ALL" && p === "QB" && qbSlots <= 1 ? 1e6 : 0;
        const m =
          sortBy === "trend"
            ? (isUp ? 1e7 : 0) + (trend.get(id) ?? 0) - qbPenalty
            : isUp
              ? 1e7 + up!.gain
              : val(r) - qbPenalty;
        cands.push({ id, p, r, up: isUp ? up : null, m });
      }
      // Top 3 for this league (best first; ties go to the higher rest-of-season number).
      const picks = cands.sort((a, b) => b.m - a.m || b.r.perWeek - a.r.perWeek).slice(0, 3);
      const best = picks[0] ?? null;
      const open = l.rosterSize > 0 ? l.rosterSize - active.length : 0;
      // Suggested drop: your weakest bench player by rest-of-season points (never a starter or someone on IR).
      const drop = open > 0 ? null : [...bench].sort((a, b) => (R.get(a)?.perWeek ?? 0) - (R.get(b)?.perWeek ?? 0))[0] ?? null;
      const dropR = drop ? R.get(drop) : undefined;
      const diff = best ? best.r.perWeek - (dropR?.perWeek ?? 0) : null;
      const f = faabBy.get(l.leagueId);
      return { l, best, picks, drop, dropR, open, diff, faabPct: f ? Math.round((f.remaining / f.budget) * 100) : null };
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
      <div className="wb-table" role="table">
        <div className="wb-tr wb-th" role="row">
          <span>League</span><span>Open</span><span>FAAB</span><span>Top 3 available</span><span>Suggested drop</span><span>Diff</span><span />
        </div>
        {rows
          .slice()
          .sort((a, b) => (b.diff ?? -99) - (a.diff ?? -99))
          .map((r) => (
            <Fragment key={r.l.leagueId}>
              <div className="wb-tr" role="row">
                <span className="wb-lg"><b>{r.l.leagueName}</b></span>
                <span className="num">{r.open > 0 ? r.open : r.open < 0 ? <em className="bad">over {-r.open}</em> : 0}</span>
                <span className={`num ${r.faabPct != null && r.faabPct < 25 ? "warn" : ""}`}>{r.faabPct == null ? "—" : `${r.faabPct}%`}</span>
                <span className="wb-picks">
                  {r.picks.length === 0 && <small>Nobody available</small>}
                  {r.picks.map((pk, i) => (
                    <span key={pk.id} className={`wb-pick ${i === 0 ? "top" : ""}`} style={{ animationDelay: `${i * 50}ms` }}>
                      <em className="wb-rank">{i + 1}</em>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={playerPhotoUrl(pk.id)} alt="" loading="lazy" />
                      <span className="wb-pick-txt">
                        <b>{pmap[pk.id]?.n}</b>
                        <small>
                          <i style={{ color: POS_COLOR[pk.p] }}>{pk.p}</i> {pmap[pk.id]?.t} · {pk.r.perWeek.toFixed(1)}/wk ROS · {pk.r.thisWeek.toFixed(1)} wk {ros.from}
                          {trend.get(pk.id) ? ` · +${fmtK(trend.get(pk.id)!)} adds` : ""}
                          {pmap[pk.id]?.inj ? ` · ${pmap[pk.id]?.inj}` : ""}
                        </small>
                        {pk.up && (
                          <small className="wb-up">
                            starts over {pmap[pk.up.over ?? ""]?.n ?? "an empty slot"} · +{pk.up.gain.toFixed(1)}
                            {sortBy === "week" ? " this week" : "/wk"}
                          </small>
                        )}
                      </span>
                    </span>
                  ))}
                </span>
                <span className="wb-pl">
                  {r.open > 0 ? (
                    <small className="good">Open spot — no drop</small>
                  ) : r.drop ? (
                    <span>
                      <b>{pmap[r.drop]?.n}</b>
                      <small><i style={{ color: POS_COLOR[pmap[r.drop]?.p ?? ""] }}>{pmap[r.drop]?.p}</i> {pmap[r.drop]?.t} · {(r.dropR?.perWeek ?? 0).toFixed(1)}/wk ROS{pmap[r.drop]?.inj ? ` · ${pmap[r.drop]?.inj}` : ""}</small>
                    </span>
                  ) : (
                    <small>No bench player to drop</small>
                  )}
                </span>
                <span className={`num ${r.diff != null && r.diff > 0 ? "good" : "bad"}`}>{r.diff == null ? "—" : `${r.diff > 0 ? "+" : ""}${r.diff.toFixed(1)}`}</span>
                <span className="wb-acts">
                  <Link className="wb-claim" href={`/manager/waiver?leagueId=${r.l.leagueId}`}>Claim</Link>
                  <button className="wb-view" onClick={() => void loadTend(r.l.leagueId)} aria-expanded={open === r.l.leagueId}>Bidding</button>
                </span>
              </div>
              {open === r.l.leagueId && <TendencyRow t={tend[r.l.leagueId]} />}
            </Fragment>
          ))}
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
