import { regularSeasonVerdict, applyWeek, bracketVerdict, weekResults, type TeamRecord } from "../lib/playoffStatus";
let n = 0, f = 0;
const ok = (c: boolean, m: string) => { n++; if (!c) { f++; console.log("FAIL", m); } };
const t = (id: number, w: number, l: number, pts = 1000): TeamRecord => ({ rosterId: id, wins: w, losses: l, ties: 0, pts });
// 8 teams, 4 make it, 14 regular weeks, 13 played.
const L = [t(1, 11, 2), t(2, 10, 3), t(3, 9, 4), t(4, 8, 5, 1200), t(5, 8, 5, 1100), t(6, 7, 6), t(7, 3, 10), t(8, 2, 11)];
ok(regularSeasonVerdict(L, 1, 4, 14).state === "in", "11-2 clinched (only 1 can reach 11)");
ok(regularSeasonVerdict(L, 4, 4, 14).state === "alive", "8-5 alive");
ok(regularSeasonVerdict(L, 6, 4, 14).state === "alive", "7-6 can tie 8 wins");
ok(regularSeasonVerdict(L, 7, 4, 14).state === "out", "3-10 out");
ok(regularSeasonVerdict(L, 1, 4, 14).seed === 1, "seed 1");
// Week final: apply results.
const res = [
  { rosterId: 4, pts: 100, oppPts: 90 }, { rosterId: 5, pts: 90, oppPts: 100 },
  { rosterId: 6, pts: 120, oppPts: 80 }, { rosterId: 3, pts: 80, oppPts: 120 },
  { rosterId: 1, pts: 100, oppPts: 99 }, { rosterId: 2, pts: 99, oppPts: 100 },
  { rosterId: 7, pts: 50, oppPts: 60 }, { rosterId: 8, pts: 60, oppPts: 50 },
];
const F = applyWeek(L, res);
ok(F.find((x) => x.rosterId === 4)!.wins === 9, "applied win");
ok(regularSeasonVerdict(F, 4, 4, 14).state === "in", "9-5 final in");
ok(regularSeasonVerdict(F, 5, 4, 14).state === "out", "8-6 out (top 4 have 9+ wins)");
ok(regularSeasonVerdict(F, 3, 4, 14).state === "in", "9-5 lower points still 4th");
ok(regularSeasonVerdict(F, 3, 4, 14).seed === 4 && regularSeasonVerdict(F, 5, 4, 14).seed === 5, "points break the 9-5 / 8-6 ties");
// Everyone makes it.
ok(regularSeasonVerdict(L, 8, 8, 14).state === "in", "all make it");
// Missing roster → alive, never hidden.
ok(regularSeasonVerdict(L, 99, 4, 14).state === "alive", "unknown roster kept");
// Ties count half.
const T = [t(1, 8, 5), { rosterId: 2, wins: 8, losses: 4, ties: 1, pts: 900 }, t(3, 1, 12), t(4, 1, 12)];
ok(regularSeasonVerdict(T, 2, 1, 14).state === "alive", "8-4-1 vs 8-5 alive");
// Bracket.
const B = [{ r: 1, m: 1, t1: 3, t2: 6, w: 3, l: 6 }, { r: 2, m: 3, t1: 1, t2: 3, w: null, l: null }, { r: 2, m: 5, t1: 6, t2: 4, w: null, l: null, p: 5 }];
ok(bracketVerdict(B, 1).state === "in", "bye team in");
ok(bracketVerdict(B, 3).state === "in", "won r1 in");
ok(bracketVerdict(B, 6).state === "out", "lost r1 out");
ok(bracketVerdict(B, 9).state === "out", "not in bracket out");
// Week pairing.
const W = weekResults([{ roster_id: 1, matchup_id: 1, points: 100 }, { roster_id: 2, matchup_id: 1, points: 90 }, { roster_id: 3, matchup_id: null, points: 0 }]);
ok(W[0].oppPts === 90 && W[1].oppPts === 100 && W[2].oppPts === null, "pairs");
console.log(`${n - f}/${n} passed`); if (f) process.exit(1);
