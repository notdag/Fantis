// When an unrostered player stops being "on waivers" in one league. Pure, so the hook and the validation script share it.
// Checked against every league's real transaction history (242 leagues, weeks 2–7, ~30k adds; see CLAUDE.md
// "FA vs waiver tags"):
//  • Weekly leagues process at 00:00 PT on `waiver_day_of_week` (whatever `daily_waivers_hour` says).
//    – Dropped: on waivers for `waiver_clear_days`, then a free agent at that instant.
//    – Game lock: once his team kicks off, on waivers until the next run.
//    – Week lock: once the week's final game kicks off (MNF), EVERY unrostered player is on waivers until the next run.
//  • Daily-waiver leagues process at `daily_waivers_hour` PT, only on some days (`runDays`, inferred from the league's own
//    processed claims — the `daily_waivers_days` bitmask isn't decoded). Free agency is only open in the run-to-run
//    stretch that contains the weekend's first Sunday kickoff (until the player's own kickoff); otherwise everyone
//    unrostered is on waivers until the next run. A dropped player clears at the first run after his waiver days.
import { nextWaiverRun } from "@/lib/waiverSchedule";

const DAY = 86_400_000;
const PT_WD = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short" });
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export const ptWeekday = (t: number) => WD[PT_WD.format(new Date(t))];
const PT_HR = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" });
export const ptHour = (t: number) => Number(PT_HR.format(new Date(t)));

export function isDailyWaivers(settings: unknown): boolean {
  return !!settings && typeof settings === "object" && (settings as { settings?: { daily_waivers?: unknown } }).settings?.daily_waivers === 1;
}

/** Next run strictly after t (ms), or null. Daily leagues: only on `runDays` (PT weekdays) when known. */
export function nextRun(settings: unknown, t: number, runDays?: number[] | null): number | null {
  let from = t;
  for (let i = 0; i < 9; i++) {
    const r = nextWaiverRun(settings, new Date(from));
    if (!r) return null;
    const at = r.at.getTime();
    if (!isDailyWaivers(settings) || !runDays?.length || runDays.includes(ptWeekday(at))) return at;
    from = at;
  }
  return null;
}

/** Last run at or before t. */
export function prevRun(settings: unknown, t: number, runDays?: number[] | null): number | null {
  let at = nextRun(settings, t - 8 * DAY, runDays);
  if (at == null || at > t) return null;
  for (;;) {
    const n = nextRun(settings, at, runDays);
    if (n == null || n > t) return at;
    at = n;
  }
}

/** Daily leagues: which PT weekdays waivers actually ran, from completed claims' processed times (≥2 at the run hour). */
export function inferRunDays(processedAt: number[], settings: unknown): number[] | null {
  if (!isDailyWaivers(settings)) return null;
  const hr = (settings as { settings?: { daily_waivers_hour?: number } }).settings?.daily_waivers_hour ?? 0;
  const count = new Map<number, number>();
  for (const t of processedAt) {
    const run = nextWaiverRun(settings, new Date(t - 3_600_000));
    if (!run || Math.abs(run.at.getTime() - t) > 45 * 60_000) continue; // not at the run hour
    void hr;
    const d = ptWeekday(run.at.getTime());
    count.set(d, (count.get(d) ?? 0) + 1);
  }
  const days = [...count].filter(([, n]) => n >= 2).map(([d]) => d);
  return days.length ? days.sort() : null;
}

export function waiverUntil(o: {
  now: number;
  dropAt?: number | null; // when his most recent drop in this league processed
  clearDays: number;
  settings?: unknown; // league settings ({ settings: { waiver_day_of_week, daily_waivers, daily_waivers_hour } })
  runDays?: number[] | null; // daily leagues: PT weekdays waivers run (inferRunDays)
  kickoffs?: number[]; // his team's recent kickoffs (ms)
  weekFinals?: number[]; // each NFL week's final kickoff (ms)
  sundayFirsts?: number[]; // Sunday kickoffs (ms) — any one inside the run-to-run stretch opens free agency
}): number {
  const { now, settings, runDays } = o;
  const daily = isDailyWaivers(settings);
  const next = (t: number) => (settings ? nextRun(settings, t, runDays) : null);
  let until = 0;
  if (o.dropAt != null) {
    let t = o.dropAt + o.clearDays * DAY;
    if (daily) t = next(t) ?? t;
    until = Math.max(until, t);
  }
  if (!settings) return until;
  const started = (o.kickoffs ?? []).filter((k) => k <= now);
  if (started.length) until = Math.max(until, next(Math.max(...started)) ?? 0);
  if (daily) {
    const r = prevRun(settings, now, runDays);
    const n = next(r ?? now);
    if (r != null && n != null) {
      const open = (o.sundayFirsts ?? []).some((s) => s >= r && s < n);
      if (!open) until = Math.max(until, n);
    }
  }
  const finals = (o.weekFinals ?? []).filter((k) => k <= now);
  if (finals.length) until = Math.max(until, next(Math.max(...finals)) ?? 0);
  return until;
}
