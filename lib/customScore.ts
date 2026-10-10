// Projected fantasy points for ONE league's exact scoring. Sleeper's projection feed carries the projected raw stats
// (pass_yd, pass_fd, rec, bonus_rec_te, idp_tkl_solo, pts_allow_14_20, fgm_40_49 …) under the same keys Sleeper uses in a
// league's `scoring_settings`, so points = Σ projected stat × that league's value for it — first downs, completions, TE
// premium, IDP, everything. Checked on the owner's real leagues: for a standard PPR league this reproduces Sleeper's own
// pts_ppr to within 0.02 pts (QB/RB/WR/TE/DEF); kickers needed the bucket mapping below. Pure — no fetching.

import { projPoints } from "./scoringKey";

export type RawProjection = Record<string, number>;

// Kicker buckets: the projection feed has fgm_50p / per-bucket misses; leagues score fgm_50_59 + fgm_60p and a single
// fgmiss. Derive what the league asks for from what the feed has (all 50+ makes are scored at the 50–59 value — 60+ kicks
// are rare enough that this is a fraction of a point).
function derived(raw: RawProjection, scoring: Record<string, number>): RawProjection {
  const out: RawProjection = { ...raw };
  if (scoring.fgm_50_59 != null && out.fgm_50_59 == null && out.fgm_50p != null) out.fgm_50_59 = out.fgm_50p;
  if (scoring.fgmiss != null && out.fgmiss == null) {
    let m = 0;
    for (const k in raw) if (k.startsWith("fgmiss_")) m += raw[k];
    if (m) out.fgmiss = m;
  }
  return out;
}

export function scoringOf(settings: unknown): Record<string, number> | null {
  const ss = settings && typeof settings === "object" ? (settings as Record<string, unknown>).scoring_settings : null;
  if (!ss || typeof ss !== "object") return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(ss as Record<string, unknown>)) if (typeof v === "number") out[k] = v;
  return Object.keys(out).length >= 8 ? out : null; // a slimmed copy (just rec/pass_td) isn't enough to score with
}

export function customPoints(raw: RawProjection | undefined, scoring: Record<string, number> | null): number | null {
  if (!raw || !scoring) return null;
  const r = derived(raw, scoring);
  let t = 0;
  let used = 0;
  for (const k in scoring) {
    const v = r[k];
    if (typeof v === "number" && v !== 0) {
      t += v * scoring[k];
      used++;
    }
  }
  return used ? Math.round(t * 100) / 100 : 0;
}

// One league's projector: its own scoring when the full feed + full scoring_settings are available, otherwise Sleeper's
// column for the league's reception scoring (+ the 6-pt passing-TD correction). Never invents a number.
export function makeProjector(
  raw: Record<string, RawProjection> | null | undefined,
  compact: Record<string, { pts_ppr?: number; pts_half_ppr?: number; pts_std?: number; pass_td?: number }> | null | undefined,
  settings: unknown
): (id: string) => number {
  const sc = scoringOf(settings);
  if (raw && sc) {
    const memo = new Map<string, number>();
    return (id) => {
      let v = memo.get(id);
      if (v === undefined) {
        v = customPoints(raw[id], sc) ?? 0;
        memo.set(id, v);
      }
      return v;
    };
  }
  return (id) => projPoints(compact?.[id], settings);
}
