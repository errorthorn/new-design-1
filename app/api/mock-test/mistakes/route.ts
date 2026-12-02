// app/api/mock-test/mistakes/route.ts
//
// Mock Test tab of the Mistake Log page. Same shape as /api/speaking-club/mistakes (category filter for the
// per-category tabs, per-category counts on the first page); both are thin wrappers over lib/mistake-logs-db.ts.
import { NextRequest, NextResponse } from "next/server";
import { requireActiveMember } from "@/lib/api-auth";
import { getMistakeCategoryCounts, getMistakeLogsPage, MISTAKE_CATEGORIES, type MistakeCategory } from "@/lib/mistake-logs-db";

export async function GET(req: NextRequest) {
  const { user, response } = await requireActiveMember();
  if (!user) return response!;

  const cursor = req.nextUrl.searchParams.get("cursor");
  const rawCategory = req.nextUrl.searchParams.get("category");
  const category = (MISTAKE_CATEGORIES as readonly string[]).includes(rawCategory ?? "") ? (rawCategory as MistakeCategory) : null;
  if (rawCategory && !category) return NextResponse.json({ error: "Unknown category" }, { status: 400 });

  try {
    const page = await getMistakeLogsPage("mock_test", user.email, cursor, category);
    // Per-category totals only ride along on the first, unfiltered page.
    const counts = !cursor && !category ? await getMistakeCategoryCounts("mock_test", user.email) : undefined;
    return NextResponse.json(counts ? { ...page, counts } : page);
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? "There was a problem loading mistakes" }, { status: 500 });
  }
}
