"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getWeekGameStates } from "@/lib/espnGames";
import { buildIrPlan, irAllowed, irSlots, type IrRow, type PlanLeague } from "@/lib/bulkPlan";
import { errorMessage, bulkResultTone, type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { preflightRosters, fetchLiveLeague } from "@/lib/liveRosters";
import { runBulkOps, opsSummaryExtra } from "@/lib/bulkOps";
import { addDropFreeAgent, moveToIR, reserveFirst, setStarters, swapIR } from "@/lib/sleeperWrite";
import { posChipStyle } from "@/lib/players";
import type { PlayerMap } from "@/lib/types";
import type { PlayerPrefs } from "@/lib/playerPrefs";
import type { LineupLeague } from "./LineupManager";
import { PlayerAvatar } from "./Avatar";
import { StatCard, StatCardGrid } from "./StatCard";
import { CardCheck, LeagueHead, PickerCard, PlayerCard, SwapArrow } from "./WaiverUi";
import { BulkConfirm, StatusCell } from "./BulkConfirm";
import { useRefreshLeagues } from "./useRefreshLeagues";
import { useDropRank } from "./useDropRank";


function nameOf(pmap: PlayerMap | null, id: string | null): string {
  if (!id) return "—";
  return pmap?.[id]?.n ?? id;
}

export default function BulkIR({
  leagues,
  pmap,
  token,
  currentWeek,
  prefs,
  season,
}: {
  leagues: LineupLeague[];
  pmap: PlayerMap | null;
  token: string | null;
  currentWeek: number;
  prefs: PlayerPrefs;
  season?: string;
}) {
  const rank = useDropRank(pmap);
  const isPriority = useCallback((id: string) => prefs.priority.includes(id), [prefs.priority]);

  const planLeagues = useMemo<PlanLeague[]>(
    () =>
      leagues
        .filter((l) => l.roster)
        .map((l) => ({
          leagueId: l.league.id,
          leagueName: l.league.name,
          rosterId: l.roster!.rosterId,
          settings: l.league.settings,
          starters: l.roster!.starters,
          players: l.roster!.players,
          reserve: l.roster!.reserve,
          faabUsed: l.roster!.faabUsed,
        })),
    [leagues]
  );

  // Teams whose game this week has kicked off (ESPN). Sleeper locks those players for the week, so an IR move for them
  // would just be refused — they're left out of the plan (before it's built, so their IR spot goes to the next player)
  // and counted below. Re-read every 2 minutes; if ESPN can't be reached nothing is left out.
  const [started, setStarted] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!season || !currentWeek) return;
    let live = true;
    const load = () =>
      getWeekGameStates(season, currentWeek)
        .then((st) => live && setStarted(new Set(Object.entries(st).filter(([, s]) => s.state !== "pre").map(([t]) => t))))
        .catch(() => {});
    void load();
    const t = setInterval(load, 120_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [season, currentWeek]);
  const hasStarted = useCallback((id: string) => { const t = pmap?.[id]?.t; return !!t && started.has(t); }, [pmap, started]);
  const baseInjuryOf = useCallback((id: string) => (hasStarted(id) ? null : pmap?.[id]?.inj ?? null), [pmap, hasStarted]);
  const lockedOut = useMemo(() => {
    const all = buildIrPlan(planLeagues, (id) => pmap?.[id]?.inj ?? null, rank, isPriority, prefs.irRelease);
    return all.filter((r) => hasStarted(r.playerId));
  }, [planLeagues, pmap, rank, isPriority, prefs.irRelease, hasStarted]);

  // Real, real-week judgment calls ("I think he'll play this week") to keep
  // OUT of this run entirely — a one-off, THIS-run-only exclude (re-pick him
  // next time if he's still hurt then), not a standing preference like
  // Priority/Avoid/Never Start/IR Release. Computed unfiltered here so the
  // search box can offer anyone genuinely eligible right now, independent of
  // who's currently excluded.
  const [keepQuery, setKeepQuery] = useState("");
  const [keepIds, setKeepIds] = useState<Set<string>>(new Set());
  const rawRows = useMemo(() => buildIrPlan(planLeagues, baseInjuryOf, rank, isPriority, prefs.irRelease), [planLeagues, baseInjuryOf, rank, isPriority, prefs.irRelease]);
  const keepCandidates = useMemo(() => {
    const seen = new Map<string, string>(); // playerId -> name, de-duped across leagues
    for (const r of rawRows) if (!seen.has(r.playerId)) seen.set(r.playerId, nameOf(pmap, r.playerId));
    return seen;
  }, [rawRows, pmap]);
  const keepResults = useMemo(() => {
    const q = keepQuery.trim().toLowerCase();
    if (q.length < 2) return [];
    const out: { id: string; name: string }[] = [];
    for (const [id, name] of keepCandidates) {
      if (keepIds.has(id)) continue;
      if (name.toLowerCase().includes(q)) out.push({ id, name });
      if (out.length >= 8) break;
    }
    return out;
  }, [keepCandidates, keepQuery, keepIds]);
  const addKeep = (id: string) => {
    setKeepIds((prev) => new Set(prev).add(id));
    setKeepQuery("");
  };
  const removeKeep = (id: string) => setKeepIds((prev) => { const n = new Set(prev); n.delete(id); return n; });

  // Excluding BEFORE the plan is built (not filtering rows after) is what
  // makes this correct: buildIrPlan assigns each league's open IR slots to
  // its eligible players in severity order, so if a kept player would have
  // sorted first, the slot has to go to the next real eligible player
  // instead — filtering the OUTPUT afterward would leave that slot wrongly
  // reported as taken. Same lesson as the chat "keep X on my bench" fix.
  const injuryOf = useCallback((id: string) => (keepIds.has(id) ? null : baseInjuryOf(id)), [keepIds, baseInjuryOf]);
  const rows = useMemo(() => buildIrPlan(planLeagues, injuryOf, rank, isPriority, prefs.irRelease), [planLeagues, injuryOf, rank, isPriority, prefs.irRelease]);
  // Leagues with a spare active roster spot: there, a full IR is fixed by SWAPPING — the IR player comes off IR to your bench
  // (no one is dropped) and the new player takes his IR slot. Net roster size is unchanged, so the spot stays spare.
  const benchRoom = useMemo(() => {
    const m = new Set<string>();
    for (const l of leagues) {
      if (!l.roster || l.rosterPositions.length === 0) continue;
      if (l.roster.players.length - l.roster.reserve.length < l.rosterPositions.length) m.add(l.league.id);
    }
    return m;
  }, [leagues]);

  // Everything is selected by default; the user un-checks. (Stored as the
  // deselected set so the default needs no effect/initialisation once the
  // async player map loads.)
  const [deselected, setDeselected] = useState<Set<string>>(new Set());
  const [rowFilter, setRowFilter] = useState("");
  const [dropOverride, setDropOverride] = useState<Record<string, string | null>>({});
  const [status, setStatus] = useState<Record<string, TaskStatus>>({});
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState("");
  const [summaryColor, setSummaryColor] = useState("var(--bone)");
  const abortRef = useRef({ aborted: false });
  const refresh = useRefreshLeagues();

  // A full-IR row's choice: "bench:<id>" = swap that IR player to your bench (no drop), "<id>" = release him.
  // The swap is ONE reserve-list write (swapIR), so it works even when the active roster is full. It's the default when
  // the active roster has room, or when the player in the IR spot no longer qualifies for IR (healthy / Questionable) —
  // he belongs on the bench anyway and nobody is dropped. Otherwise (e.g. your IR Release list) the release stays the default.
  const settingsOf = useCallback((leagueId: string) => planLeagues.find((l) => l.leagueId === leagueId)?.settings, [planLeagues]);
  const backToBench = (r: IrRow, id: string) => !irAllowed(settingsOf(r.leagueId), pmap?.[id]?.inj);
  const choiceFor = (r: IrRow): string | null =>
    r.key in dropOverride
      ? dropOverride[r.key]
      : r.dropId
        ? benchRoom.has(r.leagueId) || backToBench(r, r.dropId)
          ? `bench:${r.dropId}`
          : r.dropId
        : null;
  const dropFor = (r: IrRow) => {
    const c = choiceFor(r);
    return c ? c.replace(/^bench:/, "") : null;
  };
  const isBenchSwap = (r: IrRow) => (choiceFor(r) ?? "").startsWith("bench:");
  const finished = (r: IrRow) => status[r.key]?.kind === "done";
  const runnable = (r: IrRow) => !finished(r) && !r.noRoom && (!r.needsDrop || !!dropFor(r));
  const selectedRows = rows.filter((r) => !deselected.has(r.key) && runnable(r));
  const leaguesAffected = new Set(rows.map((r) => r.leagueId)).size;
  const dropCount = selectedRows.filter((r) => r.needsDrop && !isBenchSwap(r)).length;
  const swapCount = selectedRows.filter((r) => r.needsDrop && isBenchSwap(r)).length;

  // Find a specific league or player in a long batch instead of scrolling
  // to it. Filters the VIEW only — Select all/none below act on whatever's
  // currently filtered in, real selection state for everything else is
  // untouched.
  const visibleRows = useMemo(() => {
    const q = rowFilter.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.leagueName.toLowerCase().includes(q) || nameOf(pmap, r.playerId).toLowerCase().includes(q));
  }, [rows, rowFilter, pmap]);

  const selectVisible = () =>
    setDeselected((prev) => {
      const next = new Set(prev);
      for (const r of visibleRows) next.delete(r.key);
      return next;
    });
  const deselectVisible = () =>
    setDeselected((prev) => {
      const next = new Set(prev);
      for (const r of visibleRows) next.add(r.key);
      return next;
    });

  // One-click case: players Sleeper lists as "IR" that fit in an open IR slot.
  // Leagues whose IR is already full are never touched by this — they're
  // reported instead, so nothing gets dropped without you choosing it.
  const openRows = rows.filter((r) => !finished(r));
  const irQuick = openRows.filter((r) => !r.needsDrop); // every eligible player that fits
  const irStatusQuick = irQuick.filter((r) => r.injury === "IR"); // just Sleeper's literal "IR" status
  const irBlocked = openRows.filter((r) => r.needsDrop); // IR full in that league
  const blockedLeagues = new Set(irBlocked.map((r) => r.leagueId)).size;
  // No-drop set: fits an open spot, or a full-IR row whose choice is a swap back to the bench.
  const noDropQuick = openRows.filter((r) => !r.noRoom && (!r.needsDrop || isBenchSwap(r)));
  const moveOnly = (keepRows: IrRow[]) => {
    const keep = new Set(keepRows.map((r) => r.key));
    setDeselected(new Set(rows.filter((r) => !keep.has(r.key)).map((r) => r.key)));
    setConfirming(true);
  };

  const toggle = (key: string) =>
    setDeselected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const start = async () => {
    if (!token) return;
    setConfirming(false);
    setRunning(true);
    setSummary("");
    abortRef.current = { aborted: false };

    // Pre-flight: re-read every affected roster from Sleeper first and set aside any league that changed since this plan was
    // built (so a drop/IR move you made in the Sleeper app is never undone or collided with). A row that has to clear a
    // starter's lineup slot also depends on the current lineup, so for those the starters must match too.
    setSummary("Checking every roster against Sleeper first…");
    const pre = await preflightRosters(
      selectedRows.map((r) => {
        const lg = planLeagues.find((l) => l.leagueId === r.leagueId);
        return {
          leagueId: r.leagueId,
          rosterId: r.rosterId,
          base: lg ? { starters: lg.starters, players: lg.players, reserve: lg.reserve } : null,
          strictStarters: !!r.inStarters,
        };
      })
    );
    setSummary("");

    // IR moves rewrite the league's whole IR list (read, then write), so two moves in the SAME league must never overlap —
    // the second would overwrite the first. Moves in one league run one after another; different leagues still run in parallel.
    const chains = new Map<string, Promise<unknown>>();
    const inLeague = <T,>(leagueId: string, fn: () => Promise<T>): Promise<T> => {
      const p = (chains.get(leagueId) ?? Promise.resolve()).catch(() => undefined).then(fn);
      chains.set(leagueId, p);
      return p;
    };
    const tasks: BulkTask[] = selectedRows.map((r) => ({
      key: r.key,
      run: () => inLeague(r.leagueId, async () => {
        const blocked = pre[r.leagueId]?.blocked;
        if (blocked) throw new Error(blocked);
        const out = r.needsDrop ? dropFor(r) : null;
        const toBench = !!out && isBenchSwap(r);
        const drop = toBench ? null : out;
        if (toBench && out) {
          // One write: he goes to IR, the IR player comes back to the bench. A starter leaves the lineup first (Sleeper rule).
          const lg = planLeagues.find((l) => l.leagueId === r.leagueId);
          const cleared = r.inStarters && lg ? lg.starters.map((id) => (id === r.playerId ? "0" : id)) : null;
          // IR write first (an ineligible player sitting in IR blocks lineup changes); clear his slot only if Sleeper refuses.
          await reserveFirst(token, { leagueId: r.leagueId, rosterId: r.rosterId, week: currentWeek, clearedStarters: cleared }, () =>
            swapIR(token, { leagueId: r.leagueId, rosterId: r.rosterId, toIrId: r.playerId, activateId: out })
          );
          if (cleared) {
            try {
              await setStarters(token, { leagueId: r.leagueId, rosterId: r.rosterId, starters: cleared, week: currentWeek });
            } catch {
              /* the swap went through; the slot just shows empty */
            }
          }
          return `swapped: ${nameOf(pmap, out)} back to bench${r.inStarters ? " (his lineup slot is now empty)" : ""}`;
        } else if (drop) {
          await addDropFreeAgent(token, { leagueId: r.leagueId, rosterId: r.rosterId, dropPlayerId: drop });
        }
        try {
          await moveToIR(token, { leagueId: r.leagueId, rosterId: r.rosterId, playerId: r.playerId });
          return toBench && out ? `moved ${nameOf(pmap, out)} to bench` : drop ? `dropped ${nameOf(pmap, drop)}` : undefined;
        } catch (e) {
          // A starter has to leave the lineup before Sleeper will IR him —
          // vacate that one slot and try once more.
          const lg = planLeagues.find((l) => l.leagueId === r.leagueId);
          if (r.inStarters && lg) {
            try {
              await setStarters(token, {
                leagueId: r.leagueId,
                rosterId: r.rosterId,
                starters: lg.starters.map((id) => (id === r.playerId ? "0" : id)),
                week: currentWeek,
              });
              await moveToIR(token, { leagueId: r.leagueId, rosterId: r.rosterId, playerId: r.playerId });
              return "cleared his lineup slot first";
            } catch (e2) {
              throw new Error(`${drop ? `Dropped ${nameOf(pmap, drop)}, but ` : ""}IR move failed: ${errorMessage(e2)}`);
            }
          }
          throw new Error(`${drop ? `Dropped ${nameOf(pmap, drop)}, but ` : ""}IR move failed: ${errorMessage(e)}`);
        }
      }),
    }));

    const doneKeys: string[] = [];
    const rowOf = new Map(selectedRows.map((r) => [r.key, r]));
    // Shared bulk framework: duplicate guard across reloads, honest uncertain/unverified outcomes, activity log.
    const result = await runBulkOps(
      tasks.map((t) => {
        const r = rowOf.get(t.key)!;
        const out = r.needsDrop ? dropFor(r) : null;
        const how = out ? (isBenchSwap(r) ? "bench" : "drop") : "-";
        return {
          opKey: `mass_ir:${r.leagueId}:ir:${r.playerId}:out:${out ?? "-"}:${how}`,
          statusKey: t.key,
          tool: "mass_ir",
          leagueId: r.leagueId,
          leagueName: r.leagueName,
          playerId: r.playerId,
          playerName: nameOf(pmap, r.playerId),
          action: `${nameOf(pmap, r.playerId)} → IR${out ? (how === "bench" ? `, ${nameOf(pmap, out)} → bench` : `, drop ${nameOf(pmap, out)}`) : ""}`,
          exec: t.run,
          // Re-read: he should now be in this roster's IR.
          check: async () => {
            const f = await fetchLiveLeague(r.leagueId, r.rosterId);
            return f ? f.reserve.includes(r.playerId) : null;
          },
        };
      }),
      {
        signal: abortRef.current,
        onStatus: (key, s) => {
          if (s.kind === "done") doneKeys.push(key);
          setStatus((prev) => ({ ...prev, [key]: s }));
        },
      }
    );
    setRunning(false);
    // Re-sync just the leagues that changed so the Action Queue, banners and
    // rosters reflect it right away (keys are "leagueId" or "leagueId:playerId").
    const refreshed = result.done > 0 ? await refresh(doneKeys.map((k) => k.split(":")[0])) : null;
    const tone = bulkResultTone(result);
    setSummaryColor(tone.color);
    setSummary(
      `${tone.prefix}${result.done} moved${result.failed ? `, ${result.failed} failed` : ""}${
        result.skipped ? `, ${result.skipped} skipped` : ""
      }.${result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : ""}` +
        (refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : " Couldn't auto-refresh Fantis's data — press Refresh (top right).") +
        opsSummaryExtra(result)
    );
  };

  if (!pmap) return <p className="hint">Loading players…</p>;

  return (
    <>
      <StatCardGrid variant="grid">
        <StatCard label="Leagues affected" value={leaguesAffected} />
        <StatCard label="Players to move" value={rows.length} />
        <StatCard
          label="Need a drop first"
          value={rows.filter((r) => r.needsDrop).length}
          valueColor={rows.some((r) => r.needsDrop) ? "var(--amber)" : undefined}
        />
      </StatCardGrid>
      <p className="hint" style={{ margin: "8px 0 12px" }}>
        Out, IR, NA and other ruled-out players your league&rsquo;s own IR rules allow, one row each
        (Doubtful players are never included). When a league&rsquo;s
        IR is full, Fantis proposes dropping the lowest-value player currently on IR (dropping a
        bench player wouldn&rsquo;t free an IR slot) — change any pick, or uncheck the row.
      </p>

      <div className="field" style={{ marginBottom: 8, alignItems: "center" }}>
        <input
          className="input"
          placeholder="Keep someone on the bench instead — search a player…"
          value={keepQuery}
          onChange={(e) => setKeepQuery(e.target.value)}
          style={{ maxWidth: 320 }}
        />
      </div>
      {keepResults.length > 0 && (
        <div className="wpc-allopts">
          {keepResults.map((r) => (
            <button key={r.id} type="button" onClick={() => addKeep(r.id)}>
              <PlayerAvatar playerId={r.id} pos={pmap[r.id]?.p} size={32} />
              <span className="wpc-menutxt">
                <b>{r.name}</b>
                <small>keep on bench, not IR — this run only</small>
              </span>
              <span className="wpc-plus" aria-hidden>+</span>
            </button>
          ))}
        </div>
      )}
      {keepIds.size > 0 && (
        <div className="field" style={{ margin: "10px 0", flexWrap: "wrap", gap: 8 }}>
          <span className="portmeta">Kept on bench this run:</span>
          {[...keepIds].map((id) => (
            <span key={id} className="chip-filter on" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {nameOf(pmap, id)}
              <button
                aria-label={`Stop keeping ${nameOf(pmap, id)} on the bench`}
                onClick={() => removeKeep(id)}
                style={{ appearance: "none", border: 0, background: "transparent", color: "inherit", cursor: "pointer", fontWeight: 700, padding: 0, lineHeight: 1 }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {rows.length === 0 ? (
        <p className="hint">
          {lockedOut.length
            ? `Nothing to move right now: all ${lockedOut.length} IR-eligible player${lockedOut.length === 1 ? "" : "s"} already played this week (Sleeper locks them until the week ends) — ${[...new Set(lockedOut.map((r) => nameOf(pmap, r.playerId)))].slice(0, 6).join(", ")}${new Set(lockedOut.map((r) => r.playerId)).size > 6 ? " and more" : ""}. They come back here when the next week starts.`
            : "No injured players eligible for IR in any league right now."}
        </p>
      ) : (
        <>
          <div className="field" style={{ marginBottom: 12, alignItems: "center" }}>
            <input
              className="input"
              placeholder="Find a league or player…"
              value={rowFilter}
              onChange={(e) => setRowFilter(e.target.value)}
              style={{ maxWidth: 220 }}
            />
            <button className="chip-filter" onClick={selectVisible}>Select all{rowFilter ? " shown" : ""}</button>
            <button className="chip-filter" onClick={deselectVisible}>Select none{rowFilter ? " shown" : ""}</button>
            <span style={{ flex: 1 }} />
            {!running && (
              <>
                <button className="btn ghost" disabled={!token || irStatusQuick.length === 0 || confirming} onClick={() => moveOnly(irStatusQuick)}>
                  IR-status only ({irStatusQuick.length})
                </button>
                <button className="btn ghost" disabled={!token || irQuick.length === 0 || confirming} onClick={() => moveOnly(irQuick)}>
                  Open IR spots only ({irQuick.length})
                </button>
                <button
                  className="btn"
                  disabled={!token || noDropQuick.length === 0 || confirming}
                  onClick={() => moveOnly(noDropQuick)}
                  title="Every move that drops nobody: open IR spots, plus swaps where the player in the IR spot goes back to your bench"
                >
                  Everything with no drop ({noDropQuick.length})
                </button>
              </>
            )}
            {running ? (
              <button className="btn ghost" onClick={() => (abortRef.current.aborted = true)}>Abort</button>
            ) : (
              <button
                className="btn mob-go"
                disabled={!token || selectedRows.length === 0 || confirming}
                onClick={() => setConfirming(true)}
              >
                Move {selectedRows.length} to IR
              </button>
            )}
          </div>
          {!token && <p className="hint" style={{ color: "var(--red)" }}>Connect write access above first.</p>}

          {confirming && (
            <BulkConfirm
              title={`Move ${selectedRows.length} players to IR across ${new Set(selectedRows.map((r) => r.leagueId)).size} leagues${
                swapCount ? ` — ${swapCount} swap${swapCount === 1 ? "" : "s"} back to the bench` : ""}${dropCount ? ` — including ${dropCount} drop${dropCount === 1 ? "" : "s"}` : ""
              }`}
              lines={selectedRows.map((r) => (
                <span key={r.key}>
                  {r.leagueName}: {nameOf(pmap, r.playerId)} → IR
                  {r.needsDrop && <strong> · {isBenchSwap(r) ? `move ${nameOf(pmap, dropFor(r))} to bench` : `release ${nameOf(pmap, dropFor(r))}`}</strong>}
                </span>
              ))}
              confirmLabel={`Send ${selectedRows.length} changes to Sleeper`}
              onConfirm={start}
              onCancel={() => setConfirming(false)}
            />
          )}
          {lockedOut.length > 0 && (
            <p className="hint" style={{ margin: "0 0 8px" }}>
              Left out: {lockedOut.length} IR-eligible player{lockedOut.length === 1 ? "" : "s"} whose game this week has already started (Sleeper
              locks them until the week ends) — {[...new Set(lockedOut.map((r) => nameOf(pmap, r.playerId)))].slice(0, 6).join(", ")}
              {new Set(lockedOut.map((r) => r.playerId)).size > 6 ? " and more" : ""}.
            </p>
          )}
          {irBlocked.length > 0 && (
            <div className="card sync" style={{ marginBottom: 12, borderColor: "var(--amber)" }}>
              <p className="hint" style={{ margin: 0, color: "var(--amber)", fontWeight: 600 }}>
                {blockedLeagues} league{blockedLeagues === 1 ? "" : "s"} already ha{blockedLeagues === 1 ? "s" : "ve"} IR full
              </p>
              <p className="hint" style={{ margin: "6px 0 0" }}>
                {irBlocked.length} eligible player{irBlocked.length === 1 ? "" : "s"} can&rsquo;t go to IR without
                dropping someone, so the quick buttons skip them:{" "}
                {irBlocked.slice(0, 6).map((r) => `${nameOf(pmap, r.playerId)} (${r.leagueName})`).join("; ")}
                {irBlocked.length > 6 ? ` and ${irBlocked.length - 6} more` : ""}. To include one, pick who to drop
                in its row below and check it.
              </p>
            </div>
          )}
          {summary && <p className="hint" style={{ color: summaryColor, fontWeight: 600 }}>{summary}</p>}
          {rowFilter && <p className="hint" style={{ margin: "0 0 8px" }}>{visibleRows.length} of {rows.length} rows match &ldquo;{rowFilter}&rdquo;</p>}

          <div className="wpc-list">
            {visibleRows.map((r) => {
              const on = !deselected.has(r.key) && runnable(r);
              const who = r.needsDrop ? dropFor(r) : null;
              const bench = isBenchSwap(r);
              const setChoice = (id: string, toBench: boolean) =>
                setDropOverride((p) => ({ ...p, [r.key]: id ? (toBench ? `bench:${id}` : id) : null }));
              const lg = planLeagues.find((l) => l.leagueId === r.leagueId);
              const irTotal = lg ? irSlots(lg.settings) : 0;
              return (
                <article key={r.key} className={`wpc${on ? " on" : ""}${finished(r) || r.noRoom ? " dim" : ""}`}>
                  <CardCheck
                    on={on}
                    disabled={!runnable(r) || running}
                    onToggle={() => toggle(r.key)}
                    label={`Move ${nameOf(pmap, r.playerId)} to IR in ${r.leagueName}`}
                    title={runnable(r) ? undefined : r.noRoom ? "IR is full and nobody can make room" : "Pick who makes room first"}
                  />
                  <LeagueHead
                    name={r.leagueName}
                    href={`/manager/${r.leagueId}/team`}
                    tags={[
                      ...(irTotal > 0
                        ? [{ text: `IR ${lg!.reserve.length}/${irTotal}`, tone: lg!.reserve.length >= irTotal ? ("bad" as const) : ("open" as const) }]
                        : []),
                      ...(r.inStarters ? [{ text: "In your lineup", tone: "pend" as const, title: "His lineup slot is cleared first" }] : []),
                    ]}
                  />
                  <div className="wpc-swap">
                    <PlayerCard
                      id={r.playerId}
                      pmap={pmap}
                      verb="To IR"
                      variant="ir"
                      sub={
                        <>
                          <i className="pos" style={posChipStyle(pmap[r.playerId]?.p ?? "")}>{pmap[r.playerId]?.p}</i> {pmap[r.playerId]?.t || "FA"}
                          <em> {r.injury}</em>
                        </>
                      }
                    />
                    <SwapArrow />
                    {r.noRoom ? (
                      <PlayerCard id={null} pmap={pmap} verb="IR full" variant="need" title="Nobody can make room" sub="everyone on IR is protected or still hurt" />
                    ) : !r.needsDrop ? (
                      <PlayerCard id={null} pmap={pmap} verb="Open IR spot" variant="open" title="Open IR spot" sub="nobody leaves your roster" />
                    ) : (
                      <div className="wpc-irpick">
                        <PickerCard
                          value={who ?? ""}
                          options={r.dropCandidates.map((id) => ({
                            id,
                            hint: pmap?.[id]?.inj ? undefined : "healthy — belongs on your bench",
                            tone: pmap?.[id]?.inj ? undefined : ("up" as const),
                          }))}
                          onPick={(id) => setChoice(id, bench || !who)}
                          pmap={pmap}
                          verb={bench ? "Back to bench" : "Release"}
                          variant={bench ? "open" : "drop"}
                          emptyTitle="IR full: who makes room?"
                          emptySub="pick someone on IR"
                          disabled={running || finished(r)}
                          hint="Your IR Release list first, then anyone who no longer qualifies, then lowest value"
                        />
                        {who && (
                          <div className="wpc-seg sm" role="group" aria-label="What happens to him">
                            <button className={bench ? "on" : ""} disabled={running || finished(r)} onClick={() => setChoice(who, true)}>
                              Swap to bench
                            </button>
                            <button className={!bench ? "on" : ""} disabled={running || finished(r)} onClick={() => setChoice(who, false)}>
                              Release
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="wpc-side" />
                  {status[r.key] && (
                    <div className="wpc-foot">
                      <span className="wpc-status"><StatusCell status={status[r.key]} /></span>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </>
  );
}
