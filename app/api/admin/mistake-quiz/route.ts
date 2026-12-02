// app/api/admin/mistake-quiz/route.ts
//
// Admin-facing counterpart to app/api/cron/mistake-quiz-generator/route.ts
// (see lib/mistake-quiz-generator.ts for the actual generation logic).
// GET lets the admin panel show when the mistake-review quiz last
// regenerated without waiting for the scheduler; POST lets an admin
// force a run on demand - it regenerates TODAY's quiz (or creates it if the
// daily run hasn't happened yet).
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin-auth";
import { supabaseServer } from "@/lib/supabase";
import { generateMistakeReviewQuiz } from "@/lib/mistake-quiz-generator";
import { runQuizHealthCheck } from "@/lib/quiz-health-check";
import { explainError } from "@/lib/quiz-diagnostics";

// Building the quiz is one Gemini call over a day of mistakes: give it the same room as the cron route
// (without this a Vercel default limit can kill the request before it finishes, leaving no result).
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "quiz");
  if (unauthorized) return unauthorized;

  // One quiz per day now, so "status" = the most recently generated one.
  const { data, error } = await supabaseServer
    .from("quizzes")
    .select("id, title, published, auto_generated_at, auto_mistakes_analyzed")
    .eq("auto_source", "speaking_club_mistakes")
    .order("auto_generated_at", { ascending: false, nullsFirst: false })
    .limit(1);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // The generation log (quiz_generation_runs): newest first. If the table has not been created yet
  // (sql/schema.sql), say so instead of failing the whole panel.
  const RUN_COLUMNS =
    "id, created_at, finished_at, trigger, status, reason, error_stage, error_message, model, lookback_hours, mistakes_analyzed, questions_returned, questions_valid, questions_saved, category_counts, dropped_reasons, finish_reason, attempts, duration_ms, quiz_id, raw_snippet";
  let { data: runs, error: runsError } = await supabaseServer
    .from("quiz_generation_runs")
    .select(`${RUN_COLUMNS}, error_code, error_title, error_fix`)
    .order("created_at", { ascending: false })
    .limit(15);
  if (runsError) {
    // A table made before the error_code/title/fix columns were added: still show the rest.
    const retry = await supabaseServer.from("quiz_generation_runs").select(RUN_COLUMNS).order("created_at", { ascending: false }).limit(15);
    runs = retry.data as typeof runs;
    runsError = retry.error;
  }

  return NextResponse.json({ quiz: data?.[0] ?? null, runs: runsError ? null : runs ?? [], runsError: runsError?.message ?? null });
}

export async function POST(req: NextRequest) {
  const unauthorized = await requireAdmin(req, "quiz");
  if (unauthorized) return unauthorized;

  const body = await req.json().catch(() => null);

  // { action: "health" } — "Check everything": tests every prerequisite and reports what is wrong.
  if (body?.action === "health") {
    try {
      return NextResponse.json({ checks: await runQuizHealthCheck() });
    } catch (err: any) {
      return NextResponse.json({ error: err?.message ?? "The health check itself failed" }, { status: 500 });
    }
  }

  try {
    const result = await generateMistakeReviewQuiz({ trigger: "admin" });
    return NextResponse.json({ ok: true, ...result });
  } catch (err: any) {
    // The failure is already saved in the generation log; send the plain-language cause back too.
    const problem = err?.quizProblem ?? explainError(err, "unknown");
    return NextResponse.json(
      { error: err?.message ?? "There was a problem regenerating the quiz", problem },
      { status: 500 }
    );
  }
}
