// Who you really play in a playoff week. Sleeper's /matchups/{week} can't be trusted for this: checked on the owner's 117
// playoff leagues right after week 14 ended (Dec 14, 2026), week 15 still had the old schedule's pairings — 74 of 80
// first-round games listed the wrong opponent, and all 37 first-round byes had a made-up one. The winners bracket is right,
// so in playoff weeks the rows' matchup_id is rewritten from it: bracket opponents get a shared id, a bye gets null.
// Everything downstream pairs rows by matchup_id, so nothing else has to know about the playoffs.
import { getMatchups, getState } from "./sleeper";
import { getWeekGameStates } from "./espnGames";
import { fillBracket, unsettledRounds, type BracketGame } from "./playoffStatus";

export interface PlayoffRules {
  start: number; // playoff_week_start (0 = unknown → never rewritten)
  roundType: number; // playoff_round_type: 0 = one week per round; other formats are left as Sleeper sends them
}

interface PairRow {
  roster_id: number;
  matchup_id: number | null;
}

// From a league's settings — the stored blob ({ settings: { … } }) or Sleeper's inner object itself.
export function playoffRules(settings: unknown): PlayoffRules {
  const s = (settings ?? {}) as Record<string, unknown>;
  const i = (s.settings && typeof s.settings === "object" ? s.settings : s) as Record<string, unknown>;
  return { start: Number(i.playoff_week_start ?? 0) || 0, roundType: Number(i.playoff_round_type ?? 0) || 0 };
}

export function pairByBracket<T extends PairRow>(rows: T[], bracket: BracketGame[], round: number): T[] {
  const games = bracket.filter((g) => g.r === round);
  if (games.length === 0) return rows;
  const inBracket = new Set<number>();
  for (const g of bracket) for (const t of [g.t1, g.t2]) if (t != null) inBracket.add(t);
  const ids = new Map<number, number>();
  games.forEach((g) => {
    if (g.t1 != null && g.t2 != null) {
      ids.set(g.t1, 1000 + g.m);
      ids.set(g.t2, 1000 + g.m);
    }
  });
  // Teams outside the bracket keep their pairing only when it's with another team outside it.
  const partner = new Map<number, T[]>();
  for (const r of rows) if (r.matchup_id != null) partner.set(r.matchup_id, [...(partner.get(r.matchup_id) ?? []), r]);
  return rows.map((r) => {
    if (inBracket.has(r.roster_id)) return { ...r, matchup_id: ids.get(r.roster_id) ?? null };
    const clash = r.matchup_id != null && (partner.get(r.matchup_id) ?? []).some((o) => inBracket.has(o.roster_id));
    return clash ? { ...r, matchup_id: null } : r;
  });
}

// The bracket with finished rounds Sleeper hasn't written yet settled from those weeks' final points (see fillBracket).
export async function settledBracket(leagueId: string, bracket: BracketGame[], start: number, round: number): Promise<BracketGame[]> {
  const todo = unsettledRounds(bracket, round);
  if (todo.length === 0) return bracket;
  // Only a week whose NFL games are ALL final (ESPN) is settled — Sleeper can move to the next week before Monday night's
  // game ends, and a half-played score must never decide who advanced. Can't tell → left unsettled (never filtered out).
  const season = (await getState().catch(() => null))?.season;
  const finals = await Promise.all(
    todo.map(async (r) => {
      if (!season) return false;
      const st = await getWeekGameStates(season, start + r - 1).catch(() => null);
      return !!st && Object.keys(st).length > 0 && Object.values(st).every((s) => s.state === "post");
    }),
  );
  const ready = todo.filter((_, i) => finals[i]);
  if (ready.length === 0) return bracket;
  const pts = new Map<number, Map<number, number>>();
  await Promise.all(
    ready.map(async (r) => {
      const rows = (await getMatchups(leagueId, start + r - 1)) as { roster_id: number; points?: number | null }[];
      pts.set(r, new Map(rows.filter((x) => typeof x.points === "number").map((x) => [x.roster_id, x.points as number])));
    }),
  );
  return fillBracket(bracket, pts);
}

// getMatchups with playoff pairings fixed. Throws if the bracket can't be read, rather than show a wrong opponent.
export async function getPairedMatchups(leagueId: string, week: number, rules: PlayoffRules): Promise<Record<string, unknown>[]> {
  if (!rules.start || week < rules.start || rules.roundType !== 0) return getMatchups(leagueId, week);
  const [rows, res] = await Promise.all([
    getMatchups(leagueId, week),
    fetch(`https://api.sleeper.app/v1/league/${leagueId}/winners_bracket?_=${Date.now()}`, { cache: "no-store" }),
  ]);
  if (!res.ok) throw new Error(`Couldn't read the playoff bracket (${res.status})`);
  const bracket = (await res.json()) as BracketGame[] | null;
  if (!Array.isArray(bracket)) return rows;
  const round = week - rules.start + 1;
  const full = await settledBracket(leagueId, bracket, rules.start, round);
  return pairByBracket(rows as unknown as (PairRow & Record<string, unknown>)[], full, round);
}
