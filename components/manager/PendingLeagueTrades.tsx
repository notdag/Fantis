"use client";

// Open trades in every in-season league — any team's, not only yours — at the top of "All league trades"
// (owner, 2026-11-12: "include pending trades, like ones that require a push through as I am the commish").
// Read live from Sleeper's private feed with your browser-only token (one GraphQL read + one public
// /users read per league, 8 leagues at a time; no database). "proposed" = the other side hasn't accepted;
// anything else open (e.g. "pending") = accepted and waiting out the league's review. In leagues where
// Sleeper lists you as commissioner (is_owner), those can be pushed through: two clicks, then
// process_transaction, then a re-read — success is only reported once Sleeper shows the trade complete.

import { isLiveLeague } from "@/lib/leagueStatus";
import { useMemo, useState } from "react";
import { fetchLeagueTrades, processTransaction, type RawTransaction } from "@/lib/sleeperWrite";
import { decodeJwtUnverified } from "@/lib/sleeperToken";
import { getLeagueUsers, getTransactions } from "@/lib/sleeper";
import { pickText, faabText, FINISHED } from "@/lib/inbox";
import { logActivity } from "@/lib/bulkOps";
import { posChipStyle } from "@/lib/players";
import type { PlayerMap } from "@/lib/types";
import { PlayerAvatar } from "./Avatar";
import { LeagueHead } from "./WaiverUi";

export interface PendingLeague {
  id: string;
  name: string;
  status: string;
  rosterId: number;
  teams: Record<number, string | null>;
}

interface LeagueResult {
  league: PendingLeague;
  commish: boolean;
  trades: RawTransaction[];
}

type ActState = { kind: "armed" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "err"; text: string };

// "Waiting on the other team" = still proposed and not every team in it has accepted. A trade every team has
// accepted counts as accepted whatever its status string says (the in-review status name isn't documented).
const allConsented = (t: RawTransaction) => {
  const ids = t.roster_ids ?? [];
  const c = new Set(t.consenter_ids ?? []);
  return ids.length > 0 && ids.every((r) => c.has(r));
};
const isProposed = (t: RawTransaction) => t.status === "proposed" && !allConsented(t);
const isOpen = (t: RawTransaction) => !FINISHED.has(t.status);
const rosterIdsOf = (l: PendingLeague) => [...new Set([l.rosterId, ...Object.keys(l.teams).map(Number)])];
const ago = (ms?: number | null) => {
  if (!ms) return "";
  const h = Math.floor((Date.now() - ms) / 3600000);
  return h < 1 ? "just now" : h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
};
// Sleeper puts the review deadline in settings for some trades; show it only when it's a real time.
const reviewEnds = (t: RawTransaction): number | null => {
  const s = t.settings as Record<string, unknown> | null | undefined;
  const v = s && (s.expires_at ?? s.review_expires_at ?? s.trade_review_expires_at);
  return typeof v === "number" && v > 1e12 ? v : null;
};

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

export default function PendingLeagueTrades({ leagues, token, pmap }: { leagues: PendingLeague[]; token: string | null; pmap: PlayerMap | null }) {
  const inSeason = useMemo(() => leagues.filter((l) => isLiveLeague(l.status)), [leagues]);
  const [results, setResults] = useState<LeagueResult[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const [act, setAct] = useState<Record<string, ActState>>({});
  // Which open trades to show (owner, 2026-11-12: "filter for these pending ×4, I don't want the others to
  // display"). Sleeper's statuses, confirmed from a real scan: "pending" = both sides accepted, waiting out
  // the league's review (what a commissioner pushes through); "proposed" = an offer not accepted yet.
  const [view, setView] = useState<"pending" | "proposed" | "push" | "all">("pending");
  // What Sleeper actually returned, so a miss is visible instead of silent: every trade's raw status, and
  // how many leagues refused the per-team reads.
  const [diag, setDiag] = useState<{ statuses: Record<string, number>; total: number; refused: number; refusedMsg: string | null } | null>(null);

  const scan = async () => {
    if (!token) return;
    const me = decodeJwtUnverified(token)?.userId ?? "";
    setScanning(true);
    setProgress(0);
    setErrors([]);
    setAct({});
    const out: LeagueResult[] = [];
    const errs: string[] = [];
    const statuses: Record<string, number> = {};
    let total = 0;
    let refused = 0;
    let refusedMsg: string | null = null;
    let authFail = false;
    await pool(inSeason, 8, async (league) => {
      if (authFail) return;
      try {
        const [got, users] = await Promise.all([
          fetchLeagueTrades(token, league.id, rosterIdsOf(league)),
          getLeagueUsers(league.id).catch(() => null),
        ]);
        const commish = !!users?.some((u) => u.user_id === me && u.is_owner);
        for (const t of got.trades) statuses[t.status] = (statuses[t.status] ?? 0) + 1;
        total += got.trades.length;
        if (got.note) {
          refused++;
          refusedMsg ??= got.note;
        }
        const trades = got.trades.filter(isOpen).sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
        if (trades.length) out.push({ league, commish, trades });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/unauth|token|expired|login/i.test(msg)) authFail = true;
        errs.push(`${league.name}: ${msg}`);
      } finally {
        setProgress((p) => p + 1);
      }
    });
    out.sort((a, b) => Number(b.commish) - Number(a.commish) || a.league.name.localeCompare(b.league.name, undefined, { numeric: true }));
    setResults(out);
    setDiag({ statuses, total, refused, refusedMsg });
    setErrors(authFail ? ["Sleeper rejected the login token — reconnect Sleeper above and scan again."] : errs);
    setScanning(false);
  };

  const pushThrough = async (r: LeagueResult, t: RawTransaction) => {
    if (!token) return;
    const key = t.transaction_id;
    setAct((a) => ({ ...a, [key]: { kind: "busy" } }));
    const names = Object.keys(t.adds ?? {}).map((id) => pmap?.[id]?.n ?? id).join(", ");
    try {
      const res = await processTransaction(token, { leagueId: r.league.id, transactionId: t.transaction_id, leg: t.leg });
      // Re-read: still open → not pushed; in this week's completed list → confirmed.
      const again = await fetchLeagueTrades(token, r.league.id, rosterIdsOf(r.league)).catch(() => null);
      const now = again?.trades.find((x) => x.transaction_id === key);
      const stillOpen = !!now && isOpen(now);
      const done = now?.status === "complete" ? now : (await getTransactions(r.league.id, t.leg).catch(() => [])).find((x) => x.transaction_id === key);
      let state: ActState;
      if (done?.status === "complete" || (res?.status === "complete" && !stillOpen)) state = { kind: "done", text: "✓ Pushed through — Sleeper shows it complete." };
      else if (stillOpen) state = { kind: "err", text: `Sleeper still shows it open (status: ${res?.status ?? "unknown"}). Check on Sleeper.` };
      else state = { kind: "done", text: `No longer open (Sleeper status: ${done?.status ?? res?.status ?? "unknown"}). Check on Sleeper.` };
      setAct((a) => ({ ...a, [key]: state }));
      void logActivity([{ kind: "execute", tool: "trades", status: state.kind === "done" ? "ok" : "unverified", leagueId: r.league.id, leagueName: r.league.name, action: `Push through trade: ${names}`, message: state.text }]);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      setAct((a) => ({ ...a, [key]: { kind: "err", text: `Not pushed through — ${text}` } }));
      void logActivity([{ kind: "execute", tool: "trades", status: "failed", leagueId: r.league.id, leagueName: r.league.name, action: `Push through trade: ${names}`, message: text }]);
    }
  };

  const all = results?.flatMap((r) => r.trades.map((t) => ({ r, t }))) ?? [];
  const pushable = all.filter(({ r, t }) => r.commish && !isProposed(t));
  const pendingList = all.filter(({ t }) => !isProposed(t));
  const proposedList = all.filter(({ t }) => isProposed(t));
  const shown = view === "pending" ? pendingList : view === "proposed" ? proposedList : view === "push" ? pushable : all;
  const views: [typeof view, string, number][] = [
    ["pending", "Pending review", pendingList.length],
    ["push", "I can push through", pushable.length],
    ["proposed", "Proposed (not accepted yet)", proposedList.length],
    ["all", "All open", all.length],
  ];

  return (
    <section className="plt">
      <div className="plt-head">
        <div>
          <h3>Pending trades</h3>
          <p className="hint" style={{ margin: 0 }}>
            Open trades in all {inSeason.length} in-season leagues, any team&rsquo;s — read live from Sleeper. You can push a trade through where Sleeper lists you as commissioner and both sides have accepted.
          </p>
        </div>
        <button className="btn" onClick={scan} disabled={!token || scanning}>
          {scanning ? `Reading… ${progress}/${inSeason.length}` : results ? "↻ Re-check" : "Find pending trades"}
        </button>
      </div>
      {!token && <p className="hint" style={{ color: "var(--amber)" }}>Connect Sleeper above to read pending trades.</p>}
      {errors.length > 0 && (
        <div className="err">
          {errors.slice(0, 4).map((e, i) => <div key={i}>{e}</div>)}
          {errors.length > 4 && <div>…and {errors.length - 4} more leagues couldn&rsquo;t be read</div>}
        </div>
      )}

      {diag && diag.refused > 0 && (
        <p className="hint" style={{ color: "var(--amber)" }}>
          In {diag.refused} league{diag.refused === 1 ? "" : "s"} Sleeper refused to list other teams&rsquo; trades one by one, so only the league-wide list was read there (Sleeper said: {diag.refusedMsg}).
        </p>
      )}
      {results && (
        <>
          <div className="plt-sum">
            <div className="alt-seg" role="group" aria-label="Which trades">
              {views.map(([k, label, n]) => (
                <button key={k} className={view === k ? "on" : ""} onClick={() => setView(k)}>
                  {label} ({n})
                </button>
              ))}
            </div>
            {diag && (
              <span className="plt-diag" title="Every trade Sleeper returned across your leagues, by its raw status">
                Sleeper returned {diag.total} trade{diag.total === 1 ? "" : "s"}
                {diag.total > 0 && `: ${Object.entries(diag.statuses).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ×${n}`).join(", ")}`}
              </span>
            )}
          </div>
          {shown.length === 0 ? (
            <p className="hint">
              {view === "pending" ? "No trades waiting in review right now." : view === "push" ? "None you can push through right now." : view === "proposed" ? "No open offers right now." : "No open trades in any of your leagues right now."}
            </p>
          ) : (
            <div className="alt-list">
              {shown.map(({ r, t }) => {
                const ids = [...new Set([...(t.roster_ids ?? []), ...Object.values(t.adds ?? {}), ...Object.values(t.drops ?? {})])];
                const team = (id: number) => (id === r.league.rosterId ? "You" : r.league.teams[id] ?? `Team ${id}`);
                const consented = new Set(t.consenter_ids ?? []);
                const st = act[t.transaction_id];
                const canPush = r.commish && !isProposed(t);
                const ends = reviewEnds(t);
                return (
                  <article key={t.transaction_id} className={`alt-card plt-card${canPush ? " push" : ""}`}>
                    <header className="alt-head">
                      <LeagueHead
                        name={r.league.name}
                        tags={[
                          isProposed(t) ? { text: "Waiting on other team" } : { text: `Accepted · ${t.status}`, tone: "pend" as const },
                          ...(r.commish ? [{ text: "You're commish", tone: "open" as const }] : []),
                          ...(t.created ? [{ text: `proposed ${ago(t.created)}` }] : []),
                          ...(ends ? [{ text: `review ends ${new Date(ends).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" })} PT` }] : []),
                        ]}
                      />
                      <a className="alt-sleeper" href={`https://sleeper.com/leagues/${r.league.id}/trade`} target="_blank" rel="noopener noreferrer">Sleeper ↗</a>
                    </header>
                    <div className={`alt-sides n${Math.min(ids.length, 3)}`}>
                      {ids.map((id, i) => {
                        const gets = Object.entries(t.adds ?? {}).filter(([, to]) => to === id).map(([pid]) => pid);
                        const extras = [
                          ...(t.draft_picks ?? []).map(pickText).filter((x): x is NonNullable<typeof x> => !!x && x.to === id).map((x) => x.text),
                          ...(t.waiver_budget ?? []).map(faabText).filter((x): x is NonNullable<typeof x> => !!x && x.to === id).map((x) => x.text),
                        ];
                        return (
                          <div key={id} className={`alt-side${id === r.league.rosterId ? " me" : ""}`}>
                            {i > 0 && <span className="alt-x" aria-hidden>⇄</span>}
                            <div className="alt-team" title={team(id)}>
                              {team(id)} <small>get{id === r.league.rosterId ? "" : "s"}{consented.has(id) ? " · accepted" : ""}</small>
                            </div>
                            {gets.length === 0 && extras.length === 0 && <div className="alt-none">Nothing</div>}
                            {gets.map((pid) => (
                              <div key={pid} className="alt-pl">
                                <PlayerAvatar playerId={pid} pos={pmap?.[pid]?.p} size={28} />
                                <span className="alt-plname">{pmap?.[pid]?.n ?? pid}</span>
                                {pmap?.[pid]?.p && <span className="pos" style={posChipStyle(pmap[pid].p)}>{pmap[pid].p}</span>}
                                {pmap?.[pid]?.t && <span className="alt-plteam">{pmap[pid].t}</span>}
                              </div>
                            ))}
                            {extras.map((x) => <div key={x} className="plt-extra">{x}</div>)}
                          </div>
                        );
                      })}
                    </div>
                    {(canPush || st) && (
                      <footer className="plt-foot">
                        {st?.kind === "done" ? (
                          <span className="plt-ok">{st.text}</span>
                        ) : st?.kind === "busy" ? (
                          <span className="hint">Pushing through…</span>
                        ) : st?.kind === "armed" ? (
                          <>
                            <span className="hint">Process this trade now, skipping the review period?</span>
                            <button className="btn" onClick={() => pushThrough(r, t)}>Yes, push it through</button>
                            <button className="btn ghost sm" onClick={() => setAct((a) => { const n = { ...a }; delete n[t.transaction_id]; return n; })}>Cancel</button>
                          </>
                        ) : (
                          <>
                            {st?.kind === "err" && <span className="plt-err">{st.text}</span>}
                            <button className="btn" onClick={() => setAct((a) => ({ ...a, [t.transaction_id]: { kind: "armed" } }))}>Push through</button>
                          </>
                        )}
                      </footer>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
