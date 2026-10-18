"use client";

// "Check all my lineups" results (Set lineups). One scan over every league's live lineup: who can't play, empty slots,
// bench players who clearly out-project a starter, Questionable starters, starters projected for almost nothing, and
// IR spots holding someone who's healthy or projected to play. Read-only — each league opens on the lineup screen,
// and "Fix these" runs the usual walkthrough (every save is still checked against Sleeper first).
import { useMemo, useState } from "react";
import type { PlayerMap } from "@/lib/types";
import type { FlagKind, LineupFlag } from "@/lib/lineupCheck";
import { LeagueHead, MiniPlayer } from "./WaiverUi";

export interface CheckResult {
  leagueId: string;
  leagueName: string;
  flags: LineupFlag[];
  gain: number;
}

const KINDS: { kind: FlagKind; label: string; hint: string }[] = [
  { kind: "cantPlay", label: "Can't play", hint: "Out / IR / Doubtful / suspended or on bye, still starting" },
  { kind: "empty", label: "Empty slot", hint: "A starting slot with nobody in it" },
  { kind: "upgrade", label: "Better on bench", hint: "A bench player projects 1.5+ more than the starter he'd replace" },
  { kind: "irActive", label: "IR spot check", hint: "Healthy / no longer IR-eligible in an IR spot, or Sleeper projects him to play" },
  { kind: "questionable", label: "Questionable", hint: "Starting and listed Questionable" },
  { kind: "lowProj", label: "Low projection", hint: "Healthy starter projected under 3 — often not expected to play" },
];
const ICON: Record<FlagKind, string> = { cantPlay: "!", empty: "∅", upgrade: "↑", irActive: "IR", questionable: "Q", lowProj: "↓" };
const FIXABLE = new Set<FlagKind>(["cantPlay", "empty", "upgrade"]);

export default function LineupCheck({
  results,
  pmap,
  onOpen,
  onFix,
  onClose,
  busy,
}: {
  results: CheckResult[];
  pmap: PlayerMap | null;
  onOpen: (leagueId: string) => void;
  onFix: (leagueIds: string[]) => void;
  onClose: () => void;
  busy: boolean;
}) {
  const [only, setOnly] = useState<Set<FlagKind>>(new Set());
  const [showAll, setShowAll] = useState(false);

  const counts = useMemo(() => {
    const m = new Map<FlagKind, number>();
    for (const r of results) for (const f of r.flags) m.set(f.kind, (m.get(f.kind) ?? 0) + 1);
    return m;
  }, [results]);
  const shown = useMemo(() => {
    const rows = results
      .map((r) => ({ ...r, flags: only.size ? r.flags.filter((f) => only.has(f.kind)) : r.flags }))
      .filter((r) => r.flags.length > 0);
    const score = (r: CheckResult) => r.flags.reduce((s, f) => s + (f.severity === "high" ? 10 : 1), 0);
    return rows.sort((a, b) => score(b) - score(a) || b.gain - a.gain);
  }, [results, only]);
  const fixIds = shown.filter((r) => r.flags.some((f) => FIXABLE.has(f.kind))).map((r) => r.leagueId);
  const flagged = results.filter((r) => r.flags.length > 0).length;
  const list = showAll ? shown : shown.slice(0, 30);
  const toggle = (k: FlagKind) =>
    setOnly((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className="lc">
      <div className="lc-head">
        <b>
          {flagged === 0
            ? `All ${results.length} lineups look set — nothing to flag`
            : `${flagged} of ${results.length} leagues have something to look at`}
        </b>
        <span className="lc-sub">Live lineups · this week&rsquo;s Sleeper projections, scored with each league&rsquo;s own rules · games that started are skipped</span>
        <span className="lc-sp" />
        {fixIds.length > 0 && (
          <button className="btn sm" disabled={busy} onClick={() => onFix(fixIds)} title="Opens each league in turn with the best-projected lineup suggested — you accept, skip or stop">
            Fix these {fixIds.length} one by one ›
          </button>
        )}
        <button className="btn ghost sm" onClick={onClose}>Close</button>
      </div>
      {flagged > 0 && (
        <div className="lc-kinds" role="group" aria-label="Show only">
          {KINDS.filter((k) => counts.get(k.kind)).map((k) => (
            <button key={k.kind} type="button" className={`lc-kind k-${k.kind}${only.has(k.kind) ? " on" : ""}`} aria-pressed={only.has(k.kind)} title={k.hint} onClick={() => toggle(k.kind)}>
              <i aria-hidden>{ICON[k.kind]}</i>
              {k.label} <b>{counts.get(k.kind)}</b>
            </button>
          ))}
          {only.size > 0 && (
            <button type="button" className="link" onClick={() => setOnly(new Set())}>Show all kinds</button>
          )}
        </div>
      )}
      <div className="lc-list">
        {list.map((r) => (
          <article key={r.leagueId} className="lc-card">
            <div className="lc-lg">
              <LeagueHead
                name={r.leagueName}
                tags={[
                  ...(r.flags.some((f) => f.severity === "high") ? [{ text: `${r.flags.filter((f) => f.severity === "high").length} to fix`, tone: "bad" as const }] : []),
                  ...(r.gain >= 0.5 ? [{ text: `+${r.gain.toFixed(1)} pts available`, tone: "open" as const }] : []),
                ]}
              />
              <button className="btn ghost sm" onClick={() => onOpen(r.leagueId)}>Open lineup ›</button>
            </div>
            <div className="lc-flags">
              {r.flags.map((f, i) => (
                <div key={i} className={`lc-flag ${f.severity} k-${f.kind}`}>
                  <span className="lc-ic" aria-hidden>{ICON[f.kind]}</span>
                  <span className="wpc-slot">{f.slot ?? "IR"}</span>
                  {f.playerId ? (
                    <MiniPlayer id={f.playerId} pmap={pmap} sub={f.pts != null ? `${pmap?.[f.playerId]?.p ?? ""} · proj ${f.pts}` : undefined} />
                  ) : (
                    <MiniPlayer id={null} pmap={pmap} empty="Empty slot" />
                  )}
                  <span className="lc-note">{f.note}</span>
                  {f.otherId ? (
                    <span className="lc-in">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-label="start instead">
                        <path d="M5 12h14M13 6l6 6-6 6" />
                      </svg>
                      <MiniPlayer id={f.otherId} pmap={pmap} sub={f.otherPts != null ? `bench · proj ${f.otherPts}` : "bench"} />
                    </span>
                  ) : (
                    <span />
                  )}
                </div>
              ))}
            </div>
          </article>
        ))}
        {shown.length > list.length && (
          <button className="btn ghost sm lc-more" onClick={() => setShowAll(true)}>Show all {shown.length} leagues</button>
        )}
      </div>
    </div>
  );
}
