// lib/speaking-feedback-worker.ts
//
// Phase D deliverable (SPEAKING-CLUB-AI-FEEDBACK-PLAN.md §5/§6 Phase D).
// Called by app/api/cron/speaking-club-feedback-worker/route.ts, which a
// scheduler (Vercel Cron, n8n, etc) hits every 1 minute — same pattern as
// the existing speaking-club-alerts/speaking-club-roster cron routes.
//
// This is the ONLY place in the codebase that should call Gemini for
// this feature — everything upstream (Phase B capture, Phase C ingest)
// deliberately does no AI work, just queues a row for this worker.
//
// §7.1 MOCK TEST MIGRATION (was future scope, now built): per the plan's
// own instruction ("reuse Phase D's worker and Gemini prompt as-is —
// don't build a second pipeline"), this file now pulls from TWO source
// tables — speaking_feedback (Speaking Club) and mock_test_attempts
// (Mock Test) — through the same throttled loop and same Gemini prompt,
// just tagged with a different `source`.
//
// SEPARATE-KEYS FOLLOW-UP (was: one shared GEMINI_SPEAKING_FEEDBACK_API_KEY
// budget-split between both sources — see git history / the plan's §7.1
// step 7 shared-quota reminder for that earlier design). Now each source
// has its OWN Gemini API key/project (GEMINI_SPEAKING_FEEDBACK_API_KEY
// for speaking_club, GEMINI_MOCK_TEST_FEEDBACK_API_KEY for mock_test —
// see .env.example), so there is no shared free-tier quota to split
// between them anymore: each source claims up to its own full budget
// independently, against its own key's own 15 RPM / 1,000 RPD ceiling. A
// missing key for one source just means that source is skipped this run
// (logged) while the other source's key, if present, still runs normally
// — see processPendingSpeakingFeedbackBatch.
import { runPool } from "@/lib/run-pool";
import { GoogleGenAI, Type } from "@google/genai";
import { supabaseServer } from "@/lib/supabase";
import { countWords, normalizeForMatch, IELTS_EXAMINER_INSTRUCTION, IELTS_REPORT_SCHEMA, MAX_LOGGED_MISTAKES, MISTAKE_CATEGORY_INSTRUCTION, MISTAKE_LIMIT_INSTRUCTION, PRONUNCIATION_NOTES_INSTRUCTION, PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION, MOCK_MISTAKE_ACCURACY_INSTRUCTION, MOCK_LIVE_TRANSCRIPT_NOTE, buildFeedbackReportJson, findClosestQuote, formatIeltsFeedback, numberedTranscript, parseIeltsReport, quoteInTranscript, splitTranscriptLines } from "@/lib/speaking-ielts-feedback";
import { MAX_NOTES_PER_CALL, PRON_MARKER, cleanNoteLines, splitPronunciationNotes } from "@/lib/speaking-club/pronunciation-notes";
import { analyzeNotes, type VerifiedNote } from "@/lib/speaking-club/pronunciation-rules";
import { estimatePronunciationBand } from "@/lib/speaking-club/pronunciation-score";
import { loadPronunciationDict } from "@/lib/speaking-club/pronunciation-dict";

// Flash-Lite tier (plan §3). gemini-2.5-flash-lite was switched off for new API
// keys in 2026 (404 "no longer available to new users") and shuts down on
// 16 Oct 2026; gemini-3.1-flash-lite is Google's documented replacement. Set
// GEMINI_TEXT_MODEL to change the model without a code change next time.
const MODEL = process.env.GEMINI_TEXT_MODEL || "gemini-3.1-flash-lite";

// Mock Test rows are claimed in one small batch per run (its own key, low volume). A Mock Test row now takes two
// Gemini calls (listen to the recording, then write the mistakes), so how many may be in flight at once - across ALL
// overlapping runs - is capped by FEEDBACK_WORKER_MOCK_CONCURRENCY (default 2) instead of a fixed batch size.
const MOCK_MAX_IN_FLIGHT_DEFAULT = 2;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(process.env[name]));
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
}

// ---- Speaking Club pacing (free-tier friendly) -------------------------------------------
// A whole slot (~100 students) submits its transcript at the same moment, so the queue gets a
// burst of ~100 rows. The worker drains it at a steady, rate-limit-aware pace instead of
// hoping the burst fits in one run:
//   - FEEDBACK_WORKER_RPM (default 10): max Gemini calls STARTED per minute, counted from the
//     database (claimed_at), so overlapping cron runs share ONE budget. Keep it below your key's
//     requests-per-minute limit (Google AI Studio -> your project -> Rate limits).
//   - FEEDBACK_WORKER_CONCURRENCY (default 6, max 8): max calls in flight at once, also counted
//     from the database, across all runs.
//   - FEEDBACK_WORKER_CALL_TIMEOUT_MS (default 150000): one Gemini call is cut off after this.
//     It is a normal failed attempt, so a stuck call can no longer hang a run until Vercel kills it.
//   - FEEDBACK_WORKER_BUDGET_MS (default 55000): a run stops STARTING new calls after this; the
//     in-flight ones still finish. budget + call timeout must stay under the route's maxDuration (300s).
// A 429 from Gemini is NOT counted as one of the row's 3 attempts: the row goes back to the queue
// and the whole queue pauses (see markRateLimited), so a quota hiccup never turns into "Feedback
// couldn't be generated".
const SPEAKING_RPM = envInt("FEEDBACK_WORKER_RPM", 10, 1, 60);
const WORKER_CONCURRENCY = envInt("FEEDBACK_WORKER_CONCURRENCY", 6, 1, 8);
const CALL_TIMEOUT_MS = envInt("FEEDBACK_WORKER_CALL_TIMEOUT_MS", 150_000, 20_000, 240_000);
const RUN_TIME_BUDGET_MS = envInt("FEEDBACK_WORKER_BUDGET_MS", 55_000, 10_000, 120_000);
// How long an idle lane waits before asking again when the per-minute budget is used up.
const CAPACITY_RECHECK_MS = 4_000;

// ---- Mock Test: listening to the recording ------------------------------------------------
// Never let ONE slow row hang a whole run: the route is killed at maxDuration (300s), and a killed run leaves
// its rows half-done. So every Gemini call of a Mock Test row gets what is LEFT of this hard limit as its own
// timeout (never more than its normal timeout), and a row that has no time left is handed back unstarted.
const RUN_HARD_LIMIT_MS = envInt("FEEDBACK_WORKER_HARD_LIMIT_MS", 270_000, 60_000, 290_000);
// The listening call only (audio in, the student's verbatim words + a short list of pronunciation notes out).
const LISTEN_TIMEOUT_MS = envInt("FEEDBACK_WORKER_LISTEN_TIMEOUT_MS", 120_000, 20_000, 200_000);
// Not worth starting a Gemini call with less than this left of the hard limit.
const MIN_CALL_WINDOW_MS = 15_000;
// A recording is sent inline (base64), which Gemini accepts up to ~20 MB per request. A 25-minute test at the
// recorder's 24 kbps is ~4.5 MB, so this only skips a runaway file (the upload route caps recordings at 40 MB).
const MAX_INLINE_AUDIO_BYTES = 14 * 1024 * 1024;
// The browser uploads the recording AFTER it reports the test complete (two separate requests). A row whose
// recording has not shown up yet is left alone for this long before being processed without it.
const AUDIO_UPLOAD_WAIT_MS = 5 * 60_000;
// A Mock Test row claimed longer ago than this was abandoned by a killed run (hard limit + margin): it is
// picked up again, and no longer counts as "in flight" for the concurrency cap.
const MOCK_CLAIM_STALE_MS = 6 * 60_000;
const MOCK_AUDIO_BUCKET = "mock-test-audio";
// A long recording can be cut off mid-transcript. When the recording transcript is shorter than this share of the
// live transcript's student words, the listening call is CONTINUED from where it stopped (up to MAX_LISTEN_CONTINUATIONS
// more calls) so the transcript is complete, instead of settling for a partial one.
const COMPLETE_ENOUGH_RATIO = 0.65;
const MAX_LISTEN_CONTINUATIONS = 2;

// Plan §5 step 6 (Speaking Club) / §7.1 gap-fix (Mock Test, see the
// mistake_log_attempt_count column comment in sql/schema.sql): 3 total
// attempts before giving up on a row.
const MAX_ATTEMPTS = 3;

// A run stuck at 'processing' longer than this was almost certainly
// abandoned by a killed/timed-out worker invocation, not an actually
// in-flight Gemini call — see the claimed_at column comment in sql/schema.sql.
const STALE_PROCESSING_MINUTES = 10;

const ALLOWED_CATEGORIES = ["grammar", "vocabulary", "pronunciation", "fluency", "coherence"] as const;
type Category = (typeof ALLOWED_CATEGORIES)[number];

type MistakeSource = "speaking_club" | "mock_test";

const MAX_QUOTE_CHARS = 400;

// What the shared processing loop below needs, regardless of which
// table a row actually came from.
type ClaimedItem = {
  source: MistakeSource;
  id: string;
  studentUsername: string;
  transcript: string;
  attemptCount: number; // already incremented for THIS attempt by the claim step
  // Gap-fix (see topic_title/cue_card_questions in sql/schema.sql) —
  // speaking_club only; mock_test has no topic-of-the-day concept, so
  // these stay undefined for that source and callGeminiForFeedback below
  // just skips the on-topic instructions in that case.
  topicTitle?: string;
  cueCardQuestions?: string[];
  shiftId?: string; // speaking_club only — used to look up how long the student was in the call
  audioPath?: string | null; // mock_test only — the recording, listened to for pronunciation notes
};

type GeminiFeedbackResult = {
  feedback_summary: string;
  mistakes: { category: Category; description: string; line?: number; original?: string | null; correction?: string | null }[];
  ielts_report?: unknown; // speaking_club only; see lib/speaking-ielts-feedback.ts
  /** Built by us (not the model) from ielts_report; stored in speaking_feedback.report_json. */
  report_json?: unknown;
};

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    feedback_summary: {
      type: Type.STRING,
      description:
        "A short, encouraging overall paragraph (3-5 sentences) summarizing how the student did in this session.",
    },
    mistakes: {
      type: Type.ARRAY,
      description: "Every individual mistake found in the transcript, one entry per mistake.",
      items: {
        type: Type.OBJECT,
        properties: {
          category: {
            type: Type.STRING,
            enum: [...ALLOWED_CATEGORIES],
            description: "The type of mistake.",
          },
          line: {
            type: Type.INTEGER,
            description: "The number n of the transcript line [n] that contains this mistake. Its quote must come from this one line.",
          },
          original: {
            type: Type.STRING,
            description:
              "VERBATIM copy-paste from the transcript of the student's own words that contain this mistake: 3 to 12 words, copied character-for-character, including the wrong or repeated word. Never paraphrase, tidy up, correct or combine it.",
          },
          correction: {
            type: Type.STRING,
            description: "The SAME words rewritten correctly, different from original (for fluency/coherence: the smoother version of that stretch).",
          },
          description: {
            type: Type.STRING,
            description: "ONE sentence naming the exact rule or word problem in this quote and mentioning the actual words (e.g. \"'goed' is not a word; the past of 'go' is 'went'\"). Never a general remark.",
          },
        },
        required: ["category", "line", "original", "correction", "description"],
      },
    },
  },
  required: ["feedback_summary", "mistakes"],
};

// Speaking Club additionally asks for an IELTS-examiner style report (see
// lib/speaking-ielts-feedback.ts). Mock Test keeps the original schema: its student-facing
// feedback is the teacher's own band feedback, and no summary text is stored for it.
function responseSchemaFor(source: MistakeSource) {
  if (source !== "speaking_club") {
    // Mock Test: same "complete list, capped" mistakes rule as Speaking Club, but no IELTS examiner report.
    return {
      ...RESPONSE_SCHEMA,
      properties: {
        ...RESPONSE_SCHEMA.properties,
        mistakes: {
          ...RESPONSE_SCHEMA.properties.mistakes,
          description: `The most important distinct mistakes in the transcript, most important first, at most ${MAX_LOGGED_MISTAKES}. One entry per distinct mistake (identical repeats of the exact same slip only once).`,
        },
      },
    };
  }
  return {
    ...RESPONSE_SCHEMA,
    properties: {
      ...RESPONSE_SCHEMA.properties,
      mistakes: {
        ...RESPONSE_SCHEMA.properties.mistakes,
        description: `The most important distinct mistakes in the transcript, most important first, at most ${MAX_LOGGED_MISTAKES}. One entry per distinct mistake (identical repeats of the exact same slip only once).`,
      },
      ielts_report: IELTS_REPORT_SCHEMA,
    },
    required: [...RESPONSE_SCHEMA.required, "ielts_report"],
  };
}

// Two near-identical system instructions — kept separate (not one prompt
// with an if/else inside it) because "conversation practice with a
// partner" vs "an AI examiner interview" are different enough contexts
// that collapsing them into one generic wording would blur the
// pronunciation-flagging caveat and the overall tone for both.
const SPEAKING_CLUB_SYSTEM_INSTRUCTION = [
  "You are an English speaking coach for LingoCraft's Speaking Club, reviewing a transcript of a student's live conversation practice with a partner.",
  "The transcript was produced by automatic speech recognition running on the student's own device, so expect occasional transcription noise (misheard words, odd punctuation or capitalisation) — don't treat that noise itself as a student mistake.",
  "Write a short, encouraging overall summary of how the student did, then list every genuine mistake you find as a separate item, each tagged with exactly one category: grammar, vocabulary, pronunciation (only flag this if the transcript's word choice/spelling clearly implies a mispronunciation, since you cannot hear audio), fluency, or coherence.",
  "For each mistake, copy the student's EXACT words from the transcript into `original` (the shortest stretch that shows the mistake, but with enough words to be clear — usually the clause or sentence), give the corrected version of that same stretch in `correction`, and put a short plain-English reason in `description` (e.g. 'past simple needed for a finished action'). `original` must be copied character-for-character from the transcript — never paraphrase, fix or invent it. A mistake without a verbatim `original` and a different `correction` must NOT be listed at all.",
  "Only include real mistakes; a short or simple correct sentence is not a mistake.",
].join("\n");

// Gap-fix (topic_title/cue_card_questions in sql/schema.sql): appended to
// the base instruction above ONLY when the row actually has a real topic
// to check against (see buildSpeakingClubTopicNote below) — a plain
// 'Free talk' day has nothing to be "off-topic" from, so the base
// instruction is used unmodified in that case, exactly as before this
// gap-fix.
const SPEAKING_CLUB_TOPIC_CHECK_INSTRUCTION = [
  "The student was given a topic and a pool of cue-card discussion questions for this session (provided below, after the transcript) — a mentor set these so the pair would have something structured to talk about instead of an unstructured hour.",
  "Judge for yourself, from the actual conversation, whether it stayed reasonably close to that topic — occasional tangents are completely normal in real conversation practice and are not a problem on their own.",
  "Only if the conversation was substantially about something else for most of its length, say so plainly as the LAST sentence of feedback_summary (e.g. naming what they actually talked about instead) — this is on-topic feedback for the mentor, not a mistake, so never add it as one of the mistakes items.",
  "If the conversation was on-topic (or only briefly wandered before returning to it), do not mention the topic at all in feedback_summary — say nothing about topic adherence rather than praising it.",
].join("\n");

const MOCK_TEST_SYSTEM_INSTRUCTION = [
  "You are an English speaking coach for LingoCraft's Mock Test, reviewing the transcript of a student's IELTS-style speaking test with an AI examiner.",
  "The transcript holds ONLY the student's own words, one answer per line. It was written word for word from the recording by a speech-recognition model, so expect occasional transcription noise (a misheard word, missing punctuation) — don't treat that noise itself as a student mistake.",
  "List every genuine mistake you find as a separate item, each tagged with exactly one category: grammar, vocabulary, pronunciation (only when pronunciation notes are provided below the transcript — you cannot hear audio), fluency, or coherence.",
  "For each mistake, copy the student's EXACT words from the transcript into `original` (the shortest stretch that shows the mistake, but with enough words to be clear — usually the clause or sentence), give the corrected version of that same stretch in `correction`, and put a short plain-English reason in `description` (e.g. 'past simple needed for a finished action'). `original` must be copied character-for-character from the transcript — never paraphrase, fix or invent it. A mistake without a verbatim `original` and a different `correction` must NOT be listed at all.",
  "Only include real mistakes; a short or simple correct sentence is not a mistake.",
  "Also write a short, encouraging overall summary of how the student did (it is not shown to the student: the teacher gives the real band score). You are not producing a band score, only a categorized mistake list for mentors.",
].join("\n");

/**
 * Gives back any row an earlier, abandoned run left stranded at 'processing' (see the claimed_at
 * column comment in sql/schema.sql) so it gets a normal, fresh attempt. Once per run, best-effort:
 * if claimed_at isn't there yet (migration not run) this is silently skipped.
 */
async function reclaimStaleSpeakingRows(): Promise<void> {
  const staleCutoff = new Date(Date.now() - STALE_PROCESSING_MINUTES * 60_000).toISOString();
  const { error: reclaimError } = await supabaseServer
    .from("speaking_feedback")
    .update({ status: "pending" })
    .eq("status", "processing")
    .lt("claimed_at", staleCutoff);
  if (reclaimError && !/claimed_at/i.test(reclaimError.message ?? "")) {
    console.error("[speaking-feedback-worker] could not reclaim stale processing rows", reclaimError);
  }
}

/**
 * Claims up to `limit` pending speaking_feedback rows by flipping them to
 * 'processing' and bumping each row's own attempt_count. `drained` is true when there was
 * nothing pending at all (as opposed to "a candidate was taken by another run first").
 *
 * Safe if two runs overlap: each row is claimed with an update that only matches while the row
 * is still 'pending' (no SELECT ... FOR UPDATE SKIP LOCKED needed), so the second run skips a row
 * the first run already took instead of sending it to Gemini twice.
 */
async function claimSpeakingFeedbackBatch(limit: number): Promise<{ items: ClaimedItem[]; drained: boolean }> {
  if (limit <= 0) return { items: [], drained: false };

  const selectResult = await supabaseServer
    .from("speaking_feedback")
    .select("id, shift_id, student_username, transcript, attempt_count, topic_title, cue_card_questions")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(limit);
  const { data: candidates, error: selectError } = selectResult;

  if (selectError) throw selectError;
  if (!candidates || candidates.length === 0) return { items: [], drained: true };

  // Individual updates (not a single bulk .update().in()) because each
  // row needs its OWN attempt_count + 1, not the same value applied to
  // all of them — capped at the per-run claim, so a handful of small, cheap
  // writes, not a real cost concern.
  const claimed: ClaimedItem[] = [];
  for (const row of candidates as {
    id: string;
    shift_id: string | null;
    student_username: string;
    transcript: string | null;
    attempt_count: number;
    topic_title: string | null;
    cue_card_questions: string[] | null;
  }[]) {
    const nextAttemptCount = row.attempt_count + 1;
    // Only claim a row that is STILL pending: if two runs overlap, the second one's update
    // matches nothing and it skips the row instead of sending it to Gemini twice.
    let { data: claimedRows, error: claimError } = await supabaseServer
      .from("speaking_feedback")
      .update({ status: "processing", attempt_count: nextAttemptCount, claimed_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", "pending")
      .select("id");
    if (claimError && /claimed_at/i.test(claimError.message ?? "")) {
      // claimed_at migration not run yet — claim the old way so the worker
      // keeps working (stale-row recovery just stays off until it is run).
      ({ data: claimedRows, error: claimError } = await supabaseServer
        .from("speaking_feedback")
        .update({ status: "processing", attempt_count: nextAttemptCount })
        .eq("id", row.id)
        .eq("status", "pending")
        .select("id"));
    }
    if (claimError) throw claimError;
    if (!claimedRows || claimedRows.length === 0) continue; // another run already took this row
    if (row.transcript && row.transcript.trim()) {
      claimed.push({
        source: "speaking_club",
        id: row.id,
        studentUsername: row.student_username,
        transcript: row.transcript ?? "",
        attemptCount: nextAttemptCount,
        topicTitle: row.topic_title ?? undefined,
        cueCardQuestions: row.cue_card_questions ?? undefined,
        shiftId: row.shift_id ?? undefined,
      });
    } else {
      // Shouldn't happen — Phase C rejects empty transcripts before ever
      // creating a row — but if it does, don't send an empty prompt to
      // Gemini; just mark it done-with-nothing so it stops being reclaimed.
      console.error(`[speaking-feedback-worker] speaking_feedback ${row.id} claimed with no transcript — marking done with 0 mistakes`);
      void supabaseServer.from("speaking_feedback").update({ status: "done", feedback_summary: null, mistake_count: 0, processed_at: new Date().toISOString() }).eq("id", row.id);
    }
  }

  return { items: claimed, drained: false };
}

/**
 * Claims up to `limit` unprocessed, completed mock_test_attempts rows
 * with a transcript and remaining retry budget. Unlike speaking_feedback
 * above, there's no 'processing' status to set here — see the
 * mistake_log_attempt_count column comment in sql/schema.sql for why a
 * simpler "just bump the attempt counter" claim is sufficient for this
 * table (no pending/processing handoff between separate phases to
 * coordinate, unlike Speaking Club's Phase C -> D split).
 */
async function claimMockTestBatch(wanted: number): Promise<ClaimedItem[]> {
  if (wanted <= 0) return [];
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const staleCutoff = new Date(now - MOCK_CLAIM_STALE_MS).toISOString();

  // How many Mock Test rows are being worked on RIGHT NOW (by this or an overlapping run): a claim younger than
  // MOCK_CLAIM_STALE_MS that has not been finished or handed back. Each row now holds Gemini for up to a few
  // minutes, so without this cap overlapping 1-minute runs would pile up and burst the key's tokens-per-minute.
  const inFlight = await supabaseServer
    .from("mock_test_attempts")
    .select("id", { count: "exact", head: true })
    .is("mistake_log_processed_at", null)
    .gt("mistake_log_claimed_at", staleCutoff);
  let useClaimColumn = true;
  let free = wanted;
  if (inFlight.error) {
    if (!/mistake_log_claimed_at/i.test(inFlight.error.message ?? "")) throw inFlight.error;
    useClaimColumn = false; // migration not run yet: old behaviour (see sql/schema.sql)
    console.error("[speaking-feedback-worker] mock_test_attempts.mistake_log_claimed_at is missing - run sql/schema.sql. Overlapping runs are not protected until then.");
  } else {
    free = wanted - (inFlight.count ?? 0);
    if (free <= 0) return [];
  }

  const selectCols = "id, transcript, audio_path, completed_at, mistake_log_attempt_count, students(user_email)";
  let query = supabaseServer
    .from("mock_test_attempts")
    .select(selectCols)
    .not("completed_at", "is", null)
    .is("mistake_log_processed_at", null)
    .not("transcript", "is", null)
    .lt("mistake_log_attempt_count", MAX_ATTEMPTS);
  // Not already being worked on: never claimed, or the claim is stale (the run that took it was killed).
  if (useClaimColumn) query = query.or(`mistake_log_claimed_at.is.null,mistake_log_claimed_at.lt.${staleCutoff}`);
  const { data: candidates, error: selectError } = await query.order("completed_at", { ascending: true }).limit(Math.max(free * 3, 6));

  if (selectError) throw selectError;
  if (!candidates || candidates.length === 0) return [];

  type Row = { id: string; transcript: string | null; audio_path: string | null; completed_at: string; mistake_log_attempt_count: number; students?: { user_email?: string | null } | null };
  const claimed: ClaimedItem[] = [];
  for (const row of candidates as unknown as Row[]) {
    if (claimed.length >= free) break;
    const studentUsername = row.students?.user_email;
    // The recording is uploaded by the browser a moment AFTER the test is reported complete. Give it a few
    // minutes to arrive so pronunciation can be checked; after that, go on without it.
    const audioStillComing = !row.audio_path && now - new Date(row.completed_at).getTime() < AUDIO_UPLOAD_WAIT_MS;
    // A row with an EMPTY live transcript but a recording is still usable: the words are taken from the recording.
    const nothingToRead = (!row.transcript || !row.transcript.trim()) && !row.audio_path;
    if (!studentUsername || (nothingToRead && !audioStillComing)) {
      // No linked account email to attribute mistake_logs rows to, or nothing to read at all (no live transcript and
      // no recording) — mark processed so this doesn't get reselected every run without ever being able to produce
      // anything.
      console.error(`[speaking-feedback-worker] mock_test_attempts ${row.id} unusable (missing transcript/recording or student email) — marking processed with 0 mistakes`);
      void supabaseServer.from("mock_test_attempts").update({ mistake_log_processed_at: nowIso }).eq("id", row.id);
      continue;
    }
    if (audioStillComing) continue;

    const nextAttemptCount = row.mistake_log_attempt_count + 1;
    // Only claim if the attempt counter is still what we read: an overlapping run that got here
    // first has already bumped it, so this update then matches nothing and we skip the row.
    const claimPatch: Record<string, unknown> = { mistake_log_attempt_count: nextAttemptCount };
    if (useClaimColumn) claimPatch.mistake_log_claimed_at = nowIso;
    const { data: claimedRows, error: claimError } = await supabaseServer
      .from("mock_test_attempts")
      .update(claimPatch)
      .eq("id", row.id)
      .eq("mistake_log_attempt_count", row.mistake_log_attempt_count)
      .select("id");
    if (claimError) throw claimError;
    if (!claimedRows || claimedRows.length === 0) continue; // another run already took this attempt
    claimed.push({ source: "mock_test", id: row.id, studentUsername, transcript: row.transcript ?? "", attemptCount: nextAttemptCount, audioPath: row.audio_path });
  }

  return claimed;
}

// Builds the "Topic of the day: ...\nCue-card questions offered: ..." block
// appended after the transcript in the user content, and reports whether
// there was a real topic at all — 'Free talk' rows (topicTitle undefined,
// per the null-storage rule in createPendingSpeakingFeedback) have
// nothing to check the conversation against, so both the extra system
// instruction and this block are skipped entirely in that case, same
// prompt shape as before this gap-fix.
function buildSpeakingClubTopicNote(topicTitle?: string, cueCardQuestions?: string[]): string | null {
  if (!topicTitle) return null;
  const lines = [`Topic of the day: ${topicTitle}`];
  if (cueCardQuestions && cueCardQuestions.length > 0) {
    lines.push("Cue-card questions offered during this session:");
    for (const q of cueCardQuestions) lines.push(`- ${q}`);
  }
  return lines.join("\n");
}

/**
 * Total seconds this student spent in the shift's call (sum of their speaking_turn_usage reports —
 * a reconnect can mean more than one row). null = unknown (no report, or the lookup failed), in which
 * case the band rule falls back to the word count alone.
 */
async function getCallSeconds(shiftId: string | undefined, studentUsername: string): Promise<number | null> {
  if (!shiftId) return null;
  try {
    const { data, error } = await supabaseServer
      .from("speaking_turn_usage")
      .select("call_duration_seconds")
      .eq("shift_id", shiftId)
      .eq("username", studentUsername);
    if (error || !data || data.length === 0) return null;
    return data.reduce((sum, r) => sum + (Number((r as { call_duration_seconds: number }).call_duration_seconds) || 0), 0);
  } catch {
    return null;
  }
}

/** The run has (almost) no time left: the row is handed back unstarted and does NOT use up an attempt. */
class RunDeadlineError extends Error {
  constructor() {
    super("run time limit reached");
    this.name = "RunDeadlineError";
  }
}

/** Timeout for the next Gemini call: its normal limit, or what is left of the run's hard limit if that is less. */
function callWindowMs(normalMs: number, runDeadlineAt: number): number {
  const left = runDeadlineAt - Date.now();
  if (left < MIN_CALL_WINDOW_MS) throw new RunDeadlineError();
  return Math.min(normalMs, left);
}

// The same job Speaking Club's browser transcriber does (see SYSTEM_PROMPT in lib/speaking-club/transcription/byok.ts),
// done here on the whole recording: write down what the STUDENT actually said, word for word, wrong grammar included,
// and note the words that sounded wrong. The live transcript the test session produces is a poor base for a mistake
// log (the live model tends to tidy the student's grammar, and it mixes in the examiner), so the mistake log is
// written from THIS transcript whenever it is available.
const MOCK_LISTEN_SYSTEM_INSTRUCTION = [
  "You are a verbatim speech-to-text engine for an IELTS speaking practice tool. You are given the RECORDING of a speaking test between an AI examiner and an English-learner student. The recording contains TWO voices: the examiner (an AI voice that asks the questions) and the student. You transcribe the STUDENT only: never write down anything the examiner says.",
  "Your transcript will be used to find the student's real mistakes. If you correct, polish or smooth anything, the mistakes disappear and the student will not learn from them, so accuracy to what was actually said matters more than a clean-looking sentence. Your ONLY job is to write down the student's words that were actually spoken, word for word, like a court stenographer.",
  "Rules:",
  "1. NEVER correct, improve, complete or smooth anything: keep wrong grammar, wrong tenses, wrong word forms, wrong prepositions, missing articles, false starts, repeated words and fillers (um, uh).",
  "2. Example: if the student says \"yesterday I go to market and he don't like it\", write exactly \"yesterday I go to market and he don't like it\" (NOT \"went\", NOT \"doesn't\"). Example: \"I am agree with this\" stays \"I am agree with this\".",
  "3. Do not translate, summarise or explain anything. Write each separate answer of the student on its own line, with no speaker labels, no timestamps and no numbering. The examiner's questions are shown to you as text only so that you can tell the two voices apart: do not copy them.",
  "4. If the student said nothing clear, output nothing at all (no notes either).",
  "5. PRONUNCIATION: the written transcript cannot show how words sounded, so a mispronounced word looks perfectly fine in it. Write the transcript with the words the student MEANT (never respell words to show an accent). Then, if you clearly heard the STUDENT pronounce words wrongly (wrong sound, wrong word stress, a sound dropped or added), add a new line containing exactly " +
    `${PRON_MARKER} and under it one short line per mispronounced word, at most ${MAX_NOTES_PER_CALL}, most serious first, in the form ` +
    '"- word | heard: what you heard | sound: the sound or stress problem as a SHORT label | note: how it differed", e.g. "- think | heard: sink | sound: th /θ/ | note: th said as s". ' +
    'The sound label must be short and consistent so notes can be grouped: use the sound itself for a wrong sound (th /θ/, th /ð/, /r/, /l/, /v/, /w/, /s/, /z/, /ʃ/, /tʃ/, /dʒ/, /ɪ/ vs /iː/, /æ/ vs /e/), "word stress" for a wrong stressed syllable, "final sound" for a dropped or added ending sound, "extra sound" for an added sound. Keep each note on ONE line, under 150 characters. ' +
    "Note EVERY word you clearly heard mispronounced, including the same sound problem in different words. Never guess and never note normal accent differences that do not change the sound of the word. If you heard no clear pronunciation mistakes, write no marker and no notes.",
].join("\n");

const audioMimeType = (path: string) => (/\.mp4$/i.test(path) ? "audio/mp4" : "audio/webm");

// Gemini sometimes describes silence instead of returning nothing (same filter as the Speaking Club transcriber).
const NO_SPEECH = /^\W*(no (clear )?speech( detected)?|silence|inaudible|\[?(silence|inaudible|no speech)\]?)\W*$/i;
const NOTES_MARKER = /\n?[ \t]*={2,}[ \t]*PRONUNCIATION( NOTES)?[ \t]*={2,}[ \t]*\n?/i;
const LABEL_PREFIX = /^\s*(student|examiner|candidate)\s*:\s*/i;

/**
 * The live transcript the test session saves is "Student: ...\nExaminer: ..." (see getTranscriptText in
 * lib/gemini-live-client.ts). Splits it into the student's lines (labels removed, one answer per line) and the
 * examiner's lines. A transcript with no labels at all is treated as all student speech.
 */
export function splitLiveTranscript(raw: string): { student: string; examiner: string } {
  const student: string[] = [];
  const examiner: string[] = [];
  let labelled = false;
  for (const line of raw.split(/\n+/)) {
    const m = /^\s*(student|examiner|candidate)\s*:/i.exec(line);
    const text = line.replace(LABEL_PREFIX, "").trim();
    if (!text) continue;
    if (m) {
      labelled = true;
      (m[1].toLowerCase() === "examiner" ? examiner : student).push(text);
    } else student.push(text);
  }
  if (!labelled) return { student: raw.split(/\n+/).map((l) => l.trim()).filter(Boolean).join("\n"), examiner: "" };
  return { student: student.join("\n"), examiner: examiner.join("\n") };
}

type MockListening = { spoken: string; notes: string[] };

const wordsOf = (t: string) => t.trim().split(/\s+/).filter(Boolean);

/** Splits one listening reply into the student's lines and the pronunciation notes written under the marker. */
function parseListenReply(raw: string): MockListening {
  const m = NOTES_MARKER.exec(raw);
  const body = (m ? raw.slice(0, m.index) : raw).trim();
  const notes = m ? cleanNoteLines(raw.slice(m.index + m[0].length).split("\n"), MAX_NOTES_PER_CALL) : [];
  if (!body || NO_SPEECH.test(body)) return { spoken: "", notes: [] }; // no clear speech = no notes
  const spoken = body.split(/\n+/).map((l) => l.replace(LABEL_PREFIX, "").trim()).filter(Boolean).join("\n");
  return { spoken, notes };
}

/**
 * Mock Test: sends the student's recording to Gemini and gets back (1) the student's words, verbatim, and (2) the
 * pronunciation notes, exactly like the Speaking Club transcriber produces for a call. The notes are checked against
 * the pronunciation dictionary by the caller before they reach the feedback model.
 *
 * A long recording can come back cut off. `liveWordCount` (the student's words in the live transcript) is used only
 * as a yardstick: while the recording transcript is clearly shorter than it, the call is CONTINUED ("carry on after
 * these last words") up to MAX_LISTEN_CONTINUATIONS times and the parts are joined. A continuation that adds nothing
 * new ends the loop.
 *
 *   returns MockListening  what was heard (spoken may be "" = no clear speech; notes may be empty)
 *   returns undefined      there is no recording to listen to (never uploaded, already removed, too large): the row
 *                          carries on with the live transcript, nothing to retry
 *   throws                 the call itself failed (timeout, 5xx, 429, no time left): the caller decides retry / rate-limit
 */
async function listenToMockAudio(ai: GoogleGenAI, item: ClaimedItem, examinerText: string, runDeadlineAt: number, temperature = 0, liveWordCount = 0): Promise<MockListening | undefined> {
  if (!item.audioPath) return undefined;
  const { data: file, error: downloadError } = await supabaseServer.storage.from(MOCK_AUDIO_BUCKET).download(item.audioPath);
  if (downloadError || !file) {
    console.error(`[speaking-feedback-worker] mock_test ${item.id}: recording not available (${downloadError?.message ?? "no file"}) - continuing with the live transcript`);
    return undefined;
  }
  if (file.size > MAX_INLINE_AUDIO_BYTES) {
    console.error(`[speaking-feedback-worker] mock_test ${item.id}: recording is ${Math.round(file.size / 1048576)} MB, too large to send inline - continuing with the live transcript`);
    return undefined;
  }
  const audioPart = { inlineData: { mimeType: audioMimeType(item.audioPath), data: Buffer.from(await file.arrayBuffer()).toString("base64") } };
  // Only the EXAMINER's side goes along as text (so the two voices can be told apart). The student's live transcript is
  // deliberately NOT sent: it is the tidied-up version, and showing it would pull the model toward copying it.
  const examinerBlock = examinerText ? `The examiner's side of this test, as text (do NOT transcribe it):\n${examinerText.slice(0, 6000)}` : "The examiner is the AI voice that asks the questions.";

  const ask = async (instructionText: string): Promise<MockListening> => {
    const response = await ai.models.generateContent({
      model: MODEL,
      contents: [{ role: "user", parts: [audioPart, { text: `${examinerBlock}\n\n${instructionText}` }] }],
      config: { systemInstruction: MOCK_LISTEN_SYSTEM_INSTRUCTION, temperature, abortSignal: AbortSignal.timeout(callWindowMs(LISTEN_TIMEOUT_MS, runDeadlineAt)) },
    });
    return parseListenReply(response.text ?? "");
  };

  let result = await ask("Transcribe the student verbatim, keeping every grammar mistake exactly as spoken.");
  for (let round = 0; round < MAX_LISTEN_CONTINUATIONS; round++) {
    const have = wordsOf(result.spoken).length;
    if (have === 0 || liveWordCount < 5 || have >= liveWordCount * COMPLETE_ENOUGH_RATIO) break; // complete enough (or nothing to compare with)
    const tail = wordsOf(result.spoken).slice(-20).join(" ");
    const more = await ask(`Your transcript of the student stopped early. It ended with these words: "${tail}". Carry on with the student's words from right AFTER those words to the very END of the recording, in the same way (verbatim, one answer per line, then pronunciation notes only for the words in this new part). Do not repeat anything already written. If nothing remains, output nothing.`);
    const known = normalizeForMatch(result.spoken);
    const added = normalizeForMatch(more.spoken);
    if (!added || known.includes(added)) break; // nothing new (or it only repeated itself): stop asking
    result = { spoken: `${result.spoken}\n${more.spoken}`, notes: cleanNoteLines([...result.notes, ...more.notes], MAX_NOTES_PER_CALL) };
  }
  return result;
}

/**
 * Which text the mistake log is written from. The transcript Gemini heard from the recording is preferred (verbatim,
 * student only). It is NOT trusted when it is far shorter than what the live session captured (a cut-off or
 * hallucinated answer): `cutOff` is then true, and the caller retries the listening instead of settling for the live
 * transcript, which is a tidied-up version that hides the student's real mistakes. The live student lines (never the
 * examiner's words) are only the last resort: no recording at all, or the last attempt.
 */
export function chooseMistakeTranscript(liveStudent: string, listened: MockListening | undefined): { text: string; from: "audio" | "live"; cutOff: boolean } {
  const heard = listened?.spoken ?? "";
  const heardWords = countWords(heard);
  const liveWords = countWords(liveStudent);
  if (heardWords >= 5 && heardWords >= liveWords * COMPLETE_ENOUGH_RATIO) return { text: heard, from: "audio", cutOff: false };
  const cutOff = heardWords > 0 && liveWords >= 5; // the recording produced SOME words, but far fewer than the live session saw
  if (cutOff) console.warn(`[speaking-feedback-worker] the recording transcript (${heardWords} words) is much shorter than the live transcript (${liveWords} words)`);
  return { text: liveStudent, from: "live", cutOff };
}

/** Sends one transcript to Gemini and parses the structured JSON response. Throws on any failure — the caller decides retry vs terminal-fail. */
async function callGeminiForFeedback(
  ai: GoogleGenAI,
  transcript: string,
  source: MistakeSource,
  topicTitle?: string,
  cueCardQuestions?: string[],
  callSeconds?: number | null,
  // Mock Test only: pronunciation notes from listening to the recording (undefined = nothing was listened to).
  audioNotes?: string[],
  // Mock Test only: epoch ms after which no new call may run (see RUN_HARD_LIMIT_MS).
  runDeadlineAt?: number,
  // Mock Test only: the examiner's questions, shown to the model as context (never as student speech).
  examinerContext?: string,
  // Mock Test only: the text is the live session's (possibly tidied) transcript, not the recording's.
  fromLiveTranscript?: boolean
): Promise<GeminiFeedbackResult> {
  // The stored text may end with pronunciation notes under a marker line (see submit-transcript). The spoken
  // words are what gets judged and counted; the notes are only hints for the pronunciation mistakes.
  const split = source === "speaking_club" ? splitPronunciationNotes(transcript) : { spoken: transcript, notes: audioNotes ?? ([] as string[]), listened: audioNotes !== undefined };
  transcript = split.spoken;
  // The listening model's notes are checked against a pronunciation dictionary (rule-based) before anyone sees them:
  // false ones are dropped, the sound label / correct pronunciation / tip come from rules, and only checked notes are
  // sent to the feedback model. If the dictionary cannot load, the raw notes are used as before (no estimate then).
  let pronChecked: { notes: VerifiedNote[]; rejected: number } = { notes: [], rejected: 0 };
  let dictOk = false;
  if (split.notes.length > 0) {
    try {
      pronChecked = analyzeNotes(await loadPronunciationDict(), split.notes);
      dictOk = true;
    } catch (err) {
      console.error("[speaking-feedback-worker] pronunciation dictionary unavailable — using the raw notes", err);
    }
  }
  const pronunciationNotes = dictOk
    ? pronChecked.notes
        .filter((n) => n.status !== "unverified")
        .map((n) => `${n.word} | heard: ${n.heard || "?"} | sound: ${n.sound}${n.saidAs ? ` (said ${n.saidAs})` : ""} | note: ${n.note}`.slice(0, 200))
    : split.notes;

  const topicNote = source === "speaking_club" ? buildSpeakingClubTopicNote(topicTitle, cueCardQuestions) : null;

  const baseInstruction = source === "speaking_club" ? SPEAKING_CLUB_SYSTEM_INSTRUCTION : MOCK_TEST_SYSTEM_INSTRUCTION;
  const systemInstruction = [
    baseInstruction,
    MISTAKE_CATEGORY_INSTRUCTION,
    MISTAKE_LIMIT_INSTRUCTION,
    source === "speaking_club" ? IELTS_EXAMINER_INSTRUCTION : MOCK_MISTAKE_ACCURACY_INSTRUCTION,
    fromLiveTranscript ? MOCK_LIVE_TRANSCRIPT_NOTE : null,
    topicNote ? SPEAKING_CLUB_TOPIC_CHECK_INSTRUCTION : null,
    pronunciationNotes.length > 0 ? (source === "speaking_club" ? PRONUNCIATION_NOTES_INSTRUCTION : PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION) : null,
  ]
    .filter(Boolean)
    .join("\n");

  const lines = splitTranscriptLines(transcript);
  const transcriptBlock = `Transcript (numbered lines):\n\n${numberedTranscript(lines)}`;
  const notesBlock =
    pronunciationNotes.length > 0
      ? `Pronunciation notes (hints from the model that listened to the audio):\n${pronunciationNotes.map((n) => `- ${n}`).join("\n")}`
      : null;
  const examinerBlock = examinerContext?.trim() ? `Examiner's questions (context only - never quote it, never count it as the student's speech):\n${examinerContext.trim().slice(0, 4000)}` : null;
  const userText = [transcriptBlock, notesBlock, topicNote, examinerBlock].filter(Boolean).join("\n\n");

  const response = await ai.models.generateContent({
    model: MODEL,
    contents: [{ role: "user", parts: [{ text: userText }] }],
    config: {
      systemInstruction,
      responseMimeType: "application/json",
      responseSchema: responseSchemaFor(source),
      ...(runDeadlineAt ? { abortSignal: AbortSignal.timeout(callWindowMs(CALL_TIMEOUT_MS, runDeadlineAt)) } : {}),
    },
  });

  const text = response.text;
  if (!text) throw new Error("Empty response from Gemini");

  const parsed = JSON.parse(text) as GeminiFeedbackResult;
  if (typeof parsed.feedback_summary !== "string" || !Array.isArray(parsed.mistakes)) {
    throw new Error("Malformed Gemini response shape");
  }
  // Defense-in-depth beyond the responseSchema enum above — belt and
  // braces against the model ever emitting a category outside the
  // mistake_logs `check` constraint (sql/schema.sql), which would
  // otherwise fail the insert below for the whole row.
  // The Mistake Log only holds SPECIFIC mistakes (the student's exact words + the corrected version), and every
  // genuine mistake should still reach it, with NO extra Gemini call. The model names the numbered line of each
  // mistake, so a quote it copied slightly wrong is re-anchored to the real words inside that one line (a tiny,
  // reliable search). Only a mistake that still has no usable quote is skipped, never stored as a vague
  // description-only entry like "used an incorrect noun".
  const sameWords = (a: string, b: string) =>
    a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const accept = (original: string, correction: string, lineNo: unknown): { original: string; correction: string } | null => {
    if (!original || !correction || sameWords(original, correction)) return null;
    if (quoteInTranscript(original, transcript)) return { original, correction };
    const line = typeof lineNo === "number" && Number.isInteger(lineNo) && lineNo >= 1 && lineNo <= lines.length ? lines[lineNo - 1] : null;
    const aligned = (line ? findClosestQuote(original, line, 0.55) : null) ?? findClosestQuote(original, transcript);
    const alignedText = aligned?.slice(0, MAX_QUOTE_CHARS);
    return alignedText && !sameWords(alignedText, correction) ? { original: alignedText, correction } : null;
  };
  const candidates = parsed.mistakes.filter((m) => ALLOWED_CATEGORIES.includes(m?.category) && typeof m?.description === "string" && m.description.trim());
  const validMistakes = candidates.flatMap((m) => {
    const original = typeof m.original === "string" ? m.original.trim().slice(0, MAX_QUOTE_CHARS) : "";
    const correction = typeof m.correction === "string" ? m.correction.trim().slice(0, MAX_QUOTE_CHARS) : "";
    const fixed = accept(original, correction, m.line);
    return fixed ? [{ ...m, original: fixed.original, correction: fixed.correction }] : [];
  });
  if (validMistakes.length < candidates.length) {
    console.warn(`[speaking-feedback-worker] ${candidates.length - validMistakes.length} of ${candidates.length} mistakes skipped: no exact quote could be matched in the transcript`);
  }
  // Speaking Club and Mock Test sessions are both long: keep only the first (most important) ones.
  const mistakes = validMistakes.slice(0, MAX_LOGGED_MISTAKES);

  // Speaking Club: turn the examiner report into the text students read. If the model's report is
  // missing or malformed, fall back to the plain summary (the mistakes list is unaffected either way).
  let feedbackSummary = parsed.feedback_summary;
  let reportJson: unknown = undefined;
  if (source === "speaking_club") {
    const report = parseIeltsReport(parsed.ielts_report, transcript);
    if (report) {
      // Pronunciation band ESTIMATE: only when a model listened to the audio and its notes could be dictionary-checked.
      const est = dictOk
        ? estimatePronunciationBand({
            spokenWords: countWords(transcript),
            confirmed: pronChecked.notes.filter((n) => n.status === "confirmed").length,
            plausible: pronChecked.notes.filter((n) => n.status === "plausible").length,
            listened: split.listened,
          })
        : split.listened && split.notes.length === 0
          ? estimatePronunciationBand({ spokenWords: countWords(transcript), confirmed: 0, plausible: 0, listened: true })
          : null;
      feedbackSummary = formatIeltsFeedback(parsed.feedback_summary, report, transcript, callSeconds, pronunciationNotes, est?.band ?? null, mistakes);
      reportJson = buildFeedbackReportJson(parsed.feedback_summary, report, transcript, callSeconds, {
        band: est?.band ?? null,
        per100: est?.per100 ?? null,
        notes: pronChecked.notes,
        rejected: pronChecked.rejected,
        listened: split.listened,
      }, mistakes);
    } else console.error("[speaking-feedback-worker] ielts_report missing/malformed — storing the plain summary only");
  }

  return { feedback_summary: feedbackSummary, mistakes, report_json: reportJson };
}

async function insertMistakeLogs(item: ClaimedItem, result: GeminiFeedbackResult) {
  if (result.mistakes.length === 0) return;
  // A Mock Test row can be picked up twice (an abandoned claim goes stale and is retried): clear anything an
  // earlier, half-finished attempt wrote for this test first, so the log never holds the same mistakes twice.
  if (item.source === "mock_test") {
    const { error: clearError } = await supabaseServer.from("mistake_logs").delete().eq("source", "mock_test").eq("source_ref_id", item.id);
    if (clearError) console.error(`[speaking-feedback-worker] mock_test ${item.id}: could not clear earlier mistake_logs rows`, clearError);
  }
  const rows = result.mistakes.map((m) => ({
    student_username: item.studentUsername,
    source: item.source,
    source_ref_id: item.id,
    category: m.category,
    description: m.description.trim(),
    original_text: m.original ?? null,
    corrected_text: m.correction ?? null,
  }));
  const { error } = await supabaseServer.from("mistake_logs").insert(rows);
  if (error) {
    // The source table's own "done" write (see markSpeakingClubDone /
    // markMockTestDone) already succeeded by the time this runs — the
    // student's feedback (Speaking Club) or the teacher's scoring flow
    // (Mock Test) is unaffected either way. A failure here just means
    // the mentor-facing log undercounts this session; log it loudly
    // rather than throwing and re-marking a genuinely successful row.
    console.error(`[speaking-feedback-worker] ${item.source} ${item.id} done, but mistake_logs insert failed`, error);
  }
}

async function markSpeakingClubDone(item: ClaimedItem, result: GeminiFeedbackResult) {
  const base = { feedback_summary: result.feedback_summary, mistake_count: result.mistakes.length, status: "done", processed_at: new Date().toISOString() };
  // report_json is a newer column: if its migration hasn't been run yet, save the feedback without it
  // (the student then sees the plain text version) instead of failing the whole row.
  let { error } = await supabaseServer
    .from("speaking_feedback")
    .update(result.report_json ? { ...base, report_json: result.report_json } : base)
    .eq("id", item.id);
  if (error && /report_json/i.test(error.message ?? "")) {
    ({ error } = await supabaseServer.from("speaking_feedback").update(base).eq("id", item.id));
  }
  if (error) throw error;
  await insertMistakeLogs(item, result);
}

async function markSpeakingClubFailedOrRetry(item: ClaimedItem, reason?: string) {
  const terminal = item.attemptCount >= MAX_ATTEMPTS;
  const base = terminal ? { status: "failed", processed_at: new Date().toISOString() } : { status: "pending" };
  // Keep WHY it failed on the row (Supabase table editor -> speaking_feedback.last_error),
  // so a "Feedback couldn't be generated" doesn't need server logs to diagnose.
  // last_error is a newer column: if the migration hasn't been run, fall back
  // to the plain status update instead of breaking the failure bookkeeping.
  let { error } = await supabaseServer
    .from("speaking_feedback")
    .update(reason ? { ...base, last_error: reason.slice(0, 500) } : base)
    .eq("id", item.id);
  if (error && /last_error/i.test(error.message ?? "")) {
    ({ error } = await supabaseServer.from("speaking_feedback").update(base).eq("id", item.id));
  }
  if (error) throw error;
}

// §7.1: no feedback_summary is stored anywhere for Mock Test (the plan's
// schema only added mistake_log_processed_at/mistake_log_attempt_count,
// no summary column) — the teacher's own manual feedback on
// mock_test_attempts.feedback remains the only student-facing summary
// text for this source. This worker's job for Mock Test is only to
// populate mistake_logs for mentors, per §7.1 step 6's "additive, not a
// replacement" framing.
async function markMockTestDone(item: ClaimedItem, result: GeminiFeedbackResult) {
  // Insert FIRST, then mark processed: if the run dies in between, the row is simply retried (and the insert is
  // idempotent) instead of being marked done with no mistakes ever written.
  await insertMistakeLogs(item, result);
  await updateRowDroppingMissingColumns("mock_test_attempts", item.id, { mistake_log_processed_at: new Date().toISOString(), mistake_log_claimed_at: null }, ["mistake_log_claimed_at"]);
}

async function markMockTestFailedOrRetry(item: ClaimedItem) {
  // claimMockTestBatch already persisted the bumped mistake_log_attempt_count, and mistake_log_processed_at is
  // left null: the next run's WHERE clause (mistake_log_attempt_count < MAX_ATTEMPTS) decides "retry" vs "give
  // up" on its own. All that is left is to drop the in-flight marker, so the retry is not held back until the
  // claim goes stale (and the row stops counting against the in-flight cap).
  try {
    await updateRowDroppingMissingColumns("mock_test_attempts", item.id, { mistake_log_claimed_at: null }, ["mistake_log_claimed_at"]);
  } catch (err) {
    console.error(`[speaking-feedback-worker] could not clear the claim of mock_test ${item.id}`, err);
  }
}

// Updates one row; if the update fails only because an OPTIONAL (newer) column isn't in the
// database yet (migration not run), drops that column and retries, so bookkeeping never takes
// the worker down over it.
async function updateRowDroppingMissingColumns(table: string, id: string, patch: Record<string, unknown>, optional: string[]): Promise<void> {
  const current = { ...patch };
  for (let i = 0; i <= optional.length; i++) {
    const { error } = await supabaseServer.from(table).update(current).eq("id", id);
    if (!error) return;
    const missing = optional.find((c) => c in current && new RegExp(c, "i").test(error.message ?? ""));
    if (!missing) throw error;
    delete current[missing];
  }
}

// Gives a claimed-but-never-started item back to the queue, undoing the
// attempt-count bump its claim made (it didn't actually get an attempt).
async function releaseUnstarted(item: ClaimedItem) {
  try {
    if (item.source === "speaking_club") {
      // claimed_at back to null so a row that never ran doesn't count against the per-minute budget.
      await updateRowDroppingMissingColumns("speaking_feedback", item.id, { status: "pending", attempt_count: Math.max(0, item.attemptCount - 1), claimed_at: null }, ["claimed_at"]);
    } else {
      await updateRowDroppingMissingColumns("mock_test_attempts", item.id, { mistake_log_attempt_count: Math.max(0, item.attemptCount - 1), mistake_log_claimed_at: null }, ["mistake_log_claimed_at"]);
    }
  } catch (err) {
    console.error(`[speaking-feedback-worker] could not release ${item.source} ${item.id}`, err);
  }
}

// ---- Gemini 429 handling ------------------------------------------------------------------

export type RateLimitInfo = { cooldownMs: number; reason: string };

/**
 * Recognises a Gemini "slow down / quota used up" error (HTTP 429, RESOURCE_EXHAUSTED) and works out
 * how long to pause. Returns null for every other error (those stay normal failed attempts).
 */
export function classifyRateLimit(err: unknown): RateLimitInfo | null {
  const e = (err ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : typeof e.message === "string" ? e.message : "";
  const status = Number(e.status ?? e.code);
  const isRateLimit = status === 429 || /RESOURCE_EXHAUSTED|"code"\s*:\s*429|\b429\b|rate.?limit|quota/i.test(message);
  if (!isRateLimit) return null;

  const daily = /PerDay|per day|daily/i.test(message);
  const delay = message.match(/retry(?:Delay)?["'\s:]*(?:in\s*)?(\d+(?:\.\d+)?)\s*s/i);
  const suggestedMs = delay ? Math.round(Number(delay[1]) * 1000) + 2_000 : 60_000;
  // Daily quota: nothing helps until it resets, so probe only every 30 minutes. Otherwise follow
  // Gemini's own "retry in Ns" hint, kept between 20 seconds and 10 minutes.
  const cooldownMs = daily ? 30 * 60_000 : Math.min(10 * 60_000, Math.max(20_000, suggestedMs));
  return { cooldownMs, reason: `Gemini rate limit (429)${daily ? ", daily quota" : ""} — will retry automatically` };
}

/**
 * Puts a 429'd row back in the queue WITHOUT using up one of its attempts, and pauses the whole
 * queue: the row's claimed_at is set to a moment in the FUTURE, which speakingClubCapacity() reads
 * as "cooling down until then" for every run (no extra table or column needed).
 */
async function markRateLimited(item: ClaimedItem, info: RateLimitInfo) {
  if (item.source === "speaking_club") {
    await updateRowDroppingMissingColumns(
      "speaking_feedback",
      item.id,
      {
        status: "pending",
        attempt_count: Math.max(0, item.attemptCount - 1),
        claimed_at: new Date(Date.now() + info.cooldownMs).toISOString(),
        last_error: info.reason,
      },
      ["last_error", "claimed_at"],
    );
  } else {
    await updateRowDroppingMissingColumns("mock_test_attempts", item.id, { mistake_log_attempt_count: Math.max(0, item.attemptCount - 1), mistake_log_claimed_at: null }, ["mistake_log_claimed_at"]);
  }
}

/**
 * How many more Speaking Club calls may START right now, counted from the database so that
 * overlapping cron runs share one budget:
 *   0                      while the queue is cooling down after a 429,
 *   RPM  - started last 60s,
 *   CONC - calls in flight (processing, claimed within the call timeout + 30s).
 * If the counts can't be read (claimed_at migration not run, DB hiccup) it falls back to the
 * per-run concurrency, so the worker still works, just paced per run only.
 */
async function speakingClubCapacity(): Promise<{ capacity: number; cooling: boolean }> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const minuteAgo = new Date(now - 60_000).toISOString();
  const flightCutoff = new Date(now - (CALL_TIMEOUT_MS + 30_000)).toISOString();
  const count = (q: { count: number | null; error: unknown }) => q.count ?? 0;

  const [cooling, started, inFlight] = await Promise.all([
    supabaseServer.from("speaking_feedback").select("id", { count: "exact", head: true }).eq("status", "pending").gt("claimed_at", nowIso),
    supabaseServer.from("speaking_feedback").select("id", { count: "exact", head: true }).gte("claimed_at", minuteAgo).lte("claimed_at", nowIso),
    supabaseServer.from("speaking_feedback").select("id", { count: "exact", head: true }).eq("status", "processing").gte("claimed_at", flightCutoff),
  ]);
  if (cooling.error || started.error || inFlight.error) {
    console.error("[speaking-feedback-worker] could not read the rate budget — pacing per run only", cooling.error ?? started.error ?? inFlight.error);
    return { capacity: WORKER_CONCURRENCY, cooling: false };
  }
  if (count(cooling) > 0) return { capacity: 0, cooling: true };
  return { capacity: Math.max(0, Math.min(SPEAKING_RPM - count(started), WORKER_CONCURRENCY - count(inFlight))), cooling: false };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type WorkerRunSummary = {
  deferred?: number; // claimed but handed back unstarted (run time budget reached)
  rateLimited?: number; // sent back to the queue after a Gemini 429, attempt not used
  claimed: number;
  claimedSpeakingClub: number;
  claimedMockTest: number;
  succeeded: number;
  failedTerminally: number;
  retrying: number;
  skippedNoApiKey: boolean;
};

/**
 * One cron run. Mock Test rows are claimed as one small batch (own key, low volume). Speaking
 * Club rows are PULLED one at a time by up to WORKER_CONCURRENCY lanes, each pull gated by the
 * shared per-minute / in-flight budget (speakingClubCapacity), so a burst of ~100 transcripts
 * drains at a steady free-tier-safe pace over several runs instead of all at once.
 * Safe to call repeatedly (e.g. once a minute); with nothing pending it's a fast no-op.
 */
export async function processPendingSpeakingFeedbackBatch(): Promise<WorkerRunSummary> {
  const speakingClubApiKey = process.env.GEMINI_SPEAKING_FEEDBACK_API_KEY;
  const mockTestApiKey = process.env.GEMINI_MOCK_TEST_FEEDBACK_API_KEY;

  if (!speakingClubApiKey && !mockTestApiKey) {
    // Graceful degrade, same posture as every other optional-feature key
    // in this codebase (RESEND_API_KEY, GOOGLE_PLACES_API_KEY, etc):
    // don't crash the cron route, just log and leave rows unprocessed
    // for whenever a key gets configured.
    console.error("[speaking-feedback-worker] neither GEMINI_SPEAKING_FEEDBACK_API_KEY nor GEMINI_MOCK_TEST_FEEDBACK_API_KEY is set — skipping this run.");
    return { claimed: 0, claimedSpeakingClub: 0, claimedMockTest: 0, succeeded: 0, failedTerminally: 0, retrying: 0, skippedNoApiKey: true };
  }
  if (!speakingClubApiKey) console.error("[speaking-feedback-worker] GEMINI_SPEAKING_FEEDBACK_API_KEY is not set — Speaking Club rows will sit unprocessed this run.");
  if (!mockTestApiKey) console.error("[speaking-feedback-worker] GEMINI_MOCK_TEST_FEEDBACK_API_KEY is not set — Mock Test rows will sit unprocessed this run.");

  // Two independent clients, one per source's own key — never shared. The timeout cuts off one
  // stuck call (counted as a normal failed attempt) long before Vercel would kill the whole run.
  const httpOptions = { timeout: CALL_TIMEOUT_MS };
  const aiBySource: Partial<Record<MistakeSource, GoogleGenAI>> = {};
  if (speakingClubApiKey) aiBySource.speaking_club = new GoogleGenAI({ apiKey: speakingClubApiKey, httpOptions });
  if (mockTestApiKey) aiBySource.mock_test = new GoogleGenAI({ apiKey: mockTestApiKey, httpOptions });

  let claimedSpeakingClub = 0;
  let succeeded = 0;
  let failedTerminally = 0;
  let retrying = 0;
  let deferred = 0;
  let rateLimited = 0;
  const runStartedAt = Date.now();
  const runDeadlineAt = runStartedAt + RUN_HARD_LIMIT_MS;
  const outOfTime = () => Date.now() - runStartedAt > RUN_TIME_BUDGET_MS;
  const rateLimitedSources = new Set<MistakeSource>(); // a 429 stops new calls for that source for the rest of this run

  const claimedMockTest = mockTestApiKey ? await claimMockTestBatch(envInt("FEEDBACK_WORKER_MOCK_CONCURRENCY", MOCK_MAX_IN_FLIGHT_DEFAULT, 1, 4)) : [];

  async function processItem(item: ClaimedItem) {
    try {
      const ai = aiBySource[item.source]!; // present: the item was only claimed because its source's key exists
      const callSeconds = item.source === "speaking_club" ? await getCallSeconds(item.shiftId, item.studentUsername) : null;
      // Mock Test: the mistake log is written from what the STUDENT really said, not from the live session's tidied
      // transcript. So first listen to the recording (verbatim student words + pronunciation notes), exactly the job
      // Speaking Club's transcriber does for a call. A listening call that FAILS is retried like any other failed
      // attempt, so this step gets its chances; only on the LAST attempt is the row finished from the live transcript
      // alone, so it can never get stuck here.
      let mistakeTranscript = item.transcript;
      let audioNotes: string[] | undefined;
      let examinerContext: string | undefined;
      let fromLive = false;
      if (item.source === "mock_test") {
        const live = splitLiveTranscript(item.transcript);
        examinerContext = live.examiner;
        let listened: MockListening | undefined;
        try {
          // Temperature 0 on the first try; a retry uses a little randomness, because asking again at 0 gives the same cut-off answer.
          listened = await listenToMockAudio(ai, item, live.examiner, runDeadlineAt, item.attemptCount > 1 ? 0.3 : 0, countWords(live.student));
        } catch (listenErr) {
          if (listenErr instanceof RunDeadlineError || classifyRateLimit(listenErr) || item.attemptCount < MAX_ATTEMPTS) throw listenErr;
          console.error(`[speaking-feedback-worker] mock_test ${item.id}: listening failed on the last attempt - writing the mistake log from the live transcript without pronunciation`, listenErr);
        }
        const chosen = chooseMistakeTranscript(live.student, listened);
        // A cut-off recording transcript is retried (like a failed attempt) rather than replaced by the tidied live one;
        // only on the LAST attempt does the live transcript take over, so the row still always finishes.
        if (chosen.cutOff && item.attemptCount < MAX_ATTEMPTS) throw new Error(`recording transcript cut off: ${countWords(listened?.spoken ?? "")} words vs ${countWords(live.student)} in the live transcript`);
        mistakeTranscript = chosen.text;
        fromLive = chosen.from === "live";
        // Notes only belong to the recording's own transcript: their words must appear in what the model reads.
        audioNotes = chosen.from === "audio" ? listened?.notes : undefined;
        if (countWords(mistakeTranscript) < 5) {
          // The student said (next to) nothing: nothing to look for, so no Gemini call and no mistakes.
          await markMockTestDone(item, { feedback_summary: "", mistakes: [] });
          succeeded++;
          return;
        }
      }
      const result = await callGeminiForFeedback(ai, mistakeTranscript, item.source, item.topicTitle, item.cueCardQuestions, callSeconds, audioNotes, item.source === "mock_test" ? runDeadlineAt : undefined, examinerContext, fromLive);
      if (item.source === "speaking_club") await markSpeakingClubDone(item, result);
      else await markMockTestDone(item, result);
      succeeded++;
    } catch (err) {
      if (err instanceof RunDeadlineError) {
        // No time left in this run: back to the queue untouched, no attempt used.
        await releaseUnstarted(item);
        deferred++;
        return;
      }
      const limit = classifyRateLimit(err);
      if (limit) {
        console.error(`[speaking-feedback-worker] ${item.source} ${item.id} hit a Gemini rate limit — back in the queue, pausing ${Math.round(limit.cooldownMs / 1000)}s`, err instanceof Error ? err.message : err);
        rateLimitedSources.add(item.source);
        rateLimited++;
        try {
          await markRateLimited(item, limit);
        } catch (writeErr) {
          console.error(`[speaking-feedback-worker] could not requeue ${item.source} ${item.id} after a rate limit`, writeErr);
        }
        return;
      }
      console.error(`[speaking-feedback-worker] attempt ${item.attemptCount}/${MAX_ATTEMPTS} failed for ${item.source} ${item.id}`, err);
      try {
        if (item.source === "speaking_club") {
          await markSpeakingClubFailedOrRetry(item, err instanceof Error ? err.message : String(err));
        } else await markMockTestFailedOrRetry(item);
      } catch (writeErr) {
        // If even the failure-bookkeeping write fails, the row may be
        // stuck (e.g. Speaking Club stuck at 'processing') until
        // manually reset — log loudly so it shows up in Phase G
        // monitoring rather than silently vanishing.
        console.error(`[speaking-feedback-worker] could not update status after failure for ${item.source} ${item.id}`, writeErr);
      }
      if (item.attemptCount >= MAX_ATTEMPTS) failedTerminally++;
      else retrying++;
    }
  }

  // --- Speaking Club: lanes pull rows one by one, gated by the shared budget -------------------
  const startTimes: number[] = []; // this run's own call starts, a second guard next to the DB count
  let nextCapacityCheckAt = 0; // when the budget is used up, ONE check per few seconds is shared by all lanes
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.catch(() => undefined);
    return next;
  };

  /** Next row to process, or null when this lane should stop (queue empty, out of time, or cooling down). */
  async function pullSpeakingClubItem(): Promise<ClaimedItem | null> {
    for (;;) {
      if (outOfTime() || rateLimitedSources.has("speaking_club")) return null;
      const pulled = await exclusive(async () => {
        if (Date.now() < nextCapacityCheckAt) return "wait" as const;
        const recent = startTimes.filter((t) => Date.now() - t < 60_000).length;
        const budget = await speakingClubCapacity();
        // Queue is cooling down after a 429 (in an earlier run): nothing to do until it ends.
        if (budget.cooling) return "empty" as const;
        if (Math.min(SPEAKING_RPM - recent, budget.capacity) <= 0) {
          nextCapacityCheckAt = Date.now() + CAPACITY_RECHECK_MS;
          return "wait" as const;
        }
        const { items, drained } = await claimSpeakingFeedbackBatch(1);
        if (drained) return "empty" as const;
        if (items.length === 0) return "again" as const; // lost the race for that row, or it had no transcript — look again
        startTimes.push(Date.now());
        claimedSpeakingClub++;
        return items[0];
      });
      if (pulled === "empty") return null;
      if (pulled === "wait") {
        await sleep(Math.max(250, nextCapacityCheckAt - Date.now()));
        continue;
      }
      if (pulled === "again") continue;
      return pulled;
    }
  }

  const speakingLane = async () => {
    for (;;) {
      const item = await pullSpeakingClubItem();
      if (!item) return;
      await processItem(item);
    }
  };

  const speakingLanes = speakingClubApiKey
    ? (async () => {
        await reclaimStaleSpeakingRows();
        await Promise.all(Array.from({ length: WORKER_CONCURRENCY }, speakingLane));
      })()
    : Promise.resolve();

  // --- Mock Test: the small pre-claimed batch, two at a time -------------------------------------
  const mockTestPool = runPool(claimedMockTest, 2, processItem, {
    // Checked before each row is STARTED: out of time (or rate limited) -> hand the row back untouched.
    shouldStop: (item) => outOfTime() || rateLimitedSources.has(item.source),
    onSkipped: async (item) => {
      await releaseUnstarted(item);
      deferred++;
    },
  });

  await Promise.all([speakingLanes, mockTestPool]);

  const claimed = claimedSpeakingClub + claimedMockTest.length;
  return {
    claimed,
    claimedSpeakingClub,
    claimedMockTest: claimedMockTest.length,
    succeeded,
    failedTerminally,
    retrying,
    deferred,
    rateLimited,
    skippedNoApiKey: false,
  };
}
