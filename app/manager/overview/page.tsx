import type { Metadata } from "next";
import ManagerDashboard from "@/components/manager/ManagerDashboard";
import { Portfolio } from "@/components/manager/WeekCommand";
import { loadDashboardProps } from "@/lib/dashboardData";
import { loadProtoData } from "@/lib/protoData";

export const metadata: Metadata = {
  title: "Fantis — Portfolio overview",
  robots: { index: false, follow: false },
};

// What used to sit above Player exposure on the Command Center's Portfolio tab: record / playoff / lineup cards and the
// league table, then the older dashboard (sync details, league counts, playoff outlook, league breakdown). Synced data only.
export default async function OverviewPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <p className="hint">No database configured yet — set <code>DATABASE_URL</code>.</p>
      </section>
    );
  }
  const [data, dash] = await Promise.all([loadProtoData(), loadDashboardProps()]);
  return (
    <>
      <div className="cb cb-embed">
        <main className="cb-main">
          <Portfolio leagues={data.leagues.filter((l) => !l.bestBall)} />
        </main>
      </div>
      <ManagerDashboard {...dash} part="overview" />
    </>
  );
}
