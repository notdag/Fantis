"use client";

import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { getState } from "@/lib/sleeper";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { useRosWeeks } from "@/lib/restOfSeason";
import { makeProjector } from "@/lib/customScore";
import { bestLineup, simulateSeason, type FcTeam } from "@/lib/seasonForecast";
import { LeagueQuick } from "./LeagueQuick";

// Playoff odds across every league, sorted by how much THIS week's game moves them — the leagues where a lineup decision
// or a pickup matters most this week come first. Per league: the real remaining schedule (Sleeper), each team's best
// lineup each week from Sleeper's weekly projections scored with that league's own scoring (byes and injuries count as 0
// automatically — Sleeper projects nothing for them), and 2,000 simulated seasons (lib/seasonForecast.ts; ±20% weekly
// swing via lib/winProb.ts). Top `playoff_teams` make it; the top 2 get a bye when 6 make it.

export type PoTeam = FcTeam;
export interface PoLeague {
  id: string;
  name: string;
  group: string | null;
  me: number;
  playoffTeams: number;
  lastRegular: number;
  slots: string[];
  scoring: { scoring_settings: Record<string, number> | null };
  teams: PoTeam[];
}

interface PoResult {
  playoffPct: number;
  byePct: number;
  avgFinish: number;
  expWins: number;
  expLosses: number;
  ifWin: number | null;
  ifLose: number | null;
  winPct: number | null;
  place: number;
}

type Band = "safe" | "likely" | "bubble" | "longshot" | "out";
const BANDS: { key: Band; label: string; test: (p: number) => boolean }[] = [
  { key: "safe", label: "Safe", test: (p) => p >= 0.9 },
  { key: "likely", label: "Likely", test: (p) => p >= 0.65 && p < 0.9 },
  { key: "bubble", label: "Bubble", test: (p) => p >= 0.35 && p < 0.65 },
  { key: "longshot", label: "Long shot", test: (p) => p >= 0.1 && p < 0.35 },
  { key: "out", label: "Out", test: (p) => p < 0.1 },
];
const bandOf = (p: number): Band => BANDS.find((b) => b.test(p))!.key;
type Sort = "swing" | "best" | "worst" | "name";

const SIMS = 2000;
const BATCH = 25;
const pct = (p: number) => `${Math.round(p * 100)}%`;

export default function PlayoffOdds({ leagues: leaguesIn }: { leagues: PoLeague[] }) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap } = usePlayerMap();
  const ros = useRosWeeks();
  const [week, setWeek] = useState<number | null>(null);
  const [schedules, setSchedules] = useState<Record<string, Record<number, [number, number][]>>>({});
  const [schedFailed, setSchedFailed] = useState<string[]>([]);
  const [schedDone, setSchedDone] = useState(0);
  const [results, setResults] = useState<Map<string, PoResult>>(new Map());
  const [simDone, setSimDone] = useState(false);
  const [band, setBand] = useState<Band | "all">("all");
  const [sort, setSort] = useState<Sort>("swing");
  const [q, setQ] = useState("");

  const lastRegular = useMemo(() => leagues.reduce((m, l) => Math.max(m, l.lastRegular), 0), [leagues]);

  // 1) current week, then 2) every league's remaining schedule, in batches (the server caches each for 6h).
  useEffect(() => {
    let alive = true;
    (async () => {
      const st = await getState().catch(() => null);
      const cur = st && st.season_type === "regular" ? Math.max(1, st.week) : null;
      if (!alive) return;
      setWeek(cur);
      if (cur == null || cur > lastRegular) return;
      const ids = leagues.map((l) => l.id);
      const batches: string[][] = [];
      for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));
      let next = 0;
      const worker = async () => {
        while (alive && next < batches.length) {
          const b = batches[next++];
          try {
            const res = await fetch(`/api/manager/schedules?ids=${b.join(",")}&from=${cur}&to=${lastRegular}`);
            const body = (await res.json()) as { schedules?: Record<string, Record<number, [number, number][]>>; failed?: string[] };
            if (!alive) return;
            if (!res.ok || !body.schedules) throw new Error();
            setSchedules((s) => ({ ...s, ...body.schedules }));
            if (body.failed?.length) setSchedFailed((f) => [...f, ...body.failed!]);
          } catch {
            if (alive) setSchedFailed((f) => [...f, ...b]);
          }
          if (alive) setSchedDone((d) => d + b.length);
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    })();
    return () => {
      alive = false;
    };
  }, [leagues, lastRegular]);

  const ready = !!pmap && !!ros && week != null && schedDone >= leagues.length;
  const computing = ready && !simDone;

  // 3) simulate, a few leagues per tick so the page stays responsive.
  useEffect(() => {
    if (!ready || !pmap || !ros || week == null) return;
    let alive = true;
    const projectors = new Map<string, (id: string) => number>();
    const projFor = (scoring: PoLeague["scoring"], w: number) => {
      const key = `${w}|${JSON.stringify(scoring.scoring_settings)}`;
      let P = projectors.get(key);
      if (!P) {
        const raw = ros.byWeek[w];
        P = raw ? makeProjector(raw, raw, scoring) : () => 0;
        projectors.set(key, P);
      }
      return P;
    };
    const pos = (id: string) => pmap[id]?.p;
    const out = new Map<string, PoResult>();
    let i = 0;
    const step = () => {
      if (!alive) return;
      const end = Math.min(leagues.length, i + 8);
      for (; i < end; i++) {
        const lg = leagues[i];
        const sched = schedules[lg.id];
        if (!sched) continue;
        const cache = new Map<string, number>();
        const byId = new Map(lg.teams.map((t) => [t.rosterId, t]));
        const proj = (rid: number, w: number) => {
          const k = `${rid}:${w}`;
          let v = cache.get(k);
          if (v === undefined) {
            const P = projFor(lg.scoring, w);
            v = bestLineup(byId.get(rid)?.players ?? [], lg.slots, P, pos, () => true).points;
            cache.set(k, v);
          }
          return v;
        };
        const sim = simulateSeason({ teams: lg.teams, schedule: sched, proj, playoffTeams: lg.playoffTeams, sims: SIMS, focus: { rosterId: lg.me, week } }).get(lg.me);
        if (!sim) continue;
        const order = [...lg.teams].sort((a, b) => b.wins + b.ties / 2 - (a.wins + a.ties / 2) || b.pf - a.pf);
        out.set(lg.id, {
          playoffPct: sim.playoffPct,
          byePct: sim.byePct,
          avgFinish: sim.avgFinish,
          expWins: sim.expWins,
          expLosses: sim.expLosses,
          ifWin: sim.ifWin ?? null,
          ifLose: sim.ifLose ?? null,
          winPct: sim.focusWinPct ?? null,
          place: order.findIndex((t) => t.rosterId === lg.me) + 1,
        });
      }
      setResults(new Map(out));
      if (i < leagues.length) setTimeout(step, 0);
      else setSimDone(true);
    };
    setTimeout(step, 0);
    return () => {
      alive = false;
    };
  }, [ready, pmap, ros, week, leagues, schedules]);

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return leagues
      .map((l) => ({ l, r: results.get(l.id) }))
      .filter((x): x is { l: PoLeague; r: PoResult } => !!x.r)
      .filter((x) => (band === "all" || bandOf(x.r.playoffPct) === band) && (!t || x.l.name.toLowerCase().includes(t)))
      .sort((a, b) => {
        if (sort === "name") return a.l.name.localeCompare(b.l.name);
        if (sort === "best") return b.r.playoffPct - a.r.playoffPct;
        if (sort === "worst") return a.r.playoffPct - b.r.playoffPct;
        const sa = a.r.ifWin != null && a.r.ifLose != null ? a.r.ifWin - a.r.ifLose : -1;
        const sb = b.r.ifWin != null && b.r.ifLose != null ? b.r.ifWin - b.r.ifLose : -1;
        return sb - sa;
      });
  }, [leagues, results, band, sort, q]);

  const summary = useMemo(() => {
    const all = [...results.values()];
    const counts: Record<Band, number> = { safe: 0, likely: 0, bubble: 0, longshot: 0, out: 0 };
    for (const r of all) counts[bandOf(r.playoffPct)]++;
    const swingy = all.filter((r) => r.ifWin != null && r.ifLose != null && r.ifWin - r.ifLose >= 0.15).length;
    return { counts, expected: all.reduce((s, r) => s + r.playoffPct, 0), swingy, n: all.length };
  }, [results]);

  if (week != null && week > lastRegular) {
    return <section className="sec"><p className="hint">The regular season is over in your leagues — playoff odds only apply before week {lastRegular + 1}.</p></section>;
  }

  const loadingText = !pmap
    ? "Loading players…"
    : schedDone < leagues.length
      ? `Loading schedules from Sleeper… ${schedDone}/${leagues.length}`
      : !ros
        ? "Loading Sleeper's weekly projections…"
        : computing
          ? `Simulating seasons… ${results.size}/${leagues.length - schedFailed.length}`
          : null;

  return (
    <>
      <section className="sec" style={{ paddingBottom: 0 }}>
        <div className="po-strip">
          <div className="po-stat">
            <span>Expected playoff teams</span>
            <b>{summary.n ? summary.expected.toFixed(1) : "—"}</b>
            <small>of {summary.n || leagues.length} leagues</small>
          </div>
          <div className="po-stat">
            <span>Big swing this week</span>
            <b className="amber">{summary.n ? summary.swingy : "—"}</b>
            <small>leagues where this week&rsquo;s game moves your odds 15+ pts</small>
          </div>
          <div className="po-stat po-bands">
            <span>Where you stand</span>
            <div className="po-bandbar" aria-label="Leagues by playoff chance">
              {BANDS.map((b) => (summary.counts[b.key] ? <i key={b.key} className={b.key} style={{ flex: summary.counts[b.key] }} title={`${b.label}: ${summary.counts[b.key]}`} /> : null))}
            </div>
            <small>
              {BANDS.map((b) => `${summary.counts[b.key]} ${b.label.toLowerCase()}`).join(" · ")}
            </small>
          </div>
        </div>
        {loadingText && <p className="hint po-loading"><i className="po-spin" aria-hidden />{loadingText}</p>}
        {schedFailed.length > 0 && !loadingText && (
          <p className="hint" style={{ color: "var(--amber)" }}>Couldn&rsquo;t read the schedule for {schedFailed.length} league{schedFailed.length === 1 ? "" : "s"} from Sleeper — left out rather than guessed. Reload to retry.</p>
        )}
      </section>

      <section className="sec">
        <div className="field" style={{ gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
          <button className={`chip-filter ${band === "all" ? "on" : ""}`} onClick={() => setBand("all")}>All ({summary.n})</button>
          {BANDS.map((b) => (
            <button key={b.key} className={`chip-filter ${band === b.key ? "on" : ""}`} onClick={() => setBand(b.key)} disabled={!summary.counts[b.key]}>
              {b.label} ({summary.counts[b.key]})
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <input className="input" placeholder="Search leagues…" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 200 }} aria-label="Search leagues" />
          <select className="input" value={sort} onChange={(e) => setSort(e.target.value as Sort)} style={{ maxWidth: 210 }} aria-label="Sort">
            <option value="swing">Biggest swing this week</option>
            <option value="best">Best playoff odds</option>
            <option value="worst">Worst playoff odds</option>
            <option value="name">League name</option>
          </select>
        </div>

        <div className="po-table" role="table">
          <div className="po-row po-headrow" role="row">
            <span>League</span>
            <span>Record</span>
            <span>Make playoffs</span>
            <span>Bye</span>
            <span>This week</span>
            <span />
          </div>
          {rows.map(({ l, r }) => {
            const swing = r.ifWin != null && r.ifLose != null ? r.ifWin - r.ifLose : null;
            const me = l.teams.find((t) => t.rosterId === l.me);
            const b = bandOf(r.playoffPct);
            return (
              <div key={l.id} className="po-row" role="row">
                <span className="po-name">
                  <Link href={`/manager/${l.id}/team`}>{l.name}</Link>
                  <small>
                    {ordinal(r.place)} now · proj. finish {ordinal(Math.round(r.avgFinish))} of {l.teams.length}
                  </small>
                </span>
                <span className="po-rec">
                  {me ? `${me.wins}-${me.losses}${me.ties ? `-${me.ties}` : ""}` : "—"}
                  <small>proj. {r.expWins.toFixed(1)}–{r.expLosses.toFixed(1)}</small>
                </span>
                <span className="po-odds">
                  <span className={`po-bar ${b}`} aria-hidden><i style={{ width: `${Math.max(2, r.playoffPct * 100)}%` }} /></span>
                  <b>{pct(r.playoffPct)}</b>
                </span>
                <span className="po-bye">{l.playoffTeams === 6 ? pct(r.byePct) : "—"}</span>
                <span className="po-week">
                  {swing == null ? (
                    <small>no game this week</small>
                  ) : (
                    <>
                      <span className={`po-swing ${swing >= 0.15 ? "big" : ""}`} title="How many points your playoff chance moves between winning and losing this week">{Math.round(swing * 100)} pts</span>
                      <small>
                        {r.winPct != null ? `${pct(r.winPct)} to win · ` : ""}win → <b className="up">{pct(r.ifWin!)}</b> · lose → <b className="down">{pct(r.ifLose!)}</b>
                      </small>
                    </>
                  )}
                </span>
                <span className="po-act"><LeagueQuick leagueId={l.id} /></span>
              </div>
            );
          })}
          {rows.length === 0 && !loadingText && <p className="hint" style={{ padding: "16px 4px" }}>No leagues match.</p>}
        </div>
        <p className="hint" style={{ marginTop: 10 }}>
          How it&rsquo;s worked out: your remaining schedule through week {lastRegular} from Sleeper; each team&rsquo;s best lineup every week from
          Sleeper&rsquo;s weekly projections scored with that league&rsquo;s own settings (byes and injured players count as 0); each game won
          with the projection-based win chance (±20% weekly swing); {SIMS.toLocaleString()} simulated seasons per league. Ties in the
          standings go to points for. This week is simulated from projections too, even games already played. No trades, pickups or new
          injuries are assumed — an estimate, not a promise.
        </p>
      </section>
    </>
  );
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
