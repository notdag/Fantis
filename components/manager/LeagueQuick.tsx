"use client";

// One-click league shortcuts for list rows: open the league in Sleeper (new tab) and jump to its lineup screen.
// Rows are themselves links, so these are buttons that stop the row's own navigation.
import { useRouter } from "next/navigation";
import { SleeperGlyph, sleeperTeamUrl } from "./SleeperLineup";

export function LeagueQuick({ leagueId, lineup = true }: { leagueId: string; lineup?: boolean }) {
  const router = useRouter();
  const stop = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <span className="lq">
      <button
        type="button"
        className="lq-btn lq-sleeper"
        title="Open this league in Sleeper"
        aria-label="Open this league in Sleeper"
        onClick={(e) => {
          stop(e);
          window.open(sleeperTeamUrl(leagueId), "_blank", "noopener,noreferrer");
        }}
      >
        <SleeperGlyph size={14} />
        <span className="lq-label">Sleeper</span>
      </button>
      {lineup && (
        <button
          type="button"
          className="lq-btn lq-lineup"
          title="Set this league's lineup"
          aria-label="Set this league's lineup"
          onClick={(e) => {
            stop(e);
            router.push(`/manager/lineup?league=${leagueId}`);
          }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
            <path d="M3 4h10M3 8h10M3 12h6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          <span className="lq-label">Lineup</span>
        </button>
      )}
    </span>
  );
}
