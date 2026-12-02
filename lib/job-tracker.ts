// lib/job-tracker.ts
//
// Records every run of a scheduled (cron) job so the admin panel can answer "is it running, and if not,
// why?" without server logs. Tables: system_jobs (one heartbeat row per job) and system_job_runs (runs that
// did something or failed) — sql/schema.sql.
//
// Strictly best-effort: if the tables are missing or a write fails, the job itself is unaffected.
import { supabaseServer } from "@/lib/supabase";
import { explainError, type QuizProblem } from "@/lib/quiz-diagnostics";

export type JobOutcome = {
  status: "ok" | "failed";
  summary?: Record<string, unknown>;
  // Keep a row in system_job_runs for this run (it did something, or failed). Idle runs are only counted.
  eventful?: boolean;
  // For a run that finished without throwing but is still a problem (e.g. no API key set).
  problem?: QuizProblem;
};

let warnedMissingTable = false;

async function record(job: string, startedAt: number, outcome: JobOutcome, error: unknown | null, trigger: string) {
  try {
    const now = new Date().toISOString();
    const problem: QuizProblem | null = error ? explainError(error, "job") : outcome.problem ?? null;
    const message = error ? String((error as any)?.message ?? error).slice(0, 1000) : null;
    const failed = outcome.status === "failed";

    const { data: prev } = await supabaseServer
      .from("system_jobs")
      .select("consecutive_failures, run_count")
      .eq("job", job)
      .maybeSingle();

    const { error: upErr } = await supabaseServer.from("system_jobs").upsert({
      job,
      last_run_at: now,
      ...(failed ? {} : { last_ok_at: now }),
      last_status: outcome.status,
      last_summary: outcome.summary ?? null,
      last_error_code: failed ? problem?.code ?? "unknown" : null,
      last_error_title: failed ? problem?.title ?? "The job reported a problem" : null,
      last_error_fix: failed ? problem?.fix ?? null : null,
      last_error_message: failed ? message : null,
      consecutive_failures: failed ? (prev?.consecutive_failures ?? 0) + 1 : 0,
      run_count: (Number(prev?.run_count) || 0) + 1,
    });
    if (upErr) throw upErr;

    if (failed || outcome.eventful) {
      await supabaseServer.from("system_job_runs").insert({
        job,
        trigger,
        started_at: new Date(startedAt).toISOString(),
        status: outcome.status,
        duration_ms: Date.now() - startedAt,
        summary: outcome.summary ?? null,
        error_code: failed ? problem?.code ?? "unknown" : null,
        error_title: failed ? problem?.title ?? null : null,
        error_fix: failed ? problem?.fix ?? null : null,
        error_message: failed ? message : null,
      });
      // Keep the table small.
      await supabaseServer.from("system_job_runs").delete().lt("started_at", new Date(Date.now() - 14 * 86400000).toISOString());
    }
  } catch (e: any) {
    if (!warnedMissingTable) {
      warnedMissingTable = true;
      console.warn("[job-tracker] could not record a job run (is the system_jobs table created? sql/schema.sql):", e?.message ?? e);
    }
  }
}

/**
 * Runs `fn`, records how it went under `job`, and returns/throws exactly what `fn` did.
 * `describe` turns the result into the outcome to record (default: ok, not eventful).
 */
export async function trackJob<T>(
  job: string,
  fn: () => Promise<T>,
  describe?: (result: T) => JobOutcome,
  trigger = "cron"
): Promise<T> {
  const startedAt = Date.now();
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    await record(job, startedAt, { status: "failed", eventful: true }, error, trigger);
    throw error;
  }
  await record(job, startedAt, describe ? describe(result) : { status: "ok" }, null, trigger);
  return result;
}
