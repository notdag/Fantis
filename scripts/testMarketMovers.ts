// Market movers (lib/marketMovers.ts). Run: npx tsx scripts/testMarketMovers.ts
import { computeMovers, MIN_BASE, type FcRow, type MarketLeague } from "../lib/marketMovers";

let pass = 0;
let fail = 0;
const ok = (c: unknown, name: string, extra = "") => (c ? pass++ : (fail++, console.log(`  FAIL  ${name} ${extra}`)));

const row = (value: number, trend: number, pos = "WR"): FcRow => ({ value, trend, name: pos + value, pos, team: "XX" });
const red = new Map<string, FcRow>([
  ["a", row(3000, 600)], // +25% (base 2400)
  ["b", row(2000, -500)], // -20% (base 2500)
  ["c", row(1500, 300)], // free in some leagues
  ["tiny", row(200, 150)], // base 50 < MIN_BASE → never shown
]);
const twoQb = new Map<string, FcRow>([
  ["a", row(4000, 800)],
  ["b", row(2000, -500)],
  ["c", row(1500, 300)],
]);
const values = new Map([["red", red], ["2qb", twoQb]]);
const L = (id: string, format: string, mine: string[], others: string[]): MarketLeague => ({ id, format, mine, rostered: new Set([...mine, ...others]) });

const { owned, free } = computeMovers(
  [L("1", "red", ["a", "b"], ["c"]), L("2", "red", ["a"], []), L("3", "2qb", ["a", "tiny"], []), L("4", "none", ["a"], [])],
  values
);
const A = owned.find((m) => m.id === "a")!;
ok(A.leagues === 3, "exposure counts only leagues with a value for him (unknown format skipped)", String(A.leagues));
ok(Math.abs(A.value - (3000 + 3000 + 4000) / 3) < 1e-9, "value is averaged across each league's own format");
ok(Math.abs(A.impact - (600 + 600 + 800)) < 1e-9, "impact sums the change over every league you hold him in");
ok(Math.abs(A.pct - A.trend / (A.value - A.trend)) < 1e-9 && A.pct > 0.2, "pct = change ÷ value 30 days ago");
const B = owned.find((m) => m.id === "b")!;
ok(B.leagues === 1 && B.pct < 0, "a faller you own once shows with a negative %");
ok(!owned.some((m) => m.id === "tiny"), `a near-zero player (value 30d ago < ${MIN_BASE}) is left out, not shown as +300%`);
const C = free.find((m) => m.id === "c")!;
ok(C.leagues === 2, "free = leagues where NOBODY rosters him (league 1 has him on another team)", String(C.leagues));
ok(!free.some((m) => m.id === "a"), "a player you own everywhere is never 'free'");
const dup = computeMovers([L("1", "red", ["a", "a"], [])], values).owned.find((m) => m.id === "a")!;
ok(dup.leagues === 1, "a player listed twice on one roster counts once");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
