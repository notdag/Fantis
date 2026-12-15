"use client";

import Link from "next/link";
import { useMemo } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useLeagueSelection, type Selection } from "@/lib/leagueSelection";
import { keepForPlayoffs, setPlayoffOnly, usePlayoffScope } from "@/lib/usePlayoffStatus";

// Narrowing a bulk tool to some leagues, from the URL:
// - `?scope=selection` (the League Manager's "… for these" buttons): the leagues selected on /manager/teams.
// - `?scope=ids&ids=a,b,c` (Set lineups' "Move these to IR" link): exactly those league ids, without touching the
//   League Manager selection.
// Without the param, or with an empty list, the tool shows every league as before.
export type ScopeKind = "selection" | "ids" | "playoff" | null;

// Also applies the site-wide "Playoff leagues only" switch (lib/usePlayoffStatus.ts): once standings are loaded, only
// leagues where you're in or still alive stay (on top of any ?scope= narrowing).
export function useSelectionScope(): { on: boolean; selection: Selection; kind: ScopeKind; playoff: boolean } {
  const sp = useSearchParams();
  const selection = useLeagueSelection();
  const scope = sp.get("scope");
  const rawIds = sp.get("ids");
  const ids = useMemo(() => new Set((rawIds ?? "").split(",").filter((x) => /^\d{5,25}$/.test(x))), [rawIds]);
  const po = usePlayoffScope();
  const pmap = po.map;
  return useMemo(() => {
    const base: { on: boolean; selection: Selection; kind: ScopeKind } =
      scope === "ids" && ids.size > 0
        ? { on: true, selection: ids, kind: "ids" }
        : scope === "selection" && selection.size > 0
          ? { on: true, selection, kind: "selection" }
          : { on: false, selection, kind: null };
    if (!pmap) return { ...base, playoff: false };
    const keep = (id: string) => keepForPlayoffs(pmap, id);
    if (base.on) return { ...base, selection: new Set([...base.selection].filter(keep)), playoff: true };
    return { on: true, selection: new Set([...pmap.keys()].filter(keep)), kind: "playoff", playoff: true };
  }, [scope, ids, selection, pmap]);
}

export function ScopeBanner({ shown, total, kind = "selection", playoff = false }: { shown: number; total: number; kind?: ScopeKind; playoff?: boolean }) {
  const pathname = usePathname();
  if (kind === "playoff") {
    return (
      <div className="lmscope" role="status">
        <span>
          <b>Playoff leagues only:</b> showing the <b>{shown}</b> league{shown === 1 ? "" : "s"} where you&rsquo;re in or still in contention (of {total}).
        </span>
        <button type="button" className="linklike" onClick={() => setPlayoffOnly(false)}>Show every league</button>
      </div>
    );
  }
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
        {playoff && <> Playoff leagues only.</>}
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
