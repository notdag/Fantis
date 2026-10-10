// lib/customScore.ts — league-exact projected points. Run: npx tsx scripts/testCustomScore.ts
import { customPoints, makeProjector, scoringOf } from "../lib/customScore";

let pass = 0, fail = 0;
const ok = (c: unknown, name: string, extra = "") => { if (c) pass++; else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };
const near = (a: number | null, b: number) => a != null && Math.abs(a - b) < 0.011;

const PPR = { pass_yd: 0.04, pass_td: 4, pass_int: -1, rush_yd: 0.1, rush_td: 6, rec: 1, rec_yd: 0.1, rec_td: 6, fum_lost: -2, pass_2pt: 2, rush_2pt: 2, rec_2pt: 2 };
const qb = { pass_yd: 250, pass_td: 2, pass_int: 1, rush_yd: 20, rush_td: 0.2, pass_fd: 12, pass_cmp: 22, pts_ppr: 20.4 };
ok(near(customPoints(qb, PPR), 10 + 8 - 1 + 2 + 1.2), "standard PPR QB = Σ stat × value");
ok(near(customPoints(qb, { ...PPR, pass_td: 6 }), 10 + 12 - 1 + 2 + 1.2), "6-pt passing TDs");
ok(near(customPoints(qb, { ...PPR, pass_fd: 0.5, pass_cmp: 0.25 }), 20.2 + 6 + 5.5), "first downs + completions count");
const te = { rec: 5, rec_yd: 50, rec_td: 0.4, bonus_rec_te: 5 };
ok(near(customPoints(te, { ...PPR, bonus_rec_te: 0.5 }), 5 + 5 + 2.4 + 2.5), "TE premium via bonus_rec_te");
const k = { fgm_20_29: 0.5, fgm_30_39: 0.5, fgm_40_49: 0.5, fgm_50p: 0.3, fgmiss_40_49: 0.1, fgmiss_50p: 0.1, xpm: 2 };
const KS = { fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50_59: 5, fgm_60p: 6, fgmiss: -1, xpm: 1, xpmiss: -1 };
ok(near(customPoints(k, KS), 1.5 + 1.5 + 2 + 1.5 - 0.2 + 2), "kicker: 50+ makes scored at 50–59, misses summed into fgmiss");
const lb = { idp_tkl_solo: 4, idp_tkl_ast: 2, idp_sack: 0.3 };
ok(near(customPoints(lb, { ...PPR, idp_tkl_solo: 1, idp_tkl_ast: 0.5, idp_sack: 4 }), 4 + 1 + 1.2), "IDP stats");
ok(customPoints(undefined, PPR) === null && customPoints(qb, null) === null, "missing data → null, never a guess");
ok(scoringOf({ scoring_settings: { rec: 1, pass_td: 6 } }) === null, "a slimmed scoring copy is not used to score");
ok(scoringOf({ scoring_settings: PPR }) !== null, "a full scoring copy is used");
// projector falls back to Sleeper's column when there's no full scoring
const p1 = makeProjector({ a: qb }, { a: { pts_ppr: 20.4, pass_td: 2 } }, { scoring_settings: { rec: 1, pass_td: 6 } });
ok(near(p1("a"), 24.4), "fallback: column + 6-pt TD correction", String(p1("a")));
const p2 = makeProjector({ a: qb }, { a: { pts_ppr: 20.4 } }, { scoring_settings: PPR });
ok(near(p2("a"), 20.2), "full scoring: league-exact (not the column)", String(p2("a")));
ok(p2("nobody") === 0, "unknown player → 0");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
