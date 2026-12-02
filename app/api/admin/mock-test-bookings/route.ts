import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase";
import { requireAdmin } from "@/lib/admin-auth";

// Slot bookings, for the admin panel (app/admin/mock-test/page.tsx).
//
// Students can NOT cancel or change a booked slot themselves (see POST in
// app/api/mock-test/slot/route.ts): if one needs a different time, an admin cancels the booking
// here and the student then picks a new slot on their own.
//
// A booking can be cancelled while it is `booked` (not started yet) or `no_show` (missed — cancelling
// it also lifts the "you missed your slot this week" block so they can pick again this week). A test
// that is `in_progress` or `completed` is never touched.
const LIST_STATUSES = ["booked", "in_progress", "no_show"];
const CANCELLABLE = ["booked", "no_show"];

export async function GET(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "mock-test");
  if (unauthorized) return unauthorized;

  // Recent + upcoming only: anything older than a week is history nobody needs to change.
  const since = new Date(Date.now() - 7 * 86400000).toISOString();
  const { data, error } = await supabaseServer
    .from("mock_test_slot_bookings")
    .select("id, student_id, slot_start, slot_end, status, created_at")
    .in("status", LIST_STATUSES)
    .gte("slot_start", since)
    .order("slot_start", { ascending: true })
    .limit(500);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = data ?? [];
  const studentIds = Array.from(new Set(rows.map((r) => r.student_id)));
  const students = new Map<string, { name: string; user_email: string | null; phone: string }>();
  if (studentIds.length > 0) {
    const { data: st } = await supabaseServer.from("students").select("id, name, user_email, phone").in("id", studentIds);
    for (const s of st ?? []) students.set(s.id, { name: s.name, user_email: s.user_email, phone: s.phone });
  }

  return NextResponse.json({
    bookings: rows.map((r) => ({
      id: r.id,
      slotStart: r.slot_start,
      slotEnd: r.slot_end,
      status: r.status,
      studentName: students.get(r.student_id)?.name ?? "Unknown",
      studentEmail: students.get(r.student_id)?.user_email ?? null,
      studentPhone: students.get(r.student_id)?.phone ?? null,
      canCancel: CANCELLABLE.includes(r.status),
    })),
  });
}

// POST { bookingId } — cancel one booking.
export async function POST(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "mock-test");
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => null);
  const bookingId = body?.bookingId;
  if (typeof bookingId !== "string" || !bookingId) {
    return NextResponse.json({ error: "Missing booking." }, { status: 400 });
  }

  const { data, error } = await supabaseServer
    .from("mock_test_slot_bookings")
    .update({ status: "cancelled" })
    .eq("id", bookingId)
    .in("status", CANCELLABLE)
    .select("id")
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) {
    return NextResponse.json(
      { error: "This booking can't be cancelled (the test has already started or finished, or it was already cancelled)." },
      { status: 409 }
    );
  }
  return NextResponse.json({ ok: true });
}
