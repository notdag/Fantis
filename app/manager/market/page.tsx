import type { Metadata } from "next";
import MarketMovers from "@/components/manager/MarketMovers";
import { loadMarket } from "@/lib/marketData";

export const metadata: Metadata = {
  title: "Fantis — Market movers",
  robots: { index: false, follow: false },
};

// Market movers: FantasyCalc's 30-day value trend for players across your leagues (lib/marketMovers.ts). Read from our
// own database only — FantasyCalc is called solely by lib/fantasyCalcSync.ts, at most hourly per format, and a stale
// format is refreshed in the background after this page is sent (same as /api/fantasycalc/league-values).
export default async function MarketPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const d = await loadMarket();
  return <MarketMovers owned={d.owned} free={d.free} leagueCount={d.leagueCount} asOf={d.asOf} formats={d.formats} />;
}
