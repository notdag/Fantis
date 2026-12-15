"use client";

// Game day — one checklist for Sunday morning (or any game day): who can't play, the game-time decisions, a pass over
// every lineup, empty roster spots, and waivers. Steps tick themselves off when the data says they're done (nobody
// left who can't play, no open spots); the rest you tick as you go — saved in this browser for the week. Every step
// links straight to the tool that fixes it; nothing on this page changes anything on Sleeper.
import { usePlayoffRows } from "@/lib/usePlayoffStatus";
import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { useLiveRosters } from "@/lib/useLiveRosters";
import { cantPlayStarters, gameTimeDecisions, nextLock, openSpotLeagues, type GameDayLeague } from "@/lib/gameDay";
import { formatCountdown, formatPacific, nextWaiverRun } from "@/lib/waiverSchedule";
import { loadWeekEnv } from "./SleeperLineup";
import { PlayerAvatar } from "./Avatar";

export interface GameDayInput extends GameDayLeague {
  rosterId: number;
  settings: unknown;
}

type StepId = "out" | "gtd" | "lineups" | "spots" | "waivers";

// Ticks for this week, per browser (useSyncExternalStore: no hydration mismatch, no setState-in-effect).
const listeners = new Set<() => void>();
const keyFor = (season: string, week: number) => `fantis_gameday_${season}_${week}`;
let cacheKey = "";
let cacheRaw: string | null = null;
let cacheVal: StepId[] = [];
function readTicks(key: string): StepId[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (key === cacheKey && raw === cacheRaw) return cacheVal;
    cacheKey = key;
    cacheRaw = raw;
    cacheVal = raw ? (JSON.parse(raw) as StepId[]) : [];
    return cacheVal;
  } catch {
    return [];
  }
}
const EMPTY: StepId[] = [];
function useTicks(key: string): [StepId[], (id: StepId) => void] {
  const ticks = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => readTicks(key),
    () => EMPTY
  );
  const toggle = (id: StepId) => {
    const cur = readTicks(key); // latest saved, not this render's copy (two quick clicks must both stick)
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {}
    listeners.forEach((l) => l());
  };
  return [ticks, toggle];
}

export default function GameDay({ leagues: leaguesIn, week, season }: { leagues: GameDayInput[]; week: number; season: string }) {
  const leagues = usePlayoffRows(leaguesIn, "id");
  const { pmap, refresh, refreshing, updatedAt, newsAt } = usePlayerMap();
  const [kick, setKick] = useState<Record<string, string> | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [ticks, toggle] = useTicks(keyFor(season, week));

  useEffect(() => {
    let live = true;
    loadWeekEnv(season, week).then((e) => live && setKick(e.kick)).catch(() => live && setKick({}));
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [season, week]);

  // Your lineups as they are on Sleeper RIGHT NOW (the last sync can be hours old — e.g. a player you already benched in
  // the Sleeper app would still look like a starter). Checks wait for this; a league that can't be read live falls back
  // to the last sync and is counted below.
  const targets = useMemo(() => leagues.map((l) => ({ leagueId: l.id, rosterId: l.rosterId })), [leagues]);
  const liveState = useLiveRosters(targets);
  const liveLeagues = useMemo(
    () =>
      leagues.map((l) => {
        const lv = liveState.live[l.id];
        return lv ? { ...l, starters: lv.starters, players: lv.players, reserve: lv.reserve } : l;
      }),
    [leagues, liveState.live]
  );
  const checking = liveState.loading;
  const nameOf = useMemo(() => new Map(leagues.map((l) => [l.id, l.name])), [leagues]);
  const cant = useMemo(() => (pmap && !checking ? cantPlayStarters(liveLeagues, pmap, week, kick, now) : null), [liveLeagues, pmap, week, kick, now, checking]);
  const gtd = useMemo(() => (pmap && !checking ? gameTimeDecisions(liveLeagues, pmap, kick, now) : null), [liveLeagues, pmap, kick, now, checking]);
  const spots = useMemo(() => (checking ? null : openSpotLeagues(liveLeagues)), [liveLeagues, checking]);
  const lock = nextLock(kick, now);
  const waiver = useMemo(() => {
    let best: { at: Date; n: number } | null = null;
    for (const l of leagues) {
      const r = nextWaiverRun(l.settings, new Date(now));
      if (!r) continue;
      if (!best || r.at.getTime() < best.at.getTime()) best = { at: r.at, n: 1 };
      else if (r.at.getTime() === best.at.getTime()) best.n++;
    }
    return best;
  }, [leagues, now]);

  // Auto-done when the data says so; otherwise your tick.
  const auto: Partial<Record<StepId, boolean>> = {
    out: !!cant && cant.players.length === 0,
    gtd: !!gtd && gtd.length === 0,
    spots: !!spots && spots.length === 0,
  };
  const isDone = (id: StepId) => !!auto[id] || ticks.includes(id);
  const steps: StepId[] = ["out", "gtd", "lineups", "spots", "waivers"];
  const doneCount = steps.filter(isDone).length;
  const pct = doneCount / steps.length;
  const injAge = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 60000)) : null;

  const R = 26;
  const C = 2 * Math.PI * R;

  const stepProps = (id: StepId) => ({ done: isDone(id), auto: !!auto[id], ticked: ticks.includes(id), onToggle: () => toggle(id) });

  return (
    <section className="sec gdy">
      <div className="gdy-hero">
        <svg className="gdy-ring" width="68" height="68" viewBox="0 0 68 68" aria-label={`${doneCount} of ${steps.length} done`}>
          <circle cx="34" cy="34" r={R} className="bg" />
          <circle cx="34" cy="34" r={R} className="fg" strokeDasharray={C} strokeDashoffset={C * (1 - pct)} />
          <text x="34" y="39" textAnchor="middle">{doneCount}/{steps.length}</text>
        </svg>
        <div className="gdy-title">
          <h2>Week {week} game day</h2>
          <p>
            {lock ? (
              <>
                Next lineup lock <b>in {formatCountdown(Date.parse(lock) - now)}</b> · {formatPacific(new Date(lock))}
              </>
            ) : kick ? (
              "No more kickoffs this week"
            ) : (
              "Loading this week's schedule…"
            )}
          </p>
        </div>
        <div className="gdy-inj">
          <span className={`gdy-live ${checking ? "busy" : liveState.failed.length ? "warn" : "ok"}`}>
            {checking
              ? `Reading live lineups ${liveState.done}/${liveState.total}…`
              : liveState.failed.length
                ? `Live from Sleeper · ${liveState.failed.length} league${liveState.failed.length === 1 ? "" : "s"} from last sync`
                : "Live from Sleeper"}
          </span>
          <button type="button" className="gdy-btn ghost" disabled={checking} onClick={liveState.reload}>
            Re-check
          </button>
          <span title="Sleeper's newest injury/news change in this data. Sleeper can take up to ~15 min to publish new statuses.">
            Injury data {injAge == null ? "loading…" : injAge < 1 ? "just updated" : `${injAge} min old`}
            {newsAt ? ` · Sleeper's latest update ${new Date(newsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}
          </span>
          <button type="button" className="gdy-btn ghost" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? "Refreshing…" : "Refresh injuries"}
          </button>
        </div>
      </div>

      <ol className="gdy-steps">
        <Step
          {...stepProps("out")}
          n={1}
          title="Starters who can't play"
          sub={!cant ? (checking ? `Checking your live lineups on Sleeper… ${liveState.done}/${liveState.total}` : "Checking injuries…") : cant.players.length ? `${cant.players.length} player${cant.players.length === 1 ? "" : "s"} · ${cant.leagueIds.size} league${cant.leagueIds.size === 1 ? "" : "s"} — Out, IR, Doubtful or on bye, games not started` : "Nobody Out, IR, Doubtful or on bye in your lineups"}
          cta={cant && cant.players.length > 0 ? <Link className="gdy-btn" href="/manager/lineup?walk=alerts">Fix these {cant.leagueIds.size} ›</Link> : null}
        >
          {cant && cant.players.length > 0 && (
            <div className="gdy-chips">
              {cant.players.slice(0, 12).map((p) => (
                <span key={p.id} className="gdy-chip bad" title={p.leagues.map((id) => nameOf.get(id)).join("\n")}>
                  <PlayerAvatar playerId={p.id} pos={pmap?.[p.id]?.p} size={20} />
                  {pmap?.[p.id]?.n ?? p.id}
                  <em>{p.why}</em>
                  <small>×{p.leagues.length}</small>
                </span>
              ))}
              {cant.players.length > 12 && <span className="gdy-more">+{cant.players.length - 12} more</span>}
            </div>
          )}
        </Step>

        <Step
          {...stepProps("gtd")}
          n={2}
          title="Game-time decisions"
          sub={!gtd ? "Checking your live lineups…" : gtd.length ? `${gtd.length} Questionable starter${gtd.length === 1 ? "" : "s"} — check the news before each kickoff` : "No Questionable starters"}
        >
          {gtd && gtd.length > 0 && (
            <div className="gdy-gtd">
              {gtd.slice(0, 10).map((p) => (
                <Link key={p.id} className="gdy-gtd-row" href={`/manager/lineup?player=${encodeURIComponent(p.id)}&league=${p.leagues[0]}`} title={p.leagues.map((id) => nameOf.get(id)).join("\n")}>
                  <PlayerAvatar playerId={p.id} pos={pmap?.[p.id]?.p} size={24} />
                  <span className="nm">{pmap?.[p.id]?.n ?? p.id}</span>
                  <span className="pos">{pmap?.[p.id]?.p} · {pmap?.[p.id]?.t}</span>
                  <span className="ko">{p.kickoff ? `${formatPacific(new Date(p.kickoff))} · in ${formatCountdown(Date.parse(p.kickoff) - now)}` : "—"}</span>
                  <span className="lg">starting in {p.leagues.length}</span>
                  <span className="go">Review ›</span>
                </Link>
              ))}
            </div>
          )}
        </Step>

        <Step
          {...stepProps("lineups")}
          n={3}
          title="Optimize every lineup"
          sub={`Walk through all ${leagues.length} leagues — Enter accepts, → skips, leagues already set pass by themselves`}
          cta={<Link className="gdy-btn" href="/manager/lineup?walk=all">Start walkthrough ›</Link>}
        />

        <Step
          {...stepProps("spots")}
          n={4}
          title="Fill empty roster spots"
          sub={!spots ? "Checking your live rosters…" : spots.length ? `${spots.reduce((t, s) => t + s.open, 0)} open spot${spots.length === 1 && spots[0].open === 1 ? "" : "s"} in ${spots.length} league${spots.length === 1 ? "" : "s"}` : "Every roster is full"}
          cta={spots && spots.length ? <Link className="gdy-btn" href="/manager/open-spots">Fill spots ›</Link> : null}
        />

        <Step
          {...stepProps("waivers")}
          n={5}
          title="Waivers"
          sub={waiver ? `Next run in ${formatCountdown(waiver.at.getTime() - now)} · ${formatPacific(waiver.at)} · ${waiver.n} league${waiver.n === 1 ? "" : "s"}` : "No waiver schedule in the synced data"}
          cta={<Link className="gdy-btn ghost" href="/manager/waiver">Open waivers ›</Link>}
        />
      </ol>

      {doneCount === steps.length && <div className="gdy-all">✓ All set for week {week}. Good luck.</div>}
      <p className="hint">
        Uses your lineups as they are on Sleeper right now (re-read when you come back to this tab after a few minutes), Sleeper&rsquo;s
        injury list and ESPN kickoff times; games already started are left out. Ticks are saved in this
        browser for this week only.
      </p>
    </section>
  );
}

function Step({
  n,
  title,
  sub,
  children,
  cta,
  done,
  auto,
  ticked,
  onToggle,
}: {
  n: number;
  title: string;
  sub: string;
  children?: React.ReactNode;
  cta?: React.ReactNode;
  done: boolean;
  auto: boolean;
  ticked: boolean;
  onToggle: () => void;
}) {
  return (
    <li className={`gdy-step ${done ? "done" : ""}`} style={{ animationDelay: `${n * 70}ms` }}>
      <span className="gdy-num" aria-hidden>{done ? "✓" : n}</span>
      <div className="gdy-body">
        <div className="gdy-top">
          <div>
            <b>{title}</b>
            <small>{sub}</small>
          </div>
          <div className="gdy-acts">
            {cta}
            {auto ? (
              <span className="gdy-auto">Done automatically</span>
            ) : (
              <button type="button" className={`gdy-tick ${ticked ? "on" : ""}`} onClick={onToggle} aria-pressed={ticked}>
                {ticked ? "✓ Done" : "Mark done"}
              </button>
            )}
          </div>
        </div>
        {children}
      </div>
    </li>
  );
}
