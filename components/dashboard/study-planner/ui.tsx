"use client";

// Shared look of the Study Planner, so every page speaks the same visual language:
//  - one corner radius for cards (14px) and one for controls (8px). Tailwind's `rounded-xl` / `rounded-2xl` are
//    overridden in this project (20px / 28px), which made short buttons look puffy, so they are not used here;
//  - outline badges: a skill's colour is carried by its BORDER and text, never by a tinted fill;
//  - leaf green is the one action colour (primary button, selected states).

import { Minus, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SkillArea } from "@/lib/study-planner/generate";

export const CARD = "rounded-[14px] border border-leaf-100 bg-white dark:border-night-border dark:bg-night-soft";
export const CARD_MUTED = "rounded-[14px] border border-leaf-100 bg-leaf-50/60 dark:border-night-border dark:bg-night";

export const LABEL =
  "font-body text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-soft/70 dark:text-cream/45";

export const BTN_PRIMARY =
  "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-leaf-600 px-5 font-body text-sm font-semibold text-white transition-colors hover:bg-leaf-700 disabled:cursor-not-allowed disabled:opacity-40";
export const BTN_GHOST =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-leaf-100 bg-transparent px-3 font-body text-xs font-semibold text-ink-soft transition-colors hover:border-leaf-600/50 hover:text-leaf-700 disabled:cursor-not-allowed disabled:opacity-40 dark:border-night-border dark:text-cream/70 dark:hover:border-leaf-500/50 dark:hover:text-leaf-500";
export const BTN_ACCENT =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-leaf-600/50 bg-transparent px-3 font-body text-xs font-semibold text-leaf-700 transition-colors hover:bg-leaf-500/10 disabled:cursor-not-allowed disabled:opacity-40 dark:border-leaf-500/50 dark:text-leaf-500";

export const FIELD =
  "h-8 rounded-lg border border-leaf-100 bg-white px-2.5 font-body text-sm focus:border-leaf-600 focus:outline-none dark:border-night-border dark:bg-night";
export const SLIDER =
  "h-1.5 w-full cursor-pointer appearance-none rounded-pill bg-leaf-100 accent-leaf-600 dark:bg-night-border";

/** Card with a title row (title + hint on the left, optional action on the right) and a padded body. */
export function Panel({
  title,
  hint,
  action,
  children,
  className,
}: {
  title: string;
  hint?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn(CARD, "p-5 sm:p-6", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-lg font-semibold tracking-tight">{title}</h2>
          {hint && <p className="mt-0.5 max-w-md font-body text-sm text-ink-soft dark:text-cream/60">{hint}</p>}
        </div>
        {action}
      </div>
      <div className="mt-5">{children}</div>
    </section>
  );
}

/** [-]  20 min  [+] — one compact control used for every "how many minutes" in the planner. */
export function MinuteStepper({
  label,
  onMinus,
  onPlus,
  minusDisabled,
  plusDisabled,
  ariaMinus,
  ariaPlus,
}: {
  label: string;
  onMinus: () => void;
  onPlus: () => void;
  minusDisabled?: boolean;
  plusDisabled?: boolean;
  ariaMinus: string;
  ariaPlus: string;
}) {
  const btn =
    "grid h-7 w-7 place-items-center text-ink-soft transition-colors hover:bg-leaf-500/10 hover:text-leaf-700 disabled:cursor-not-allowed disabled:opacity-30 dark:text-cream/60 dark:hover:text-leaf-500";
  return (
    <div className="inline-flex items-center overflow-hidden rounded-lg border border-leaf-100 dark:border-night-border">
      <button type="button" aria-label={ariaMinus} disabled={minusDisabled} onClick={onMinus} className={btn}>
        <Minus size={12} />
      </button>
      <span className="min-w-[3.5rem] border-x border-leaf-100 px-2 text-center font-body text-xs font-semibold tabular-nums dark:border-night-border">
        {label}
      </span>
      <button type="button" aria-label={ariaPlus} disabled={plusDisabled} onClick={onPlus} className={btn}>
        <Plus size={12} />
      </button>
    </div>
  );
}

/** The skill's name as an outline badge (coloured border + text, transparent inside). */
export function SkillBadge({ area, className }: { area: Pick<SkillArea, "short" | "colorClass">; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-2 py-0.5 font-body text-[10px] font-semibold uppercase tracking-wide",
        area.colorClass,
        className
      )}
    >
      {area.short}
    </span>
  );
}
