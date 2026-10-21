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

  // Sleeper has no "edit bid" call: changing a bid = cancel the claim, then place the same add/drop again at the new
  // bid. The re-placed claim goes to the END of your claim order in this league (said on the page).
  const saveBid = async (c: Claim) => {
    if (!token || !c.addId) return;
    const bid = bids[c.key];
    if (bid == null || bid === c.bid) return;
    const name = nm(c.addId) ?? c.addId;
    setBusy(c.key);
    setNote(null);
    try {
      await cancelWaiverClaim(token, { leagueId: c.leagueId, transactionId: c.transactionId, leg: c.leg });
    } catch (e) {
      setNote({ ok: false, text: `Bid not changed — cancelling the old claim failed: ${e instanceof Error ? e.message : String(e)}. Nothing changed.` });
      setBusy(null);
      return;
    }
    try {
      await claimWaiver(token, { leagueId: c.leagueId, rosterId, addPlayerId: c.addId, dropPlayerId: c.dropId ?? undefined, bid });
      setNote({ ok: true, text: `✓ ${name} re-placed at ${bid} (now last in your claim order here).` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "submitted", leagueId, leagueName: props.leagueName, playerId: c.addId, playerName: name, action: `Change bid ${c.bid ?? 0} → ${bid}` }]);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setNote({ ok: false, text: `The old claim for ${name} was cancelled, but placing it again at ${bid} failed: ${m}. Add him again with + Add player.` });
      void logActivity([{ kind: "execute", tool: "lineup", status: "failed", leagueId, leagueName: props.leagueName, playerId: c.addId, playerName: name, action: "Change bid", message: m }]);
    } finally {
      setBids((b) => {
        const n = { ...b };
        delete n[c.key];
        return n;
      });
      setBusy(null);
      setBump((b) => b + 1);
    }
  };
  const minBid = props.bidMin ?? 0;
  const maxBid = props.faabLeft ?? null;

  return (
    <div className="sl-claims">
      <div className="sl-head">
        <span>
          PENDING CLAIMS
          <small>
            {claims == null ? (err ? "" : "Reading your claims from Sleeper…") : claims.length === 0 ? "None in this league." : `${claims.length} in this league · in the order you placed them`}
          </small>
        </span>
        <button type="button" className="link" onClick={() => setBump((b) => b + 1)}>Refresh</button>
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
                    <label className="sl-claim-bidedit" title={`Change the bid (cancels this claim and places it again — it moves to the end of your claim order)${maxBid != null ? ` · ${maxBid} FAAB left` : ""}`}>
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
                    `${c.bid}`
                  ) : (
                    "—"
                  )}
                </span>
                <span className="sl-claim-act">
                  {bids[c.key] != null && bids[c.key] !== c.bid && (
                    <button type="button" className="btn sm" disabled={busy != null} onClick={() => void saveBid(c)}>
                      {busy === c.key ? "Saving…" : `Save ${bids[c.key]}`}
                    </button>
                  )}
                  {armed === c.key ? (
                    <>
                      <button type="button" className="btn sm" disabled={busy === c.key} onClick={() => void cancel(c)}>{busy === c.key ? "Cancelling…" : "Yes, cancel"}</button>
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
