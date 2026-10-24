// npx tsx scripts/testWaiverRule.ts — FA vs waiver rule (lib/waiverRule.ts), cases taken from real league history.
import { inferRunDays, nextRun, waiverUntil } from "../lib/waiverRule";
let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.log("FAIL", m)));
const PT = (iso: string) => Date.parse(iso + "-07:00"); // October = PDT
const weekly = { settings: { waiver_day_of_week: 2, daily_waivers: 0, daily_waivers_hour: 21 } };
const daily = { settings: { waiver_day_of_week: 1, daily_waivers: 1, daily_waivers_hour: 21 } };
const wk7 = { weekFinals: [PT("2026-10-19T17:15:00")], sundayFirsts: [PT("2026-10-25T10:00:00")] };

// weekly leagues run Wed 12:00 AM PT even when daily_waivers_hour says 21
ok(nextRun(weekly, PT("2026-10-24T12:00:00")) === PT("2026-10-28T00:00:00"), "weekly run = Wed 12 AM PT");
// dropped: free agent at the instant the clear days end (weekly)
ok(waiverUntil({ now: PT("2026-10-24T12:00:00"), dropAt: PT("2026-10-22T23:20:00"), clearDays: 2, settings: weekly, ...wk7 }) === PT("2026-10-24T23:20:00"), "Allgeier: clears 2 days after the drop processed");
// game lock: Thursday player stays on waivers until the next Wednesday run
ok(waiverUntil({ now: PT("2026-10-24T12:00:00"), clearDays: 2, settings: weekly, kickoffs: [PT("2026-10-22T17:15:00")], ...wk7 }) === PT("2026-10-28T00:00:00"), "TNF player locked to Wed");
// Sunday player before kickoff: free agent
ok(waiverUntil({ now: PT("2026-10-24T12:00:00"), clearDays: 2, settings: weekly, kickoffs: [PT("2026-10-18T10:00:00"), PT("2026-10-25T10:00:00")], ...wk7 }) <= PT("2026-10-24T12:00:00"), "Sunday player is FA on Saturday");
// week lock: after MNF kickoff everyone is on waivers until Wed, even a bye-week player
ok(waiverUntil({ now: PT("2026-10-20T10:00:00"), clearDays: 2, settings: weekly, weekFinals: [PT("2026-10-19T17:15:00")] }) === PT("2026-10-21T00:00:00"), "week lock after MNF");
// daily: runs only on inferred days (Tue/Thu/Sat 9 PM)
const proc = ["2026-10-20T21:05:00", "2026-10-20T21:06:00", "2026-10-22T21:05:00", "2026-10-22T21:07:00", "2026-10-17T21:05:00", "2026-10-17T21:04:00"].map(PT);
const days = inferRunDays(proc, daily);
ok(JSON.stringify(days) === JSON.stringify([2, 4, 6]), "daily run days Tue/Thu/Sat, got " + days);
ok(nextRun(daily, PT("2026-10-23T12:00:00"), days) === PT("2026-10-24T21:00:00"), "next daily run Sat 9 PM");
// daily: Friday = no free agency (stretch Thu→Sat run has no Sunday game) → on waivers until Sat 9 PM
ok(waiverUntil({ now: PT("2026-10-23T12:00:00"), clearDays: 2, settings: daily, runDays: days, ...wk7 }) === PT("2026-10-24T21:00:00"), "daily league: waivers on Friday");
// daily: Sunday morning after Saturday's run = free agency for players not yet kicked off
ok(waiverUntil({ now: PT("2026-10-25T08:00:00"), clearDays: 2, settings: daily, runDays: days, kickoffs: [PT("2026-10-25T13:25:00")], ...wk7 }) <= PT("2026-10-25T08:00:00"), "daily league: FA Sunday morning");
// daily: a London 6:30 AM kickoff doesn't open Saturday
ok(waiverUntil({ now: PT("2026-10-24T08:00:00"), clearDays: 2, settings: daily, runDays: [0, 1, 2, 3, 4, 5, 6], weekFinals: wk7.weekFinals, sundayFirsts: [PT("2026-10-25T10:00:00")] }) > PT("2026-10-24T08:00:00"), "London game doesn't open Saturday");
// daily: Godwin — dropped Thu 9:41 AM, 2 days → first run after Sat 9:41 AM = Sat 9 PM
ok(waiverUntil({ now: PT("2026-10-24T12:00:00"), dropAt: PT("2026-10-22T09:41:00"), clearDays: 2, settings: daily, runDays: days, ...wk7 }) >= PT("2026-10-24T21:00:00"), "Godwin waits for the Sat 9 PM run");
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
