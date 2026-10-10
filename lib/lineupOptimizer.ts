// Pure lineup optimizer for the bulk "Optimize" tab. Given one roster, one
// league's real starting slots, and per-player projected points, it finds the
// best legal assignment of players to slots. No fetching, no React, no
// Sleeper calls — inputs in, a proposed lineup out. The caller (UI) decides
// what "points", "unavailable" and "locked" mean; nothing here invents data.
//
// Exact, not greedy: overlapping flex types (WR/RB flex, WR/TE flex, FLEX,
// SUPER_FLEX) make a greedy fill misallocate, so this solves the assignment
// problem properly (Hungarian algorithm; roughly 12 slots x 25 players).
import { eligiblePositions } from "./rosterSlots";

export interface OptimizeInput {
  slotCodes: string[]; // starting slots in the league's own order (BN excluded)
  starters: string[]; // current lineup, positional; "0"/"" = empty
  candidates: string[]; // every active-roster player (not IR/taxi)
  posOf: (id: string) => string | null;
  points: (id: string) => number; // projected points, real data only (missing = 0)
  unavailable: (id: string) => boolean; // out / IR / bye — scores nothing this week
  locked: (id: string) => boolean; // game already started — can't be moved
  // The owner's own list. priorityRank: 0 = top pick; undefined = not listed.
  // Optional — without it this is a pure best-projection optimizer.
  priorityRank?: (id: string) => number | undefined;
  avoid?: (id: string) => boolean;
  // Hard exclude — never a real candidate for any slot, full stop (not just
  // deprioritized like `avoid`, which can still start if nothing else can
  // fill the slot). A locked player already in this slot is left alone
  // regardless (his game already started; this only affects the open
  // reassignment, never yanks someone mid-game).
  neverStart?: (id: string) => boolean;
  // Position in the owner's overall curated rankings (0 = best); undefined =
  // not ranked. This is a full preference BAND — a ranked player always beats
  // an unranked one regardless of points — meant for an explicit "go by my
  // rankings" mode (BulkOptimize's rankings toggle), not the default
  // projection-driven optimizer. Optional — omit it to choose purely by
  // projection (plus priority/avoid).
  rankOrder?: (id: string) => number | undefined;
  // Same curated rankings, but as a genuine tie-break only — worth far less
  // than any real point difference, so it only decides a start/sit call the
  // projections themselves can't separate. This is what "Fix my lineups"
  // uses by default: still projection-first, rankings only settle a coin
  // flip. Optional — omit it to leave true ties to solve order.
  rankTiebreak?: (id: string) => number | undefined;
  // Real kickoff day for a player's team this week, from actual schedule
  // data — not a guess. Undefined (bye, unknown, or a day this app doesn't
  // track) gets no nudge and no restriction. Passing this also turns on the
  // RB/WR-in-FLEX rule below — omit it entirely to leave slot choice purely
  // to points/rank, with no day awareness at all.
  // The owner's "Flex first" list: index in that list (0 = most wanted in
  // FLEX), undefined = not listed. A tie-break only — a listed player is
  // nudged into a FLEX-type slot (and out of his true slot, which then goes
  // to someone else) when the projections leave the choice close. Bigger than
  // the day-of-week nudge, but still far below any real point difference, and
  // the hard Thu/Fri/Sat RB/WR-out-of-FLEX rule below still wins over it.
  flexFirst?: (id: string) => number | undefined;
  // SUN_EARLY / SUN_LATE split Sunday (before / after noon Pacific — see lib/kickoffSlot.ts); plain "SUN" is still
  // accepted and means "no preference".
  gameDay?: (id: string) => "THU" | "FRI" | "SAT" | "SUN" | "SUN_EARLY" | "SUN_LATE" | "MON" | undefined;
  // Exact kickoff time (ms) — orders players WITHIN a day bucket, so FLEX goes to the latest game (Sunday night over a
  // 1:25 PM game, the 4:05 over the 1:00). Optional; without it only the day buckets above order placement.
  kickoffMs?: (id: string) => number | undefined;
  // How many projected points a Thu/Fri/Sat RB/WR/TE must beat the best later-game option by to take a FLEX slot
  // (default EARLY_FLEX_MARGIN). With nobody later able to fill FLEX at all, he takes it rather than leaving it empty.
  earlyFlexMargin?: number;
}

export interface LineupChange {
  slotIndex: number;
  slotCode: string;
  out: string | null;
  in: string | null;
}

export interface OptimizeResult {
  starters: string[];
  currentPoints: number;
  optimalPoints: number;
  gain: number;
  changes: LineupChange[];
}

const EMPTY = "0";
const isEmpty = (id: string | undefined) => !id || id === EMPTY;

// Slot-assignment weights, as bands so each rule strictly outranks the next:
//   priority list  >  owner's rankings (/admin order)  >  unranked players (by
//   projection)  >  avoid band  >  empty slot
// - Every real player beats an empty slot (REAL), even an "avoid" one — a
//   slot is only left empty when nobody eligible exists.
// - The owner's priority list adds a band big enough to dominate any
//   projection gap; rank order breaks ties between priority players.
// - "Avoid" players take a penalty smaller than REAL, so they only start when
//   no normal player can fill the slot.
// - STAY_PUT keeps an unchanged lineup ahead of an equal-weight reshuffle.
// Injured, bye and locked players never reach this step (they're excluded or
// frozen before it), so a preference can never force one into a lineup.
const REAL_PLAYER_BONUS = 1e6;
const PRIORITY_BASE = 1e7;
const PRIORITY_RANK_STEP = 1000; // per list position; list is capped at 500
// The owner's curated rankings sit between the two: above any projection gap,
// below the explicit priority list. Better (lower) rank wins a contested
// slot; players missing from the rankings fall back to projections.
const RANKING_BASE = 3e6;
const RANKING_STEP = 1000; // per rank position; ranks are capped at 1000
const AVOID_PENALTY = 5e5;
const STAY_PUT_BONUS = 0.0005;
// The default optimizer's rank tie-break (see rankTiebreak above). The step
// must exceed STAY_PUT_BONUS or two ADJACENT curated ranks (e.g. #14 vs #15)
// would never resolve — inertia would win every time. Capped to a shallow
// window (only the top RANK_TIEBREAK_CAP spots get a meaningful nudge) so
// the total possible swing stays well below any real point difference — a
// curated rank never overrides the week's actual projections, only settles
// a tie they leave unresolved.
const RANK_TIEBREAK_STEP = 0.0006;
const RANK_TIEBREAK_CAP = 50;
// A priority-ranked player's own true position slot (WR, not FLEX) is worth
// the exact same real points as a flex slot, so nothing above would ever
// break a tie between them — the assignment could land him in FLEX while an
// equally-weighted teammate sits in his true slot, purely as an artifact of
// solve order. This nudges a priority player toward his own true slot when
// eligible for both, so "start him" doesn't accidentally mean "in flex."
const PRIORITY_TRUE_SLOT_BONUS = 0.001;
// Same idea, generalized across the whole week: the earlier a player's game
// locks, the less reason there is to leave him "floating" in flex — his
// decision is already made, so put him in his own true slot and save the
// flexible slot for someone whose decision isn't locked in yet. Strictly
// decreasing Thu > Fri > Sat > Sun > Mon (Monday actually prefers FLEX, the
// mirror image of Thursday) — bigger than STAY_PUT_BONUS so it actually
// moves an already-set lineup when the swap is a real day-of-week fix, but
// still far smaller than any real point difference; this only ever settles
// a choice the projections themselves leave close.
// Sunday is split: the early (10 AM PT) games lean toward a true RB/WR/TE slot and the later Sunday games (1 PM PT, Sunday
// night) lean toward FLEX, because FLEX is best kept for the decision that locks last. Order: Thu > Fri > Sat > Sun early >
// (plain Sun, 0) > Sun late > Mon. Still tie-breaks only (the largest is 0.0025; a real projection gap is orders larger).
const DAY_TRUE_SLOT_BIAS: Record<string, number> = { THU: 0.0025, FRI: 0.002, SAT: 0.0015, SUN_EARLY: 0.0012, SUN: 0, SUN_LATE: -0.0012, MON: -0.002 };
// Real hard rule, not a nudge: once a game has a real Thu/Fri/Sat kickoff,
// an RB/WR/TE playing it can never be assigned to a FLEX-type slot (FLEX,
// WR/RB flex, WR/TE flex, superflex) — only Sunday/Monday RB/WR/TE ever occupy
// FLEX. The point is roster-lock strategy, not scoring: those early games
// lock before Sunday's, so a FLEX slot filled by one of them is committed
// days before it needs to be, for no scoring benefit (the same points would
// score in his own true slot). Covers RB/WR/TE (the owner: "flexs should never
// have Thu–Sat games"); a QB is exempt so a 2-QB league's superflex isn't starved.
// Only takes effect when the caller supplies real `gameDay` data.
const FLEX_FIRST_BONUS = 0.003;
// Swapping two flex-first players flips both signs (2x the step), so 2x the step must beat both slots' STAY_PUT_BONUS (2 x 0.0005); window capped so the total stays far below any real point gap.
const FLEX_FIRST_RANK_STEP = 0.0006;
const FLEX_FIRST_RANK_WINDOW = 20;
const EARLY_DAYS = new Set(["THU", "FRI", "SAT"]);
// The owner's rule (2026-10): FLEX is saved for the latest games. A Thu/Fri/Sat RB/WR/TE only goes in FLEX when no
// later-game player can fill it, or when he out-projects the best later option by more than this many points. It used
// to be an absolute ban, which left FLEX EMPTY when nobody else could play there.
export const EARLY_FLEX_MARGIN = 3;
// Exact-kickoff ordering inside a day bucket, as a tie-break: per step in kickoff order. Large enough to beat the
// stay-put bonus on both slots of a swap (2 × STAY_PUT_BONUS), still far below any real point difference.
const KICKOFF_ORDER_SPAN = 0.004;
// Superflex: a healthy QB always takes a SUPER_FLEX slot ahead of any RB/WR/TE (owner: "make sure QB is preferred"). A band
// above every other preference — including "My rankings" mode, whose board is built for 1-QB leagues and would otherwise rank a
// backup QB far below RBs/WRs — and above any projection gap (Sleeper projects 4-pt passing TDs; many SF leagues score 6).
// Given in ANY QB-eligible slot (QB or SUPER_FLEX), and only in leagues that have a superflex: rewarding the superflex slot
// alone would happily move your only healthy QB out of the QB slot into superflex and leave the QB slot empty. Rewarding
// every QB start instead maximises the number of QBs started, which is exactly "fill superflex with a QB when you can".
// Only ever applies when a QB is actually available: an injured/bye/locked QB never reaches the pool.
const SUPERFLEX_QB_BONUS = 2e7;
const BIG = 1e9;

// Hungarian algorithm (min cost), rows <= cols. Returns, for each row, the
// column assigned to it.
function hungarian(cost: number[][]): number[] {
  const n = cost.length;
  const m = cost[0]?.length ?? 0;
  const INF = 1e15;
  const u = new Array(n + 1).fill(0);
  const v = new Array(m + 1).fill(0);
  const p = new Array(m + 1).fill(0);
  const way = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(m + 1).fill(INF);
    const used = new Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const rowToCol = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j] !== 0) rowToCol[p[j] - 1] = j - 1;
  return rowToCol;
}

export function optimizeLineup(input: OptimizeInput): OptimizeResult {
  const { slotCodes, candidates, posOf, points, unavailable, locked } = input;
  const current = slotCodes.map((_, i) => (isEmpty(input.starters[i]) ? EMPTY : input.starters[i]));

  const effective = (id: string) => (isEmpty(id) || unavailable(id) ? 0 : points(id));
  const currentPoints = current.reduce((sum, id) => sum + effective(id), 0);

  // What a player is worth to the assignment: real points plus the owner's
  // preference band. (Empty slots and unavailable players are worth 0.)
  const weight = (id: string) => {
    if (isEmpty(id) || unavailable(id)) return 0;
    // Never-start is a hard rule, not a preference: weighted as worse than
    // leaving the slot empty, so the "don't propose a worse lineup" safety
    // check below never blocks removing him — an empty slot always
    // outscores this. He's already excluded from `pool` above; this only
    // matters for scoring the CURRENT lineup if he's already started.
    if (input.neverStart?.(id)) return -BIG;
    let w = REAL_PLAYER_BONUS + points(id);
    const rank = input.priorityRank?.(id);
    if (rank !== undefined) w += PRIORITY_BASE + (500 - Math.min(rank, 500)) * PRIORITY_RANK_STEP;
    else if (input.avoid?.(id)) w -= AVOID_PENALTY;
    else {
      const order = input.rankOrder?.(id);
      if (order !== undefined) w += RANKING_BASE + (1000 - Math.min(order, 1000)) * RANKING_STEP;
    }
    const tb = input.rankTiebreak?.(id);
    if (tb !== undefined) w += (RANK_TIEBREAK_CAP - Math.min(tb, RANK_TIEBREAK_CAP)) * RANK_TIEBREAK_STEP;
    return w;
  };

  // A player whose game has started stays exactly where he is: his slot is
  // frozen and he can't be pulled from the bench into another slot.
  const fixed = new Set<number>();
  const frozen = new Set<string>();
  current.forEach((id, i) => {
    if (!isEmpty(id) && locked(id)) {
      fixed.add(i);
      frozen.add(id);
    }
  });

  // The roster-lock rule, in one place: an RB/WR/TE whose game is Thu/Fri/Sat in a FLEX-type slot. Costs
  // earlyFlexMargin points (in the assignment AND in the "never worse than current" check), so it only happens when
  // nobody later can fill FLEX or he is clearly better.
  const earlyMargin = input.earlyFlexMargin ?? EARLY_FLEX_MARGIN;
  const flexRuleBreaks = (id: string, slotIdx: number): boolean => {
    if (isEmpty(id)) return false;
    const pos = posOf(id);
    const day = input.gameDay?.(id);
    return eligiblePositions(slotCodes[slotIdx]).length > 1 && (pos === "RB" || pos === "WR" || pos === "TE") && !!day && EARLY_DAYS.has(day);
  };

  const hasSuperflex = slotCodes.includes("SUPER_FLEX");
  const slotBonus = (slotCode: string, pos: string | null) =>
    hasSuperflex && pos === "QB" && (slotCode === "SUPER_FLEX" || slotCode === "QB") ? SUPERFLEX_QB_BONUS : 0;

  const freeSlots = slotCodes.map((_, i) => i).filter((i) => !fixed.has(i));
  const pool = candidates.filter((id) => !frozen.has(id) && !locked(id) && !unavailable(id) && !input.neverStart?.(id) && posOf(id));

  // Rank of each distinct kickoff among the pool, 0 (earliest) … 1 (latest). Ordered by day bucket FIRST (Thu → Mon),
  // then by exact time, so it can only refine the day order, never contradict it. Only players with a real NFL game day
  // are ranked; a single distinct kickoff is neutral (0.5).
  const DAY_ORDER: Record<string, number> = { THU: 0, FRI: 1, SAT: 2, SUN_EARLY: 3, SUN: 4, SUN_LATE: 5, MON: 6 };
  const kickRank = new Map<string, number>();
  if (input.kickoffMs) {
    const timed: { id: string; key: string; d: number; t: number }[] = [];
    for (const id of pool) {
      const day = input.gameDay?.(id);
      const t = input.kickoffMs(id);
      if (!day || typeof t !== "number") continue;
      const d = DAY_ORDER[day] ?? 4;
      timed.push({ id, key: `${d}:${t}`, d, t });
    }
    const keys = [...new Map(timed.map((x) => [x.key, x])).values()].sort((a, b) => a.d - b.d || a.t - b.t).map((x) => x.key);
    const denom = Math.max(1, keys.length - 1);
    for (const x of timed) kickRank.set(x.id, keys.length > 1 ? keys.indexOf(x.key) / denom : 0.5);
  }

  const result = [...current];
  if (freeSlots.length > 0) {
    // Columns: every pool player, then one "empty" filler per free slot so a
    // perfect assignment always exists even on a thin roster.
    const cols = pool.length + freeSlots.length;
    const cost = freeSlots.map((slotIdx) => {
      const eligible = new Set(eligiblePositions(slotCodes[slotIdx]));
      const isFlexSlot = eligible.size > 1; // true, single-position slots resolve to exactly one eligible position
      const row = new Array(cols).fill(0);
      for (let c = 0; c < pool.length; c++) {
        const id = pool[c];
        const pos = posOf(id)!;
        const day = input.gameDay?.(id);
        const earlyFlex = flexRuleBreaks(id, slotIdx) ? earlyMargin : 0;
        if (!eligible.has(pos)) {
          row[c] = BIG * 10; // not allowed in this slot
        } else {
          const trueSlot = input.priorityRank?.(id) !== undefined && pos === slotCodes[slotIdx] ? PRIORITY_TRUE_SLOT_BONUS : 0;
          const kr = kickRank.get(id);
          const bias = (day ? (DAY_TRUE_SLOT_BIAS[day] ?? 0) : 0) + (kr === undefined ? 0 : (0.5 - kr) * KICKOFF_ORDER_SPAN);
          const dayBonus = isFlexSlot ? -bias : bias;
          const ff = input.flexFirst?.(id);
          const flexBonus = ff === undefined ? 0 : (isFlexSlot ? 1 : -1) * (FLEX_FIRST_BONUS + (FLEX_FIRST_RANK_WINDOW - Math.min(ff, FLEX_FIRST_RANK_WINDOW)) * FLEX_FIRST_RANK_STEP);
          row[c] = BIG - (weight(id) - earlyFlex + slotBonus(slotCodes[slotIdx], pos) + trueSlot + dayBonus + flexBonus + (current[slotIdx] === id ? STAY_PUT_BONUS : 0));
        }
      }
      for (let c = pool.length; c < cols; c++) row[c] = BIG; // empty filler, weight 0
      return row;
    });
    const assignment = hungarian(cost);
    freeSlots.forEach((slotIdx, r) => {
      const col = assignment[r];
      result[slotIdx] = col >= 0 && col < pool.length && cost[r][col] < BIG * 5 ? pool[col] : EMPTY;
    });
    // Nobody to put in a slot: leave whoever is already there (e.g. an
    // injured starter with no healthy replacement) rather than proposing to
    // empty it — unless that player got moved to another slot. Never applies
    // to a neverStart player, though: unlike "unavailable" (where leaving him
    // is scoring-neutral, so there's no point manufacturing a change), the
    // whole ask here is "get him out" — leaving him back in would silently
    // defeat the rule the moment there's no replacement, the exact case it
    // most needs to hold.
    const placed = new Set(result.filter((id) => !isEmpty(id)));
    freeSlots.forEach((slotIdx) => {
      if (result[slotIdx] === EMPTY && !isEmpty(current[slotIdx]) && !placed.has(current[slotIdx]) && !input.neverStart?.(current[slotIdx])) {
        result[slotIdx] = current[slotIdx];
        placed.add(current[slotIdx]);
      }
    });
  }

  const optimalPoints = result.reduce((sum, id) => sum + effective(id), 0);
  const changes: LineupChange[] = [];
  result.forEach((id, i) => {
    if (id !== current[i]) {
      changes.push({
        slotIndex: i,
        slotCode: slotCodes[i],
        out: isEmpty(current[i]) ? null : current[i],
        in: isEmpty(id) ? null : id,
      });
    }
  });

  // Never propose a lineup that's worse than the one already set, judged the
  // same way the assignment is (points + the owner's preferences). Note
  // `gain` is real projected points and can be negative when a preference
  // deliberately starts someone with a lower projection.
  // Judged with the same early-FLEX cost as the assignment, so a current lineup with a Thursday player in FLEX (typically
  // carried over from another week) is only kept when he really is the better choice.
  const score = (ids: string[]) =>
    ids.reduce(
      (sum, id, i) =>
        sum + weight(id) + (isEmpty(id) || unavailable(id) ? 0 : slotBonus(slotCodes[i], posOf(id)) - (!fixed.has(i) && flexRuleBreaks(id, i) ? earlyMargin : 0)),
      0
    );
  if (score(result) < score(current) - 1e-6) {
    return { starters: current, currentPoints, optimalPoints: currentPoints, gain: 0, changes: [] };
  }
  return { starters: result, currentPoints, optimalPoints, gain: optimalPoints - currentPoints, changes };
}
