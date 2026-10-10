// Tests for the database-usage reductions (2026-10): the order-independent comparison the sync uses to skip unchanged
// rows (lib/managerSync.ts stableJson), and the userscript throttle (lib/automationThrottle.ts).
// Run: npx tsx scripts/testDbUsage.ts
import { stableJson } from "../lib/managerSync";
import { EMPTY_CACHE_MS, PING_WRITE_EVERY_MS, invalidateActions, knownEmpty, markEmpty, shouldWritePing } from "../lib/automationThrottle";

let pass = 0;
let fail = 0;
function ok(cond: unknown, name: string, extra = "") {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL  ${name} ${extra}`);
  }
}

// stableJson: Postgres jsonb hands objects back with its own key order, so equal content must compare equal.
ok(stableJson({ a: 1, b: { c: 2, d: [1, 2] } }) === stableJson({ b: { d: [1, 2], c: 2 }, a: 1 }), "key order doesn't matter, nested too");
ok(stableJson([1, 2]) !== stableJson([2, 1]), "array order DOES matter (starters are slot-ordered)");
ok(stableJson({ a: 1, b: undefined }) === stableJson({ a: 1 }), "an undefined field is the same as a missing one");
ok(stableJson({ a: null }) !== stableJson({ a: 0 }), "null and 0 differ");
ok(stableJson({ a: 1.5 }) !== stableJson({ a: 1.25 }), "a changed number is a change");
ok(stableJson(new Date(0)) === stableJson(new Date(0)) && stableJson(new Date(0)) !== stableJson(new Date(1)), "dates compare by instant");
ok(stableJson({ players: ["1", "2"], fpts: null }) === stableJson({ fpts: null, players: ["1", "2"] }), "roster-shaped object compares equal");

// Throttle: one ping write per window; "nothing pending" cached for a minute; queuing clears it.
const t0 = 10_000_000;
ok(shouldWritePing(t0) === true, "first ping is written");
ok(shouldWritePing(t0 + 5_000) === false, "a ping 5s later is not");
ok(shouldWritePing(t0 + PING_WRITE_EVERY_MS - 1) === false, "still inside the window");
ok(shouldWritePing(t0 + PING_WRITE_EVERY_MS) === true, "written again once the window has passed");
ok(knownEmpty(t0) === false, "nothing cached at first");
markEmpty(t0);
ok(knownEmpty(t0 + 1_000) === true, "'nothing pending' reused right after");
ok(knownEmpty(t0 + EMPTY_CACHE_MS) === false, "…and expires after the cache window");
markEmpty(t0);
invalidateActions();
ok(knownEmpty(t0 + 1_000) === false, "queuing an action clears the cache immediately");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
