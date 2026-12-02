"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import Link from "next/link";
import {
  Clock,
  Mic,
  MessageSquare,
  ListChecks,
  ShieldCheck,
  X,
  Lock,
  CheckCircle2,
  Wifi,
  WifiOff,
  Loader2,
  Calendar,
  Maximize2,
  AlertTriangle,
  Check,
} from "lucide-react";
import { GeminiLiveSession } from "@/lib/gemini-live-client";
import { supabaseBrowser } from "@/lib/supabase-browser";
import { Navbar } from "@/components/navbar";
import { AuthModal } from "@/components/auth-modal";
import { SlotPicker } from "./slot-picker";
import { LiveWave } from "./live-wave";
import { Typewriter } from "./typewriter";
import { MicCheck, type MicStatus } from "./mic-check";
import "../dashboard.css";
import "./session.css";

type Stage =
  | "authChecking"
  | "needsLogin"
  | "noSubscription"
  | "form"
  | "checking"
  | "blocked"
  | "pickSlot"
  | "waitingSlot"
  | "ready"
  | "connecting"
  | "live"
  | "saving"
  | "done";
type TranscriptEntry = { role: "student" | "examiner"; text: string };

function formatElapsed(sec: number) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatCountdown(ms: number) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// Per-answer time boxes, like a fixed-question mock: the examiner's question
// finishes → the student's clock starts. When it runs out they get a short
// grace window to finish their sentence, then the examiner is told to move
// on. Part 2 has no grace — it stops at the two-minute mark.
const ANSWER_LIMITS: Record<1 | 2 | 3, { limitS: number; graceS: number }> = {
  1: { limitS: 30, graceS: 8 },
  2: { limitS: 120, graceS: 0 },
  3: { limitS: 45, graceS: 8 },
};
// The header's "N minutes remaining" is the MAXIMUM time this test can take, worked out from its real
// question list (see buildTimePlan) and then counted down normally. If the student finishes answers early
// the test simply ends with time to spare.
const WELCOME_S = 15; // examiner's welcome + Part 1 introduction
const QUESTION_OVERHEAD_S = 8; // examiner reading the question + a short "thank you" + response delay
const P2_INTRO_S = 20; // "thank you" + Part 2 introduction
const P2_CUE_READ_S = 25; // examiner reading the cue card
const P2_PREP_S = 60; // the one minute of preparation
const P2_INVITE_S = 4; // "please begin"
const P3_INTRO_S = 20; // "thank you" + Part 3 introduction
const CLOSING_S = 12; // examiner's closing remarks
// Used until the server tells us how many questions the test has (or if the list is empty).
const DEFAULT_PART1_QUESTIONS = 4;
const DEFAULT_PART3_QUESTIONS = 4;

/** Time budget (seconds) of every step of the test, in order. One step ends with one moveOn(). */
function buildTimePlan(part1Questions: number, part3Questions: number): number[] {
  const q1 = ANSWER_LIMITS[1].limitS + ANSWER_LIMITS[1].graceS + QUESTION_OVERHEAD_S;
  const q3 = ANSWER_LIMITS[3].limitS + ANSWER_LIMITS[3].graceS + QUESTION_OVERHEAD_S;
  const p2 = P2_INTRO_S + P2_CUE_READ_S + P2_PREP_S + P2_INVITE_S + ANSWER_LIMITS[2].limitS + ANSWER_LIMITS[2].graceS;
  const plan: number[] = [WELCOME_S + q1]; // welcome + the name / where-from question
  for (let i = 0; i < Math.max(0, part1Questions); i++) plan.push(q1);
  plan.push(p2);
  const n3 = Math.max(1, part3Questions);
  for (let i = 0; i < n3; i++) plan.push(i === 0 ? P3_INTRO_S + q3 : q3);
  plan.push(CLOSING_S);
  return plan;
}

function sumPlan(plan: number[]) {
  return plan.reduce((a, b) => a + b, 0);
}

// The examiner is only asked to wrap up if the test runs this long past its own plan.
const WRAP_UP_BUFFER_S = 90;

function formatRemaining(sec: number) {
  if (sec >= 120) return `${Math.ceil(sec / 60)} minutes remaining`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  if (m === 1) return `1 minute, ${r} second${r === 1 ? "" : "s"} remaining`;
  return `${r} second${r === 1 ? "" : "s"} remaining`;
}

type AnswerWindow = { start: number; limitS: number; graceS: number };

const PART_META = {
  1: {
    title: "Introduction and interview",
    tab: "Introduction",
    desc: "The examiner asks you about yourself, your home, work or studies and other familiar topics.",
  },
  2: {
    title: "Long turn",
    tab: "Long turn",
    desc: "You will have to talk about the topic for one to two minutes. You have one minute to think about what you are going to say. You can make some notes to help you if you wish.",
  },
  3: {
    title: "Discussion",
    tab: "Discussion",
    desc: "The examiner asks you further questions connected to the topic in Part 2. They give you the opportunity to discuss more abstract ideas and issues.",
  },
} as const;

type SlotOptionRow = { slotStart: string; slotEnd: string; bookedCount: number; capacity: number; full: boolean };

export default function MockTestSessionPage() {
  const [stage, setStage] = useState<Stage>("authChecking");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState<string | null>(null);
  const [studentId, setStudentId] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [nextEligibleAt, setNextEligibleAt] = useState<string | null>(null);
  // The student's booked test slot (see /api/mock-test/slot,
  // lib/mock-test-slots.ts) — set once they're confirmed eligible, before
  // the "ready" (Start Test) stage. slotNowMs just drives the countdown's
  // re-render every second; the actual gate is server-side.
  const [slotStart, setSlotStart] = useState<string | null>(null);
  const [slotEnd, setSlotEnd] = useState<string | null>(null);
  const [slotNowMs, setSlotNowMs] = useState<number>(() => Date.now());
  // Options the student can pick from (see /api/mock-test/slot/options) —
  // only populated while stage === "pickSlot".
  const [slotOptions, setSlotOptions] = useState<
    { slotStart: string; slotEnd: string; bookedCount: number; capacity: number; full: boolean }[]
  >([]);
  const [slotOptionsLoading, setSlotOptionsLoading] = useState(false);
  // Students just need to see the times they can actually pick — capacity
  // and seat counts are an admin/ops concern, not something to surface here.
  const availableSlotOptions = slotOptions.filter((o) => !o.full);
  const [slotPickError, setSlotPickError] = useState<string | null>(null);
  const [slotPicking, setSlotPicking] = useState(false);
  // If admin has set a rollout date (see /admin/mock-test), shown as a
  // banner atop the picker so a big jump in the date list makes sense.
  const [bookingOpensOn, setBookingOpensOn] = useState<string | null>(null);
  // Mirrors SLOT_JOIN_GRACE_MS in lib/mock-test-slots.ts — purely cosmetic
  // here (decides when the UI switches from "waiting" to "ready"); the
  // server enforces the real gate independently, so a small clock skew
  // between this and the server just means an occasional "not quite yet"
  // on the very first click, never a security gap.
  const SLOT_JOIN_GRACE_MS = 2 * 60 * 1000;
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [showInstructions, setShowInstructions] = useState(false);
  const [micStatus, setMicStatus] = useState<MicStatus>("asking");
  // "Finish test" asks for confirmation — it ends the attempt for good.
  const [confirmFinish, setConfirmFinish] = useState(false);
  // Part 2 notes are scratch paper for the student only — never sent
  // anywhere, cleared at the start of every test.
  const [notes, setNotes] = useState("");
  // True while the local mic-volume detector has heard the student in the
  // last ~0.6s; drives the exam room's waveform + mic icon (real signal,
  // not a decorative animation).
  const [voiceActive, setVoiceActive] = useState(false);
  const lastVoiceAtRef = useRef(0);
  // The student's current answer window (starts when the examiner finishes
  // asking, cleared when the examiner starts speaking again). Drives the
  // per-answer timer, the "Recording" card and the auto move-on. Mirrored in
  // a ref so timers/callbacks always see the latest value.
  const [answerWindow, setAnswerWindowState] = useState<AnswerWindow | null>(null);
  const answerWindowRef = useRef<AnswerWindow | null>(null);
  const setAnswerWindow = useCallback((w: AnswerWindow | null) => {
    answerWindowRef.current = w;
    setAnswerWindowState(w);
    // While the candidate is answering (any part) the examiner must stay
    // silent: a pause in their speech, or something that is not an answer,
    // must not make it react or move the test on by itself. Only the app
    // (Finish answer / time box) ends an answer window.
    if (sessionRef.current) sessionRef.current.dropExaminerOutput = !!w;
  }, []);
  // How many questions the examiner has asked in each part — drives
  // "Question N" and the progress dots in the bottom tabs. The total isn't
  // known up front (the examiner decides), so there is no "of N".
  const [qCounts, setQCounts] = useState<Record<1 | 2 | 3, number>>({ 1: 0, 2: 0, 3: 0 });
  const partRef = useRef<1 | 2 | 3>(1);
  // The question currently on screen (Part 1 / Part 3), taken from the
  // examiner's own transcript so it appears as they speak and stays while the
  // student answers. consumedRef marks how much of the examiner's last
  // transcript entry belonged to earlier turns, because consecutive examiner
  // turns can be merged into one entry when no student line sits between.
  const [questionText, setQuestionText] = useState("");
  // Every part opens with its own short introduction (the examiner reads the
  // instruction; the card shows only "Part N / title"). The question screen
  // appears only after that intro turn has finished. introPendingRef mirrors
  // it for callbacks.
  const [partIntro, setPartIntro] = useState(true);
  const introPendingRef = useRef(true);
  const lastTranscriptRef = useRef<TranscriptEntry[]>([]);
  const consumedRef = useRef<{ idx: number; offset: number }>({ idx: -1, offset: 0 });
  // True between "prep over" and the examiner's "please begin" finishing —
  // the Part 2 speaking clock starts then, not when prep ends.
  const part2InvitePendingRef = useRef(false);
  // Set once the candidate's Part 2 long turn is over — the only moment the
  // examiner may legitimately move on to Part 3.
  const part2DoneRef = useRef(false);
  const timeUpAtRef = useRef<number | null>(null);
  const endTestRef = useRef<() => void>(() => {});
  const autoMovedRef = useRef<number | null>(null);
  const wrapUpSentRef = useRef(false);
  const [fsSupported, setFsSupported] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Guards endTest() against running twice (examiner end_test + a click on
  // Finish test landing at about the same moment).
  const endingRef = useRef(false);
  const [elapsed, setElapsed] = useState(0);
  // Maximum test length in seconds (see buildTimePlan), set once the server tells us the question count.
  const [maxTestS, setMaxTestS] = useState<number>(() => sumPlan(buildTimePlan(DEFAULT_PART1_QUESTIONS, DEFAULT_PART3_QUESTIONS)));
  const wrapLimitRef = useRef<number>(0);
  const [part, setPart] = useState<1 | 2 | 3>(1);
  const [partPopup, setPartPopup] = useState<2 | 3 | null>(null);
  // This week's Part 1 topic, set by the admin — purely informational for
  // the student (see the exam room card in the live stage), doesn't affect what
  // the examiner actually asks.
  const [part1Topic, setPart1Topic] = useState<string | null>(null);
  // Real client-enforced Part 2 prep countdown (seconds remaining), null
  // when no prep window is active. This is what actually gates the
  // student's mic from Gemini — see startPrepCountdown() below — not just
  // a prompt instruction, since Gemini's own VAD can't be trusted to sit
  // through a full silent minute on its own.
  const [prepSecondsLeft, setPrepSecondsLeft] = useState<number | null>(null);
  // The Part 2 cue card — the same teacher-authored question the examiner
  // is instructed to read out (see /admin/questions, Part 2), fetched
  // alongside part1Topic below. Shown on the exam room card for the
  // whole of Part 2, like the physical card a real IELTS candidate holds.
  const [part2CueCard, setPart2CueCard] = useState<string | null>(null);
  const sessionRef = useRef<GeminiLiveSession | null>(null);
  const liveStartRef = useRef<number | null>(null);
  const partPopupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prepIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // True from the moment advance_part(2) fires until the examiner's cue-card
  // turn actually finishes playing — the real 60s prep window only starts
  // once this flips back to false, not at advance_part itself (that's
  // called before the cue card audio has even been spoken).
  const awaitingCueCardEndRef = useRef(false);
  // True from the moment the examiner calls end_test (closing remarks
  // turn started) until that turn's audio actually finishes playing —
  // see session.onTestEnd / onExaminerTurnComplete below.
  const testEndPendingRef = useRef(false);

  // Ends the Part 2 prep window — either because the full minute ran out or
  // because the student pressed "I am ready to speak". Idempotent: only the
  // first call while a prep interval is running does anything.
  const endPrep = useCallback(() => {
    const session = sessionRef.current;
    if (!prepIntervalRef.current) return;
    clearInterval(prepIntervalRef.current);
    prepIntervalRef.current = null;
    setPrepSecondsLeft(null);
    if (!session) return;
    session.setMicSuppressed(false);
    part2InvitePendingRef.current = true;
    session.sendTextTurn(
      "[System note: the student's one-minute preparation time has ended and their microphone is live again. Invite them to begin now — say 'please begin' — then listen.]"
    );
  }, []);

  const startPrepCountdown = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (prepIntervalRef.current) clearInterval(prepIntervalRef.current);
    let left = 60;
    setPrepSecondsLeft(left);
    prepIntervalRef.current = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        endPrep();
      } else {
        setPrepSecondsLeft(left);
      }
    }, 1000);
  }, [endPrep]);

  // Tell the examiner the student is done with this answer (Finish answer
  // button, or the time box ran out) so it moves on instead of waiting.
  const moveOn = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !answerWindowRef.current) return;
    setAnswerWindow(null);
    if (partRef.current === 2) part2DoneRef.current = true;
    session.sendTextTurn(
      partRef.current === 2
        ? "[System note: the student's long turn is over (their time is up or they have finished). Say only 'Thank you.' with no comment on what they said. Then call advance_part(part=3) FIRST, and after that give ONLY the short Part 3 introduction (that you will now ask some more general questions connected to the topic they just spoke about). Do NOT ask any question yet: end your turn after the introduction and wait for the next system note.]"
        : "[System note: the student has finished this answer, or has run out of time for it. Do not wait for more. Say at most 'Thank you.' or 'Okay.' with no comment on what they said, then go on as instructed: ask the next question from your list. If that was the last question of this part, call advance_part for the next part FIRST and then give ONLY that part's short introduction, with no question and no cue card yet, and end your turn.]"
    );
  }, [setAnswerWindow]);

  // The mock test is only for signed-in, subscribed students — it's tied
  // to their LingoCraft account so eligibility/attempt history follows the
  // account, not just a phone number typed into a form. This route is also
  // reachable directly (not only via the /mock-test dashboard), so both
  // checks are repeated here rather than assumed from the referring page.
  // Pulled out of the effect so the AuthModal's onSuccess (after a login/
  // signup right here on the page) can re-run the exact same check instead
  // of a full page reload/redirect.
  const checkAuth = useCallback(async () => {
    setStage("authChecking");
    try {
      const res = await fetch("/api/auth/me");
      const data = await res.json();

      if (!data.user) {
        setStage("needsLogin");
        return;
      }
      if (!data.user.subscriptionActive) {
        setStage("noSubscription");
        return;
      }

      setName(data.user.name || "");
      setEmail(data.user.email || null);

      // This week's Part 1 topic + the Part 2 cue card — both informational,
      // shown on the exam room card during their respective parts. A
      // failed/empty fetch just means that part's card doesn't show a topic
      // (see the stage === "live" block).
      fetch("/api/mock-test/topic")
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          setPart1Topic(d?.topic?.trim() || null);
          setPart2CueCard(d?.part2CueCard?.trim() || null);
        })
        .catch(() => setPart1Topic(null));

      // Returning student? Skip the name+phone form entirely — we
      // already have their profile from a previous check-in.
      try {
        const elRes = await fetch("/api/mock-test/eligibility");
        const el = await elRes.json();

        if (elRes.ok && el.hasProfile) {
          setName(el.name || data.user.name || "");
          setPhone(el.phone || "");
          setStudentId(el.studentId);
          if (!el.eligible) {
            setNextEligibleAt(el.nextEligibleAt);
            setStage("blocked");
          } else {
            await fetchSlot();
          }
          return;
        }
      } catch {
        // Fall through to the first-time form below.
      }

      setStage("form");
    } catch {
      setErrorMsg("Could not reach the server. Please try again.");
      setStage("form");
    }
    // fetchSlot is a hoisted function declaration that only closes over
    // stable setState calls, not any render-specific value — it never
    // needs to be in this dependency array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Called right after a student is confirmed eligible (both on a
  // returning-student auto check-in and after the first-time form).
  // Read-only: checks whether they already have a slot booked
  // (/api/mock-test/slot, GET) — if so, goes to waitingSlot/ready same as
  // before; if not, loads the pickable options and shows the picker.
  async function fetchSlot() {
    try {
      const res = await fetch("/api/mock-test/slot");
      const data = await res.json();

      if (!res.ok) {
        setErrorMsg(data.error ?? "Could not check your test slot.");
        setStage("form");
        return;
      }

      if (!data.eligible) {
        setNextEligibleAt(data.nextEligibleAt ?? null);
        setStage("blocked");
        return;
      }

      if (!data.slot) {
        await loadSlotOptions();
        return;
      }

      enterSlotStage(data.slot.slotStart, data.slot.slotEnd);
    } catch {
      setErrorMsg("Could not reach the server. Please try again.");
      setStage("form");
    }
  }

  // Shared by fetchSlot and chooseSlot: given a confirmed booking, decides
  // whether to show the waiting-with-countdown screen or go straight to
  // "ready" (their slot has already begun).
  function enterSlotStage(newSlotStart: string, newSlotEnd: string) {
    setSlotStart(newSlotStart);
    setSlotEnd(newSlotEnd);
    const startMs = new Date(newSlotStart).getTime();
    if (Date.now() >= startMs - SLOT_JOIN_GRACE_MS) {
      setStage("ready");
    } else {
      setStage("waitingSlot");
    }
  }

  async function loadSlotOptions() {
    setSlotOptionsLoading(true);
    setSlotPickError(null);
    try {
      const res = await fetch("/api/mock-test/slot/options");
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error ?? "Could not load available times.");
        setStage("form");
        return;
      }
      if (!data.eligible) {
        setNextEligibleAt(data.nextEligibleAt ?? null);
        setStage("blocked");
        return;
      }
      setSlotOptions(data.options ?? []);
      setBookingOpensOn(data.bookingOpensOn ?? null);
      setStage("pickSlot");
    } catch {
      setErrorMsg("Could not reach the server. Please try again.");
      setStage("form");
    } finally {
      setSlotOptionsLoading(false);
    }
  }

  async function chooseSlot(chosenSlotStart: string) {
    setSlotPicking(true);
    setSlotPickError(null);
    try {
      const res = await fetch("/api/mock-test/slot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slotStart: chosenSlotStart }),
      });
      const data = await res.json();
      if (!res.ok) {
        // Most likely someone else just took it — refresh the list rather
        // than leaving a stale "available" option tappable.
        setSlotPickError(data.error ?? "Could not book that slot.");
        await loadSlotOptions();
        return;
      }
      if (!data.eligible) {
        setNextEligibleAt(data.nextEligibleAt ?? null);
        setStage("blocked");
        return;
      }
      enterSlotStage(data.slot.slotStart, data.slot.slotEnd);
    } catch {
      setSlotPickError("Could not reach the server. Please try again.");
    } finally {
      setSlotPicking(false);
    }
  }

  // While waiting for a booked slot, tick every second so the countdown
  // stays live and — the important part — so the page flips itself over to
  // "ready" the moment the slot opens, with no manual refresh needed.
  useEffect(() => {
    if (stage !== "waitingSlot" || !slotStart) return;
    const startMs = new Date(slotStart).getTime();
    const tick = () => {
      if (Date.now() >= startMs - SLOT_JOIN_GRACE_MS) {
        setStage("ready");
      } else {
        setSlotNowMs(Date.now());
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, slotStart]);

  // If the student navigates away (or the component otherwise unmounts)
  // while a test is live, close the session instead of leaving the mic,
  // WebSocket, and audio contexts running silently in the background —
  // this was previously only cleaned up by an explicit "Finish Test"
  // click, so an in-app navigation away mid-test never released the mic
  // or ended the Gemini session.
  useEffect(() => {
    return () => {
      sessionRef.current?.close();
      sessionRef.current = null;
    };
  }, []);

  // Elapsed-time readout for the live stage — purely presentational, ticks
  // once a second while "live" and resets the moment the stage changes.
  useEffect(() => {
    if (stage !== "live") {
      liveStartRef.current = null;
      setElapsed(0);
      return;
    }
    liveStartRef.current = Date.now();
    const id = setInterval(() => {
      if (liveStartRef.current) {
        setElapsed(Math.floor((Date.now() - liveStartRef.current) / 1000));
      }
    }, 1000);
    return () => clearInterval(id);
  }, [stage]);

  // Clear any pending part-popup auto-dismiss timer, and the prep
  // countdown interval, on unmount.
  useEffect(() => {
    return () => {
      if (partPopupTimerRef.current) clearTimeout(partPopupTimerRef.current);
      if (prepIntervalRef.current) clearInterval(prepIntervalRef.current);
    };
  }, []);

  // Enforces the per-answer time box and the overall allowance. Runs twice a
  // second; each window is auto-advanced at most once.
  useEffect(() => {
    if (stage !== "live") return;
    const id = setInterval(() => {
      const w = answerWindowRef.current;
      if (w && autoMovedRef.current !== w.start) {
        const secs = (Date.now() - w.start) / 1000;
        if (secs >= w.limitS + w.graceS) {
          autoMovedRef.current = w.start;
          moveOn();
        }
      }
      if (!wrapUpSentRef.current && liveStartRef.current) {
        if ((Date.now() - liveStartRef.current) / 1000 >= wrapLimitRef.current) {
          wrapUpSentRef.current = true;
          timeUpAtRef.current = Date.now();
          sessionRef.current?.sendTextTurn(
            "[System note: the overall test time is up. Politely wrap up now: skip any remaining questions, thank the student, say the test is complete, and call end_test.]"
          );
        }
      }
      // The examiner was asked to wrap up once the time ran out. If the test
      // still hasn't ended 40 seconds later, end it ourselves — the clock
      // must never sit at 0 with the test still running.
      if (timeUpAtRef.current && Date.now() - timeUpAtRef.current > 40_000 && !testEndPendingRef.current) {
        timeUpAtRef.current = null;
        endTestRef.current();
      }
    }, 500);
    return () => clearInterval(id);
  }, [stage, moveOn]);

  // Voice-activity flag for the waveform/mic icon: lastVoiceAtRef is bumped by
  // onStudentSpeaking (real mic-volume detection), this just turns it into a
  // boolean a few times a second so React only re-renders when it flips.
  useEffect(() => {
    if (stage !== "live") {
      setVoiceActive(false);
      return;
    }
    const id = setInterval(() => {
      setVoiceActive(Date.now() - lastVoiceAtRef.current < 600);
    }, 200);
    return () => clearInterval(id);
  }, [stage]);

  // Warn before the tab is closed/reloaded mid-test — the attempt can't be
  // resumed, so an accidental close would waste the student's weekly test.
  useEffect(() => {
    if (stage !== "connecting" && stage !== "live" && stage !== "saving") return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [stage]);

  // "The test is meant to fill the screen" — real Fullscreen API where the
  // browser supports it (not iOS Safari), so the banner never shows a button
  // that can't work.
  useEffect(() => {
    setFsSupported(typeof document !== "undefined" && !!document.fullscreenEnabled);
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    onChange();
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  function enterFullscreen() {
    document.documentElement.requestFullscreen?.().catch(() => {});
  }

  async function handleCheckIn(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setStage("checking");

    try {
      const res = await fetch("/api/mock-test/eligibility", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, phone, email }),
      });
      const data = await res.json();

      if (!res.ok) {
        setErrorMsg(data.error ?? "Something went wrong.");
        setStage("form");
        return;
      }

      setStudentId(data.studentId);

      if (!data.eligible) {
        setNextEligibleAt(data.nextEligibleAt);
        setStage("blocked");
      } else {
        await fetchSlot();
      }
    } catch {
      setErrorMsg("Could not reach the server. Please try again.");
      setStage("form");
    }
  }

  async function startTest() {
    if (!studentId) return;
    setErrorMsg(null);
    setTranscript([]);
    setPart(1);
    setPartPopup(null);
    setPrepSecondsLeft(null);
    setAnswerWindow(null);
    setQuestionText("");
    setPartIntro(true);
    introPendingRef.current = true;
    lastTranscriptRef.current = [];
    consumedRef.current = { idx: -1, offset: 0 };
    setQCounts({ 1: 0, 2: 0, 3: 0 });
    partRef.current = 1;
    part2InvitePendingRef.current = false;
    part2DoneRef.current = false;
    timeUpAtRef.current = null;
    autoMovedRef.current = null;
    wrapUpSentRef.current = false;
    {
      const dflt = sumPlan(buildTimePlan(DEFAULT_PART1_QUESTIONS, DEFAULT_PART3_QUESTIONS));
      setMaxTestS(dflt);
      wrapLimitRef.current = dflt + WRAP_UP_BUFFER_S;
    }
    setNotes("");
    setVoiceActive(false);
    setConfirmFinish(false);
    lastVoiceAtRef.current = 0;
    endingRef.current = false;
    awaitingCueCardEndRef.current = false;
    if (prepIntervalRef.current) {
      clearInterval(prepIntervalRef.current);
      prepIntervalRef.current = null;
    }
    setStage("connecting");

    try {
      // 1. Ask the browser for mic permission + get a session token from our server.
      const res = await fetch("/api/mock-test/gemini-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId }),
      });
      const data = await res.json();

      if (!res.ok) {
        setErrorMsg(data.error ?? "Could not start the test.");
        if (data.needsNewSlot) {
          // Their booked window is gone (expired, or somehow missing) —
          // get them a fresh one instead of leaving "Start Test" enabled
          // to fail the exact same way again.
          await fetchSlot();
        } else if (data.slotStart) {
          // Clock-skew edge case: server says it's still too early. Show
          // the waiting screen with the real slot time rather than a
          // "ready" button that would just fail again immediately.
          setSlotStart(data.slotStart);
          setStage("waitingSlot");
        } else {
          setStage("ready");
        }
        return;
      }

      setAttemptId(data.attemptId);

      // Work the time remaining out from this test's real number of questions.
      {
        const n1 = Number.isFinite(data.plan?.part1) && data.plan.part1 > 0 ? data.plan.part1 : DEFAULT_PART1_QUESTIONS;
        const n3 = Number.isFinite(data.plan?.part3) && data.plan.part3 > 0 ? data.plan.part3 : DEFAULT_PART3_QUESTIONS;
        const total = sumPlan(buildTimePlan(n1, n3));
        setMaxTestS(total);
        wrapLimitRef.current = total + WRAP_UP_BUFFER_S;
      }

      const session = new GeminiLiveSession();
      session.onTranscriptUpdate = (t) => {
        setTranscript(t);
        lastTranscriptRef.current = t;
        // (The question text is NOT shown while the examiner is still
        // speaking — it is written out once the examiner has finished; see
        // onExaminerTurnComplete.)
        // The examiner speaking again closes the student's answer window.
        // The short guard keeps a trailing transcript chunk of the question
        // that just finished from closing the window it just opened.
        const w = answerWindowRef.current;
        if (w && t.length && t[t.length - 1].role === "examiner" && Date.now() - w.start > 1500) {
          setAnswerWindow(null);
        }
      };
      session.onOpen = () => {
        setStage("live");
        // Gemini's automatic turn-detection only responds to the student's
        // mic activity — with no explicit turn sent, an examiner who never
        // hears any sound at all just sits there silently forever. Kick
        // things off ourselves the moment the connection is live, exactly
        // like a real IELTS examiner who opens the test unprompted.
        session.sendTextTurn(
          "[System note: the connection is live and the student is ready. Begin the test now on your own, without waiting for the student to speak. Give ONLY a short welcome as the examiner and read the Part 1 introduction: that in this first part you will ask some questions about themselves. Do NOT ask any question yet — end your turn after the introduction; a further system note will tell you when to ask the first question.]"
        );
      };
      session.onStudentSpeaking = () => {
        lastVoiceAtRef.current = Date.now();
      };
      session.onError = (msg) => {
        setErrorMsg(msg);
      };
      session.onClose = () => {
        // If the connection drops unexpectedly while still "live", surface it.
      };
      session.onReconnecting = () => setReconnecting(true);
      session.onReconnected = () => setReconnecting(false);
      // The examiner calls advance_part right before starting Part 2 /
      // Part 3 — surface that as a popup so the student knows the section
      // just changed, without ever showing a running transcript.
      session.onPartChange = (p) => {
        // Only ever move forward one part at a time, and only into Part 3
        // once the candidate's Part 2 long turn is really over — anything
        // else (e.g. the examiner reacting to the candidate talking over
        // it) is ignored.
        // It is also refused while the student's answer window is open: the
        // examiner may only move on after the app has told it to (moveOn).
        if (p !== partRef.current + 1 || (p === 3 && !part2DoneRef.current) || answerWindowRef.current) return false;
        setPart(p);
        setPartPopup(p);
        if (partPopupTimerRef.current) clearTimeout(partPopupTimerRef.current);
        partPopupTimerRef.current = setTimeout(() => setPartPopup(null), 9000);

        partRef.current = p;
        setAnswerWindow(null);
        setQuestionText("");
        setPartIntro(true);
        introPendingRef.current = true;

        if (p === 2) {
          // Suppress the mic the instant Part 2 starts (before the cue
          // card is even fully read) so a stray sound can't cut the
          // examiner off mid-topic. The actual 60s prep countdown only
          // starts once the cue-card turn finishes — see
          // onExaminerTurnComplete below.
          // (awaitingCueCardEndRef is set once the intro turn is over, so
          // the intro isn't mistaken for the cue-card turn.)
          session.setMicSuppressed(true);
        } else {
          // Safety net: Part 3 starting means prep is definitely over.
          if (prepIntervalRef.current) {
            clearInterval(prepIntervalRef.current);
            prepIntervalRef.current = null;
          }
          awaitingCueCardEndRef.current = false;
          setPrepSecondsLeft(null);
          session.setMicSuppressed(false);
        }
      };
      session.onExaminerTurnComplete = () => {
        const tr = lastTranscriptRef.current;
        const turnIdx = tr.length - 1;
        const lastEntry = tr[turnIdx];
        const turnOffset =
          lastEntry && lastEntry.role === "examiner" && consumedRef.current.idx === turnIdx
            ? consumedRef.current.offset
            : 0;
        if (lastEntry && lastEntry.role === "examiner") {
          consumedRef.current = { idx: turnIdx, offset: lastEntry.text.length };
        }

        if (testEndPendingRef.current) {
          testEndPendingRef.current = false;
          setAnswerWindow(null);
          // The closing-remarks audio has finished streaming from the
          // server, but the browser may still be a moment away from
          // actually finishing playing it (see getRemainingPlaybackMs) —
          // wait that out, plus a small buffer, before tearing the
          // session/recording down.
          const remainingMs = sessionRef.current?.getRemainingPlaybackMs() ?? 0;
          setTimeout(() => endTest(), remainingMs + 300);
          return;
        }

        // Everything below happens only once the examiner's voice has
        // actually stopped playing (turnComplete arrives before the audio
        // has finished), so the question is written out, and the candidate's
        // clock starts, only after the examiner has finished speaking.
        const waitMs = (sessionRef.current?.getRemainingPlaybackMs() ?? 0) + 120;
        setTimeout(() => {
          const sess = sessionRef.current;
          if (!sess) return;
          const cur = lastTranscriptRef.current;
          const entry = cur[turnIdx];
          const turnText =
            entry && entry.role === "examiner" ? entry.text.slice(turnOffset).trim() : "";
          if (entry && entry.role === "examiner") {
            consumedRef.current = { idx: turnIdx, offset: entry.text.length };
          }

          // The part introduction has just been read: show the question
          // screen and tell the examiner to go on with the part itself.
          if (introPendingRef.current) {
            introPendingRef.current = false;
            setPartIntro(false);
            const ip = partRef.current;
            if (ip === 1) {
              sess.sendTextTurn(
                "[System note: the Part 1 introduction is done. Now, in one short turn, ask the student to state their full name and where they are from — nothing else.]"
              );
            } else if (ip === 2) {
              awaitingCueCardEndRef.current = true;
              sess.sendTextTurn(
                "[System note: the Part 2 introduction is done. Now read out the cue card topic exactly as written, then say only 'Your preparation time starts now.' Do NOT repeat or re-explain the introduction. End your turn. Do not say 'please begin' yet.]"
              );
            } else {
              sess.sendTextTurn(
                "[System note: the Part 3 introduction is done. Now ask the first Part 3 question, then end your turn.]"
              );
            }
            return;
          }
          if (awaitingCueCardEndRef.current) {
            awaitingCueCardEndRef.current = false;
            setQCounts((c) => ({ ...c, 2: c[2] + 1 }));
            startPrepCountdown();
            return;
          }
          // Ordinary turn (Part 1/3 question, or the Part 2 "please begin"
          // invite) — it's now the student's turn to speak: open their answer
          // window. If they stay silent the per-answer time box moves the test on.
          const p = partRef.current;
          if (p === 2) {
            // Only the "please begin" invite opens a Part 2 window; any other
            // examiner turn in Part 2 (e.g. a rounding-off) doesn't.
            if (part2InvitePendingRef.current) {
              part2InvitePendingRef.current = false;
              setAnswerWindow({ start: Date.now(), ...ANSWER_LIMITS[2] });
            }
          } else {
            setQuestionText(turnText);
            setQCounts((c) => ({ ...c, [p]: c[p] + 1 }));
            setAnswerWindow({ start: Date.now(), ...ANSWER_LIMITS[p] });
          }
        }, waitMs);
      };
      // Examiner calling end_test right as it delivers its closing
      // remarks — finish the test the same way the "Finish Test" button
      // would, without waiting for the student to tap it. The tool call
      // itself arrives before/alongside the closing-remarks audio (same
      // timing as advance_part), so don't tear the session down yet —
      // just remember it, then actually end once that turn's audio has
      // finished streaming AND playing (see getRemainingPlaybackMs),
      // so the student hears the full "thank you, test complete" line
      // and it's still in the recording.
      testEndPendingRef.current = false;
      session.onTestEnd = () => {
        testEndPendingRef.current = true;
      };

      sessionRef.current = session;
      await session.connect(data.token, data.model);
    } catch (err: any) {
      if (err?.name === "NotAllowedError") {
        setErrorMsg("You need to grant microphone permission — tap Allow in the browser's permission popup.");
      } else {
        setErrorMsg("Could not start the test. Please try again.");
      }
      setStage("ready");
    }
  }

  // Always points at the latest endTest, for timers created earlier.
  endTestRef.current = () => {
    void endTest();
  };

  async function endTest() {
    if (endingRef.current) return;
    endingRef.current = true;
    if (prepIntervalRef.current) {
      clearInterval(prepIntervalRef.current);
      prepIntervalRef.current = null;
    }
    setPrepSecondsLeft(null);
    setAnswerWindow(null);
    const session = sessionRef.current;
    const fullTranscript = session?.getTranscriptText() ?? "";
    // Must grab the recording BEFORE close() — close() tears down the
    // audio contexts the recorder depends on.
    const audioBlob = await session?.stopRecording().catch(() => null);
    session?.close();
    sessionRef.current = null;

    setStage("saving");

    if (attemptId) {
      try {
        await fetch("/api/mock-test/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attemptId, transcript: fullTranscript }),
        });
      } catch {
        // Non-fatal for the student's experience — attempt is already logged.
      }

      if (audioBlob && audioBlob.size > 0) {
        try {
          const contentType = audioBlob.type || "audio/webm";
          // Step 1: ask our server for a short-lived signed upload URL.
          const urlRes = await fetch(
            `/api/mock-test/upload-audio?attemptId=${attemptId}&contentType=${encodeURIComponent(
              contentType
            )}`
          );
          const urlData = await urlRes.json();
          if (!urlRes.ok) throw new Error(urlData.error ?? "Upload URL failed");

          // Step 2: browser PUTs the recording straight to Supabase Storage —
          // this bytes-heavy request never touches our Next.js function, so
          // its body-size limit is a non-issue even for a 25-minute file.
          const { error: uploadError } = await supabaseBrowser.storage
            .from("mock-test-audio")
            .uploadToSignedUrl(urlData.path, urlData.token, audioBlob, {
              contentType,
            });
          if (uploadError) throw uploadError;

          // Step 3: tell our server the upload succeeded so it can record
          // the path on the attempt row.
          await fetch("/api/mock-test/upload-audio", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              attemptId,
              path: urlData.path,
              sizeBytes: audioBlob.size,
            }),
          });
        } catch {
          // Non-fatal — the teacher can still grade from the transcript
          // alone if the recording upload failed (e.g. flaky connection).
        }
      }
    }

    setStage("done");
  }


  // What the candidate should be doing right now, in one place, so the status
  // line, recording card and waveform can't disagree with each other.
  const answerSec = answerWindow ? Math.max(0, Math.floor((Date.now() - answerWindow.start) / 1000)) : null;
  const answerWarn =
    answerWindow && answerSec !== null
      ? answerSec >= (part === 2 ? answerWindow.limitS - 10 : answerWindow.limitS)
      : false;
  const answerStopsIn =
    answerWindow && answerSec !== null
      ? Math.max(0, answerWindow.limitS + answerWindow.graceS - answerSec)
      : null;
  const liveState: { kind: "examiner" | "student" | "prep"; text: string } =
    prepSecondsLeft !== null
      ? { kind: "prep", text: "Think about what you are going to say" }
      : answerWindow
      ? { kind: "student", text: "Speak now: your answer is being recorded" }
      : { kind: "examiner", text: transcript.length === 0 ? "The examiner is about to begin" : "The examiner is speaking" };
  const questionNo = qCounts[1] + qCounts[2] + qCounts[3];
  const remainingS = Math.max(0, maxTestS - elapsed);

  return (
    <>
      <Navbar />

      <div className="mt-page">
        <AuthModal
          open={stage === "needsLogin"}
          onClose={() => (window.location.href = "/")}
          onSuccess={checkAuth}
          title="Sign in for Mock Test"
          subtitle="Log in or create an account to check your Speaking Club membership."
        />

        {/* Pre-test instructions — shown once the student taps "Start Test"
            from the ready stage, before the mic/session actually connects.
            This is a real IELTS Speaking simulation (3 parts, examiner-style
            questioning), so students should know the format and rules going
            in rather than discovering them mid-test. */}
        {showInstructions && (
          <div className="mt-modal-backdrop" onClick={() => setShowInstructions(false)}>
            <div className="mt-modal mts-modal" onClick={(e) => e.stopPropagation()}>
              <button
                onClick={() => setShowInstructions(false)}
                aria-label="Close"
                className="mts-modal-close"
              >
                <X size={17} />
              </button>

              <span className="mt-eyebrow">
                <ShieldCheck size={13} />
                IELTS Speaking Simulation
              </span>

              <h3 style={{ marginTop: 14 }}>Know these rules before you start</h3>
              <p className="mt-modal-sub bn">
                This is set up just like a real IELTS Speaking test — there are 3 parts, and an AI examiner will talk with you.
              </p>

              <MicCheck onStatus={setMicStatus} />

              <div className="mts-rule">
                <ListChecks size={18} />
                <div>
                  <strong>There will be 3 parts</strong>
                  <span className="bn">
                    Part 1: Introductory questions · Part 2: One minute prep + speak on a cue card for two
                    minutes · Part 3: A deeper discussion on that topic.
                  </span>
                </div>
              </div>

              <div className="mts-rule">
                <Clock size={18} />
                <div>
                  <strong>It will take 11–14 minutes</strong>
                  <span className="bn">Once started, it can&apos;t be paused or restarted — you&apos;ll need to finish it in one go.</span>
                </div>
              </div>

              <div className="mts-rule">
                <Mic size={18} />
                <div>
                  <strong>Sit somewhere quiet, with a good microphone</strong>
                  <span className="bn">
                    The browser will ask for microphone permission — you&apos;ll need to allow it. Speak clearly and
                    naturally — don&apos;t read from a script.
                  </span>
                </div>
              </div>

              <div className="mts-rule">
                <MessageSquare size={18} />
                <div>
                  <strong>It will be recorded and reviewed by a teacher</strong>
                  <span className="bn">
                    The full conversation is saved as a transcript and audio, and you&apos;ll see the band score and
                    feedback later on your dashboard.
                  </span>
                </div>
              </div>

              <div className="mts-modal-actions">
                <button
                  onClick={() => setShowInstructions(false)}
                  className="mt-btn mt-ghost"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    setShowInstructions(false);
                    startTest();
                  }}
                  disabled={micStatus === "denied" || micStatus === "unsupported"}
                  className="mt-btn mt-primary"
                >
                  <Mic size={15} />
                  Start the test
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Exam room — a full-screen takeover for connecting/live/saving/done.
            White, quiet, test-centre style: header with candidate + timer,
            instruction bar for the current part, one card for the task, and
            a Part 1/2/3 progress strip at the bottom. All test logic lives
            above; this block only renders state. */}
        {(stage === "connecting" || stage === "live" || stage === "saving" || stage === "done") && (
          <div className="mts-exam-shell">
            <header className="mts-x-head">
              <div className="mts-x-brand">
                <span className="mts-x-brand-mark">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/logo.svg" alt="LingoCraft" />
                </span>
                <span className="mts-x-brand-name">LingoCraft</span>
              </div>
              <div className="mts-x-ident">
                <span className="mts-x-ident-line">
                  Candidate <strong>{name || "—"}</strong>
                  {attemptId && (
                    <>
                      <span className="mts-x-sep" aria-hidden="true" />
                      Test ID <code>LC-{attemptId.replace(/-/g, "").slice(0, 8).toUpperCase()}</code>
                    </>
                  )}
                </span>
                {stage === "live" && (
                  <span className={`mts-x-clock${remainingS < 120 ? " is-warn" : ""}`}>
                    {formatRemaining(remainingS)}
                  </span>
                )}
              </div>
              <div className="mts-x-tools">
                {stage === "live" && (
                  <>
                    <span
                      className={`mts-x-icon${reconnecting ? " is-warn" : " is-ok"}`}
                      title={reconnecting ? "Connection lost — reconnecting" : "Connection is stable"}
                    >
                      {reconnecting ? <WifiOff size={18} /> : <Wifi size={18} />}
                    </span>
                    <span
                      className={`mts-x-icon${voiceActive ? " is-ok" : ""}`}
                      title={prepSecondsLeft !== null ? "Microphone paused during preparation" : "Microphone"}
                    >
                      <Mic size={18} />
                    </span>
                    <button type="button" className="mts-x-finish" onClick={() => setConfirmFinish(true)}>
                      Finish test
                    </button>
                  </>
                )}
              </div>
            </header>

            {fsSupported && !isFullscreen && (stage === "connecting" || stage === "live") && (
              <div className="mts-x-fsbar" role="note">
                <Maximize2 size={16} aria-hidden="true" />
                <span>The test is meant to fill the screen, as it does at a test centre.</span>
                <button type="button" className="mts-x-btn mts-x-btn--dark" onClick={enterFullscreen}>
                  Fill the screen
                </button>
              </div>
            )}

            {partPopup && stage === "live" && (
              <div className="mts-x-notice" role="status">
                <CheckCircle2 size={16} aria-hidden="true" />
                <span>
                  {partPopup === 2
                    ? "Part 2 is starting. You will get a cue card and one minute to prepare."
                    : "Part 3 is starting. Expect follow-up questions on your Part 2 topic."}
                </span>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={() => {
                    setPartPopup(null);
                    if (partPopupTimerRef.current) clearTimeout(partPopupTimerRef.current);
                  }}
                >
                  <X size={15} />
                </button>
              </div>
            )}

            <main className="mts-x-main">
              {(stage === "connecting" || stage === "live") && (
                <section className="mts-x-partbar">
                  <strong>Part {stage === "connecting" ? 1 : part}</strong>
                  <p>{PART_META[stage === "connecting" ? 1 : part].desc}</p>
                </section>
              )}

              {stage === "connecting" && (
                <section className="mts-x-card">
                  <div className="mts-x-card-head">
                    <span>Part 1 — {PART_META[1].title}</span>
                  </div>
                  <div className="mts-x-card-body">
                    <div className="mts-x-state is-idle">
                      <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                      Entering the exam room
                    </div>
                    <h2 className="mts-x-headline">Connecting you to the examiner</h2>
                    <ul className="mts-x-checks">
                      <li className="is-done">
                        <CheckCircle2 size={16} /> Microphone permission
                      </li>
                      <li className="is-active">
                        <Loader2 size={16} className="animate-spin" /> Connecting to the examiner
                      </li>
                      <li>
                        <Wifi size={16} /> The test starts as soon as you are connected
                      </li>
                    </ul>
                    {errorMsg && <p className="mts-x-error">{errorMsg}</p>}
                  </div>
                </section>
              )}

              {stage === "live" && (
                <section className="mts-x-card">
                  <div className="mts-x-card-head">
                    <span>
                      Part {part} — {PART_META[part].title}
                    </span>
                    {questionNo > 0 && !partIntro && <span className="mts-x-qno">Question {questionNo}</span>}
                  </div>
                  <div className="mts-x-card-body">
                    <div className="mts-x-statusrow">
                      <div className={`mts-x-state is-${liveState.kind}`}>
                        {liveState.kind === "examiner" ? (
                          <span className="mts-x-minibars" aria-hidden="true">
                            <i /><i /><i /><i />
                          </span>
                        ) : liveState.kind === "student" ? (
                          <span className="mts-x-dots5" aria-hidden="true">
                            <i /><i /><i /><i /><i />
                          </span>
                        ) : (
                          <span className="mts-x-state-dot" aria-hidden="true" />
                        )}
                        {liveState.text}
                      </div>
                    </div>

                    {partIntro && (
                      <>
                        <p className="mts-x-label mts-x-intro-label">Part {part}</p>
                        <h2 className="mts-x-headline mts-x-intro-title">{PART_META[part].title}</h2>
                      </>
                    )}

                    {!partIntro && part !== 2 && (
                      <>
                        <p className="mts-x-label mts-x-label--caps">
                          {part === 1 ? part1Topic || "Introduction" : "Discussion"}
                        </p>
                        <h2 className="mts-x-headline mts-x-question" aria-live="polite">
                          {questionText ? (
                            <Typewriter key={questionText} text={questionText} />
                          ) : (
                            <span className="mts-x-question-wait">Listen to the examiner&apos;s question</span>
                          )}
                        </h2>
                      </>
                    )}

                    {!partIntro && part === 2 && (
                      <div className="mts-x-cue-grid">
                        <div>
                          <p className="mts-x-label">Your cue card</p>
                          <div className="mts-x-cue">
                            {part2CueCard ? (
                              part2CueCard
                                .split("\n")
                                .map((line) => line.trim())
                                .filter(Boolean)
                                .map((line, i) => (
                                  <p
                                    key={i}
                                    className={i === 0 || /^(you should say|and\s)/i.test(line) ? "is-lead" : "is-item"}
                                  >
                                    {line}
                                  </p>
                                ))
                            ) : (
                              <p className="is-waiting">Listen carefully. The examiner is reading out your topic.</p>
                            )}
                          </div>
                        </div>
                        <div>
                          <label className="mts-x-label" htmlFor="mts-x-notes">
                            Notes
                          </label>
                          <textarea
                            id="mts-x-notes"
                            className="mts-x-notes"
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            placeholder="You can make some notes to help you if you wish."
                            spellCheck={false}
                          />
                        </div>
                      </div>
                    )}

                    {!partIntro && part === 2 && prepSecondsLeft !== null && (
                      <div className="mts-x-prep">
                        <div className="mts-x-prep-top">
                          <strong>Preparation time</strong>
                          <span className="mts-x-prep-time">{formatElapsed(prepSecondsLeft)}</span>
                        </div>
                        <div className="mts-x-bar" aria-hidden="true">
                          <i style={{ width: `${((60 - prepSecondsLeft) / 60) * 100}%` }} />
                        </div>
                        <div className="mts-x-prep-foot">
                          <button type="button" className="mts-x-btn mts-x-btn--green" onClick={endPrep}>
                            I am ready to speak
                          </button>
                          <span>Your microphone is paused while you prepare.</span>
                        </div>
                      </div>
                    )}

                    {!partIntro && prepSecondsLeft === null && (
                      <>
                        {liveState.kind === "student" && (
                        <div className={`mts-x-rec is-${liveState.kind}${answerWarn ? " is-warn" : ""}`}>
                          <div className="mts-x-rec-top">
                            <span className="mts-x-rec-label">
                              <span className="mts-x-rec-dot" aria-hidden="true" />
                              {liveState.kind === "student" ? "Recording" : "Examiner is speaking"}
                            </span>
                            {answerWindow && answerSec !== null ? (
                              <span className={`mts-x-rec-time${answerWarn ? " is-warn" : ""}`}>
                                {formatElapsed(answerSec)} <span>/ {formatElapsed(answerWindow.limitS)}</span>
                                {answerWarn && answerStopsIn !== null && <> · stops in {formatElapsed(answerStopsIn)}</>}
                              </span>
                            ) : (
                              <span className="mts-x-rec-time mts-x-rec-time--soft">Listen</span>
                            )}
                          </div>
                          <div className="mts-x-linewave-wrap">
                            <LiveWave active={voiceActive && !!answerWindow} />
                          </div>
                          {answerWindow && answerSec !== null && (
                            <div className={`mts-x-bar mts-x-bar--timed${part === 2 ? "" : " mts-x-bar--plain"}`} aria-hidden="true">
                              <i style={{ width: `${Math.min(100, (answerSec / answerWindow.limitS) * 100)}%` }} />
                              {part === 2 && (
                                <>
                                  <b />
                                  <em>1 minute</em>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                        )}
                        {answerWindow && answerSec !== null && (
                          <div className="mts-x-answer-foot">
                            <button type="button" className="mts-x-btn mts-x-btn--dark" onClick={moveOn}>
                              Finish answer
                            </button>
                            <span className={answerSec >= answerWindow.limitS && part !== 2 ? "is-warn" : ""}>
                              {part === 2
                                ? "Recording stops by itself at 2:00."
                                : answerSec >= answerWindow.limitS
                                ? "Your time is up — finish the sentence you are on."
                                : `You have ${formatElapsed(answerWindow.limitS)} for this answer.`}
                            </span>
                          </div>
                        )}
                      </>
                    )}

                    {reconnecting && (
                      <p className="mts-x-reconnect" role="status">
                        <AlertTriangle size={15} /> Connection lost. Reconnecting, please keep talking.
                      </p>
                    )}
                    {errorMsg && <p className="mts-x-error">{errorMsg}</p>}

                    <p className="mts-x-hint">
                      Don&apos;t close this tab or window while the test is running.
                    </p>
                  </div>
                </section>
              )}

              {stage === "saving" && (
                <section className="mts-x-card mts-x-card--narrow">
                  <div className="mts-x-card-head">
                    <span>Saving your test</span>
                  </div>
                  <div className="mts-x-card-body mts-x-center">
                    <Loader2 size={30} className="animate-spin mts-x-spin" aria-hidden="true" />
                    <h2 className="mts-x-headline">Saving your answers and recording</h2>
                    <p className="mts-x-help">This can take a moment on a slow connection. Don&apos;t close this window.</p>
                  </div>
                </section>
              )}

              {stage === "done" && (
                <section className="mts-x-card mts-x-card--narrow">
                  <div className="mts-x-card-head">
                    <span>Test ended</span>
                  </div>
                  <div className="mts-x-card-body mts-x-center">
                    <span className="mts-x-done-badge" aria-hidden="true">
                      <CheckCircle2 size={28} />
                    </span>
                    <h2 className="mts-x-headline">Your test has finished.</h2>
                    <p className="mts-x-help">
                      All of your answers have been stored. Your band score and feedback will appear on your dashboard
                      once they are ready.
                    </p>
                    <Link href="/mock-test" className="mts-x-btn mts-x-btn--green">
                      Continue
                    </Link>
                  </div>
                </section>
              )}
            </main>

            {(stage === "live" || stage === "connecting") && (
              <nav className="mts-x-tabs" aria-label="Test progress">
                {([1, 2, 3] as const).map((p) => {
                  const current = stage === "live" ? part : 1;
                  const state = p < current ? "done" : p === current ? "current" : "todo";
                  const asked = stage === "live" ? qCounts[p] : 0;
                  return (
                    <div key={p} className={`mts-x-tab is-${state}`} aria-current={state === "current" ? "step" : undefined}>
                      <span className="mts-x-tab-mark" aria-hidden="true">
                        {state === "done" ? <Check size={12} strokeWidth={3} /> : null}
                      </span>
                      <strong>Part {p}</strong>
                      {state === "done" && asked > 0 && <span>{asked} of {asked}</span>}
                      {state === "current" && (
                        <span className="mts-x-dots" aria-label={`${Math.max(0, asked - 1)} answered`}>
                          {Array.from({ length: Math.max(0, asked - 1) }).map((_, i) => (
                            <i key={i} className="is-done" />
                          ))}
                          <i className="is-now" />
                        </span>
                      )}
                      {state === "todo" && <span>{PART_META[p].tab}</span>}
                    </div>
                  );
                })}
              </nav>
            )}

            {confirmFinish && (
              <div className="mts-x-overlay" onClick={() => setConfirmFinish(false)}>
                <div
                  className="mts-x-dialog"
                  role="alertdialog"
                  aria-labelledby="mts-x-finish-title"
                  onClick={(e) => e.stopPropagation()}
                >
                  <h3 id="mts-x-finish-title">Finish the test now?</h3>
                  <p>
                    {part < 3
                      ? `You are still in Part ${part}. `
                      : ""}
                    Your answers so far will be saved, and you can&apos;t resume or retake this test afterwards.
                  </p>
                  <div className="mts-x-dialog-actions">
                    <button type="button" className="mts-x-btn" onClick={() => setConfirmFinish(false)}>
                      Keep going
                    </button>
                    <button
                      type="button"
                      className="mts-x-btn mts-x-btn--danger"
                      onClick={() => {
                        setConfirmFinish(false);
                        endTest();
                      }}
                    >
                      Finish test
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="mts-hero">
          <span className="mt-eyebrow">
            <span className="mt-dot" />
            Speaking Club
          </span>
          <h1>Weekly Mock Test</h1>
          <p className="bn">Take a speaking test once a week and track your progress.</p>
        </div>

        <div className={`mts-stage${stage === "pickSlot" ? " mts-stage-wide" : ""}`}>
          {(stage === "authChecking" || stage === "needsLogin") && (
            <div className="mts-panel mts-tinted mt-fade-up">
              <p className="mts-panel-sub bn">Checking your account...</p>
            </div>
          )}

          {stage === "noSubscription" && (
            <div className="mts-panel mt-fade-up">
              <p className="mts-panel-title">Mock Test is only for Speaking Club members.</p>
              <p className="mts-panel-sub bn">You haven&apos;t subscribed yet, or your membership has expired.</p>
              <Link href="/payment" className="mt-btn mt-primary" style={{ marginTop: 18 }}>
                Join Speaking Club
              </Link>
            </div>
          )}

          {(stage === "form" || stage === "checking") && (
            <form onSubmit={handleCheckIn} className="mts-panel mt-fade-up" style={{ textAlign: "left" }}>
              {email && (
                <p className="mts-note bn">
                  Signed in as: <strong>{email}</strong> &middot;{" "}
                  <Link href="/mock-test" className="mts-link">
                    Dashboard
                  </Link>
                </p>
              )}
              <p className="mts-note bn">
                This is your first time — just enter your name and phone once, we won&apos;t ask again for future tests.
              </p>

              <div className="mts-field">
                <label className="bn">Your name</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Rafi Ahmed"
                />
              </div>
              <div className="mts-field">
                <label className="bn">Phone number</label>
                <input
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="01XXXXXXXXX"
                />
              </div>

              {errorMsg && <p className="mts-error bn">{errorMsg}</p>}

              <button
                type="submit"
                disabled={stage === "checking"}
                className="mt-btn mt-primary"
                style={{ width: "100%", justifyContent: "center", marginTop: 4 }}
              >
                {stage === "checking" ? "Checking..." : "Check in"}
              </button>
            </form>
          )}

          {stage === "blocked" && (
            <div className="mts-panel mt-fade-up">
              <span className="mt-status mt-locked bn" style={{ margin: "0 auto 12px", width: "fit-content" }}>
                <Lock strokeWidth={2} size={12} />
                Locked
              </span>
              <p className="mts-panel-title">No mock test week is unlocked for you right now.</p>
              {nextEligibleAt && (
                <p className="mts-panel-sub bn">
                  Next week unlocks:{" "}
                  {new Date(nextEligibleAt).toLocaleString("en-US", {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </p>
              )}
              <button onClick={() => setStage("form")} className="mt-btn mt-ghost" style={{ marginTop: 18 }}>
                Go back
              </button>
            </div>
          )}

          {stage === "pickSlot" && (
            <div className="mts-panel mts-panel-wide mt-fade-up">
              <p className="mts-panel-title">Pick a time for your test</p>
              <p className="mts-panel-sub bn">Choose a day, then a time. Your slot is held once you book it.</p>

              {slotPickError && <p className="mts-error bn">{slotPickError}</p>}

              {bookingOpensOn && new Date(bookingOpensOn + "T00:00:00").getTime() > Date.now() - 86400000 && (
                <span className="mts-slot-banner bn">
                  <Calendar size={13} />
                  Slot booking opens{" "}
                  {new Date(bookingOpensOn + "T00:00:00").toLocaleDateString("en-US", {
                    weekday: "long",
                    month: "short",
                    day: "numeric",
                  })}
                </span>
              )}

              {slotOptionsLoading && availableSlotOptions.length === 0 ? (
                <p className="mts-slot-status bn">Loading available times…</p>
              ) : availableSlotOptions.length === 0 ? (
                <p className="mts-slot-status bn">No times available right now — please check back shortly.</p>
              ) : (
                <SlotPicker
                  slots={availableSlotOptions}
                  picking={slotPicking}
                  onConfirm={chooseSlot}
                  onCancel={() => setStage("form")}
                />
              )}
            </div>
          )}

          {stage === "waitingSlot" && slotStart && (
            <div className="mts-panel mt-fade-up">
              <div className="mts-orb-wrap mts-ready">
                <div className="mts-orb-ring" />
                <div className="mts-orb-core">
                  <Clock size={28} strokeWidth={2} />
                </div>
              </div>
              <p className="mts-panel-title">Your test slot is booked!</p>
              <p className="mts-panel-sub bn">
                {new Date(slotStart).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}
              </p>
              <p className="mts-panel-sub bn" style={{ marginTop: 6, fontWeight: 700 }}>
                Starts in {formatCountdown(Math.max(0, new Date(slotStart).getTime() - SLOT_JOIN_GRACE_MS - slotNowMs))}
              </p>
              <p className="mts-panel-sub bn" style={{ marginTop: 14, opacity: 0.7 }}>
                You don&apos;t need to keep this page open — come back around your slot time and
                &ldquo;Start Test&rdquo; will be ready for you.
              </p>
            </div>
          )}

          {stage === "ready" && (
            <div className="mts-panel mts-tinted mt-fade-up">
              <div className="mts-orb-wrap mts-ready">
                <div className="mts-orb-ring" />
                <div className="mts-orb-core">
                  <Mic size={28} strokeWidth={2} />
                </div>
              </div>
              <p className="mts-panel-title">You&apos;re ready for this week&apos;s test!</p>
              <p className="mts-panel-sub bn">Don&apos;t forget to allow microphone access.</p>
              {slotEnd && (
                <p className="mts-panel-sub bn" style={{ opacity: 0.7 }}>
                  Your slot runs until{" "}
                  {new Date(slotEnd).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })} —
                  start now to make the most of it.
                </p>
              )}
              {errorMsg && <p className="mts-error bn">{errorMsg}</p>}
              <button
                onClick={() => setShowInstructions(true)}
                className="mt-btn mt-primary"
                style={{ marginTop: 20 }}
              >
                <Mic size={15} />
                Start Test
              </button>
            </div>
          )}

        </div>
      </div>
    </>
  );
}
