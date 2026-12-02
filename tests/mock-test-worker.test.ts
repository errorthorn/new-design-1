import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock Test side of the feedback worker, with Gemini, Supabase and Storage faked:
//  - the recording is LISTENED to (pronunciation notes), the notes are checked against the dictionary, and the
//    pronunciation mistakes land in mistake_logs next to the normal ones;
//  - the worker can never get stuck: no recording, a failing listen, an abandoned claim and overlapping runs are
//    all handled without losing or duplicating the attempt.

type Call = { table: string; op: string; payload?: unknown };
const calls: Call[] = [];
let attemptRow: Record<string, unknown> | null = null;
let inFlight = 0;
let downloadResult: { data: { size: number; arrayBuffer: () => Promise<ArrayBuffer> } | null; error: { message: string } | null } = { data: null, error: null };
let listenReply: string | Error = "";
// Replies handed out one by one to listening calls (first call, then continuations); the constant above is used once it is empty.
let listenQueue: (string | Error)[] = [];
let feedbackReply: unknown = null;
const geminiRequests: { config: Record<string, unknown>; contents: { parts: Record<string, unknown>[] }[] }[] = [];

vi.mock("@google/genai", async () => {
  const actual = await vi.importActual<typeof import("@google/genai")>("@google/genai");
  class GoogleGenAI {
    models = {
      generateContent: async (req: (typeof geminiRequests)[number]) => {
        geminiRequests.push(req);
        const hasAudio = req.contents[0].parts.some((p) => "inlineData" in p);
        if (hasAudio) {
          const next = listenQueue.length > 0 ? listenQueue.shift()! : listenReply;
          if (next instanceof Error) throw next;
          return { text: next };
        }
        return { text: JSON.stringify(feedbackReply) };
      },
    };
  }
  return { ...actual, GoogleGenAI };
});

vi.mock("@/lib/supabase", () => {
  const builder = (table: string) => {
    const state: { op: string; payload?: unknown; returning: boolean; head: boolean } = { op: "select", returning: false, head: false };
    const api: Record<string, unknown> = {
      select: (_cols?: string, opts?: { head?: boolean }) => {
        if (state.op === "update") state.returning = true;
        if (opts?.head) state.head = true;
        return api;
      },
      update: (payload: unknown) => {
        state.op = "update";
        state.payload = payload;
        return api;
      },
      insert: (payload: unknown) => {
        state.op = "insert";
        state.payload = payload;
        return api;
      },
      delete: () => {
        state.op = "delete";
        return api;
      },
      eq: () => api,
      lt: () => api,
      gt: () => api,
      is: () => api,
      not: () => api,
      or: () => api,
      order: () => api,
      limit: () => api,
      then: (resolve: (v: unknown) => unknown) => {
        calls.push({ table, op: state.op, payload: state.payload });
        let result: unknown = { data: null, error: null };
        if (table === "mock_test_attempts" && state.op === "select" && state.head) {
          result = { data: null, count: inFlight, error: null };
        } else if (table === "mock_test_attempts" && state.op === "select") {
          result = { data: attemptRow ? [attemptRow] : [], error: null };
        } else if (state.op === "update" && state.returning) {
          result = { data: [{ id: "attempt-1" }], error: null };
        }
        return Promise.resolve(result).then(resolve);
      },
    };
    return api;
  };
  return { supabaseServer: { from: builder, storage: { from: () => ({ download: async () => downloadResult }) } } };
});

import { processPendingSpeakingFeedbackBatch } from "@/lib/speaking-feedback-worker";
import { MAX_LOGGED_MISTAKES, MISTAKE_LIMIT_INSTRUCTION, MOCK_LIVE_TRANSCRIPT_NOTE, MOCK_MISTAKE_ACCURACY_INSTRUCTION, PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION } from "@/lib/speaking-ielts-feedback";

// What the student really said (what the recording-listening call returns), and the live session's tidied-up version of it.
const SPOKEN = "I think it is good and yesterday I goed to the market with my family " + Array(40).fill("word").join(" ");
const LIVE_STUDENT = "I think it is good and yesterday I went to the market with my family " + Array(40).fill("word").join(" ");
const TRANSCRIPT = `Examiner: Tell me about your weekend.\nStudent: ${LIVE_STUDENT}\nExaminer: Thank you.`;
const NOTES = "===PRONUNCIATION NOTES===\n- think | heard: sink | sound: th /θ/ | note: th said as s";
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const audioFile = () => ({ size: 1024, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });

const row = (over: Record<string, unknown> = {}) => ({
  id: "attempt-1",
  transcript: TRANSCRIPT,
  audio_path: "attempts/attempt-1.webm",
  completed_at: minutesAgo(30),
  mistake_log_attempt_count: 0,
  students: { user_email: "student@example.com" },
  ...over,
});

const processedWrite = () => calls.find((c) => c.table === "mock_test_attempts" && c.op === "update" && "mistake_log_processed_at" in ((c.payload as object) ?? {}));
const insertedRows = () => (calls.find((c) => c.table === "mistake_logs" && c.op === "insert")?.payload ?? []) as { category: string; original_text: string; corrected_text: string }[];

describe("mock test worker: pronunciation from the recording, and never stuck", () => {
  beforeEach(() => {
    calls.length = 0;
    geminiRequests.length = 0;
    listenQueue = [];
    inFlight = 0;
    delete process.env.GEMINI_SPEAKING_FEEDBACK_API_KEY;
    process.env.GEMINI_MOCK_TEST_FEEDBACK_API_KEY = "test-key";
    attemptRow = row();
    downloadResult = { data: audioFile(), error: null };
    listenReply = `${SPOKEN}\n${NOTES}`;
    feedbackReply = {
      feedback_summary: "ok",
      mistakes: [
        { category: "grammar", line: 1, original: "yesterday I goed to the market", correction: "yesterday I went to the market", description: "'goed' is not a word; the past of 'go' is 'went'" },
        { category: "pronunciation", line: 1, original: "think", correction: "said “sink” — say “think” with the tongue between the teeth", description: "th /θ/ said as /s/" },
      ],
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("listens to the recording first, then logs pronunciation mistakes next to the normal ones", async () => {
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ claimedMockTest: 1, succeeded: 1, failedTerminally: 0, retrying: 0 });

    // call 1 = the recording (audio + transcript), call 2 = the mistake list with the dictionary-checked notes
    expect(geminiRequests).toHaveLength(2);
    const listen = geminiRequests[0].contents[0].parts;
    expect(listen[0]).toMatchObject({ inlineData: { mimeType: "audio/webm" } });
    expect(String(geminiRequests[0].config.systemInstruction)).toContain("NEVER correct, improve, complete or smooth anything");
    expect(String(geminiRequests[0].config.systemInstruction)).toContain("never write down anything the examiner says");
    expect(geminiRequests[0].config.temperature).toBe(0);
    // the examiner's side goes along (to tell the voices apart); the student's tidied live text must NOT
    expect(String(listen[1].text)).toContain("Tell me about your weekend");
    expect(String(listen[1].text)).not.toContain("went to the market");
    expect(String(geminiRequests[1].config.systemInstruction)).toContain(PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION);
    expect(String(geminiRequests[1].config.systemInstruction)).toContain(MISTAKE_LIMIT_INSTRUCTION); // the "all mistakes, max 80" rule too
    expect(String(geminiRequests[1].config.systemInstruction)).toContain(MOCK_MISTAKE_ACCURACY_INSTRUCTION);
    // the mistakes are read from the student's REAL words (with "goed"), as numbered lines, with no speaker labels
    const feedbackText = String(geminiRequests[1].contents[0].parts[0].text);
    expect(feedbackText).toContain("goed to the market");
    expect(feedbackText).not.toContain("went to the market");
    expect(feedbackText).not.toContain("Student:");
    expect(feedbackText.split("Examiner's questions")[0]).not.toContain("Tell me about your weekend"); // examiner text is context only, after the transcript
    expect(feedbackText).toContain("Examiner's questions (context only");
    expect(String(geminiRequests[1].contents[0].parts[0].text)).toContain("Pronunciation notes");
    expect(String(geminiRequests[1].contents[0].parts[0].text)).toContain("think |");

    expect(insertedRows().map((r) => r.category).sort()).toEqual(["grammar", "pronunciation"]);
    // processed only AFTER the mistakes are written, and the in-flight marker is cleared with it
    expect(calls.indexOf(calls.find((c) => c.table === "mistake_logs" && c.op === "insert")!)).toBeLessThan(calls.indexOf(processedWrite()!));
    expect(processedWrite()!.payload).toMatchObject({ mistake_log_claimed_at: null });
    expect(MAX_LOGGED_MISTAKES).toBe(80);
  });

  it("a note the dictionary check rejects never reaches the mistake list", async () => {
    listenReply = `${SPOKEN}\n===PRONUNCIATION NOTES===\n- cat | heard: cat | sound: th /θ/ | note: th said as s`; // 'cat' has no th sound: impossible
    await processPendingSpeakingFeedbackBatch();
    expect(geminiRequests).toHaveLength(2);
    expect(String(geminiRequests[1].config.systemInstruction)).not.toContain(PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION);
  });

  it("with no recording uploaded (after the wait) it still writes the mistake log from the transcript", async () => {
    attemptRow = row({ audio_path: null });
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ claimedMockTest: 1, succeeded: 1 });
    expect(geminiRequests).toHaveLength(1); // nothing to listen to
    // falls back to the live transcript's STUDENT lines: no labels, no examiner words in the mistake transcript
    const text = String(geminiRequests[0].contents[0].parts[0].text);
    expect(text).toContain("went to the market");
    expect(text).not.toContain("Student:");
    expect(text.split("Examiner's questions")[0]).not.toContain("Tell me about your weekend");
    expect(String(geminiRequests[0].config.systemInstruction)).toContain(MOCK_LIVE_TRANSCRIPT_NOTE); // told the text may be tidied
    expect(insertedRows().length).toBeGreaterThan(0);
    expect(processedWrite()).toBeDefined();
  });

  it("uses the recording's words even when the live transcript came out empty", async () => {
    attemptRow = row({ transcript: "" });
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ claimedMockTest: 1, succeeded: 1 });
    expect(String(geminiRequests[1].contents[0].parts[0].text)).toContain("goed to the market");
  });

  it("a transcript that comes back cut off is CONTINUED from its last words until it is complete", async () => {
    const firstHalf = "I think it is good and yesterday I goed to the market";
    const rest = "with my family " + Array(40).fill("word").join(" ");
    listenQueue = [`${firstHalf}\n${NOTES}`, rest];
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 1, retrying: 0 });
    expect(geminiRequests).toHaveLength(3); // listen, continue, mistakes
    expect(String(geminiRequests[1].contents[0].parts[1].text)).toContain("goed to the market"); // the continuation is told where it stopped
    const text = String(geminiRequests[2].contents[0].parts[0].text);
    expect(text).toContain("goed to the market");
    expect(text).toContain("with my family"); // both parts joined
    expect(text).toContain("Pronunciation notes"); // the first part's notes are kept
    expect(String(geminiRequests[2].config.systemInstruction)).not.toContain(MOCK_LIVE_TRANSCRIPT_NOTE);
  });

  it("a continuation that adds nothing new stops the loop, and a still-cut-off transcript is retried (not replaced by the live one)", async () => {
    listenReply = "I think it is good and yesterday I goed"; // every call returns the same short text
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 0, retrying: 1, failedTerminally: 0 });
    expect(geminiRequests).toHaveLength(2); // listen + ONE continuation that only repeated itself; no mistakes call
    expect(processedWrite()).toBeUndefined();
    expect(geminiRequests[0].config.temperature).toBe(0); // first try is deterministic
  });

  it("a retry listens with a little randomness, since asking again at 0 would give the same cut-off", async () => {
    attemptRow = row({ mistake_log_attempt_count: 1 });
    await processPendingSpeakingFeedbackBatch();
    expect(geminiRequests[0].config.temperature).toBe(0.3);
  });

  it("on the LAST attempt a still-cut-off recording transcript falls back to the live student lines, with the 'may be tidied' warning", async () => {
    attemptRow = row({ mistake_log_attempt_count: 2 });
    listenReply = "I think it is good and yesterday I goed";
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 1, retrying: 0 });
    const feedback = geminiRequests[geminiRequests.length - 1];
    const text = String(feedback.contents[0].parts[0].text);
    expect(text).toContain("went to the market");
    expect(text).not.toContain("Pronunciation notes"); // notes belong to the recording's own transcript only
    expect(String(feedback.config.systemInstruction)).toContain(MOCK_LIVE_TRANSCRIPT_NOTE);
    expect(processedWrite()).toBeDefined();
  });

  it("a student who said nothing gets no Gemini feedback call and no mistakes, and the row is finished", async () => {
    listenReply = "silence";
    attemptRow = row({ transcript: "Examiner: Hello.\nStudent: ok" });
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 1, retrying: 0 });
    expect(geminiRequests).toHaveLength(1); // only the listening call
    expect(calls.some((c) => c.table === "mistake_logs" && c.op === "insert")).toBe(false);
    expect(processedWrite()).toBeDefined();
  });

  it("waits a few minutes for a recording that has not arrived yet instead of skipping pronunciation", async () => {
    attemptRow = row({ audio_path: null, completed_at: minutesAgo(1) });
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary.claimedMockTest).toBe(0);
    expect(geminiRequests).toHaveLength(0);
  });

  it("a recording that is gone from Storage does not block the row", async () => {
    downloadResult = { data: null, error: { message: "Object not found" } };
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 1, retrying: 0 });
    expect(geminiRequests).toHaveLength(1);
    expect(processedWrite()).toBeDefined();
  });

  it("a failing listen is retried (claim cleared, row not marked done) while attempts remain", async () => {
    listenReply = new Error("503 model overloaded");
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 0, retrying: 1, failedTerminally: 0 });
    expect(processedWrite()).toBeUndefined();
    expect(calls.some((c) => c.table === "mock_test_attempts" && c.op === "update" && JSON.stringify(c.payload) === JSON.stringify({ mistake_log_claimed_at: null }))).toBe(true);
  });

  it("on the LAST attempt a failing listen no longer blocks the mistake log", async () => {
    attemptRow = row({ mistake_log_attempt_count: 2 }); // this claim makes it attempt 3 of 3
    listenReply = new Error("503 model overloaded");
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 1, failedTerminally: 0 });
    expect(insertedRows().length).toBeGreaterThan(0);
    expect(processedWrite()).toBeDefined();
  });

  it("a Gemini 429 while listening puts the row back WITHOUT using up an attempt", async () => {
    listenReply = new Error("429 RESOURCE_EXHAUSTED");
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary).toMatchObject({ succeeded: 0, rateLimited: 1, retrying: 0 });
    expect(calls.some((c) => c.table === "mock_test_attempts" && c.op === "update" && (c.payload as Record<string, unknown>).mistake_log_attempt_count === 0)).toBe(true);
  });

  it("does not start more rows than the in-flight cap allows across overlapping runs", async () => {
    inFlight = 2; // two rows are already being worked on by earlier, still-running runs
    const summary = await processPendingSpeakingFeedbackBatch();
    expect(summary.claimedMockTest).toBe(0);
    expect(geminiRequests).toHaveLength(0);
  });
});
