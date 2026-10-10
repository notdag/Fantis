// Market movers: FantasyCalc's 30-day value trend for the players across your leagues, weighted by your exposure.
// Pure — the page reads the inputs from our own database (FantasyCalcValue rows, synced rosters); FantasyCalc itself is
// only ever called by lib/fantasyCalcSync.ts within its documented limits. Each league is valued in its own nearest
// FantasyCalc format (lib/fantasyCalcFormat.ts), so a 2-QB league's QB counts at 2-QB prices.

export interface FcRow {
  value: number;
  trend: number; // value change over the last 30 days (FantasyCalc's trend30Day)
  name: string;
  pos: string;
  team: string | null;
}

export interface MarketLeague {
  id: string;
  format: string;
  mine: string[]; // my players in this league (incl. IR)
  rostered: Set<string>; // every rostered player in this league (all teams)
}

export interface Mover {
  id: string;
  name: string;
  pos: string;
  team: string | null;
  leagues: number; // owned: leagues where you roster him · free: leagues where nobody does
  value: number; // average current value across those leagues' formats
  trend: number; // average 30-day change
  pct: number; // trend ÷ value 30 days ago
  impact: number; // trend summed over those leagues — how much your portfolio moved because of him
}

// Smallest value 30 days ago that still gives a meaningful %: below it, a +50 bump on a near-zero player reads as +500%.
export const MIN_BASE = 250;

function build(entries: Map<string, { v: number; t: number; n: number; row: FcRow }>): Mover[] {
  const out: Mover[] = [];
  for (const [id, e] of entries) {
    const value = e.v / e.n;
    const trend = e.t / e.n;
    const base = value - trend;
    if (base < MIN_BASE) continue;
    out.push({ id, name: e.row.name, pos: e.row.pos, team: e.row.team, leagues: e.n, value, trend, pct: trend / base, impact: e.t });
  }
  return out;
}

export function computeMovers(leagues: MarketLeague[], values: Map<string, Map<string, FcRow>>): { owned: Mover[]; free: Mover[] } {
  const owned = new Map<string, { v: number; t: number; n: number; row: FcRow }>();
  const free = new Map<string, { v: number; t: number; n: number; row: FcRow }>();
  const add = (m: typeof owned, id: string, row: FcRow) => {
    const e = m.get(id);
    if (e) {
      e.v += row.value;
      e.t += row.trend;
      e.n += 1;
    } else m.set(id, { v: row.value, t: row.trend, n: 1, row });
  };
  for (const lg of leagues) {
    const fmt = values.get(lg.format);
    if (!fmt) continue;
    for (const id of new Set(lg.mine)) {
      const row = fmt.get(id);
      if (row) add(owned, id, row);
    }
    for (const [id, row] of fmt) if (!lg.rostered.has(id) && row.pos !== "PICK") add(free, id, row);
  }
  return { owned: build(owned), free: build(free) };
}
