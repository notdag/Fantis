"use client";

import PlayoffToggle, { PlayoffGate, PlayoffStrip } from "./PlayoffToggle";
import { keepForPlayoffs, usePlayoffScope } from "@/lib/usePlayoffStatus";
import { useEffect, useRef, useState, useMemo } from "react";
import Link, { useLinkStatus } from "next/link";
import { usePathname } from "next/navigation";
import { NAV_ENTRIES, QUICK_LINKS, GO_KEYS, isActive, type IconKey, type NavEntry } from "./managerNav";
import { useRouter } from "next/navigation";
import { rememberLeague } from "@/lib/recentLeagues";
import { LEAGUE_SUB_ROUTES, extractLeagueContext, leagueSubHref } from "./leagueSubRoutes";
import ManagerHeader, { PageTitle } from "./ManagerHeader";
import LeagueSubNavigation from "./LeagueSubNavigation";
import BottomNavBar from "./BottomNavBar";
import CommandPalette from "./CommandPalette";
import { setCompact, useCompact } from "./compactPref";
import {
  IconHome,
  IconUsers,
  IconWrench,
  IconShield,
  IconCheck,
  IconFlag,
  IconX,
  IconSearch,
} from "./MgrIcons";

const ICONS: Record<IconKey, typeof IconHome> = {
  home: IconHome,
  users: IconUsers,
  wrench: IconWrench,
  shield: IconShield,
  search: IconSearch,
  check: IconCheck,
  flag: IconFlag,
};

// Every /manager/* page is a real, uncached DB round-trip (the cookie auth
// check forces the whole tree dynamic), so a nav click can take up to ~1s
// with nothing changing on screen. Spinner is a sibling of the label, not
// nested inside it, so collapsed-rail mode can hide just the label
// (.mgrnavlabel{display:none}) while this keeps working on icon-only links.
function NavLabel({ label }: { label: string }) {
  const { pending } = useLinkStatus();
  return (
    <>
      <span className="mgrnavlabel">{label}</span>
      {pending && <span className="mgrtabspin" aria-hidden="true" />}
    </>
  );
}

function NavGroup({
  entry,
  pathname,
  collapsed,
}: {
  entry: Extract<NavEntry, { kind: "group" }>;
  pathname: string;
  collapsed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const groupActive = entry.links.some((l) => isActive(pathname, l.href));
  const Icon = ICONS[entry.icon];

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  // Same reasoning as the dropdown this replaced: the flyout doesn't unmount
  // across a route change (the sidebar persists), so it needs an explicit
  // close on navigation rather than relying on unmount.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  if (collapsed) {
    return (
      <div className="mgrnavgroup mgrnavgroup-rail" ref={ref}>
        <button
          type="button"
          className={`mgrnavlink ${groupActive ? "on" : ""}`}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={entry.label}
        >
          <Icon aria-hidden="true" />
        </button>
        {open && (
          <div className="mgrnavflyout">
            <div className="mgrnavflyouthead">{entry.label}</div>
            {entry.links.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className={`mgrtabmenuitem ${isActive(pathname, l.href) ? "on" : ""}`}
              >
                <NavLabel label={l.label} />
              </Link>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mgrnavgroup">
      <div className="mgrnavgrouplabel">{entry.label}</div>
      {entry.links.map((l) => (
        <Link
          key={l.href}
          href={l.href}
          className={`mgrnavlink mgrnavlink-sub ${isActive(pathname, l.href) ? "on" : ""}`}
        >
          <NavLabel label={l.label} />
        </Link>
      ))}
    </div>
  );
}

// Only rendered when the current route is inside a league (see
// extractLeagueContext) — shows which league you're in plus its 8 real
// sub-routes, so the sidebar itself answers "where am I" instead of that
// only living in page content. Collapsed-rail mode omits this (matches
// the existing collapsed behavior for portfolio groups: icon-only, no
// per-league flyout — the horizontal LeagueSubNavigation covers that case).
function CurrentLeagueNavGroup({
  pathname,
  collapsed,
  leagues,
}: {
  pathname: string;
  collapsed: boolean;
  leagues: { id: string; name: string }[];
}) {
  const ctx = extractLeagueContext(pathname);
  if (!ctx || collapsed) return null;
  const league = leagues.find((lg) => lg.id === ctx.leagueId);

  return (
    <div className="mgrnavgroup mgrnavgroup-league">
      <div className="mgrnavgrouplabel">{league?.name ?? "League"}</div>
      {LEAGUE_SUB_ROUTES.map((r) => {
        const href = leagueSubHref(ctx.leagueId, r.slug);
        return (
          <Link
            key={r.slug}
            href={href}
            className={`mgrnavlink mgrnavlink-sub ${ctx.section === r.slug ? "on" : ""}`}
          >
            <NavLabel label={r.label} />
          </Link>
        );
      })}
    </div>
  );
}

function NavList({
  pathname,
  collapsed,
  leagues,
}: {
  pathname: string;
  collapsed: boolean;
  leagues: { id: string; name: string }[];
}) {
  return (
    <nav className="mgrnav">
      {NAV_ENTRIES.map((e) => {
        if (e.kind === "link") {
          const Icon = ICONS[e.icon];
          return (
            <Link
              key={e.href}
              href={e.href}
              className={`mgrnavlink ${isActive(pathname, e.href) ? "on" : ""}`}
              aria-label={collapsed ? e.label : undefined}
            >
              <Icon aria-hidden="true" />
              <NavLabel label={e.label} />
            </Link>
          );
        }
        return <NavGroup key={e.label} entry={e} pathname={pathname} collapsed={collapsed} />;
      })}
      <CurrentLeagueNavGroup pathname={pathname} collapsed={collapsed} leagues={leagues} />
    </nav>
  );
}

// Command Center shell (prototype G, applied to every page): one horizontal menu where each group opens a dropdown.
// Hover or click opens it; it closes on navigation, Escape or an outside click.
function TopNav({ pathname, compact, onPicked }: { pathname: string; compact: boolean; onPicked?: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <nav className="cbs-nav" ref={ref} aria-label="Main" onMouseLeave={() => setOpen(null)}>
      {NAV_ENTRIES.map((e, i) => {
        if (e.kind === "link") {
          return (
            <span key={e.href} style={{ display: "contents" }}>
              <Link href={e.href} className={`cbs-navbtn ${isActive(pathname, e.href) ? "on" : ""}`}>
                <NavLabel label={e.label} />
              </Link>
              {/* Most-used pages straight after Command Center, one click away */}
              {i === 0 && (
                <>
                  {QUICK_LINKS.map((q) => (
                    <Link key={q.href} href={q.href} className={`cbs-navbtn cbs-quick ${isActive(pathname, q.href) ? "on" : ""}`} title={`${q.label} — shortcut: g then ${q.key}`}>
                      <NavLabel label={q.label} />
                    </Link>
                  ))}
                  <span className="cbs-navsep" aria-hidden />
                </>
              )}
            </span>
          );
        }
        const active = e.links.some((l) => isActive(pathname, l.href));
        return (
          <div key={e.label} className="cbs-navitem" onMouseEnter={() => setOpen(e.label)}>
            <button
              type="button"
              className={`cbs-navbtn ${active ? "on" : ""}`}
              aria-expanded={open === e.label}
              onClick={() => setOpen((o) => (o === e.label ? null : e.label))}
            >
              {e.label}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            {open === e.label && (
              <div className="cbs-menu">
                {e.links.map((l) => (
                  <Link key={l.href} href={l.href} className={isActive(pathname, l.href) ? "on" : ""} onClick={() => { setOpen(null); onPicked?.(); }}>
                    <span className="cbs-menutxt">
                      <NavLabel label={l.label} />
                      {l.blurb && <small>{l.blurb}</small>}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        );
      })}
      <span style={{ flex: 1 }} />
      <PlayoffToggle />
      <button
        type="button"
        className="cbs-collapse"
        onClick={() => {
          setCompact(!compact);
          onPicked?.();
        }}
        title={compact ? "Show the full header" : "Collapse the header into one slim bar (more room for your lineups)"}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
          <path d={compact ? "M6 9l6 6 6-6" : "M18 15l-6-6-6 6"} />
        </svg>
        {compact ? "Full header" : "Compact"}
      </button>
    </nav>
  );
}

// Previous / next league in A–Z order, keeping the current section (used by [ ] and the page title arrows).
export function adjacentLeagueHref(pathname: string, leagues: { id: string; name: string }[], d: 1 | -1): string | null {
  const ctx = extractLeagueContext(pathname);
  if (!ctx || leagues.length < 2) return null;
  const i = leagues.findIndex((l) => l.id === ctx.leagueId);
  if (i < 0) return null;
  const next = leagues[(i + d + leagues.length) % leagues.length];
  return leagueSubHref(next.id, ctx.section);
}

// Thin amber bar at the very top while a page is loading (manager pages are a ~1s server round-trip). Starts on a click of
// an internal /manager link (or a "fantis:nav-start" event from keyboard shortcuts), finishes when the address changes.
function NavProgress({ pathname }: { pathname: string }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const startedOn = useRef<string | null>(null);
  useEffect(() => {
    const start = () => {
      startedOn.current = window.location.pathname;
      setState("busy");
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a");
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const href = a.getAttribute("href") ?? "";
      if (!href.startsWith("/manager")) return;
      const url = new URL(href, window.location.origin);
      if (url.pathname === window.location.pathname) return; // same page (query/hash only): no server load
      start();
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("fantis:nav-start", start);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("fantis:nav-start", start);
    };
  }, []);
  useEffect(() => {
    if (state !== "busy") return;
    if (startedOn.current !== null && pathname !== startedOn.current) {
      setState("done");
      const t = window.setTimeout(() => setState("idle"), 350);
      return () => window.clearTimeout(t);
    }
    const t = window.setTimeout(() => setState("idle"), 12000); // never stick
    return () => window.clearTimeout(t);
  }, [pathname, state]);
  if (state === "idle") return null;
  return <div className={`cbs-progress ${state}`} role="progressbar" aria-label="Loading page" />;
}

// Small round button that appears once you've scrolled a long page; takes you back to the top.
function BackToTop() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const on = () => setShow(window.scrollY > 900);
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  if (!show) return null;
  return (
    <button
      type="button"
      className="cbs-totop"
      onClick={() => window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}
      aria-label="Back to top"
      title="Back to top"
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M12 19V5M5 12l7-7 7 7" />
      </svg>
    </button>
  );
}

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="modalbg" onClick={onClose}>
      <div className="cbs-keys" role="dialog" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="cbs-keyshead">
          <b>Keyboard shortcuts</b>
          <button type="button" className="pf-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        <p className="cbs-keysnote">Press <kbd>g</kbd> then a letter to jump to a page.</p>
        <ul>
          {GO_KEYS.map((k) => (
            <li key={k.key}>
              <span><kbd>g</kbd> <kbd>{k.key}</kbd></span>
              {k.label}
            </li>
          ))}
          <li><span><kbd>/</kbd> or <kbd>⌘K</kbd></span>Search leagues and players</li>
          <li><span><kbd>?</kbd></span>Show this list</li>
          <li><span><kbd>[</kbd> <kbd>]</kbd></span>Previous / next league (on a league page)</li>
          <li><span><kbd>←</kbd> <kbd>→</kbd></span>Previous / next league on Set lineups</li>
        </ul>
      </div>
    </div>
  );
}

export default function ManagerShell({
  children,
  leagues: allLeagues,
  lastSyncedAt,
}: {
  children: React.ReactNode;
  leagues: { id: string; name: string }[];
  lastSyncedAt: string | null;
}) {
  const pathname = usePathname();
  const inLeague = extractLeagueContext(pathname)?.leagueId ?? null;
  // League switcher, search and [ ] follow "Playoffs only" too; the league you're looking at always stays.
  const poMap = usePlayoffScope().map;
  const leagues = useMemo(
    () => (poMap ? allLeagues.filter((l) => l.id === inLeague || keepForPlayoffs(poMap, l.id)) : allLeagues),
    [allLeagues, poMap, inLeague]
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const compact = useCompact();
  const [menuOpen, setMenuOpen] = useState(false);

  const router = useRouter();
  const [helpOpen, setHelpOpen] = useState(false);
  // Keyboard: "g" then a key jumps to a page, "/" opens search, "?" lists the shortcuts. Ignored while typing in a box.
  useEffect(() => {
    let gAt = 0;
    const typing = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      if (e.key === "Escape") return setHelpOpen(false);
      if (e.key === "?") {
        e.preventDefault();
        return setHelpOpen((v) => !v);
      }
      if (e.key === "/") {
        e.preventDefault();
        return setPaletteOpen(true);
      }
      if (e.key === "g") {
        gAt = Date.now();
        return;
      }
      if (Date.now() - gAt < 1500) {
        gAt = 0;
        const hit = GO_KEYS.find((k) => k.key === e.key.toLowerCase());
        if (hit) {
          e.preventDefault();
          setHelpOpen(false);
          window.dispatchEvent(new Event("fantis:nav-start"));
          router.push(hit.href);
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  // [ and ] on a league page: previous / next league (same section), in the switcher's A–Z order.
  const leaguesRef = useRef(leagues);
  const pathRef = useRef(pathname);
  useEffect(() => {
    leaguesRef.current = leagues;
    pathRef.current = pathname;
  });
  useEffect(() => {
    const typing = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "[" && e.key !== "]") || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      const href = adjacentLeagueHref(pathRef.current, leaguesRef.current, e.key === "]" ? 1 : -1);
      if (href) {
        e.preventDefault();
        router.push(href);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  // Remember leagues you open, so the league switcher can list them first.
  useEffect(() => {
    const ctx = extractLeagueContext(pathname);
    if (ctx) rememberLeague(ctx.leagueId);
  }, [pathname]);

  // Global Cmd/Ctrl+K — works from anywhere under /manager since ManagerShell
  // wraps every page. CommandPalette itself is only mounted while open (see
  // render below), so this is the one place that has to listen at all times.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);


  useEffect(() => {
    setDrawerOpen(false);
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  return (
    <div className={`cbs ${compact ? "cbs-compact" : ""} ${menuOpen ? "cbs-menuopen" : ""}`}>
      <ManagerHeader
        leagues={leagues}
        lastSyncedAt={lastSyncedAt}
        onSearch={() => setPaletteOpen(true)}
        onMenu={() => setDrawerOpen(true)}
        compact={compact}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((v) => !v)}
      />
      <TopNav pathname={pathname} compact={compact} onPicked={() => setMenuOpen(false)} />
      {compact && menuOpen && <div className="cbs-menuscrim" onClick={() => setMenuOpen(false)} aria-hidden />}

      <div
        className={`mgrdrawerbackdrop ${drawerOpen ? "mgropen" : ""}`}
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />
      <div
        className={`mgrdrawer ${drawerOpen ? "mgropen" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Sleeper Manager navigation"
      >
        <div className="mgrdrawerhead">
          <div className="mgrsidebarbrand">
            <div className="mark">F</div>
            <b>Fantis</b>
          </div>
          <button type="button" className="mgrdrawerclose" onClick={() => setDrawerOpen(false)} aria-label="Close menu">
            <IconX />
          </button>
        </div>
        <PlayoffToggle drawer />
        <NavList pathname={pathname} collapsed={false} leagues={leagues} />
      </div>

      <div className="cbs-main">
        <PlayoffStrip />
        <PageTitle leagues={leagues} />
        <LeagueSubNavigation />
        {/* A single league's own pages aren't filtered */}
        <PlayoffGate skip={inLeague != null}>{children}</PlayoffGate>
      </div>
      <BottomNavBar onOpenMore={() => setDrawerOpen(true)} />
      <BackToTop />
      <NavProgress pathname={pathname} />
      {helpOpen && <ShortcutHelp onClose={() => setHelpOpen(false)} />}
      {paletteOpen && <CommandPalette leagues={leagues} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}
