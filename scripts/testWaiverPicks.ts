// npx tsx scripts/testWaiverPicks.ts
import { rankFreeAgents, type PickLeague } from "../lib/waiverPicks";
import type { Ros } from "../lib/restOfSeason";

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.error("FAIL:", m)));

const ros = (pw: number, total = pw * 10): Ros => ({ total, perWeek: pw, thisWeek: pw, weeksWithProj: 10 });
const pos: Record<string, string> = { qb1: "QB", rb1: "RB", rb2: "RB", wr1: "WR", wr2: "WR", te1: "TE", faRB: "RB", faWR: "WR", faQB: "QB", faTE: "TE", hurt: "WR", bn1: "RB", bn2: "WR" };
const posOf = (id: string) => pos[id];
const R = new Map<string, Ros>([
  ["qb1", ros(20)], ["rb1", ros(14)], ["rb2", ros(9)], ["wr1", ros(15)], ["wr2", ros(8)], ["te1", ros(7)],
  ["bn1", ros(5)], ["bn2", ros(3)],
  ["faRB", ros(11)], ["faWR", ros(7.5)], ["faQB", ros(19)], ["faTE", ros(6)], ["hurt", ros(0, 0)],
]);
const lg = (p: Partial<PickLeague> = {}): PickLeague => ({
  players: ["qb1", "rb1", "rb2", "wr1", "wr2", "te1", "bn1", "bn2"],
  starters: ["qb1", "rb1", "rb2", "wr1", "wr2", "te1"],
  reserve: [],
  rosterSize: 8,
  rosterPositions: ["QB", "RB", "RB", "WR", "WR", "TE", "BN", "BN"],
  rostered: ["qb1", "rb1", "rb2", "wr1", "wr2", "te1", "bn1", "bn2"],
  ...p,
});
const pool = ["faRB", "faWR", "faQB", "faTE", "hurt"];

// 1. a real starter upgrade ranks first, with who he'd start over and by how much
{
  const r = rankFreeAgents(lg(), { pool, posOf, R });
  ok(r.picks[0].id === "faRB" && r.picks[0].up?.over === "rb2" && Math.abs((r.picks[0].up?.gain ?? 0) - 2) < 1e-9, "faRB starts over rb2, +2/wk");
  ok(r.picks[1].id === "faTE" ? false : true, "a non-upgrade never outranks an upgrade");
  ok(!r.picks.some((p) => p.id === "hurt"), "no rest-of-season projection → never suggested");
}
// 2. 1-QB league: backup QB is not a pick even with big raw points; superflex: he is
{
  const r = rankFreeAgents(lg(), { pool, posOf, R });
  ok(!r.picks.slice(0, 2).some((p) => p.id === "faQB"), "1-QB: free-agent QB below the real upgrades");
  const sf = rankFreeAgents(lg({ rosterPositions: ["QB", "RB", "RB", "WR", "WR", "SUPER_FLEX", "BN", "BN"], starters: ["qb1", "rb1", "rb2", "wr1", "wr2", "te1"] }), { pool, posOf, R });
  ok(sf.picks[0].id === "faQB" && sf.picks[0].up?.over === "te1", "superflex: QB starts over the weakest SF option");
}
// 3. rostered elsewhere / excluded never appear; open spots and bench order
{
  const r = rankFreeAgents(lg({ rostered: [...lg().rostered, "faRB"] }), { pool, posOf, R, exclude: new Set(["faWR"]) });
  ok(!r.picks.some((p) => p.id === "faRB" || p.id === "faWR"), "taken or excluded players skipped");
  ok(r.open === 0 && r.bench.join() === "bn2,bn1", "full roster; bench weakest first");
  const open = rankFreeAgents(lg({ rosterSize: 10 }), { pool, posOf, R });
  ok(open.open === 2, "open spots counted");
  const ir = rankFreeAgents(lg({ reserve: ["bn2"] }), { pool, posOf, R });
  ok(ir.open === 1 && !ir.bench.includes("bn2"), "IR player frees a spot and is never a drop candidate");
}
// 4. position filter + top N
{
  const r = rankFreeAgents(lg(), { pool, posOf, R, pos: "WR", top: 5 });
  ok(r.picks.length === 1 && r.picks[0].id === "faWR", "position filter");
}

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
