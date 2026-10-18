"use client";

// "Check all my lineups" results (Set lineups): a quick list of leagues where someone NOT starting — on the bench or in an
// IR spot — projects more than a starter he could actually replace (positions respected; see lib/lineupCheck.ts).
// Read-only: each league opens on the lineup screen, and "Fix these" runs the usual walkthrough (saves still checked
// against Sleeper first).
import { useMemo, useState } from "react";
import type { PlayerMap } from "@/lib/types";
import type { FlagKind, LineupFlag } from "@/lib/lineupCheck";
import { LeagueHead, MiniPlayer } from "./WaiverUi";

export interface CheckResult {
  leagueId: string;
  leagueName: string;
  flags: LineupFlag[];
}

const KINDS: { kind: FlagKind; label: string; hint: string }[] = [
  { kind: "bench", label: "Bench player projects more", hint: "Someone on your bench projects 1.5+ more than a starter he could replace" },
  { kind: "ir", label: "IR player projects more", hint: "Someone in an IR spot projects 1.5+ more than a starter he could replace — activate him to start him" },
];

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
  const [only, setOnly] = useState<FlagKind | null>(null);
  const counts = useMemo(() => {
    const m = new Map<FlagKind, number>();
    for (const r of results) for (const k of new Set(r.flags.map((f) => f.kind))) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  }, [results]);
  const shown = useMemo(
    () =>
      results
        .map((r) => ({ ...r, flags: only ? r.flags.filter((f) => f.kind === only) : r.flags }))
        .filter((r) => r.flags.length > 0)
        .sort((a, b) => Math.max(...b.flags.map((f) => f.gain)) - Math.max(...a.flags.map((f) => f.gain))),
    [results, only]
  );
  const flagged = results.filter((r) => r.flags.length > 0).length;
  const benchIds = shown.filter((r) => r.flags.some((f) => f.kind === "bench")).map((r) => r.leagueId);
  const name = (id: string) => pmap?.[id]?.n ?? id;

  return (
    <div className="lc">
      <div className="lc-head">
        <b>{flagged === 0 ? `All ${results.length} lineups look right — nobody sitting projects more than a starter` : `${flagged} of ${results.length} leagues worth a quick look`}</b>
        <span className="lc-sub">Someone not starting projects 1.5+ more than a starter he could replace · positions respected · games that started left out</span>
        <span className="lc-sp" />
        {benchIds.length > 0 && (
          <button className="btn sm" disabled={busy} onClick={() => onFix(benchIds)} title="Opens each league in turn with the best-projected lineup suggested — you accept, skip or stop">
            Fix these {benchIds.length} one by one ›
          </button>
        )}
        <button className="btn ghost sm" onClick={onClose}>Close</button>
      </div>
      {flagged > 0 && counts.size > 1 && (
        <div className="lc-kinds" role="group" aria-label="Show only">
          {KINDS.filter((k) => counts.get(k.kind)).map((k) => (
            <button key={k.kind} type="button" className={`lc-kind k-${k.kind}${only === k.kind ? " on" : ""}`} aria-pressed={only === k.kind} title={k.hint} onClick={() => setOnly((o) => (o === k.kind ? null : k.kind))}>
              {k.label} <b>{counts.get(k.kind)}</b>
            </button>
          ))}
        </div>
      )}
      {shown.length > 0 && (
        <div className="lc-list">
          {shown.map((r) => (
            <article key={r.leagueId} className="lc-card">
              <div className="lc-lg">
                <LeagueHead name={r.leagueName} />
                <button className="btn ghost sm" onClick={() => onOpen(r.leagueId)}>Open lineup ›</button>
              </div>
              <div className="lc-flags">
                {r.flags.map((f, i) => (
                  <div key={i} className={`lc-flag k-${f.kind}`}>
                    <span className={`lc-tag k-${f.kind}`}>{f.kind === "ir" ? "On IR" : "Bench"}</span>
                    <MiniPlayer id={f.inId} pmap={pmap} sub={`${pmap?.[f.inId]?.p ?? ""} · proj ${f.inPts}${f.inSlot ? ` · to ${f.inSlot.replace("SUPER_FLEX", "SF")}` : ""}`} />
                    <span className="lc-over" title={f.shift ? "Other starters slide over to make room — the lineup gains exactly this much" : undefined}>
                      {f.shift && f.slideId && f.slideId !== "0" ? `starts instead of · ${pmap?.[f.slideId]?.n?.split(" ").slice(-1)[0] ?? "a starter"} moves to ${f.outSlot?.replace("SUPER_FLEX", "SF")}` : f.shift ? "starts instead of · others slide" : "starts instead of"}
                    </span>
                    {f.outId ? (
                      <MiniPlayer id={f.outId} pmap={pmap} sub={`${pmap?.[f.outId]?.p ?? ""} · ${f.outNote ?? `proj ${f.outPts}`} · ${f.outSlot ? `from ${f.outSlot.replace("SUPER_FLEX", "SF")}` : "starting"}`} />
                    ) : (
                      <MiniPlayer id={null} pmap={pmap} empty="Empty slot" />
                    )}
                    <span className="lc-gain" title={`Start ${name(f.inId)}${f.kind === "ir" ? " (activate him from IR first)" : ""}`}>+{f.gain}</span>
                  </div>
                ))}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
