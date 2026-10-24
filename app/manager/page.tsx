import type { Metadata } from "next";
import ManagerDashboard from "@/components/manager/ManagerDashboard";
import WeekCommand from "@/components/manager/WeekCommand";
import { loadProtoData } from "@/lib/protoData";
import { loadDashboardProps } from "@/lib/dashboardData";

// Not linked from the main nav and not indexable — same spirit as /admin.
export const metadata: Metadata = {
  title: "Fantis — Sleeper Manager",
  robots: { index: false, follow: false },
};

export default async function ManagerPage() {
  if (!process.env.DATABASE_URL) {
    return (
      <section className="sec">
        <h2>Sleeper Manager</h2>
        <p className="hint">
          No database configured yet — set <code>DATABASE_URL</code> in your environment to use
          Sleeper Manager. See <code>.env.example</code>.
        </p>
      </section>
    );
  }

  const [weekData, dash] = await Promise.all([loadProtoData(), loadDashboardProps()]);

  return <WeekCommand data={weekData} portfolioExtra={<ManagerDashboard {...dash} part="exposure" />} />;
}
