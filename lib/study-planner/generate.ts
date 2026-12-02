// Plan-generation logic for the Study Planner. Kept framework-free (no
// React) so it's easy to unit-test and reuse from both the wizard and the
// generated plan view.

export type SkillId =
  | "fluency"
  | "lexical"
  | "grammar"
  | "pronunciation"
  | "examStrategy";

export type Topic = {
  id: string;
  label: string;
};

export type SkillArea = {
  id: SkillId;
  label: string;
  short: string;
  description: string;
  topics: Topic[];
  colorClass: string; // outline badge: coloured border + text, transparent background (never a tinted fill)
};

export const SKILL_AREAS: SkillArea[] = [
  {
    id: "fluency",
    label: "Fluency & Coherence",
    short: "Fluency",
    description: "Speaking smoothly, at length, without losing the thread.",
    colorClass:
      "border border-leaf-600/60 bg-transparent text-leaf-700 dark:border-leaf-500/60 dark:text-leaf-500",
    topics: [
      { id: "flu_pauses", label: "Speaking without long pauses" },
      { id: "flu_linking", label: "Linking ideas smoothly" },
      { id: "flu_extending", label: "Extending answers naturally" },
      { id: "flu_fillers", label: "Cutting down filler words" },
      { id: "flu_topic_dev", label: "Topic development & staying on track" },
      { id: "flu_self_correct", label: "Self-correcting without breaking flow" },
      { id: "flu_part2_structure", label: "Structuring a 2-minute answer (Part 2)" },
      { id: "flu_part3_opinion", label: "Justifying opinions at length (Part 3)" },
      { id: "flu_storytelling", label: "Storytelling & narrative flow" },
      { id: "flu_turn_taking", label: "Natural turn-taking & pacing" },
    ],
  },
  {
    id: "lexical",
    label: "Lexical Resource",
    short: "Vocabulary",
    description: "Vocabulary range, precision, and natural word choice.",
    colorClass:
      "border border-sky-500/60 bg-transparent text-sky-700 dark:border-sky-400/60 dark:text-sky-400",
    topics: [
      { id: "lex_topic_vocab", label: "Topic-specific vocabulary" },
      { id: "lex_paraphrase", label: "Paraphrasing (avoiding repeated words)" },
      { id: "lex_idioms", label: "Idiomatic expressions & collocations" },
      { id: "lex_synonyms", label: "Synonyms & word families" },
      { id: "lex_descriptive", label: "Descriptive language" },
      { id: "lex_academic", label: "Academic/formal vocabulary (Part 3)" },
      { id: "lex_everyday", label: "Everyday/informal vocabulary (Part 1)" },
      { id: "lex_vocab_battle", label: "Vocab Battle practice" },
    ],
  },
  {
    id: "grammar",
    label: "Grammatical Range & Accuracy",
    short: "Grammar",
    description: "Sentence variety and accuracy under speaking pressure.",
    colorClass:
      "border border-purple-500/60 bg-transparent text-purple-700 dark:border-purple-400/60 dark:text-purple-400",
    topics: [
      { id: "gram_tenses", label: "Tenses (present, past, future, perfect)" },
      { id: "gram_conditionals", label: "Conditionals (zero to mixed)" },
      { id: "gram_passive", label: "Passive voice" },
      { id: "gram_reported_speech", label: "Reported / indirect speech" },
      { id: "gram_relative_clauses", label: "Relative clauses" },
      { id: "gram_comparatives", label: "Comparatives & superlatives" },
      { id: "gram_modals", label: "Modal verbs (possibility, obligation, speculation)" },
      { id: "gram_complex_sentences", label: "Complex & compound sentences" },
      { id: "gram_questions", label: "Question formation" },
      { id: "gram_articles_prepositions", label: "Article & preposition accuracy" },
      { id: "gram_self_correct", label: "Self-correcting grammar mid-sentence" },
      { id: "gram_sentence_openers", label: "Varying sentence openers" },
    ],
  },
  {
    id: "pronunciation",
    label: "Pronunciation",
    short: "Pronunciation",
    description: "Clarity, rhythm, and sound accuracy.",
    colorClass:
      "border border-amber-500/60 bg-transparent text-amber-700 dark:border-amber-400/60 dark:text-amber-400",
    topics: [
      { id: "pron_word_stress", label: "Word stress patterns" },
      { id: "pron_sentence_stress", label: "Sentence stress & rhythm" },
      { id: "pron_intonation", label: "Intonation (statements vs questions)" },
      { id: "pron_connected_speech", label: "Connected speech (linking, elision)" },
      { id: "pron_sound_drills", label: "Individual sound drills (minimal pairs)" },
      { id: "pron_weak_forms", label: "Weak forms & the schwa sound" },
      { id: "pron_clarity", label: "Clarity & articulation" },
    ],
  },
  {
    id: "examStrategy",
    label: "Exam Parts & Strategy",
    short: "Strategy",
    description: "Practice built around the real 3-part exam format.",
    colorClass:
      "border border-rose-500/60 bg-transparent text-rose-700 dark:border-rose-400/60 dark:text-rose-400",
    topics: [
      { id: "exam_part1", label: "Part 1: Familiar topic Q&A" },
      { id: "exam_part2", label: "Part 2: Cue card / long turn" },
      { id: "exam_part3", label: "Part 3: Abstract discussion" },
      { id: "exam_tricky_questions", label: "Handling unfamiliar/tricky questions" },
      { id: "exam_time_management", label: "Time management under exam conditions" },
    ],
  },
];

// Three levels (there used to be a fourth, "Okay", between Needs work and Good). Level value = position + 1.
export const LEVEL_LABELS = ["Needs work", "Good", "Strong"] as const;
/** The level a topic starts at when it is picked: "Good". */
export const DEFAULT_LEVEL = 2;

/**
 * Maps a topic id to the user's current strength level (1..3, 1 = needs
 * work most). A topic id is only present here if the user has selected it
 * to be included in their plan — this doubles as both the "which topics do
 * I want" selection and the "how strong am I at each one" rating.
 */
export type Strengths = Record<string, number>;

/**
 * How long the user wants to spend on each selected topic when it comes up
 * in the plan, in minutes. User-editable per topic (previously the whole
 * day's minutesPerDay was wrongly stamped onto a single topic).
 */
export type TopicDurations = Record<string, number>;

export type PlanGoal = {
  targetBand: number; // e.g. 7.5
  durationDays: number; // total plan length
};

/** A single study session on a given weekday: a specific clock time and a
 * time budget. Multiple sessions can exist on the same day (e.g. a short
 * morning drill + a longer evening block), each with its own time. */
export type Session = {
  id: string;
  time: string; // 24h "HH:MM"
  minutesBudget: number;
};

export type DaySchedule = {
  // 0 = Monday ... 6 = Sunday, matching the M T W T F S S row in the UI
  day: number;
  sessions: Session[];
};

export type PlanSchedule = {
  // Only days the user has configured at least one session for are study
  // days. Rest days simply have no entry (or an entry with no sessions).
  days: DaySchedule[];
};

export type PlanBlock = {
  date: string; // ISO yyyy-mm-dd
  time: string; // "HH:MM" — the session this block was packed into
  sessionId: string;
  skillId: SkillId;
  topicId: string;
  topic: string;
  minutes: number; // this topic's own duration, not the whole session's
};

export type StudyPlan = {
  goal: PlanGoal;
  schedule: PlanSchedule;
  strengths: Strengths;
  topicDurations: TopicDurations;
  blocks: PlanBlock[];
  generatedAt: string;
  /** 3 = the current three strength levels. Absent on plans saved before "Okay" was removed (4 levels). */
  levelScale?: 3;
};

/**
 * A date's LOCAL calendar day as "yyyy-mm-dd".
 *
 * Never use `d.toISOString().slice(0, 10)` for this: it converts to UTC first, so local midnight lands on the
 * PREVIOUS day in every timezone ahead of UTC (Bangladesh, India, Europe, ...). Plans then got block dates that were
 * one day early while their weekday was computed locally, and the calendar's day panel looked up the wrong weekday
 * ("rest day" next to a day full of topics).
 */
export function toLocalIso(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
const toIso = toLocalIso;

/** The local midnight of a "yyyy-mm-dd" string (`new Date("yyyy-mm-dd")` alone would be UTC midnight). */
export function dateFromIso(iso: string): Date {
  return new Date(`${iso}T00:00:00`);
}

// JS Date.getDay() is 0=Sunday..6=Saturday; our UI uses 0=Monday..6=Sunday.
function mondayFirstDay(d: Date) {
  return (d.getDay() + 6) % 7;
}

export function findTopic(topicId: string): { area: SkillArea; topic: Topic } | null {
  for (const area of SKILL_AREAS) {
    const topic = area.topics.find((t) => t.id === topicId);
    if (topic) return { area, topic };
  }
  return null;
}

/** 0=Monday..6=Sunday weekday index for an ISO "yyyy-mm-dd" date string. */
export function weekdayOfIso(iso: string): number {
  return mondayFirstDay(new Date(`${iso}T00:00:00`));
}

/**
 * Repairs a plan saved by an older version, on every load:
 *  - dates: before the timezone fix above, block dates could be one day early (in timezones ahead of UTC), so a
 *    block's date no longer fell on the weekday its session belongs to. Each such block is moved to the nearest
 *    date that does;
 *  - levels: plans saved with the old four strength levels (1 Needs work, 2 Okay, 3 Good, 4 Strong) are moved to the
 *    three current ones (Okay and Good both become Good).
 * A current, correct plan comes back unchanged (same object), so this is safe to run every time.
 */
export function normalizePlanDates(input: StudyPlan): StudyPlan {
  let plan = input;
  if (plan.levelScale !== 3) {
    const strengths: Strengths = {};
    for (const [id, level] of Object.entries(plan.strengths ?? {})) strengths[id] = level <= 1 ? 1 : level <= 3 ? 2 : 3;
    plan = { ...plan, strengths, levelScale: 3 };
  }

  const weekdayOfSession = new Map<string, number>();
  for (const day of plan.schedule.days) for (const s of day.sessions) weekdayOfSession.set(s.id, day.day);

  let changed = false;
  const blocks = plan.blocks.map((b) => {
    const want = weekdayOfSession.get(b.sessionId);
    if (want == null || weekdayOfIso(b.date) === want) return b;
    for (const shift of [1, -1, 2, -2]) {
      const d = dateFromIso(b.date);
      d.setDate(d.getDate() + shift);
      const iso = toLocalIso(d);
      if (weekdayOfIso(iso) === want) {
        changed = true;
        return { ...b, date: iso };
      }
    }
    return b;
  });
  if (!changed) return plan;
  blocks.sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)));
  return { ...plan, blocks };
}

/** All sessions configured for a given weekday (0=Monday..6=Sunday), sorted
 * by time. Empty array if the user has no sessions on that day. */
export function sessionsForWeekday(schedule: PlanSchedule, weekday: number): Session[] {
  const day = schedule.days.find((d) => d.day === weekday);
  if (!day) return [];
  return [...day.sessions].sort((a, b) => a.time.localeCompare(b.time));
}

/** Selects every topic across every category at a given starting level. Used
 * as the wizard's default so a first-time user already sees a full, sensible
 * curriculum instead of an empty picker — they can then deselect anything
 * they don't want. */
export function allTopicsAtLevel(level = DEFAULT_LEVEL): Strengths {
  const strengths: Strengths = {};
  for (const area of SKILL_AREAS) {
    for (const topic of area.topics) strengths[topic.id] = level;
  }
  return strengths;
}

/** Gives every topic in the list a default duration (in minutes) so the
 * plan has something sensible to pack with before the user customizes any
 * individual topic's duration. */
export function defaultTopicDurations(topicIds: string[], minutes = 20): TopicDurations {
  const out: TopicDurations = {};
  for (const id of topicIds) out[id] = minutes;
  return out;
}

export function selectedTopicCount(strengths: Strengths) {
  return Object.keys(strengths).length;
}

export function makeSessionId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function totalWeeklyMinutes(schedule: PlanSchedule) {
  return schedule.days.reduce(
    (sum, d) => sum + d.sessions.reduce((s, ses) => s + ses.minutesBudget, 0),
    0
  );
}

export function totalWeeklySessions(schedule: PlanSchedule) {
  return schedule.days.reduce((sum, d) => sum + d.sessions.length, 0);
}

export const MIN_TOPIC_MINUTES = 5;

function durationOf(topicId: string, topicDurations: TopicDurations) {
  return Math.max(MIN_TOPIC_MINUTES, topicDurations[topicId] ?? 20);
}

/** Minutes already used by a session's blocks, sum of each block's own
 * duration (not the session's total budget). */
export function sessionUsedMinutes(blocks: PlanBlock[], sessionId: string): number {
  return blocks
    .filter((b) => b.sessionId === sessionId)
    .reduce((sum, b) => sum + b.minutes, 0);
}

/**
 * Applies a manual edit to a generated plan's blocks — used by the plan
 * view so a user can override which topic sits in which session on which
 * day, instead of only accepting the auto-generated rotation.
 *
 * - "update": change an existing block's topic and/or duration.
 * - "remove": drop a block entirely, freeing up its session's time.
 * - "add": insert a new block into a specific date+session, as long as it
 *   fits inside that session's remaining minute budget.
 * - "move": change which date+session an existing block belongs to.
 */
export type PlanEdit =
  | { kind: "update"; blockIndex: number; topicId: string; minutes: number }
  | { kind: "remove"; blockIndex: number }
  | { kind: "add"; date: string; sessionId: string; time: string; topicId: string; minutes: number }
  | { kind: "move"; blockIndex: number; date: string; sessionId: string; time: string };

export function applyPlanEdit(plan: StudyPlan, edit: PlanEdit): StudyPlan {
  const blocks = [...plan.blocks];

  if (edit.kind === "update") {
    const found = findTopic(edit.topicId);
    if (!found) return plan;
    const prev = blocks[edit.blockIndex];
    if (!prev) return plan;
    blocks[edit.blockIndex] = {
      ...prev,
      skillId: found.area.id,
      topicId: edit.topicId,
      topic: found.topic.label,
      minutes: Math.max(MIN_TOPIC_MINUTES, edit.minutes),
    };
  } else if (edit.kind === "remove") {
    blocks.splice(edit.blockIndex, 1);
  } else if (edit.kind === "add") {
    const found = findTopic(edit.topicId);
    if (!found) return plan;
    blocks.push({
      date: edit.date,
      time: edit.time,
      sessionId: edit.sessionId,
      skillId: found.area.id,
      topicId: edit.topicId,
      topic: found.topic.label,
      minutes: Math.max(MIN_TOPIC_MINUTES, edit.minutes),
    });
  } else if (edit.kind === "move") {
    const prev = blocks[edit.blockIndex];
    if (!prev) return plan;
    blocks[edit.blockIndex] = {
      ...prev,
      date: edit.date,
      sessionId: edit.sessionId,
      time: edit.time,
    };
  }

  blocks.sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)));

  return { ...plan, blocks };
}

/**
 * Builds a weighted rotation of topic ids from strength levels — weaker
 * topics (lower level) appear more times, so they come up more often
 * wherever the rotation is packed into session time.
 */
export function buildWeightedRotation(strengths: Strengths): string[] {
  // Interleave the skill areas (1st topic of each area, then the 2nd of each, ...) instead
  // of listing every Fluency topic first. Otherwise the first days of the week would be
  // 100% one skill and the rest never reached.
  const picked = new Set(Object.keys(strengths).filter((id) => findTopic(id)));
  const perArea = SKILL_AREAS.map((area) => area.topics.map((t) => t.id).filter((id) => picked.has(id)));
  const selectedTopicIds: string[] = [];
  for (let i = 0; perArea.some((ids) => i < ids.length); i++) {
    for (const ids of perArea) if (i < ids.length) selectedTopicIds.push(ids[i]);
  }
  const weight = (level: number) => 4 - level; // level 1 (needs work) -> 3 slots, level 3 (strong) -> 1

  const rotation: string[] = [];
  if (selectedTopicIds.length > 0) {
    const maxWeight = Math.max(...selectedTopicIds.map((id) => weight(strengths[id] ?? DEFAULT_LEVEL)));
    for (let round = 0; round < maxWeight; round++) {
      for (const id of selectedTopicIds) {
        if (weight(strengths[id] ?? DEFAULT_LEVEL) > round) rotation.push(id);
      }
    }
  }
  return rotation;
}

/** One session slot's assignment inside a single recurring week — a
 * weekday + session, not a calendar date, so it repeats every week of the
 * plan. */
export type TemplateBlock = {
  day: number; // 0 = Monday ... 6 = Sunday
  sessionId: string;
  time: string;
  skillId: SkillId;
  topicId: string;
  topic: string;
  minutes: number;
};

export type WeeklyTemplate = {
  blocks: TemplateBlock[];
};

/**
 * Builds one week's worth of topic placements — the same weighted rotation
 * used by the old day-by-day generator, but packed once across a single
 * week's sessions (ordered by day, then time) instead of continuing on
 * indefinitely across the whole plan. This is what the curriculum step
 * shows and lets the user rearrange directly: which topic sits in which
 * session, on which day of the week. The resulting week then repeats for
 * the length of the plan (see expandTemplateToPlan).
 */
export function generateWeeklyTemplate(
  schedule: PlanSchedule,
  strengths: Strengths,
  topicDurations: TopicDurations
): WeeklyTemplate {
  const rotation = buildWeightedRotation(strengths);
  const blocks: TemplateBlock[] = [];
  if (rotation.length === 0) return { blocks };

  const orderedDays = [...schedule.days]
    .filter((d) => d.sessions.length > 0)
    .sort((a, b) => a.day - b.day);

  let rotationIndex = 0;
  for (const day of orderedDays) {
    const orderedSessions = [...day.sessions].sort((a, b) => a.time.localeCompare(b.time));
    for (const session of orderedSessions) {
      let remaining = session.minutesBudget;
      let attemptsSinceProgress = 0;

      while (remaining > 0 && attemptsSinceProgress < rotation.length) {
        const topicId = rotation[rotationIndex % rotation.length];
        const dur = durationOf(topicId, topicDurations);
        rotationIndex++;

        if (dur <= remaining) {
          const found = findTopic(topicId)!;
          blocks.push({
            day: day.day,
            sessionId: session.id,
            time: session.time,
            skillId: found.area.id,
            topicId,
            topic: found.topic.label,
            minutes: dur,
          });
          remaining -= dur;
          attemptsSinceProgress = 0;
        } else {
          attemptsSinceProgress++;
        }
      }
    }
  }

  return { blocks };
}

/** Minutes already used inside a template session, sum of each block's own
 * duration (not the session's total budget). */
export function templateSessionUsedMinutes(blocks: TemplateBlock[], sessionId: string): number {
  return blocks.filter((b) => b.sessionId === sessionId).reduce((sum, b) => sum + b.minutes, 0);
}

/**
 * Manual edit to a weekly template — this is what the curriculum step's
 * builder applies so the user decides exactly which topic goes in which
 * session, on which day, instead of only accepting the auto-generated fill.
 */
export type TemplateEdit =
  | { kind: "update"; blockIndex: number; topicId: string; minutes: number }
  | { kind: "remove"; blockIndex: number }
  | { kind: "add"; day: number; sessionId: string; time: string; topicId: string; minutes: number };

export function applyTemplateEdit(template: WeeklyTemplate, edit: TemplateEdit): WeeklyTemplate {
  const blocks = [...template.blocks];

  if (edit.kind === "update") {
    const found = findTopic(edit.topicId);
    const prev = blocks[edit.blockIndex];
    if (!found || !prev) return template;
    blocks[edit.blockIndex] = {
      ...prev,
      skillId: found.area.id,
      topicId: edit.topicId,
      topic: found.topic.label,
      minutes: Math.max(MIN_TOPIC_MINUTES, edit.minutes),
    };
  } else if (edit.kind === "remove") {
    blocks.splice(edit.blockIndex, 1);
  } else if (edit.kind === "add") {
    const found = findTopic(edit.topicId);
    if (!found) return template;
    blocks.push({
      day: edit.day,
      sessionId: edit.sessionId,
      time: edit.time,
      skillId: found.area.id,
      topicId: edit.topicId,
      topic: found.topic.label,
      minutes: Math.max(MIN_TOPIC_MINUTES, edit.minutes),
    });
  }

  return { blocks };
}

/**
 * Expands a (possibly hand-edited) weekly template into the full dated
 * plan: every date in the plan's duration gets that date's weekday's
 * template blocks, stamped with its real calendar date.
 */
export function expandTemplateToPlan(
  template: WeeklyTemplate,
  goal: PlanGoal,
  schedule: PlanSchedule,
  strengths: Strengths,
  topicDurations: TopicDurations,
  startDate: Date = new Date()
): StudyPlan {
  const start = new Date(startDate);
  start.setHours(0, 0, 0, 0);

  const blocksByWeekday = new Map<number, TemplateBlock[]>();
  for (const b of template.blocks) {
    if (!blocksByWeekday.has(b.day)) blocksByWeekday.set(b.day, []);
    blocksByWeekday.get(b.day)!.push(b);
  }

  const blocks: PlanBlock[] = [];
  for (let i = 0; i < goal.durationDays; i++) {
    const date = new Date(start);
    date.setDate(start.getDate() + i);
    const dow = mondayFirstDay(date);
    const dayBlocks = blocksByWeekday.get(dow);
    if (!dayBlocks) continue;
    for (const b of dayBlocks) {
      blocks.push({
        date: toIso(date),
        time: b.time,
        sessionId: b.sessionId,
        skillId: b.skillId,
        topicId: b.topicId,
        topic: b.topic,
        minutes: b.minutes,
      });
    }
  }

  blocks.sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)));

  return {
    goal,
    schedule,
    strengths,
    topicDurations,
    blocks,
    generatedAt: new Date().toISOString(),
    levelScale: 3,
  };
}
