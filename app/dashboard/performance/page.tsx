"use client";

import { useCallback, useEffect, useState } from "react";
import { readLastSpeakingSubmit, type LastSpeakingSubmit } from "@/lib/speaking-club/submit-log";
import { motion, AnimatePresence } from "framer-motion";
import { AiFeedbackModal } from "@/components/speaking-club/ai-feedback-modal";
import {
  Trophy,
  Clock,
  Flame,
  Check,
  RefreshCw,
  TrendingUp,
  MessagesSquare,
  Loader2,
} from "lucide-react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
} from "recharts";

type SpeakingClubFeedbackItem = {
  id: string;
  created_at: string;
  status: "pending" | "processing" | "done" | "failed";
  feedback_summary: string | null;
  mistake_count: number;
  day?: "latest" | "previous";
};

type PerformanceData = {
  rank: number | null;
  totalRanked: number;
  avgBand: number | null;
  totalAttempts: number;
  breakdown: { quiz: number; mockTest: number; vocabBattle: number };
  timeSpentSeconds: number;
  currentStreakDays: number;
  longestStreakDays: number;
  activeToday: boolean;
  todayTasks: { key: string; label: string; done: boolean }[];
  last7Days: { date: string; active: boolean }[];
  topPercent: number | null;
  bandsToNext: number | null;
  gradedAttempts: number;
  trend: { date: string; band: number }[];
  speakingClubFeedback: SpeakingClubFeedbackItem[];
};

function formatTimeSpent(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours === 0 && minutes === 0) return "0m";
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

const CARD = "rounded-2xl border border-ink/10 bg-cream-soft p-5 dark:border-night-border dark:bg-night-soft";
const CARD_LABEL = "flex items-center gap-2 font-body text-xs font-medium text-ink-soft dark:text-cream/50";

// Time Spent: a plain stat.
function StatCard({ icon: Icon, label, value, sub }: { icon: typeof Clock; label: string; value: string; sub?: string }) {
  return (
    <div className={CARD}>
      <div className={CARD_LABEL}>
        <Icon size={14} />
        {label}
      </div>
      <p className="mt-2 font-display text-2xl font-semibold tracking-tight">{value}</p>
      {sub && <p className="mt-0.5 font-body text-xs text-ink-soft/70 dark:text-cream/30">{sub}</p>}
    </div>
  );
}

const WEEKDAY = ["S", "M", "T", "W", "T", "F", "S"];
function weekdayLetter(dateKey: string): string {
  return WEEKDAY[new Date(`${dateKey}T00:00:00Z`).getUTCDay()];
}

// Streak, Duolingo style: big flame + number, a nudge while today is still open, the last seven days as a
// row of dots (filled = you practised, ring = today), and your best streak ever.
function StreakCard({ data }: { data: PerformanceData | null }) {
  const streak = data?.currentStreakDays ?? 0;
  const longest = Math.max(data?.longestStreakDays ?? 0, streak);
  const activeToday = !!data?.activeToday;
  const days = data?.last7Days ?? [];
  const tasks = data?.todayTasks ?? [];
  const message = activeToday
    ? "All done today. Streak safe!"
    : streak > 0
      ? "Finish today's tasks to keep your streak alive"
      : "Finish all of today's tasks to start a streak";
  return (
    <div className={`${CARD} sm:col-span-2 lg:col-span-1`}>
      <div className={CARD_LABEL}>
        <Flame size={14} />
        Active Streak
      </div>
      <div className="mt-2 flex items-center gap-3">
        <Flame
          size={40}
          strokeWidth={1.8}
          className={streak > 0 && activeToday ? "fill-leaf-500 text-leaf-600" : streak > 0 ? "fill-leaf-100 text-leaf-500 dark:fill-leaf-700/30 dark:text-leaf-500" : "text-ink-soft/30 dark:text-cream/20"}
        />
        <div>
          <p className="font-display text-3xl font-semibold leading-none tracking-tight">
            {streak}
            <span className="ml-1.5 font-body text-sm font-medium text-ink-soft dark:text-cream/60">{streak === 1 ? "day" : "days"}</span>
          </p>
          <p className="mt-1 font-body text-xs text-ink-soft dark:text-cream/50">{message}</p>
        </div>
      </div>
      {tasks.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {tasks.map((t) => (
            <li
              key={t.key}
              className={`flex items-center gap-1 rounded-pill border px-2.5 py-1 font-body text-[11px] font-medium ${
                t.done
                  ? "border-leaf-600 bg-leaf-100 text-leaf-700 dark:border-leaf-600 dark:bg-leaf-700/20 dark:text-leaf-300"
                  : "border-ink/10 text-ink-soft dark:border-night-border dark:text-cream/50"
              }`}
            >
              {t.done && <Check size={11} strokeWidth={3} />}
              {t.label}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 flex items-center justify-between">
        {days.map((d, i) => {
          const isToday = i === days.length - 1;
          return (
            <div key={d.date} className="flex flex-col items-center gap-1">
              <span className="font-body text-[10px] font-medium text-ink-soft/70 dark:text-cream/40">{weekdayLetter(d.date)}</span>
              <span
                className={`grid h-7 w-7 place-items-center rounded-full border-2 ${
                  d.active
                    ? "border-leaf-600 bg-leaf-600 text-white"
                    : isToday
                      ? "border-leaf-500 text-transparent"
                      : "border-ink/10 text-transparent dark:border-night-border"
                }`}
                aria-label={`${d.date}: ${d.active ? "practised" : "no activity"}`}
              >
                <Check size={14} strokeWidth={3} />
              </span>
            </div>
          );
        })}
      </div>
      <p className="mt-3 font-body text-xs text-ink-soft/70 dark:text-cream/40">
        Longest streak: <span className="font-semibold text-ink dark:text-cream">{longest} {longest === 1 ? "day" : "days"}</span>
      </p>
    </div>
  );
}

// Rank, like a global ranking on LeetCode / a league on Duolingo: your place, the top-% you are in, a marker on
// the table, and how far the next place is.
function RankCard({ data }: { data: PerformanceData | null }) {
  const rank = data?.rank ?? null;
  const total = data?.totalRanked ?? 0;
  const topPercent = data?.topPercent ?? null;
  const markerLeft = rank && total > 1 ? ((rank - 1) / (total - 1)) * 100 : rank ? 0 : null;
  return (
    <div className={CARD}>
      <div className={CARD_LABEL}>
        <Trophy size={14} />
        Your Rank
      </div>
      {rank ? (
        <>
          <p className="mt-2 flex items-baseline gap-2 font-display text-3xl font-semibold tracking-tight">
            #{rank}
            <span className="font-body text-sm font-medium text-ink-soft dark:text-cream/50">of {total}</span>
          </p>
          {topPercent != null && (
            <span className="mt-1 inline-block rounded-pill bg-leaf-100 px-2.5 py-0.5 font-body text-xs font-semibold text-leaf-700 dark:bg-leaf-700/20 dark:text-leaf-300">
              Top {topPercent}%
            </span>
          )}
          <div className="relative mt-4 h-2 rounded-pill bg-gradient-to-r from-leaf-500 via-leaf-300 to-ink/10 dark:to-night-border">
            {markerLeft != null && (
              <span
                className="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-leaf-700 shadow dark:border-night-soft"
                style={{ left: `${markerLeft}%` }}
              />
            )}
          </div>
          <div className="mt-1 flex justify-between font-body text-[10px] text-ink-soft/60 dark:text-cream/30">
            <span>#1</span>
            <span>#{total}</span>
          </div>
          <p className="mt-2 font-body text-xs text-ink-soft dark:text-cream/50">
            Avg band <span className="font-semibold text-ink dark:text-cream">{data?.avgBand?.toFixed(1)}</span>
            {rank === 1 ? " · You are at the top!" : data?.bandsToNext ? ` · ${data.bandsToNext.toFixed(1)} band to reach #${rank - 1}` : ` · tied for #${rank}`}
          </p>
        </>
      ) : (
        <>
          <p className="mt-2 font-display text-3xl font-semibold tracking-tight text-ink-soft/50 dark:text-cream/30">Unranked</p>
          <p className="mt-1 font-body text-xs text-ink-soft dark:text-cream/50">
            Get a graded Mock Test to join the ranking{total > 0 ? ` with ${total} other ${total === 1 ? "student" : "students"}` : ""}.
          </p>
        </>
      )}
    </div>
  );
}

// Attempts, like LeetCode's "Solved" ring: the total in the middle and one arc per activity.
function AttemptsCard({ data }: { data: PerformanceData | null }) {
  const b = data?.breakdown ?? { quiz: 0, mockTest: 0, vocabBattle: 0 };
  const total = data?.totalAttempts ?? 0;
  const parts = [
    { label: "Quiz", value: b.quiz, color: "#4C9E2C" },
    { label: "Mock Test", value: b.mockTest, color: "#F59E0B" },
    { label: "Vocab Battle", value: b.vocabBattle, color: "#3B82F6" },
  ];
  const R = 34;
  const C = 2 * Math.PI * R;
  let offset = 0;
  return (
    <div className={CARD}>
      <div className={CARD_LABEL}>
        <Check size={14} />
        Attempts
      </div>
      <div className="mt-3 flex items-center gap-4">
        <div className="relative h-[88px] w-[88px] shrink-0">
          <svg viewBox="0 0 88 88" className="h-full w-full -rotate-90">
            <circle cx="44" cy="44" r={R} fill="none" strokeWidth="9" className="stroke-ink/10 dark:stroke-night-border" />
            {total > 0 &&
              parts.map((p) => {
                if (p.value === 0) return null;
                const len = (p.value / total) * C;
                const el = (
                  <circle
                    key={p.label}
                    cx="44"
                    cy="44"
                    r={R}
                    fill="none"
                    stroke={p.color}
                    strokeWidth="9"
                    strokeDasharray={`${Math.max(0, len - (parts.filter((x) => x.value > 0).length > 1 ? 2 : 0))} ${C}`}
                    strokeDashoffset={-offset}
                  />
                );
                offset += len;
                return el;
              })}
          </svg>
          <div className="absolute inset-0 grid place-items-center text-center">
            <div>
              <p className="font-display text-2xl font-semibold leading-none">{total}</p>
              <p className="mt-0.5 font-body text-[10px] text-ink-soft/70 dark:text-cream/40">total</p>
            </div>
          </div>
        </div>
        <ul className="min-w-0 flex-1 space-y-1.5">
          {parts.map((p) => (
            <li key={p.label} className="flex items-center justify-between gap-2 font-body text-xs">
              <span className="flex items-center gap-1.5 text-ink-soft dark:text-cream/60">
                <span className="h-2 w-2 rounded-full" style={{ background: p.color }} />
                {p.label}
              </span>
              <span className="font-semibold text-ink dark:text-cream">{p.value}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function formatFeedbackDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

// Plain-language reading of the last transcript-submit attempt recorded by
// the room page (see hooks/use-speaking-club-transcript.ts). Only stored in
// THIS browser, so it explains this device's most recent call.
function describeLastSubmit(last: LastSpeakingSubmit): string {
  const o = last.outcome;
  if (o === "saved") return `${last.words} words পাঠানো হয়েছে এবং server-এ save হয়েছে — feedback তৈরির অপেক্ষায় (worker/cron চালু আছে কিনা দেখুন)।${last.detail ? ` [${last.detail}]` : ""}`;
  if (o === "processing_on_device") return "কল শেষ — আপনার ডিভাইসে কথা থেকে text বানানো হচ্ছিল। শেষ হওয়ার আগে পেজ বন্ধ হলে পরের বার সাইট খুললে নিজে থেকে শেষ হবে।";
  if (o === "transcribe_failed_will_retry") return "AI মডেল চালু করা যায়নি — পরের বার সাইট খুললে আবার চেষ্টা হবে।";
  if (o === "sending") return `${last.words} words পাঠানো হচ্ছিল, কিন্তু server-এর উত্তর দেখা যায়নি (পেজ বন্ধ/network)।`;
  if (o === "empty_transcript")
    return `কল শেষে কোনো কথা ধরা পড়েনি (transcript খালি)${last.detail ? ` — কারণ: ${last.detail}` : ""}। ইংরেজিতে বলুন, mic permission দিন, আর mute না করে কথা বলুন।`;
  if (o === "no_shift_id") return "এই কলে কোনো real shift ID ছিল না, তাই কিছু submit হয়নি — dashboard-এর 'Join the Call' লিংক দিয়ে ঢুকুন।";
  if (o === "rejected:403:not_assigned") return "Server বলছে আপনি এই shift-এ assigned নন (লগইন ইমেইল আর shift-এর ইমেইল মেলেনি)।";
  if (o.startsWith("skipped:")) return `Server transcript বাদ দিয়েছে (${o.slice(8)})।`;
  if (o.startsWith("rejected:")) return `Server transcript নেয়নি (${o.slice(9)})।`;
  if (o === "network_error") return "Network error — transcript server-এ পৌঁছায়নি।";
  return o;
}

// AI Feedback plan §6 Phase E.2 — "Recent Speaking Club Feedback" card.
// Own card, matching the trend chart's motion.div + rounded-card style
// above rather than reusing StatCard (this needs an expandable list, not
// a single stat). Deliberately doesn't touch the 4 StatCards or the Mock
// Test trend chart above it.
function SpeakingClubFeedbackCard({ items }: { items: SpeakingClubFeedbackItem[] }) {
  // Latest feedback day is shown; the day before it sits behind a button.
  // (Anything older is deleted automatically - see lib/data-retention.ts.)
  const latestItems = items.filter((i) => i.day !== "previous");
  const previousItems = items.filter((i) => i.day === "previous");
  const [showPrevious, setShowPrevious] = useState(false);
  const visibleItems = showPrevious ? items : latestItems;
  // The feedback itself is never printed here: each row only has a button, which opens the
  // full "AI Feedback" screen (components/speaking-club/ai-feedback-modal.tsx).
  const [openId, setOpenId] = useState<string | null>(null);
  const [lastSubmit, setLastSubmit] = useState<LastSpeakingSubmit | null>(null);
  useEffect(() => setLastSubmit(readLastSpeakingSubmit()), []);

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.05 }}
      className="mt-5 rounded-2xl border border-ink/10 bg-cream-soft p-6 dark:border-night-border dark:bg-night-soft"
    >
      <div className="flex items-center gap-2">
        <MessagesSquare size={16} className="text-leaf-600 dark:text-leaf-500" />
        <h3 className="font-display text-base font-semibold">Recent Speaking Club Feedback</h3>
      </div>
      <p className="mt-0.5 font-body text-xs text-ink-soft dark:text-cream/50">
        Automatic AI feedback from your latest Speaking Club session
      </p>
      {lastSubmit && (
        <p className="mt-3 rounded-xl border border-ink/10 bg-white/60 px-3 py-2 font-body text-xs text-ink-soft dark:border-night-border dark:bg-night dark:text-cream/60">
          <span className="font-semibold">শেষ call-এর submit ({new Date(lastSubmit.at).toLocaleString()}):</span>{" "}
          {describeLastSubmit(lastSubmit)}
        </p>
      )}

      {items.length === 0 ? (
        <p className="mt-8 pb-2 text-center font-body text-sm text-ink-soft dark:text-cream/50">
          No Speaking Club feedback yet — it appears here automatically after your next session.
        </p>
      ) : (
        <ul className="mt-4 space-y-2">
          {visibleItems.map((item) => {
            const isReady = item.status === "done";
            return (
              <li key={item.id} className="flex items-center justify-between gap-3 rounded-xl border border-ink/10 px-4 py-3 dark:border-night-border">
                <div className="min-w-0">
                  <p className="font-body text-sm font-medium text-ink dark:text-cream">{formatFeedbackDate(item.created_at)}</p>
                  {isReady ? (
                    <p className="mt-0.5 font-body text-xs text-ink-soft dark:text-cream/50">
                      {item.mistake_count} {item.mistake_count === 1 ? "mistake" : "mistakes"} found
                    </p>
                  ) : item.status === "failed" ? (
                    <p className="mt-0.5 font-body text-xs text-ink-soft dark:text-cream/50">Feedback couldn&apos;t be generated for this session.</p>
                  ) : (
                    <p className="mt-0.5 flex items-center gap-1.5 font-body text-xs text-ink-soft dark:text-cream/50">
                      <Loader2 size={12} className="animate-spin" />
                      Feedback is being prepared — usually ready within 30 minutes.
                    </p>
                  )}
                </div>
                {isReady && (
                  <button
                    onClick={() => setOpenId(item.id)}
                    className="hover-lift shrink-0 rounded-pill bg-leaf-600 px-4 py-2 font-body text-xs font-semibold text-cream hover:bg-leaf-700"
                  >
                    View AI Feedback
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {previousItems.length > 0 && (
        <button
          onClick={() => setShowPrevious((v) => !v)}
          className="mt-3 font-body text-xs font-medium text-leaf-700 hover:underline dark:text-leaf-500"
        >
          {showPrevious ? "Hide previous day's feedback" : "Show previous day's feedback"}
        </button>
      )}
      <AnimatePresence>{openId && <AiFeedbackModal key={openId} feedbackId={openId} onClose={() => setOpenId(null)} />}</AnimatePresence>
    </motion.div>
  );
}

export default function PerformancePage() {
  const [data, setData] = useState<PerformanceData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback((isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);

    fetch("/api/performance?period=all")
      .then((res) => res.json())
      .then((d) => setData(d))
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const trendData = (data?.trend ?? []).map((t) => ({ date: t.date.slice(5), band: t.band }));

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h1 className="font-display text-2xl font-semibold tracking-tight md:text-3xl">
            Performance
          </h1>
          <button
            onClick={() => load(true)}
            aria-label="Refresh"
            className="grid h-8 w-8 place-items-center rounded-full text-ink-soft hover:bg-leaf-100 hover:text-ink dark:text-cream/50 dark:hover:bg-night-soft dark:hover:text-cream"
          >
            <RefreshCw size={15} className={refreshing ? "animate-spin" : ""} />
          </button>
        </div>

      </div>

      {loading ? (
        <p className="mt-10 text-center font-body text-sm text-ink-soft dark:text-cream/50">
          Loading…
        </p>
      ) : (
        <>
          <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StreakCard data={data} />
            <RankCard data={data} />
            <AttemptsCard data={data} />
            <StatCard
              icon={Clock}
              label="Time Spent"
              value={formatTimeSpent(data?.timeSpentSeconds ?? 0)}
              sub="All time"
            />
          </div>

          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35 }}
            className="mt-5 rounded-2xl border border-ink/10 bg-cream-soft p-6 dark:border-night-border dark:bg-night-soft"
          >
            <div className="flex items-center gap-2">
              <TrendingUp size={16} className="text-leaf-600 dark:text-leaf-500" />
              <h3 className="font-display text-base font-semibold">Mock Test Trend</h3>
            </div>
            <p className="mt-0.5 font-body text-xs text-ink-soft dark:text-cream/50">
              Graded speaking band over time
            </p>

            {trendData.length >= 2 ? (
              <div className="mt-4 h-48 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={trendData} margin={{ top: 4, right: 8, bottom: 0, left: -24 }}>
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 11, fill: "#3A3D30" }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      domain={[0, 9]}
                      tick={{ fontSize: 11, fill: "#3A3D30" }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      formatter={(v: number) => [v.toFixed(1), "Band"]}
                      contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e5e0d0" }}
                    />
                    <Line
                      type="monotone"
                      dataKey="band"
                      stroke="#4C9E2C"
                      strokeWidth={2.5}
                      dot={{ r: 3, fill: "#4C9E2C" }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <p className="mt-10 pb-4 text-center font-body text-sm text-ink-soft dark:text-cream/50">
                Complete at least 2 graded Mock Tests to see your trend.
              </p>
            )}
          </motion.div>

          <SpeakingClubFeedbackCard items={data?.speakingClubFeedback ?? []} />

          <p className="mt-4 font-body text-xs text-ink-soft/60 dark:text-cream/30">
            Rank is your average graded Mock Test band across all your tests (a tie shares the same band). The
            streak counts a day only when you did a Quiz, a solo Vocab Battle and an attended Speaking Club session that day (plus your Mock Test on the day you have one booked), by Bangladesh time.
            Attempts and time spent count Quiz, Mock Test, and Vocab Battle together; Speaking Club call time
            is included in Time Spent where available.
          </p>
        </>
      )}
    </div>
  );
}
