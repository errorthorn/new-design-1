// app/api/performance/route.ts
//
// Powers /dashboard/performance — the signed-in student's own overview,
// distinct from /dashboard/leaderboard (everyone's ranking). Pulls from
// all three point-in-time-tracked activities:
//   - Mock Test   (Supabase: mock_test_attempts, via students.user_email)
//   - Quiz        (Supabase: quiz_attempts, by user_email)
//   - Vocab Battle(Turso:    vocab_battle_attempts, by user_id)
// plus Speaking Club call time (Supabase: speaking_turn_usage, by
// username = email) for the time-spent total, and (AI Feedback plan §6
// Phase E.2) the student's own recent speaking_feedback rows for the
// "Recent Speaking Club Feedback" card.
//
// Two numbers here are worth flagging if this ever needs revisiting:
//
// 1. Time spent. Quiz and Mock Test already store started_at/completed_at,
//    so their time is a real elapsed duration. Vocab Battle didn't track
//    duration until this route was added — see the duration_seconds
//    column on vocab_battle_attempts (lib/db.ts) and the client-side
//    timing in app/dashboard/vocab-battle/solo/page.tsx. Attempts logged
//    before that column existed contribute 0 seconds, not a guess.
//    Speaking Club minutes come from speaking_turn_usage, which is an
//    append-only relay-monitoring log, not a purpose-built time tracker —
//    it's a reasonable proxy (one row roughly per call this student was
//    in) but wasn't designed for this, so treat it as approximate.
//
// 2. Streak. Counts consecutive Asia/Dhaka calendar days on which the student did EVERYTHING required: a
//    quiz, a solo Vocab Battle and an attended Speaking Club session (lib/speaking-club-attendance.ts), plus the
//    mock test on a day they have a mock-test slot booked. Across all-time data, deliberately not scoped to
//    the period filter.
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { requireUser } from "@/lib/api-auth";
import { supabaseServer } from "@/lib/supabase";
import { getMockTestRanking, isoCutoffFor, type Period } from "@/lib/mock-test-ranking";
import { getAttendedDhakaDayKeys } from "@/lib/speaking-club-attendance";

function toSqliteCutoff(isoCutoff: string | null): string | null {
  if (!isoCutoff) return null;
  return isoCutoff.slice(0, 19).replace("T", " ");
}

function dateKey(iso: string): string {
  return iso.slice(0, 10); // YYYY-MM-DD, UTC calendar day (used for the trend chart)
}

// Streak days are Asia/Dhaka calendar days (UTC+6), where the students are: a quiz at 1am must count
// for that day, not for the day before. Everything that feeds the streak is converted with this.
const DHAKA_MS = 6 * 3600 * 1000;
function dhakaDayKey(iso: string): string {
  return new Date(new Date(iso).getTime() + DHAKA_MS).toISOString().slice(0, 10);
}
function shiftDay(key: string, days: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

export async function GET(req: NextRequest) {
  const { user, response } = await requireUser();
  if (!user) return response!;

  const periodParam = req.nextUrl.searchParams.get("period");
  const period: Period =
    periodParam === "monthly" || periodParam === "all" ? periodParam : "weekly";
  // /dashboard's Home cards only ever read rank/avgBand/totalRanked and
  // currentStreakDays from this endpoint (see components/dashboard/home/
  // home-view.tsx) — every other field here (attempt breakdowns, time
  // spent, trend) was being computed and thrown away on every single
  // dashboard load. ?light=1 skips exactly that unused work; the full
  // /dashboard/performance page calls this without the flag and is
  // unaffected.
  const light = req.nextUrl.searchParams.get("light") === "1";

  const isoCutoff = isoCutoffFor(period);
  const sqliteCutoff = toSqliteCutoff(isoCutoff);
  const email = user.email.toLowerCase();
  const db = await getDb();

  // --- Rank + student row are independent of each other — fetch together ---
  const [ranking, studentRes] = await Promise.all([
    getMockTestRanking(period),
    supabaseServer.from("students").select("id").eq("user_email", user.email).maybeSingle(),
  ]);
  const student = studentRes.data;

  const rankIndex = ranking.findIndex((r) => r.email === email);
  const myRank = rankIndex === -1 ? null : rankIndex + 1;
  const myAvgBand = rankIndex === -1 ? null : ranking[rankIndex].avgBand;
  const totalRanked = ranking.length;

  // --- Everything below only depends on `student` (already known) and
  // `user`, so all of it can run concurrently instead of one-request-at-
  // a-time. Each piece keeps its own try/catch so one slow/unreachable
  // source still degrades to "contributes 0", exactly as before —
  // parallelizing doesn't change any behavior, only the timing. ------------

  async function fetchQuiz() {
    try {
      let q = supabaseServer
        .from("quiz_attempts")
        .select("started_at, completed_at")
        .eq("user_email", user.email)
        .not("completed_at", "is", null);
      if (isoCutoff) q = q.gte("completed_at", isoCutoff);
      const { data, error } = await q;
      if (error) throw error;
      let attempts = 0;
      let seconds = 0;
      for (const a of data ?? []) {
        attempts++;
        if (a.started_at && a.completed_at) {
          const secs = (new Date(a.completed_at).getTime() - new Date(a.started_at).getTime()) / 1000;
          if (secs > 0) seconds += secs;
        }
      }
      return { attempts, seconds };
    } catch {
      return { attempts: 0, seconds: 0 };
    }
  }

  async function fetchMock() {
    if (!student) return { attempts: 0, seconds: 0 };
    try {
      let m = supabaseServer
        .from("mock_test_attempts")
        .select("started_at, completed_at")
        .eq("student_id", student.id)
        .not("completed_at", "is", null);
      if (isoCutoff) m = m.gte("completed_at", isoCutoff);
      const { data, error } = await m;
      if (error) throw error;
      let attempts = 0;
      let seconds = 0;
      for (const a of data ?? []) {
        attempts++;
        if (a.started_at && a.completed_at) {
          const secs = (new Date(a.completed_at).getTime() - new Date(a.started_at).getTime()) / 1000;
          if (secs > 0) seconds += secs;
        }
      }
      return { attempts, seconds };
    } catch {
      return { attempts: 0, seconds: 0 };
    }
  }

  async function fetchVocabBattle() {
    const vbRes = await db.execute({
      sql: `
        SELECT COUNT(*) AS attempts, COALESCE(SUM(duration_seconds), 0) AS total_seconds
        FROM vocab_battle_attempts
        WHERE user_id = ? AND mode = 'solo' ${sqliteCutoff ? "AND created_at >= ?" : ""}
      `,
      args: sqliteCutoff ? [user.id, sqliteCutoff] : [user.id],
    });
    return {
      attempts: (vbRes.rows[0]?.attempts as number) ?? 0,
      seconds: (vbRes.rows[0]?.total_seconds as number) ?? 0,
    };
  }

  async function fetchSpeakingSeconds() {
    try {
      let s = supabaseServer
        .from("speaking_turn_usage")
        .select("call_duration_seconds, created_at")
        .eq("username", user.email);
      if (isoCutoff) s = s.gte("created_at", isoCutoff);
      const { data, error } = await s;
      if (error) throw error;
      let seconds = 0;
      for (const row of data ?? []) seconds += Number(row.call_duration_seconds ?? 0);
      return seconds;
    } catch {
      return 0;
    }
  }

  // --- Streak sources (all-time, no period cutoff — see file note) ---------
  // The streak needs EVERY daily activity done on the same Dhaka day (see dayIsComplete below), so each
  // activity keeps its own set of days. mockDays are the days this student has a mock-test slot booked:
  // on those days the mock test must be completed too.
  async function fetchStreakDays() {
    const quiz = new Set<string>();
    const vocab = new Set<string>();
    const speaking = new Set<string>();
    const mock = new Set<string>();
    const mockDays = new Set<string>();
    try {
      const [{ data: quizDates }, speakingDayKeys] = await Promise.all([
        supabaseServer.from("quiz_attempts").select("completed_at").eq("user_email", user.email).not("completed_at", "is", null),
        // Speaking Club days count only for a real ATTENDED session (5+ min
        // with a partner — lib/speaking-club-attendance.ts), not for every
        // call report: joining an empty room or dropping out after seconds
        // used to keep the streak alive. Its own catch so a hiccup here
        // costs only the Speaking Club days, not quiz/mock/vocab too.
        getAttendedDhakaDayKeys(user.email).catch(() => [] as string[]),
      ]);
      for (const r of quizDates ?? []) if (r.completed_at) quiz.add(dhakaDayKey(r.completed_at));
      for (const key of speakingDayKeys) speaking.add(key);

      if (student) {
        const [{ data: mockDates }, { data: bookings }] = await Promise.all([
          supabaseServer.from("mock_test_attempts").select("completed_at").eq("student_id", student.id).not("completed_at", "is", null),
          supabaseServer.from("mock_test_slot_bookings").select("slot_start, status").eq("student_id", student.id).neq("status", "cancelled"),
        ]);
        for (const r of mockDates ?? []) if (r.completed_at) mock.add(dhakaDayKey(r.completed_at));
        for (const r of bookings ?? []) if (r.slot_start) mockDays.add(dhakaDayKey(r.slot_start));
      }
    } catch {
      // Partial data is fine for a streak — worst case it undercounts.
    }

    const vbDatesRes = await db.execute({
      sql: `SELECT DISTINCT date(created_at, '+6 hours') AS d FROM vocab_battle_attempts WHERE user_id = ? AND mode = 'solo'`,
      args: [user.id],
    });
    for (const row of vbDatesRes.rows) {
      if (row.d) vocab.add(row.d as string);
    }
    return { quiz, vocab, speaking, mock, mockDays };
  }

  async function fetchTrend() {
    if (!student) return [] as { date: string; band: number }[];
    try {
      const { data, error } = await supabaseServer
        .from("mock_test_attempts")
        .select("completed_at, score")
        .eq("student_id", student.id)
        .not("completed_at", "is", null)
        .not("score", "is", null)
        .order("completed_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map((a) => ({
        date: dateKey(a.completed_at as string),
        band: Number(a.score),
      }));
    } catch {
      return [];
    }
  }

  // AI Feedback plan §6 Phase E.2: "extend /api/performance itself to
  // include this list in its response ... rather than the frontend
  // making a separate fetch" — this page already aggregates multiple
  // sources server-side, so this fits its existing job. Explicit LIMIT
  // 10 per the plan (don't fetch a student's entire history on every
  // page load) — a "see full history" view would be a separate paginated
  // page, not this summary card.
  async function fetchSpeakingClubFeedback() {
    try {
      const { data, error } = await supabaseServer
        .from("speaking_feedback")
        .select("id, created_at, status, feedback_summary, mistake_count")
        .eq("student_username", user.email)
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      // Only the student's latest feedback day and the day before it are
      // shown (older rows are deleted daily by lib/data-retention.ts; this
      // also holds it to that if the cleanup hasn't run yet). `day` tells
      // the page which group each item belongs to.
      const dayOf = (iso: string) => new Date(new Date(iso).getTime() + 6 * 3600 * 1000).toISOString().slice(0, 10);
      const days: string[] = [];
      for (const row of data ?? []) {
        const d = dayOf(row.created_at);
        if (!days.includes(d)) days.push(d);
      }
      return (data ?? [])
        .filter((row) => days.slice(0, 2).includes(dayOf(row.created_at)))
        .map((row) => ({ ...row, day: dayOf(row.created_at) === days[0] ? ("latest" as const) : ("previous" as const) })) as {
        id: string;
        created_at: string;
        status: "pending" | "processing" | "done" | "failed";
        feedback_summary: string | null;
        mistake_count: number;
        day: "latest" | "previous";
      }[];
    } catch {
      return [];
    }
  }

  const [quiz, mock, vocabBattle, speakingSeconds, streakDays, trend, speakingClubFeedback] = light
    ? await Promise.all([
        Promise.resolve({ attempts: 0, seconds: 0 }),
        Promise.resolve({ attempts: 0, seconds: 0 }),
        Promise.resolve({ attempts: 0, seconds: 0 }),
        Promise.resolve(0),
        fetchStreakDays(),
        Promise.resolve([] as { date: string; band: number }[]),
        // Home's cards (see the ?light=1 comment above) never render this
        // list either — same "unused work" reasoning applies here.
        Promise.resolve([] as Awaited<ReturnType<typeof fetchSpeakingClubFeedback>>),
      ])
    : await Promise.all([
        fetchQuiz(),
        fetchMock(),
        fetchVocabBattle(),
        fetchSpeakingSeconds(),
        fetchStreakDays(),
        fetchTrend(),
        fetchSpeakingClubFeedback(),
      ]);

  // Streak rule: a day only counts when ALL of these were done that Dhaka day — a quiz, a solo Vocab Battle
  // and an attended Speaking Club session — plus the mock test when the student has a mock-test slot that day.
  // Today not finished yet does not break the streak (the day is still going); it breaks once a whole day
  // has passed without everything done.
  const dayIsComplete = (d: string) =>
    streakDays.quiz.has(d) &&
    streakDays.vocab.has(d) &&
    streakDays.speaking.has(d) &&
    (!streakDays.mockDays.has(d) || streakDays.mock.has(d));
  const todayKey = dhakaDayKey(new Date().toISOString());
  const activeToday = dayIsComplete(todayKey);
  // What is still left today (only what is required today: the mock test shows up only on a mock day).
  const todayTasks = [
    { key: "quiz", label: "Quiz", done: streakDays.quiz.has(todayKey) },
    { key: "vocabBattle", label: "Vocab Battle (solo)", done: streakDays.vocab.has(todayKey) },
    { key: "speakingClub", label: "Speaking Club", done: streakDays.speaking.has(todayKey) },
    ...(streakDays.mockDays.has(todayKey) ? [{ key: "mockTest", label: "Mock Test", done: streakDays.mock.has(todayKey) }] : []),
  ];
  let currentStreakDays = 0;
  {
    let cursor = activeToday ? todayKey : shiftDay(todayKey, -1);
    while (dayIsComplete(cursor)) {
      currentStreakDays++;
      cursor = shiftDay(cursor, -1);
    }
  }
  // Longest run of consecutive complete days ever (a run can only sit on days with a quiz).
  let longestStreakDays = 0;
  {
    const sorted = Array.from(streakDays.quiz).sort().filter(dayIsComplete);
    let run = 0;
    let prev: string | null = null;
    for (const d of sorted) {
      run = prev && shiftDay(prev, 1) === d ? run + 1 : 1;
      if (run > longestStreakDays) longestStreakDays = run;
      prev = d;
    }
    longestStreakDays = Math.max(longestStreakDays, currentStreakDays);
  }
  // The last 7 days ending today, for the week row.
  const last7Days = Array.from({ length: 7 }, (_, i) => {
    const date = shiftDay(todayKey, i - 6);
    return { date, active: dayIsComplete(date) };
  });

  // Rank extras: how far up the table the student is, and how close the next place is.
  const topPercent = myRank && totalRanked > 0 ? Math.max(1, Math.ceil((myRank / totalRanked) * 100)) : null;
  const bandsToNext =
    rankIndex > 0 && myAvgBand != null ? Math.round((ranking[rankIndex - 1].avgBand - myAvgBand) * 10) / 10 : null;
  const gradedAttempts = rankIndex === -1 ? 0 : ranking[rankIndex].attempts;

  return NextResponse.json({
    period,
    rank: myRank,
    totalRanked,
    avgBand: myAvgBand,
    totalAttempts: quiz.attempts + mock.attempts + vocabBattle.attempts,
    breakdown: { quiz: quiz.attempts, mockTest: mock.attempts, vocabBattle: vocabBattle.attempts },
    timeSpentSeconds: Math.round(quiz.seconds + mock.seconds + vocabBattle.seconds + speakingSeconds),
    currentStreakDays,
    longestStreakDays,
    activeToday,
    todayTasks,
    last7Days,
    topPercent,
    bandsToNext: bandsToNext != null && bandsToNext > 0 ? bandsToNext : null,
    gradedAttempts,
    trend,
    speakingClubFeedback,
  });
}
