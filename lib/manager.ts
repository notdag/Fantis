// Small display helpers + plain data shapes for the Sleeper Manager
// dashboard. Deliberately not the Prisma-generated model types directly —
// Prisma 7's generated types are internal (@ts-nocheck) and verbose; the
// server pages map query results into these plain shapes before handing
// them to client components, keeping the boundary simple.

export interface ManagedAccount {
  id: string;
  username: string;
  displayName: string | null;
  connectedAt: string; // ISO — Dates cross the server/client boundary as strings
  lastSyncedAt: string | null;
}

export interface ManagedLeague {
  id: string;
  accountId: string;
  accountUsername: string;
  name: string;
  season: string;
  totalRosters: number;
  status: string;
  settings: unknown;
  group: string | null;
  lastSyncedAt: string | null;
}

export interface ManagedSyncRunError {
  leagueId: string;
  leagueName?: string;
  message: string;
}

export interface ManagedSyncRun {
  id: string;
  accountId: string | null;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  leaguesSeen: number;
  leaguesOk: number;
  leaguesFailed: number;
  rostersOk: number;
  matchupsOk: number;
  draftsOk: number;
  transactionsOk: number;
  errors: ManagedSyncRunError[] | null;
}

export interface ManagedRoster {
  leagueId: string;
  rosterId: number;
  starters: string[];
  players: string[];
  reserve: string[];
  waiverPosition: number | null;
  faabUsed: number | null;
  wins: number;
  losses: number;
  ties: number;
  fpts: number | null;
  fptsAgainst: number | null;
  lastSyncedAt: string | null;
}

export interface ManagedMatchup {
  week: number;
  myPoints: number;
  myStarters: string[];
  myStartersPoints: number[];
  myProjPoints: number | null;
  myStartersProjPoints: number[];
  opponentTeamName: string | null;
  opponentPoints: number | null;
  opponentStarters: string[];
  opponentStartersPoints: number[];
  opponentProjPoints: number | null;
  opponentStartersProjPoints: number[];
}

export interface ManagedDraft {
  id: string;
  status: string;
  type: string | null;
  startTime: string | null;
}

export interface ManagedAlert {
  id: string;
  type: string;
  severity: "action_required" | "review";
  message: string;
  playerId: string | null;
  week: number;
  createdAt: string;
  resolvedAt: string | null;
  snoozedUntil: string | null;
}

export function isSnoozed(alert: ManagedAlert): boolean {
  return alert.snoozedUntil != null && new Date(alert.snoozedUntil) > new Date();
}

export interface ManagedHistoryAlert extends ManagedAlert {
  leagueId: string;
  leagueName: string;
}

export interface ManagedTransactionPlayer {
  playerId: string;
  playerName: string;
  pos: string | null;
  rosterId: number;
  teamName: string | null;
}

export interface ManagedTransaction {
  id: string;
  leagueId: string;
  leagueName: string;
  week: number;
  sleeperTransactionId: string;
  type: string;
  status: string;
  createdAt: string;
  creatorTeamName: string | null;
  rosterIds: number[];
  adds: ManagedTransactionPlayer[] | null;
  drops: ManagedTransactionPlayer[] | null;
  waiverBid: number | null;
}

// Sleeper's own transaction types, verbatim.
const TXN_TYPE_COLOR: Record<string, string> = {
  trade: "var(--amber)",
  waiver: "var(--mint)",
  free_agent: "var(--muted)",
};

// Same color-mix() chip technique as statusChipStyle() above.
export function transactionTypeChipStyle(type: string) {
  const c = TXN_TYPE_COLOR[type] ?? "var(--muted)";
  return {
    color: c,
    background: `color-mix(in srgb, ${c} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${c} 52%, transparent)`,
  };
}

export function transactionTypeLabel(type: string): string {
  switch (type) {
    case "trade":
      return "Trade";
    case "waiver":
      return "Waiver";
    case "free_agent":
      return "Free agent";
    default:
      return type;
  }
}

export interface ManagedAction {
  id: string;
  leagueId: string;
  status: "pending" | "approved" | "running" | "completed" | "failed" | "cancelled";
  targetUrl: string;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

// A ping older than this reads as "not connected". The server only records a ping every few minutes
// (lib/automationThrottle.ts — every recorded ping is a database call), so this allows two missed recordings.
const AUTOMATION_STALE_MS = 10 * 60_000;

export function automationConnected(lastPingAt: string | null | undefined): boolean {
  if (!lastPingAt) return false;
  return Date.now() - new Date(lastPingAt).getTime() < AUTOMATION_STALE_MS;
}

// Sleeper's own league status values, verbatim. Not re-validated against an
// enum in the DB (see prisma/schema.prisma) so an unrecognized future value
// from Sleeper just falls through to the default color below instead of
// breaking anything.
const STATUS_COLOR: Record<string, string> = {
  pre_draft: "var(--dim)",
  drafting: "var(--amber)",
  in_season: "var(--mint)",
  post_season: "var(--mint)",
  complete: "var(--muted)",
};

// Same color-mix() technique as posChipStyle() in lib/players.ts — a
// tinted background + border derived from the status color, text in the
// full hue, reusing the existing .pos chip class rather than a new one.
export function statusChipStyle(status: string) {
  const c = STATUS_COLOR[status] ?? "var(--muted)";
  return {
    color: c,
    background: `color-mix(in srgb, ${c} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${c} 52%, transparent)`,
  };
}

export function statusLabel(status: string): string {
  switch (status) {
    case "pre_draft":
      return "Pre-draft";
    case "drafting":
      return "Drafting";
    case "in_season":
      return "In season";
    case "post_season":
      return "Playoffs";
    case "complete":
      return "Complete";
    default:
      return status;
  }
}

// Sleeper's league `settings` blob is untyped JSON — read defensively.
// Extracted from LeagueIdentityBar.tsx (2026-08b) so the same PPR/Half-PPR/
// Standard label logic isn't duplicated for Command Center's Scoring
// column.
export function scoringFormatLabel(settings: unknown): string | null {
  if (!settings || typeof settings !== "object") return null;
  const scoringSettings = (settings as Record<string, unknown>).scoring_settings;
  const rec =
    scoringSettings && typeof scoringSettings === "object"
      ? (scoringSettings as Record<string, unknown>).rec
      : undefined;
  if (typeof rec !== "number") return null;
  if (rec === 1) return "PPR";
  if (rec === 0.5) return "Half-PPR";
  if (rec === 0) return "Standard";
  return `${rec} pt/rec`;
}

// Real `roster_positions` array from a league's raw settings JSON (e.g.
// ["QB","RB","RB","WR","WR","TE","FLEX","FLEX","BN",...]) — same
// defensive-JSON-read pattern as scoringFormatLabel()/playoffFormat()
// above. Extracted here since app/manager/[leagueId]/team/page.tsx,
// overview/page.tsx, and matchup/page.tsx each duplicated their own local
// settingsField()+array-check for this one field.
export function rosterPositionsFromSettings(settings: unknown): string[] {
  if (!settings || typeof settings !== "object") return [];
  const value = (settings as Record<string, unknown>).roster_positions;
  return Array.isArray(value) ? (value as string[]) : [];
}

// Best ball leagues auto-set lineups, so there's nothing to manage in them.
// Sleeper marks them with `best_ball: 1` inside the league's nested
// `settings` object (confirmed against real synced data — 15 of 234).
export function isBestBall(settings: unknown): boolean {
  if (!settings || typeof settings !== "object") return false;
  const inner = (settings as Record<string, unknown>).settings;
  return !!inner && typeof inner === "object" && (inner as Record<string, unknown>).best_ball === 1;
}

// Real FAAB budget for the league, or null when it isn't a FAAB league at
// all (`waiver_type` 2 = FAAB on Sleeper; 0/1 are reverse-standings/rolling
// waivers, which don't have a budget to run out of). `Roster.faabUsed`
// (already synced) is how much of it is gone; budget - used is what's left.
export function waiverBudget(settings: unknown): number | null {
  if (!settings || typeof settings !== "object") return null;
  const inner = (settings as Record<string, unknown>).settings;
  if (!inner || typeof inner !== "object") return null;
  const s = inner as Record<string, unknown>;
  if (s.waiver_type !== 2) return null;
  return typeof s.waiver_budget === "number" ? s.waiver_budget : null;
}

// A league's raw Sleeper settings JSON is several KB; the portfolio-wide
// pages (Command Center, Lineups) hand it to the browser for every one of
// 200+ leagues, which made each page ~1MB and slow to load on every click.
// Those pages only read a small fixed set of fields, so keep just those (same
// nested shape, so every reader above works unchanged). Per-league detail
// pages still get the full blob.
const SLIM_TOP_KEYS = ["avatar", "roster_positions"] as const;
const SLIM_INNER_KEYS = [
  "playoff_teams",
  "playoff_week_start",
  "playoff_round_type", // lib/playoffPairing.ts
  "reserve_slots",
  "reserve_allow_out",
  "reserve_allow_doubtful",
  "reserve_allow_sus",
  "reserve_allow_na",
  "reserve_allow_dnr",
  "reserve_allow_cov",
  "waiver_type",
  "waiver_budget",
  "waiver_bid_min",
  "waiver_clear_days", // Command Center AI: how long a dropped player stays on waivers
  "waiver_day_of_week", // lib/waiverSchedule.ts: 0 = Monday … 6 = Sunday
  "daily_waivers",
  "daily_waivers_hour", // hour of day, Pacific time (inferred — see waiverSchedule.ts)
  "best_ball",
  "taxi_slots",
] as const;

export function slimLeagueSettings(settings: unknown): unknown {
  if (!settings || typeof settings !== "object") return settings;
  const s = settings as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SLIM_TOP_KEYS) if (k in s) out[k] = s[k];
  const scoring = s.scoring_settings;
  if (scoring && typeof scoring === "object") {
    // rec picks the projection column; pass_td corrects QB projections in 6-pt passing-TD leagues (scoringKey.ts projPoints).
    const sc = scoring as Record<string, unknown>;
    const keep: Record<string, unknown> = {};
    if ("rec" in sc) keep.rec = sc.rec;
    if ("pass_td" in sc) keep.pass_td = sc.pass_td;
    if (Object.keys(keep).length) out.scoring_settings = keep;
  }
  const inner = s.settings;
  if (inner && typeof inner === "object") {
    const slim: Record<string, unknown> = {};
    for (const k of SLIM_INNER_KEYS) if (k in (inner as Record<string, unknown>)) slim[k] = (inner as Record<string, unknown>)[k];
    out.settings = slim;
  }
  return out;
}

export interface PlayoffFormat {
  playoffTeams: number | null;
  playoffWeekStart: number | null;
}

// Real Sleeper league settings — playoff_teams/playoff_week_start,
// confirmed live against a real league (`GET /league/{id}`) before this
// was written, not assumed. Used for the real Playoff % estimate on
// Command Center's Portfolio section.
export function playoffFormat(settings: unknown): PlayoffFormat {
  if (!settings || typeof settings !== "object") return { playoffTeams: null, playoffWeekStart: null };
  const s = settings as Record<string, unknown>;
  return {
    playoffTeams: typeof s.playoff_teams === "number" ? s.playoff_teams : null,
    playoffWeekStart: typeof s.playoff_week_start === "number" ? s.playoff_week_start : null,
  };
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "never";
  const date = new Date(iso);
  const ms = Date.now() - date.getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// A real "all clear" state is UI-only (absence of any Alert row for a
// league) — not a stored severity value, so it isn't in AlertSeverity.
const SEVERITY_COLOR: Record<string, string> = {
  action_required: "var(--red)",
  review: "var(--amber)",
  clear: "var(--mint)",
};

export function alertSeverityChipStyle(severity: string) {
  const c = SEVERITY_COLOR[severity] ?? "var(--muted)";
  return {
    color: c,
    background: `color-mix(in srgb, ${c} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${c} 52%, transparent)`,
  };
}

// A future date, formatted the way the dashboard's "Upcoming Drafts"
// section needs it ("Today 7:00 PM" / "Tomorrow 7:00 PM" / "Thu 7:00 PM").
export function formatUpcoming(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfDay(date) - startOfDay(now)) / dayMs);
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (diffDays === 0) return `Today ${time}`;
  if (diffDays === 1) return `Tomorrow ${time}`;
  if (diffDays > 1 && diffDays < 7) {
    return `${date.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
  }
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}
