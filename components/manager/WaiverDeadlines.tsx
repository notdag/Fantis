"use client";

import { useEffect, useMemo, useState } from "react";
import { formatCountdown, formatPacific, nextWaiverRun } from "@/lib/waiverSchedule";
import type { Claim } from "@/lib/inbox";
import { SleeperGlyph, sleeperTeamUrl } from "./SleeperLineup";

export interface DeadlineLeague {
  leagueId: string;
  leagueName: string;
  settings: unknown;
}

// "When do my waivers run next, and what's in flight?" — leagues grouped by
// their next real processing time (see lib/waiverSchedule.ts for how the time
// is derived and why it's labelled Pacific), with pending-claim counts once a
// claims scan has run and FAAB left per league. Read-only; nothing here sends.
export default function WaiverDeadlines({
  leagues,
  faabRemaining,
  claimsByLeague,
  claimsScanned,
  scanning,
  canScan,
  onScan,
}: {
  leagues: DeadlineLeague[];
  faabRemaining: Map<string, number>;
  claimsByLeague: Map<string, Claim[]>;
  claimsScanned: boolean;
  scanning: boolean;
  canScan: boolean;
  onScan: () => void;
}) {
  // Re-render once a minute so the countdowns stay honest.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const [openKey, setOpenKey] = useState<string | null>(null);
  // Collapsed to one line by default so the waiver tools below start near the top of the page (owner, 2026-10).
  const [expanded, setExpanded] = useState(false);
  // Compact line: which group's league list is shown under it (the soonest run, or the run most leagues share).
  const [peek, setPeek] = useState<"next" | "big" | null>(null);

  const { groups, unknown } = useMemo(() => {
    const map = new Map<number, { at: Date; approximate: boolean; leagues: DeadlineLeague[] }>();
    let unknown = 0;
    for (const l of leagues) {
      const run = nextWaiverRun(l.settings, new Date(now));
      if (!run) {
        unknown++;
        continue;
      }
      // Bucket to the minute; approximate (daily) leagues get their own bucket
      // so an exact weekly run is never presented as if it were a guess.
      const key = run.at.getTime() + (run.approximate ? 1 : 0);
      const g = map.get(key) ?? { at: run.at, approximate: run.approximate, leagues: [] };
      g.leagues.push(l);
      map.set(key, g);
    }
    return { groups: [...map.values()].sort((a, b) => a.at.getTime() - b.at.getTime()), unknown };
  }, [leagues, now]);

  if (leagues.length === 0) return null;

  const WEEK_MS = 7 * 24 * 3600_000;

  // One row per league: name (#number first), pending claims once scanned, FAAB left, Sleeper link. Leagues with claims first.
  const leagueRows = (ls: DeadlineLeague[], focusable: boolean) =>
    [...ls]
      .sort(
        (a, b) =>
          (claimsByLeague.get(b.leagueId)?.length ?? 0) - (claimsByLeague.get(a.leagueId)?.length ?? 0) ||
          a.leagueName.localeCompare(b.leagueName, undefined, { numeric: true })
      )
      .map((l) => {
        const n = claimsByLeague.get(l.leagueId)?.length ?? 0;
        const left = faabRemaining.get(l.leagueId);
        const m = l.leagueName.match(/#\s?(\d+)/);
        return (
          <div key={l.leagueId} className="wd-lg">
            <span className="wd-lgname">
              {m ? (
                <>
                  <b className="wd-num">#{m[1]}</b> {l.leagueName.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
                </>
              ) : (
                l.leagueName
              )}
            </span>
            {claimsScanned && <span className={`wd-pill ${n ? "ok" : "ghost"}`}>{n ? `${n} pending` : "no claim"}</span>}
            {typeof left === "number" && <span className={`wd-pill ${left < 20 ? "warn" : "ghost"}`}>${left} left</span>}
            <a className="ld-out" href={sleeperTeamUrl(l.leagueId)} target="_blank" rel="noreferrer" title="Open in Sleeper" tabIndex={focusable ? 0 : -1}>
              <SleeperGlyph size={13} />
            </a>
          </div>
        );
      });

  return (
    <section className="sec wd" style={{ paddingBottom: 0 }}>
      <div className={`wd-head ${expanded ? "" : "wd-head-compact"}`}>
        {!expanded ? (
          <div className="wd-line">
            <h2>Next waiver run</h2>
            {groups[0] ? (
              (() => {
                const g = groups[0];
                const ms = g.at.getTime() - now;
                const tone = ms < 3 * 3600_000 ? "urgent" : ms < 24 * 3600_000 ? "soon" : "later";
                return (
                  <span className={`wd-next ${tone}`}>
                    {tone === "urgent" && <i className="wd-live" aria-hidden />}
                    <b>in {formatCountdown(ms)}</b> · {g.approximate ? "earliest " : ""}{formatPacific(g.at)} ·{" "}
                    <button type="button" className={`wd-peek${peek === "next" ? " on" : ""}`} aria-expanded={peek === "next"} onClick={() => setPeek((p) => (p === "next" ? null : "next"))} title="Show which leagues">
                      {g.leagues.length} league{g.leagues.length === 1 ? "" : "s"} {peek === "next" ? "▴" : "▾"}
                    </button>
                    {(() => {
                      // The run most of your leagues share, when it is not the soonest one (e.g. 197 leagues on Wednesday).
                      const big = groups.reduce((m, x) => (x.leagues.length > m.leagues.length ? x : m), groups[0]);
                      return big !== g ? (
                        <span className="wd-big">
                          {" "}· most leagues: <b>{formatPacific(big.at)}</b>{" "}
                          <button type="button" className={`wd-peek${peek === "big" ? " on" : ""}`} aria-expanded={peek === "big"} onClick={() => setPeek((p) => (p === "big" ? null : "big"))} title="Show which leagues">
                            ({big.leagues.length}) {peek === "big" ? "▴" : "▾"}
                          </button>
                        </span>
                      ) : null;
                    })()}
                    {groups.length > 1 ? ` · +${groups.length - 1} more time${groups.length - 1 === 1 ? "" : "s"}` : ""}
                  </span>
                );
              })()
            ) : (
              <span className="wd-next later">no waiver schedule in the synced data</span>
            )}
          </div>
        ) : (
        <div>
          <h2>Next waiver runs</h2>
          <p className="wd-sub">
            When Sleeper next processes claims, grouped by time — place or change claims <b>before</b> the time shown. Times are
            Pacific (inferred from when your leagues&rsquo; real claims were processed; Sleeper doesn&rsquo;t document it).
          </p>
        </div>
        )}
        {expanded && <span className="wd-count">{leagues.length} leagues</span>}
        {groups.length > 0 && (
          <button type="button" className="wd-more" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide ▴" : "Show all ▾"}
          </button>
        )}
        {!claimsScanned && (
          <button type="button" className="wd-scan" disabled={scanning || !canScan} onClick={onScan} title={canScan ? "Read your pending claims from Sleeper" : "Connect Sleeper access first"}>
            {scanning ? <i className="wd-spin" aria-hidden /> : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
                <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3" />
              </svg>
            )}
            {scanning ? "Scanning claims…" : "Scan pending claims"}
          </button>
        )}
      </div>

      {!expanded && peek && groups[0] && (() => {
        const g = peek === "next" ? groups[0] : groups.reduce((m, x) => (x.leagues.length > m.leagues.length ? x : m), groups[0]);
        return (
          <div className="wd-peeklist">
            <div className="wd-peekhead">
              <b>{g.leagues.length} league{g.leagues.length === 1 ? "" : "s"}</b> process {g.approximate ? "at the earliest " : ""}{formatPacific(g.at)}
              {g.approximate && <span className="wd-pill ghost" title="Daily waivers — the time shown is the earliest possible run">daily</span>}
              <button type="button" className="wd-peekx" onClick={() => setPeek(null)}>Close ✕</button>
            </div>
            <div className="wd-body-in">{leagueRows(g.leagues, true)}</div>
          </div>
        );
      })()}

      {expanded && (
      <div className="wd-list">
        {groups.slice(0, 4).map((g, gi) => {
          const key = String(g.at.getTime()) + (g.approximate ? "a" : "");
          const ms = g.at.getTime() - now;
          const tone = ms < 3 * 3600_000 ? "urgent" : ms < 24 * 3600_000 ? "soon" : "later";
          const withClaims = g.leagues.filter((l) => (claimsByLeague.get(l.leagueId)?.length ?? 0) > 0);
          const faabLow = g.leagues
            .map((l) => ({ l, left: faabRemaining.get(l.leagueId) }))
            .filter((x): x is { l: DeadlineLeague; left: number } => typeof x.left === "number")
            .sort((a, b) => a.left - b.left);
          const open = openKey === key;
          // How close the run is, on a one-week scale (full bar = happening now).
          const closeness = Math.max(0.03, Math.min(1, 1 - ms / WEEK_MS));
          return (
            <div key={key} className={`wd-card ${tone} ${open ? "open" : ""}`} style={{ animationDelay: `${gi * 60}ms` }}>
              <div className="wd-row">
                <div className="wd-when">
                  <span className="wd-cd">
                    {tone === "urgent" && <i className="wd-live" aria-hidden />}in {formatCountdown(ms)}
                  </span>
                  <span className="wd-time">
                    {g.approximate ? "earliest " : ""}
                    {formatPacific(g.at)}
                  </span>
                </div>
                <div className="wd-meta">
                  <span className="wd-pill">{g.leagues.length} league{g.leagues.length === 1 ? "" : "s"}</span>
                  {g.approximate && <span className="wd-pill ghost" title="Daily waivers — may also run on other days">daily</span>}
                  {claimsScanned && (
                    <span className={`wd-pill ${withClaims.length ? "ok" : "ghost"}`}>
                      {withClaims.length} with a claim · {g.leagues.length - withClaims.length} without
                    </span>
                  )}
                </div>
                <button type="button" className="wd-toggle" aria-expanded={open} onClick={() => setOpenKey(open ? null : key)}>
                  {open ? "Hide" : "Leagues"}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" aria-hidden>
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
              </div>
              <span className="wd-bar" aria-hidden>
                <i style={{ width: `${Math.round(closeness * 100)}%` }} />
              </span>
              {faabLow.length > 0 && (
                <div className="wd-faab">
                  <span>Lowest FAAB</span>
                  {faabLow.slice(0, 3).map((x) => (
                    <span key={x.l.leagueId} className={`wd-chip ${x.left < 20 ? "low" : ""}`} title={x.l.leagueName}>
                      <b>${x.left}</b> {x.l.leagueName}
                    </span>
                  ))}
                </div>
              )}
              <div className="wd-body" aria-hidden={!open}>
                <div className="wd-body-in">
                  {leagueRows(g.leagues, open)}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      )}
      {expanded && groups.length > 4 && <p className="hint">+{groups.length - 4} later run time{groups.length - 4 === 1 ? "" : "s"} not shown.</p>}
      {unknown > 0 && (
        <p className="hint">
          {unknown} league{unknown === 1 ? "" : "s"} have no waiver schedule in the synced data — run a sync to refresh them.
        </p>
      )}
    </section>
  );
}
