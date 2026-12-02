"use client";

import { useState } from "react";
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { BTN_GHOST, LABEL, MinuteStepper, SkillBadge } from "@/components/dashboard/study-planner/ui";
import {
  DEFAULT_LEVEL,
  LEVEL_LABELS,
  SKILL_AREAS,
  type SkillArea,
  type Strengths,
  type TopicDurations,
} from "@/lib/study-planner/generate";

const DEFAULT_MINUTES = 20;

export function StrengthsStep({
  strengths,
  onChange,
  topicDurations,
  onDurationsChange,
  onBack,
  onContinue,
  embedded = false,
}: {
  strengths: Strengths;
  onChange: (strengths: Strengths) => void;
  topicDurations: TopicDurations;
  onDurationsChange: (durations: TopicDurations) => void;
  /** Wizard navigation — not used when `embedded` in the planner. */
  onBack?: () => void;
  onContinue?: () => void;
  /** Render just the topic picker, with no card, heading or Back/Continue buttons. */
  embedded?: boolean;
}) {
  // Each area opens and closes on its own (the first one starts open), so a student can compare areas.
  const [open, setOpen] = useState<Set<string>>(() => new Set(SKILL_AREAS[0] ? [SKILL_AREAS[0].id] : []));
  const totalSelected = Object.keys(strengths).length;

  function toggleArea(id: string) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleTopic(topicId: string) {
    const next = { ...strengths };
    if (next[topicId] != null) {
      delete next[topicId];
    } else {
      next[topicId] = DEFAULT_LEVEL; // new picks start at "Good"
      if (topicDurations[topicId] == null) onDurationsChange({ ...topicDurations, [topicId]: DEFAULT_MINUTES });
    }
    onChange(next);
  }

  function selectAll(area: SkillArea) {
    const next = { ...strengths };
    const durations = { ...topicDurations };
    for (const t of area.topics) {
      if (next[t.id] == null) next[t.id] = DEFAULT_LEVEL;
      if (durations[t.id] == null) durations[t.id] = DEFAULT_MINUTES;
    }
    onChange(next);
    onDurationsChange(durations);
  }

  function clearArea(area: SkillArea) {
    const next = { ...strengths };
    for (const t of area.topics) delete next[t.id];
    onChange(next);
  }

  const minutesOf = (topicId: string) => topicDurations[topicId] ?? DEFAULT_MINUTES;

  return (
    <div
      className={
        embedded
          ? undefined
          : "rounded-[14px] border border-leaf-100 bg-white p-6 dark:border-night-border dark:bg-night-soft md:p-8"
      }
    >
      {!embedded && (
        <>
          <h2 className="font-display text-2xl font-semibold tracking-tight">Build your curriculum</h2>
          <p className="mt-1 font-body text-sm text-ink-soft dark:text-cream/60">
            Pick every area you want covered, then rate how strong you already are — weaker picks get more practice
            time in your plan.
          </p>
        </>
      )}

      <div className={embedded ? "space-y-3" : "mt-7 space-y-3"}>
        {SKILL_AREAS.map((area) => {
          const isOpen = open.has(area.id);
          const selectedInArea = area.topics.filter((t) => strengths[t.id] != null).length;
          const allSelected = selectedInArea === area.topics.length;

          return (
            <div key={area.id} className="overflow-hidden rounded-xl border border-leaf-100 dark:border-night-border">
              <button
                type="button"
                onClick={() => toggleArea(area.id)}
                aria-expanded={isOpen}
                className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-leaf-50/60 dark:hover:bg-night"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <SkillBadge area={area} className="mt-0.5" />
                  <div className="min-w-0">
                    <p className="font-body text-sm font-semibold">{area.label}</p>
                    <p className="mt-0.5 font-body text-xs text-ink-soft dark:text-cream/50">{area.description}</p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <span
                    className={cn(
                      "font-body text-xs font-semibold tabular-nums",
                      selectedInArea > 0 ? "text-leaf-700 dark:text-leaf-500" : "text-ink-soft/60 dark:text-cream/40"
                    )}
                  >
                    {selectedInArea}/{area.topics.length}
                  </span>
                  <ChevronDown
                    size={16}
                    className={cn("text-ink-soft transition-transform dark:text-cream/50", isOpen && "rotate-180")}
                  />
                </div>
              </button>

              {isOpen && (
                <div className="border-t border-leaf-100 dark:border-night-border">
                  <div className="flex items-center justify-between gap-3 bg-leaf-50/60 px-4 py-2 dark:bg-night">
                    <span className={LABEL}>Topics</span>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => selectAll(area)} disabled={allSelected} className={BTN_GHOST}>
                        Select all
                      </button>
                      <button type="button" onClick={() => clearArea(area)} disabled={selectedInArea === 0} className={BTN_GHOST}>
                        Clear
                      </button>
                    </div>
                  </div>

                  <ul className="divide-y divide-leaf-100 dark:divide-night-border">
                    {area.topics.map((topic) => {
                      const level = strengths[topic.id];
                      const selected = level != null;
                      const minutes = minutesOf(topic.id);
                      return (
                        <li key={topic.id} className={cn("px-4 py-3 transition-colors", selected && "bg-leaf-500/[0.04]")}>
                          <button
                            type="button"
                            onClick={() => toggleTopic(topic.id)}
                            aria-pressed={selected}
                            className="flex w-full items-center gap-3 text-left"
                          >
                            <span
                              className={cn(
                                "grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border transition-colors",
                                selected
                                  ? "border-leaf-600 bg-leaf-600 text-white"
                                  : "border-ink/25 dark:border-cream/25"
                              )}
                            >
                              {selected && <Check size={12} strokeWidth={3} />}
                            </span>
                            <span className={cn("font-body text-sm", !selected && "text-ink-soft dark:text-cream/60")}>
                              {topic.label}
                            </span>
                          </button>

                          {selected && (
                            <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2.5 pl-[30px]">
                              <div className="flex items-center gap-2.5">
                                <span className={LABEL}>Level</span>
                                <div
                                  role="radiogroup"
                                  aria-label={`${topic.label}: current level`}
                                  className="inline-flex rounded-lg border border-leaf-100 p-0.5 dark:border-night-border"
                                >
                                  {LEVEL_LABELS.map((name, i) => {
                                    const value = i + 1;
                                    const active = level === value;
                                    return (
                                      <button
                                        key={name}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        onClick={() => onChange({ ...strengths, [topic.id]: value })}
                                        className={cn(
                                          "h-7 rounded-md px-2.5 font-body text-[11px] font-semibold transition-colors",
                                          active
                                            ? "bg-leaf-600 text-white"
                                            : "text-ink-soft hover:bg-leaf-500/10 hover:text-leaf-700 dark:text-cream/60 dark:hover:text-leaf-500"
                                        )}
                                      >
                                        {name}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                              <div className="flex items-center gap-2.5">
                                <span className={LABEL}>Time</span>
                                <MinuteStepper
                                  label={`${minutes} min`}
                                  ariaMinus={`${topic.label}: 5 minutes less`}
                                  ariaPlus={`${topic.label}: 5 minutes more`}
                                  minusDisabled={minutes <= 5}
                                  plusDisabled={minutes >= 60}
                                  onMinus={() => onDurationsChange({ ...topicDurations, [topic.id]: Math.max(5, minutes - 5) })}
                                  onPlus={() => onDurationsChange({ ...topicDurations, [topic.id]: Math.min(60, minutes + 5) })}
                                />
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="mt-4 font-body text-xs text-ink-soft dark:text-cream/50">
        {totalSelected} topic{totalSelected === 1 ? "" : "s"} selected across all areas.
      </p>

      {!embedded && (
        <div className="mt-6 flex items-center justify-between">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-2 font-body text-sm font-medium text-ink-soft hover:text-ink dark:text-cream/60 dark:hover:text-cream"
          >
            ← Back
          </button>
          <button
            type="button"
            onClick={onContinue}
            disabled={totalSelected === 0}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-leaf-600 px-5 font-body text-sm font-semibold text-white transition-colors hover:bg-leaf-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Continue
            <ArrowRight size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
