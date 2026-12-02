// lib/speaking-ielts-feedback.ts
//
// IELTS-examiner style feedback for Speaking Club transcripts. Kept free of any database /
// Gemini-client import so it can be unit-tested on its own; lib/speaking-feedback-worker.ts
// uses it for the speaking_club source only.
//
// What the Speaking Club feedback contains (the examiner/coach prompt below asks the model for it):
//   - the whole transcript is judged like an examiner would, criterion by criterion
//     (Fluency & Coherence, Lexical Resource, Grammatical Range & Accuracy), each with an ESTIMATED
//     band, what worked, and up to 3 detailed fixes (what was said -> correction, type, why, tip);
//   - a better version of one weak stretch, a practice plan tied to the mistakes
//     plan with exercises, phrases to practise, and a short encouraging closing message;
//   - pronunciation is never scored. If the BYOK transcriber heard words pronounced wrongly while
//     listening to the audio (see lib/speaking-club/pronunciation-notes.ts), they are turned into
//     short practice tips; with no notes the section just says it cannot be judged from text.
// The existing `mistakes[]` list is untouched, so mistake_logs (and the quiz generator that
// reads it) keep working exactly as before. The 4 IELTS criteria line up with its categories:
//   fluency + coherence -> Fluency & Coherence, vocabulary -> Lexical Resource,
//   grammar -> Grammatical Range & Accuracy, pronunciation -> Pronunciation.
import { Type } from "@google/genai";
import { groupVerified, type VerifiedNote } from "@/lib/speaking-club/pronunciation-rules";
import { CATEGORY_LABEL, CATEGORY_METHOD, MISTAKE_LOG_STEPS, bandGuideFor, type MistakeCategoryKey } from "@/lib/speaking-band-guide";

/** Below this many words there is too little speech for a band to mean anything. */
export const MIN_WORDS_FOR_BANDS = 100;
/**
 * A band estimate is only printed when the student stayed in the call at least this long
 * (speaking_turn_usage.call_duration_seconds). Shorter calls still get the summary + mistake log.
 */
export const MIN_CALL_MINUTES_FOR_BANDS = 30;

export type IeltsFix = { example: string; issue: string; better: string; type?: string; how_to_improve?: string };
/** A criterion now carries only its band (used for the overall score); the per-criterion write-ups were removed. */
export type IeltsCriterion = { band: number; what_worked: string; to_improve: IeltsFix[] };
export type MistakeOverview = {
  total: number;
  by_category: { category: MistakeCategoryKey; label: string; count: number; method: string }[];
  steps: string[];
};
export type BetterVersion = { original: string; improved: string };
export type PronunciationTip = { word: string; issue: string; how_to_fix: string; correct?: string };
export type PlanItem = { skill: string; why_it_matters: string; exercise: string };
export type IeltsReport = {
  fluency_coherence: IeltsCriterion;
  lexical_resource: IeltsCriterion;
  grammatical_range_accuracy: IeltsCriterion;
  better_version: BetterVersion | null;
  pronunciation_tips: PronunciationTip[];
  improvement_plan: PlanItem[];
  final_message: string;
  /** Older reports only (before the improvement plan existed); still shown if there is no plan. */
  top_priorities: string[];
};

const str = (description: string) => ({ type: Type.STRING, description });

const criterionSchema = (what: string) => ({
  type: Type.OBJECT,
  description: what,
  properties: {
    band: { type: Type.NUMBER, description: "Estimated IELTS band for this criterion, 1-9 in steps of 0.5." },
  },
  required: ["band"],
});

/** Added to the response schema's `properties` (and `required`) for speaking_club only. */
export const IELTS_REPORT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    fluency_coherence: criterionSchema("IELTS Fluency and Coherence."),
    lexical_resource: criterionSchema("IELTS Lexical Resource."),
    grammatical_range_accuracy: criterionSchema("IELTS Grammatical Range and Accuracy."),
    better_version: {
      type: Type.OBJECT,
      description: "ONE short stretch (about 2-5 sentences) where the student had real problems, rewritten naturally. Both fields empty if there is too little speech.",
      properties: {
        original: str("The student's own sentences, exactly as in the transcript."),
        improved: str("A natural, fluent version that keeps the student's meaning, opinions and personal details."),
      },
      required: ["original", "improved"],
    },
    pronunciation_tips: {
      type: Type.ARRAY,
      description: "One tip for EVERY pronunciation note provided (at most 10, most important first), ONLY from the provided notes. Empty array when no pronunciation notes were provided.",
      items: {
        type: Type.OBJECT,
        properties: {
          word: str("The word."),
          issue: str("What was heard, in simple words (quote what the student's pronunciation sounded like)."),
          correct: str("How the word should sound, in simple words or a simple respelling, e.g. 'think: the th sound with the tongue between the teeth, not s'."),
          how_to_fix: str("One short practical tip: mouth or tongue position, the stress pattern, or a contrasting word pair to practise."),
        },
        required: ["word", "issue", "correct", "how_to_fix"],
      },
    },
    improvement_plan: {
      type: Type.ARRAY,
      description: "Up to 3 things to practise, most valuable first. Each MUST fix a mistake that is in your mistakes list and quote the student's exact words. Fewer than 3 if the student made fewer real mistakes.",
      items: {
        type: Type.OBJECT,
        properties: {
          skill: str("The skill to work on."),
          why_it_matters: str("One short sentence naming the student's own mistake (quote their exact words) and why it matters."),
          exercise: str("One short exercise on that same mistake, e.g. say the quoted sentence correctly three times, or retell what they were describing using the correct form."),
        },
        required: ["skill", "why_it_matters", "exercise"],
      },
    },
    final_message: str("One or two supportive sentences acknowledging the effort and naming one achievable next step."),
  },
  required: [
    "fluency_coherence",
    "lexical_resource",
    "grammatical_range_accuracy",
    "better_version",
    "pronunciation_tips",
    "improvement_plan",
    "final_message",
  ],
};

/**
 * Defines the five mistake-log categories by the official IELTS Speaking criteria, so each logged
 * mistake lands in the category IELTS would penalise it under (the base prompts only named the
 * five words, leaving the choice to guesswork). Used for BOTH sources, because both write to the
 * one shared mistake_logs table. The category names themselves are unchanged.
 */
export const MISTAKE_CATEGORY_INSTRUCTION = [
  "Tag each mistake with exactly ONE category, chosen by the official IELTS Speaking criterion it would be penalised under:",
  "- grammar (IELTS Grammatical Range and Accuracy): wrong tense or verb form, subject-verb agreement, articles, prepositions, plurals, word order, broken or incomplete clause structure.",
  "- vocabulary (IELTS Lexical Resource): wrong or imprecise word choice, wrong collocation, wrong word formation (e.g. 'success' for 'successful'), repeating a basic word where a precise one was needed.",
  "- fluency (IELTS Fluency and Coherence, the fluency side): repetition of words or phrases, frequent self-correction, false starts, abandoned sentences, heavy use of fillers, answers so short or broken that speech cannot flow.",
  "- coherence (IELTS Fluency and Coherence, the coherence side): ideas in an illogical order, missing, wrong or over-repeated linking words, unclear reference, drifting away from the question, ideas stated without any development.",
  "- pronunciation (IELTS Pronunciation): only when the transcript clearly implies a mispronunciation (you cannot hear audio).",
  "If a mistake could fit two categories, use the one the descriptors above assign it to, and never list the same mistake twice.",
  "The transcript is shown as numbered lines like \"[12] some words\". The [n] numbers are labels only: never put them in a quote, never quote across two lines, and give every mistake `line` = the number of the one line its quote comes from.",
  "STRICT FORMAT for every mistake, no exceptions. You are quoting a recording, not summarising it:",
  "1. `original` = a VERBATIM copy-paste from the transcript of the student's own words that contain the slip: 3 to 12 words, never more than one sentence, never reworded, never tidied up, never combined from two places. Copy it exactly, including the student's wrong word or repeated word.",
  "2. `correction` = the SAME stretch rewritten correctly, keeping the student's meaning. It must differ from `original` (for repetition or a false start, the smooth version; for a wrong word, the right word in the same sentence).",
  "3. `description` = ONE sentence naming the exact rule or word problem in THIS quote, mentioning the actual words involved (e.g. \"'goed' is not a word; the past of 'go' is 'went'\"). Never a general remark.",
  "4. Banned: any entry without a verbatim `original` and a different `correction`; vague observations about the answer as a whole (e.g. 'used an incorrect noun', 'the sentence is unclear', 'incorrect word choice', 'repetitive phrase'); anything you cannot point to in the transcript. Before you output an entry, check that its `original` really appears in the transcript word for word; if it does not, find the real words or leave that entry out.",
  "5. Be thorough: look for the real slips in every part of the transcript so that nothing genuine is missing, and give each one a verbatim quote.",
].join("\n");

/**
 * Most mistakes one Speaking Club session may write to mistake_logs. A long call can hold far more slips
 * than are useful to log, and an unbounded list makes the model slow and rambling. The model is asked
 * for the most important ones first, and the worker also cuts the list here as a safety net.
 */
export const MAX_LOGGED_MISTAKES = 80;

export const MISTAKE_LIMIT_INSTRUCTION = [
  `List EVERY genuine mistake the student made in the session, minor ones included, so the student's mistake log is complete. The mistakes list holds at most ${MAX_LOGGED_MISTAKES} entries (a safety cap, not a target): only if there are more than that, keep the most important and most frequent ones first. Never invent entries to fill the list.`,
  "Write one entry per distinct mistake, using the student's exact words each time: only skip an entry when it would be the identical slip (same words, same error) already listed. Different sentences with the same kind of error are separate entries, each with its own exact quote.",
].join("\n");

/**
 * Added to the Speaking Club system instruction ONLY when the transcript came with pronunciation notes
 * (written by the BYOK transcriber, which listened to the audio). Lets pronunciation appear in the
 * mistakes list and in pronunciation_tips, and nowhere else.
 */
export const PRONUNCIATION_NOTES_INSTRUCTION = [
  "A 'Pronunciation notes' section follows the transcript. Each note is usually written \"word | heard: what was heard | sound: the sound problem | note: how it differed\" (older notes may be free text). The transcript only shows the words the student MEANT; the notes were written by the speech-recognition model that actually LISTENED to the audio and heard some words pronounced wrongly.",
  "Treat the notes as hints, not proof. Use them ONLY for the clearly described problems: (a) add each one to the mistakes list with category pronunciation, with `original` = the word exactly as it is written in the transcript (the word the student meant), `correction` = what the student said versus how it should sound, in simple words (e.g. 'said “sink” — say “think” with the tongue between the teeth'), and `description` = the sound or stress problem, one entry per distinct word; (b) add each one to pronunciation_tips, at most 10, most important first, covering every clearly described note: word = the word, issue = what was heard in simple words, correct = how it should sound, how_to_fix = one short practical tip (mouth or tongue position, the stress pattern, or a contrasting word pair to practise).",
  "Never invent a pronunciation problem that is not in the notes, never treat an accent as a mistake, and never use the notes for grammar, vocabulary or fluency.",
  "This is the only exception to the rule about not commenting on pronunciation: still do NOT give pronunciation a band, and do NOT mention it inside the three scored criteria — pronunciation mistakes belong only in the mistakes list and in pronunciation_tips.",
].join("\n");

/**
 * Mock Test: the accuracy rules Speaking Club's examiner brief gives the model about mistakes (its section 3), as a
 * stand-alone instruction. Mock Test has no examiner report, but its mistake log must be just as accurate: real
 * slips only, quoted exactly, nothing invented, nothing that is only a matter of style.
 */
export const MOCK_MISTAKE_ACCURACY_INSTRUCTION = [
  "The transcript is the student's own words only, written word for word from the recording WITHOUT any correction, so wrong tenses, wrong word forms, missing articles, repeated words, false starts and fillers in it are what the student REALLY said: they are genuine mistakes, not transcription errors. Do not assume the student 'meant' the right form.",
  "Base every entry on the student's actual words: never invent errors, never misquote the student, never label acceptable English as incorrect. Tell genuine errors apart from optional stylistic improvements: a sentence that is already correct but sounds unnatural or could be more advanced is NOT a mistake. Natural spoken contractions, informal but correct speech and one-off ordinary hesitations are not mistakes either.",
  "Judge as an IELTS Speaking examiner would, and read the WHOLE transcript before listing: look at every part of it, so a slip is not missed just because it is near the end. Each slip gets its own entry with its own exact quote.",
  "If an 'Examiner's questions' section is given, it is context only (use it to judge whether the student answered the question and linked ideas logically): never quote it and never count anything in it as the student's mistake.",
  "If the student said very little, list only the real mistakes that are there; never pad the list.",
].join("\n");

/**
 * Mock Test, only when the mistake log has to be written from the LIVE session's transcript (no recording, or the
 * recording could not be read after all attempts). That text comes from live speech recognition, which often
 * auto-corrects a learner's grammar, so the model is told to stay strictly on what is visible.
 */
export const MOCK_LIVE_TRANSCRIPT_NOTE = [
  "NOTE ABOUT THIS TRANSCRIPT: it comes from live speech recognition during the test, not from a word-for-word transcription of the recording. Such recognition often tidies a learner's grammar, so real slips can be missing from it.",
  "List only the mistakes that are actually visible in these words; never guess what the student may really have said, never assume a hidden slip, and do not list any pronunciation mistake.",
].join("\n");

/**
 * Mock Test version of the pronunciation-notes instruction. Same notes, same rules, but the Mock Test output has
 * no IELTS report (no pronunciation_tips, no bands): pronunciation shows up ONLY as entries in the mistakes list.
 * The notes come from a model that listened to the student's recording (see listenToMockAudio in the worker).
 */
export const PRONUNCIATION_NOTES_MISTAKES_ONLY_INSTRUCTION = [
  "A 'Pronunciation notes' section follows the transcript. Each note is usually written \"word | heard: what was heard | sound: the sound problem | note: how it differed\". The transcript only shows the words the student MEANT; the notes were written by a model that actually LISTENED to the recording of the test and heard some of the student's words pronounced wrongly.",
  "Treat the notes as hints, not proof. Add each clearly described note to the mistakes list with category pronunciation, with `original` = the word exactly as it is written in the transcript (the word the student meant), `correction` = what the student said versus how it should sound, in simple words (e.g. 'said “sink” — say “think” with the tongue between the teeth'), and `description` = the sound or stress problem, one entry per distinct word. A note whose word is not in the student's part of the transcript is skipped.",
  "Never invent a pronunciation problem that is not in the notes, never treat an accent as a mistake, and never use the notes for grammar, vocabulary or fluency. Do not give pronunciation a band.",
].join("\n");

/** Appended to the Speaking Club system instruction: the examiner/coach brief, section by section. */
export const IELTS_EXAMINER_INSTRUCTION = [
  "You are an expert IELTS Speaking examiner and English language coach for LingoCraft Speaking Club. Your task is to evaluate the student's spoken English accurately, fairly, and constructively.",
  "Analyze the student's actual spoken response and give personalized feedback that helps them understand their mistakes and improve their speaking. Never give generic feedback when specific evidence is available.",
  "Your answer is a JSON object; the app turns its fields into the feedback the student reads. Fill the fields as follows.",
  "1. OVERALL: feedback_summary = 3-4 sentences on the student's current speaking ability, naming the 2-3 most important recurring mistakes by quoting the student's exact words. Do NOT write a band score in any text: the app prints the overall estimated band itself (an estimate, not an official IELTS result), computed from your three criterion bands.",
  "2. IELTS CRITERIA (fluency_coherence, lexical_resource, grammatical_range_accuracy): read the ENTIRE transcript first, then judge the student's overall performance across all of it — patterns that recur, not single slips. Use the official public IELTS Speaking band descriptors and give each criterion its own estimated band. Give ONLY the band number for each criterion: do not write any comments, strengths or fixes per criterion (the app adds the band explanation itself, from the overall band). Pronunciation is never scored (see 7).",
  "Scoring: bands run 1-9 in steps of 0.5. Be realistic and conservative, like a real examiner: most learners fall between 4.5 and 6.5, and 7 or above needs sustained range AND accuracy across the whole transcript. Never raise a number to be encouraging — encouragement belongs in feedback_summary and final_message, not in the bands. Judge each criterion on its own; a strong criterion must not lift a weak one.",
  "Fluency and Coherence: how continuously and logically the student develops ideas — answer length and development, repetition, self-correction, use of connectives and discourse markers, relevance. The transcript comes from speech recognition, so pauses and hesitations are invisible: never judge fluency by missing pauses.",
  "Lexical Resource: range and precision of vocabulary, collocations, less-common or idiomatic items, ability to paraphrase, and over-reliance on a few basic words.",
  "Grammatical Range and Accuracy: variety of structures (complex sentences, tenses, conditionals, passives), how often errors occur, and whether they get in the way of meaning.",
  "3. MISTAKES: all of the student's real mistakes go in the separate `mistakes` list (instructed above), which becomes the student's Mistake Log. Do not repeat them anywhere else in this report. Do not invent errors, misquote the student, or label acceptable English as incorrect. Tell genuine grammatical errors apart from optional stylistic improvements: a sentence that is already correct but sounds unnatural is not a grammar mistake. Ignore speech-recognition noise and anything that is clearly a mis-transcription.",
  "4. BETTER VERSION (better_version): the transcript covers a whole conversation, so rewrite ONE short stretch (about 2-5 sentences) where the student had real problems, not the whole session. original = those exact sentences from the transcript; improved = a natural, fluent version that keeps the student's meaning, opinions and personal details. It must sound like a real person speaking, with accurate grammar, appropriate vocabulary and better connections between sentences, pitched at the student's current level and next band. Avoid unnecessarily complex words, memorised-sounding phrases and invented personal experiences, and never change the meaning just to sound more advanced. If there is too little speech, leave both fields empty.",
  "5. WHAT TO PRACTISE (improvement_plan: up to 3 items, most valuable first): every item must fix a mistake that is in your mistakes list. skill = what to work on; why_it_matters = one short sentence that quotes the student's own mistake; exercise = one short exercise on that same mistake (for example, say the quoted sentence correctly three times, or retell what they were describing using the correct form). Do not add generic study advice or sentence patterns that are not tied to a listed mistake. If the student made fewer real mistakes, give fewer items.",
  "6. FINAL MESSAGE (final_message): one or two supportive sentences that acknowledge the student's effort and name one achievable next step.",
  "7. PRONUNCIATION (pronunciation_tips): pronunciation cannot be judged from a text transcript, so never score it and never invent pronunciation problems. pronunciation_tips must be an empty array unless a 'Pronunciation notes' section is provided (its own instruction follows then).",
  "Important rules: base every evaluation on the student's actual response — never invent sentences, errors or performance evidence. Do not give an artificially high band to encourage the student. Keep the feedback clear, specific, practical and easy to understand, in simple English suitable for an intermediate learner. Do not overwhelm a beginner with minor corrections: prioritise recurring, high-impact errors. If the response is too short or the evidence is insufficient, say so plainly instead of pretending to make a reliable assessment. Never confuse the improved version with the student's actual performance.",
  "This is live conversation practice with a partner, not a formal exam: adapt to that, and if a topic or cue card is given treat it as context only.",
  "Keep this report consistent with the mistakes list: the criterion bands must reflect the kind and number of mistakes you listed (grammar = Grammatical Range and Accuracy, vocabulary = Lexical Resource, fluency and coherence = Fluency and Coherence).",
  "The goal is not merely to give a score: it is to help the student understand what they did well, what they got wrong, why it matters, and what to do next.",
].join("\n");

// ---- turning the report into the text stored in speaking_feedback.feedback_summary ----

const snapBand = (n: unknown): number | null => {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.min(9, Math.max(1, Math.round(n * 2) / 2));
};

const fmt = (n: number) => (Number.isInteger(n) ? `${n}.0` : `${n}`);

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Lowercase, drop punctuation, collapse whitespace — so speech-recognition punctuation/capitalisation never causes a false mismatch. */
export function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();
}

/** True when `quote` really appears in `transcript` (loosely: case and punctuation ignored). */
export function quoteInTranscript(quote: string, transcript: string): boolean {
  const q = normalizeForMatch(quote);
  return q.length > 0 && normalizeForMatch(transcript).includes(q);
}

/**
 * Finds the stretch of `transcript` that best matches `quote` word-for-word (case/punctuation ignored, small
 * wording slips allowed) and returns it exactly as it is written in the transcript, or null when nothing is close.
 * Used to re-anchor a mistake whose quote the model slightly mis-copied, so the mistake can still be logged
 * with the student's real words instead of being dropped.
 */
export function findClosestQuote(quote: string, transcript: string, minScore = 0.7): string | null {
  const words = (t: string) => Array.from(t.toLowerCase().matchAll(/[\p{L}\p{N}']+/gu));
  const q = words(quote).map((m) => m[0]);
  if (q.length === 0) return null;
  const t = words(transcript);
  if (t.length === 0) return null;
  const qSet = new Set(q);
  const need = Math.ceil(q.length / 2);
  // Word-level edit distance where near-identical words (a plural, one typo) count as a small difference
  // instead of a full mismatch, so "markets" still lines up with "market".
  const charDist = (a: string, b: string) => {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  };
  const subCost = (a: string, b: string) => (a === b ? 0 : charDist(a, b) <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 4)) ? 0.25 : 1);
  const dist = (a: string[], b: string[]) => {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + subCost(a[i - 1], b[j - 1]));
      prev = cur;
    }
    return prev[b.length];
  };
  let best: { score: number; from: number; to: number } | null = null;
  for (let len = Math.max(1, q.length - 2); len <= q.length + 2; len++) {
    for (let i = 0; i + len <= t.length; i++) {
      let shared = 0;
      for (let k = i; k < i + len; k++) if (qSet.has(t[k][0])) shared++;
      if (shared < need) continue;
      const win = t.slice(i, i + len).map((m) => m[0]);
      const score = 1 - dist(q, win) / Math.max(q.length, len);
      if (!best || score > best.score) best = { score, from: i, to: i + len - 1 };
    }
  }
  if (!best || best.score < minScore) return null;
  const start = t[best.from].index ?? 0;
  const end = (t[best.to].index ?? 0) + t[best.to][0].length;
  return transcript.slice(start, end).trim() || null;
}

/** Longest line (in words) the transcript is cut into when a stretch has no sentence punctuation. */
const MAX_LINE_WORDS = 30;

/**
 * Cuts a transcript into short numbered "lines" (one sentence each, or at most MAX_LINE_WORDS words when there is
 * no punctuation). The model is shown them as "[n] text" and names the line of every mistake, so the code can
 * look for its quote inside that one line instead of the whole hour.
 */
export function splitTranscriptLines(transcript: string): string[] {
  const lines: string[] = [];
  for (const block of transcript.split(/\n+/)) {
    for (const sentence of block.split(/(?<=[.?!])\s+/)) {
      const words = sentence.trim().split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += MAX_LINE_WORDS) lines.push(words.slice(i, i + MAX_LINE_WORDS).join(" "));
    }
  }
  return lines;
}

/** The numbered form of splitTranscriptLines that goes to the model: "[1] first line\n[2] second line ...". */
export function numberedTranscript(lines: readonly string[]): string {
  return lines.map((l, i) => `[${i + 1}] ${l}`).join("\n");
}

/** Keeps only the items of `raw` that `pick` accepts (a non-empty result), at most `max`. */
function listOf<T>(raw: unknown, max: number, pick: (item: Record<string, unknown>) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const got = pick(item as Record<string, unknown>);
    if (got) out.push(got);
    if (out.length >= max) break;
  }
  return out;
}

const textList = (raw: unknown, max: number): string[] =>
  (Array.isArray(raw) ? raw : []).map(clean).filter(Boolean).slice(0, max);

/**
 * Light shape check: a missing or malformed criterion makes the caller fall back to the plain summary.
 * The extra sections (better version, plan, ...) are optional: whatever is
 * missing or malformed is simply left out, so one bad field never costs the student their feedback.
 */
export function parseIeltsReport(raw: unknown, transcript?: string): IeltsReport | null {
  // With a transcript, anything presented as "what the student said" must really be in it: a quote
  // the model made up or reworded is dropped, so the student only ever sees their own exact words.
  const verbatim = (quote: string) => transcript === undefined || quoteInTranscript(quote, transcript);
  const r = raw as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== "object") return null;
  const crit = (c: unknown): IeltsCriterion | null => {
    const x = c as { band?: unknown } | null | undefined;
    const band = snapBand(x?.band);
    return band === null ? null : { band, what_worked: "", to_improve: [] };
  };
  const fc = crit(r.fluency_coherence);
  const lr = crit(r.lexical_resource);
  const gra = crit(r.grammatical_range_accuracy);
  if (!fc || !lr || !gra) return null;

  const bv = r.better_version as Record<string, unknown> | null | undefined;
  const betterOriginal = clean(bv?.original);
  const betterImproved = clean(bv?.improved);

  return {
    fluency_coherence: fc,
    lexical_resource: lr,
    grammatical_range_accuracy: gra,
    better_version: betterOriginal && betterImproved && verbatim(betterOriginal) ? { original: betterOriginal, improved: betterImproved } : null,
    pronunciation_tips: listOf(r.pronunciation_tips, 10, (v) => {
      const word = clean(v.word);
      const issue = clean(v.issue);
      if (!word || !issue) return null;
      return { word, issue, how_to_fix: clean(v.how_to_fix), correct: clean(v.correct) };
    }),
    improvement_plan: listOf(r.improvement_plan, 3, (v) => {
      const skill = clean(v.skill);
      if (!skill) return null;
      return { skill, why_it_matters: clean(v.why_it_matters), exercise: clean(v.exercise) };
    }),
    final_message: clean(r.final_message),
    top_priorities: textList(r.top_priorities, 3),
  };
}

/**
 * The pronunciation part of the feedback: never a band. It lists the words the transcriber heard
 * mispronounced (with a practice tip for each, when the model wrote one). Tips are only ever shown
 * when there were notes, so nothing can be invented from the text alone.
 */
function pronunciationSection(notes: readonly string[], tips: readonly PronunciationTip[]): string[] {
  if (notes.length === 0) {
    return ["PRONUNCIATION — No clear pronunciation mistakes were picked up from your audio in this session (see the pronunciation estimate above, when there is one)."];
  }
  const intro = "PRONUNCIATION MISTAKES (heard in your audio and checked against a pronunciation dictionary):";
  const outro = "These come from automatic listening and can be wrong — check them with your teacher or a dictionary's audio.";
  if (tips.length === 0) return [intro, ...notes.slice(0, 10).map((n) => `• ${n}`), outro];
  return [
    intro,
    ...tips.map((t) => {
      const lines = [`✘ ${t.word} — ${t.issue}`];
      if (t.correct) lines.push(`   ✔ Say: ${t.correct}`);
      if (t.how_to_fix) lines.push(`   Tip: ${t.how_to_fix}`);
      return lines.join("\n");
    }),
    outro,
  ];
}

/** True when a band estimate may be shown: enough speech AND (if known) a long enough call. */
export function bandsAvailable(transcript: string, callSeconds?: number | null): { enough: boolean; callTooShort: boolean } {
  const callKnown = typeof callSeconds === "number" && Number.isFinite(callSeconds);
  const callTooShort = callKnown && (callSeconds as number) < MIN_CALL_MINUTES_FOR_BANDS * 60;
  return { enough: countWords(transcript) >= MIN_WORDS_FOR_BANDS && !callTooShort, callTooShort };
}

/** What the checked pronunciation notes added up to (built by the worker; see lib/speaking-club/pronunciation-rules.ts). */
export type PronunciationInput = {
  /** Estimated pronunciation band, or null when none may be shown (nobody listened, too little speech, ...). */
  band: number | null;
  /** Weighted mistakes per 100 spoken words the estimate was based on. */
  per100: number | null;
  /** Notes that passed the dictionary check (or could not be checked), grouped later by sound. */
  notes: readonly VerifiedNote[];
  /** Notes the dictionary rules rejected as wrong. */
  rejected: number;
  /** True when a model listened to the audio. */
  listened: boolean;
};

/** Overall = average of the criterion bands that are scored, to the nearest half band (computed here, not by the model). */
export function overallBand(bands: readonly number[]): number {
  return Math.round((bands.reduce((a, b) => a + b, 0) / bands.length) * 2) / 2;
}

const CATEGORY_ORDER: MistakeCategoryKey[] = ["grammar", "vocabulary", "fluency", "coherence", "pronunciation"];

/**
 * Turns the session's mistake list into the "fix your mistakes from the Mistake Log" direction: how many
 * mistakes per category (most first) with one concrete method each, then the fixed routine. Built by the app
 * from data it already has, so it never depends on what the model writes.
 */
export function buildMistakeOverview(mistakes: readonly { category?: string }[] = []): MistakeOverview {
  const counts = new Map<MistakeCategoryKey, number>();
  for (const m of mistakes) {
    const c = m?.category as MistakeCategoryKey;
    if (CATEGORY_ORDER.includes(c)) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const by_category = CATEGORY_ORDER.filter((c) => (counts.get(c) ?? 0) > 0)
    .map((c) => ({ category: c, label: CATEGORY_LABEL[c], count: counts.get(c) as number, method: CATEGORY_METHOD[c] }))
    .sort((a, b) => b.count - a.count);
  return { total: by_category.reduce((n, c) => n + c.count, 0), by_category, steps: [...MISTAKE_LOG_STEPS] };
}

/**
 * The structured report stored in speaking_feedback.report_json. It feeds the student's
 * "View AI Feedback" screen, which shows the bands and fixes as a designed result page
 * instead of one block of text. When bands are not allowed (too little speech / short call)
 * `bands_shown` is false and the screen hides every number.
 */
export function buildFeedbackReportJson(
  summary: string,
  report: IeltsReport,
  transcript: string,
  callSeconds?: number | null,
  pron?: PronunciationInput,
  mistakes: readonly { category?: string }[] = [],
) {
  const { enough, callTooShort } = bandsAvailable(transcript, callSeconds);
  const fc = report.fluency_coherence.band;
  const lr = report.lexical_resource.band;
  const gra = report.grammatical_range_accuracy.band;
  const pronBand = enough && pron?.band != null ? pron.band : null;
  const bands = [fc, lr, gra, ...(pronBand != null ? [pronBand] : [])];
  const overall = enough ? overallBand(bands) : null;
  const guide = overall != null ? bandGuideFor(overall) : null;
  return {
    version: 3,
    summary: summary.trim(),
    bands_shown: enough,
    call_too_short: callTooShort,
    min_call_minutes: MIN_CALL_MINUTES_FOR_BANDS,
    overall_band: overall,
    word_count: countWords(transcript),
    call_minutes: typeof callSeconds === "number" && Number.isFinite(callSeconds) ? Math.round(callSeconds / 60) : null,
    // Only the four numbers: there is no separate write-up per criterion any more.
    criteria_bands: { fluency: fc, vocabulary: lr, grammar: gra, pronunciation: pronBand },
    // What a test taker at the overall band can do, and how to reach the next band (same wording for every student at that band).
    band_guide: guide ? { level: guide.level, describes: guide.describes, how_to_improve: guide.howToImprove } : null,
    mistake_overview: buildMistakeOverview(mistakes),
    better_version: report.better_version,
    // Pronunciation: an ESTIMATE from audio notes checked against a pronunciation dictionary (see pronunciation-score.ts).
    pronunciation_band: pronBand,
    pronunciation_basis: pron ? { per100: pron.per100, rejected: pron.rejected, listened: pron.listened } : null,
    pronunciation_tips: report.pronunciation_tips,
    // Every checked word, grouped by SOUND (th /θ/, /r/, word stress, ...), with the standard pronunciation and a rule-based
    // tip. Built only from notes that passed the check; model tips fill in only where the rules have none.
    pronunciation_groups: groupVerified(pron?.notes ?? []).map((g) => ({
      sound: g.sound,
      words: g.words.map((w) => {
        const tip = report.pronunciation_tips.find((t) => t.word.trim().toLowerCase() === w.word.toLowerCase());
        return { word: w.word, heard: w.heard, saidAs: w.saidAs, correct: w.correct || tip?.correct || "", tip: w.tip || tip?.how_to_fix || "", note: w.note, status: w.status };
      }),
    })),
    improvement_plan: report.improvement_plan,
    final_message: report.final_message,
  };
}

/**
 * The text shown to the student (and in the admin view). The FIRST line is a one-line
 * headline because the collapsed row in the performance page shows only that line.
 * With too little speech, no bands are printed at all.
 */
export function formatIeltsFeedback(
  summary: string,
  report: IeltsReport,
  transcript: string,
  callSeconds?: number | null,
  pronunciationNotes: readonly string[] = [],
  pronunciationBand: number | null = null,
  mistakes: readonly { category?: string }[] = [],
): string {
  // callSeconds null/undefined = unknown (e.g. the call-end report never arrived): don't punish the
  // student for that, fall back to the word-count rule alone.
  const callKnown = typeof callSeconds === "number" && Number.isFinite(callSeconds);
  const callTooShort = callKnown && (callSeconds as number) < MIN_CALL_MINUTES_FOR_BANDS * 60;
  const enough = countWords(transcript) >= MIN_WORDS_FOR_BANDS && !callTooShort;
  const fc = report.fluency_coherence;
  const lr = report.lexical_resource;
  const gra = report.grammatical_range_accuracy;

  // Overall = average of the scored criteria (3, or 4 when a pronunciation estimate exists), to the nearest half band.
  const overall = overallBand([fc.band, lr.band, gra.band, ...(pronunciationBand != null ? [pronunciationBand] : [])]);
  const headline = enough
    ? `Estimated IELTS Speaking band ${fmt(overall)} (Fluency ${fmt(fc.band)} · Vocabulary ${fmt(lr.band)} · Grammar ${fmt(gra.band)} · Pronunciation ${pronunciationBand != null ? `${fmt(pronunciationBand)} (estimate from your audio)` : "not scored"})`
    : callTooShort
      ? `No band estimate this time: the call lasted under ${MIN_CALL_MINUTES_FOR_BANDS} minutes, which is too short for a reliable score — here is your feedback.`
      : "Too little speech in this session for a reliable band estimate — here is your feedback.";

  const parts: string[] = [headline, "", summary.trim()];

  if (enough) {
    const guide = bandGuideFor(overall);
    parts.push("", `SPEAKING — Band ${fmt(overall)} (${guide.level})`, guide.describes, "", "HOW TO IMPROVE", guide.howToImprove);
  }

  // Fix the mistakes from the Mistake Log: counts by category, a method for each, then the fixed routine.
  const overview = buildMistakeOverview(mistakes);
  parts.push("", "FIX YOUR MISTAKES (from your Mistake Log)");
  if (overview.total > 0) {
    parts.push(`${overview.total} mistake${overview.total === 1 ? "" : "s"} from this session are saved in your Mistake Log: ${overview.by_category.map((c) => `${c.label} ${c.count}`).join(" · ")}.`);
    for (const c of overview.by_category.slice(0, 3)) parts.push(`• ${c.label}: ${c.method}`);
  } else {
    parts.push("No mistakes from this session were added to your Mistake Log.");
  }
  parts.push(...overview.steps.map((st, i) => `${i + 1}. ${st}`));

  if (report.improvement_plan.length > 0) {
    parts.push(
      "",
      "WHAT TO PRACTISE (from your own mistakes)",
      ...report.improvement_plan.map((p, i) => {
        const lines = [`${i + 1}. ${p.skill}${p.why_it_matters ? ` — ${p.why_it_matters}` : ""}`];
        if (p.exercise) lines.push(`   Practise: ${p.exercise}`);
        return lines.join("\n");
      }),
    );
  }

  parts.push("", ...pronunciationSection(pronunciationNotes, report.pronunciation_tips));

  if (report.better_version) {
    parts.push("", "A BETTER VERSION (one short part of your speech)", `You said: “${report.better_version.original}”`, `Try: ${report.better_version.improved}`);
  }

  if (report.final_message) parts.push("", report.final_message);
  parts.push("", "This is an estimate from a text transcript, not an official IELTS score.");
  return parts.join("\n");
}
