import { redirect } from "next/navigation";

// Weekly record now lives inside Leagues & record (/manager/teams) — every league's week-by-week strip, streak and
// the by-week summary are on that table (owner, 2026-10: fewer pages in the menu).
export default function RecordPage() {
  redirect("/manager/teams");
}
