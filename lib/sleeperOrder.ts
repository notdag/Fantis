// League id → its position in the owner's Sleeper app (display_order), across accounts in order. Read fresh (one public
// Sleeper call per account, cache-busted, no database), so re-ordering leagues in the app shows on the next page load.
// Empty map on any failure — callers fall back to A–Z.
export async function sleeperLeagueOrder(accounts: string[], season: string): Promise<Map<string, number>> {
  const order = new Map<string, number>();
  await Promise.all(
    accounts.map(async (acct, ai) => {
      try {
        const res = await fetch(`https://api.sleeper.app/v1/user/${acct}/leagues/nfl/${season}?_=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) return;
        const list = (await res.json()) as { league_id: string; display_order?: number | null }[];
        list.forEach((l, i) => order.set(l.league_id, ai * 100000 + (typeof l.display_order === "number" ? l.display_order : 1000 + i)));
      } catch {
        // keep A–Z
      }
    })
  );
  return order;
}
