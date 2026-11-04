// Is a player's "Out" tag still last week's? (owner, 2026-11-03: "auto run / optimize isn't setting the OUT players even
// though they are projected more".) Sleeper keeps a player listed Out from his last game until a new report says otherwise,
// so early in the week the tag says little about this week. Real check on Nov 3 (week 9): A.J. Brown Out, projected 13.3.
//
// The rule: an Out tag doesn't keep a player from starting while his game is more than OUT_TRUSTED_MS away and Sleeper
// projects him for it. Inside that window the tag is treated as this week's (NFL final injury reports come out about two
// days before kickoff) and he's benched as before. No known kickoff (bye, schedule not loaded) or no projection = he stays out.
export const OUT_TRUSTED_MS = 48 * 3600_000;

export function outTagIsStale(inj: string | null | undefined, kickoffIso: string | undefined, projected: number, now: number): boolean {
  if (inj !== "Out" || !kickoffIso || projected <= 0) return false;
  const t = Date.parse(kickoffIso);
  return Number.isFinite(t) && t - now > OUT_TRUSTED_MS;
}
