// app/api/speaking-club/connection-report/route.ts
//
// A student's browser reports how its attempt to connect to its partner went (see reportConnection in
// hooks/use-speaking-room-call.ts). The report is labelled with the most likely cause (lib/speaking-connection.ts)
// and stored in speaking_connection_reports for the admin Health tab. Best-effort: any problem here is ignored by
// the caller, and never affects the call.
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/api-auth";
import { supabaseServer } from "@/lib/supabase";
import { classifyConnection, type ConnectionDetails } from "@/lib/speaking-connection";

const OUTCOMES = ["connected", "stuck", "left_unconnected", "error"];

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

export async function POST(request: Request) {
  const { user, response } = await requireUser();
  if (!user) return response!;

  let body: any;
  try {
    // sendBeacon posts a Blob; the body is still JSON text.
    body = JSON.parse(await request.text());
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  if (!OUTCOMES.includes(body?.outcome)) return NextResponse.json({ error: "Invalid outcome." }, { status: 400 });

  // Only keep fields we know, cut to sane sizes (this is client-supplied).
  const peers: NonNullable<ConnectionDetails["peers"]> = {};
  for (const [id, p] of Object.entries((body.peers ?? {}) as Record<string, any>).slice(0, 3)) {
    peers[id.slice(0, 80)] = {
      ice: String(p?.ice ?? "").slice(0, 20),
      conn: String(p?.conn ?? "").slice(0, 20),
      host: num(p?.host) ?? 0,
      srflx: num(p?.srflx) ?? 0,
      relay: num(p?.relay) ?? 0,
      remoteSet: Boolean(p?.remoteSet),
      queued: num(p?.queued) ?? 0,
    };
  }
  const details: ConnectionDetails = {
    signaling: String(body.signaling ?? "").slice(0, 30),
    signalingHistory: Array.isArray(body.signalingHistory) ? body.signalingHistory.slice(0, 30).map((h: unknown) => String(h).slice(0, 40)) : [],
    maxPresent: num(body.maxPresent) ?? 0,
    helloSent: num(body.helloSent) ?? 0,
    helloReceived: num(body.helloReceived) ?? 0,
    msgSent: num(body.msgSent) ?? 0,
    msgFailed: num(body.msgFailed) ?? 0,
    iceInfo: String(body.iceInfo ?? "").slice(0, 200),
    turnConfigured: typeof body.turnConfigured === "boolean" ? body.turnConfigured : null,
    peers,
    offerResends: num(body.offerResends) ?? 0,
    rebuilds: num(body.rebuilds) ?? 0,
    micError: body.micError ? String(body.micError).slice(0, 60) : null,
    online: typeof body.online === "boolean" ? body.online : null,
    net: body.net ? String(body.net).slice(0, 20) : null,
  };
  const timeToConnectMs = num(body.timeToConnectMs);
  const cause = classifyConnection(body.outcome, timeToConnectMs, details);

  const { error } = await supabaseServer.from("speaking_connection_reports").insert({
    username: user.email,
    shift_id: typeof body.shiftId === "string" ? body.shiftId.slice(0, 60) : null,
    room_code: typeof body.roomCode === "string" ? body.roomCode.slice(0, 40) : null,
    outcome: body.outcome,
    time_to_connect_ms: timeToConnectMs,
    duration_ms: num(body.durationMs),
    cause_code: cause?.code ?? null,
    cause_title: cause?.title ?? null,
    cause_fix: cause?.fix ?? null,
    details: { ...details, ua: String(body.ua ?? "").slice(0, 200) },
  });
  if (error) return NextResponse.json({ error: "Could not save." }, { status: 500 });

  // Keep the table small: nothing here is needed after two weeks.
  if (Math.random() < 0.02) {
    await supabaseServer.from("speaking_connection_reports").delete().lt("created_at", new Date(Date.now() - 14 * 86400000).toISOString());
  }
  return NextResponse.json({ ok: true });
}
