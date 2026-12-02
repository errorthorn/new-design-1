"use client";

// Study Planner in 3 pages (one route, three steps):
//   1. Goal & days     - target band, plan length, which weekdays to study
//   2. Topics          - which topics to practise, how strong you are at each, how long each takes.
//                        This comes BEFORE the week on purpose: "Auto-fill my week" is built from it.
//   3. Your week       - sessions (time + length) with topics inside, each with its own minutes,
//                        then "Create my plan". Links back to page 2 from here.
//
// All plan logic lives in lib/study-planner/generate.ts (weekly template, auto-fill, expansion to dated
// blocks); this file is presentation + the small handlers that keep the schedule (sessions) and the
// template (topics inside sessions) consistent with each other. Shared look: ./ui.tsx.

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Clock, Info, Plus, Sparkles, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { StrengthsStep } from "@/components/dashboard/study-planner/strengths-step";
import { skillOf } from "@/components/dashboard/study-planner/session-editor";
import {
  BTN_ACCENT,
  BTN_GHOST,
  BTN_PRIMARY,
  CARD,
  CARD_MUTED,
  FIELD,
  LABEL,
  MinuteStepper,
  Panel,
  SLIDER,
  SkillBadge,
} from "@/components/dashboard/study-planner/ui";
import {
  MIN_TOPIC_MINUTES,
  SKILL_AREAS,
  applyTemplateEdit,
  expandTemplateToPlan,
  generateWeeklyTemplate,
  makeSessionId,
  type PlanGoal,
  type PlanSchedule,
  type Session,
  type SkillId,
  type StudyPlan,
  type Strengths,
  type TemplateBlock,
  type TemplateEdit,
  type TopicDurations,
  type WeeklyTemplate,
} from "@/lib/study-planner/generate";

/** Sessions (when + how long) and the topics placed inside them, kept together. */
export type Week = { schedule: PlanSchedule; template: WeeklyTemplate };

type PlannerStep = 1 | 2 | 3;
const STEPS: { id: PlannerStep; label: string; hint: string }[] = [
  { id: 1, label: "Goal & days", hint: "Band, length, weekdays" },
  { id: 2, label: "Topics", hint: "What to practise" },
  { id: 3, label: "Your week", hint: "Times and minutes" },
];

const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_QUICK_PICKS: { label: string; days: number[] }[] = [
  { label: "Weekdays", days: [0, 1, 2, 3, 4] },
  { label: "Every day", days: [0, 1, 2, 3, 4, 5, 6] },
  { label: "Weekends", days: [5, 6] },
];

const PRESETS = [
  { label: "2 weeks", days: 14 },
  { label: "1 month", days: 30 },
  { label: "6 weeks", days: 42 },
  { label: "3 months", days: 90 },
];

// Solid colours for the "week balance" bar and the small dots (these are fills, not badges).
const BAR_COLOR: Record<SkillId, string> = {
  fluency: "bg-leaf-500",
  lexical: "bg-sky-500",
  grammar: "bg-purple-500",
  pronunciation: "bg-amber-500",
  examStrategy: "bg-rose-500",
};

function formatMinutes(mins: number) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** Topics for ONE new session. Prefers topics the week doesn't use yet, so each new
 *  day/session brings variety instead of repeating Monday's list. */
function fillSessionBlocks(
  day: number,
  session: Session,
  template: WeeklyTemplate,
  strengths: Strengths,
  durations: TopicDurations
): TemplateBlock[] {
  const usedIds = new Set(template.blocks.map((b) => b.topicId));
  const unused = Object.fromEntries(Object.entries(strengths).filter(([id]) => !usedIds.has(id)));
  const pool = Object.keys(unused).length >= 3 ? unused : strengths;
  return generateWeeklyTemplate({ days: [{ day, sessions: [session] }] }, pool, durations).blocks;
}

export function PlannerBoard({
  goal,
  onGoalChange,
  week,
  onWeekChange,
  strengths,
  onStrengthsChange,
  topicDurations,
  onDurationsChange,
  membershipDaysLeft,
  onGenerate,
}: {
  goal: PlanGoal;
  onGoalChange: (goal: PlanGoal) => void;
  week: Week;
  onWeekChange: (week: Week) => void;
  strengths: Strengths;
  onStrengthsChange: (strengths: Strengths) => void;
  topicDurations: TopicDurations;
  onDurationsChange: (durations: TopicDurations) => void;
  membershipDaysLeft: number | null;
  onGenerate: (plan: StudyPlan) => void;
}) {
  const { schedule, template } = week;
  const [step, setStep] = useState<PlannerStep>(1);
  // Topic choices (page 2) changed since the week was last auto-filled / the week was edited by hand (page 3).
  // Together they decide whether moving on re-fills the week automatically or leaves the student's edits alone.
  const [prefsDirty, setPrefsDirty] = useState(false);
  const [weekTouched, setWeekTouched] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    topRef.current?.scrollIntoView({ block: "start" });
  }, [step]);

  function changeStrengths(next: Strengths) {
    setPrefsDirty(true);
    onStrengthsChange(next);
  }
  function changeDurations(next: TopicDurations) {
    setPrefsDirty(true);
    onDurationsChange(next);
  }

  const activeDays = useMemo(
    () => schedule.days.filter((d) => d.sessions.length > 0).sort((a, b) => a.day - b.day),
    [schedule]
  );
  const activeDaySet = new Set(activeDays.map((d) => d.day));
  const indexedBlocks = useMemo(() => template.blocks.map((block, index) => ({ block, index })), [template]);

  // ---- summary numbers -------------------------------------------------------
  const weekMinutes = template.blocks.reduce((s, b) => s + b.minutes, 0);
  const topicCount = new Set(template.blocks.map((b) => b.topicId)).size;
  const sessionCount = activeDays.reduce((s, d) => s + d.sessions.length, 0);
  const planPreview = useMemo(
    () => expandTemplateToPlan(template, goal, schedule, strengths, topicDurations),
    [template, goal, schedule, strengths, topicDurations]
  );
  const planMinutes = planPreview.blocks.reduce((s, b) => s + b.minutes, 0);

  // ---- week mutations (schedule + template always change together) ----------
  function setWeek(nextSchedule: PlanSchedule, nextTemplate: WeeklyTemplate) {
    onWeekChange({ schedule: nextSchedule, template: nextTemplate });
  }

  /** Makes exactly `target` the study days: keeps the sessions of days that stay, drops the others, and gives each
   *  new day one evening session filled with topics the week doesn't use yet. */
  function setDaySet(target: number[]) {
    const wanted = new Set(target);
    const days = schedule.days.filter((d) => wanted.has(d.day));
    let blocks = template.blocks.filter((b) => wanted.has(b.day));
    for (const idx of [...wanted].sort((a, b) => a - b)) {
      if (days.some((d) => d.day === idx)) continue;
      const session: Session = { id: makeSessionId(), time: "18:00", minutesBudget: 45 };
      blocks = [...blocks, ...fillSessionBlocks(idx, session, { blocks }, strengths, topicDurations)];
      days.push({ day: idx, sessions: [session] });
    }
    setWeek({ ...schedule, days: [...days].sort((a, b) => a.day - b.day) }, { blocks });
  }

  function toggleDay(idx: number) {
    const current = activeDays.map((d) => d.day);
    setDaySet(activeDaySet.has(idx) ? current.filter((d) => d !== idx) : [...current, idx]);
  }

  function addSession(idx: number) {
    setWeekTouched(true);
    const day = schedule.days.find((d) => d.day === idx);
    if (!day) return;
    const taken = new Set(day.sessions.map((s) => s.time));
    const time = ["18:00", "08:00", "13:00", "21:00", "06:30"].find((t) => !taken.has(t)) ?? "12:00";
    const session: Session = { id: makeSessionId(), time, minutesBudget: 30 };
    const blocks = fillSessionBlocks(idx, session, template, strengths, topicDurations);
    setWeek(
      { ...schedule, days: schedule.days.map((d) => (d.day === idx ? { ...d, sessions: [...d.sessions, session] } : d)) },
      { blocks: [...template.blocks, ...blocks] }
    );
  }

  function updateSession(idx: number, sessionId: string, patch: Partial<Session>) {
    setWeekTouched(true);
    const nextSchedule = {
      ...schedule,
      days: schedule.days.map((d) =>
        d.day === idx ? { ...d, sessions: d.sessions.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)) } : d
      ),
    };
    // Template blocks remember their session's clock time, so keep that in sync.
    const nextTemplate =
      patch.time != null
        ? { blocks: template.blocks.map((b) => (b.sessionId === sessionId ? { ...b, time: patch.time! } : b)) }
        : template;
    setWeek(nextSchedule, nextTemplate);
  }

  function removeSession(idx: number, sessionId: string) {
    setWeekTouched(true);
    setWeek(
      {
        ...schedule,
        days: schedule.days.map((d) => (d.day === idx ? { ...d, sessions: d.sessions.filter((s) => s.id !== sessionId) } : d)),
      },
      { blocks: template.blocks.filter((b) => b.sessionId !== sessionId) }
    );
  }

  function applyEdit(edit: TemplateEdit) {
    setWeekTouched(true);
    setWeek(schedule, applyTemplateEdit(template, edit));
  }

  function autoFillWeek() {
    setWeek(schedule, generateWeeklyTemplate(schedule, strengths, topicDurations));
    setPrefsDirty(false);
    setWeekTouched(false);
  }

  const canAutoFill = activeDays.length > 0 && Object.keys(strengths).length > 0;
  const canCreate = template.blocks.length > 0;
  const topicsPicked = Object.keys(strengths).length;

  // Page 1 -> 2 needs at least one study day; page 2 -> 3 needs at least one topic (auto-fill builds from them).
  const canLeave: Record<PlannerStep, boolean> = { 1: activeDays.length > 0, 2: topicsPicked > 0, 3: true };
  const canVisit = (target: PlannerStep) =>
    target <= step || ((target < 2 || canLeave[1]) && (target < 3 || canLeave[2]));

  function goTo(target: PlannerStep) {
    if (target === step || !canVisit(target)) return;
    // Leaving the topics page with changed choices: if the week was never edited by hand, rebuild it from them right
    // away, so what the student just chose is what they see. A hand-edited week is left alone (page 3 then offers an
    // explicit "Rebuild" instead of overwriting their work).
    if (step === 2 && target === 3 && prefsDirty && !weekTouched) autoFillWeek();
    setStep(target);
  }

  /* ------------------------------------------------------------------ stepper */
  const stepper = (
    <nav aria-label="Planner steps" className="flex items-center">
      {STEPS.map((st, i) => {
        const active = st.id === step;
        const done = st.id < step;
        return (
          <Fragment key={st.id}>
            <button
              type="button"
              disabled={!canVisit(st.id)}
              aria-current={active ? "step" : undefined}
              onClick={() => goTo(st.id)}
              className="group flex items-center gap-2.5 text-left disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span
                className={cn(
                  "grid h-8 w-8 shrink-0 place-items-center rounded-full border font-body text-sm font-semibold transition-colors",
                  active
                    ? "border-leaf-600 bg-leaf-600 text-white"
                    : done
                      ? "border-leaf-600 text-leaf-700 dark:border-leaf-500 dark:text-leaf-500"
                      : "border-leaf-100 text-ink-soft group-enabled:group-hover:border-leaf-600/50 dark:border-night-border dark:text-cream/50"
                )}
              >
                {done ? <Check size={15} strokeWidth={2.5} /> : st.id}
              </span>
              <span className={cn("min-w-0", !active && "hidden sm:block")}>
                <span className={cn("block font-body text-sm font-semibold", !active && "text-ink-soft dark:text-cream/60")}>
                  {st.label}
                </span>
                <span className="hidden font-body text-[11px] text-ink-soft/70 dark:text-cream/40 md:block">{st.hint}</span>
              </span>
            </button>
            {i < STEPS.length - 1 && (
              <span
                aria-hidden
                className={cn("mx-3 h-px min-w-[16px] flex-1", st.id < step ? "bg-leaf-600/60" : "bg-leaf-100 dark:bg-night-border")}
              />
            )}
          </Fragment>
        );
      })}
    </nav>
  );

  return (
    <div ref={topRef} className="mx-auto max-w-3xl scroll-mt-4 space-y-5 pb-6">
      {/* ---------------------------------------------------------------- header */}
      <header className="space-y-5">
        <div>
          <p className={cn(LABEL, "text-leaf-700 dark:text-leaf-500")}>Study Planner</p>
          <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight md:text-4xl">Design your study week</h1>
          <p className="mt-2 max-w-xl font-body text-sm text-ink-soft dark:text-cream/60">
            Set your goal and study days, choose what to practise, then shape your week. Your week repeats until your
            plan ends.
          </p>
        </div>
        {stepper}
      </header>

      {/* ------------------------------------------------- page 1: goal & days */}
      {step === 1 && (
        <>
          <GoalFields goal={goal} onChange={onGoalChange} membershipDaysLeft={membershipDaysLeft} />

          <Panel
            title="Study days"
            hint="Tap a day to study on it. Each study day starts with one session you can change later."
            action={
              <div className="flex flex-wrap gap-2">
                {DAY_QUICK_PICKS.map((pick) => (
                  <button key={pick.label} type="button" onClick={() => setDaySet(pick.days)} className={BTN_GHOST}>
                    {pick.label}
                  </button>
                ))}
              </div>
            }
          >
            <div className="grid grid-cols-7 gap-1.5 sm:gap-2">
              {DAY_SHORT.map((label, idx) => {
                const active = activeDaySet.has(idx);
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={active}
                    aria-label={DAY_NAMES[idx]}
                    onClick={() => toggleDay(idx)}
                    className={cn(
                      "flex h-[52px] flex-col items-center justify-center gap-0.5 rounded-lg border transition-colors",
                      active
                        ? "border-leaf-600 bg-leaf-500/10 text-leaf-700 dark:border-leaf-500 dark:text-leaf-500"
                        : "border-leaf-100 text-ink-soft hover:border-leaf-600/40 hover:text-ink dark:border-night-border dark:text-cream/50 dark:hover:text-cream"
                    )}
                  >
                    <span className="font-body text-sm font-semibold leading-none">{label}</span>
                    <span className="font-body text-[9px] font-semibold uppercase leading-none tracking-wider opacity-70">
                      {active ? "Study" : "Rest"}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="mt-3 font-body text-xs text-ink-soft dark:text-cream/50">
              {activeDays.length === 0
                ? "Pick at least one study day to continue."
                : `${activeDays.length} study day${activeDays.length === 1 ? "" : "s"} a week · ${7 - activeDays.length} rest day${7 - activeDays.length === 1 ? "" : "s"}`}
            </p>
          </Panel>
        </>
      )}

      {/* ------------------------------------------------------- page 2: topics */}
      {step === 2 && (
        <Panel
          title="Topics to practise"
          hint="Choose which topics your plan may use, how strong you are at each, and how long each takes."
          action={
            <span className="font-body text-xs font-semibold text-leaf-700 dark:text-leaf-500">
              {topicsPicked} selected
            </span>
          }
        >
          <p className={cn(CARD_MUTED, "mb-4 flex items-start gap-2 px-3.5 py-2.5 font-body text-xs text-ink-soft dark:text-cream/60")}>
            <Info size={14} className="mt-0.5 shrink-0 text-leaf-700 dark:text-leaf-500" />
            Your week on the next page is built from these choices, and topics you rate weaker come up more often. You can
            still add or change any topic by hand there.
          </p>
          <StrengthsStep
            embedded
            strengths={strengths}
            onChange={changeStrengths}
            topicDurations={topicDurations}
            onDurationsChange={changeDurations}
          />
        </Panel>
      )}

      {/* --------------------------------------------------------- page 3: week */}
      {step === 3 && (
        <Panel
          title="Your week"
          hint="Each session has a start time and a length. Fill it with topics and set the minutes for each one."
        >
          <p className="mb-4 flex flex-wrap items-center gap-x-1.5 gap-y-1 font-body text-xs text-ink-soft dark:text-cream/60">
            <Info size={13} className="shrink-0 text-leaf-700 dark:text-leaf-500" />
            Auto-fill uses the topics, strengths and lengths you chose.
            <button
              type="button"
              onClick={() => goTo(2)}
              className="font-semibold text-leaf-700 underline underline-offset-2 hover:text-leaf-600 dark:text-leaf-500"
            >
              Change them
            </button>
          </p>

          {prefsDirty && weekTouched && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/50 px-3.5 py-2.5 font-body text-xs text-amber-800 dark:border-amber-400/40 dark:text-amber-300">
              <span>You changed your topic choices after editing your week, so your week was kept as it is.</span>
              <button type="button" onClick={autoFillWeek} disabled={!canAutoFill} className={BTN_ACCENT}>
                <Sparkles size={13} />
                Rebuild my week with the new choices
              </button>
            </div>
          )}

          {template.blocks.length > 0 && <BalanceBar blocks={template.blocks} />}

          {activeDays.length === 0 ? (
            <p className="rounded-lg border border-dashed border-leaf-300 px-4 py-6 text-center font-body text-sm text-ink-soft dark:border-night-border dark:text-cream/60">
              Pick at least one study day on the first page to build your week.
            </p>
          ) : (
            <div className={cn("space-y-4", template.blocks.length > 0 && "mt-5")}>
              {activeDays.map((day) => {
                const dayBlocks = template.blocks.filter((b) => b.day === day.day);
                const dayMinutes = dayBlocks.reduce((s, b) => s + b.minutes, 0);
                const sessions = [...day.sessions].sort((a, b) => a.time.localeCompare(b.time));
                return (
                  <div key={day.day} className="overflow-hidden rounded-xl border border-leaf-100 dark:border-night-border">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-leaf-100 bg-leaf-50/60 px-4 py-2.5 dark:border-night-border dark:bg-night">
                      <div className="flex items-baseline gap-3">
                        <h3 className="font-display text-base font-semibold">{DAY_NAMES[day.day]}</h3>
                        <span className="font-body text-xs text-ink-soft dark:text-cream/50">
                          {sessions.length} session{sessions.length === 1 ? "" : "s"} · {formatMinutes(dayMinutes)} planned
                        </span>
                      </div>
                      <button type="button" onClick={() => addSession(day.day)} className={BTN_GHOST}>
                        <Plus size={13} /> Add session
                      </button>
                    </div>

                    <div className="divide-y divide-leaf-100 dark:divide-night-border">
                      {sessions.map((session) => (
                        <SessionPanel
                          key={session.id}
                          session={session}
                          items={indexedBlocks.filter((ib) => ib.block.sessionId === session.id)}
                          topicDurations={topicDurations}
                          canRemove={sessions.length > 1}
                          onChangeSession={(patch) => updateSession(day.day, session.id, patch)}
                          onRemoveSession={() => removeSession(day.day, session.id)}
                          onEdit={applyEdit}
                          onAddTopic={(topicId, minutes) =>
                            applyEdit({ kind: "add", day: day.day, sessionId: session.id, time: session.time, topicId, minutes })
                          }
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      )}

      {/* ---------------------------------------------------------- bottom bar */}
      <div className="sticky bottom-4 z-10">
        <div className={cn(CARD, "flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3 shadow-lg")}>
          {step === 3 ? (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              <Stat value={String(activeDays.length)} label={activeDays.length === 1 ? "day / week" : "days / week"} />
              <Stat value={formatMinutes(weekMinutes)} label="per week" />
              <Stat value={String(topicCount)} label={topicCount === 1 ? "topic" : "topics"} />
              <Stat value={`~${Math.round(planMinutes / 60)}h`} label={`over ${goal.durationDays} days`} />
            </div>
          ) : (
            <p className="font-body text-xs text-ink-soft dark:text-cream/60">
              {step === 1
                ? activeDays.length > 0
                  ? `Step 1 of 3 · ${activeDays.length} study day${activeDays.length === 1 ? "" : "s"} chosen`
                  : "Step 1 of 3 · pick at least one study day to continue"
                : topicsPicked > 0
                  ? `Step 2 of 3 · ${topicsPicked} topic${topicsPicked === 1 ? "" : "s"} selected`
                  : "Step 2 of 3 · select at least one topic to continue"}
            </p>
          )}

          <div className="ml-auto flex items-center gap-2">
            {step > 1 && (
              <button type="button" onClick={() => goTo((step - 1) as PlannerStep)} className={cn(BTN_GHOST, "h-10 px-4")}>
                <ArrowLeft size={14} /> Back
              </button>
            )}
            {step < 3 ? (
              <button type="button" disabled={!canLeave[step]} onClick={() => goTo((step + 1) as PlannerStep)} className={BTN_PRIMARY}>
                {step === 1 ? "Next: Topics" : "Next: Your week"}
                <ArrowRight size={15} />
              </button>
            ) : (
              <button
                type="button"
                disabled={!canCreate}
                onClick={() => onGenerate(planPreview)}
                title={canCreate ? undefined : "Add at least one topic to a session first"}
                className={BTN_PRIMARY}
              >
                <Sparkles size={15} />
                Create my plan
              </button>
            )}
          </div>
        </div>
        {step === 3 && sessionCount > 0 && !canCreate && (
          <p className="mt-2 text-center font-body text-xs text-ink-soft dark:text-cream/50">
            Your sessions are empty — add topics to your sessions.
          </p>
        )}
      </div>
    </div>
  );
}

/* ================================================================== pieces */

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="font-display text-base font-semibold text-leaf-700 dark:text-leaf-500">{value}</span>
      <span className="font-body text-xs text-ink-soft dark:text-cream/50">{label}</span>
    </div>
  );
}

/** Page 1, top: two side-by-side cards — the band you are aiming for, and how long the plan runs. */
function GoalFields({
  goal,
  onChange,
  membershipDaysLeft,
}: {
  goal: PlanGoal;
  onChange: (goal: PlanGoal) => void;
  membershipDaysLeft: number | null;
}) {
  const cap = membershipDaysLeft && membershipDaysLeft > 0 ? membershipDaysLeft : null;
  const maxSlider = Math.max(7, cap ?? 120);
  const presets = PRESETS.filter((p) => !cap || p.days <= cap);
  const showMembershipOption = cap !== null && !presets.some((p) => p.days === cap);

  const segment = (active: boolean) =>
    cn(
      "h-9 rounded-lg border px-3 font-body text-sm font-medium transition-colors",
      active
        ? "border-leaf-600 bg-leaf-500/10 text-leaf-700 dark:border-leaf-500 dark:text-leaf-500"
        : "border-leaf-100 text-ink-soft hover:border-leaf-600/40 dark:border-night-border dark:text-cream/70"
    );

  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Panel title="Target band" hint="The IELTS speaking band you are aiming for.">
        <div className="flex items-baseline gap-2">
          <span className="font-display text-5xl font-semibold leading-none text-leaf-700 dark:text-leaf-500">
            {goal.targetBand.toFixed(1)}
          </span>
          <span className="font-body text-sm text-ink-soft/70 dark:text-cream/50">/ 9.0</span>
        </div>
        <input
          type="range"
          min={4}
          max={9}
          step={0.5}
          value={goal.targetBand}
          onChange={(e) => onChange({ ...goal, targetBand: parseFloat(e.target.value) })}
          aria-label="Target band score"
          className={cn(SLIDER, "mt-5")}
        />
        <div className="mt-1.5 flex justify-between font-body text-[11px] text-ink-soft/60 dark:text-cream/40">
          <span>4.0</span>
          <span>9.0</span>
        </div>
      </Panel>

      <Panel title="Plan length" hint="How long your plan runs.">
        <div className="grid grid-cols-2 gap-2">
          {presets.map((p) => (
            <button
              key={p.days}
              type="button"
              aria-pressed={goal.durationDays === p.days}
              onClick={() => onChange({ ...goal, durationDays: p.days })}
              className={segment(goal.durationDays === p.days)}
            >
              {p.label}
            </button>
          ))}
          {showMembershipOption && (
            <button
              type="button"
              aria-pressed={goal.durationDays === cap}
              onClick={() => onChange({ ...goal, durationDays: cap! })}
              className={cn(segment(goal.durationDays === cap), "col-span-2")}
            >
              Until membership ends ({cap}d)
            </button>
          )}
        </div>
        <div className="mt-4 flex items-center justify-between font-body text-sm">
          <span className="text-ink-soft dark:text-cream/60">Custom length</span>
          <span className="font-semibold tabular-nums">{goal.durationDays} days</span>
        </div>
        <input
          type="range"
          min={7}
          max={maxSlider}
          step={1}
          value={Math.min(goal.durationDays, maxSlider)}
          onChange={(e) => onChange({ ...goal, durationDays: parseInt(e.target.value, 10) })}
          aria-label="Plan length in days"
          className={cn(SLIDER, "mt-2.5")}
        />
        <p className="mt-3 flex items-start gap-2 font-body text-xs text-ink-soft/80 dark:text-cream/50">
          <Info size={13} className="mt-0.5 shrink-0 text-leaf-700 dark:text-leaf-500" />
          {cap
            ? `Your membership has ${cap} day${cap === 1 ? "" : "s"} left, so the plan can't run longer than that.`
            : "No active membership found, so any length works. It will sync once a membership is active."}
        </p>
      </Panel>
    </div>
  );
}

function BalanceBar({ blocks }: { blocks: TemplateBlock[] }) {
  const totals = SKILL_AREAS.map((area) => ({
    area,
    mins: blocks.filter((b) => b.skillId === area.id).reduce((s, b) => s + b.minutes, 0),
  })).filter((t) => t.mins > 0);
  const sum = totals.reduce((s, t) => s + t.mins, 0);
  if (sum === 0) return null;

  return (
    <div className={cn(CARD_MUTED, "px-4 py-3")}>
      <p className={LABEL}>Week balance</p>
      <div className="mt-2 flex h-2 gap-0.5 overflow-hidden rounded-pill">
        {totals.map((t) => (
          <div
            key={t.area.id}
            className={BAR_COLOR[t.area.id]}
            style={{ width: `${(t.mins / sum) * 100}%` }}
            title={`${t.area.label}: ${formatMinutes(t.mins)}`}
          />
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
        {totals.map((t) => (
          <span key={t.area.id} className="inline-flex items-center gap-1.5 font-body text-xs text-ink-soft dark:text-cream/60">
            <span className={cn("h-2 w-2 rounded-full", BAR_COLOR[t.area.id])} />
            {t.area.short} {Math.round((t.mins / sum) * 100)}%
          </span>
        ))}
      </div>
    </div>
  );
}

type IndexedBlock = { block: TemplateBlock; index: number };

function SessionPanel({
  session,
  items,
  topicDurations,
  canRemove,
  onChangeSession,
  onRemoveSession,
  onEdit,
  onAddTopic,
}: {
  session: Session;
  items: IndexedBlock[];
  topicDurations: TopicDurations;
  canRemove: boolean;
  onChangeSession: (patch: Partial<Session>) => void;
  onRemoveSession: () => void;
  onEdit: (edit: TemplateEdit) => void;
  onAddTopic: (topicId: string, minutes: number) => void;
}) {
  const [adding, setAdding] = useState(false);
  const used = items.reduce((s, ib) => s + ib.block.minutes, 0);
  const remaining = session.minutesBudget - used;
  const over = remaining < 0;
  const full = remaining === 0;
  const pct = Math.min(100, (used / Math.max(1, session.minutesBudget)) * 100);
  const canFit = remaining >= MIN_TOPIC_MINUTES;

  return (
    <div className="px-4 py-4">
      {/* when + how long */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex items-center gap-2.5">
          <Clock size={14} className="text-leaf-700 dark:text-leaf-500" />
          <span className={LABEL}>Starts</span>
          <input
            type="time"
            value={session.time}
            onChange={(e) => e.target.value && onChangeSession({ time: e.target.value })}
            aria-label="Session start time"
            className={FIELD}
          />
        </label>
        <div className="flex min-w-[220px] flex-1 items-center gap-3">
          <span className={LABEL}>Length</span>
          <input
            type="range"
            min={10}
            max={180}
            step={5}
            value={session.minutesBudget}
            onChange={(e) => onChangeSession({ minutesBudget: parseInt(e.target.value, 10) })}
            aria-label="Session length in minutes"
            className={cn(SLIDER, "flex-1")}
          />
          <span className="w-14 text-right font-body text-sm font-semibold tabular-nums">{formatMinutes(session.minutesBudget)}</span>
        </div>
        {canRemove && (
          <button
            type="button"
            onClick={onRemoveSession}
            aria-label="Remove session"
            className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-ink-soft/60 transition-colors hover:bg-rose-500/10 hover:text-rose-600 dark:text-cream/40"
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>

      {/* used / free */}
      <div className="mt-3.5">
        <div className="h-1 overflow-hidden rounded-pill bg-leaf-100 dark:bg-night-border">
          <div className={cn("h-full rounded-pill transition-all", over ? "bg-rose-500" : "bg-leaf-500")} style={{ width: `${pct}%` }} />
        </div>
        <p className={cn("mt-1.5 font-body text-xs", over ? "font-medium text-rose-600" : "text-ink-soft dark:text-cream/50")}>
          {over
            ? `Over by ${-remaining} min. Shorten a topic or make the session longer.`
            : full
              ? `${used} of ${session.minutesBudget} min planned · session is full`
              : `${used} of ${session.minutesBudget} min planned · ${remaining} min free`}
        </p>
      </div>

      {/* topics */}
      {items.length === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-leaf-300 px-3 py-3 font-body text-xs text-ink-soft dark:border-night-border dark:text-cream/60">
          No topics yet. Add one below.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-leaf-100 rounded-lg border border-leaf-100 dark:divide-night-border dark:border-night-border">
          {items.map(({ block, index }) => (
            <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
              <SkillBadge area={skillOf(block.skillId)} className="w-[88px] justify-center" />
              <span className="min-w-0 flex-1 basis-44 font-body text-sm">{block.topic}</span>
              <MinuteStepper
                label={`${block.minutes} min`}
                ariaMinus="5 minutes less"
                ariaPlus="5 minutes more"
                minusDisabled={block.minutes < MIN_TOPIC_MINUTES + 5}
                plusDisabled={remaining < 5}
                onMinus={() => onEdit({ kind: "update", blockIndex: index, topicId: block.topicId, minutes: block.minutes - 5 })}
                onPlus={() => onEdit({ kind: "update", blockIndex: index, topicId: block.topicId, minutes: block.minutes + 5 })}
              />
              <button
                type="button"
                aria-label={`Remove ${block.topic}`}
                onClick={() => onEdit({ kind: "remove", blockIndex: index })}
                className="grid h-7 w-7 place-items-center rounded-lg text-ink-soft/50 transition-colors hover:bg-rose-500/10 hover:text-rose-600 dark:text-cream/40"
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* add a topic */}
      <div className="mt-3">
        {adding ? (
          <TopicPicker
            takenIds={new Set(items.map((ib) => ib.block.topicId))}
            remaining={Math.max(0, remaining)}
            topicDurations={topicDurations}
            onPick={(topicId, minutes) => {
              onAddTopic(topicId, minutes);
              setAdding(false);
            }}
            onClose={() => setAdding(false)}
          />
        ) : canFit ? (
          <button type="button" onClick={() => setAdding(true)} className={BTN_ACCENT}>
            <Plus size={13} /> Add topic
          </button>
        ) : (
          <p className="font-body text-xs text-ink-soft/70 dark:text-cream/40">No time left in this session. Make it longer to add more topics.</p>
        )}
      </div>
    </div>
  );
}

function TopicPicker({
  takenIds,
  remaining,
  topicDurations,
  onPick,
  onClose,
}: {
  takenIds: Set<string>;
  remaining: number;
  topicDurations: TopicDurations;
  onPick: (topicId: string, minutes: number) => void;
  onClose: () => void;
}) {
  const [areaId, setAreaId] = useState<SkillId>(SKILL_AREAS[0].id);
  const area = SKILL_AREAS.find((a) => a.id === areaId) ?? SKILL_AREAS[0];

  return (
    <div className="rounded-lg border border-leaf-600/30 bg-leaf-50/60 p-3 dark:border-leaf-500/30 dark:bg-night">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {SKILL_AREAS.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => setAreaId(a.id)}
              aria-pressed={a.id === areaId}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 font-body text-xs font-semibold transition-colors",
                a.id === areaId
                  ? a.colorClass
                  : "border-leaf-100 text-ink-soft hover:border-leaf-600/40 dark:border-night-border dark:text-cream/60"
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", BAR_COLOR[a.id])} />
              {a.short}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close topic list"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-soft/60 hover:bg-leaf-500/10 dark:text-cream/50"
        >
          <X size={14} />
        </button>
      </div>

      <ul className="mt-3 max-h-60 space-y-1.5 overflow-y-auto pr-1">
        {area.topics.map((topic) => {
          const taken = takenIds.has(topic.id);
          const preferred = topicDurations[topic.id] ?? 20;
          // Whole 5-minute steps only, never more than the session has left.
          const minutes = Math.floor(Math.min(preferred, remaining) / 5) * 5;
          const disabled = taken || minutes < MIN_TOPIC_MINUTES;
          return (
            <li key={topic.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPick(topic.id, minutes)}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-leaf-100 bg-white px-3 py-2 text-left font-body text-sm transition-colors hover:border-leaf-600/50 hover:bg-leaf-500/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-night-border dark:bg-night-soft"
              >
                <span>{topic.label}</span>
                <span className="shrink-0 text-xs font-semibold text-leaf-700 dark:text-leaf-500">{taken ? "Added" : `+ ${minutes} min`}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
