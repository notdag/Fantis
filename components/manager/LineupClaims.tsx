"use client";

// "Pending claims" on the lineup screen: the waiver claims you already have in THIS league, read from Sleeper's private
// transaction feed (browser → sleeper.com with your token, same read as Trades & claims / Empty roster spots). Shows
// add / drop / bid in claim order and lets you cancel one. Nothing else is written from here.
import { useEffect, useState } from "react";
import { cancelWaiverClaim, claimWaiver, fetchLeagueTransactions } from "@/lib/sleeperWrite";
import { classifyTransactions, type Claim } from "@/lib/inbox";
import { logActivity } from "@/lib/bulkOps";
import type { PlayerMap } from "@/lib/types";
import { PlayerAvatar } from "./Avatar";

export default function LineupClaims(props: {
  leagueId: string;
  leagueName: string;
  rosterId: number;
  token: string | null;
  pmap: PlayerMap | null;
  refreshKey: number;
  /** FAAB left in this league (null = not a FAAB league) and the league's minimum bid, for the bid editor. */
  faabLeft?: number | null;
  bidMin?: number;
  onClaims: (c: Claim[] | null) => void;
}) {
  const { leagueId, rosterId, token, pmap, refreshKey, onClaims } = props;
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [bump, setBump] = useState(0);
  const [bids, setBids] = useState<Record<string, number>>({}); // edited bids, by claim key
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!token) return;
    let live = true;
    fetchLeagueTransactions(token, { leagueId, rosterId })
      .then((raw) => {
        if (!live) return;
        const c = classifyTransactions(leagueId, rosterId, raw).claims.sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
        setClaims(c);
        setErr(null);
        onClaims(c);
      })
      .catch((e) => {
        if (!live) return;
        setErr(e instanceof Error ? e.message : String(e));
        onClaims(null);
      });
    return () => {
      live = false;
    };
  }, [token, leagueId, rosterId, refreshKey, bump, onClaims]);

  // A different league opened: forget the old list straight away.
  const [shownFor, setShownFor] = useState(leagueId);
  if (shownFor !== leagueId) {
    setShownFor(leagueId);
    setClaims(null);
    setErr(null);
    setArmed(null);
    setBids({});
    setNote(null);
  }

  if (!token) return null;
  const nm = (id: string | null) => (id ? pmap?.[id]?.n ?? id : null);

  const cancel = async (c: Claim) => {
    if (!token) return;
    setBusy(c.key);
    try {
      await cancelWaiverClaim(token, { leagueId: c.leagueId, transactionId: c.transactionId, leg: c.leg });
      void logActivity([{ kind: "execute", tool: "lineup", status: "ok", leagueId, leagueName: props.leagueName, playerId: c.addId ?? undefined, playerName: nm(c.addId) ?? undefined, action: "Cancel waiver claim" }]);
      setBump((b) => b + 1);
    } catch (e) {
      setErr(`Couldn't cancel: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
      setArmed(null);
    }
  };

  // Claim order = the order claims were placed (Sleeper has no reorder / edit-bid call). To keep your claims ordered
  // highest bid first (owner, 2026-10-20: "make sure the claim order is according to the highest price"), a bid change or
  // "Order by highest bid" cancels this league's claims and places them again, highest bid first (ties keep their
  // current order). Cancels run first; anyone whose cancel fails stays where he is and is named in the result.
  const ordered = (list: Claim[]) => list.every((c, i) => i === 0 || (list[i - 1].bid ?? 0) >= (c.bid ?? 0));
  const replaceByBid = async (bidOf: (c: Claim) => number | null, label: string) => {
    if (!token || !claims) return;
    const list = claims.filter((c) => c.addId);
    setBusy("__all");
    setNote(null);
    const cancelled: Claim[] = [];
    const stuck: string[] = [];
    for (const c of list) {
      try {
        await cancelWaiverClaim(token, { leagueId: c.leagueId, transactionId: c.transactionId, leg: c.leg });
        cancelled.push(c);
      } catch {
        stuck.push(nm(c.addId) ?? c.addId!);
      }
    }
    const target = cancelled
      .map((c, i) => ({ c, i, bid: bidOf(c) }))
      .sort((a, b) => (b.bid ?? 0) - (a.bid ?? 0) || a.i - b.i);
    const failed: string[] = [];
    for (const { c, bid } of target) {
      try {
        await claimWaiver(token, { leagueId: c.leagueId, rosterId, addPlayerId: c.addId!, dropPlayerId: c.dropId ?? undefined, bid: bid ?? 0 });
      } catch (e) {
        failed.push(`${nm(c.addId)} ($${bid ?? 0}: ${e instanceof Error ? e.message : String(e)})`);
      }
    }
    const placed = target.length - failed.length;
    const order = target.filter((t) => !failed.some((f) => f.startsWith(`${nm(t.c.addId)} (`))).map((t) => `${nm(t.c.addId)} $${t.bid ?? 0}`).join(" › ");
    if (failed.length || stuck.length) {
      setNote({
        ok: false,
        text: `${label}: ${placed} of ${target.length} placed again${order ? ` (${order})` : ""}.${failed.length ? ` NOT placed again — add them back with + Add player: ${failed.join("; ")}.` : ""}${stuck.length ? ` Couldn't cancel ${stuck.join(", ")}, so ${stuck.length === 1 ? "he stays" : "they stay"} ahead of the others.` : ""}`,
      });
    } else {
      setNote({ ok: true, text: `✓ ${label}. Claim order now: ${order}.` });
    }
    void logActivity([{ kind: "execute", tool: "lineup", status: failed.length || stuck.length ? "failed" : "submitted", leagueId, leagueName: props.leagueName, action: `${label}: ${order}`, message: failed.length || stuck.length ? [...failed, ...stuck.map((s) => `${s} not cancelled`)].join("; ") : undefined }]);
    setBids({});
    setBusy(null);
    setBump((b) => b + 1);
  };
  const saveBid = async (c: Claim) => {
    const bid = bids[c.key];
    if (bid == null || bid === c.bid) return;
    await replaceByBid((x) => (x.key === c.key ? bid : x.bid), `${nm(c.addId)} bid $${c.bid ?? 0} → $${bid}, claims re-ordered by highest bid`);
  };
  const minBid = props.bidMin ?? 0;
  const maxBid = props.faabLeft ?? null;

  // Nothing pending: one quiet line, so the lineup sits higher on the screen.
  if (claims && claims.length === 0 && !err && !note) {
    return (
      <div className="sl-claims sl-claims-empty">
        <span>No pending claims in this league</span>
        <button type="button" className="link" onClick={() => setBump((b) => b + 1)}>Refresh</button>
      </div>
    );
  }
  return (
    <div className="sl-claims">
      <div className="sl-head">
        <span>
          PENDING CLAIMS
          <small>
            {claims == null ? (err ? "" : "Reading your claims from Sleeper…") : claims.length === 0 ? "None in this league." : `${claims.length} in this league · in the order you placed them${claims.some((c) => c.bid != null) ? (ordered(claims) ? " · ✓ highest bid first" : " · not in highest-bid order") : ""}`}
          </small>
        </span>
        <span style={{ display: "inline-flex", gap: 10, alignItems: "center" }}>
          {claims && claims.length > 1 && claims.some((c) => c.bid != null) && !ordered(claims) && (
            <button
              type="button"
              className="btn sm"
              disabled={busy != null}
              title="Cancels this league's claims and places them again, highest bid first (ties keep their current order)"
              onClick={() => void replaceByBid((c) => c.bid, "Re-ordered by highest bid")}
            >
              {busy === "__all" ? "Re-ordering…" : "Order by highest bid"}
            </button>
          )}
          <button type="button" className="link" onClick={() => setBump((b) => b + 1)}>Refresh</button>
        </span>
      </div>
      {err && <div className="err" style={{ margin: "6px 18px" }}>{err}</div>}
      {note && <div className={note.ok ? "sl-note ok" : "err"} style={{ margin: "6px 18px" }}>{note.text}</div>}
      {claims && claims.length > 0 && (
        <div className="sl-claimlist">
          {claims.map((c, i) => {
            const a = c.addId ? pmap?.[c.addId] : null;
            const d = c.dropId ? pmap?.[c.dropId] : null;
            return (
              <div key={c.key} className="sl-claim">
                <span className="sl-claim-n">{i + 1}</span>
                <span className="sl-claim-p">
                  <PlayerAvatar playerId={c.addId ?? ""} pos={a?.p} size={30} />
                  <span>
                    <b>+ {a?.n ?? c.addId ?? "?"}</b>
                    <small>{a?.p} · {a?.t || "FA"}{a?.inj ? ` · ${a.inj}` : ""}</small>
                  </span>
                </span>
                <span className={`sl-claim-d ${d ? "" : "none"}`}>
                  {d ? (
                    <>
                      <b>− {d.n}</b>
                      <small>{d.p} · {d.t || "FA"}</small>
                    </>
                  ) : (
                    <small>No drop — uses an open spot</small>
                  )}
                </span>
                <span className="sl-claim-bid">
                  {c.bid != null && c.addId ? (
                    <label className="sl-claim-bidedit" title={`Change the bid — your claims here are then placed again, highest bid first${maxBid != null ? ` · $${maxBid} FAAB left` : ""}`}>
                      $
                      <input
                        type="number"
                        inputMode="numeric"
                        min={minBid}
                        max={maxBid ?? undefined}
                        value={bids[c.key] ?? c.bid}
                        disabled={busy != null}
                        onChange={(e) => {
                          const v = Math.max(minBid, Math.floor(Number(e.target.value) || 0));
                          setBids((b) => ({ ...b, [c.key]: maxBid != null ? Math.min(v, maxBid) : v }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveBid(c);
                        }}
                      />
                    </label>
                  ) : c.bid != null ? (
                    `$${c.bid}`
                  ) : (
                    "—"
                  )}
                </span>
                <span className="sl-claim-act">
                  {bids[c.key] != null && bids[c.key] !== c.bid && (
                    <button type="button" className="btn sm" disabled={busy != null} onClick={() => void saveBid(c)}>
                      {busy === "__all" ? "Saving…" : `Save $${bids[c.key]}`}
                    </button>
                  )}
                  {armed === c.key ? (
                    <>
                      <button type="button" className="btn sm" disabled={busy != null} onClick={() => void cancel(c)}>{busy === c.key ? "Cancelling…" : "Yes, cancel"}</button>
                      <button type="button" className="link" onClick={() => setArmed(null)}>Keep</button>
                    </>
                  ) : (
                    <button type="button" className="btn ghost sm" onClick={() => setArmed(c.key)}>Cancel claim</button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
