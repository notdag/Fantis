"use client";

import { getPairedMatchups } from "@/lib/playoffPairing";
import Link from "next/link";
import { useEffect, useState } from "react";

import type { SleeperMatchupRow } from "@/lib/types";
import { posChipStyle } from "@/lib/players";
import { buildStartingSlots } from "@/lib/rosterSlots";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { PlayerAvatar } from "./Avatar";
import { TableRowSkeleton } from "./DataRow";
import type { PlayerMap } from "@/lib/types";

function Side({
  playerId,
  points,
  projected,
  pmap,
  align,
}: {
  playerId: string | undefined;
  points: number | undefined;
  projected: number | undefined;
  pmap: PlayerMap | null;
  align: "left" | "right";
}) {
  const empty = !playerId || playerId === "0";
  if (empty) {
    return (
      <div style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, justifyContent: align === "left" ? "flex-start" : "flex-end" }}>
        <span className="tname" style={{ color: "var(--red)" }}>Empty slot</span>
      </div>
    );
  }
  const entry = pmap?.[playerId];
  const content = (
    <>
      <PlayerAvatar playerId={playerId} pos={entry?.p} size={26} />
      <div>
        <div className="mgrplayername">{entry?.n ?? playerId}</div>
        {entry?.p && (
          <span className="pos" style={posChipStyle(entry.p)}>
            {entry.p}
          </span>
        )}
      </div>
      <div style={{ minWidth: 42, textAlign: "center" }}>
        <span className="portvalue" style={{ display: "block" }}>{points != null ? points.toFixed(1) : "—"}</span>
        {projected != null && (
          <span className="portmeta" style={{ fontSize: 11 }}>proj {projected.toFixed(1)}</span>
        )}
      </div>
    </>
  );
  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        alignItems: "center",
        gap: 8,
        flexDirection: align === "left" ? "row" : "row-reverse",
        justifyContent: align === "left" ? "flex-start" : "flex-end",
        textAlign: align,
      }}
    >
      {content}
    </div>
  );
}

export default function MatchupDetail({
  leagueId,
  leagueName,
  week,
  myRosterId,
  opponentRosterId,
  myPoints,
  myStarters,
  myStartersPoints,
  myProjPoints,
  myStartersProjPoints,
  opponentTeamName,
  opponentPoints,
  opponentStarters,
  opponentStartersPoints,
  opponentProjPoints,
  opponentStartersProjPoints,
  rosterPositions,
  playoffStart,
  playoffRoundType,
}: {
  leagueId: string;
  leagueName: string;
  week: number;
  myRosterId: number;
  opponentRosterId: number | null;
  myPoints: number;
  myStarters: string[];
  myStartersPoints: number[];
  myProjPoints: number | null;
  myStartersProjPoints: number[];
  opponentTeamName: string | null;
  opponentPoints: number | null;
  opponentStarters: string[];
  opponentStartersPoints: number[];
  opponentProjPoints: number | null;
  opponentStartersProjPoints: number[];
  rosterPositions: string[];
  playoffStart: number;
  playoffRoundType: number;
}) {
  const { pmap, loading: pmapLoading, error: pmapError, retry: retryPmap } = usePlayerMap();

  // The stored row is from the last full sync — right after the week rolls over it can still be empty. Read this week's
  // matchup straight from Sleeper (public, read-only) and use its starters/points; stored projections are kept only for
  // players who are still in the same slot.
  const [live, setLive] = useState<{ me: SleeperMatchupRow; opp: SleeperMatchupRow | null } | null>(null);
  const [liveState, setLiveState] = useState<"loading" | "live" | "stored">("loading");
  useEffect(() => {
    let off = false;
    getPairedMatchups(leagueId, week, { start: playoffStart, roundType: playoffRoundType })
      .then((rows) => {
        if (off) return;
        const all = (rows ?? []) as unknown as SleeperMatchupRow[];
        const me = all.find((r) => r.roster_id === myRosterId);
        if (!me) return setLiveState("stored");
        const opp =
          (me.matchup_id != null ? all.find((r) => r.matchup_id === me.matchup_id && r.roster_id !== myRosterId) : undefined) ??
          (opponentRosterId != null && !(playoffStart && week >= playoffStart) ? all.find((r) => r.roster_id === opponentRosterId) : undefined) ??
          null;
        setLive({ me, opp });
        setLiveState("live");
      })
      .catch(() => !off && setLiveState("stored"));
    return () => {
      off = true;
    };
  }, [leagueId, week, myRosterId, opponentRosterId, playoffStart, playoffRoundType]);
  const keepProj = (stored: string[], proj: number[], now: string[]): (number | undefined)[] => now.map((id, i) => (stored[i] === id ? proj[i] : undefined));
  const ms = live ? live.me.starters ?? [] : myStarters;
  const mine = {
    starters: ms,
    points: live ? live.me.starters_points ?? [] : myStartersPoints,
    proj: live ? keepProj(myStarters, myStartersProjPoints, ms) : myStartersProjPoints,
    total: live ? live.me.points ?? myPoints : myPoints,
  };
  const os = live ? live.opp?.starters ?? [] : opponentStarters;
  const theirs = {
    starters: os,
    points: live?.opp ? live.opp.starters_points ?? [] : opponentStartersPoints,
    proj: live?.opp ? keepProj(opponentStarters, opponentStartersProjPoints, os) : opponentStartersProjPoints,
    total: live ? live.opp?.points ?? null : opponentPoints,
  };

  const slots = buildStartingSlots(rosterPositions);
  const leading = theirs.total != null ? mine.total - theirs.total : null;

  return (
    <>
      <section className="sec" style={{ paddingBottom: 0 }}>
        <div className="mgrhead">
          <div className="mgraccentbar" />
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <h1>Week {week} matchup</h1>
            <span className="portmeta">{liveState === "live" ? "Live from Sleeper" : liveState === "loading" ? "Reading Sleeper…" : "From the last sync"}</span>
            <Link href={`/manager/${leagueId}`} className="link">
              ← {leagueName}
            </Link>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 24, padding: "12px 0 20px" }}>
          <div style={{ textAlign: "center" }}>
            <div className="tname" style={{ fontSize: 15 }}>You</div>
            <div style={{ fontSize: 32, fontWeight: 800, color: leading != null && leading > 0 ? "var(--mint)" : "var(--bone)" }}>
              {mine.total.toFixed(1)}
            </div>
            {myProjPoints != null && (
              <div className="hint" style={{ margin: 0 }}>proj {myProjPoints.toFixed(1)}</div>
            )}
          </div>
          <div className="hint" style={{ margin: 0 }}>vs</div>
          <div style={{ textAlign: "center" }}>
            <div className="tname" style={{ fontSize: 15 }}>{opponentTeamName ?? "Opponent"}</div>
            <div style={{ fontSize: 32, fontWeight: 800, color: leading != null && leading < 0 ? "var(--mint)" : "var(--bone)" }}>
              {theirs.total != null ? theirs.total.toFixed(1) : "—"}
            </div>
            {opponentProjPoints != null && (
              <div className="hint" style={{ margin: 0 }}>proj {opponentProjPoints.toFixed(1)}</div>
            )}
          </div>
        </div>
      </section>

      <section className="sec">
        <div className="sechead">
          <h2 style={{ fontSize: 18 }}>Starters</h2>
          <span className="rt">who started who</span>
        </div>
        {pmapError ? (
          <p className="hint">
            Couldn&rsquo;t load player data.{" "}
            <button type="button" className="link" onClick={retryPmap}>
              Retry
            </button>
          </p>
        ) : (
          <div className="mgrtable">
            {pmapLoading ? (
              <TableRowSkeleton count={slots.length || 3} />
            ) : (
              <>
                {slots.map((slot, i) => (
                  <div className="mgrrow static" key={slot.key}>
                    <Side
                      playerId={mine.starters[i]}
                      points={mine.points[i]}
                      projected={mine.proj[i]}
                      pmap={pmap}
                      align="left"
                    />
                    <span className="portmeta" style={{ minWidth: 44, textAlign: "center" }}>{slot.code}</span>
                    <Side
                      playerId={theirs.starters[i]}
                      points={theirs.points[i]}
                      projected={theirs.proj[i]}
                      pmap={pmap}
                      align="right"
                    />
                  </div>
                ))}
                {slots.length === 0 && <p className="hint" style={{ padding: 16 }}>No roster format synced for this league yet.</p>}
              </>
            )}
          </div>
        )}
        <p className="hint" style={{ marginTop: 10 }}>
          Points shown are real, from Sleeper&rsquo;s own weekly scoring — 0.0 before kickoff, live
          once games start. Proj figures are Sleeper&rsquo;s own weekly projection (the same feed
          used for season trade value elsewhere in the app), not a Fantis-computed estimate.
        </p>
      </section>
    </>
  );
}
