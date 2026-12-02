// lib/quiz-health-check.ts
//
// "Check everything" for the daily mistake quiz. Runs every prerequisite the generator depends on and
// reports each one as ok / warn / fail with what to do about it, so a quiz that does not appear can be
// traced to its cause from the admin panel alone, without access to the database or server logs.
// Nothing here changes real data: the write test inserts a throwaway quiz and removes it again.
import { GoogleGenAI, Type } from "@google/genai";
import { supabaseServer } from "@/lib/supabase";
import { LOOKBACK_HOURS, MIN_MISTAKES_REQUIRED, QUIZ_MODEL } from "@/lib/mistake-quiz-generator";
import { explainError } from "@/lib/quiz-diagnostics";

export type HealthCheck = {
  key: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
};

const REQUIRED_TABLES = ["mistake_logs", "quizzes", "quiz_questions", "quiz_attempts", "quiz_generation_runs"];

function failFrom(key: string, label: string, err: unknown, stage: string): HealthCheck {
  const p = explainError(err, stage);
  const raw = String((err as any)?.message ?? err ?? "").slice(0, 300);
  return { key, label, status: "fail", detail: `${p.title}. ${raw}`, fix: p.fix };
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return await Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);
}

export async function runQuizHealthCheck(): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];

  // 1. Settings -------------------------------------------------------------
  const apiKey = process.env.GEMINI_MISTAKE_QUIZ_API_KEY;
  checks.push(
    apiKey
      ? { key: "env_gemini_key", label: "Gemini API key", status: "ok", detail: "GEMINI_MISTAKE_QUIZ_API_KEY is set." }
      : {
          key: "env_gemini_key",
          label: "Gemini API key",
          status: "fail",
          detail: "GEMINI_MISTAKE_QUIZ_API_KEY is not set, so no quiz can be generated.",
          fix: "Add GEMINI_MISTAKE_QUIZ_API_KEY to the server environment (Vercel > Settings > Environment Variables) and redeploy.",
        }
  );
  checks.push(
    process.env.CRON_SECRET || process.env.ADMIN_SECRET
      ? { key: "env_cron_secret", label: "Scheduler secret", status: "ok", detail: process.env.CRON_SECRET ? "CRON_SECRET is set." : "CRON_SECRET is not set; the scheduler can use ADMIN_SECRET instead." }
      : {
          key: "env_cron_secret",
          label: "Scheduler secret",
          status: "fail",
          detail: "Neither CRON_SECRET nor ADMIN_SECRET is set, so the scheduled run is always refused.",
          fix: "Set CRON_SECRET in the server environment and send the same value in the x-cron-secret header from the scheduler.",
        }
  );

  // 2. Database: tables ------------------------------------------------------
  const missingTables: string[] = [];
  let tableProblem: HealthCheck | null = null;
  await Promise.all(
    REQUIRED_TABLES.map(async (t) => {
      try {
        const { error } = await supabaseServer.from(t).select("id", { head: true, count: "exact" }).limit(1);
        if (error) throw error;
      } catch (e) {
        missingTables.push(t);
        tableProblem = tableProblem ?? failFrom("db_tables", "Database tables", e, "fetch_mistakes");
      }
    })
  );
  checks.push(
    missingTables.length === 0
      ? { key: "db_tables", label: "Database tables", status: "ok", detail: `All ${REQUIRED_TABLES.length} tables are reachable.` }
      : { ...(tableProblem as unknown as HealthCheck), detail: `Cannot read: ${missingTables.join(", ")}. ${(tableProblem as unknown as HealthCheck | null)?.detail ?? ""}` }
  );

  // 3. Database: columns on quizzes -----------------------------------------
  try {
    const { error } = await supabaseServer.from("quizzes").select("auto_source, auto_generated_at, auto_mistakes_analyzed").limit(1);
    if (error) throw error;
    checks.push({ key: "db_columns", label: "Quiz columns", status: "ok", detail: "quizzes has the auto-generation columns." });
  } catch (e) {
    checks.push(failFrom("db_columns", "Quiz columns", e, "find_quiz"));
  }

  // 4. Database: can it write? (throwaway quiz, removed straight away) --------
  let writeOk = false;
  try {
    const { data: quiz, error: qErr } = await supabaseServer
      .from("quizzes")
      .insert({ title: "__health_check__", description: "Temporary row from the quiz health check.", published: false, position: 0 })
      .select("id")
      .single();
    if (qErr) throw qErr;
    try {
      const { error: qqErr } = await supabaseServer.from("quiz_questions").insert({
        quiz_id: quiz.id,
        question: "health check",
        options: ["a", "b", "c", "d"],
        correct_index: 0,
        explanation: "health check",
        position: 0,
      });
      if (qqErr) throw qqErr;
      writeOk = true;
    } finally {
      await supabaseServer.from("quiz_questions").delete().eq("quiz_id", quiz.id);
      await supabaseServer.from("quizzes").delete().eq("id", quiz.id);
    }
    checks.push({ key: "db_write", label: "Saving quizzes", status: "ok", detail: "A test quiz and question could be saved and removed." });
  } catch (e) {
    if (!writeOk) checks.push(failFrom("db_write", "Saving quizzes", e, "save_questions"));
  }

  // 5. Is there enough to build a quiz from? ----------------------------------
  try {
    const since = new Date(Date.now() - LOOKBACK_HOURS * 3600 * 1000).toISOString();
    const since7 = new Date(Date.now() - 7 * 86400 * 1000).toISOString();
    const [{ count: last24 }, { count: last7d }, { data: newest }] = await Promise.all([
      supabaseServer.from("mistake_logs").select("id", { head: true, count: "exact" }).eq("source", "speaking_club").gte("created_at", since),
      supabaseServer.from("mistake_logs").select("id", { head: true, count: "exact" }).eq("source", "speaking_club").gte("created_at", since7),
      supabaseServer.from("mistake_logs").select("created_at").eq("source", "speaking_club").order("created_at", { ascending: false }).limit(1),
    ]);
    const n24 = last24 ?? 0;
    const n7 = last7d ?? 0;
    const newestAt = newest?.[0]?.created_at ? new Date(newest[0].created_at as string).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" }) : "never";
    if (n24 >= MIN_MISTAKES_REQUIRED) {
      checks.push({ key: "mistakes", label: "Speaking Club mistakes to learn from", status: "ok", detail: `${n24} mistakes in the last ${LOOKBACK_HOURS}h (need at least ${MIN_MISTAKES_REQUIRED}).` });
    } else if (n7 === 0) {
      checks.push({
        key: "mistakes",
        label: "Speaking Club mistakes to learn from",
        status: "warn",
        detail: `0 mistakes in the last 7 days (newest ever: ${newestAt}). The daily run will be skipped.`,
        fix: "Mistakes come from Speaking Club AI feedback. If students are having calls but nothing is logged, check the speaking feedback worker (its run results and GEMINI_SPEAKING_FEEDBACK_API_KEY).",
      });
    } else {
      checks.push({
        key: "mistakes",
        label: "Speaking Club mistakes to learn from",
        status: "warn",
        detail: `Only ${n24} mistakes in the last ${LOOKBACK_HOURS}h (need ${MIN_MISTAKES_REQUIRED}); ${n7} in the last 7 days. A normal scheduled run would be skipped today.`,
        fix: "Not an error: there just were not enough Speaking Club mistakes today. A manual run can look further back through the cron route's ?hours= option (e.g. ?hours=168).",
      });
    }
  } catch (e) {
    checks.push(failFrom("mistakes", "Speaking Club mistakes to learn from", e, "fetch_mistakes"));
  }

  // 6. Can we really talk to Gemini with this key/model? ----------------------
  if (apiKey) {
    const t0 = Date.now();
    try {
      const ai = new GoogleGenAI({ apiKey });
      const res = await withTimeout(
        ai.models.generateContent({
          model: QUIZ_MODEL,
          contents: [{ role: "user", parts: [{ text: "Reply with ok=true." }] }],
          config: {
            responseMimeType: "application/json",
            responseSchema: { type: Type.OBJECT, properties: { ok: { type: Type.BOOLEAN } }, required: ["ok"] },
            maxOutputTokens: 50,
          },
        }),
        25000,
        "The Gemini test call"
      );
      if (!res.text) throw new Error("Empty response from Gemini");
      checks.push({ key: "gemini_call", label: "Gemini connection", status: "ok", detail: `${QUIZ_MODEL} answered in ${((Date.now() - t0) / 1000).toFixed(1)}s with structured JSON output.` });
    } catch (e) {
      const c = failFrom("gemini_call", "Gemini connection", e, "gemini");
      checks.push({ ...c, detail: `Model ${QUIZ_MODEL}. ${c.detail}` });
    }
  } else {
    checks.push({ key: "gemini_call", label: "Gemini connection", status: "fail", detail: "Skipped: no API key.", fix: "Set GEMINI_MISTAKE_QUIZ_API_KEY first." });
  }

  // 7. Is the scheduler really running it, and how did the last runs go? -------
  try {
    const { data: runs, error } = await supabaseServer
      .from("quiz_generation_runs")
      .select("created_at, trigger, status, reason, error_message, error_stage, error_title, error_fix")
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) throw error;
    const all = runs ?? [];
    const lastCron = all.find((r) => r.trigger === "cron");
    const last = all[0];
    const hoursAgo = (iso: string) => Math.round((Date.now() - new Date(iso).getTime()) / 3600000);
    if (!lastCron) {
      checks.push({
        key: "scheduler",
        label: "Scheduler",
        status: "warn",
        detail: "No scheduled run has been recorded yet.",
        fix: "Make sure the scheduler (e.g. cron-job.org) calls /api/cron/mistake-quiz-generator once a day with the x-cron-secret header. You can test it by calling the URL with ?wait=1.",
      });
    } else if (hoursAgo(lastCron.created_at) > 26) {
      checks.push({
        key: "scheduler",
        label: "Scheduler",
        status: "fail",
        detail: `The last scheduled run was ${hoursAgo(lastCron.created_at)} hours ago.`,
        fix: "The scheduler stopped calling the route (or its calls are refused). Check the job in cron-job.org, its URL, and that the x-cron-secret header matches CRON_SECRET.",
      });
    } else {
      checks.push({ key: "scheduler", label: "Scheduler", status: "ok", detail: `Last scheduled run ${hoursAgo(lastCron.created_at)}h ago.` });
    }
    if (last) {
      if (last.status === "failed") {
        checks.push({
          key: "last_run",
          label: "Most recent run",
          status: "fail",
          detail: `Failed while ${last.error_stage ?? "running"}: ${last.error_title ?? last.error_message ?? "unknown error"}`,
          fix: last.error_fix ?? undefined,
        });
      } else if (last.status === "running" && Date.now() - new Date(last.created_at).getTime() > 3 * 60000) {
        checks.push({
          key: "last_run",
          label: "Most recent run",
          status: "fail",
          detail: "It never finished (the server stopped it, most likely a time limit).",
          fix: "Check the Vercel function logs for that time. The route allows 60s (maxDuration); a slow Gemini answer can exceed it.",
        });
      } else {
        checks.push({ key: "last_run", label: "Most recent run", status: "ok", detail: `${last.status}${last.reason ? ` (${last.reason.replace(/_/g, " ")})` : ""}, ${hoursAgo(last.created_at)}h ago.` });
      }
    }
  } catch (e) {
    checks.push(failFrom("scheduler", "Scheduler", e, "fetch_mistakes"));
  }

  // 8. What students would actually see -----------------------------------
  try {
    const { data: live, error } = await supabaseServer
      .from("quizzes")
      .select("id, title, published, auto_generated_at")
      .eq("auto_source", "speaking_club_mistakes")
      .eq("published", true)
      .order("auto_generated_at", { ascending: false })
      .limit(1);
    if (error) throw error;
    const quiz = live?.[0];
    if (!quiz) {
      checks.push({ key: "live_quiz", label: "Quiz students can see", status: "warn", detail: "No auto-generated quiz is published right now.", fix: "Run the generator, or publish today's quiz from the list below if it exists." });
    } else {
      const { count } = await supabaseServer.from("quiz_questions").select("id", { head: true, count: "exact" }).eq("quiz_id", quiz.id);
      if (!count) {
        checks.push({ key: "live_quiz", label: "Quiz students can see", status: "fail", detail: `"${quiz.title}" is published but has no questions.`, fix: "Press Regenerate now. If that fails too, the run details show why." });
      } else {
        checks.push({ key: "live_quiz", label: "Quiz students can see", status: "ok", detail: `"${quiz.title}" is published with ${count} questions.` });
      }
    }
  } catch (e) {
    checks.push(failFrom("live_quiz", "Quiz students can see", e, "find_quiz"));
  }

  return checks;
}
