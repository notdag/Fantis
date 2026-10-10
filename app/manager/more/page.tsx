import type { Metadata } from "next";
import Link from "next/link";
import { MORE_PAGES } from "@/components/manager/managerNav";

export const metadata: Metadata = {
  title: "Fantis — More",
  robots: { index: false, follow: false },
};

// Pages that are useful now and then but don't earn a spot in the menu (owner, 2026-10).
export default function MorePage() {
  return (
    <section className="sec">
      <p className="hint">Less-used pages, kept here so the menu stays short.</p>
      <ul className="mgrmore">
        {MORE_PAGES.map((p) => (
          <li key={p.href}>
            <Link href={p.href}>
              <b>{p.label}</b>
              <span>{p.blurb}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
