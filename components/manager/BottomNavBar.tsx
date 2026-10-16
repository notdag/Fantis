"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isActive } from "./managerNav";
import { extractLeagueContext, leagueSubHref } from "./leagueSubRoutes";
import { IconHome, IconUsers, IconCalendar, IconCheck, IconMenu, IconFlag } from "./MgrIcons";

// Mobile-only bottom bar (<768px, see manager.css) for the 4 most-reached
// destinations — the drawer (opened via "More") still has everything else,
// this is just faster thumb-reach for the common cases. Third slot is
// context-sensitive: current league's Overview when inside a league,
// otherwise the Game day checklist.
export default function BottomNavBar({ onOpenMore }: { onOpenMore: () => void }) {
  const pathname = usePathname();
  const ctx = extractLeagueContext(pathname);
  const thirdItem = ctx
    ? { href: leagueSubHref(ctx.leagueId, "overview"), label: "League", active: true }
    : { href: "/manager/gameday", label: "Game day", active: isActive(pathname, "/manager/gameday") };

  return (
    <nav className="mgrbottomnav" aria-label="Primary">
      <Link href="/manager" className={`mgrbottomnavitem ${isActive(pathname, "/manager") ? "on" : ""}`}>
        <IconHome width={20} height={20} />
        <span>Command</span>
      </Link>
      <Link href="/manager/lineup" className={`mgrbottomnavitem ${isActive(pathname, "/manager/lineup") ? "on" : ""}`}>
        <IconUsers width={20} height={20} />
        <span>Lineups</span>
      </Link>
      <Link href={thirdItem.href} className={`mgrbottomnavitem ${thirdItem.active ? "on" : ""}`}>
        {ctx ? <IconCalendar width={20} height={20} /> : <IconCheck width={20} height={20} />}
        <span>{thirdItem.label}</span>
      </Link>
      <Link href="/manager/waiver" className={`mgrbottomnavitem ${isActive(pathname, "/manager/waiver") ? "on" : ""}`}>
        <IconFlag width={20} height={20} />
        <span>Waivers</span>
      </Link>
      <button type="button" className="mgrbottomnavitem" onClick={onOpenMore}>
        <IconMenu width={20} height={20} />
        <span>More</span>
      </button>
    </nav>
  );
}
