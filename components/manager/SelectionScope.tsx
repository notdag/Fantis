"use client";

import Link from "next/link";
import { useMemo } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useLeagueSelection, type Selection } from "@/lib/leagueSelection";

// Narrowing a bulk tool to some leagues, from the URL:
// - `?scope=selection` (the League Manager's "… for these" buttons): the leagues selected on /manager/teams.
// - `?scope=ids&ids=a,b,c` (Set lineups' "Move these to IR" link): exactly those league ids, without touching the
//   League Manager selection.
// Without the param, or with an empty list, the tool shows every league as before.
export function useSelectionScope(): { on: boolean; selection: Selection; kind: "selection" | "ids" | null } {
  const sp = useSearchParams();
  const selection = useLeagueSelection();
  const scope = sp.get("scope");
  const rawIds = sp.get("ids");
  const ids = useMemo(() => new Set((rawIds ?? "").split(",").filter((x) => /^\d{5,25}$/.test(x))), [rawIds]);
  if (scope === "ids" && ids.size > 0) return { on: true, selection: ids, kind: "ids" };
  if (scope === "selection" && selection.size > 0) return { on: true, selection, kind: "selection" };
  return { on: false, selection, kind: null };
}

export function ScopeBanner({ shown, total, kind = "selection" }: { shown: number; total: number; kind?: "selection" | "ids" | null }) {
  const pathname = usePathname();
  return (
    <div className="lmscope" role="status">
      <span>
        {kind === "ids" ? (
          <>
            Showing only the <b>{shown}</b> league{shown === 1 ? "" : "s"} you picked on Set lineups (of {total}).
          </>
        ) : (
          <>
            Showing only your <b>{shown}</b> selected league{shown === 1 ? "" : "s"} (of {total}).
          </>
        )}
      </span>
      {kind === "ids" ? (
        <Link className="linklike" href="/manager/lineup">Back to Set lineups</Link>
      ) : (
        <Link className="linklike" href="/manager/teams">Change selection</Link>
      )}
      <Link className="linklike" href={pathname}>Show every league</Link>
    </div>
  );
}
