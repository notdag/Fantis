// npx tsx scripts/testLiveScore.ts
import { liveStatus, liveWinProb, sideLive } from "../lib/liveScore";
import { winProb } from "../lib/winProb";

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string) => {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL:", msg);
  }
};
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

const team: Record<string, string> = { a: "KC", b: "BUF", c: "DAL", d: "SF", e: "NYJ" };
const proj: Record<string, number> = { a: 20, b: 15, c: 10, d: 12, e: 8 };
const teamOf = (id: string) => team[id];
const pr = (id: string) => proj[id] ?? 0;

// 1. pre-game: everything still to play, and the chance matches the pre-game estimate
{
  const states = { KC: { state: "pre" as const, elapsed: 0 }, BUF: { state: "pre" as const, elapsed: 0 }, DAL: { state: "pre" as const, elapsed: 0 }, SF: { state: "pre" as const, elapsed: 0 } };
  const m = sideLive(["a", "b"], 0, teamOf, states, pr);
  const t = sideLive(["c", "d"], 0, teamOf, states, pr);
  ok(m.remaining === 35 && m.toPlay === 2 && m.playing === 0, "pre: full projections remain");
  ok(near(liveWinProb(m, t), winProb(35, 22) as number), "pre: same as the pre-game win chance");
  ok(liveStatus(m, t, liveWinProb(m, t)) === "upcoming", "pre: upcoming");
}

// 2. in progress: half the game left → half the projection
{
  const states = { KC: { state: "in" as const, elapsed: 0.5 }, DAL: { state: "post" as const, elapsed: 1 } };
  const m = sideLive(["a"], 12, teamOf, states, pr);
  ok(near(m.remaining, 10) && m.playing === 1 && m.toPlay === 0, "in: half projection remains, counted as playing");
  const t = sideLive(["c"], 30, teamOf, states, pr);
  ok(t.remaining === 0 && t.playing === 0, "post: nothing remains");
  const p = liveWinProb(m, t);
  ok(p < 0.1, "down 18 with 10 left to come is a long shot");
  ok(liveStatus(m, t, p) === "losing", "losing while games are on");
}

// 3. empty slots and byes add nothing
{
  const m = sideLive(["0", null, "e"], 5, teamOf, {}, pr);
  ok(m.remaining === 0 && m.toPlay === 0, "empty slot / team with no game adds nothing");
}

// 4. all done → certain result
{
  const states = { KC: { state: "post" as const, elapsed: 1 }, DAL: { state: "post" as const, elapsed: 1 } };
  const m = sideLive(["a"], 101.2, teamOf, states, pr);
  const t = sideLive(["c"], 99.9, teamOf, states, pr);
  ok(liveWinProb(m, t) === 1, "finished and ahead = 100%");
  ok(liveStatus(m, t, 1) === "won", "won");
  ok(liveWinProb(t, m) === 0 && liveStatus(t, m, 0) === "lost", "finished and behind = lost");
  const tie = sideLive(["a"], 99.9, teamOf, states, pr);
  ok(liveWinProb(tie, t) === 0.5 && liveStatus(tie, t, 0.5) === "tied", "exact tie");
}

// 5. close game in progress reads as close; bigger lead → higher chance
{
  const states = { KC: { state: "in" as const, elapsed: 0.25 }, BUF: { state: "in" as const, elapsed: 0.25 } };
  const m = sideLive(["a"], 50, teamOf, states, pr);
  const t = sideLive(["b"], 54, teamOf, states, pr); // 65 vs 65.25 projected
  const p = liveWinProb(m, t);
  ok(liveStatus(m, t, p) === "close", "close game reads close");
  const m2 = sideLive(["a"], 70, teamOf, states, pr);
  ok(liveWinProb(m2, t) > p, "a bigger lead raises the chance");
}

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
