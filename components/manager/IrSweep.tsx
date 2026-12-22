"use client";

// "Move everyone to IR" for the leagues the Set lineups list is showing (owner, 2026-10-12). Every Out / IR / PUP / Sus /
// NA / DNR / COV player on the active roster that the league's IR rules allow goes into an OPEN IR spot — nobody is ever
// dropped or swapped here (planning: lib/irSweep.ts). Players you expect to play can be kept on the bench first.
// Sending: one league at a time per worker (3 leagues in parallel); each league is re-read live from Sleeper first, a
// starter leaves the lineup first (Sleeper's rule), then ONE reserve-list write puts all of that league's players on IR
// (moveManyToIR — two moves in the same league can't overwrite each other), then a fresh read confirms it.
import { useMemo, useRef, useState } from "react";
import { planIrSweep, staleIr, type SweepLeague } from "@/lib/irSweep";
import { irSlots } from "@/lib/bulkPlan";
import { fetchLiveLeague } from "@/lib/liveRosters";
import { reserveFirst, setStarters, updateReserve } from "@/lib/sleeperWrite";
import { decodeJwtUnverified, getStoredToken, isExpired } from "@/lib/sleeperToken";
import { logActivity } from "@/lib/bulkOps";
import { bulkResultTone } from "@/lib/bulkRun";
import type { PlayerMap } from "@/lib/types";
import { BulkConfirm } from "./BulkConfirm";
import { PlayerAvatar } from "./Avatar";

type LeagueStatus = { kind: "running" } | { kind: "done"; note: string } | { kind: "failed"; msg: string } | { kind: "skipped"; msg: string };

export default function IrSweep({
  leagues,
  pmap,
  week,
  locked,
  onDone,
  allLeagues,
  onPickPlayer,
  startOpen = false,
  flagOver,
  onOpenLeague,
}: {
  leagues: SweepLeague[];
  pmap: PlayerMap | null;
  week: number;
  locked: (id: string) => boolean;
  onDone: () => void;
  // Every league (not just the ones the list shows) — to name players who can't go anywhere because IR is full there.
  allLeagues?: SweepLeague[];
  onPickPlayer?: (id: string) => void;
  startOpen?: boolean; // opened from the top "Mass move to IR" button: show the panel straight away
  // Leagues with MORE than this many IR-eligible players (already in IR + to move + blocked by a full IR) are left out of
  // the run and only flagged — you decide who sits in IR there (owner, 2026-12-22: "ignore the ones with more than 3 on
  // IR possible, just flag to me").
  flagOver?: number;
  onOpenLeague?: (id: string) => void;
}) {
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const [kq, setKq] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<Record<string, LeagueStatus>>({});
  const [summary, setSummary] = useState<{ text: string; color: string } | null>(null);
  const [needToken, setNeedToken] = useState(false);
  // Collapsed to one line by default so the league list under it stays visible (owner: "it only tells me to move them
  // but doesn't show the league"). Opens by itself while a run is going or when it has results.
  const [expanded, setExpanded] = useState(startOpen);
  const abort = useRef(false);

  const injOf = (id: string) => pmap?.[id]?.inj ?? null;
  const plan = useMemo(
    () => (pmap ? planIrSweep(leagues, (id) => pmap[id]?.inj ?? null, { keep, locked }) : []),
    [leagues, pmap, keep, locked]
  );
  // IR-eligible per league: players already in IR who still qualify + everyone the plan would move or couldn't fit.
  const eligibleOf = (r: (typeof plan)[number]) => {
    const l = leagues.find((x) => x.id === r.leagueId);
    const inIr = l ? l.reserve.length - staleIr(l, (id) => pmap?.[id]?.inj ?? null).length : 0;
    return inIr + r.move.length + r.left.filter((x) => x.why === "IR full").length;
  };
  const flagged = flagOver == null ? [] : plan.filter((r) => eligibleOf(r) > flagOver);
  const flaggedIds = new Set(flagged.map((r) => r.leagueId));
  const toMove = plan.filter((r) => r.move.length > 0 && !flaggedIds.has(r.leagueId));
  const players = toMove.reduce((s, r) => s + r.move.length, 0);
  const swapCount = toMove.reduce((s, r) => s + r.swaps.length, 0);
  // Players left out because IR is full — across ALL your leagues, since the "IR not full" filter hides exactly those
  // leagues (owner: "why is coker not showing up"). Grouped by player, most leagues first.
  const blocked = useMemo(() => {
    if (!pmap) return [];
    const full = planIrSweep(allLeagues ?? leagues, (id) => pmap[id]?.inj ?? null, { keep, locked });
    const m = new Map<string, number>();
    for (const r of full) for (const x of r.left) if (x.why === "IR full") m.set(x.id, (m.get(x.id) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [allLeagues, leagues, pmap, keep, locked]);
  const [showAllBlocked, setShowAllBlocked] = useState(false);

  // Keep-on-bench picker: only players who'd actually be moved (or are already kept).
  const candidates = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of plan) for (const id of [...r.move, ...r.left.filter((x) => x.why !== "game started").map((x) => x.id)]) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [plan]);
  const rostered = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of leagues) for (const id of l.players) if (!l.reserve.includes(id)) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [leagues]);
  const kOptions = useMemo(() => {
    const t = kq.trim().toLowerCase();
    if (!pmap || t.length < 2) return [];
    return [...rostered.entries()]
      .filter(([id]) => !keep.has(id) && pmap[id]?.n.toLowerCase().includes(t))
      .sort((a, b) => Number(candidates.has(b[0])) - Number(candidates.has(a[0])) || b[1] - a[1])
      .slice(0, 8);
  }, [kq, rostered, candidates, keep, pmap]);
  const [keptNote, setKeptNote] = useState<string | null>(null);
  const addKeep = (id: string) => {
    if (!candidates.has(id)) {
      setKeptNote(`${pmap?.[id]?.n ?? id} isn't one of the players this would move (${pmap?.[id]?.inj ?? "healthy"}) — he stays where he is anyway.`);
      setKq("");
      return;
    }
    const n = candidates.get(id) ?? 0;
    setKeep((s0) => new Set(s0).add(id));
    setKeptNote(`✓ ${pmap?.[id]?.n ?? id} stays on your bench — not moved in ${n} league${n === 1 ? "" : "s"}. Add another if you like.`);
    setKq("");
  };
  const name = (id: string) => pmap?.[id]?.n ?? id;

  const start = async () => {
    setConfirming(false);
    const tok = getStoredToken();
    const d = tok ? decodeJwtUnverified(tok) : null;
    if (!tok || !d || isExpired(d)) {
      setNeedToken(true);
      return;
    }
    setNeedToken(false);
    setRunning(true);
    setSummary(null);
    abort.current = false;
    const rows = toMove;
    setStatus(Object.fromEntries(rows.map((r) => [r.leagueId, { kind: "running" } as LeagueStatus])));
    let done = 0;
    let failed = 0;
    let moved = 0;
    let i = 0;
    const worker = async () => {
      while (i < rows.length && !abort.current) {
        const r = rows[i++];
        const lg = leagues.find((l) => l.id === r.leagueId)!;
        const set = (s: LeagueStatus) => setStatus((p) => ({ ...p, [r.leagueId]: s }));
        try {
          const live = await fetchLiveLeague(r.leagueId, r.rosterId);
          if (!live) throw new Error("Couldn't find your roster on Sleeper");
          // Re-plan this league from Sleeper's live roster (same rules, same keep list) — never from the page-load copy.
          const [fresh] = planIrSweep([{ ...lg, players: live.players, reserve: live.reserve, starters: live.starters }], injOf, { keep, locked });
          const take = fresh ? fresh.move.filter((id) => r.move.includes(id)) : [];
          const backs = fresh ? fresh.swaps.filter((x) => take.includes(x.toIr)).map((x) => x.back) : [];
          // Never more players onto IR than there are spots after the swaps.
          const room = Math.max(0, irSlots(lg.settings) - live.reserve.length) + backs.length;
          const add = take.slice(0, room);
          if (add.length === 0) {
            set({ kind: "skipped", msg: fresh && fresh.open === 0 && fresh.swaps.length === 0 ? "IR is full now" : "already done / no longer on your roster" });
            continue;
          }
          const starting = add.filter((id) => live.starters.includes(id));
          const cleared = live.starters.map((id) => (starting.includes(id) ? "0" : id));
          // One write: Out players onto IR, players who no longer qualify back to the bench. IR write FIRST — while a
          // player who no longer qualifies sits in IR, Sleeper refuses lineup changes; the slot is cleared first only
          // if Sleeper refuses the IR write (lib/sleeperWrite.ts reserveFirst).
          await reserveFirst(tok, { leagueId: r.leagueId, rosterId: r.rosterId, week, clearedStarters: starting.length ? cleared : null }, () =>
            updateReserve(tok, { leagueId: r.leagueId, rosterId: r.rosterId, add, remove: backs })
          );
          // He's on IR now: make sure his old slot doesn't still list him (no-op if Sleeper already cleared it).
          if (starting.length) {
            try {
              await setStarters(tok, { leagueId: r.leagueId, rosterId: r.rosterId, starters: cleared, week });
            } catch {
              /* the IR move itself went through; the lineup screen will show the empty slot */
            }
          }
          const after = await fetchLiveLeague(r.leagueId, r.rosterId).catch(() => null);
          const ok = after ? add.every((id) => after.reserve.includes(id)) && backs.every((id) => !after.reserve.includes(id)) : null;
          const take2 = add;
          const names = take2.map(name).join(", ");
          const note = `${names} → IR${backs.length ? `; ${backs.map(name).join(", ")} back to your bench` : ""}${starting.length ? ` (${starting.map(name).join(", ")} left the lineup — fill that slot)` : ""}${ok === null ? " · couldn't re-read to confirm" : ""}`;
          if (ok === false) {
            failed++;
            set({ kind: "failed", msg: `Sleeper doesn't show ${names} on IR — check this league` });
          } else {
            done++;
            moved += take2.length;
            set({ kind: "done", note });
          }
          void logActivity(take2.map((id) => ({ kind: "execute", tool: "lineup", status: ok === false ? "unverified" : "ok", leagueId: r.leagueId, leagueName: r.leagueName, playerId: id, playerName: name(id), action: "Move to IR (Move everyone to IR)" })));
        } catch (e) {
          failed++;
          const msg = e instanceof Error ? e.message : String(e);
          set({ kind: "failed", msg });
          void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId: r.leagueId, leagueName: r.leagueName, action: "Move to IR (Move everyone to IR)", message: msg }]);
          if (/401|unauthor|token/i.test(msg)) abort.current = true;
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    setRunning(false);
    const tone = bulkResultTone({ done, failed });
    setSummary({
      text: `${tone.prefix}${moved} player${moved === 1 ? "" : "s"} moved to IR in ${done} league${done === 1 ? "" : "s"}${failed ? `, ${failed} league${failed === 1 ? "" : "s"} failed` : ""}.${abort.current ? " Stopped — Sleeper rejected the login; reconnect on the lineup screen." : ""}`,
      color: tone.color,
    });
    onDone();
  };

  if (!pmap) return null;
  const open = expanded || running || confirming || !!summary;
  return (
    <div className={`irs${open ? "" : " closed"}`}>
      <button type="button" className="irs-head" onClick={() => setExpanded((v) => !v)} aria-expanded={open}>
        <b>Move everyone to IR {open ? "▴" : "▾"}</b>
        <span>
          {players} player{players === 1 ? "" : "s"} in {toMove.length} league{toMove.length === 1 ? "" : "s"}
          {swapCount ? ` · ${swapCount} swap${swapCount === 1 ? "" : "s"} with a healthy player sitting in IR` : ""} · nobody dropped
          {!open ? " · tap to open" : ""}
        </span>
      </button>
      {open && (
        <>
      <div className="irs-keep">
        <label className="irs-label" htmlFor="irs-keep-q">Keep on bench (you think they&rsquo;ll play) — add as many as you want</label>
        <input
          id="irs-keep-q"
          className="input"
          placeholder={keep.size ? "Add another player…" : "Type a name, e.g. Montgomery"}
          value={kq}
          onChange={(e) => {
            setKq(e.target.value);
            setKeptNote(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && kOptions[0]) {
              e.preventDefault();
              addKeep(kOptions[0][0]);
            }
          }}
          disabled={running}
          autoComplete="off"
        />
        {kq.trim().length === 1 && <p className="irs-note">Keep typing…</p>}
        {kq.trim().length >= 2 && kOptions.length === 0 && <p className="irs-note">No player on your rosters in these leagues matches &ldquo;{kq.trim()}&rdquo;.</p>}
        {kOptions.length > 0 && (
          <div className="irs-opts" role="listbox" aria-label="Players to keep on the bench">
            {kOptions.map(([id]) => {
              const n = candidates.get(id) ?? 0;
              return (
                <button key={id} type="button" role="option" aria-selected={false} onClick={() => addKeep(id)}>
                  <PlayerAvatar playerId={id} pos={pmap[id]?.p} size={22} />
                  <span>{pmap[id]?.n}</span>
                  <small>
                    {pmap[id]?.p} · {injOf(id) ?? "healthy"} · {n ? `would go to IR in ${n} league${n === 1 ? "" : "s"}` : "not being moved anyway"}
                  </small>
                </button>
              );
            })}
          </div>
        )}
        {keptNote && <p className={`irs-kept${keptNote.startsWith("✓") ? "" : " info"}`}>{keptNote}</p>}
        {keep.size > 0 && (
          <div className="irs-chips">
            <b>Kept on bench ({keep.size}):</b>
            {[...keep].map((id) => (
              <button
                key={id}
                type="button"
                className="irs-chip"
                title="Remove — he'll be moved to IR again"
                onClick={() => {
                  setKeep((s0) => { const n = new Set(s0); n.delete(id); return n; });
                  setKeptNote(null);
                }}
                disabled={running}
              >
                {name(id)} <span aria-hidden>×</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {flagged.length > 0 && (
        <div className="irs-blocked irs-flagged">
          <span className="irs-blocked-h">
            Flagged, not moved — {flagged.length} league{flagged.length === 1 ? "" : "s"} with more than {flagOver} IR-eligible players. You choose who sits in IR there:
          </span>
          <ul className="irs-flaglist">
            {flagged.map((r) => {
              const l = leagues.find((x) => x.id === r.leagueId);
              const stale = new Set(l ? staleIr(l, (id) => pmap?.[id]?.inj ?? null) : []);
              const inIr = (l?.reserve ?? []).filter((id) => !stale.has(id));
              const want = [...r.move, ...r.left.filter((x) => x.why === "IR full").map((x) => x.id)];
              return (
                <li key={r.leagueId}>
                  <button type="button" className="link" onClick={() => onOpenLeague?.(r.leagueId)} disabled={!onOpenLeague}>
                    {r.leagueName}
                  </button>{" "}
                  <b>{eligibleOf(r)} eligible</b>
                  <span className="irs-note">
                    {" "}· in IR: {inIr.map(name).join(", ") || "—"} · not in IR: {want.map(name).join(", ") || "—"}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {blocked.length > 0 && (
        <div className="irs-blocked">
          <span className="irs-blocked-h">
            Can&rsquo;t go to IR — IR is full ({blocked.reduce((s0, [, n]) => s0 + n, 0)} spots needed):
          </span>
          <div className="irs-blocked-list">
            {(showAllBlocked ? blocked : blocked.slice(0, 8)).map(([id, n]) => (
              <button
                key={id}
                type="button"
                className="irs-bchip"
                onClick={() => onPickPlayer?.(id)}
                disabled={!onPickPlayer}
                title={`Show ${name(id)}'s leagues — use ⇄ IR swap there, or release someone in Mass IR`}
              >
                {name(id)} <b>×{n}</b>
              </button>
            ))}
            {blocked.length > 8 && (
              <button type="button" className="irs-bmore" onClick={() => setShowAllBlocked((v) => !v)}>
                {showAllBlocked ? "show fewer" : `+${blocked.length - 8} more`}
              </button>
            )}
          </div>
          <span className="irs-note">Tap a name to see his leagues; free a spot with ⇄ IR swap, or release someone in Mass IR.</span>
        </div>
      )}
      {needToken && <p className="irs-note bad">Connect Sleeper first (the panel on the lineup screen), then press the button again.</p>}
      {!running && !confirming && (
        <button className="irs-go" type="button" disabled={players === 0} onClick={() => setConfirming(true)}>
          Move {players} player{players === 1 ? "" : "s"} to IR
        </button>
      )}
      {running && (
        <button className="btn ghost sm" type="button" onClick={() => (abort.current = true)}>
          Stop after the leagues in progress
        </button>
      )}
      {confirming && (
        <BulkConfirm
          title={`Move ${players} player${players === 1 ? "" : "s"} to IR in ${toMove.length} league${toMove.length === 1 ? "" : "s"}${swapCount ? ` (${swapCount} swap${swapCount === 1 ? "" : "s"} with healthy players on IR)` : ""} — nobody dropped`}
          summary={
            <>
              Each league is re-read from Sleeper first; a starter is taken out of the lineup before he goes to IR (fill that slot afterwards).
              {keep.size ? ` Kept on bench: ${[...keep].map(name).join(", ")}.` : ""}
            </>
          }
          lines={toMove.map((r) => (
            <span key={r.leagueId}>
              {r.leagueName}:{" "}
              {r.move
                .map((id) => {
                  const sw = r.swaps.find((x) => x.toIr === id);
                  return `${name(id)} (${injOf(id)})${r.starting.includes(id) ? " — starting" : ""}${sw ? ` ⇄ ${name(sw.back)} (${injOf(sw.back) ?? "healthy"}) back to bench` : ""}`;
                })
                .join(", ")}
            </span>
          ))}
          confirmLabel={`Move ${players} to IR`}
          onConfirm={() => void start()}
          onCancel={() => setConfirming(false)}
        />
      )}
      {summary && <p className="irs-sum" style={{ color: summary.color }}>{summary.text}</p>}
      {Object.keys(status).length > 0 && (
        <ul className="irs-res">
          {toMove
            .filter((r) => status[r.leagueId])
            .map((r) => {
              const s = status[r.leagueId];
              return (
                <li key={r.leagueId} className={s.kind}>
                  <b>{r.leagueName}</b>{" "}
                  {s.kind === "running" ? "…" : s.kind === "done" ? `✓ ${s.note}` : s.kind === "skipped" ? `skipped — ${s.msg}` : `✕ ${s.msg}`}
                </li>
              );
            })}
        </ul>
      )}
        </>
      )}
    </div>
  );
}
