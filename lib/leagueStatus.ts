// Sleeper's league statuses: pre_draft → drafting → in_season → post_season → complete. Sleeper flips a league to
// "post_season" at its own pace once its playoffs start, and it is still being played then (lineups, waivers and IR all
// count). Never compare to "in_season" alone: use these, or leagues vanish from every page as the playoffs begin.
export const LIVE_STATUSES: string[] = ["in_season", "post_season"];
export const isLiveLeague = (status: string | null | undefined): boolean => !!status && LIVE_STATUSES.includes(status);
// For Prisma: `where: { status: LIVE_WHERE }`
export const LIVE_WHERE = { in: LIVE_STATUSES };
