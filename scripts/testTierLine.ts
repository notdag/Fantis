// The tier board's draggable tier line (lib/rankingsHelpers.ts moveTierLine). Run: npx tsx scripts/testTierLine.ts
import { moveTierLine } from "../lib/rankingsHelpers";

let pass = 0;
let fail = 0;
const ok = (c: unknown, name: string, extra = "") => (c ? pass++ : (fail++, console.log(`  FAIL  ${name} ${extra}`)));
const flat = (b: string[][]) => b.flat().join(",");
const board = [["s1", "s2"], ["a1", "a2", "a3", "a4"], ["b1", "b2", "b3"], []];

// Drag the A/B line (line 2) up two players: a3, a4 become tier B, at the top of B.
let r = moveTierLine(board, 2, { tier: 1, idx: 2 })!;
ok(r[1].join() === "a1,a2" && r[2].join() === "a3,a4,b1,b2,b3", "line up: the last players of the tier above join the tier below", JSON.stringify(r));
ok(flat(r) === flat(board), "nobody's overall order changes");
ok(board[1].length === 4, "the original board is not modified");

// Drag it down two: b1, b2 become tier A, at the bottom of A.
r = moveTierLine(board, 2, { tier: 2, idx: 2 })!;
ok(r[1].join() === "a1,a2,a3,a4,b1,b2" && r[2].join() === "b3", "line down: the first players of the tier below join the tier above", JSON.stringify(r));
ok(flat(r) === flat(board), "order unchanged going down too");

// Edges: to the very top of A (all of A becomes B) / past the end of B (all of B becomes A).
r = moveTierLine(board, 2, { tier: 1, idx: 0 })!;
ok(r[1].length === 0 && r[2].length === 7, "line to the top of the tier above empties it into the tier below");
r = moveTierLine(board, 2, { tier: 2, idx: 3 })!;
ok(r[2].length === 0 && r[1].length === 7, "line past the last player below empties that tier into the one above");

// Where it already is → unchanged.
r = moveTierLine(board, 2, { tier: 1, idx: 4 })!;
ok(JSON.stringify(r) === JSON.stringify(board), "dropping on the line's current spot (end of A) changes nothing");
r = moveTierLine(board, 2, { tier: 2, idx: 0 })!;
ok(JSON.stringify(r) === JSON.stringify(board), "…or the start of B");

// Not allowed: crossing another tier's line, the S line (nothing above S), out of range.
ok(moveTierLine(board, 2, { tier: 0, idx: 1 }) === null, "a line can't jump past another tier's line");
ok(moveTierLine(board, 0, { tier: 0, idx: 1 }) === null, "there is no line above the top tier");
ok(moveTierLine(board, 4, { tier: 3, idx: 0 }) === null, "out-of-range line is rejected");
// Into an empty tier below (line 3 = B/C, C empty): dragging down past B's end is the only place it can go.
r = moveTierLine(board, 3, { tier: 2, idx: 1 })!;
ok(r[2].join() === "b1" && r[3].join() === "b2,b3", "an empty tier below can be filled by moving its line up");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
