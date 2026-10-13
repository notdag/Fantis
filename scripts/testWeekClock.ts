// npx tsx scripts/testWeekClock.ts
import { lineupWeek, liveWeek, pickLiveWeek } from "../lib/weekClock";

let pass = 0;
let fail = 0;
const ok = (c: boolean, m: string) => (c ? pass++ : (fail++, console.error("FAIL:", m)));
const reg = { season_type: "regular" };

// Monday night of week 5 (real Sleeper state, Oct 12 2026): week 6, display_week 5
ok(lineupWeek({ ...reg, week: 6, display_week: 5 }) === 6, "Monday night: lineup tools are on week 6");
ok(liveWeek({ ...reg, week: 6, display_week: 5 }) === 5, "Monday night: live scoreboard stays on week 5");
// Sunday: both 5
ok(lineupWeek({ ...reg, week: 5, display_week: 5 }) === 5 && liveWeek({ ...reg, week: 5, display_week: 5 }) === 5, "Sunday: week 5 everywhere");
ok(liveWeek({ ...reg, week: 6 }) === 6, "no display_week → week");
ok(lineupWeek(null) === 1 && liveWeek(null) === 1, "no state → 1");
ok(lineupWeek({ season_type: "post", week: 2, display_week: 2 }) === 1, "not regular season → 1");

const mon = { ...reg, week: 6, display_week: 5 };
ok(pickLiveWeek(mon, [{ state: "post" }, { state: "in" }]) === 5, "Monday game still on → live stays on week 5");
ok(pickLiveWeek(mon, [{ state: "post" }, { state: "post" }]) === 6, "every week-5 game final → live moves to week 6");
ok(pickLiveWeek(mon, null) === 5 && pickLiveWeek(mon, []) === 5, "unknown games → stay on week 5");
ok(pickLiveWeek({ ...reg, week: 5, display_week: 5 }, [{ state: "post" }]) === 5, "Sleeper not moved on yet → stay");

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
