// Nav data + active-route logic shared by the sidebar (ManagerShell.tsx)
// and its mobile-drawer/collapsed-rail-flyout variants — one source of
// truth instead of three copies. Same 3 real route groups + Today
// established in the earlier navigation-cleanup increment (previously
// lived in MgrTabs.tsx, which this replaces); every href here is a real,
// working route with real data — nothing added for pages that don't
// exist yet (Standings/Draft Results/Settings).
export type IconKey = "home" | "users" | "wrench" | "shield" | "search" | "check" | "flag";

export type NavEntry =
  | { kind: "link"; icon: IconKey; label: string; href: string }
  | { kind: "group"; icon: IconKey; label: string; links: { href: string; label: string; blurb?: string }[] };

export const NAV_ENTRIES: NavEntry[] = [
  { kind: "link", icon: "home", label: "Command Center", href: "/manager" },
  // 2026-10 trim (owner): only the pages used week to week are in the menu. Everything else still exists and is
  // reachable from "More" (/manager/more): Matchups, Review queue, Alerts, Transactions, History, Activity log.
  {
    kind: "group",
    icon: "users",
    label: "League Manager",
    links: [
      { href: "/manager/gameday", label: "Game day checklist", blurb: "Who can't play, game-time calls, next lock" },
      { href: "/manager/live", label: "Live scores", blurb: "Every matchup this week, live win chances" },
      { href: "/manager/lineup", label: "Set lineups", blurb: "One league at a time, Sleeper-style" },
      { href: "/manager/lineups", label: "Lineups & weekly planner", blurb: "Optimize, Mass IR, Mass add / drop" },
      { href: "/manager/open-spots", label: "Empty roster spots", blurb: "Fill open spots, manage your claims" },
    ],
  },
  {
    kind: "group",
    icon: "search",
    label: "Player Operations",
    links: [
      { href: "/manager/available", label: "Where's he available", blurb: "Type a player, see every league he's free or on waivers in" },
      { href: "/manager/roster-counts", label: "Roster counts", blurb: "Filter leagues by how many QBs/RBs/WRs/TEs you roster" },
      { href: "/manager/player", label: "Find a player", blurb: "Where you have him, and where he's free" },
      { href: "/manager/waiver", label: "Waivers & adds", blurb: "Waiver plan, best available, pending claims" },
      { href: "/manager/inbox", label: "Trades & claims", blurb: "Offers to you, your offers, claims" },
    ],
  },
  {
    kind: "group",
    icon: "flag",
    label: "Intelligence",
    links: [
      { href: "/manager/overview", label: "Portfolio overview", blurb: "Records, playoff outlook, league breakdown, sync" },
      { href: "/manager/teams", label: "Leagues & record", blurb: "Every league, filters, week-by-week strip" },
      { href: "/manager/record", label: "Weekly record", blurb: "Won / lost per week, by record" },
      { href: "/manager/playoffs", label: "Playoff odds", blurb: "Simulated chances, this week's swing" },
      { href: "/manager/market", label: "Market movers", blurb: "Rising and falling values on your teams" },
      { href: "/manager/leaguemates", label: "LeagueMates", blurb: "Managers you share leagues with" },
    ],
  },
  { kind: "link", icon: "wrench", label: "More", href: "/manager/more" },
];

// The pages that live on /manager/more instead of the menu.
export const MORE_PAGES: { href: string; label: string; blurb: string }[] = [
  { href: "/manager/matchups", label: "Matchups", blurb: "This week's opponent and projected score in every league." },
  { href: "/manager/review", label: "Review queue", blurb: "Plans drafted by the Command Center chat, waiting for you to send (or reject)." },
  { href: "/manager/actions", label: "Alerts", blurb: "Open issues found by the last sync (empty slots, injured starters…)." },
  { href: "/manager/transactions", label: "Transactions", blurb: "Completed trades, waiver claims and free-agent moves across your leagues." },
  { href: "/manager/history", label: "Alert history", blurb: "Every alert ever raised, including resolved ones." },
  { href: "/manager/activity", label: "Activity log", blurb: "Every change Fantis sent to Sleeper, and how it went." },
];

// The pages used most on game days, shown as direct links in the top menu (no dropdown) and reachable with "g" + key.
export const QUICK_LINKS: { href: string; label: string; key: string }[] = [
  { href: "/manager/gameday", label: "Game day", key: "d" },
  { href: "/manager/lineup", label: "Set lineups", key: "l" },
  { href: "/manager/live", label: "Live", key: "s" },
  { href: "/manager/waiver", label: "Waivers", key: "w" },
];

// Keyboard shortcuts: press g, then the key (anywhere under /manager, not while typing in a box).
export const GO_KEYS: { key: string; href: string; label: string }[] = [
  { key: "h", href: "/manager", label: "Command Center" },
  ...QUICK_LINKS.map((q) => ({ key: q.key, href: q.href, label: q.label === "Live" ? "Live scores" : q.label })),
  { key: "o", href: "/manager/lineups", label: "Lineups & weekly planner" },
  { key: "e", href: "/manager/open-spots", label: "Empty roster spots" },
  { key: "p", href: "/manager/player", label: "Find a player" },
  { key: "a", href: "/manager/available", label: "Where's he available" },
  { key: "t", href: "/manager/inbox", label: "Trades & claims" },
  { key: "r", href: "/manager/teams", label: "Leagues & record" },
  { key: "m", href: "/manager/more", label: "More" },
];

export function isActive(pathname: string, href: string) {
  return href === "/manager" ? pathname === "/manager" : pathname === href || pathname.startsWith(href + "/");
}
