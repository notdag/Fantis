// Which of Sleeper's three projection columns matches a league's reception
// scoring (`scoring_settings.rec`: 0 standard, 0.5 half-PPR, 1 full PPR).
// Custom scoring (TE premium, 6-point passing TDs) is only approximated by
// these — the same documented limitation everywhere projections are used.
export type ScoringKey = "pts_ppr" | "pts_half_ppr" | "pts_std";

export function scoringKey(settings: unknown): ScoringKey {
  const ss = settings && typeof settings === "object" ? (settings as Record<string, unknown>).scoring_settings : null;
  const rec = ss && typeof ss === "object" ? (ss as Record<string, unknown>).rec : undefined;
  if (rec === 0) return "pts_std";
  if (rec === 0.5) return "pts_half_ppr";
  return "pts_ppr";
}

// Sleeper's projected points assume 4-point passing TDs. In a league that scores them differently (6 is common in
// superflex), correct a QB's projection by the difference x his projected passing TDs. Everything else is unchanged —
// other custom scoring (TE premium, bonuses) is still only approximated, as documented above.
export function projPoints(
  entry: { pts_ppr?: number; pts_half_ppr?: number; pts_std?: number; pass_td?: number } | undefined,
  settings: unknown
): number {
  if (!entry) return 0;
  const base = entry[scoringKey(settings)] ?? 0;
  const ss = settings && typeof settings === "object" ? (settings as Record<string, unknown>).scoring_settings : null;
  const td = ss && typeof ss === "object" ? (ss as Record<string, unknown>).pass_td : undefined;
  if (typeof td !== "number" || td === 4 || !entry.pass_td || base <= 0) return base;
  return base + (td - 4) * entry.pass_td;
}
