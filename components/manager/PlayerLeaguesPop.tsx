"use client";

// Which of your leagues a player is on — used by the Portfolio's player-exposure views.
// `PlayerLeaguesHover` wraps a player icon: hovering (mouse only) previews his leagues, a click is handled by the caller.
// `PlayerLeaguesPanel` is the pinned list (shown in the page flow, not over it) with per-league links and one link that
// opens Set lineups filtered to exactly his leagues (`/manager/lineup?player=<id>`).
import Link from "next/link";
import type { ReactNode } from "react";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";
import { sleeperTeamUrl } from "./SleeperLineup";

export interface PlayerLeagueRef {
  id: string;
  name: string;
  spot?: "starting" | "bench" | "IR";
}

const SPOT_ORDER = { starting: 0, bench: 1, IR: 2 } as const;
export const sortRefs = (refs: PlayerLeagueRef[]) =>
  [...refs].sort((a, b) => (SPOT_ORDER[a.spot ?? "bench"] - SPOT_ORDER[b.spot ?? "bench"]) || a.name.localeCompare(b.name, undefined, { numeric: true }));

function LeagueName({ name }: { name: string }) {
  const m = name.match(/#\s?(\d+)/);
  if (!m) return <b className="plp-ln">{name}</b>;
  return (
    <b className="plp-ln">
      <span className="plp-num">#{m[1]}</span> {name.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
    </b>
  );
}

export function PlayerLeaguesHover({ name, leagues, children }: { name: string; leagues: PlayerLeagueRef[]; children: ReactNode }) {
  const list = sortRefs(leagues);
  const shown = list.slice(0, 10);
  return (
    <span className="plp">
      {children}
      {list.length > 0 && (
        <span className="plp-pop" role="tooltip">
          <span className="plp-pophead">
            <b>{name}</b> · {list.length} league{list.length === 1 ? "" : "s"}
          </span>
          {shown.map((l) => (
            <span key={l.id} className="plp-poprow">
              <LeagueName name={l.name} />
              {l.spot && <span className={`plp-spot ${l.spot}`}>{l.spot === "starting" ? "Starting" : l.spot === "IR" ? "IR" : "Bench"}</span>}
            </span>
          ))}
          {list.length > shown.length && <span className="plp-more">+{list.length - shown.length} more</span>}
          <span className="plp-hint">Click for links to each league</span>
        </span>
      )}
    </span>
  );
}

export function PlayerLeaguesPanel({
  playerId,
  name,
  pos,
  team,
  leagues,
  onClose,
}: {
  playerId: string;
  name: string;
  pos: string;
  team?: string;
  leagues: PlayerLeagueRef[];
  onClose: () => void;
}) {
  const list = sortRefs(leagues);
  const counts = { starting: 0, bench: 0, IR: 0 };
  for (const l of list) if (l.spot) counts[l.spot]++;
  const hasSpots = list.some((l) => l.spot);
  return (
    <div className="plp-panel" role="region" aria-label={`Leagues with ${name}`}>
      <div className="plp-phead">
        <PlayerAvatar playerId={playerId} pos={pos} size={40} />
        <div className="plp-pwho">
          <b>{name}</b>
          <small>
            <span className="pos" style={posChipStyle(pos)}>{pos}</span> {team || "FA"} · on {list.length} of your leagues
            {hasSpots && (
              <>
                {" "}· <span className="plp-c starting">{counts.starting} starting</span> · <span className="plp-c">{counts.bench} bench</span>
                {counts.IR > 0 && <> · <span className="plp-c IR">{counts.IR} IR</span></>}
              </>
            )}
          </small>
        </div>
        <Link className="btn sm" href={`/manager/lineup?player=${playerId}`} title="Set lineups, showing only the leagues he's in">
          Adjust in Set lineups ›
        </Link>
        <button type="button" className="plp-x" onClick={onClose} aria-label="Close">Close ✕</button>
      </div>
      <ul className="plp-list">
        {list.map((l) => (
          <li key={l.id}>
            <LeagueName name={l.name} />
            {l.spot && <span className={`plp-spot ${l.spot}`}>{l.spot === "starting" ? "Starting" : l.spot === "IR" ? "IR" : "Bench"}</span>}
            <Link className="plp-link" href={`/manager/lineup?player=${playerId}&league=${l.id}`} title="Open this league on Set lineups with him highlighted">
              Lineup ›
            </Link>
            <a className="plp-link" href={sleeperTeamUrl(l.id)} target="_blank" rel="noopener noreferrer" title="Open this league in Sleeper">
              Sleeper ↗
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
