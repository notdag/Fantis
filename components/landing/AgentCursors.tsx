"use client";

import { useEffect, useRef, useState, type RefObject } from "react";

// "Many hands at once": small labelled cursors that glide between the demo's cards, pause, click (ripple + the card
// briefly shows done), and move on — Fantis working across several leagues in parallel. Purely decorative (aria-hidden),
// targets are any [data-target] inside the container. Paused while the visitor hovers the demo, while it's off-screen
// or the tab is hidden, and never rendered with prefers-reduced-motion.
const AGENTS = [
  { label: "Lineups", color: "#f5b82e" },
  { label: "Waivers", color: "#3ad39b" },
  { label: "IR", color: "#7fb0ff" },
];

interface Pos {
  x: number;
  y: number;
  click: number; // increments on each click so the ripple restarts
}

export default function AgentCursors({ containerRef, viewKey }: { containerRef: RefObject<HTMLElement | null>; viewKey: string }) {
  const [enabled, setEnabled] = useState(false);
  const [pos, setPos] = useState<Pos[]>(() => AGENTS.map((_, i) => ({ x: 40 + i * 90, y: 300, click: 0 })));
  const paused = useRef(false);

  useEffect(() => {
    const m = window.matchMedia("(prefers-reduced-motion: reduce)");
    const u = () => setEnabled(!m.matches);
    u();
    m.addEventListener("change", u);
    return () => m.removeEventListener("change", u);
  }, []);

  // Pause on hover, when scrolled away, or when the tab is hidden.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled) return;
    let hover = false;
    let visible = true;
    const sync = () => (paused.current = hover || !visible || document.hidden);
    const enter = () => ((hover = true), sync());
    const leave = () => ((hover = false), sync());
    const io = new IntersectionObserver(([e]) => ((visible = e.isIntersecting), sync()), { threshold: 0.2 });
    io.observe(el);
    el.addEventListener("pointerenter", enter);
    el.addEventListener("pointerleave", leave);
    document.addEventListener("visibilitychange", sync);
    return () => {
      io.disconnect();
      el.removeEventListener("pointerenter", enter);
      el.removeEventListener("pointerleave", leave);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [containerRef, enabled]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !enabled) return;
    let alive = true;
    // Only timers still pending: each one removes itself when it fires (the loop runs for as long as the page is open,
    // so a plain array of every id ever created grew without end, fastest while paused on a hidden tab).
    const timers = new Set<number>();
    const claimed = new Set<Element>();
    const wait = (ms: number) =>
      new Promise<void>((r) => {
        const id = window.setTimeout(() => {
          timers.delete(id);
          r();
        }, ms);
        timers.add(id);
      });

    const runAgent = async (i: number) => {
      await wait(500 + i * 650); // staggered start, after the view's own entrance animation
      while (alive) {
        if (paused.current) {
          await wait(400);
          continue;
        }
        const targets = [...el.querySelectorAll<HTMLElement>("[data-target]")].filter((t) => !claimed.has(t) && t.offsetParent !== null);
        if (!targets.length) {
          await wait(800);
          continue;
        }
        const t = targets[Math.floor(Math.random() * targets.length)];
        claimed.add(t);
        const box = el.getBoundingClientRect();
        const r = t.getBoundingClientRect();
        const x = r.left - box.left + Math.min(r.width - 18, 26 + Math.random() * Math.max(10, r.width * 0.5));
        const y = r.top - box.top + r.height * (0.35 + Math.random() * 0.3);
        setPos((p) => p.map((q, k) => (k === i ? { ...q, x, y } : q)));
        await wait(1150); // travel (CSS transition)
        if (!alive) return;
        setPos((p) => p.map((q, k) => (k === i ? { ...q, click: q.click + 1 } : q)));
        t.classList.add("ld-done");
        await wait(1500 + Math.random() * 900);
        t.classList.remove("ld-done");
        claimed.delete(t);
      }
    };
    AGENTS.forEach((_, i) => void runAgent(i));
    return () => {
      alive = false;
      timers.forEach((id) => clearTimeout(id));
      el.querySelectorAll(".ld-done").forEach((n) => n.classList.remove("ld-done"));
    };
  }, [containerRef, enabled, viewKey]);

  if (!enabled) return null;
  return (
    <div className="ld-agents" aria-hidden>
      {AGENTS.map((a, i) => (
        <div key={a.label} className="ld-agent" style={{ transform: `translate(${pos[i].x}px, ${pos[i].y}px)`, ["--ac" as string]: a.color }}>
          <span key={pos[i].click} className={pos[i].click ? "ripple" : ""} />
          <svg width="16" height="18" viewBox="0 0 16 18">
            <path d="M1 1l13 7.2-5.6 1.4-2.6 5.6z" fill="var(--ac)" stroke="#0b0f15" strokeWidth="1.2" strokeLinejoin="round" />
          </svg>
          <b>{a.label}</b>
        </div>
      ))}
    </div>
  );
}
