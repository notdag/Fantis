import { readdirSync, readFileSync, statSync } from "node:fs";
import { isLiveLeague } from "../lib/leagueStatus";
import { pairByBracket, playoffRules } from "../lib/playoffPairing";
import { regularSeasonVerdict, applyWeek, bracketVerdict, weekResults, fillBracket, unsettledRounds, roundName, type TeamRecord, type BracketGame } from "../lib/playoffStatus";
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
ok(bracketVerdict(B, 6).state === "out" || !!bracketVerdict(B, 6).place, "lost r1 out unless a placement game");
ok(bracketVerdict(B, 9).state === "out", "not in bracket out");
// Week pairing.
const W = weekResults([{ roster_id: 1, matchup_id: 1, points: 100 }, { roster_id: 2, matchup_id: 1, points: 90 }, { roster_id: 3, matchup_id: null, points: 0 }]);
ok(W[0].oppPts === 90 && W[1].oppPts === 100 && W[2].oppPts === null, "pairs");
// Playoff pairings from the bracket (Sleeper's week-15 rows still carried the old schedule).
const PB = [{ r: 1, m: 1, t1: 4, t2: 5, w: null, l: null }, { r: 1, m: 2, t1: 3, t2: 6, w: null, l: null }, { r: 2, m: 3, t1: 1, t2: null, w: null, l: null }, { r: 2, m: 4, t1: 2, t2: null, w: null, l: null }];
const raw = [[1, 1], [7, 1], [2, 2], [8, 2], [3, 3], [4, 3], [5, 4], [6, 4], [9, 5], [10, 5]].map(([r, m]) => ({ roster_id: r, matchup_id: m as number | null }));
const P = new Map(pairByBracket(raw, PB, 1).map((r) => [r.roster_id, r.matchup_id]));
ok(P.get(4) === P.get(5) && P.get(3) === P.get(6) && P.get(3) !== P.get(4), "bracket opponents paired");
ok(P.get(1) === null && P.get(2) === null, "byes have no opponent");
ok(P.get(7) === null && P.get(8) === null, "teams out, paired with a bye team, get none");
ok(P.get(9) === 5 && P.get(10) === 5, "two teams out keep their game");
ok(pairByBracket(raw, PB, 4) === raw, "no such round → untouched");
ok(bracketVerdict(PB, 1, 1).bye === true && bracketVerdict(PB, 4, 1).bye === false, "bye flagged");
const FIN = [{ r: 3, m: 6, t1: 1, t2: 2, w: 1, l: 2, p: 1 }];
ok(bracketVerdict(FIN, 2).state === "out", "lost the final → out");
ok(playoffRules({ settings: { playoff_week_start: 15 } }).start === 15 && playoffRules({ playoff_week_start: 15 }).start === 15, "rules from either shape");
// Sleeper moves leagues to "post_season" during the playoffs; they must still count as live everywhere.
ok(isLiveLeague("in_season") && isLiveLeague("post_season"), "in_season and post_season are live");
ok(!isLiveLeague("complete") && !isLiveLeague("pre_draft") && !isLiveLeague(null), "others are not");
const walk = (d: string): string[] => readdirSync(d).flatMap((x) => { const q = d + "/" + x; return statSync(q).isDirectory() ? walk(q) : /\.tsx?$/.test(q) ? [q] : []; });
const bad = ["app", "components", "lib"].flatMap(walk).filter((x) => /(===|!==|status:)\s*"in_season"/.test(readFileSync(x, "utf8")));
ok(bad.length === 0, "nothing compares to in_season alone: " + bad.join(", "));
// Sleeper hadn't written round 1 into any bracket on Tue Dec 22 (real #164 shape): settle it from week 15's points.
const S: BracketGame[] = [{"m":1,"r":1,"l":null,"w":null,"t1":6,"t2":5},{"m":2,"r":1,"l":null,"w":null,"t1":1,"t2":2},{"m":3,"r":2,"l":null,"w":null,"t1":11,"t2":null,"t2_from":{"w":1}},{"m":4,"r":2,"l":null,"w":null,"t1":8,"t2":null,"t2_from":{"w":2}},{"m":5,"p":5,"r":2,"l":null,"w":null,"t1":null,"t2":null,"t2_from":{"l":2},"t1_from":{"l":1}},{"m":6,"p":1,"r":3,"l":null,"w":null,"t1":null,"t2":null,"t2_from":{"w":4},"t1_from":{"w":3}},{"m":7,"p":3,"r":3,"l":null,"w":null,"t1":null,"t2":null,"t2_from":{"l":4},"t1_from":{"l":3}}];
ok(unsettledRounds(S, 2).join() === "1" && unsettledRounds(S, 1).length === 0, "round 1 unsettled before week 16");
ok(bracketVerdict(S, 5, 2).bye === false && bracketVerdict(S, 11, 2).bye === false, "round not filled in yet: nobody is on a bye");
const SF = fillBracket(S, new Map([[1, new Map([[1, 146.94], [2, 123.88], [5, 116.2], [6, 150.34]])]]));
ok(bracketVerdict(SF, 6, 2).state === "in" && bracketVerdict(SF, 6, 2).bye === false, "round-1 winner in the semis, no bye");
ok(bracketVerdict(SF, 5, 2).state === "out" && bracketVerdict(SF, 2, 2).state === "out", "round-1 losers (5th-place game) are out");
ok(!bracketVerdict(SF, 6, 2).place && !bracketVerdict(SF, 11, 2).place, "semifinal teams aren't placement teams");
const P5done = SF.map((g) => (g.p === 5 ? { ...g, w: 5, l: 2 } : g));
ok(bracketVerdict(P5done, 5, 3).state === "out" && bracketVerdict(P5done, 2, 3).state === "out", "after the 5th-place game: out");
const SEMI = SF.map((g) => (g.m === 3 ? { ...g, w: 11, l: 6 } : g.m === 4 ? { ...g, w: 1, l: 8 } : g));
const SEMIF = fillBracket(SEMI, new Map());
const FIN3 = SEMIF.map((g) => (g.p === 3 ? { ...g, w: 6, l: 8 } : g.p === 1 ? { ...g, w: 11, l: 1 } : g));
ok(bracketVerdict(FIN3, 6, 4).state === "out" && bracketVerdict(FIN3, 1, 4).state === "out", "after week 17: season over");
ok(bracketVerdict(SEMIF, 6, 3).place === 3 && bracketVerdict(SEMIF, 8, 3).place === 3 && bracketVerdict(SEMIF, 11, 3).state === "in" && !bracketVerdict(SEMIF, 11, 3).place, "semifinal losers play for 3rd");
ok(bracketVerdict(SF, 11, 2).state === "in" && bracketVerdict(SF, 11, 2).bye === false, "bye team now plays in the semis");
const PSF = new Map(pairByBracket([11, 6, 8, 1, 5, 2].map((id) => ({ roster_id: id, matchup_id: 9 })), SF, 2).map((r) => [r.roster_id, r.matchup_id]));
ok(PSF.get(11) === PSF.get(6) && PSF.get(8) === PSF.get(1) && PSF.get(5) === PSF.get(2) && PSF.get(11) !== PSF.get(8), "semifinal + 5th-place opponents");
const TIE = fillBracket(S, new Map([[1, new Map([[1, 100], [2, 100], [5, 90], [6, 80]])]]));
ok(bracketVerdict(TIE, 1, 2).state === "in" && bracketVerdict(TIE, 2, 2).state === "in", "a tie stays unsettled, never filtered out");
const DONE = fillBracket([{ ...S[0], w: 5, l: 6 }, ...S.slice(1)], new Map([[1, new Map([[5, 1], [6, 200]])]]));
ok(DONE[0].w === 5, "a round Sleeper settled is never changed");
ok(!bracketVerdict(SEMI, 11, 3).bye && !bracketVerdict(SEMI, 6, 3).bye, "semis settled but final slots blank: no bye");
ok(!bracketVerdict(SEMIF, 11, 3).bye && !bracketVerdict(SEMIF, 6, 3).bye, "week 17: final and 3rd-place teams both play");
ok(roundName(S, 1) === "Round 1" && roundName(S, 2) === "Semifinal" && roundName(S, 3) === "Final", "round names");
console.log(`${n - f}/${n} passed`); if (f) process.exit(1);
