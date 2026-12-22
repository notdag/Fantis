"use client";

import { Fragment } from "react";
import { setPlayoffOnly, setPlayoffView, usePlayoffScope, type PlayoffView } from "@/lib/usePlayoffStatus";

// Site-wide "Playoffs only" switch (owner, 2026-12-14: "a button to only filter for playoffs for all features on site, don't
// remove the original, I need to use it next year"). Off = every league, exactly as before. On = every manager page, the
// chat, search and the league switcher only use leagues where you're still in the playoffs (before week 15: in or still in
// contention). Remembered per browser.
const Trophy = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4" />
  </svg>
);

export default function PlayoffToggle({ drawer = false }: { drawer?: boolean }) {
  const { on, data, error, progress, view, counts } = usePlayoffScope();
  const label = !on ? "Playoffs only" : data ? `${view === "bye" ? "Playoff byes" : view === "play" ? "Playoff games" : view === "place" ? placeLabel(data.placeKinds) : view === "title" && data.round && data.round !== "Playoffs" ? `Playoffs · ${data.round}` : "Playoffs only"} · ${counts[view]}${drawer ? ` of ${data.total}` : ""}` : error ? "Playoffs only · error" : `Playoffs only · checking ${progress.done}/${progress.total || "…"}`;
  return (
    <button
      type="button"
      className={`${drawer ? "po-drawer" : "cbs-collapse"} po-btn ${on ? "on" : ""}`}
      aria-pressed={on}
      onClick={() => setPlayoffOnly(!on)}
      title={on ? "On: every page only uses the leagues where you're still in the playoffs. Click to go back to all your leagues." : "Show only the leagues where you're still in the playoffs, on every page. Click again any time to get all your leagues back."}
    >
      <Trophy />
      {label}
    </button>
  );
}

// All / playing this week / on a bye. Shown only in a week where you have byes; applies to every page like the switch.
export function PlayoffViews() {
  const { on, view, counts, data } = usePlayoffScope();
  if (!on || (!counts.bye && !counts.place)) return null;
  const title = data?.round && data.round !== "Playoffs" ? data.round : "Title race";
  const opts: [PlayoffView, string, string][] = counts.bye
    ? [
        ["all", "All playoff leagues", "Every league you're in the playoffs in"],
        ["play", "Playing this week", "Only leagues where you have a playoff game this week"],
        ["bye", "First-round bye", "Only leagues where you have a bye this week (your lineup doesn't count)"],
      ]
    : [
        ["all", "All playoff games", "Every league where you still have a playoff game: the title race and placement games"],
        ["title", title, "Only leagues where you're still alive for the title"],
        ["place", placeLabel(data?.placeKinds), "Only leagues where you're out of the title race but still play for a place (5th after round 1, 3rd after the semis)"],
      ];
  return (
    <div className="po-views" role="group" aria-label="Which playoff leagues">
      {opts.map(([k, label, tip]) => (
        <button key={k} type="button" className={`chip-filter ${view === k ? "on" : ""}`} aria-pressed={view === k} title={tip} onClick={() => setPlayoffView(k)}>
          {label} ({counts[k]})
        </button>
      ))}
    </div>
  );
}

const ord = (n: number) => `${n}${n === 3 ? "rd" : "th"}`;
function placeLabel(kinds: number[] | undefined) {
  if (!kinds || kinds.length === 0) return "Placement game";
  return kinds.length === 1 ? `${ord(kinds[0])}-place game` : `${kinds.map(ord).join(" / ")}-place games`;
}

// Slim reminder under the header where the button itself is out of sight (phones, compact header).
export function PlayoffStrip() {
  const { on, data, counts } = usePlayoffScope();
  if (!on || !data) return null;
  return (
    <div className={`po-note ${counts.bye || counts.place ? "has-views" : ""}`} role="status">
      <Trophy />
      {counts.bye || counts.place ? <PlayoffViews /> : <span>Playoffs only{data.round && data.round !== "Playoffs" ? ` · ${data.round}` : ""} · {data.kept} of {data.total} leagues</span>}
      <button type="button" className="link" onClick={() => setPlayoffOnly(false)}>Show every league</button>
    </div>
  );
}

// Holds a page back until playoff status is known, so a bulk tool never starts on every league while it's still being
// checked, and never falls back to every league by itself if the check fails. Switching the filter remounts the page, so
// nothing half-done (a walkthrough, a selection) carries over to a different set of leagues.
export function PlayoffGate({ skip, children }: { skip: boolean; children: React.ReactNode }) {
  const { on, data, error, progress, reload, view } = usePlayoffScope();
  if (skip || !on || data) return <Fragment key={on && !skip ? `playoffs-${view}` : "all"}>{children}</Fragment>;
  return (
    <section className="sec po-gate" role="status">
      {error ? (
        <>
          <p>Couldn&rsquo;t check which leagues you&rsquo;re in the playoffs in: {error}</p>
          <div className="field" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={reload}>Try again</button>
            <button type="button" className="btn ghost" onClick={() => setPlayoffOnly(false)}>Show every league</button>
          </div>
        </>
      ) : (
        <p>
          <span className="po-spin" aria-hidden /> Checking which leagues you&rsquo;re in the playoffs in… {progress.done}/{progress.total || "…"}
        </p>
      )}
    </section>
  );
}
