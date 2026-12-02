// lib/speaking-club-health.ts
//
// Speaking Club "Check everything" + a live look at the AI-feedback queue, for the admin panel
// (Speaking Club > Health). Like the quiz health check, it reports each prerequisite as ok / warn / fail with
// what to do about it, so a missing or late feedback can be traced to its cause without database or server-log
// access. Nothing here changes data.
//
// The feedback path, so the checks make sense: the student's browser transcribes the call and sends the
// transcript (speaking_feedback row, status 'pending') -> a scheduler calls /api/cron/speaking-club-feedback-worker
// about every minute -> the worker asks Gemini (GEMINI_SPEAKING_FEEDBACK_API_KEY) and marks the row 'done'.
import { GoogleGenAI, Type } from "@google/genai";
import { supabaseServer } from "@/lib/supabase";
import { explainError } from "@/lib/quiz-diagnostics";
import type { HealthCheck } from "@/lib/quiz-health-check";

const FEEDBACK_MODEL = process.env.GEMINI_TEXT_MODEL || "gemini-3.1-flash-lite";

// How long each job may go without a run before it counts as "not running". Matched to how often each is
// meant to be called (the feedback worker and alerts about every minute, the clean-up once a day).
const JOB_EXPECTATIONS: { job: string; label: string; maxGapMin: number; howOften: string; required: boolean }[] = [
  { job: "speaking-club-feedback-worker", label: "Feedback worker", maxGapMin: 15, howOften: "every minute", required: true },
  { job: "speaking-club-alerts", label: "Partner-absence alerts", maxGapMin: 30, howOften: "every 1–2 minutes", required: false },
  { job: "data-cleanup", label: "Daily clean-up", maxGapMin: 36 * 60, howOften: "once a day", required: false },
];

export { JOB_EXPECTATIONS };

function failFrom(key: string, label: string, err: unknown, stage: string): HealthCheck {
  const p = explainError(err, stage);
  const raw = String((err as any)?.message ?? err ?? "").slice(0, 300);
  return { key, label, status: "fail", detail: `${p.title}. ${raw}`, fix: p.fix };
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return await Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);
}

function ago(iso: string): string {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

// ---------------------------------------------------------------------------------------------
// The feedback queue, as it is right now.
// ---------------------------------------------------------------------------------------------
export type QueueRow = {
  id: string;
  studentUsername: string;
  createdAt: string;
  status: "pending" | "processing" | "failed";
  attempts: number;
  waitingMinutes: number;
  // Why it is waiting or failed, in plain words (from the row's last_error, or from the state of the queue).
  reason: string;
  fix?: string;
};

export type QueueSnapshot = {
  pending: number;
  processing: number;
  failed: number;
  doneLast24h: number;
  oldestPendingMinutes: number | null;
  coolingUntil: string | null; // the queue is paused after a Gemini quota error until this moment
  stuckProcessing: number; // 'processing' for over 10 minutes: a run was killed midway
  rows: QueueRow[];
};

export async function getQueueSnapshot(): Promise<QueueSnapshot> {
  const nowIso = new Date().toISOString();
  const count = async (build: (q: any) => any) => {
    const { count, error } = await build(supabaseServer.from("speaking_feedback").select("id", { count: "exact", head: true }));
    if (error) throw error;
    return (count as number | null) ?? 0;
  };
  const [pending, processing, failed, doneLast24h] = await Promise.all([
    count((q) => q.eq("status", "pending")),
    count((q) => q.eq("status", "processing")),
    count((q) => q.eq("status", "failed")),
    count((q) => q.eq("status", "done").gte("processed_at", new Date(Date.now() - 86400000).toISOString())),
  ]);

  // Rows that are not finished: oldest first for pending (the ones a student is waiting on), plus recent failures.
  const cols = "id, student_username, created_at, status, attempt_count, claimed_at, last_error";
  let rowsRes = await supabaseServer
    .from("speaking_feedback")
    .select(cols)
    .in("status", ["pending", "processing", "failed"])
    .order("created_at", { ascending: true })
    .limit(40);
  if (rowsRes.error && /claimed_at|last_error/i.test(rowsRes.error.message ?? "")) {
    // Columns from newer migrations are missing: still list the rows, without reasons.
    rowsRes = (await supabaseServer
      .from("speaking_feedback")
      .select("id, student_username, created_at, status, attempt_count")
      .in("status", ["pending", "processing", "failed"])
      .order("created_at", { ascending: true })
      .limit(40)) as typeof rowsRes;
  }
  if (rowsRes.error) throw rowsRes.error;
  const raw = (rowsRes.data ?? []) as any[];

  const cooling = raw
    .filter((r) => r.status === "pending" && r.claimed_at && r.claimed_at > nowIso)
    .map((r) => r.claimed_at as string)
    .sort()
    .pop();

  const rows: QueueRow[] = raw.map((r) => {
    const waitingMinutes = Math.round((Date.now() - new Date(r.created_at).getTime()) / 60000);
    let reason: string;
    let fix: string | undefined;
    if (r.last_error) {
      const p = explainError(new Error(String(r.last_error)), "gemini");
      reason = p.code === "unknown" ? String(r.last_error) : p.title;
      fix = p.code === "unknown" ? undefined : p.fix;
    } else if (r.status === "processing") {
      reason = "Being processed right now";
    } else if (r.status === "failed") {
      reason = "Failed after all attempts (no reason was saved)";
    } else if (r.claimed_at && r.claimed_at > nowIso) {
      reason = "Waiting: the queue is paused after a Gemini quota error";
      fix = "It resumes by itself. If it is the daily quota, it can take until the quota resets (see Google AI Studio for the key's limits).";
    } else if (r.attempt_count > 0) {
      reason = `Waiting for the next retry (attempt ${r.attempt_count} did not finish)`;
    } else {
      reason = "Waiting for the feedback worker to pick it up";
    }
    return {
      id: r.id,
      studentUsername: r.student_username,
      createdAt: r.created_at,
      status: r.status,
      attempts: r.attempt_count ?? 0,
      waitingMinutes,
      reason,
      fix,
    };
  });

  const oldestPending = raw.filter((r) => r.status === "pending").map((r) => r.created_at as string).sort()[0];
  const staleCutoff = Date.now() - 10 * 60000;
  const stuckProcessing = raw.filter((r) => r.status === "processing" && r.claimed_at && new Date(r.claimed_at).getTime() < staleCutoff).length;

  return {
    pending,
    processing,
    failed,
    doneLast24h,
    oldestPendingMinutes: oldestPending ? Math.round((Date.now() - new Date(oldestPending).getTime()) / 60000) : null,
    coolingUntil: cooling ?? null,
    stuckProcessing,
    rows,
  };
}

// ---------------------------------------------------------------------------------------------
// "Check everything"
// ---------------------------------------------------------------------------------------------
const TABLES = ["speaking_feedback", "speaking_shifts", "speaking_attendance", "mistake_logs", "system_jobs"];

export async function runSpeakingClubHealthCheck(): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  const apiKey = process.env.GEMINI_SPEAKING_FEEDBACK_API_KEY;

  // 1. Settings -------------------------------------------------------------
  checks.push(
    apiKey
      ? { key: "env_feedback_key", label: "Feedback Gemini key", status: "ok", detail: "GEMINI_SPEAKING_FEEDBACK_API_KEY is set." }
      : {
          key: "env_feedback_key",
          label: "Feedback Gemini key",
          status: "fail",
          detail: "GEMINI_SPEAKING_FEEDBACK_API_KEY is not set: no Speaking Club feedback can ever be generated.",
          fix: "Add GEMINI_SPEAKING_FEEDBACK_API_KEY to the server environment (Vercel > Settings > Environment Variables) and redeploy.",
        }
  );
  checks.push(
    process.env.CRON_SECRET || process.env.ADMIN_SECRET
      ? { key: "env_cron_secret", label: "Scheduler secret", status: "ok", detail: process.env.CRON_SECRET ? "CRON_SECRET is set." : "CRON_SECRET is not set; ADMIN_SECRET is used instead." }
      : {
          key: "env_cron_secret",
          label: "Scheduler secret",
          status: "fail",
          detail: "Neither CRON_SECRET nor ADMIN_SECRET is set, so every scheduled call is refused.",
          fix: "Set CRON_SECRET in the server environment and send the same value in the x-cron-secret header from the scheduler.",
        }
  );
  checks.push(
    process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN
      ? { key: "env_turn", label: "Call relay (TURN)", status: "ok", detail: "Cloudflare TURN credentials are set." }
      : {
          key: "env_turn",
          label: "Call relay (TURN)",
          status: "warn",
          detail: "CLOUDFLARE_TURN_KEY_ID / CLOUDFLARE_TURN_API_TOKEN are not set. Calls work for most students, but students on strict networks (some mobile data, offices) cannot connect to their partner.",
          fix: "Create a TURN key in Cloudflare (Calls > TURN) and set both variables.",
        }
  );

  // 2. Database -------------------------------------------------------------
  const badTables: string[] = [];
  let tableErr: unknown = null;
  await Promise.all(
    TABLES.map(async (t) => {
      try {
        const { error } = await supabaseServer.from(t).select("*", { head: true, count: "exact" }).limit(1);
        if (error) throw error;
      } catch (e) {
        badTables.push(t);
        tableErr = tableErr ?? e;
      }
    })
  );
  if (badTables.length === 0) {
    checks.push({ key: "db_tables", label: "Database tables", status: "ok", detail: `All ${TABLES.length} tables are reachable.` });
  } else {
    const c = failFrom("db_tables", "Database tables", tableErr, "fetch");
    checks.push({ ...c, detail: `Cannot read: ${badTables.join(", ")}. ${c.detail}` });
  }

  try {
    const { error } = await supabaseServer.from("speaking_feedback").select("claimed_at, last_error, report_json, topic_title").limit(1);
    if (error) throw error;
    checks.push({ key: "db_columns", label: "Feedback table columns", status: "ok", detail: "speaking_feedback has the columns the worker uses." });
  } catch (e) {
    const c = failFrom("db_columns", "Feedback table columns", e, "fetch");
    checks.push({ ...c, fix: `${c.fix} (the feedback worker needs claimed_at, last_error, report_json and topic_title on speaking_feedback)` });
  }

  // 3. Is the scheduler really calling each job? ------------------------------
  let jobs: Record<string, any> = {};
  try {
    const { data, error } = await supabaseServer.from("system_jobs").select("*");
    if (error) throw error;
    for (const j of data ?? []) jobs[j.job] = j;
  } catch (e) {
    checks.push(failFrom("job_log", "Job log", e, "fetch"));
    jobs = {};
  }
  for (const exp of JOB_EXPECTATIONS) {
    const j = jobs[exp.job];
    const key = `job_${exp.job}`;
    if (!j) {
      checks.push({
        key,
        label: exp.label,
        status: exp.required ? "fail" : "warn",
        detail: "No run has ever been recorded.",
        fix: `The scheduler (e.g. cron-job.org) must call /api/cron/${exp.job} ${exp.howOften} with the x-cron-secret header. Test it once by opening the URL with ?wait=1 and the header. (If you just deployed this update, wait a couple of minutes.)`,
      });
      continue;
    }
    const gapMin = (Date.now() - new Date(j.last_run_at).getTime()) / 60000;
    if (gapMin > exp.maxGapMin) {
      checks.push({
        key,
        label: exp.label,
        status: exp.required ? "fail" : "warn",
        detail: `Last run ${ago(j.last_run_at)} (should run ${exp.howOften}).`,
        fix: `The scheduler stopped calling /api/cron/${exp.job}, or its calls are refused. Check the job in cron-job.org (URL, schedule, enabled) and that its x-cron-secret header equals CRON_SECRET.`,
      });
    } else if (j.last_status === "failed") {
      checks.push({
        key,
        label: exp.label,
        status: "fail",
        detail: `Running, but the last run failed ${ago(j.last_run_at)} (${j.consecutive_failures} in a row): ${j.last_error_title ?? "unknown error"}.`,
        fix: j.last_error_fix ?? undefined,
      });
    } else {
      checks.push({ key, label: exp.label, status: "ok", detail: `Last run ${ago(j.last_run_at)}.` });
    }
  }

  // 4. The feedback queue ------------------------------------------------------
  try {
    const q = await getQueueSnapshot();
    const workerRunning = jobs["speaking-club-feedback-worker"] && (Date.now() - new Date(jobs["speaking-club-feedback-worker"].last_run_at).getTime()) / 60000 <= 15;
    const oldest = q.oldestPendingMinutes;
    if (q.pending === 0 && q.processing === 0 && q.failed === 0) {
      checks.push({ key: "queue", label: "Feedback queue", status: "ok", detail: `Empty. ${q.doneLast24h} feedback finished in the last 24 hours.` });
    } else if (oldest != null && oldest > 45) {
      // Work out the most likely reason a row has been waiting this long.
      let why: string;
      let fix: string;
      if (!apiKey) {
        why = "the feedback Gemini key is not set";
        fix = "Set GEMINI_SPEAKING_FEEDBACK_API_KEY and redeploy.";
      } else if (!workerRunning) {
        why = "the feedback worker is not being called by the scheduler";
        fix = "Fix the scheduler for /api/cron/speaking-club-feedback-worker (see the Feedback worker line above).";
      } else if (q.coolingUntil) {
        why = "the queue is paused after a Gemini quota (429) error";
        fix = "It resumes by itself at the time shown. If it is the daily quota of the key, it waits until the quota resets; use a key with more quota, or lower FEEDBACK_WORKER_RPM.";
      } else {
        const withReason = q.rows.find((r) => r.status !== "failed" && r.fix);
        why = withReason ? withReason.reason : "the worker is running but not finishing these rows";
        fix = withReason?.fix ?? "Open one of the waiting rows below: its reason is the last error the worker saved. Also check the Vercel function logs for \"[speaking-feedback-worker]\".";
      }
      checks.push({
        key: "queue",
        label: "Feedback queue",
        status: "fail",
        detail: `${q.pending} waiting, the oldest for ${Math.round(oldest / 60 * 10) / 10} h. Most likely because ${why}.`,
        fix,
      });
    } else {
      checks.push({
        key: "queue",
        label: "Feedback queue",
        status: "ok",
        detail: `${q.pending} waiting${oldest != null ? ` (oldest ${oldest} min)` : ""}, ${q.processing} being processed. Normally feedback is ready within about 30 minutes.`,
      });
    }
    if (q.failed > 0) {
      const top = new Map<string, number>();
      for (const r of q.rows.filter((r) => r.status === "failed")) top.set(r.reason, (top.get(r.reason) ?? 0) + 1);
      checks.push({
        key: "queue_failed",
        label: "Feedback that failed for good",
        status: "warn",
        detail: `${q.failed} row${q.failed === 1 ? "" : "s"} failed after all attempts. ${Array.from(top.entries()).map(([k, v]) => `${k} ×${v}`).join("; ")}`,
        fix: "The student sees \"Feedback couldn't be generated\". Fix the cause above, then set those rows' status back to 'pending' in the Supabase table editor (speaking_feedback) to retry them.",
      });
    }
    if (q.stuckProcessing > 0) {
      checks.push({
        key: "queue_stuck",
        label: "Stuck rows",
        status: "warn",
        detail: `${q.stuckProcessing} row${q.stuckProcessing === 1 ? " has" : "s have"} been 'processing' for over 10 minutes (a run was killed midway).`,
        fix: "The worker hands these back to the queue by itself on its next run. If they stay, the worker is not running.",
      });
    }
  } catch (e) {
    checks.push(failFrom("queue", "Feedback queue", e, "fetch"));
  }

  // 5. Did the students' transcripts arrive at all? ---------------------------
  try {
    const since = new Date(Date.now() - 86400000).toISOString();
    const [{ data: att, error: aErr }, { data: fb, error: fErr }] = await Promise.all([
      supabaseServer.from("speaking_attendance").select("username").eq("qualified", true).gte("created_at", since).limit(2000),
      supabaseServer.from("speaking_feedback").select("student_username").gte("created_at", since).limit(2000),
    ]);
    if (aErr) throw aErr;
    if (fErr) throw fErr;
    const attended = new Set((att ?? []).map((r) => r.username as string));
    const got = new Set((fb ?? []).map((r) => r.student_username as string));
    const missing = Array.from(attended).filter((u) => !got.has(u));
    if (attended.size === 0) {
      checks.push({ key: "transcripts", label: "Transcripts received", status: "ok", detail: "No attended sessions in the last 24 hours." });
    } else if (missing.length === 0) {
      checks.push({ key: "transcripts", label: "Transcripts received", status: "ok", detail: `All ${attended.size} students who attended in the last 24 hours sent their transcript.` });
    } else {
      checks.push({
        key: "transcripts",
        label: "Transcripts received",
        status: "warn",
        detail: `${missing.length} of ${attended.size} students who attended in the last 24 hours have no transcript on the server.`,
        fix: "Those students' transcripts never arrived, so no feedback can be made for them. Usual causes: the student's own Gemini key (quota used up, key removed) so the browser could not transcribe, a blocked microphone, or leaving the call page before it finished saving. Ask one of them; the Speaking Club call report on their side says which.",
      });
    }
  } catch (e) {
    checks.push(failFrom("transcripts", "Transcripts received", e, "fetch"));
  }

  // 5b. Do calls actually connect? -------------------------------------------------
  try {
    const c = await getConnectionSummary();
    if (c.sessions === 0) {
      checks.push({ key: "connections", label: "Call connections (24h)", status: "ok", detail: "No call attempts reported in the last 24 hours." });
    } else {
      const failRate = c.neverConnected / c.sessions;
      const top = c.causes[0];
      const detail = `${c.connected} of ${c.sessions} call attempts connected${c.medianConnectSeconds != null ? ` (typically in ${c.medianConnectSeconds}s)` : ""}; ${c.neverConnected} never connected${c.slow ? `, ${c.slow} needed a retry or took 30s+` : ""}.${top ? ` Most common cause: ${top.title}.` : ""}`;
      checks.push({
        key: "connections",
        label: "Call connections (24h)",
        status: c.sessions >= 5 && failRate > 0.2 ? "fail" : failRate > 0.05 || c.slow > 0 ? "warn" : "ok",
        detail,
        fix: top?.fix,
      });
    }
  } catch (e) {
    checks.push(failFrom("connections", "Call connections (24h)", e, "fetch"));
  }

  // 6. Can we really talk to Gemini with this key and model? -----------------
  if (apiKey) {
    const t0 = Date.now();
    try {
      const ai = new GoogleGenAI({ apiKey });
      const res = await withTimeout(
        ai.models.generateContent({
          model: FEEDBACK_MODEL,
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
      checks.push({ key: "gemini_call", label: "Gemini connection", status: "ok", detail: `${FEEDBACK_MODEL} answered in ${((Date.now() - t0) / 1000).toFixed(1)}s.` });
    } catch (e) {
      const c = failFrom("gemini_call", "Gemini connection", e, "gemini");
      checks.push({ ...c, detail: `Model ${FEEDBACK_MODEL}. ${c.detail}` });
    }
  } else {
    checks.push({ key: "gemini_call", label: "Gemini connection", status: "fail", detail: "Skipped: no API key.", fix: "Set GEMINI_SPEAKING_FEEDBACK_API_KEY first." });
  }

  return checks;
}

// ---------------------------------------------------------------------------------------------
// Call connections: how often students' calls connect, and why the ones that did not failed
// (reports from the students' browsers, see lib/speaking-connection.ts).
// ---------------------------------------------------------------------------------------------
export type ConnectionSummary = {
  sessions: number; // distinct (student, shift) call attempts in the last 24h
  connected: number;
  neverConnected: number;
  slow: number; // had to retry / took over 30s but did connect
  medianConnectSeconds: number | null;
  causes: { code: string; title: string; fix: string; count: number }[];
  recent: { at: string; username: string; roomCode: string | null; title: string; fix: string; facts: string }[];
};

export async function getConnectionSummary(): Promise<ConnectionSummary> {
  const since = new Date(Date.now() - 86400000).toISOString();
  const { data, error } = await supabaseServer
    .from("speaking_connection_reports")
    .select("created_at, username, shift_id, room_code, outcome, time_to_connect_ms, cause_code, cause_title, cause_fix, details")
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .limit(2000);
  if (error) throw error;

  type Row = NonNullable<typeof data>[number];
  const bySession = new Map<string, Row[]>();
  for (const r of data ?? []) {
    const key = `${r.username}|${r.shift_id ?? ""}`;
    bySession.set(key, [...(bySession.get(key) ?? []), r]);
  }

  let connected = 0;
  let slow = 0;
  const connectTimes: number[] = [];
  const causeMap = new Map<string, { code: string; title: string; fix: string; count: number }>();
  const recent: ConnectionSummary["recent"] = [];
  for (const rows of Array.from(bySession.values())) {
    const ok = rows.find((r) => r.outcome === "connected");
    const problem = rows.find((r) => r.outcome !== "connected" && r.cause_code);
    if (ok) {
      connected++;
      if (ok.time_to_connect_ms != null) connectTimes.push(ok.time_to_connect_ms);
      if (problem || (ok.time_to_connect_ms ?? 0) > 30000) slow++;
      continue;
    }
    const r = problem ?? rows[rows.length - 1];
    const code = r.cause_code ?? "unknown";
    const title = r.cause_title ?? "Never connected (no cause recorded)";
    const fix = r.cause_fix ?? "Open the report details or ask the student what they saw.";
    const c = causeMap.get(code) ?? { code, title, fix, count: 0 };
    c.count++;
    causeMap.set(code, c);
    const d = (r.details ?? {}) as any;
    recent.push({
      at: r.created_at as string,
      username: r.username as string,
      roomCode: (r.room_code as string | null) ?? null,
      title,
      fix,
      facts: `channel ${d.signaling ?? "?"}, partner seen ${d.maxPresent ?? 0}, hellos received ${d.helloReceived ?? 0}, messages failed ${d.msgFailed ?? 0}, resends ${d.offerResends ?? 0}${d.net ? `, network ${d.net}` : ""}`,
    });
  }
  connectTimes.sort((a, b) => a - b);
  return {
    sessions: bySession.size,
    connected,
    neverConnected: bySession.size - connected,
    slow,
    medianConnectSeconds: connectTimes.length ? Math.round(connectTimes[Math.floor(connectTimes.length / 2)] / 100) / 10 : null,
    causes: Array.from(causeMap.values()).sort((a, b) => b.count - a.count),
    recent: recent.reverse().slice(0, 15),
  };
}

export async function getJobStatuses() {
  const { data, error } = await supabaseServer.from("system_jobs").select("*");
  if (error) throw error;
  const byJob = new Map((data ?? []).map((j) => [j.job as string, j]));
  return JOB_EXPECTATIONS.map((exp) => {
    const j = byJob.get(exp.job) as any;
    return {
      job: exp.job,
      label: exp.label,
      howOften: exp.howOften,
      required: exp.required,
      maxGapMin: exp.maxGapMin,
      lastRunAt: (j?.last_run_at as string | undefined) ?? null,
      lastOkAt: (j?.last_ok_at as string | undefined) ?? null,
      lastStatus: (j?.last_status as string | undefined) ?? null,
      consecutiveFailures: (j?.consecutive_failures as number | undefined) ?? 0,
      lastSummary: j?.last_summary ?? null,
      errorTitle: (j?.last_error_title as string | undefined) ?? null,
      errorFix: (j?.last_error_fix as string | undefined) ?? null,
      errorMessage: (j?.last_error_message as string | undefined) ?? null,
    };
  });
}
