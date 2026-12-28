"use client";

import { isLiveLeague } from "@/lib/leagueStatus";
import { ScopeBanner, useSelectionScope } from "./SelectionScope";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { buildStartingSlots, eligiblePositions } from "@/lib/rosterSlots";
import { usePlayerMap } from "@/lib/usePlayerMap";
import { currentProjectionWeek, getState } from "@/lib/sleeper";
import { useLiveRosters } from "@/lib/useLiveRosters";
import { mergeLive } from "@/lib/liveRosters";
import LiveStatusBar from "./LiveStatusBar";
import { posChipStyle } from "@/lib/players";
import { activateFromIR, moveToIR, setStarters, SleeperGraphQLError } from "@/lib/sleeperWrite";
import { isBestBall, type ManagedLeague, type ManagedRoster } from "@/lib/manager";
import type { PlayerMap } from "@/lib/types";
import ConnectWriteAccess from "./ConnectWriteAccess";
import BulkIR from "./BulkIR";
import { useRefreshLeagues } from "./useRefreshLeagues";
import BulkOptimize from "./BulkOptimize";
import PlayerPreferences from "./PlayerPreferences";
import TopPlayersWatch from "./TopPlayersWatch";
import { EMPTY_PREFS, loadPrefs, type PlayerPrefs } from "@/lib/playerPrefs";
import BulkAdd from "./BulkAdd";
import BulkDrop from "./BulkDrop";
import { PlayerAvatar } from "./Avatar";
import { SectionHead } from "./PageHead";
import { StatCard, StatCardGrid } from "./StatCard";
import { Badge } from "./Badge";
import { DataTable, TableRow, TableHeaderRow } from "./DataRow";

export interface LineupLeague {
  league: ManagedLeague;
  roster: ManagedRoster | null;
  rosterPositions: string[];
  alertCount: number;
}

function playerLabel(pmap: PlayerMap | null, id: string) {
  const entry = pmap?.[id];
  if (!entry) return { name: id, pos: "", inj: null as string | null };
  return { name: entry.n, pos: entry.p, inj: entry.inj ?? null };
}

type RowState =
  | { kind: "idle" }
  | { kind: "pending"; action: string }
  | { kind: "error"; message: string }
  | { kind: "applied"; at: number };

function LeagueRow({
  item,
  pmap,
  token,
  currentWeek,
}: {
  item: LineupLeague;
  pmap: PlayerMap | null;
  token: string | null;
  currentWeek: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [starters, setStartersLocal] = useState<string[]>(item.roster?.starters ?? []);
  const [reserve, setReserveLocal] = useState<string[]>(item.roster?.reserve ?? []);
  const [state, setState] = useState<RowState>({ kind: "idle" });
  const refresh = useRefreshLeagues();

  const slots = useMemo(() => buildStartingSlots(item.rosterPositions), [item.rosterPositions]);
  const roster = item.roster;

  if (!roster) {
    return (
      <TableRow>
        <span className="tname wpc-lgline" style={{ flex: 1 }}>{numFirst(item.league.name)}</span>
        <span className="hint" style={{ margin: 0 }}>No roster synced yet.</span>
      </TableRow>
    );
  }

  const bench = roster.players.filter((id) => !starters.includes(id) && !reserve.includes(id));
  const dirty = JSON.stringify(starters) !== JSON.stringify(roster.starters);

  const applyLineup = async () => {
    if (!token) return;
    setState({ kind: "pending", action: "Applying lineup…" });
    try {
      const result = await setStarters(token, {
        leagueId: item.league.id,
        rosterId: roster.rosterId,
        starters,
        week: currentWeek,
      });
      setStartersLocal(result.starters);
      setState({ kind: "applied", at: Date.now() });
      void refresh([item.league.id]); // keep Fantis's own data (alerts, banners) in step
    } catch (e) {
      setStartersLocal(roster.starters); // revert optimistic edit to last-known-good
      setState({ kind: "error", message: e instanceof SleeperGraphQLError ? e.message : String(e) });
    }
  };

  const doMoveToIR = async (playerId: string) => {
    if (!token) return;
    setState({ kind: "pending", action: "Moving to IR…" });
    try {
      const result = await moveToIR(token, { leagueId: item.league.id, rosterId: roster.rosterId, playerId });
      setReserveLocal(result.reserve);
      setState({ kind: "applied", at: Date.now() });
      void refresh([item.league.id]);
    } catch (e) {
      setState({ kind: "error", message: e instanceof SleeperGraphQLError ? e.message : String(e) });
    }
  };

  const doActivate = async (playerId: string) => {
    if (!token) return;
    setState({ kind: "pending", action: "Activating…" });
    try {
      const result = await activateFromIR(token, { leagueId: item.league.id, rosterId: roster.rosterId, playerId });
      setReserveLocal(result.reserve);
      setState({ kind: "applied", at: Date.now() });
      void refresh([item.league.id]);
    } catch (e) {
      setState({ kind: "error", message: e instanceof SleeperGraphQLError ? e.message : String(e) });
    }
  };

  const pending = state.kind === "pending";

  return (
    <>
      <TableRow as="button" onClick={() => setExpanded((v) => !v)}>
        <span className="tname" style={{ flex: 1 }}>{item.league.name}</span>
        {item.alertCount > 0 && <Badge tone={{ color: "var(--red)", background: "color-mix(in srgb, var(--red) 20%, transparent)", borderColor: "color-mix(in srgb, var(--red) 52%, transparent)" }}>{item.alertCount} alert{item.alertCount === 1 ? "" : "s"}</Badge>}
        <span className="portmeta">{roster.wins}-{roster.losses}{roster.ties > 0 ? `-${roster.ties}` : ""}</span>
        <span className="portmeta">{expanded ? "Hide" : "Manage"}</span>
      </TableRow>
      {expanded && (
        <div className="mgrrow static" style={{ display: "block", padding: "0 0 16px 0" }}>
          {state.kind === "error" && (
            <div className="err" style={{ margin: "8px 0" }}>{state.message}</div>
          )}
          {state.kind === "applied" && (
            <p className="hint" style={{ color: "var(--mint)", margin: "8px 0" }}>
              Applied just now — not yet reflected in Fantis&rsquo;s own synced data until the
              next sync.
            </p>
          )}
          <DataTable>
            <TableHeaderRow>
              <span style={{ flex: 1, marginLeft: 34 }}>Slot</span>
              <span style={{ minWidth: 200 }}>Starter</span>
            </TableHeaderRow>
            {slots.map((slot, i) => {
              const currentId = starters[i];
              const current = currentId && currentId !== "0" ? playerLabel(pmap, currentId) : null;
              const eligible = eligiblePositions(slot.code);
              const options = bench.filter((id) => {
                const p = pmap?.[id];
                return p && eligible.includes(p.p);
              });
              return (
                <TableRow key={slot.key}>
                  <span className="portmeta" style={{ minWidth: 60 }}>{slot.code}</span>
                  {current && <PlayerAvatar playerId={currentId} pos={current.pos} size={24} />}
                  <span className="tname" style={{ flex: 1 }}>
                    {current ? current.name : <span style={{ color: "var(--red)" }}>Empty slot</span>}
                  </span>
                  <select
                    className="select sm"
                    value={currentId && currentId !== "0" ? currentId : ""}
                    disabled={!token || pending}
                    onChange={(e) => {
                      const next = [...starters];
                      next[i] = e.target.value;
                      setStartersLocal(next);
                    }}
                  >
                    <option value="">— empty —</option>
                    {current && <option value={currentId}>{current.name} (current)</option>}
                    {options.map((id) => (
                      <option key={id} value={id}>{playerLabel(pmap, id).name}</option>
                    ))}
                  </select>
                </TableRow>
              );
            })}
          </DataTable>
          {dirty && (
            <button className="btn sm" style={{ marginTop: 8 }} disabled={!token || pending} onClick={applyLineup}>
              {pending && state.action === "Applying lineup…" ? "Applying…" : "Apply Lineup"}
            </button>
          )}

          {bench.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <SectionHead level={3} title="Bench" style={{ marginBottom: 8 }} />
              <DataTable>
                {bench.map((id) => {
                  const p = playerLabel(pmap, id);
                  return (
                    <TableRow key={id}>
                      <PlayerAvatar playerId={id} pos={p.pos} size={24} />
                      <span className="tname" style={{ flex: 1 }}>{p.name}</span>
                      {p.pos && <span className="pos" style={posChipStyle(p.pos)}>{p.pos}</span>}
                      <button className="btn ghost sm" disabled={!token || pending} onClick={() => doMoveToIR(id)}>
                        Move to IR
                      </button>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          )}

          {reserve.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <SectionHead level={3} title="IR" style={{ marginBottom: 8 }} />
              <DataTable>
                {reserve.map((id) => {
                  const p = playerLabel(pmap, id);
                  return (
                    <TableRow key={id}>
                      <PlayerAvatar playerId={id} pos={p.pos} size={24} />
                      <span className="tname" style={{ flex: 1 }}>{p.name}</span>
                      {p.pos && <span className="pos" style={posChipStyle(p.pos)}>{p.pos}</span>}
                      <button className="btn ghost sm" disabled={!token || pending} onClick={() => doActivate(id)}>
                        Activate
                      </button>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// "#181" leads the name, so 200 near-identical league names are easy to tell apart.
const leagueNum = (name: string) => Number(name.match(/#\s?(\d{1,4})/)?.[1] ?? 9999);
function numFirst(name: string) {
  const m = name.match(/#\s?(\d{1,4})/);
  if (!m) return name;
  return (
    <>
      <b className="fos-num">#{m[1]}</b> {name.replace(m[0], "").replace(/\s{2,}/g, " ").trim()}
    </>
  );
}

export default function LineupManager({
  leagues: everyLeague,
  currentWeek: serverWeek,
  season,
}: {
  leagues: LineupLeague[];
  currentWeek: number;
  season: string;
}) {
  // The week rolls forward by itself: Sleeper's current week is re-read when the page opens, when you come back to the tab and every
  // 15 minutes, so "Set weeks N–17" starts at the first week not yet played without a reload. Never goes backwards.
  const [liveWeek, setLiveWeek] = useState(serverWeek);
  useEffect(() => {
    let alive = true;
    const check = () => {
      getState()
        .then((s) => {
          if (alive) setLiveWeek((w) => Math.max(w, currentProjectionWeek(s)));
        })
        .catch(() => {});
    };
    check();
    const t = setInterval(check, 15 * 60_000);
    const onVis = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);
  const currentWeek = Math.max(serverWeek, liveWeek);
  // Opened from the League Manager with "Lineups for these": only the selected leagues.
  const scope = useSelectionScope();
  const allLeagues = useMemo(
    () => (scope.on ? everyLeague.filter((l) => scope.selection.has(l.league.id)) : everyLeague),
    [everyLeague, scope.on, scope.selection]
  );
  // Best ball leagues set their own lineups, so they're hidden from every
  // tab here by default (one toggle brings them back).
  const [hideBestBall, setHideBestBall] = useState(true);
  const bestBallCount = useMemo(
    () => allLeagues.filter((l) => isBestBall(l.league.settings)).length,
    [allLeagues]
  );
  // Current rosters straight from Sleeper (not the stored sync), overlaid onto the stored ones. A league whose live
  // read fails simply keeps its stored roster — and every send is re-checked against live data anyway.
  const liveTargets = useMemo(
    () =>
      allLeagues
        .filter((l) => l.roster && isLiveLeague(l.league.status))
        .map((l) => ({ leagueId: l.league.id, rosterId: l.roster!.rosterId })),
    [allLeagues]
  );
  const liveRosters = useLiveRosters(liveTargets);
  const liveAll = useMemo(() => mergeLive(allLeagues, liveRosters.live), [allLeagues, liveRosters.live]);
  // Everyone rostered in each league, from the same live reads — Mass Add's availability grid uses it.
  const liveRostered = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(liveRosters.live)
          .filter(([, v]) => v.allRostered)
          .map(([id, v]) => [id, new Set(v.allRostered)])
      ) as Record<string, ReadonlySet<string>>,
    [liveRosters.live]
  );
  const leagueNames = useMemo(() => Object.fromEntries(allLeagues.map((l) => [l.league.id, l.league.name])), [allLeagues]);
  const leagues = useMemo(
    () => (hideBestBall ? liveAll.filter((l) => !isBestBall(l.league.settings)) : liveAll),
    [liveAll, hideBestBall]
  );
  const [token, setToken] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  type Tab = "lineups" | "optimize" | "players" | "ir" | "add" | "drop";
  // ?tab=ir etc. opens straight on that tool (Set lineups' "Move these to IR" link).
  const sp = useSearchParams();
  const tabParam = sp.get("tab");
  const aheadParam = sp.get("ahead") === "1";
  const initialTab: Tab = (["optimize", "players", "ir", "add", "drop"] as const).find((t) => t === tabParam) ?? "lineups";
  const [tab, setTab] = useState<Tab>(initialTab);
  // Tabs are mounted the first time they're opened and then kept alive
  // (just hidden), so going back to one is instant instead of rebuilding it.
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set<Tab>([initialTab]));
  const go = (t: Tab) => {
    setTab(t);
    setVisited((prev) => (prev.has(t) ? prev : new Set(prev).add(t)));
  };
  const { pmap, refresh: refreshInjuries, refreshing: refreshingInjuries, updatedAt: injuriesAt } = usePlayerMap();

  // The owner's saved priority/avoid lists, loaded once and shared by the
  // "My players" editor and the Optimize tab. `prefs` is the working copy;
  // `savedJson` is what's in the database, so the UI can show unsaved edits.
  const [prefs, setPrefs] = useState<PlayerPrefs>(EMPTY_PREFS);
  const [savedJson, setSavedJson] = useState(JSON.stringify(EMPTY_PREFS));
  const [prefsError, setPrefsError] = useState("");
  useEffect(() => {
    let cancelled = false;
    loadPrefs()
      .then((p) => {
        if (cancelled) return;
        setPrefs(p);
        setSavedJson(JSON.stringify(p));
      })
      .catch((e) => {
        if (!cancelled) setPrefsError(e instanceof Error ? e.message : "Couldn't load preferences.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const needsAttention = useMemo(
    () => leagues.filter((l) => l.alertCount > 0).sort((a, b) => b.alertCount - a.alertCount || leagueNum(a.league.name) - leagueNum(b.league.name)),
    [leagues]
  );
  const rest = useMemo(() => leagues.filter((l) => l.alertCount === 0), [leagues]);

  return (
    <>
      <section className="sec">
        {scope.on && <ScopeBanner shown={allLeagues.length} total={everyLeague.length} kind={scope.kind} playoff={scope.playoff} />}
        <SectionHead
          title="Lineups"
          right="set starters, IR and adds across every league, in one place"
        />
        <ConnectWriteAccess onTokenReady={setToken} />
        <LiveStatusBar
          live={liveRosters}
          leagueNames={leagueNames}
          injuriesAt={injuriesAt}
          refreshing={refreshingInjuries}
          onRefreshInjuries={refreshInjuries}
        />
        <TopPlayersWatch leagues={leagues} pmap={pmap} prefs={prefs} currentWeek={currentWeek} season={season} onFix={() => go("optimize")} />
        <div className="field" style={{ marginBottom: 16 }}>
          <button className={`chip-filter ${tab === "lineups" ? "on" : ""}`} onClick={() => go("lineups")}>
            Lineups
          </button>
          <button className={`chip-filter ${tab === "optimize" ? "on" : ""}`} onClick={() => go("optimize")}>
            Optimize
          </button>
          <button className={`chip-filter ${tab === "players" ? "on" : ""}`} onClick={() => go("players")}>
            My players{prefs.priority.length + prefs.avoid.length + prefs.neverStart.length > 0 ? ` (${prefs.priority.length + prefs.avoid.length + prefs.neverStart.length})` : ""}
          </button>
          <button className={`chip-filter ${tab === "ir" ? "on" : ""}`} onClick={() => go("ir")}>
            Mass IR
          </button>
          <button className={`chip-filter ${tab === "add" ? "on" : ""}`} onClick={() => go("add")}>
            Mass Add / Claim
          </button>
          <button className={`chip-filter ${tab === "drop" ? "on" : ""}`} onClick={() => go("drop")}>
            Mass Drop
          </button>
          <span style={{ flex: 1 }} />
          {bestBallCount > 0 && (
            <button
              className={`chip-filter ${hideBestBall ? "on" : ""}`}
              onClick={() => setHideBestBall((v) => !v)}
              title="Best ball leagues set their own lineups"
            >
              {hideBestBall ? `Best ball hidden (${bestBallCount})` : `Hide ${bestBallCount} best ball`}
            </button>
          )}
        </div>
        {visited.has("optimize") && (
          <div hidden={tab !== "optimize"}>
          <BulkOptimize
            leagues={leagues}
            pmap={pmap}
            token={token}
            currentWeek={currentWeek}
            season={season}
            prefs={prefs}
            prefsDirty={JSON.stringify(prefs) !== savedJson}
            onEditPrefs={() => go("players")}
            onSent={liveRosters.reload}
            autoAhead={aheadParam}
          />
          </div>
        )}
        {visited.has("players") && (
          <div hidden={tab !== "players"}>
            {prefsError && <div className="err">{prefsError}</div>}
            <PlayerPreferences prefs={prefs} onChange={setPrefs} savedJson={savedJson} onSaved={setSavedJson} pmap={pmap} />
          </div>
        )}
        {visited.has("ir") && (
          <div hidden={tab !== "ir"}>
            <BulkIR leagues={leagues} pmap={pmap} token={token} currentWeek={currentWeek} prefs={prefs} season={season} />
          </div>
        )}
        {visited.has("add") && (
          <div hidden={tab !== "add"}>
            <BulkAdd leagues={leagues} pmap={pmap} token={token} prefs={prefs} liveRostered={liveRostered} />
          </div>
        )}
        {visited.has("drop") && (
          <div hidden={tab !== "drop"}>
            <BulkDrop leagues={leagues} pmap={pmap} token={token} prefs={prefs} onSent={liveRosters.reload} />
          </div>
        )}
        {tab === "lineups" && (
        <>
        <StatCardGrid variant="grid">
          <StatCard label="Total leagues" value={leagues.length} />
          <StatCard
            label="Needs attention"
            value={needsAttention.length}
            valueColor={needsAttention.length > 0 ? "var(--red)" : "var(--mint)"}
          />
          <StatCard label="Week" value={currentWeek} />
        </StatCardGrid>
        <p className="hint" style={{ marginTop: 8 }}>
          Changes made here call Sleeper directly from your browser using the write access above —
          Fantis&rsquo;s own synced data (records, rosters shown elsewhere in Manager) updates on
          the next regular sync, not instantly.
        </p>
        </>
        )}
      </section>

      {tab === "lineups" && needsAttention.length > 0 && (
        <section className="sec">
          <SectionHead level={2} title="Needs attention" right={`${needsAttention.length} leagues`} />
          <DataTable>
            {needsAttention.map((item) => (
              <LeagueRow key={`${item.league.id}:${item.roster ? item.roster.players.length + item.roster.starters.join(",") + item.roster.reserve.join(",") : ""}`} item={item} pmap={pmap} token={token} currentWeek={currentWeek} />
            ))}
          </DataTable>
        </section>
      )}

      {tab === "lineups" && (
      <section className="sec">
        <SectionHead
          title="All leagues"
          right={
            <button className="chip-filter" onClick={() => setShowAll((v) => !v)}>
              {showAll ? "Hide" : `Show ${rest.length} leagues`}
            </button>
          }
        />
        {showAll && (
          <DataTable>
            {rest.map((item) => (
              <LeagueRow key={`${item.league.id}:${item.roster ? item.roster.players.length + item.roster.starters.join(",") + item.roster.reserve.join(",") : ""}`} item={item} pmap={pmap} token={token} currentWeek={currentWeek} />
            ))}
          </DataTable>
        )}
      </section>
      )}
    </>
  );
}
