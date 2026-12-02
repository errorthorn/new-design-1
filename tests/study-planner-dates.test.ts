import { describe, expect, it } from "vitest";
import {
  allTopicsAtLevel,
  dateFromIso,
  defaultTopicDurations,
  expandTemplateToPlan,
  generateWeeklyTemplate,
  normalizePlanDates,
  toLocalIso,
  weekdayOfIso,
  type PlanSchedule,
} from "@/lib/study-planner/generate";

// A timezone AHEAD of UTC is where the old `toISOString().slice(0, 10)` put every date one day early
// (local midnight is still the previous day in UTC), so the calendar's day panel looked up the wrong weekday.
process.env.TZ = "Asia/Dhaka";

const schedule: PlanSchedule = {
  days: [0, 1, 2, 3, 4].map((day) => ({ day, sessions: [{ id: `s${day}`, time: "18:00", minutesBudget: 45 }] })),
};
const strengths = allTopicsAtLevel();
const durations = defaultTopicDurations(Object.keys(strengths));
const makePlan = () =>
  expandTemplateToPlan(
    generateWeeklyTemplate(schedule, strengths, durations),
    { targetBand: 7, durationDays: 30 },
    schedule,
    strengths,
    durations,
    new Date(2026, 10, 20, 22, 0)
  );
const dayOfSession = (sessionId: string) => schedule.days.find((d) => d.sessions.some((s) => s.id === sessionId))!.day;

describe("study plan dates are local calendar days", () => {
  it("toLocalIso keeps the local day (UTC conversion would move it back one day)", () => {
    expect(toLocalIso(new Date(2026, 10, 23))).toBe("2026-11-23");
    expect(toLocalIso(new Date(2026, 10, 23, 23, 59))).toBe("2026-11-23");
  });

  it("every block's date falls on the weekday its session belongs to", () => {
    const plan = makePlan();
    expect(plan.blocks.length).toBeGreaterThan(0);
    for (const b of plan.blocks) expect(weekdayOfIso(b.date)).toBe(dayOfSession(b.sessionId));
    expect(plan.blocks.some((b) => b.date === "2026-11-23")).toBe(true); // Monday 23 Nov has its topics
  });

  it("repairs a plan saved with the old one-day-early dates, and leaves a correct plan untouched", () => {
    const good = makePlan();
    expect(normalizePlanDates(good)).toBe(good); // same object: nothing to fix

    const legacy = {
      ...good,
      blocks: good.blocks.map((b) => {
        const d = dateFromIso(b.date);
        d.setDate(d.getDate() - 1);
        return { ...b, date: toLocalIso(d) };
      }),
    };
    const fixed = normalizePlanDates(legacy);
    expect(fixed.blocks.map((b) => [b.date, b.sessionId, b.topicId])).toEqual(good.blocks.map((b) => [b.date, b.sessionId, b.topicId]));
    expect(normalizePlanDates(fixed)).toBe(fixed); // idempotent
  });
});

describe("three strength levels", () => {
  it("has Needs work / Good / Strong, with 'Good' as the starting level", async () => {
    const { LEVEL_LABELS, DEFAULT_LEVEL, buildWeightedRotation } = await import("@/lib/study-planner/generate");
    expect([...LEVEL_LABELS]).toEqual(["Needs work", "Good", "Strong"]);
    expect(LEVEL_LABELS[DEFAULT_LEVEL - 1]).toBe("Good");
    // weaker topics come up more often: 3 slots for Needs work, 2 for Good, 1 for Strong
    const rotation = buildWeightedRotation({ flu_pauses: 1, lex_idioms: 2, gram_conditionals: 3 });
    const count = (id: string) => rotation.filter((r) => r === id).length;
    expect([count("flu_pauses"), count("lex_idioms"), count("gram_conditionals")]).toEqual([3, 2, 1]);
  });

  it("moves a plan saved with the old four levels onto three (Okay and Good both become Good)", () => {
    const good = makePlan();
    const old = { ...good, levelScale: undefined, strengths: { a: 1, b: 2, c: 3, d: 4 } };
    const migrated = normalizePlanDates(old);
    expect(migrated.strengths).toEqual({ a: 1, b: 2, c: 2, d: 3 });
    expect(migrated.levelScale).toBe(3);
    expect(normalizePlanDates(migrated)).toBe(migrated); // already current: left alone, not migrated twice
  });
});
