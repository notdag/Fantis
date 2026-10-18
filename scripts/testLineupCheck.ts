// npx tsx scripts/testLineupCheck.ts
import { checkLineup, type CheckInput } from "../lib/lineupCheck";

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.error("FAIL:", m)));

const pos: Record<string, string> = { qb: "QB", qb2: "QB", rb1: "RB", rb2: "RB", wr1: "WR", wr2: "WR", wr3: "WR", te: "TE", te2: "TE", irWR: "WR", irTE: "TE", irRB: "RB" };
const base = (o: Partial<CheckInput> & { pts?: Record<string, number>; inj?: Record<string, string>; bye?: string[]; lock?: string[] }): CheckInput => {
  const pts = o.pts ?? {};
  const inj = o.inj ?? {};
  return {
    slotCodes: ["QB", "RB", "WR", "TE", "FLEX"],
    starters: ["qb", "rb1", "wr1", "te", "wr2"],
    players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te"],
    reserve: [],
    posOf: (id) => pos[id] ?? null,
    injOf: (id) => inj[id] ?? null,
    onBye: (id) => (o.bye ?? []).includes(id),
    proj: (id) => pts[id] ?? (["qb2", "rb2", "wr3", "te2"].includes(id) ? 5 : 10),
    locked: (id) => (o.lock ?? []).includes(id),
    ...o,
  };
};
const one = (r: { flags: { kind: string; inId: string; outId: string | null }[] }) => r.flags.map((f) => `${f.kind}:${f.inId}>${f.outId}`).join(",");

// 1. clean lineup → nothing
ok(checkLineup(base({})).flags.length === 0, "clean lineup has no flags");

// 2. positions matter: a 10-pt bench WR vs an 8.5-pt TE in the TE slot is NOT flagged (no other TE)
{
  const r = checkLineup(base({ pts: { te: 8.5, wr3: 10, wr2: 10 } }));
  ok(r.flags.length === 0, `WR never compared against the TE slot (got ${one(r)})`);
}
// 3. …but a bench WR who beats the FLEX starter by 1.5+ is
{
  const r = checkLineup(base({ pts: { wr2: 6, wr3: 12 } }));
  ok(one(r) === "bench:wr3>wr2" && r.flags[0].gain === 6, `bench WR over FLEX WR (got ${one(r)})`);
}
// 4. a bench TE who beats the starting TE is
{
  const r = checkLineup(base({ players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "te2"], pts: { te: 6, te2: 9 } }));
  ok(one(r) === "bench:te2>te", `bench TE over starting TE (got ${one(r)})`);
}
// 5. small edges are ignored
ok(checkLineup(base({ pts: { wr2: 10, wr3: 11 } })).flags.length === 0, "a 1-point edge isn't flagged");
// 6. an Out starter counts as 0 and is labelled
{
  const r = checkLineup(base({ inj: { rb1: "Out" }, pts: { rb2: 7 } }));
  ok(one(r) === "bench:rb2>rb1" && r.flags[0].outNote === "listed Out" && r.flags[0].outPts === 0, "Out starter replaced, labelled");
}
// 7. games already started: never flagged either way
{
  ok(checkLineup(base({ inj: { rb1: "Out" }, lock: ["rb1"] })).flags.length === 0, "a locked starter is left alone");
  ok(checkLineup(base({ pts: { wr2: 6, wr3: 12 }, lock: ["wr3"] })).flags.length === 0, "a bench player whose game started isn't suggested");
}
// 8. IR player projected more than a starter he could replace
{
  const players = ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irWR", "irTE"];
  const r = checkLineup(base({ players, reserve: ["irWR", "irTE"], inj: { irWR: "IR", irTE: "IR" }, pts: { wr2: 7, irWR: 14, irTE: 0 } }));
  ok(one(r) === "ir:irWR>wr2" && r.flags[0].gain === 7, `IR WR over FLEX WR (got ${one(r)})`);
}
// 9. IR TE projected 9 vs starting WR at 8 — can't play WR, starting TE 10 → nothing
{
  const players = ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irTE"];
  const r = checkLineup(base({ players, reserve: ["irTE"], inj: { irTE: "IR" }, pts: { wr1: 8, irTE: 9 } }));
  ok(!r.flags.some((f) => f.kind === "ir"), `IR TE never compared against a WR slot (got ${one(r)})`);
}
// 10. IR player only flagged when he beats the best BENCH option too
{
  const players = ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irWR"];
  const r = checkLineup(base({ players, reserve: ["irWR"], inj: { irWR: "IR" }, pts: { wr1: 13, wr2: 6, wr3: 12, irWR: 12.5 } }));
  ok(one(r) === "bench:wr3>wr2", `bench WR flagged, IR WR (+0.5 over him) not (got ${one(r)})`);
}
// 11. IR player whose game started / with no projection is ignored
{
  const players = ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irWR"];
  ok(checkLineup(base({ players, reserve: ["irWR"], pts: { wr2: 6, irWR: 14 }, lock: ["irWR"] })).flags.length === 0, "IR player whose game started is ignored");
  ok(checkLineup(base({ players, reserve: ["irWR"], pts: { wr2: 6, irWR: 0 } })).flags.length === 0, "IR player with no projection is ignored");
}

// 12. superflex chain: QB comes into SF, the SF WR slides to FLEX, the FLEX player sits — shown honestly
{
  const r = checkLineup(base({ slotCodes: ["QB", "WR", "SUPER_FLEX", "FLEX"], starters: ["qb", "wr1", "wr2", "rb1"], players: ["qb", "qb2", "wr1", "wr2", "rb1"], pts: { qb2: 20, rb1: 6 } }));
  const f = r.flags[0];
  ok(r.flags.length === 1 && f.inId === "qb2" && f.inSlot === "SUPER_FLEX" && f.outId === "rb1" && f.outSlot === "FLEX" && f.shift === true && f.slideId === "wr2" && f.gain === 14, `QB to SF, RB from FLEX, others slide (got ${JSON.stringify(f)})`);
}
// 13. direct swap: same slot, no shift
{
  const f = checkLineup(base({ pts: { wr2: 6, wr3: 12 } })).flags[0];
  ok(f.inSlot === "FLEX" && f.outSlot === "FLEX" && !f.shift, "direct FLEX swap has no shift");
}

console.log(`lineupCheck: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
