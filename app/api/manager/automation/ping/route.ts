import { NextResponse } from "next/server";
import { isValidAutomationToken } from "@/lib/automationAuth";
import { db } from "@/lib/db";
import { shouldWritePing } from "@/lib/automationThrottle";

// POST: the userscript's heartbeat while /manager is open — lets the dashboard show a real "connected" status. Written to
// the database at most every few minutes (lib/automationThrottle.ts); the beats in between cost nothing.
export async function POST(req: Request) {
  if (!isValidAutomationToken(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  }

  if (!shouldWritePing()) return NextResponse.json({ ok: true });
  await db.automationPing.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", lastPingAt: new Date(), userAgent: req.headers.get("user-agent") },
    update: { lastPingAt: new Date(), userAgent: req.headers.get("user-agent") },
  });

  return NextResponse.json({ ok: true });
}
