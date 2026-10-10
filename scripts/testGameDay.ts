// lib/gameDay.ts — the Game day checklist's checks. Run: npx tsx scripts/testGameDay.ts
import { cantPlayStarters, gameTimeDecisions, nextLock, openSpotLeagues, type GameDayLeague } from "../lib/gameDay";
import type { PlayerMap } from "../lib/types";

let pass = 0, fail = 0;
const ok = (c: unknown, name: string, extra = "") => { if (c) pass++; else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };

const NOW = Date.parse("2026-10-11T15:00:00Z"); // Sunday morning
const later = "2026-10-11T20:25:00Z";
const earlier = "2026-10-11T13:30:00Z"; // already kicked off
const kick: Record<string, string> = { DAL: later, PHI: later, NYG: earlier, CAR: later };
const pm: PlayerMap = {
  out1: { n: "Out Guy", p: "WR", t: "DAL", inj: "Out" },
  dbt: { n: "Doubtful Guy", p: "RB", t: "PHI", inj: "Doubtful" },
  bye: { n: "Bye Guy", p: "TE", t: "CAR" }, // CAR on bye week 5
  q: { n: "Q Guy", p: "WR", t: "DAL", inj: "Questionable" },
  qStarted: { n: "Started Q", p: "WR", t: "NYG", inj: "Questionable" },
  outStarted: { n: "Started Out", p: "WR", t: "NYG", inj: "Out" },
  ok1: { n: "Healthy", p: "QB", t: "DAL" },
  bench: { n: "Bench Out", p: "WR", t: "DAL", inj: "Out" },
};
const rp = ["QB", "WR", "RB", "TE", "FLEX", "BN", "BN"];
const L = (id: string, starters: string[], players: string[], reserve: string[] = []): GameDayLeague => ({ id, name: id, rosterPositions: rp, starters, players, reserve });
const leagues = [
  L("a", ["ok1", "out1", "dbt", "bye", "q"], ["ok1", "out1", "dbt", "bye", "q", "bench"]),
  L("b", ["ok1", "out1", "0", "0", "qStarted"], ["ok1", "out1", "qStarted"]),
  L("c", ["ok1", "outStarted", "0", "0", "0"], ["ok1", "outStarted"]),
];

const c = cantPlayStarters(leagues, pm, 5, kick, NOW);
const ids = c.players.map((p) => p.id);
ok(ids[0] === "out1" && c.players[0].leagues.length === 2, "most-affected player first, counted across leagues", JSON.stringify(c.players));
ok(ids.includes("dbt") && ids.includes("bye"), "Doubtful and bye starters flagged");
ok(c.players.find((p) => p.id === "bye")?.why === "BYE", "bye labelled BYE");
ok(!ids.includes("outStarted"), "a player whose game already started is skipped (locked)");
ok(!ids.includes("bench"), "bench players are never flagged");
ok(!ids.includes("q"), "Questionable is not 'can't play'");
ok(c.leagueIds.size === 2 && !c.leagueIds.has("c"), "leagues to fix = a and b", [...c.leagueIds].join());
const skipped = cantPlayStarters(leagues, pm, 5, kick, NOW, (id) => id === "a");
ok(!skipped.leagueIds.has("a") && skipped.leagueIds.has("b"), "a league confirmed clean live is skipped");
ok(cantPlayStarters(leagues, pm, 6, kick, NOW).players.every((p) => p.id !== "bye"), "bye only counts in that team's bye week");

const g = gameTimeDecisions(leagues, pm, kick, NOW);
ok(g.length === 1 && g[0].id === "q" && g[0].kickoff === later, "Questionable starter listed with kickoff; started game skipped", JSON.stringify(g));

const o = openSpotLeagues(leagues);
ok(o.find((x) => x.id === "b")?.open === 4 && !o.find((x) => x.id === "a") === false, "open spots = roster size − active players", JSON.stringify(o));
ok(openSpotLeagues([L("r", [], ["x", "y", "z", "w", "v", "u", "t"], ["t"])])[0]?.open === 1, "IR doesn't count against the roster limit");

ok(nextLock(kick, NOW) === later, "next lock = earliest kickoff still ahead");
ok(nextLock({ X: earlier }, NOW) === null && nextLock(null, NOW) === null, "no lock ahead → null");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
