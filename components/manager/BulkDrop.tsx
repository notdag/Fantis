"use client";

import { useMemo, useRef, useState } from "react";
import { bulkResultTone, type BulkTask, type TaskStatus } from "@/lib/bulkRun";
import { runBulkOps, opsSummaryExtra } from "@/lib/bulkOps";
import { fetchLiveLeague, preflightRosters } from "@/lib/liveRosters";
import { addDropFreeAgent, claimWaiver } from "@/lib/sleeperWrite";
import type { PlayerMap } from "@/lib/types";
import type { PlayerPrefs } from "@/lib/playerPrefs";
import type { LineupLeague } from "./LineupManager";
import { CardCheck, LeagueHead, PlayerCard, SwapArrow } from "./WaiverUi";
import { BulkConfirm, StatusCell } from "./BulkConfirm";
import { useRefreshLeagues } from "./useRefreshLeagues";

const MAX_TARGETS = 8;

interface DropRow {
  key: string;
  leagueId: string;
  leagueName: string;
  rosterId: number;
  playerId: string;
  where: "starting" | "bench" | "IR";
  priority: boolean;
}

// Release one or more players from every league you pick, in one batch. Nothing is sent until you confirm, every league is
// re-read from Sleeper right before sending (a league that changed is set aside), and starters / Priority-list players are
// listed but left unticked so they're only ever released on purpose.
export default function BulkDrop({
  leagues,
  pmap,
  token,
  prefs,
  onSent,
}: {
  leagues: LineupLeague[];
  pmap: PlayerMap | null;
  token: string | null;
  prefs: PlayerPrefs;
  onSent?: () => void;
}) {
  const [targets, setTargets] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [status, setStatus] = useState<Record<string, TaskStatus>>({});
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState("");
  const [summaryColor, setSummaryColor] = useState<string | undefined>(undefined);
  const abortRef = useRef({ aborted: false });
  const refresh = useRefreshLeagues();
  const priority = useMemo(() => new Set(prefs.priority), [prefs.priority]);
  // Optional: add someone in his place in the same move (add + drop). If the player is on waivers there it becomes a claim with
  // that drop (FAAB bid below, never under the league's minimum). If he's already taken in a league, that league is skipped —
  // nothing is released there, so you never lose a player without getting the replacement.
  const [replaceWith, setReplaceWith] = useState<string | null>(null);
  const [repQuery, setRepQuery] = useState("");
  const [bid, setBid] = useState(1);
  // ON (default): only ever place a waiver CLAIM — your player stays on your roster and is dropped only if the claim wins when
  // waivers run. Never falls back to an instant add/drop. OFF: if the replacement is a free agent, add him and drop yours NOW.
  const [claimOnly, setClaimOnly] = useState(true);
  const repMatches = useMemo(() => {
    const q = repQuery.trim().toLowerCase();
    if (q.length < 2 || !pmap) return [];
    const out: string[] = [];
    for (const [id, e] of Object.entries(pmap)) {
      if (out.length >= 8) break;
      if (!["QB", "RB", "WR", "TE"].includes(e.p) || !e.t || !e.n.toLowerCase().includes(q)) continue;
      out.push(id);
    }
    return out.sort((a, b) => (pmap[a]?.rk ?? 1e9) - (pmap[b]?.rk ?? 1e9));
  }, [repQuery, pmap]);
  const leagueSetting = (leagueId: string, key: string) => {
    const s = leagues.find((l) => l.league.id === leagueId)?.league.settings as Record<string, unknown> | undefined;
    const v = s && typeof s.settings === "object" && s.settings ? (s.settings as Record<string, unknown>)[key] : undefined;
    return typeof v === "number" ? v : 0;
  };

  // How many of your leagues roster each player — the search only offers players you actually have.
  const exposure = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of leagues) for (const id of l.roster?.players ?? []) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  }, [leagues]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length < 2 || !pmap) return [];
    return [...exposure.keys()]
      .filter((id) => !targets.includes(id) && (pmap[id]?.n ?? "").toLowerCase().includes(q))
      .sort((a, b) => (exposure.get(b) ?? 0) - (exposure.get(a) ?? 0))
      .slice(0, 8);
  }, [query, pmap, exposure, targets]);

  const rows = useMemo(() => {
    const out: DropRow[] = [];
    for (const l of leagues) {
      const r = l.roster;
      if (!r) continue;
      for (const id of targets) {
        if (!r.players.includes(id)) continue;
        out.push({
          key: `${l.league.id}:${id}`,
          leagueId: l.league.id,
          leagueName: l.league.name,
          rosterId: r.rosterId,
          playerId: id,
          where: r.reserve.includes(id) ? "IR" : r.starters.includes(id) ? "starting" : "bench",
          priority: priority.has(id),
        });
      }
    }
    return out.sort((a, b) => a.leagueName.localeCompare(b.leagueName));
  }, [leagues, targets, priority]);

  // Default: bench and IR rows are ticked; starters and Priority-list players need a deliberate tick.
  const isPicked = (r: DropRow) => (r.key in picked ? picked[r.key] : r.where !== "starting" && !r.priority);
  const finished = (r: DropRow) => status[r.key]?.kind === "done";
  const selected = rows.filter((r) => isPicked(r) && !finished(r));
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? rows.filter((r) => r.leagueName.toLowerCase().includes(q) || (pmap?.[r.playerId]?.n ?? "").toLowerCase().includes(q)) : rows;
  }, [rows, filter, pmap]);
  const setVisible = (on: boolean) => setPicked((p) => ({ ...p, ...Object.fromEntries(visible.map((r) => [r.key, on])) }));
  const nameOf = (id: string) => pmap?.[id]?.n ?? id;

  const start = async () => {
    if (!token) return;
    setConfirming(false);
    setRunning(true);
    setSummary("Checking every roster against Sleeper first…");
    setSummaryColor(undefined);
    abortRef.current = { aborted: false };
    const batch = [...selected];
    const pre = await preflightRosters(
      batch.map((r) => {
        const l = leagues.find((x) => x.league.id === r.leagueId);
        return {
          leagueId: r.leagueId,
          rosterId: r.rosterId,
          base: l?.roster ? { starters: l.roster.starters, players: l.roster.players, reserve: l.roster.reserve } : null,
          strictStarters: false,
        };
      })
    );
    setSummary("");
    const tasks: BulkTask[] = batch.map((r) => ({
      key: r.key,
      run: async () => {
        const p = pre[r.leagueId];
        if (p?.blocked) throw new Error(p.blocked);
        if (p?.fresh && !p.fresh.players.includes(r.playerId)) throw new Error(`${nameOf(r.playerId)} is no longer on this roster — nothing sent.`);
        if (replaceWith) {
          if (p?.fresh?.allRostered?.includes(replaceWith) || p?.fresh?.players.includes(replaceWith)) {
            throw new Error(`${nameOf(replaceWith)} is already on a roster here — nothing released in this league.`);
          }
          const base = { leagueId: r.leagueId, rosterId: r.rosterId, addPlayerId: replaceWith, dropPlayerId: r.playerId };
          if (claimOnly) {
            const faab = leagueSetting(r.leagueId, "waiver_type") === 2;
            const b = faab ? Math.max(bid, leagueSetting(r.leagueId, "waiver_bid_min")) : 0;
            try {
              await claimWaiver(token, { ...base, bid: b });
            } catch (e) {
              throw new Error(
                `Sleeper didn't accept a waiver claim here (${e instanceof Error ? e.message : "error"}) — he may be a free agent, which can only be added instantly. Nothing was sent; ${nameOf(r.playerId)} was NOT dropped.`
              );
            }
            return `claim queued for ${nameOf(replaceWith)}${faab ? ` ($${b})` : ""} — ${nameOf(r.playerId)} stays until waivers run, dropped only if it wins`;
          }
          try {
            await addDropFreeAgent(token, base);
            return `swapped for ${nameOf(replaceWith)}`;
          } catch (e) {
            if (!(e instanceof Error && /waiver/i.test(e.message))) throw e;
            const faab = leagueSetting(r.leagueId, "waiver_type") === 2;
            const b = faab ? Math.max(bid, leagueSetting(r.leagueId, "waiver_bid_min")) : 0;
            await claimWaiver(token, { ...base, bid: b });
            return `claim placed for ${nameOf(replaceWith)}${faab ? ` ($${b})` : ""} — ${nameOf(r.playerId)} drops if it wins`;
          }
        }
        await addDropFreeAgent(token, { leagueId: r.leagueId, rosterId: r.rosterId, dropPlayerId: r.playerId });
        return "released";
      },
    }));
    const doneKeys: string[] = [];
    const rowOf = new Map(batch.map((r) => [r.key, r]));
    const result = await runBulkOps(
      tasks.map((t) => {
        const r = rowOf.get(t.key)!;
        const viaClaim = !!replaceWith && claimOnly;
        return {
          opKey: `mass_drop:${r.leagueId}:drop:${r.playerId}:add:${replaceWith ?? "-"}:${viaClaim ? "claim" : "now"}`,
          statusKey: t.key,
          tool: "mass_drop",
          leagueId: r.leagueId,
          leagueName: r.leagueName,
          playerId: r.playerId,
          playerName: nameOf(r.playerId),
          action: replaceWith
            ? `${viaClaim ? "claim" : "add"} ${nameOf(replaceWith)}, drop ${nameOf(r.playerId)}${viaClaim ? " if it wins" : ""}`
            : `drop ${nameOf(r.playerId)} now`,
          exec: t.run,
          // An immediate drop/swap is confirmed by re-reading the roster; a queued claim can't be (it waits for waivers).
          check: viaClaim
            ? undefined
            : async () => {
                const f = await fetchLiveLeague(r.leagueId, r.rosterId);
                return f ? !f.players.includes(r.playerId) : null;
              },
        };
      }),
      {
      signal: abortRef.current,
      onStatus: (key, s) => {
        if (s.kind === "done") doneKeys.push(key);
        setStatus((prev) => ({ ...prev, [key]: s }));
      },
    });
    setRunning(false);
    if (result.done > 0) onSent?.();
    const refreshed = result.done > 0 ? await refresh(doneKeys.map((k) => k.split(":")[0])) : null;
    const tone = bulkResultTone(result);
    setSummaryColor(tone.color);
    setSummary(
      `${tone.prefix}${result.done} released${result.failed ? `, ${result.failed} failed` : ""}${result.skipped ? `, ${result.skipped} skipped` : ""}.` + opsSummaryExtra(result) +
        (result.stoppedForAuth ? " Stopped early — Sleeper rejected the login token; reconnect above." : "") +
        (refreshed === null ? "" : refreshed ? " Fantis's data was refreshed for those leagues." : " Couldn't auto-refresh Fantis's data — press Refresh (top right).")
    );
  };

  const starters = selected.filter((r) => r.where === "starting").length;
  const prot = selected.filter((r) => r.priority).length;

  return (
    <section className="sec">
      <p className="hint" style={{ marginTop: 0 }}>
        Drop a player from as many leagues as you like in one go — on its own that drop happens immediately (Sleeper has no &ldquo;queued drop&rdquo;). To keep him until waivers run, pick a player to add in his place below and leave &ldquo;Waiver claim only&rdquo; ticked: he&rsquo;s then dropped only if the claim wins. Pick up to {MAX_TARGETS} players, untick any league you want to keep him in, then
        confirm. Bench and IR rows start ticked; starters and your Priority-list players start unticked so they&rsquo;re only released on purpose. A player
        whose game has already kicked off usually can&rsquo;t be dropped until it ends — Sleeper will refuse that league and the rest still go through.
      </p>
      <div className="field" style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <input
          className="input"
          style={{ maxWidth: 300 }}
          placeholder="Search a player you roster…"
          value={query}
          disabled={running || targets.length >= MAX_TARGETS}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search a player to release"
        />
        {targets.map((id) => (
          <button key={id} type="button" className="chip-filter on" disabled={running} onClick={() => setTargets((t) => t.filter((x) => x !== id))}>
            {nameOf(id)} ✕
          </button>
        ))}
      </div>
      {matches.length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", margin: "6px 0 10px" }}>
          {matches.map((id) => (
            <button
              key={id}
              type="button"
              className="chip-filter"
              onClick={() => {
                setTargets((t) => [...t, id]);
                setQuery("");
              }}
            >
              + {nameOf(id)} {pmap?.[id]?.p ? `· ${pmap[id].p}` : ""} · on {exposure.get(id)} league{exposure.get(id) === 1 ? "" : "s"}
            </button>
          ))}
        </div>
      )}

      {targets.length > 0 && rows.length === 0 && <p className="hint">None of your leagues roster {targets.length === 1 ? "him" : "them"}.</p>}

      {rows.length > 0 && (
        <div className="field" style={{ alignItems: "center", flexWrap: "wrap", gap: 8, margin: "8px 0" }}>
          <span className="portmeta">Add in his place (optional):</span>
          {replaceWith ? (
            <>
              <button type="button" className="chip-filter on" disabled={running} onClick={() => setReplaceWith(null)}>
                {nameOf(replaceWith)} · {pmap?.[replaceWith]?.p} {pmap?.[replaceWith]?.t} ✕
              </button>
              <label className="portmeta" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                FAAB bid if he&rsquo;s on waivers $
                <input className="input" type="number" min={0} value={bid} disabled={running} onChange={(e) => setBid(Math.max(0, Math.trunc(Number(e.target.value) || 0)))} style={{ width: 70 }} />
              </label>
            </>
          ) : (
            <>
              <input
                className="input"
                style={{ maxWidth: 260 }}
                placeholder="Search a player to add instead…"
                value={repQuery}
                disabled={running}
                onChange={(e) => setRepQuery(e.target.value)}
                aria-label="Player to add in his place"
              />
              {repMatches.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="chip-filter"
                  onClick={() => {
                    setReplaceWith(id);
                    setRepQuery("");
                  }}
                >
                  + {nameOf(id)} · {pmap?.[id]?.p} {pmap?.[id]?.t}
                </button>
              ))}
            </>
          )}
          {replaceWith && (
            <span className="portmeta" style={{ flexBasis: "100%" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginRight: 10 }}>
                <input type="checkbox" checked={claimOnly} disabled={running} onChange={(e) => setClaimOnly(e.target.checked)} />
                <b>Waiver claim only — don&rsquo;t drop anyone now</b>
              </label>
              {claimOnly
                ? `Each ticked league gets a waiver claim: add ${nameOf(replaceWith)}, drop your player. Your player stays on your roster and is dropped only if the claim wins when waivers run. If a league won't take a claim (he's a free agent there), nothing is sent for it.`
                : `Untick = instant where possible: if ${nameOf(replaceWith)} is a free agent, he's added and your player is dropped THE MOMENT you confirm (a claim only where he's on waivers).`}{" "}
              Leagues where {nameOf(replaceWith)} is already rostered are skipped.
            </span>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <>
          <div className="field" style={{ alignItems: "center", flexWrap: "wrap", gap: 8, margin: "10px 0" }}>
            <input className="input" style={{ maxWidth: 240 }} placeholder="Filter leagues…" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <button className="chip-filter" disabled={running} onClick={() => setVisible(true)}>
              {filter ? "Select shown" : "Select all"}
            </button>
            <button className="chip-filter" disabled={running} onClick={() => setVisible(false)}>
              {filter ? "Select none shown" : "Select none"}
            </button>
            <span style={{ flex: 1 }} />
            {running ? (
              <button className="btn ghost" onClick={() => (abortRef.current.aborted = true)}>
                Abort
              </button>
            ) : (
              <button className="btn" disabled={!token || selected.length === 0} onClick={() => setConfirming(true)}>
                {replaceWith
                  ? claimOnly
                    ? `Queue claims in ${selected.length} league${selected.length === 1 ? "" : "s"}`
                    : `Swap in ${nameOf(replaceWith)} in ${selected.length} league${selected.length === 1 ? "" : "s"}`
                  : `Drop now from ${selected.length} league${selected.length === 1 ? "" : "s"}`}
              </button>
            )}
          </div>
          {!token && <p className="hint" style={{ color: "var(--red)" }}>Connect write access above first.</p>}
          {confirming && (
            <BulkConfirm
              title={
                replaceWith && claimOnly
                  ? `Queue ${selected.length} waiver claim${selected.length === 1 ? "" : "s"} (nobody is dropped now)`
                  : replaceWith
                    ? `Add ${nameOf(replaceWith)} and drop in ${selected.length} league${selected.length === 1 ? "" : "s"} — instant where he's a free agent`
                    : `DROP NOW: ${selected.length} player${selected.length === 1 ? "" : "s"} across ${new Set(selected.map((r) => r.leagueId)).size} leagues — immediate, not a claim`
              }
              summary={
                starters || prot ? (
                  <b style={{ color: "var(--amber)" }}>
                    ⚠ Includes {starters ? `${starters} current starter${starters === 1 ? "" : "s"}` : ""}
                    {starters && prot ? " and " : ""}
                    {prot ? `${prot} Priority-list player${prot === 1 ? "" : "s"}` : ""} — released players go to waivers and may be claimed.
                  </b>
                ) : (
                  "Released players go to waivers and may be claimed by other teams."
                )
              }
              lines={selected.map((r) => (
                <span key={r.key}>
                  {r.leagueName}: {replaceWith ? `add ${nameOf(replaceWith)}, drop ${nameOf(r.playerId)}` : `release ${nameOf(r.playerId)}`} ({r.where})
                </span>
              ))}
              confirmLabel={replaceWith && claimOnly ? `Queue ${selected.length} claim${selected.length === 1 ? "" : "s"}` : `Drop ${selected.length} now`}
              onConfirm={start}
              onCancel={() => setConfirming(false)}
            />
          )}
          {summary && (
            <p className="hint" style={{ color: summaryColor ?? "var(--bone)", fontWeight: summaryColor ? 650 : undefined }}>
              {summary}
            </p>
          )}
          <div className="wpc-list">
            {visible.map((r) => {
              const on = isPicked(r) && !finished(r);
              return (
                <article key={r.key} className={`wpc${on ? " on" : ""}${finished(r) ? " dim" : ""}`}>
                  <CardCheck
                    on={on}
                    disabled={running || finished(r)}
                    onToggle={() => setPicked((p) => ({ ...p, [r.key]: !on }))}
                    label={`Drop ${nameOf(r.playerId)} in ${r.leagueName}`}
                  />
                  <LeagueHead
                    name={r.leagueName}
                    href={`/manager/${r.leagueId}/team`}
                    tags={[
                      r.where === "starting"
                        ? { text: "Starting", tone: "pend" as const, title: "He's in your lineup this week" }
                        : { text: r.where === "IR" ? "On IR" : "Bench" },
                      ...(r.priority ? [{ text: "★ Priority", tone: "bad" as const, title: "On your Priority list" }] : []),
                    ]}
                  />
                  <div className="wpc-swap">
                    <PlayerCard id={r.playerId} pmap={pmap} verb={replaceWith && claimOnly ? "Drop if claim wins" : "Drop"} variant="drop" />
                    <SwapArrow />
                    {replaceWith ? (
                      <PlayerCard id={replaceWith} pmap={pmap} verb={claimOnly ? "Claim" : "Add"} variant="add" />
                    ) : (
                      <PlayerCard id={null} pmap={pmap} verb="Released" variant="open" title="Goes to waivers" sub="other teams can claim him" />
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
    </section>
  );
}
