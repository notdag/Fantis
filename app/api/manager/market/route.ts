import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { ADMIN_COOKIE, isValidToken } from "@/lib/adminAuth";
import { loadMarket } from "@/lib/marketData";

// Market movers over some of your leagues only (the page itself is computed over all of them on the server).
//   POST { leagueIds: string[] } → same shape as the page's props. DB-only; admin-cookie gated.
export async function POST(req: Request) {
  const store = await cookies();
  if (!isValidToken(store.get(ADMIN_COOKIE)?.value)) return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { leagueIds?: unknown } | null;
  const ids = Array.isArray(body?.leagueIds) ? body.leagueIds.filter((x): x is string => typeof x === "string" && /^\d{5,25}$/.test(x)).slice(0, 1000) : null;
  if (!ids) return NextResponse.json({ error: "Bad leagueIds." }, { status: 400 });
  return NextResponse.json(await loadMarket(new Set(ids)));
}
