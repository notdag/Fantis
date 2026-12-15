"use client";

import { setPlayoffOnly, usePlayoffScope } from "@/lib/usePlayoffStatus";

// Site-wide "Playoff leagues only" switch in the top menu (owner, 2026-12-14). Remembered per browser. When on, Set lineups,
// Lineups & weekly planner, Waivers & adds and Empty roster spots only list leagues where you're in or still alive for the
// playoffs. A league whose standings can't be read is kept, never hidden.
export default function PlayoffToggle() {
  const { on, map, loading, progress, error, reload } = usePlayoffScope();
  const total = map?.size ?? 0;
  const kept = map ? [...map.values()].filter((v) => v.state !== "out").length : 0;
  const label = !on
    ? "Playoff leagues only"
    : error
      ? "Playoff filter: error"
      : loading
        ? `Checking standings ${progress.done}/${progress.total || "…"}`
        : `Playoff leagues: ${kept} of ${total}`;
  return (
    <span className="po-tog">
      <button
        type="button"
        className={`cbs-collapse po-btn ${on ? "on" : ""}`}
        aria-pressed={on}
        onClick={() => setPlayoffOnly(!on)}
        title={
          on
            ? "On: only leagues where you're in or still alive for the playoffs are listed in Set lineups, Lineups & planner, Waivers and Empty roster spots. Click to show every league."
            : "Only list leagues where you're in or still alive for the playoffs (live standings from Sleeper). Applies to Set lineups, Lineups & planner, Waivers and Empty roster spots."
        }
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4" />
        </svg>
        {label}
      </button>
      {on && error && (
        <button type="button" className="link" onClick={reload} title={error}>
          Retry
        </button>
      )}
    </span>
  );
}
