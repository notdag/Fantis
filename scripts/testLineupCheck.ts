// npx tsx scripts/testLineupCheck.ts
import { checkLineup, type CheckInput } from "../lib/lineupCheck";

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.error("FAIL:", m)));

const settings = { settings: { reserve_slots: 2, reserve_allow_out: 1 } };
const pos: Record<string, string> = { qb: "QB", qb2: "QB", rb1: "RB", rb2: "RB", rb3: "RB", wr1: "WR", wr2: "WR", wr3: "WR", te: "TE", irA: "WR", irB: "RB", irC: "RB" };
const base = (o: Partial<CheckInput> & { pts?: Record<string, number>; inj?: Record<string, string>; bye?: string[]; lock?: string[] }): CheckInput => {
  const pts = o.pts ?? {};
  const inj = o.inj ?? {};
  return {
    slotCodes: ["QB", "RB", "WR", "TE", "FLEX"],
    starters: ["qb", "rb1", "wr1", "te", "wr2"],
    players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te"],
    reserve: [],
    settings,
    posOf: (id) => pos[id] ?? null,
    injOf: (id) => inj[id] ?? null,
    onBye: (id) => (o.bye ?? []).includes(id),
    proj: (id) => pts[id] ?? 10,
    locked: (id) => (o.lock ?? []).includes(id),
    ...o,
  };
};
const kinds = (r: { flags: { kind: string }[] }) => r.flags.map((f) => f.kind).sort().join(",");

// 1. clean lineup → nothing
{
  const r = checkLineup(base({}));
  ok(r.flags.length === 0, `clean lineup has no flags (got ${kinds(r)})`);
}
// 2. empty slot + Out starter, with the replacement attached
{
  const r = checkLineup(base({ starters: ["qb", "rb1", "wr1", "te", "0"], inj: { rb1: "Out" }, pts: { rb2: 9 } }));
  const out = r.flags.find((f) => f.kind === "cantPlay");
  ok(r.flags.some((f) => f.kind === "empty" && f.slot === "FLEX"), "empty FLEX flagged");
  ok(!!out && out.playerId === "rb1" && out.note === "listed Out" && out.otherId === "rb2", "Out starter flagged with the bench RB as replacement");
  ok(!r.flags.some((f) => f.kind === "upgrade" && f.otherId === "rb2"), "no duplicate upgrade flag for the same swap");
}
// 3. bye
{
  const r = checkLineup(base({ bye: ["te"] }));
  ok(r.flags.some((f) => f.kind === "cantPlay" && f.playerId === "te" && f.note === "on bye"), "bye starter flagged");
}
// 4. upgrade threshold
{
  const big = checkLineup(base({ pts: { wr2: 6, wr3: 12 } }));
  const up = big.flags.find((f) => f.kind === "upgrade");
  ok(!!up && up.playerId === "wr2" && up.otherId === "wr3" && up.severity === "high", "bench WR +6 flagged as a high upgrade");
  const small = checkLineup(base({ pts: { wr2: 10, wr3: 11 } }));
  ok(!small.flags.some((f) => f.kind === "upgrade"), "a 1-point edge isn't flagged");
}
// 5. questionable and low projection
{
  const r = checkLineup(base({ inj: { wr1: "Questionable" }, pts: { te: 1.2 } }));
  ok(r.flags.some((f) => f.kind === "questionable" && f.playerId === "wr1"), "Questionable starter flagged");
  ok(r.flags.some((f) => f.kind === "lowProj" && f.playerId === "te" && f.note === "projected only 1.2"), "low projection flagged");
}
// 6. games that started are skipped
{
  const r = checkLineup(base({ inj: { rb1: "Out" }, lock: ["rb1"] }));
  ok(!r.flags.some((f) => f.playerId === "rb1"), "a locked starter is never flagged");
}
// 7. IR spots
{
  const r = checkLineup(
    base({ players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irA", "irB", "irC"], reserve: ["irA", "irB", "irC"], inj: { irB: "IR", irC: "IR" }, pts: { irA: 14, irB: 8, irC: 0 } })
  );
  const a = r.flags.find((f) => f.playerId === "irA");
  const b = r.flags.find((f) => f.playerId === "irB");
  ok(!!a && a.kind === "irActive" && a.severity === "high", "healthy player in an IR spot = high");
  ok(!!b && b.kind === "irActive" && b.severity === "med" && /projects 8/.test(b.note), "IR player Sleeper projects to play = med");
  ok(!r.flags.some((f) => f.playerId === "irC"), "IR player with no projection is fine");
}
// 8. Doubtful in an IR spot isn't called ineligible
{
  const r = checkLineup(base({ players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irA"], reserve: ["irA"], inj: { irA: "Doubtful" }, pts: { irA: 0 } }));
  ok(!r.flags.some((f) => f.playerId === "irA"), "Doubtful in IR with no projection isn't flagged");
}

// 9. Questionable starter who is also out-projected: one line, with the replacement
{
  const r = checkLineup(base({ inj: { wr2: "Questionable" }, pts: { wr2: 6, wr3: 12 } }));
  const q = r.flags.filter((f) => f.playerId === "wr2");
  ok(q.length === 1 && q[0].kind === "questionable" && q[0].otherId === "wr3" && q[0].note.includes("+6 more"), "merged into the Questionable line");
}
// 10. teamless player in IR
{
  const r = checkLineup(base({ players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irA"], reserve: ["irA"], hasTeam: (id) => id !== "irA" }));
  ok(/no NFL team/.test(r.flags.find((f) => f.playerId === "irA")?.note ?? ""), "teamless IR player told to release");
}

// 11. games that started: IR spot and bench swap-ins are skipped too
{
  const r = checkLineup(base({ players: ["qb", "qb2", "rb1", "rb2", "wr1", "wr2", "wr3", "te", "irA"], reserve: ["irA"], pts: { wr2: 6, wr3: 12, irA: 14 }, lock: ["irA", "wr3"] }));
  ok(!r.flags.some((f) => f.playerId === "irA"), "IR player whose game started is skipped");
  ok(!r.flags.some((f) => f.otherId === "wr3"), "a bench player whose game started is never suggested");
}

console.log(`lineupCheck: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
