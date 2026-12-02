// Tester accounts: people who need to try the mock test whenever they like
// (the developer, teachers checking a change) without booking a slot or
// waiting for a week to unlock.
//
// Who counts as a tester is decided ONLY on the server, from the
// MOCK_TEST_TESTER_EMAILS env var (comma-separated emails). Nothing the
// browser sends can turn it on. Everyone else keeps the normal weekly +
// slot rules, and tester attempts never use up a real student's slot.
//
// What a tester skips:  week unlock dates / "already completed" limit,
//                       slot booking and the slot time window.
// What still applies:   login + active membership, one live attempt at a
//                       time (an old unfinished one is auto-abandoned when
//                       they start again), and the Gemini live-capacity cap.

export function getTesterEmails(): string[] {
  return (process.env.MOCK_TEST_TESTER_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isMockTestTester(user: { email?: string | null } | null | undefined): boolean {
  const email = user?.email?.trim().toLowerCase();
  if (!email) return false;
  return getTesterEmails().includes(email);
}

// A stand-in "slot" for testers: already open, 25 minutes long. Never
// written to mock_test_slot_bookings.
export function testerSlot(now = Date.now(), minutes = 25) {
  return {
    slotStart: new Date(now - 60_000).toISOString(),
    slotEnd: new Date(now + minutes * 60_000).toISOString(),
    status: "booked" as const,
  };
}
