// app/api/admin/speaking-club/health/route.ts
//
// Data for the admin panel's Speaking Club > Health tab (see lib/speaking-club-health.ts).
//   GET            -> the background jobs' last runs + the live AI-feedback queue (fast, no Gemini call)
//   POST {action:"check"} -> "Check everything": every prerequisite tested, with what to fix
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { getConnectionSummary, getJobStatuses, getQueueSnapshot, runSpeakingClubHealthCheck } from "@/lib/speaking-club-health";

// The check includes one real Gemini call (up to 25s).
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "speaking-club");
  if (unauthorized) return unauthorized;

  const [jobs, queue, connections] = await Promise.allSettled([getJobStatuses(), getQueueSnapshot(), getConnectionSummary()]);
  return NextResponse.json({
    jobs: jobs.status === "fulfilled" ? jobs.value : null,
    jobsError: jobs.status === "rejected" ? String((jobs.reason as any)?.message ?? jobs.reason) : null,
    queue: queue.status === "fulfilled" ? queue.value : null,
    queueError: queue.status === "rejected" ? String((queue.reason as any)?.message ?? queue.reason) : null,
    connections: connections.status === "fulfilled" ? connections.value : null,
    connectionsError: connections.status === "rejected" ? String((connections.reason as any)?.message ?? connections.reason) : null,
  });
}

export async function POST(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "speaking-club");
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => null);
  if (body?.action !== "check") return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  try {
    return NextResponse.json({ checks: await runSpeakingClubHealthCheck() });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? "The health check itself failed" }, { status: 500 });
  }
}
