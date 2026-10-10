// Keeps the browser-automation userscript cheap on the database (2026-10). An open /manager tab polls the server on a
// timer; at one ping write + one "pending actions?" read every 5 seconds that was ~1,440 database calls an hour and
// used up the hosted Postgres plan's monthly allowance. Both answers are now held in this server instance's memory:
//   · the ping is written at most once every PING_WRITE_EVERY_MS ("connected" = seen within AUTOMATION_STALE_MS);
//   · "nothing is pending" is reused for EMPTY_CACHE_MS. A list WITH actions is never cached, so a finished action
//     can't be served (and opened) a second time; queuing an action on this instance clears the cache, and another
//     instance picks it up within EMPTY_CACHE_MS.
export const PING_WRITE_EVERY_MS = 4 * 60_000;
export const EMPTY_CACHE_MS = 60_000;

let lastPingWrite = 0;
let emptyUntil = 0;

export function shouldWritePing(now = Date.now()): boolean {
  if (now - lastPingWrite < PING_WRITE_EVERY_MS) return false;
  lastPingWrite = now;
  return true;
}

export const knownEmpty = (now = Date.now()) => now < emptyUntil;
export function markEmpty(now = Date.now()) {
  emptyUntil = now + EMPTY_CACHE_MS;
}
export function invalidateActions() {
  emptyUntil = 0;
}
