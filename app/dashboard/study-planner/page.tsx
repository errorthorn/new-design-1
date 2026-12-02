"use client";

import { useEffect, useState } from "react";
import { PlannerBoard, type Week } from "@/components/dashboard/study-planner/planner-board";
import { PlanView } from "@/components/dashboard/study-planner/plan-view";
import {
  allTopicsAtLevel,
  normalizePlanDates,
  defaultTopicDurations,
  generateWeeklyTemplate,
  makeSessionId,
  type PlanGoal,
  type PlanSchedule,
    type Strengths,
  type StudyPlan,
  type TopicDurations,
} from "@/lib/study-planner/generate";

const STORAGE_KEY = "sb-study-plan";

const DEFAULT_GOAL: PlanGoal = { targetBand: 7, durationDays: 30 };
// One evening session on weekdays by default — fully editable per day, and
// users can add more sessions (their own time + their own length) or remove
// days entirely.
const DEFAULT_SCHEDULE: PlanSchedule = {
  days: [0, 1, 2, 3, 4].map((day) => ({
    day,
    sessions: [{ id: makeSessionId(), time: "18:00", minutesBudget: 45 }],
  })),
};
// Every topic across every category starts selected at "Good" so a
// first-time user already sees a full, proper curriculum — they can then
// deselect anything they don't want or adjust individual strength levels.
const DEFAULT_STRENGTHS: Strengths = allTopicsAtLevel();
const DEFAULT_DURATIONS: TopicDurations = defaultTopicDurations(
  Object.keys(DEFAULT_STRENGTHS)
);
// A first-time user lands on a fully filled-in week (days, times AND topics) that they
// can edit in place, rather than an empty board.
const INITIAL_WEEK: Week = {
  schedule: DEFAULT_SCHEDULE,
  template: generateWeeklyTemplate(DEFAULT_SCHEDULE, DEFAULT_STRENGTHS, DEFAULT_DURATIONS),
};

export default function StudyPlannerPage() {
  const [goal, setGoal] = useState<PlanGoal>(DEFAULT_GOAL);
  const [week, setWeek] = useState<Week>(INITIAL_WEEK);
  const [strengths, setStrengths] = useState<Strengths>(DEFAULT_STRENGTHS);
  const [topicDurations, setTopicDurations] = useState<TopicDurations>(DEFAULT_DURATIONS);
  const [membershipDaysLeft, setMembershipDaysLeft] = useState<number | null>(null);
  const [plan, setPlan] = useState<StudyPlan | null>(null);
  const [loaded, setLoaded] = useState(false);

  // Restore a previously generated plan, if any.
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) setPlan(normalizePlanDates(JSON.parse(saved)));
    } catch {
      // ignore malformed storage
    } finally {
      setLoaded(true);
    }
  }, []);

  // Pull the membership expiry so plan length can be capped to it.
  useEffect(() => {
    fetch("/api/profile")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const expiresAt = data?.profile?.subscriptionExpiresAt;
        const active = data?.profile?.subscriptionActive;
        if (active && expiresAt) {
          const days = Math.ceil(
            (new Date(expiresAt).getTime() - Date.now()) / 86_400_000
          );
          setMembershipDaysLeft(days > 0 ? days : null);
        }
      })
      .catch(() => {
        /* not logged in / no membership — GoalStep handles the null case */
      });
  }, []);

  function handleGenerate(generated: StudyPlan) {
    setPlan(generated);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(generated));
    } catch {
      // best-effort only
    }
  }

  function handlePlanChange(updated: StudyPlan) {
    setPlan(updated);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // best-effort only
    }
  }

  function handleStartOver() {
    setPlan(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // best-effort only
    }
  }

  if (!loaded) return null;

  if (plan) {
    return <PlanView plan={plan} onStartOver={handleStartOver} onChange={handlePlanChange} />;
  }

  return (
    <PlannerBoard
      goal={goal}
      onGoalChange={setGoal}
      week={week}
      onWeekChange={setWeek}
      strengths={strengths}
      onStrengthsChange={setStrengths}
      topicDurations={topicDurations}
      onDurationsChange={setTopicDurations}
      membershipDaysLeft={membershipDaysLeft}
      onGenerate={handleGenerate}
    />
  );
}
