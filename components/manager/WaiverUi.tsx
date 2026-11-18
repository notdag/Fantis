"use client";

// Shared pieces for the card-style waiver / IR tools (Waiver plan look, `.wpc-*` styles in app/manager/manager.css):
// a league header with its #number first, a player card (photo, name, position chip, team, injury, points), an in-page
// picker list, and a −/$/+ bid stepper. Presentation only — no data loading, no Sleeper calls.
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { PlayerMap } from "@/lib/types";
import { posChipStyle } from "@/lib/players";
import { PlayerAvatar } from "./Avatar";
import type { WaiverInfo } from "@/lib/useWaiverStatus";

// "FA" (instant add) or "Claim" (on waivers) next to a player's name. Nothing while the league's transactions are loading
// or couldn't be read.
export function WaiverTag({ info }: { info?: WaiverInfo | null }) {
  if (!info || info.kind === "unknown") return null;
  return info.kind === "fa" ? (
    <span className="wpc-wt fa" title="Free agent: added instantly, no claim needed">FA</span>
  ) : (
    <span className="wpc-wt claim" title={`On waivers: needs a claim (clears in about ${info.hoursLeft}h)`}>Claim</span>
  );
}

export function LeagueHead({
  name,
  href,
  tags,
  children,
}: {
  name: string;
  href?: string;
  tags?: { text: React.ReactNode; tone?: "open" | "pend" | "bad"; title?: string }[];
  children?: React.ReactNode;
}) {
  const num = name.match(/#\s?(\d{1,4})/);
  const rest = num ? name.replace(num[0], "").replace(/\s{2,}/g, " ").trim() : name;
  const label = (
    <>
      {num && <b>#{num[1]}</b>} <span>{rest}</span>
    </>
  );
  return (
    <div className="wpc-lg">
      {href ? (
        <Link href={href} title={name}>{label}</Link>
      ) : (
        <span className="wpc-lgname" title={name}>{label}</span>
      )}
      {tags && tags.length > 0 && (
        <div className="wpc-tags">
          {tags.map((t, i) => (
            <span key={i} className={t.tone ? `t-${t.tone}` : ""} title={t.title}>
              {t.text}
            </span>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

export type CardVariant = "add" | "drop" | "ir" | "open" | "need" | "plain";

// One player as a card. Pass `onClick` to make it a button (shows a caret); `id` null renders the empty state (`title`/`sub`).
export function PlayerCard({
  id,
  pmap,
  verb,
  variant = "plain",
  pts,
  ptsLabel = "pts/wk",
  title,
  sub,
  onClick,
  disabled,
  expanded,
  rank,
  tag,
}: {
  id: string | null;
  pmap: PlayerMap | null;
  verb?: string;
  variant?: CardVariant;
  pts?: number | null;
  ptsLabel?: string;
  title?: React.ReactNode; // empty state
  sub?: React.ReactNode; // overrides the team/injury line
  onClick?: () => void;
  disabled?: boolean;
  expanded?: boolean;
  rank?: number;
  tag?: React.ReactNode; // shown after the name (e.g. <WaiverTag>)
}) {
  const e = id ? pmap?.[id] : undefined;
  const body = (
    <>
      {verb && <span className="wpc-verb">{verb}</span>}
      {rank != null && <span className="wpc-rank">{rank}</span>}
      {id && <PlayerAvatar playerId={id} pos={e?.p} size={40} />}
      <div className="wpc-pinfo">
        <b>{id ? e?.n ?? id : title}{tag ? <> {tag}</> : null}</b>
        <span>
          {sub ??
            (id ? (
              <>
                <i className="pos" style={posChipStyle(e?.p ?? "")}>{e?.p}</i> {e?.t || "FA"}
                {e?.inj ? <em> {e.inj}</em> : null}
              </>
            ) : null)}
        </span>
      </div>
      {pts != null && (
        <div className="wpc-pts">
          <b>{pts.toFixed(1)}</b>
          <small>{ptsLabel}</small>
        </div>
      )}
      {onClick && (
        <svg className="wpc-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
          <path d="M6 9l6 6 6-6" />
        </svg>
      )}
    </>
  );
  const cls = `wpc-player ${variant}`;
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} disabled={disabled} aria-expanded={expanded} aria-haspopup="listbox">
      {body}
    </button>
  ) : (
    <div className={cls}>{body}</div>
  );
}

export interface PickOption {
  id: string; // "" = the "none" option
  label?: React.ReactNode; // for id ""
  hint?: React.ReactNode;
  pts?: number | null;
  tone?: "up" | "bad";
  tag?: React.ReactNode;
}

// A player card that opens an in-page list to choose from (closes on pick, outside click or Escape).
export function PickerCard({
  value,
  options,
  onPick,
  pmap,
  verb,
  variant,
  pts,
  ptsLabel,
  emptyTitle,
  emptySub,
  disabled,
  searchable,
  searchFn,
  hint,
}: {
  value: string; // "" = none
  options: PickOption[];
  onPick: (id: string) => void;
  pmap: PlayerMap | null;
  verb: string;
  variant: CardVariant;
  pts?: number | null;
  ptsLabel?: string;
  emptyTitle: string;
  emptySub?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchFn?: (q: string) => PickOption[];
  hint?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const shown = searchable && q.trim().length >= 2 && searchFn ? searchFn(q) : options;
  return (
    <div className="wpc-dropwrap" ref={ref}>
      <PlayerCard
        id={value || null}
        pmap={pmap}
        verb={verb}
        variant={value ? variant : variant === "drop" ? "need" : variant}
        pts={value ? pts : null}
        ptsLabel={ptsLabel}
        title={emptyTitle}
        sub={value ? undefined : emptySub}
        onClick={() => (setQ(""), setOpen((o) => !o))}
        disabled={disabled}
        expanded={open}
      />
      {open && (
        <div className={`wpc-menu${searchable ? " wide" : ""}`} role="listbox" aria-label={verb}>
          {searchable && (
            <label className="wpc-menusearch">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
                <path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16ZM21 21l-4.3-4.3" />
              </svg>
              <input autoFocus placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          )}
          {shown.map((o) => {
            const e = o.id ? pmap?.[o.id] : undefined;
            return (
              <button
                key={o.id || "none"}
                role="option"
                aria-selected={o.id === value}
                className={o.id === value ? "on" : ""}
                onClick={() => {
                  onPick(o.id);
                  setOpen(false);
                }}
              >
                {o.id ? <PlayerAvatar playerId={o.id} pos={e?.p} size={28} /> : <span className="wpc-menunone">—</span>}
                <span className="wpc-menutxt">
                  <b>{o.id ? e?.n ?? o.id : o.label}{o.tag ? <> {o.tag}</> : null}</b>
                  <small>
                    {o.id ? (
                      <>
                        {e?.p} · {e?.t || "FA"}
                        {e?.inj ? <em> · {e.inj}</em> : null}
                      </>
                    ) : null}
                    {o.hint ? <span className={o.tone === "up" ? "wpc-menuup" : o.tone === "bad" ? "wpc-menubad" : ""}>{o.id ? " · " : ""}{o.hint}</span> : null}
                  </small>
                </span>
                {o.pts != null && <span className="wpc-menupts">{o.pts.toFixed(1)}</span>}
              </button>
            );
          })}
          {shown.length === 0 && <p className="wpc-menuempty">{searchable && q.trim().length >= 2 ? "Nobody by that name here." : "Nobody to pick here."}</p>}
          {hint && q.trim().length < 2 && <p className="wpc-menuhint">{hint}</p>}
        </div>
      )}
    </div>
  );
}

export function BidStepper({
  value,
  min,
  max,
  onChange,
  disabled,
  label,
  left,
}: {
  value: number;
  min: number;
  max: number | null;
  onChange: (v: number) => void;
  disabled?: boolean;
  label: string;
  left?: number | null; // shown under the stepper
}) {
  const clamp = (v: number) => Math.max(min, max != null ? Math.min(v, max) : v);
  return (
    <div className="wpc-bidcol">
      <div className="wpc-stepper">
        <button type="button" disabled={disabled || value <= min} onClick={() => onChange(clamp(value - 1))} aria-label="Lower bid">−</button>
        <span className="wpc-money">
          $<input
            inputMode="numeric"
            value={value}
            disabled={disabled}
            aria-label={label}
            onChange={(e) => onChange(clamp(Number(e.target.value.replace(/\D/g, "") || 0)))}
          />
        </span>
        <button type="button" disabled={disabled || (max != null && value >= max)} onClick={() => onChange(clamp(value + 1))} aria-label="Raise bid">+</button>
      </div>
      {left != null && <small className={`wpc-left${left < min ? " bad" : ""}`}>${left} left</small>}
    </div>
  );
}

// Custom checkbox (same look as the Waiver plan's).
export function CardCheck({ on, onToggle, disabled, label, title }: { on: boolean; onToggle: () => void; disabled?: boolean; label: string; title?: string }) {
  return (
    <button type="button" role="checkbox" aria-checked={on} aria-label={label} className={`wpc-check${on ? " is-on" : ""}`} disabled={disabled} onClick={onToggle} title={title}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
    </button>
  );
}

export function SwapArrow() {
  return (
    <svg className="wpc-arrow" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M7 7h11l-3-3M17 17H6l3 3" />
    </svg>
  );
}

// A compact player chip (photo, name, one short line under it) for dense rows such as lineup swaps.
export function MiniPlayer({ id, pmap, sub, empty = "Empty slot" }: { id: string | null; pmap: PlayerMap | null; sub?: React.ReactNode; empty?: string }) {
  const e = id ? pmap?.[id] : undefined;
  return (
    <span className={`wpc-mini${id ? "" : " none"}`}>
      {id ? <PlayerAvatar playerId={id} pos={e?.p} size={28} /> : <span className="wpc-mininone" aria-hidden>—</span>}
      <span className="wpc-minitxt">
        <b>{id ? e?.n ?? id : empty}</b>
        {sub != null && <small>{sub}</small>}
      </span>
    </span>
  );
}

// One lineup change: slot badge · who leaves the slot → who takes it · why.
export function SwapLine({
  slot,
  outId,
  inId,
  pmap,
  outSub,
  inSub,
  why,
  whyTone,
}: {
  slot: string;
  outId: string | null;
  inId: string | null;
  pmap: PlayerMap | null;
  outSub?: React.ReactNode;
  inSub?: React.ReactNode;
  why?: React.ReactNode;
  whyTone?: "up" | "hurt" | "down" | "";
}) {
  return (
    <div className="wpc-sw">
      <span className="wpc-slot">{slot}</span>
      <MiniPlayer id={outId} pmap={pmap} sub={outSub} />
      <svg className="wpc-swarrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-label="replaced by">
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
      <MiniPlayer id={inId} pmap={pmap} sub={inSub} />
      {why ? <span className={`wpc-why sm ${whyTone ?? ""}`}>{why}</span> : <span />}
    </div>
  );
}
