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
  | { kind: "group"; icon: IconKey; label: string; links: { href: string; label: string }[] };

export const NAV_ENTRIES: NavEntry[] = [
  { kind: "link", icon: "home", label: "Command Center", href: "/manager" },
  // 2026-10 trim (owner): only the pages used week to week are in the menu. Everything else still exists and is
  // reachable from "More" (/manager/more): Matchups, Review queue, Alerts, Transactions, History, Activity log.
  {
    kind: "group",
    icon: "users",
    label: "League Manager",
    links: [
      { href: "/manager/gameday", label: "Game day checklist" },
      { href: "/manager/live", label: "Live scores" },
      { href: "/manager/lineup", label: "Set lineups" },
      { href: "/manager/lineups", label: "Lineups & weekly planner" },
      { href: "/manager/open-spots", label: "Empty roster spots" },
    ],
  },
  {
    kind: "group",
    icon: "search",
    label: "Player Operations",
    links: [
      { href: "/manager/player", label: "Find a player" },
      { href: "/manager/waiver", label: "Waivers & adds" },
      { href: "/manager/inbox", label: "Trades & claims" },
    ],
  },
  {
    kind: "group",
    icon: "flag",
    label: "Intelligence",
    links: [
      { href: "/manager/teams", label: "Leagues & record" },
      { href: "/manager/record", label: "Weekly record" },
      { href: "/manager/playoffs", label: "Playoff odds" },
      { href: "/manager/market", label: "Market movers" },
      { href: "/manager/leaguemates", label: "LeagueMates" },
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

export function isActive(pathname: string, href: string) {
  return href === "/manager" ? pathname === "/manager" : pathname === href || pathname.startsWith(href + "/");
}
