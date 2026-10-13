// npx tsx scripts/testIrSweep.ts
import { planIrSweep, type SweepLeague } from "../lib/irSweep";

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.error("FAIL:", m)));

const rules = { settings: { reserve_slots: 3, reserve_allow_out: 1, reserve_allow_sus: 1, reserve_allow_na: 1, reserve_allow_dnr: 1, reserve_allow_cov: 0 } }; // league.settings shape
const inj: Record<string, string> = { o1: "Out", o2: "Out", ir1: "IR", q1: "Questionable", d1: "Doubtful", na1: "NA", cov1: "COV", s1: "Sus" };
const injOf = (id: string) => inj[id] ?? null;
const lg = (p: Partial<SweepLeague>): SweepLeague => ({ id: "L", name: "League", rosterId: 1, settings: rules, players: [], reserve: [], starters: [], ...p });

// 1. open spots: everyone eligible moves; Questionable / Doubtful / healthy never
{
  const [r] = planIrSweep([lg({ players: ["o1", "q1", "d1", "h1", "x"], reserve: ["x"] })], injOf);
  ok(r.open === 2 && r.move.join() === "o1", "only the Out player moves; Q/D/healthy stay");
}
// 2. more eligible than open spots: longest-term first, rest reported as IR full
{
  const [r] = planIrSweep([lg({ players: ["o1", "o2", "ir1", "a", "b"], reserve: ["a", "b"] })], injOf);
  ok(r.open === 1 && r.move.join() === "ir1", "IR status before Out when only one spot");
  ok(r.left.filter((x) => x.why === "IR full").map((x) => x.id).join() === "o1,o2", "the rest listed as IR full");
}
// 3. keep on bench + game started
{
  const [r] = planIrSweep([lg({ players: ["o1", "o2", "na1"] })], injOf, { keep: new Set(["o1"]), locked: (id) => id === "na1" });
  ok(r.move.join() === "o2", "kept and locked players don't move");
  ok(r.left.some((x) => x.id === "o1" && x.why === "kept on bench") && r.left.some((x) => x.id === "na1" && x.why === "game started"), "reasons given");
}
// 4. league rules: COV not allowed here
{
  const res = planIrSweep([lg({ players: ["cov1"] })], injOf);
  ok(res.length === 0, "a status the league's IR rules don't allow is not eligible");
}
// 5. full IR → nothing moves, all listed
{
  const [r] = planIrSweep([lg({ players: ["o1", "a", "b", "c"], reserve: ["a", "b", "c"] })], injOf);
  ok(r.open === 0 && r.move.length === 0 && r.left[0].why === "IR full", "full IR moves nobody, never drops");
}
// 6. starters flagged so the lineup slot is cleared first
{
  const [r] = planIrSweep([lg({ players: ["o1", "s1"], starters: ["o1", "zz"] })], injOf);
  ok(r.move.length === 2 && r.starting.join() === "o1", "starting players are flagged");
}
// 7. no eligible players → league not listed
ok(planIrSweep([lg({ players: ["q1", "h1"] })], injOf).length === 0, "no one eligible → not listed");

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
