"use client";

import { AdminShell } from "@/components/admin/admin-shell";
import { SearchBox, matchesSearch } from "@/components/admin/ui";
import { AdminChecking } from "@/components/admin/admin-nav";
import { useAdminSession } from "@/hooks/use-admin-access";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Users,
  UserPlus2,
  Table2,
  Mail,
  Upload,
  Wand2,
  X,
  Search,
  Loader2,
  CheckCircle2,
  XCircle,
  Pencil,
  Activity,
  Clock,
  MessageCircle,
  FileText,
  ChevronDown,
  ChevronUp,
  UserX,
  Copy,
  ShieldCheck,
} from "lucide-react";

// ---------------------------------------------------------------------------
// PHASE 4 — Admin Panel: Assignment (plan §9 Phase 4 / §5 items 1-3).
// "Rooms & Shifts" and "Assign Students" are wired to the real Phase 1
// schema via /api/admin/speaking-club/*.
//
// PHASE 5 — Partner-Absent Handling (plan §9 Phase 5 / §4). "Alerts" is
// now wired to live detection (/api/admin/speaking-club/alerts,
// .../alerts/resolve) instead of Phase 0's mock data, plus a standalone
// proactive-reassignment form (.../reassign-proactive) for §4.5's
// planned-conflict flow.
//
// PHASE 7 — Monitoring & Hardening (plan §9 Phase 7 / §7). New
// "Monitoring" tab, reading /api/admin/speaking-club/monitoring: real TURN
// relay usage (getStats()-based, logged by hooks/use-speaking-room-call.ts
// since this pass) against Cloudflare's 1000 GB/month free quota, and real
// reassignment frequency (from Phase 5's existing speaking_reassignments
// audit log) — the two things plan §9 Phase 7 says to watch post-launch.
//
// FEEDBACK VIEWER GAP-FIX — Monitoring only ever showed aggregate pipeline
// health (status counts, daily volume, a handful of recent failures), not
// any specific student's actual feedback text. New "Feedback" tab, reading
// /api/admin/speaking-club/feedback (lib/speaking-feedback-db.ts): search
// by student, filter by status, browse feedback_summary + the per-mistake
// breakdown for any session.
//
// ATTENDANCE GAP-FIX — the admin assigns each room+shift's duo by hand but
// had no way to see who'd stopped showing up without checking every room
// individually. New "Attendance" tab, reading
// /api/admin/speaking-club/attendance (lib/speaking-club-attendance.ts's
// getAttendanceRoster): cross-references those manual assignments against
// qualified speaking_attendance rows, surfacing name+gmail for anyone with
// zero attended sessions in the chosen window.
// ---------------------------------------------------------------------------

type ShiftRow = {
  shift_id: string;
  room_id: string;
  room_code: string;
  room_status: "active" | "inactive";
  shift_number: 1 | 2 | 3;
  passkey: string;
  start_time: string;
  end_time: string;
  username1: string | null;
  username2: string | null;
  temp_username: string | null;
  username1_name: string | null;
  username2_name: string | null;
  temp_username_name: string | null;
};

type ClubUser = { email: string; name: string | null; subscription_active: boolean; member_group?: string | null };

/** Small label for the group an admin put this student in (/admin/members) — how the admin recognises the picked batch. */
function GroupBadge({ group }: { group?: string | null }) {
  if (!group) return null;
  return (
    <span className="ml-1.5 rounded-full border border-leaf-300 bg-leaf-100 px-1.5 py-0.5 align-middle text-[10px] font-semibold text-leaf-700">
      {group}
    </span>
  );
}

// Real shape returned by GET /api/admin/speaking-club/alerts — see that
// route for how these get built (Phase 5, plan §4.1/§4.2).
type ReassignTarget = { shiftId: string; roomCode: string; shiftNumber: 1 | 2 | 3 };

type AlertRow = {
  id: string;
  shiftId: string;
  roomCode: string;
  shiftNumber: 1 | 2 | 3;
  presentUsername: string;
  presentName: string;
  absentUsername: string | null;
  absentName: string | null;
  detectedAt: string;
  emptyRoomTargets: ReassignTarget[];
  thirdPersonTargets: ReassignTarget[];
};

function waitedMinutes(detectedAt: string): number {
  const mins = Math.floor((Date.now() - new Date(detectedAt).getTime()) / 60000);
  return mins > 0 ? mins : 0;
}

type Tab = "alerts" | "rooms" | "assign" | "monitoring" | "shift-times" | "topics" | "feedback" | "attendance" | "health";

// Real shape returned by GET /api/admin/speaking-club/monitoring (Phase 7).
type TurnUsageDailySummary = { date: string; callCount: number; relayedCallCount: number; relayGb: number };
type MonitoringData = {
  turnUsage: {
    daily: TurnUsageDailySummary[];
    totalCalls: number;
    totalRelayedCalls: number;
    totalRelayGb: number;
    relayRatePercent: number;
    monthRelayGb: number;
    quotaGb: number;
  };
  reassignmentFrequency: {
    totalLast30Days: number;
    partnerAbsentLast30Days: number;
    proactiveLast30Days: number;
    openAlertsRightNow: number;
  };
  // AI Feedback plan §6 Phase G — see lib/speaking-feedback-monitoring.ts
  speakingFeedback: {
    statusCounts: { pending: number; processing: number; done: number; failed: number };
    dailyVolume: { date: string; count: number }[];
    recentFailures: { id: string; studentUsername: string; attemptCount: number; createdAt: string }[];
  };
  // End-of-session quick rating — see lib/speaking-club-ratings.ts
  sessionRatings: {
    total: number;
    average: number | null;
    distribution: [number, number, number, number, number];
    pairAgain: { yes: number; maybe: number; no: number; unanswered: number };
    needsAttention: {
      id: string;
      raterName: string;
      partnerNames: string[];
      roomCode: string | null;
      shiftNumber: number | null;
      sessionDate: string;
      rating: number;
      wouldPairAgain: "yes" | "maybe" | "no" | null;
      createdAt: string;
    }[];
  };
};

function shiftLabel(s: Pick<ShiftRow, "room_code" | "shift_number" | "start_time" | "end_time">) {
  return `${s.room_code} · Shift ${s.shift_number} (${s.start_time.slice(0, 5)}–${s.end_time.slice(0, 5)})`;
}

export default function AdminSpeakingClubPage() {
  const [secret, setSecret] = useState("");
  const [unlocked, setUnlocked] = useState(false);

  // An account the owner linked on /admin/staff opens this page without pasting a key:
  // the server checks the signed-in account on every request (see lib/admin-auth.ts).
  const adminSession = useAdminSession("speaking-club");
  useEffect(() => {
    if (adminSession.allowed) setUnlocked(true);
  }, [adminSession.allowed]);
  const [tab, setTab] = useState<Tab>("rooms");
  const [reassigning, setReassigning] = useState<AlertRow | null>(null);
  const [alertQuery, setAlertQuery] = useState("");

  const [alerts, setAlerts] = useState<AlertRow[] | null>(null);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [alertsError, setAlertsError] = useState<string | null>(null);

  const [shifts, setShifts] = useState<ShiftRow[] | null>(null);
  const [shiftsLoading, setShiftsLoading] = useState(false);
  const [shiftsError, setShiftsError] = useState<string | null>(null);

  const [editingShift, setEditingShift] = useState<ShiftRow | null>(null);

  const [monitoring, setMonitoring] = useState<MonitoringData | null>(null);
  const [monitoringLoading, setMonitoringLoading] = useState(false);
  const [monitoringError, setMonitoringError] = useState<string | null>(null);

  // Phase 7 — loaded lazily the first time the Monitoring tab is opened,
  // same lazy-load-on-first-view pattern as loadShifts/loadAlerts above.
  async function loadMonitoring() {
    setMonitoringLoading(true);
    setMonitoringError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/monitoring", { headers: { "x-admin-secret": secret } });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading monitoring data");
      setMonitoring(data as MonitoringData);
    } catch (e: any) {
      setMonitoringError(e.message ?? "There was a problem loading monitoring data");
    } finally {
      setMonitoringLoading(false);
    }
  }

  async function loadShifts() {
    setShiftsLoading(true);
    setShiftsError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/shifts", { headers: { "x-admin-secret": secret } });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading shifts");
      setShifts(data.shifts as ShiftRow[]);
    } catch (e: any) {
      setShiftsError(e.message ?? "There was a problem loading shifts");
    } finally {
      setShiftsLoading(false);
    }
  }

  // Phase 5 (plan §9 / §4.1) — GET /alerts runs detection inline, so this
  // is always a fresh read even without a cron/scheduler configured yet
  // (see app/api/cron/speaking-club-alerts/route.ts for the background
  // version of the same detection pass).
  async function loadAlerts() {
    setAlertsLoading(true);
    setAlertsError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/alerts", { headers: { "x-admin-secret": secret } });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading alerts");
      setAlerts(data.alerts as AlertRow[]);
    } catch (e: any) {
      setAlertsError(e.message ?? "There was a problem loading alerts");
    } finally {
      setAlertsLoading(false);
    }
  }

  useEffect(() => {
    if (unlocked && shifts === null) {
      loadShifts();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked]);

  useEffect(() => {
    if (unlocked && alerts === null) {
      loadAlerts();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked]);

  // Phase 7 — loads once, the first time the admin opens the Monitoring
  // tab (not on unlock, unlike shifts/alerts — this data changes slowly,
  // no need to fetch it before it's ever looked at).
  useEffect(() => {
    if (unlocked && tab === "monitoring" && monitoring === null && !monitoringLoading) {
      loadMonitoring();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked, tab]);

  // Poll while the Alerts tab is open, so a lonely-student alert appears
  // within a minute or two without the admin needing to click around —
  // stops as soon as they leave the tab (no point polling in the
  // background here; the cron route is what covers "nobody has the panel
  // open at all").
  useEffect(() => {
    if (!unlocked || tab !== "alerts") return;
    const id = setInterval(loadAlerts, 60_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked, tab]);

  const rooms = useMemo(() => {
    if (!shifts) return [];
    const byRoom = new Map<string, { room_code: string; status: string; shifts: (ShiftRow | undefined)[] }>();
    for (const s of shifts) {
      if (!byRoom.has(s.room_code)) {
        byRoom.set(s.room_code, { room_code: s.room_code, status: s.room_status, shifts: [undefined, undefined, undefined] });
      }
      byRoom.get(s.room_code)!.shifts[s.shift_number - 1] = s;
    }
    return Array.from(byRoom.values()).sort((a, b) => a.room_code.localeCompare(b.room_code));
  }, [shifts]);

  if (!unlocked && adminSession.checking) return <AdminChecking />;

  if (!unlocked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-cream px-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setUnlocked(true);
          }}
          className="bg-white rounded-2xl p-6 border border-leaf-300 w-full max-w-sm"
        >
          <label className="block text-sm font-medium mb-1">Access key</label>
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="w-full rounded-xl border border-leaf-300 px-4 py-3 mb-4"
            placeholder="Access key"
          />
          <button className="w-full rounded-full py-3 font-bold text-white bg-leaf-600">Enter</button>
        </form>
      </div>
    );
  }

  return (
    <AdminShell current="speaking-club" title="Speaking Club" width="max-w-6xl">

        {/* Tabs */}
        <div className="mb-6 flex gap-2 overflow-x-auto pb-1">
          <Link
            href="/admin/speaking-club/group-assign"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-leaf-500 bg-white px-4 py-2 text-sm font-semibold text-leaf-700 hover:bg-leaf-100"
          >
            <UserPlus2 size={14} /> Assign a group
          </Link>
          <TabButton active={tab === "rooms"} onClick={() => setTab("rooms")} icon={<Table2 size={14} />}>
            Rooms &amp; Shifts
          </TabButton>
          <TabButton active={tab === "assign"} onClick={() => setTab("assign")} icon={<Users size={14} />}>
            Assign Students
          </TabButton>
          <TabButton active={tab === "alerts"} onClick={() => setTab("alerts")} icon={<AlertTriangle size={14} />}>
            Alerts {alerts && alerts.length > 0 && (
              <span className="ml-1 rounded-full bg-red-600 px-1.5 text-[11px] text-white">{alerts.length}</span>
            )}
          </TabButton>
          <TabButton active={tab === "monitoring"} onClick={() => setTab("monitoring")} icon={<Activity size={14} />}>
            Monitoring
          </TabButton>
          <TabButton active={tab === "shift-times"} onClick={() => setTab("shift-times")} icon={<Clock size={14} />}>
            Shift Times
          </TabButton>
          <TabButton active={tab === "topics"} onClick={() => setTab("topics")} icon={<MessageCircle size={14} />}>
            Topic &amp; Cue Cards
          </TabButton>
          <TabButton active={tab === "feedback"} onClick={() => setTab("feedback")} icon={<FileText size={14} />}>
            Feedback
          </TabButton>
          <TabButton active={tab === "attendance"} onClick={() => setTab("attendance")} icon={<UserX size={14} />}>
            Attendance
          </TabButton>
          <TabButton active={tab === "health"} onClick={() => setTab("health")} icon={<ShieldCheck size={14} />}>
            Health
          </TabButton>
        </div>

        {tab === "rooms" && (
          <RoomsTab
            rooms={rooms}
            loading={shiftsLoading}
            error={shiftsError}
            secret={secret}
            onEdit={(s) => setEditingShift(s)}
            onRetry={loadShifts}
          />
        )}

        {tab === "assign" && (
          <AssignTab secret={secret} shifts={shifts} shiftsLoading={shiftsLoading} onShiftsChanged={loadShifts} />
        )}

        {tab === "alerts" && (
          <div className="space-y-6">
            <div className="space-y-3">

              {alertsLoading && alerts === null && (
                <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
                  <Loader2 size={16} className="animate-spin" /> Loading…
                </div>
              )}

              {alertsError && (
                <div className="bg-white rounded-2xl border border-red-200 bg-red-50/60 p-6 text-center text-sm">
                  <p className="text-red-600 mb-3">{alertsError}</p>
                  <button onClick={loadAlerts} className="rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2">
                    Try again
                  </button>
                </div>
              )}

              {alerts && alerts.length === 0 && !alertsError && (
                <div className="bg-white rounded-2xl border border-leaf-300 p-6 text-center text-sm text-black/50">
                  No alerts.
                </div>
              )}

              {alerts && alerts.length > 0 && (
                <SearchBox value={alertQuery} onChange={setAlertQuery} placeholder="Search room or student" className="max-w-sm" />
              )}

              {alerts?.filter((a) => matchesSearch(alertQuery, a.roomCode, a.presentName, a.absentName)).map((a) => (
                <div
                  key={a.id}
                  className="bg-white rounded-2xl border border-amber-300 bg-amber-50/60 p-4 flex items-center justify-between gap-4 flex-wrap"
                >
                  <div className="flex items-start gap-3">
                    <AlertTriangle size={18} className="text-amber-600 mt-0.5 shrink-0" />
                    <div>
                      <p className="font-semibold text-sm">
                        {a.roomCode} (Shift {a.shiftNumber}) — only {a.presentName} has joined ({waitedMinutes(a.detectedAt)}+ minutes)
                      </p>
                      <p className="text-xs text-black/50 mt-0.5">
                        {a.absentName ?? "Partner"} hasn&apos;t joined.
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => setReassigning(a)}
                    className="flex items-center gap-1.5 rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2 shrink-0"
                  >
                    <UserPlus2 size={13} />
                    Reassign
                  </button>
                </div>
              ))}
            </div>

            <ProactiveReassignForm secret={secret} shifts={shifts} />
          </div>
        )}

        {tab === "monitoring" && (
          <MonitoringTab data={monitoring} loading={monitoringLoading} error={monitoringError} onRetry={loadMonitoring} />
        )}

        {tab === "shift-times" && (
          <ShiftTimesTab secret={secret} shifts={shifts} onSaved={loadShifts} />
        )}

        {tab === "topics" && <TopicsTab secret={secret} />}

        {tab === "feedback" && <FeedbackTab secret={secret} />}

        {tab === "health" && <HealthTab secret={secret} />}

        {tab === "attendance" && <AttendanceTab secret={secret} />}

      {reassigning && (
        <ReassignModal
          secret={secret}
          alert={reassigning}
          onClose={() => setReassigning(null)}
          onDone={() => {
            setReassigning(null);
            loadAlerts();
          }}
        />
      )}

      {editingShift && (
        <ShiftAssignModal
          secret={secret}
          shift={editingShift}
          onClose={() => setEditingShift(null)}
          onSaved={() => {
            setEditingShift(null);
            loadShifts();
          }}
        />
      )}
    </AdminShell>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold transition-colors ${
        active ? "bg-leaf-600 text-white" : "bg-white text-black/60 border border-leaf-300"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Shift Times tab — fix for a reported gap: admin had no way to set/change
// WHEN each shift (1, 2, 3) actually runs. Times were only ever set once,
// via the seed data in sql/schema.sql (17:00–18:00 / 18:00–19:00 /
// 19:00–20:00), with no UI to change them afterward.
//
// One row per shift number (not per room) — saving updates all 50 rooms'
// matching shift at once, since a "shift" is meant to be the same
// real-world time slot across every room. See updateShiftTimesForAll() in
// lib/speaking-club-db.ts for the DB side of this.
// ---------------------------------------------------------------------------
function ShiftTimesTab({
  secret,
  shifts,
  onSaved,
}: {
  secret: string;
  shifts: ShiftRow[] | null;
  onSaved: () => void;
}) {
  const shiftNumbers: (1 | 2 | 3)[] = [1, 2, 3];

  // Current times, read from any one row per shift_number (they should all
  // match within a shift_number, since this tab is the only writer for them).
  const currentTimes = useMemo(() => {
    const map: Record<number, { start: string; end: string }> = {};
    for (const n of shiftNumbers) {
      const row = shifts?.find((s) => s.shift_number === n);
      map[n] = { start: row?.start_time?.slice(0, 5) ?? "", end: row?.end_time?.slice(0, 5) ?? "" };
    }
    return map;
  }, [shifts]);

  const [drafts, setDrafts] = useState<Record<number, { start: string; end: string }>>({});
  const [savingShift, setSavingShift] = useState<number | null>(null);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [savedFlash, setSavedFlash] = useState<number | null>(null);

  function draftFor(n: number) {
    return drafts[n] ?? currentTimes[n] ?? { start: "", end: "" };
  }

  async function save(n: 1 | 2 | 3) {
    const d = draftFor(n);
    setSavingShift(n);
    setErrors((prev) => ({ ...prev, [n]: "" }));
    try {
      const res = await fetch("/api/admin/speaking-club/shift-times", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ shiftNumber: n, startTime: d.start, endTime: d.end }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to save");
      setSavedFlash(n);
      setTimeout(() => setSavedFlash((cur) => (cur === n ? null : cur)), 2000);
      onSaved();
    } catch (e: any) {
      setErrors((prev) => ({ ...prev, [n]: e.message ?? "Failed to save" }));
    } finally {
      setSavingShift(null);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-6">

      <div className="space-y-4">
        {shiftNumbers.map((n) => {
          const d = draftFor(n);
          return (
            <div key={n} className="flex flex-wrap items-end gap-3 border-b border-leaf-300/60 pb-4 last:border-0 last:pb-0">
              <div className="font-semibold text-sm w-20 shrink-0">Shift {n}</div>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-black/40">Start time</span>
                <input
                  type="time"
                  value={d.start}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [n]: { ...draftFor(n), start: e.target.value } }))}
                  className="rounded-xl border border-leaf-300 px-3 py-2 text-sm"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-black/40">End time</span>
                <input
                  type="time"
                  value={d.end}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [n]: { ...draftFor(n), end: e.target.value } }))}
                  className="rounded-xl border border-leaf-300 px-3 py-2 text-sm"
                />
              </label>

              <button
                onClick={() => save(n)}
                disabled={savingShift === n || !d.start || !d.end}
                className="flex items-center gap-1.5 rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2.5 disabled:opacity-50"
              >
                {savingShift === n && <Loader2 size={13} className="animate-spin" />}
                Save Shift {n}
              </button>

              {savedFlash === n && (
                <span className="flex items-center gap-1 text-xs text-green-700">
                  <CheckCircle2 size={13} /> Saved
                </span>
              )}
              {errors[n] && <span className="text-xs text-red-600">{errors[n]}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Topic & Cue Cards tab — sets the day's speaking topic and the pool of
// cue-card questions the call room (app/speaking-club/room/[code]/page.tsx)
// rotates through automatically, so a 1-hour call has something to talk
// about instead of running out of things to say. Saving here replaces the
// whole set of cards — there's no history, just "today's" set.
// ---------------------------------------------------------------------------
function TopicsTab({ secret }: { secret: string }) {
  const [qSearch, setQSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [topicTitle, setTopicTitle] = useState("");
  const [rotationMinutes, setRotationMinutes] = useState(8);
  const [questions, setQuestions] = useState<string[]>([""]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/admin/speaking-club/cue-cards", { headers: { "x-admin-secret": secret } })
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        setTopicTitle(data.topicTitle ?? "");
        setRotationMinutes(data.rotationMinutes ?? 8);
        setQuestions(data.cards?.length ? data.cards.map((c: { questionText: string }) => c.questionText) : [""]);
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateQuestion(i: number, value: string) {
    setQuestions((prev) => prev.map((q, idx) => (idx === i ? value : q)));
  }

  function addQuestion() {
    setQuestions((prev) => [...prev, ""]);
  }

  function removeQuestion(i: number) {
    setQuestions((prev) => prev.filter((_, idx) => idx !== i));
  }

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch("/api/admin/speaking-club/cue-cards", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ topicTitle, rotationMinutes, questions }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not save.");
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e.message ?? "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
        <Loader2 size={16} className="animate-spin" /> Loading…
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-6">

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="text-xs font-medium text-black/60">Topic title</span>
          <input
            type="text"
            value={topicTitle}
            onChange={(e) => setTopicTitle(e.target.value)}
            placeholder="e.g. Travel"
            className="rounded-xl border border-leaf-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-black/60">Rotate every (minutes)</span>
          <input
            type="number"
            min={1}
            max={60}
            value={rotationMinutes}
            onChange={(e) => setRotationMinutes(Number(e.target.value))}
            className="rounded-xl border border-leaf-300 px-3 py-2 text-sm"
          />
        </label>
      </div>

      <div className="space-y-3 mb-4">
        <span className="text-xs font-medium text-black/60">Cue-card questions</span>
        <SearchBox value={qSearch} onChange={setQSearch} placeholder="Search questions" className="max-w-sm" />
        {questions.map((q, i) => !matchesSearch(qSearch, q) ? null : (
          <div key={i} className="flex items-start gap-2">
            <span className="mt-2.5 w-5 shrink-0 text-xs text-black/30">{i + 1}.</span>
            <textarea
              value={q}
              onChange={(e) => updateQuestion(i, e.target.value)}
              placeholder="e.g. Describe a time you traveled somewhere new."
              rows={2}
              className="flex-1 rounded-xl border border-leaf-300 px-3 py-2 text-sm"
            />
            <button
              type="button"
              onClick={() => removeQuestion(i)}
              disabled={questions.length <= 1}
              aria-label="Remove question"
              className="mt-2 shrink-0 text-black/30 hover:text-red-600 disabled:opacity-30"
            >
              <XCircle size={18} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={addQuestion}
          className="flex items-center gap-1.5 rounded-full border border-leaf-300 px-3 py-1.5 text-xs font-semibold text-black/70 hover:bg-leaf-100"
        >
          + Add question
        </button>
      </div>

      {error && <p className="text-xs text-red-600 mb-3">{error}</p>}

      <div className="flex items-center gap-3">
        <button
          onClick={save}
          disabled={saving}
          className="flex items-center gap-1.5 rounded-full bg-leaf-600 text-white text-xs font-semibold px-5 py-2.5 disabled:opacity-50"
        >
          {saving && <Loader2 size={13} className="animate-spin" />}
          Save
        </button>
        {saved && (
          <span className="flex items-center gap-1 text-xs text-green-700">
            <CheckCircle2 size={13} /> Saved
          </span>
        )}
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Feedback tab — gap-fix (see file header). Browse every student's AI
// speaking feedback: search by student email, filter by pipeline status,
// and expand any session to see its full feedback_summary plus the
// per-mistake breakdown mentors otherwise only see filtered by category
// in mistake_logs. Self-contained (loads on mount, re-loads on filter
// change), same pattern as TopicsTab above — only needs `secret`.
// ---------------------------------------------------------------------------

type AdminFeedbackMistake = { id: string; category: string; description: string };
type AdminFeedbackItem = {
  id: string;
  shiftId: string | null;
  studentUsername: string;
  topicTitle: string | null;
  feedbackSummary: string | null;
  mistakeCount: number;
  status: "pending" | "processing" | "done" | "failed";
  createdAt: string;
  processedAt: string | null;
  mistakes: AdminFeedbackMistake[];
};

const FEEDBACK_STATUS_FILTERS: { key: "all" | AdminFeedbackItem["status"]; label: string }[] = [
  { key: "all", label: "All" },
  { key: "done", label: "Done" },
  { key: "pending", label: "Pending" },
  { key: "processing", label: "Processing" },
  { key: "failed", label: "Failed" },
];

const FEEDBACK_STATUS_COLOR: Record<AdminFeedbackItem["status"], string> = {
  done: "bg-white border border-leaf-500 text-leaf-700",
  pending: "bg-yellow-100 text-yellow-700",
  processing: "bg-blue-100 text-blue-700",
  failed: "bg-red-100 text-red-700",
};

const FEEDBACK_CATEGORY_LABEL: Record<string, string> = {
  grammar: "Grammar",
  vocabulary: "Vocabulary",
  pronunciation: "Pronunciation",
  fluency: "Fluency",
  coherence: "Coherence",
};

function FeedbackTab({ secret }: { secret: string }) {
  const [items, setItems] = useState<AdminFeedbackItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | AdminFeedbackItem["status"]>("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState(""); // debounced/submitted value actually sent to the API
  const [expandedId, setExpandedId] = useState<string | null>(null);

  async function load(cursor: string | null, replace: boolean) {
    if (replace) {
      setLoading(true);
      setError(null);
    } else {
      setLoadingMore(true);
    }
    try {
      const params = new URLSearchParams();
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (search.trim()) params.set("q", search.trim());
      if (cursor) params.set("cursor", cursor);
      const res = await fetch(`/api/admin/speaking-club/feedback?${params.toString()}`, {
        headers: { "x-admin-secret": secret },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading feedback");
      setItems((prev) => (replace ? data.items : [...prev, ...data.items]));
      setNextCursor(data.nextCursor ?? null);
    } catch (e: any) {
      setError(e.message ?? "There was a problem loading feedback");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }

  // Re-fetches from the top whenever the status filter or the submitted
  // search term changes — including the very first mount.
  useEffect(() => {
    load(null, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, search]);

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl border border-leaf-300 p-4 flex flex-col sm:flex-row gap-3 sm:items-center">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(searchInput);
          }}
          className="flex-1 flex items-center gap-2 rounded-xl border border-leaf-300 px-3 py-2"
        >
          <Search size={14} className="text-black/40 shrink-0" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search by student email…"
            className="flex-1 text-sm outline-none"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => {
                setSearchInput("");
                setSearch("");
              }}
              aria-label="Clear search"
              className="text-black/30 hover:text-black/60"
            >
              <X size={14} />
            </button>
          )}
        </form>
        <div className="flex gap-1.5 flex-wrap">
          {FEEDBACK_STATUS_FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => setStatusFilter(f.key)}
              className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                statusFilter === f.key ? "bg-leaf-600 text-white" : "bg-cream text-black/60 hover:bg-leaf-100"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
          <Loader2 size={16} className="animate-spin" /> Loading…
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-red-200 bg-red-50/60 p-6 text-center text-sm">
          <p className="text-red-600 mb-3">{error}</p>
          <button onClick={() => load(null, true)} className="rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2">
            Try again
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="bg-white rounded-2xl border border-leaf-300 p-10 text-center text-sm text-black/50">
          No feedback matches {search.trim() || statusFilter !== "all" ? "these filters" : "yet"}.
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const expanded = expandedId === item.id;
            return (
              <div key={item.id} className="bg-white rounded-2xl border border-leaf-300 overflow-hidden">
                <button
                  onClick={() => setExpandedId(expanded ? null : item.id)}
                  className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold truncate">{item.studentUsername}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${FEEDBACK_STATUS_COLOR[item.status]}`}>
                        {item.status}
                      </span>
                      {item.topicTitle && (
                        <span className="rounded-full bg-cream px-2 py-0.5 text-[11px] text-black/60">{item.topicTitle}</span>
                      )}
                    </div>
                    <p className="text-[11px] text-black/40 mt-0.5">
                      {new Date(item.createdAt).toLocaleString()} · {item.mistakeCount} mistake{item.mistakeCount === 1 ? "" : "s"}
                    </p>
                  </div>
                  {expanded ? <ChevronUp size={16} className="shrink-0 text-black/40" /> : <ChevronDown size={16} className="shrink-0 text-black/40" />}
                </button>

                {expanded && (
                  <div className="border-t border-leaf-300 px-4 py-3 space-y-3">
                    {item.feedbackSummary ? (
                      <p className="whitespace-pre-line text-sm text-black/80 leading-relaxed">{item.feedbackSummary}</p>
                    ) : (
                      <p className="text-sm text-black/40 italic">
                        {item.status === "failed" ? "This session failed to generate feedback." : "No feedback summary yet."}
                      </p>
                    )}

                    {item.mistakes.length > 0 && (
                      <div className="space-y-1.5">
                        {item.mistakes.map((m) => (
                          <div key={m.id} className="flex items-start gap-2 text-xs">
                            <span className="shrink-0 rounded-full bg-cream px-2 py-0.5 font-semibold text-black/60">
                              {FEEDBACK_CATEGORY_LABEL[m.category] ?? m.category}
                            </span>
                            <span className="text-black/70">{m.description}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {nextCursor && (
            <div className="flex justify-center pt-2">
              <button
                onClick={() => load(nextCursor, false)}
                disabled={loadingMore}
                className="flex items-center gap-1.5 rounded-full border border-leaf-300 px-4 py-2 text-xs font-semibold text-black/70 hover:bg-leaf-100 disabled:opacity-50"
              >
                {loadingMore && <Loader2 size={13} className="animate-spin" />}
                Load more
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Attendance tab — gap-fix (see file header). The admin assigns each
// room+shift's duo by hand; this surfaces who's since stopped showing
// up, and how long the ones who DO show up actually talk — summed
// across any slot they passed through that day (a reassignment
// mid-session shouldn't split someone's real total across two
// under-the-floor fragments). Headline is the zero-attendance list
// (name + gmail, copyable in one click for a follow-up email); the full
// roster below it for everyone's actual talk time.
// ---------------------------------------------------------------------------

type AttendanceEntry = {
  username: string;
  name: string | null;
  roomCode: string;
  shiftNumber: 1 | 2 | 3;
  attendedInWindow: number;
  lastAttendedDate: string | null;
  totalMinutesInWindow: number;
  dailyBreakdown: { date: string; minutes: number }[];
  subscriptionStart: string | null;
  subscriptionEnd: string | null;
  subscriptionActive: boolean;
  memberGroup: string | null;
};

type StudentLookupResult = {
  username: string;
  name: string | null;
  windowDays: number;
  rangeStart: string;
  rangeEnd: string;
  today: string;
  current: { roomCode: string; shiftNumber: 1 | 2 | 3 } | null;
  totalMinutesInWindow: number;
  attendedInWindow: number;
  dailyBreakdown: { date: string; minutes: number }[];
  overall: { currentStreak: number; longestStreak: number; last7Days: number; totalSessions: number; attendedToday: boolean };
  subscriptionStart: string | null;
  subscriptionEnd: string | null;
  subscriptionActive: boolean;
  memberGroup: string | null;
};

const ATTENDANCE_WINDOW_OPTIONS = [7, 14, 30];

/** "2026-09-24T..." -> "24 Sep" — compact, no year (all these dates are recent by construction). */
function formatShortDate(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

// Mirrors MIN_ATTEND_SECONDS/60 in lib/speaking-club-attendance.ts (that
// file is server-only — supabaseServer — so its constant can't be
// imported here; keep these two in sync if the floor ever changes).
const ATTENDED_MINUTES_FLOOR = 5;

// Small inline calendar strip — one square per day in the window, oldest
// to newest, colored by minutes actually talked that day (already
// merged across any slot switch — see file header): gray = 0 minutes,
// amber = talked but under the 5-minute floor, green = attended.
function DailyDots({ entries }: { entries: { date: string; minutes: number }[] }) {
  return (
    <div className="flex gap-[2px]">
      {entries.map((e) => (
        <div
          key={e.date}
          title={`${e.date}: ${e.minutes}m`}
          className={`h-2.5 w-2.5 rounded-[2px] ${
            e.minutes === 0 ? "bg-black/10" : e.minutes < ATTENDED_MINUTES_FLOOR ? "bg-amber-300" : "bg-emerald-500"
          }`}
        />
      ))}
    </div>
  );
}

/** Client-side-only guess at "today" in Asia/Dhaka, just to seed the date picker's default/max — the server is the real source of truth for what today means. */
function todayDhakaGuess(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" });
}

function StatBox({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-cream px-3 py-2 text-center">
      <p className="text-sm font-semibold">{value}</p>
      <p className="text-[10px] text-black/40">{label}</p>
    </div>
  );
}

// Search-by-email counterpart to the assigned-roster view below: works for
// ANY student who has ever had an attendance row, current room/shift
// assignment or not — reads /api/admin/speaking-club/attendance/student.
function StudentLookup({ secret }: { secret: string }) {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<StudentLookupResult | null>(null);

  async function search(e?: React.FormEvent) {
    e?.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/admin/speaking-club/attendance/student?email=${encodeURIComponent(trimmed)}`, {
        headers: { "x-admin-secret": secret },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading this student");
      setResult(data);
    } catch (err: any) {
      setError(err.message ?? "There was a problem loading this student");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-4 space-y-3">
      <div>
        <p className="font-display text-base font-semibold">Look up a student</p>
      </div>
      <form onSubmit={search} className="flex gap-2">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="student@email.com"
          className="flex-1 rounded-full border border-leaf-300 px-3 py-1.5 text-xs outline-none focus:border-black/30"
        />
        <button
          type="submit"
          disabled={loading || !email.trim()}
          className="flex shrink-0 items-center gap-1.5 rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-1.5 disabled:opacity-40"
        >
          {loading ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
          Search
        </button>
      </form>

      {error && <p className="text-xs text-red-600">{error}</p>}

      {result && (
        <div className="border-t border-leaf-300 pt-3 space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="min-w-0">
              <p className="text-sm font-semibold truncate">{result.name ?? result.username}<GroupBadge group={result.memberGroup} /></p>
              <p className="text-[11px] text-black/40 truncate">{result.username}</p>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-black/50 flex-wrap">
              {result.current ? (
                <span className="rounded-full bg-cream px-2 py-0.5">
                  {result.current.roomCode} · Shift {result.current.shiftNumber}
                </span>
              ) : (
                <span className="rounded-full bg-cream px-2 py-0.5">Not currently assigned</span>
              )}
              <span>
                Membership: {formatShortDate(result.subscriptionStart)} → {formatShortDate(result.subscriptionEnd)}
                {!result.subscriptionActive && <span className="text-red-500"> (inactive)</span>}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <StatBox label={`Talked (${result.windowDays}d)`} value={`${result.totalMinutesInWindow}m`} />
            <StatBox label={`Attended (${result.windowDays}d)`} value={`${result.attendedInWindow}/${result.windowDays}`} />
            <StatBox label="Current streak" value={String(result.overall.currentStreak)} />
            <StatBox label="Best streak" value={String(result.overall.longestStreak)} />
            <StatBox label="All-time sessions" value={String(result.overall.totalSessions)} />
          </div>

          <div>
            <p className="text-[11px] text-black/40 mb-1">
              Daily ({result.rangeStart} → {result.rangeEnd}, newest first)
            </p>
            <div className="max-h-64 overflow-y-auto overflow-x-auto rounded-xl border border-leaf-300/60">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white">
                  <tr className="text-left text-black/40 border-b border-leaf-300">
                    <th className="px-3 py-1.5 font-medium">Date</th>
                    <th className="px-3 py-1.5 font-medium">Minutes talked</th>
                    <th className="px-3 py-1.5 font-medium">Attended</th>
                  </tr>
                </thead>
                <tbody>
                  {[...result.dailyBreakdown].reverse().map((d) => (
                    <tr key={d.date} className="border-b border-leaf-300/60 last:border-0">
                      <td className="px-3 py-1">{d.date}</td>
                      <td className="px-3 py-1">{d.minutes}m</td>
                      <td className="px-3 py-1">
                        {d.minutes >= ATTENDED_MINUTES_FLOOR ? (
                          <span className="text-emerald-600 font-semibold">Yes</span>
                        ) : d.minutes > 0 ? (
                          <span className="text-amber-600">Under floor</span>
                        ) : (
                          <span className="text-black/30">No</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Display-only heuristic for the "New member" badge — a subscription
// that started this recently gets the benefit of the doubt on the
// zero-attendance list (see the caveat this whole feature grew out of).
const NEW_MEMBER_THRESHOLD_DAYS = 5;

function AttendanceTab({ secret }: { secret: string }) {
  const [mode, setMode] = useState<"window" | "day">("window");
  const [windowDays, setWindowDays] = useState(7);
  const [singleDate, setSingleDate] = useState(() => todayDhakaGuess());
  const [roster, setRoster] = useState<AttendanceEntry[]>([]);
  const [flagged, setFlagged] = useState<AttendanceEntry[]>([]);
  const [range, setRange] = useState<{ start: string; end: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showFullRoster, setShowFullRoster] = useState(false);
  const [attQuery, setAttQuery] = useState("");

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const query = mode === "day" ? `date=${singleDate}` : `days=${windowDays}`;
      const res = await fetch(`/api/admin/speaking-club/attendance?${query}`, {
        headers: { "x-admin-secret": secret },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem loading attendance");
      setRoster(data.roster ?? []);
      setFlagged(data.flagged ?? []);
      setRange(data.rangeStart && data.rangeEnd ? { start: data.rangeStart, end: data.rangeEnd } : null);
    } catch (e: any) {
      setError(e.message ?? "There was a problem loading attendance");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, windowDays, singleDate]);

  function copyEmails() {
    const emails = flagged.map((f) => f.username).join(", ");
    navigator.clipboard.writeText(emails).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  const periodLabel = mode === "day" ? `on ${singleDate}` : `in the last ${windowDays} days`;

  return (
    <div className="space-y-4">
      <StudentLookup secret={secret} />

      <div className="bg-white rounded-2xl border border-leaf-300 p-4 flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="text-sm font-semibold">{mode === "day" ? "Attendance — specific day" : "Attendance window"}</p>
          {range && (
            <p className="mt-0.5 text-[11px] text-ink-soft/60">{range.start === range.end ? range.start : `${range.start} → ${range.end}`}</p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex gap-1.5">
            <button
              onClick={() => setMode("window")}
              className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === "window" ? "bg-leaf-600 text-white" : "bg-cream text-black/60 hover:bg-leaf-100"
              }`}
            >
              Trailing window
            </button>
            <button
              onClick={() => setMode("day")}
              className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === "day" ? "bg-leaf-600 text-white" : "bg-cream text-black/60 hover:bg-leaf-100"
              }`}
            >
              Specific day
            </button>
          </div>
          {mode === "window" ? (
            <div className="flex gap-1.5">
              {ATTENDANCE_WINDOW_OPTIONS.map((d) => (
                <button
                  key={d}
                  onClick={() => setWindowDays(d)}
                  className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
                    windowDays === d ? "bg-leaf-600 text-white" : "bg-cream text-black/60 hover:bg-leaf-100"
                  }`}
                >
                  Last {d} days
                </button>
              ))}
            </div>
          ) : (
            <input
              type="date"
              value={singleDate}
              max={todayDhakaGuess()}
              onChange={(e) => e.target.value && setSingleDate(e.target.value)}
              className="rounded-full border border-leaf-300 px-3 py-1.5 text-xs font-semibold"
            />
          )}
        </div>
      </div>

      {loading ? (
        <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
          <Loader2 size={16} className="animate-spin" /> Loading…
        </div>
      ) : error ? (
        <div className="bg-white rounded-2xl border border-red-200 bg-red-50/60 p-6 text-center text-sm">
          <p className="text-red-600 mb-3">{error}</p>
          <button onClick={load} className="rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2">
            Try again
          </button>
        </div>
      ) : (
        <>
          <SearchBox value={attQuery} onChange={setAttQuery} placeholder="Search student or room" className="max-w-sm" />
          <div className="bg-white rounded-2xl border border-leaf-300 overflow-hidden">
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-leaf-300">
              <div className="flex items-center gap-2">
                <UserX size={15} className="text-red-500" />
                <p className="text-sm font-semibold">
                  Not attending — {flagged.length} student{flagged.length === 1 ? "" : "s"} with 0 sessions {periodLabel}
                </p>
              </div>
              {flagged.length > 0 && (
                <button
                  onClick={copyEmails}
                  className="flex items-center gap-1.5 rounded-full border border-leaf-300 px-3 py-1.5 text-xs font-semibold text-black/70 hover:bg-leaf-100 shrink-0"
                >
                  <Copy size={13} />
                  {copied ? "Copied!" : "Copy all emails"}
                </button>
              )}
            </div>

            {flagged.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-black/40">
                No one.
              </p>
            ) : (
              <div className="divide-y divide-black/5">
                {flagged.filter((f) => matchesSearch(attQuery, f.name, f.username, f.roomCode, f.memberGroup)).map((f) => {
                  const isNew = f.subscriptionStart ? (Date.now() - new Date(f.subscriptionStart).getTime()) / 86400000 <= NEW_MEMBER_THRESHOLD_DAYS : false;
                  return (
                    <div key={`${f.username}-${f.roomCode}-${f.shiftNumber}`} className="px-4 py-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <div className="min-w-0 flex items-center gap-2">
                          <div className="min-w-0">
                            <p className="text-sm font-semibold truncate">{f.name ?? f.username}<GroupBadge group={f.memberGroup} /></p>
                            <p className="text-[11px] text-black/40 truncate">{f.username}</p>
                          </div>
                          {isNew && (
                            <span className="shrink-0 rounded-full bg-blue-100 text-blue-700 px-2 py-0.5 text-[10px] font-semibold">New member</span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-[11px] text-black/50 shrink-0 flex-wrap justify-end">
                          <span className="rounded-full bg-cream px-2 py-0.5">
                            {f.roomCode} · Shift {f.shiftNumber}
                          </span>
                          <span className="rounded-full bg-cream px-2 py-0.5 font-semibold">{f.totalMinutesInWindow}m talked {periodLabel}</span>
                          <span>{f.lastAttendedDate ? `Last attended ${f.lastAttendedDate}` : "Never attended"}</span>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <span className="text-[11px] text-black/40">
                          Membership: {formatShortDate(f.subscriptionStart)} → {formatShortDate(f.subscriptionEnd)}
                          {!f.subscriptionActive && <span className="text-red-500"> (inactive)</span>}
                        </span>
                        {mode === "window" && <DailyDots entries={f.dailyBreakdown} />}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <button
            onClick={() => setShowFullRoster((v) => !v)}
            className="text-xs font-semibold text-black/50 hover:text-black/80"
          >
            {showFullRoster ? "Hide" : "Show"} full assigned roster ({roster.length}) →
          </button>

          {showFullRoster && (
            <div className="bg-white rounded-2xl border border-leaf-300 overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-leaf-300 text-left text-black/40">
                      <th className="px-4 py-2 font-medium">Student</th>
                      <th className="px-4 py-2 font-medium">Membership</th>
                      <th className="px-4 py-2 font-medium">Room / Shift</th>
                      <th className="px-4 py-2 font-medium">{mode === "day" ? "Attended that day" : "Attended (window)"}</th>
                      <th className="px-4 py-2 font-medium">Total talked</th>
                      <th className="px-4 py-2 font-medium">Last attended</th>
                      {mode === "window" && <th className="px-4 py-2 font-medium">Daily (oldest → newest)</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {roster.filter((r) => matchesSearch(attQuery, r.name, r.username, r.roomCode, r.memberGroup)).map((r) => (
                      <tr key={`${r.username}-${r.roomCode}-${r.shiftNumber}`} className="border-b border-leaf-300/60 last:border-0">
                        <td className="px-4 py-2">
                          <p className="font-semibold">{r.name ?? r.username}<GroupBadge group={r.memberGroup} /></p>
                          <p className="text-black/40">{r.username}</p>
                        </td>
                        <td className="px-4 py-2 text-black/60 whitespace-nowrap">
                          {formatShortDate(r.subscriptionStart)} → {formatShortDate(r.subscriptionEnd)}
                          {!r.subscriptionActive && <span className="text-red-500"> (inactive)</span>}
                        </td>
                        <td className="px-4 py-2 text-black/60">
                          {r.roomCode} · Shift {r.shiftNumber}
                        </td>
                        <td className="px-4 py-2 text-black/60">
                          {mode === "day" ? (r.attendedInWindow > 0 ? "Yes" : "No") : `${r.attendedInWindow} / ${windowDays}`}
                        </td>
                        <td className="px-4 py-2 text-black/60">{r.totalMinutesInWindow}m</td>
                        <td className="px-4 py-2 text-black/60">{r.lastAttendedDate ?? "Never"}</td>
                        {mode === "window" && (
                          <td className="px-4 py-2">
                            <DailyDots entries={r.dailyBreakdown} />
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function MonitoringTab({
  data,
  loading,
  error,
  onRetry,
}: {
  data: MonitoringData | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  if (loading && !data) {
    return (
      <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
        <Loader2 size={16} className="animate-spin" /> Loading…
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-2xl border border-red-200 bg-red-50/60 p-6 text-center text-sm">
        <p className="text-red-600 mb-3">{error}</p>
        <button onClick={onRetry} className="rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2">
          Try again
        </button>
      </div>
    );
  }

  if (!data) return null;

  const { turnUsage, reassignmentFrequency, speakingFeedback, sessionRatings: sr } = data;
  const srAnswered = sr.pairAgain.yes + sr.pairAgain.maybe + sr.pairAgain.no;
  const srPercent = (n: number) => (srAnswered > 0 ? `${Math.round((n / srAnswered) * 100)}%` : "—");
  const quotaUsedPercent = turnUsage.quotaGb > 0 ? Math.min(100, (turnUsage.monthRelayGb / turnUsage.quotaGb) * 100) : 0;

  // AI Feedback plan §6 Phase G: "a persistently high failure rate
  // signals a prompt or parsing problem worth fixing, not just retrying
  // forever." No hard-coded threshold in the plan, so this is a simple,
  // visible-if-notable heuristic (>20% of all non-pending/-processing
  // rows) rather than a silent pass/fail — the admin sees the real
  // numbers underneath either way and can judge for themselves.
  const sf = speakingFeedback;
  const sfSettled = sf.statusCounts.done + sf.statusCounts.failed;
  const sfFailureRatePercent = sfSettled > 0 ? Math.round((sf.statusCounts.failed / sfSettled) * 100) : 0;

  return (
    <div className="space-y-6">

      {/* TURN usage summary cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard label="This month's TURN relay" value={`${turnUsage.monthRelayGb} GB`} sub={`within ${turnUsage.quotaGb} GB free quota`} />
        <StatCard label="TURN was needed" value={`${turnUsage.relayRatePercent}%`} sub={`${turnUsage.totalRelayedCalls} / ${turnUsage.totalCalls} calls`} />
        <StatCard label="Total relay, last 14 days" value={`${turnUsage.totalRelayGb} GB`} />
        <StatCard label="Reassignments (30 days)" value={String(reassignmentFrequency.totalLast30Days)} sub={`Partner-absent ${reassignmentFrequency.partnerAbsentLast30Days} · Proactive ${reassignmentFrequency.proactiveLast30Days}`} />
      </div>

      {/* Quota bar */}
      <div className="bg-white rounded-2xl border border-leaf-300 p-4">
        <div className="flex items-center justify-between text-xs font-semibold mb-2">
          <span>Cloudflare free TURN quota (this month)</span>
          <span>{turnUsage.monthRelayGb} / {turnUsage.quotaGb} GB</span>
        </div>
        <div className="h-2 rounded-full bg-black/10 overflow-hidden">
          <div
            className={`h-full rounded-full ${quotaUsedPercent > 80 ? "bg-red-500" : quotaUsedPercent > 50 ? "bg-amber-500" : "bg-emerald-500"}`}
            style={{ width: `${quotaUsedPercent}%` }}
          />
        </div>
      </div>

      {reassignmentFrequency.openAlertsRightNow > 0 && (
        <div className="bg-amber-50/60 border border-amber-300 rounded-xl p-3 text-xs text-amber-700">
          There {reassignmentFrequency.openAlertsRightNow === 1 ? "is" : "are"} {reassignmentFrequency.openAlertsRightNow} alert(s) open right now — go to the Alerts tab to resolve them.
        </div>
      )}

      {/* Daily breakdown table */}
      <div className="bg-white rounded-2xl border border-leaf-300 overflow-hidden">
        <div className="px-4 py-3 border-b border-leaf-300 text-sm font-semibold">Daily TURN usage</div>
        {turnUsage.daily.length === 0 ? (
          <div className="p-6 text-center text-sm text-black/50">
            No data yet.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-cream text-xs text-black/50">
              <tr>
                <th className="text-left px-4 py-2 font-medium">Date</th>
                <th className="text-right px-4 py-2 font-medium">Total calls</th>
                <th className="text-right px-4 py-2 font-medium">TURN needed</th>
                <th className="text-right px-4 py-2 font-medium">Relay GB</th>
              </tr>
            </thead>
            <tbody>
              {turnUsage.daily.map((d) => (
                <tr key={d.date} className="border-t border-leaf-300/60">
                  <td className="px-4 py-2">{d.date}</td>
                  <td className="px-4 py-2 text-right">{d.callCount}</td>
                  <td className="px-4 py-2 text-right">{d.relayedCallCount}</td>
                  <td className="px-4 py-2 text-right">{d.relayGb}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {/* AI Feedback plan §6 Phase G — same "watch it for the first
          couple weeks" spirit as the TURN section above, for the
          Speaking Club AI feedback pipeline specifically. */}
      {/* Session ratings — the end-of-call quick rating students give */}
      <div className="pt-2">

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <StatCard
            label="Average rating"
            value={sr.average !== null ? `${sr.average} / 5` : "—"}
            sub={sr.total > 0 ? `${sr.total} rating${sr.total === 1 ? "" : "s"}` : "no ratings yet"}
          />
          <StatCard label="Practice again: Yes" value={srPercent(sr.pairAgain.yes)} sub={`${sr.pairAgain.yes} answers`} />
          <StatCard label="Practice again: Maybe" value={srPercent(sr.pairAgain.maybe)} sub={`${sr.pairAgain.maybe} answers`} />
          <StatCard
            label="Practice again: No"
            value={srPercent(sr.pairAgain.no)}
            sub={`${sr.pairAgain.no} answers${sr.pairAgain.unanswered > 0 ? ` · ${sr.pairAgain.unanswered} skipped` : ""}`}
          />
        </div>

        {sr.total > 0 && (
          <div className="mt-4 bg-white rounded-2xl border border-leaf-300 p-4 space-y-1.5">
            {[5, 4, 3, 2, 1].map((star) => {
              const count = sr.distribution[star - 1];
              return (
                <div key={star} className="flex items-center gap-3 text-xs">
                  <span className="w-10 text-black/60">{star} star{star === 1 ? "" : "s"}</span>
                  <div className="flex-1 h-2 rounded-full bg-black/10 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${star <= 2 ? "bg-red-500" : star === 3 ? "bg-amber-500" : "bg-emerald-500"}`}
                      style={{ width: `${(count / sr.total) * 100}%` }}
                    />
                  </div>
                  <span className="w-6 text-right text-black/60">{count}</span>
                </div>
              );
            })}
          </div>
        )}

        {sr.needsAttention.length > 0 && (
          <div className="mt-4 bg-white rounded-2xl border border-leaf-300 overflow-hidden">
            <div className="px-4 py-3 border-b border-leaf-300 text-sm font-semibold">
              Needs attention (low rating or &quot;No&quot; to practicing again)
            </div>
            <table className="w-full text-sm">
              <thead className="bg-cream text-xs text-black/50">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Student</th>
                  <th className="text-left px-4 py-2 font-medium">Partner</th>
                  <th className="text-left px-4 py-2 font-medium">Session</th>
                  <th className="text-right px-4 py-2 font-medium">Rating</th>
                  <th className="text-right px-4 py-2 font-medium">Again?</th>
                </tr>
              </thead>
              <tbody>
                {sr.needsAttention.map((r) => (
                  <tr key={r.id} className="border-t border-leaf-300/60">
                    <td className="px-4 py-2">{r.raterName}</td>
                    <td className="px-4 py-2">{r.partnerNames.length > 0 ? r.partnerNames.join(", ") : "—"}</td>
                    <td className="px-4 py-2 text-black/60">
                      {r.sessionDate}
                      {r.roomCode ? ` · ${r.roomCode}` : ""}
                      {r.shiftNumber ? ` · Shift ${r.shiftNumber}` : ""}
                    </td>
                    <td className="px-4 py-2 text-right">{r.rating} / 5</td>
                    <td className="px-4 py-2 text-right capitalize">{r.wouldPairAgain ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="pt-2">

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <StatCard label="Pending" value={String(sf.statusCounts.pending)} sub="waiting for the next worker run" />
          <StatCard label="Processing" value={String(sf.statusCounts.processing)} sub="in flight right now" />
          <StatCard label="Done" value={String(sf.statusCounts.done)} sub="last 14 days shown below" />
          <StatCard
            label="Failed"
            value={String(sf.statusCounts.failed)}
            sub={sfSettled > 0 ? `${sfFailureRatePercent}% of settled rows` : "no settled rows yet"}
          />
        </div>

        {sfSettled > 0 && sfFailureRatePercent > 20 && (
          <div className="mt-3 bg-red-50/60 border border-red-300 rounded-xl p-3 text-xs text-red-700 flex items-start gap-2">
            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
            <span>{sfFailureRatePercent}% of feedback rows are failing.</span>
          </div>
        )}

        {/* Daily submitted-session volume */}
        <div className="mt-4 bg-white rounded-2xl border border-leaf-300 overflow-hidden">
          <div className="px-4 py-3 border-b border-leaf-300 text-sm font-semibold">Daily feedback volume</div>
          {sf.dailyVolume.length === 0 ? (
            <div className="p-6 text-center text-sm text-black/50">
              No data yet.
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead className="bg-cream text-xs text-black/50">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Date</th>
                  <th className="text-right px-4 py-2 font-medium">Sessions submitted</th>
                </tr>
              </thead>
              <tbody>
                {sf.dailyVolume.map((d) => (
                  <tr key={d.date} className="border-t border-leaf-300/60">
                    <td className="px-4 py-2">{d.date}</td>
                    <td className="px-4 py-2 text-right">{d.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Recent failures — where an admin would actually click first */}
        {sf.recentFailures.length > 0 && (
          <div className="mt-4 bg-white rounded-2xl border border-leaf-300 overflow-hidden">
            <div className="px-4 py-3 border-b border-leaf-300 text-sm font-semibold">Recent failures</div>
            <table className="w-full text-sm">
              <thead className="bg-cream text-xs text-black/50">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Student</th>
                  <th className="text-right px-4 py-2 font-medium">Attempts</th>
                  <th className="text-right px-4 py-2 font-medium">Submitted</th>
                </tr>
              </thead>
              <tbody>
                {sf.recentFailures.map((f) => (
                  <tr key={f.id} className="border-t border-leaf-300/60">
                    <td className="px-4 py-2">{f.studentUsername}</td>
                    <td className="px-4 py-2 text-right">{f.attemptCount}</td>
                    <td className="px-4 py-2 text-right">{new Date(f.createdAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-4">
      <p className="text-[11px] text-black/50 mb-1">{label}</p>
      <p className="text-xl font-bold">{value}</p>
      {sub && <p className="text-[11px] text-black/40 mt-0.5">{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rooms & Shifts tab — plan §5.3 "table of all 50 rooms × 3 shifts, who's
// assigned, status." Click any shift cell to open the assign modal for it.
// ---------------------------------------------------------------------------
function RoomsTab({
  rooms,
  loading,
  error,
  secret,
  onEdit,
  onRetry,
}: {
  rooms: { room_code: string; status: string; shifts: (ShiftRow | undefined)[] }[];
  loading: boolean;
  error: string | null;
  secret: string;
  onEdit: (s: ShiftRow) => void;
  onRetry: () => void;
}) {
  // Fix for plan §9 Phase 4's known gap: "no room-inactive toggle in the
  // UI". Optimistic local override so the badge flips instantly on click,
  // reconciled with real data on the next onRetry()/loadShifts() refresh.
  const [statusOverride, setStatusOverride] = useState<Record<string, "active" | "inactive">>({});
  const [togglingRoom, setTogglingRoom] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  async function handleToggleStatus(roomCode: string, current: string) {
    const next = current === "active" ? "inactive" : "active";
    setTogglingRoom(roomCode);
    setStatusOverride((prev) => ({ ...prev, [roomCode]: next }));
    try {
      const res = await fetch("/api/admin/speaking-club/room-status", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ roomCode, status: next }),
      });
      if (!res.ok) {
        // Revert the optimistic flip if the server rejected it.
        setStatusOverride((prev) => ({ ...prev, [roomCode]: current as "active" | "inactive" }));
      } else {
        onRetry();
      }
    } catch {
      setStatusOverride((prev) => ({ ...prev, [roomCode]: current as "active" | "inactive" }));
    } finally {
      setTogglingRoom(null);
    }
  }

  if (loading && rooms.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-leaf-300 p-10 flex items-center justify-center gap-2 text-sm text-black/50">
        <Loader2 size={16} className="animate-spin" /> Loading…
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-white rounded-2xl border border-red-200 bg-red-50/60 p-6 text-center text-sm">
        <p className="text-red-600 mb-3">{error}</p>
        <button onClick={onRetry} className="rounded-full bg-leaf-600 text-white text-xs font-semibold px-4 py-2">
          Try again
        </button>
      </div>
    );
  }

  const shownRooms = rooms.filter((r) =>
    matchesSearch(
      query,
      r.room_code,
      ...r.shifts.flatMap((sh) => [sh?.username1_name, sh?.username2_name, sh?.temp_username_name])
    )
  );

  return (
    <>
    <SearchBox value={query} onChange={setQuery} placeholder="Search room or student" className="mb-4 max-w-sm" />
    <div className="bg-white rounded-2xl border border-leaf-300 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-leaf-300 text-left text-black/50">
            <th className="px-4 py-3 font-medium">Room</th>
            <th className="px-4 py-3 font-medium">Shift 1</th>
            <th className="px-4 py-3 font-medium">Shift 2</th>
            <th className="px-4 py-3 font-medium">Shift 3</th>
            <th className="px-4 py-3 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {shownRooms.map((r) => (
            <tr key={r.room_code} className="border-b border-leaf-300/60 last:border-0">
              <td className="px-4 py-3 font-semibold whitespace-nowrap">{r.room_code}</td>
              {r.shifts.map((s, idx) => (
                <td key={idx} className="px-4 py-3 text-black/70 align-top">
                  {s ? (
                    <button
                      onClick={() => onEdit(s)}
                      className="group flex items-start gap-1.5 text-left hover:text-black"
                      title="Click to assign"
                    >
                      <span>
                        {s.username1_name ?? "—"} / {s.username2_name ?? "—"}
                        {s.temp_username_name && (
                          <span className="block text-[11px] text-amber-600">+ {s.temp_username_name} (3rd)</span>
                        )}
                      </span>
                      <Pencil size={11} className="mt-0.5 opacity-0 group-hover:opacity-60 shrink-0" />
                    </button>
                  ) : (
                    "—"
                  )}
                </td>
              ))}
              <td className="px-4 py-3">
                <button
                  onClick={() => handleToggleStatus(r.room_code, statusOverride[r.room_code] ?? r.status)}
                  disabled={togglingRoom === r.room_code}
                  title="Click to toggle Active/Inactive"
                  className={`rounded-full text-xs font-semibold px-2.5 py-1 transition-opacity hover:opacity-70 disabled:opacity-50 ${
                    (statusOverride[r.room_code] ?? r.status) === "active"
                      ? "bg-white border border-leaf-500 text-leaf-700"
                      : "bg-black/10 text-black/50"
                  }`}
                >
                  {togglingRoom === r.room_code
                    ? "…"
                    : (statusOverride[r.room_code] ?? r.status) === "active"
                      ? "Active"
                      : "Inactive"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {shownRooms.length === 0 && (
        <p className="px-4 py-6 text-center text-sm text-ink-soft/60">{query.trim() ? "No match." : "No rooms."}</p>
      )}
    </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// User search/select — plan §5.1. Debounced lookup against
// /api/admin/speaking-club/users (Turso accounts).
// ---------------------------------------------------------------------------
function UserPicker({
  secret,
  label,
  value,
  onChange,
}: {
  secret: string;
  label: string;
  value: ClubUser | null;
  onChange: (u: ClubUser | null) => void;
}) {
  const [query, setQuery] = useState(value?.email ?? "");
  const [results, setResults] = useState<ClubUser[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (value) {
      setQuery(value.email);
      return;
    }
  }, [value]);

  function handleQueryChange(v: string) {
    setQuery(v);
    onChange(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!v.trim()) {
      setResults([]);
      setOpen(false);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/admin/speaking-club/users?q=${encodeURIComponent(v.trim())}`, {
          headers: { "x-admin-secret": secret },
        });
        const data = await res.json();
        setResults(data.users ?? []);
        setOpen(true);
      } finally {
        setLoading(false);
      }
    }, 300);
  }

  return (
    <div className="relative">
      <label className="block text-xs font-medium text-black/50 mb-1">{label}</label>
      <div className="relative">
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-black/30" />
        <input
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          onFocus={() => results.length > 0 && setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          placeholder="Type a name or email…"
          className="w-full rounded-xl border border-leaf-300 pl-8 pr-8 py-2.5 text-sm"
        />
        {loading && <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-black/30" />}
        {value && (
          <button
            type="button"
            onClick={() => {
              onChange(null);
              setQuery("");
            }}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-black/30 hover:text-black"
          >
            <X size={14} />
          </button>
        )}
      </div>
      {open && results.length > 0 && (
        <div className="absolute z-10 mt-1 w-full bg-white border border-leaf-300 rounded-lg shadow-lg max-h-48 overflow-y-auto">
          {results.map((u) => (
            <button
              key={u.email}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(u);
                setQuery(u.email);
                setOpen(false);
              }}
              className="w-full text-left px-3 py-2 text-sm hover:bg-leaf-100 flex items-center justify-between gap-2"
            >
              <span>
                <span className="font-medium">{u.name || "(no name)"}</span>
                <GroupBadge group={u.member_group} />
                <span className="block text-xs text-black/50">{u.email}</span>
              </span>
              {!u.subscription_active && (
                <span className="text-[10px] rounded-full bg-black/10 px-1.5 py-0.5 shrink-0">inactive</span>
              )}
            </button>
          ))}
        </div>
      )}
      {open && !loading && results.length === 0 && (
        <div className="absolute z-10 mt-1 w-full bg-white border border-leaf-300 rounded-lg shadow-lg px-3 py-2 text-xs text-black/40">
          No accounts found
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Per-shift assign modal — opened from a Rooms & Shifts table cell.
// ---------------------------------------------------------------------------
function ShiftAssignModal({
  secret,
  shift,
  onClose,
  onSaved,
}: {
  secret: string;
  shift: ShiftRow;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [u1, setU1] = useState<ClubUser | null>(
    shift.username1 ? { email: shift.username1, name: shift.username1_name, subscription_active: true } : null
  );
  const [u2, setU2] = useState<ClubUser | null>(
    shift.username2 ? { email: shift.username2, name: shift.username2_name, subscription_active: true } : null
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(overrideU1?: ClubUser | null, overrideU2?: ClubUser | null) {
    const finalU1 = overrideU1 !== undefined ? overrideU1 : u1;
    const finalU2 = overrideU2 !== undefined ? overrideU2 : u2;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/assign", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ shiftId: shift.shift_id, username1: finalU1?.email ?? null, username2: finalU2?.email ?? null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem saving");
      onSaved();
    } catch (e: any) {
      setError(e.message ?? "There was a problem saving");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4" onClick={onClose}>
      <div className="bg-white rounded-2xl p-6 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-bold text-lg">{shiftLabel(shift)}</h3>
          <button onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <p className="text-xs text-black/50 mb-4">Passkey: {shift.passkey}</p>

        <div className="space-y-3 mb-5">
          <UserPicker secret={secret} label="Student 1" value={u1} onChange={setU1} />
          <UserPicker secret={secret} label="Student 2" value={u2} onChange={setU2} />
        </div>

        {error && <p className="text-red-600 text-xs mb-3">{error}</p>}

        <button
          onClick={() => save()}
          disabled={saving}
          className="w-full rounded-full bg-leaf-600 text-white py-3 text-sm font-bold disabled:opacity-60 flex items-center justify-center gap-2"
        >
          {saving && <Loader2 size={14} className="animate-spin" />}
          Save assignment
        </button>

        {/* Fix for plan §9 Phase 4's known gap: "no dedicated un-assign
            button (clear via the picker's × then save works)". Clears
            both seats in one click + saves immediately, instead of
            needing two manual × clicks followed by a separate save. */}
        {(u1 || u2) && (
          <button
            onClick={() => {
              setU1(null);
              setU2(null);
              save(null, null);
            }}
            disabled={saving}
            className="mt-2 w-full rounded-full border border-red-200 text-red-600 py-2.5 text-sm font-semibold disabled:opacity-60 hover:bg-red-50"
          >
            Unassign both (clear seats)
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Assign Students tab — plan §5.1 (single assign, reuses UserPicker/modal
// pattern inline), §5.2 (bulk CSV upload + auto-pair).
// ---------------------------------------------------------------------------
function AssignTab({
  secret,
  shifts,
  shiftsLoading,
  onShiftsChanged,
}: {
  secret: string;
  shifts: ShiftRow[] | null;
  shiftsLoading: boolean;
  onShiftsChanged: () => void;
}) {
  return (
    <div className="space-y-6">
      <QuickAssignCard secret={secret} shifts={shifts} shiftsLoading={shiftsLoading} onShiftsChanged={onShiftsChanged} />
      <div className="grid gap-4 sm:grid-cols-2">
        <BulkCsvCard secret={secret} onShiftsChanged={onShiftsChanged} />
        <AutoPairCard secret={secret} onShiftsChanged={onShiftsChanged} />
      </div>
    </div>
  );
}

function QuickAssignCard({
  secret,
  shifts,
  shiftsLoading,
  onShiftsChanged,
}: {
  secret: string;
  shifts: ShiftRow[] | null;
  shiftsLoading: boolean;
  onShiftsChanged: () => void;
}) {
  const [shiftId, setShiftId] = useState("");
  const [u1, setU1] = useState<ClubUser | null>(null);
  const [u2, setU2] = useState<ClubUser | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const selectedShift = shifts?.find((s) => s.shift_id === shiftId) ?? null;

  async function save() {
    if (!shiftId) {
      setError("Select a room + shift first");
      return;
    }
    setSaving(true);
    setError(null);
    setDone(false);
    try {
      const res = await fetch("/api/admin/speaking-club/assign", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ shiftId, username1: u1?.email ?? null, username2: u2?.email ?? null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem saving");
      setDone(true);
      setU1(null);
      setU2(null);
      onShiftsChanged();
    } catch (e: any) {
      setError(e.message ?? "There was a problem saving");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-5">
      <div className="flex items-center gap-2 mb-3">
        <UserPlus2 size={16} />
        <h3 className="font-semibold text-sm">Assign a room + shift</h3>
      </div>

      <label className="block text-xs font-medium text-black/50 mb-1">Room + Shift</label>
      <select
        value={shiftId}
        onChange={(e) => {
          setShiftId(e.target.value);
          setDone(false);
        }}
        disabled={shiftsLoading || !shifts}
        className="w-full rounded-xl border border-leaf-300 px-3 py-2.5 text-sm mb-3 bg-white disabled:opacity-60"
      >
        <option value="">{shiftsLoading ? "Loading…" : "Select…"}</option>
        {shifts?.map((s) => (
          <option key={s.shift_id} value={s.shift_id}>
            {shiftLabel(s)}
            {s.username1 || s.username2 ? " (assigned)" : ""}
          </option>
        ))}
      </select>

      <div className="space-y-3 mb-4">
        <UserPicker secret={secret} label="Student 1" value={u1} onChange={setU1} />
        <UserPicker secret={secret} label="Student 2" value={u2} onChange={setU2} />
      </div>

      {selectedShift && (
        <p className="text-[11px] text-black/40 mb-3">Passkey: {selectedShift.passkey}</p>
      )}

      {error && <p className="text-red-600 text-xs mb-3">{error}</p>}
      {done && (
        <p className="text-leaf-700 text-xs mb-3 flex items-center gap-1">
          <CheckCircle2 size={13} /> Saved
        </p>
      )}

      <button
        onClick={save}
        disabled={saving}
        className="w-full rounded-xl bg-leaf-600 text-white py-2.5 text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
      >
        {saving && <Loader2 size={14} className="animate-spin" />}
        Assign
      </button>
    </div>
  );
}

type CsvRow = { room_code: string; shift_number: string; username1: string; username2: string };
type CsvResult = { room_code: string; shift_number: string | number; ok: boolean; error?: string };

// Deliberately hand-rolled instead of a library: rows only ever contain
// room codes/emails (no embedded commas or quoted fields expected), so a
// plain split keeps this dependency-free at this project's scale.
function parseCsv(text: string): CsvRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const idx = {
    room_code: header.indexOf("room_code"),
    shift_number: header.indexOf("shift_number"),
    username1: header.indexOf("username1"),
    username2: header.indexOf("username2"),
  };
  const dataLines = idx.room_code === -1 ? lines : lines.slice(1);
  return dataLines.map((line) => {
    const cells = line.split(",").map((c) => c.trim());
    if (idx.room_code === -1) {
      // No header row detected — assume fixed column order.
      return { room_code: cells[0] ?? "", shift_number: cells[1] ?? "", username1: cells[2] ?? "", username2: cells[3] ?? "" };
    }
    return {
      room_code: cells[idx.room_code] ?? "",
      shift_number: idx.shift_number >= 0 ? cells[idx.shift_number] ?? "" : "",
      username1: idx.username1 >= 0 ? cells[idx.username1] ?? "" : "",
      username2: idx.username2 >= 0 ? cells[idx.username2] ?? "" : "",
    };
  });
}

function BulkCsvCard({ secret, onShiftsChanged }: { secret: string; onShiftsChanged: () => void }) {
  const [rows, setRows] = useState<CsvRow[]>([]);
  const [fileName, setFileName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<CsvResult[] | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setResults(null);
    setError(null);
    const text = await file.text();
    const parsed = parseCsv(text);
    if (parsed.length === 0) {
      setError("No rows found in the CSV");
      setRows([]);
      return;
    }
    setRows(parsed);
  }

  async function submit() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/bulk-assign", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({
          rows: rows.map((r) => ({
            room_code: r.room_code,
            shift_number: Number(r.shift_number),
            username1: r.username1,
            username2: r.username2,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Upload failed");
      setResults(data.results);
      onShiftsChanged();
    } catch (e: any) {
      setError(e.message ?? "Upload failed");
    } finally {
      setSubmitting(false);
    }
  }

  function downloadTemplate() {
    const csv = "room_code,shift_number,username1,username2\nroom-01,1,student1@example.com,student2@example.com\n";
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "speaking-club-assignments-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-5">
      <div className="flex items-center gap-2 mb-2">
        <Upload size={16} />
        <h3 className="font-semibold text-sm">Bulk assignment (CSV)</h3>
      </div>
      <p className="text-xs text-black/50 mb-3">
        <button onClick={downloadTemplate} className="underline">
          Download CSV template
        </button>
      </p>

      <input
        ref={fileInputRef}
        type="file"
        accept=".csv,text/csv"
        onChange={handleFile}
        className="w-full text-xs mb-3"
      />

      {error && <p className="text-red-600 text-xs mb-3">{error}</p>}

      {rows.length > 0 && !results && (
        <>
          <p className="text-xs text-black/50 mb-2">{fileName} — found {rows.length} rows (preview):</p>
          <div className="max-h-32 overflow-y-auto border border-leaf-300 rounded-lg mb-3">
            <table className="w-full text-[11px]">
              <tbody>
                {rows.slice(0, 8).map((r, i) => (
                  <tr key={i} className="border-b border-leaf-300/60 last:border-0">
                    <td className="px-2 py-1 whitespace-nowrap">{r.room_code}</td>
                    <td className="px-2 py-1">S{r.shift_number}</td>
                    <td className="px-2 py-1 truncate max-w-[100px]">{r.username1 || "—"}</td>
                    <td className="px-2 py-1 truncate max-w-[100px]">{r.username2 || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length > 8 && <p className="px-2 py-1 text-black/40">…{rows.length - 8} more rows</p>}
          </div>
          <button
            onClick={submit}
            disabled={submitting}
            className="w-full rounded-xl border border-leaf-300 py-2.5 text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {submitting && <Loader2 size={14} className="animate-spin" />}
            Upload {rows.length} rows
          </button>
        </>
      )}

      {results && (
        <div className="space-y-1 max-h-40 overflow-y-auto">
          <p className="text-xs font-semibold mb-1">
            {results.filter((r) => r.ok).length}/{results.length} succeeded
          </p>
          {results
            .filter((r) => !r.ok)
            .map((r, i) => (
              <p key={i} className="text-[11px] text-red-600 flex items-center gap-1">
                <XCircle size={11} className="shrink-0" /> {r.room_code} S{r.shift_number}: {r.error}
              </p>
            ))}
          <button
            onClick={() => {
              setRows([]);
              setResults(null);
              setFileName("");
              if (fileInputRef.current) fileInputRef.current.value = "";
            }}
            className="text-xs underline text-black/50 mt-2"
          >
            Upload another CSV
          </button>
        </div>
      )}
    </div>
  );
}

type ProposedPair = {
  shiftId: string;
  room_code: string;
  shift_number: number;
  field: "username1" | "username2" | "both";
  username1?: string;
  username2?: string;
  name1?: string | null;
  name2?: string | null;
};

function AutoPairCard({ secret, onShiftsChanged }: { secret: string; onShiftsChanged: () => void }) {
  const [loading, setLoading] = useState(false);
  const [proposal, setProposal] = useState<ProposedPair[] | null>(null);
  const [meta, setMeta] = useState<{ subscribedUnassignedCount: number; matchedCount: number; leftoverUnassignedCount: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [applied, setApplied] = useState<number | null>(null);

  async function preview() {
    setLoading(true);
    setError(null);
    setApplied(null);
    try {
      const res = await fetch("/api/admin/speaking-club/auto-pair", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem generating the proposal");
      setProposal(data.proposal);
      setMeta({
        subscribedUnassignedCount: data.subscribedUnassignedCount,
        matchedCount: data.matchedCount,
        leftoverUnassignedCount: data.leftoverUnassignedCount,
      });
    } catch (e: any) {
      setError(e.message ?? "There was a problem generating the proposal");
    } finally {
      setLoading(false);
    }
  }

  async function confirm() {
    if (!proposal) return;
    setConfirming(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/auto-pair", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ confirm: true, pairs: proposal }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem confirming");
      setApplied(data.applied);
      setProposal(null);
      onShiftsChanged();
    } catch (e: any) {
      setError(e.message ?? "There was a problem confirming");
    } finally {
      setConfirming(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-5">
      <div className="flex items-center gap-2 mb-2">
        <Wand2 size={16} />
        <h3 className="font-semibold text-sm">Auto-pair unassigned</h3>
      </div>

      {error && <p className="text-red-600 text-xs mb-3">{error}</p>}
      {applied !== null && (
        <p className="text-leaf-700 text-xs mb-3 flex items-center gap-1">
          <CheckCircle2 size={13} /> {applied} assignments done
        </p>
      )}

      {!proposal && (
        <button
          onClick={preview}
          disabled={loading}
          className="w-full rounded-xl bg-leaf-600 text-white py-2.5 text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
        >
          {loading && <Loader2 size={14} className="animate-spin" />}
          Run Auto-pair
        </button>
      )}

      {proposal && meta && (
        <>
          <p className="text-xs text-black/50 mb-2">
            Found {meta.subscribedUnassignedCount} unassigned members, gave seats to {meta.matchedCount}.
            {meta.leftoverUnassignedCount > 0 && ` No seats left for ${meta.leftoverUnassignedCount} member(s).`}
          </p>
          <div className="max-h-40 overflow-y-auto border border-leaf-300 rounded-lg mb-3">
            <table className="w-full text-[11px]">
              <tbody>
                {proposal.map((p, i) => (
                  <tr key={i} className="border-b border-leaf-300/60 last:border-0">
                    <td className="px-2 py-1 whitespace-nowrap">
                      {p.room_code} S{p.shift_number}
                    </td>
                    <td className="px-2 py-1 truncate max-w-[110px]">{p.name1 ?? p.username1 ?? ""}</td>
                    <td className="px-2 py-1 truncate max-w-[110px]">{p.name2 ?? p.username2 ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => {
                setProposal(null);
                setMeta(null);
              }}
              className="flex-1 rounded-xl border border-leaf-300 py-2.5 text-sm font-semibold"
            >
              Cancel
            </button>
            <button
              onClick={confirm}
              disabled={confirming}
              className="flex-1 rounded-xl bg-leaf-600 text-white py-2.5 text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
            >
              {confirming && <Loader2 size={14} className="animate-spin" />}
              Confirm
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function ReassignModal({
  secret,
  alert,
  onClose,
  onDone,
}: {
  secret: string;
  alert: AlertRow;
  onClose: () => void;
  onDone: () => void;
}) {
  // A single flat list of selectable targets, tagged with which kind of
  // move they are — the resolve route needs to know both the target
  // shiftId and whether it's an empty-seat move or a 3rd-person add.
  const options = [
    ...alert.emptyRoomTargets.map((t) => ({ ...t, kind: "move_empty" as const })),
    ...alert.thirdPersonTargets.map((t) => ({ ...t, kind: "add_third" as const })),
  ];

  const [selected, setSelected] = useState<string>(options[0]?.shiftId ?? "");
  const [notify, setNotify] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedOption = options.find((o) => o.shiftId === selected) ?? null;

  async function resolve(action: "move_empty" | "add_third" | "dismiss") {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/speaking-club/alerts/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({
          alertId: alert.id,
          action,
          targetShiftId: action === "dismiss" ? undefined : selectedOption?.shiftId,
          notify,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem reassigning");
      onDone();
    } catch (e: any) {
      setError(e.message ?? "There was a problem reassigning");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4" onClick={onClose}>
      <div className="bg-white rounded-2xl p-6 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-bold text-lg">Reassign {alert.presentName}</h3>
          <button onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <p className="text-xs text-black/50 mb-4">
          {alert.roomCode} (Shift {alert.shiftNumber}) — {alert.absentName ?? "partner"} absent for {waitedMinutes(alert.detectedAt)}+ minutes
        </p>

        {options.length === 0 ? (
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3 mb-4">
            No room available right now.
          </p>
        ) : (
          <div className="space-y-2 mb-4 max-h-52 overflow-y-auto">
            {alert.emptyRoomTargets.length > 0 && (
              <p className="text-[11px] font-semibold text-black/40 uppercase tracking-wide">Move to an empty room</p>
            )}
            {alert.emptyRoomTargets.map((t) => (
              <label key={t.shiftId} className="flex items-center gap-2 rounded-xl border border-leaf-300 p-3 text-sm cursor-pointer">
                <input type="radio" name="target" checked={selected === t.shiftId} onChange={() => setSelected(t.shiftId)} />
                {t.roomCode} — Shift {t.shiftNumber}
              </label>
            ))}
            {alert.thirdPersonTargets.length > 0 && (
              <p className="text-[11px] font-semibold text-black/40 uppercase tracking-wide mt-2">Add as 3rd person</p>
            )}
            {alert.thirdPersonTargets.map((t) => (
              <label key={t.shiftId} className="flex items-center gap-2 rounded-xl border border-leaf-300 p-3 text-sm cursor-pointer">
                <input type="radio" name="target" checked={selected === t.shiftId} onChange={() => setSelected(t.shiftId)} />
                {t.roomCode} — Shift {t.shiftNumber} (active room)
              </label>
            ))}
          </div>
        )}

        <label className="flex items-center gap-2 text-sm mb-5">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
          <Mail size={14} className="text-black/40" />
          Email the new room/passkey
        </label>

        {error && <p className="text-red-600 text-xs mb-3">{error}</p>}

        <div className="flex gap-2">
          <button
            onClick={() => resolve("dismiss")}
            disabled={submitting}
            className="flex-1 rounded-full border border-leaf-300 py-3 text-sm font-semibold disabled:opacity-60"
          >
            Dismiss
          </button>
          <button
            onClick={() => selectedOption && resolve(selectedOption.kind)}
            disabled={submitting || !selectedOption}
            className="flex-1 rounded-full bg-leaf-600 text-white py-3 text-sm font-bold disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {submitting && <Loader2 size={14} className="animate-spin" />}
            Confirm reassignment
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Proactive reassignment (plan §4.5/§5.6) — a student reports a known
// conflict in advance; admin moves them to a different shift/room ahead of
// time. Separate, simpler flow from the reactive ReassignModal above (no
// alert row involved — just pick a student and a target room+shift).
// ---------------------------------------------------------------------------
function ProactiveReassignForm({ secret, shifts }: { secret: string; shifts: ShiftRow[] | null }) {
  const [student, setStudent] = useState<ClubUser | null>(null);
  const [targetShiftId, setTargetShiftId] = useState("");
  const [asThirdPerson, setAsThirdPerson] = useState(false);
  const [notify, setNotify] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const targetShift = shifts?.find((s) => s.shift_id === targetShiftId) ?? null;

  async function submit() {
    if (!student) {
      setError("Select a student first");
      return;
    }
    if (!targetShiftId) {
      setError("Select a target room + shift first");
      return;
    }
    setSubmitting(true);
    setError(null);
    setDone(false);
    try {
      const res = await fetch("/api/admin/speaking-club/reassign-proactive", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ studentUsername: student.email, targetShiftId, asThirdPerson, notify }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "There was a problem reassigning");
      setDone(true);
      setStudent(null);
      setTargetShiftId("");
      setAsThirdPerson(false);
    } catch (e: any) {
      setError(e.message ?? "There was a problem reassigning");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border border-leaf-300 p-5">
      <div className="flex items-center gap-2 mb-1">
        <UserPlus2 size={16} />
        <h3 className="font-semibold text-sm">Proactive reassignment</h3>
      </div>

      <div className="space-y-3 mb-3">
        <UserPicker secret={secret} label="Student" value={student} onChange={setStudent} />

        <div>
          <label className="block text-xs font-medium text-black/50 mb-1">Target room + shift</label>
          <select
            value={targetShiftId}
            onChange={(e) => setTargetShiftId(e.target.value)}
            disabled={!shifts}
            className="w-full rounded-xl border border-leaf-300 px-3 py-2.5 text-sm bg-white disabled:opacity-60"
          >
            <option value="">{shifts ? "Select…" : "Loading…"}</option>
            {shifts?.map((s) => (
              <option key={s.shift_id} value={s.shift_id}>
                {shiftLabel(s)}
                {s.username1 || s.username2 ? " (assigned)" : " (empty)"}
              </option>
            ))}
          </select>
        </div>

        {targetShift && (
          <p className="text-[11px] text-black/40">Passkey: {targetShift.passkey}</p>
        )}

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={asThirdPerson} onChange={(e) => setAsThirdPerson(e.target.checked)} />
          Add as 3rd person instead of an empty seat
        </label>

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
          <Mail size={14} className="text-black/40" />
          Email the new room/passkey
        </label>
      </div>

      {error && <p className="text-red-600 text-xs mb-3">{error}</p>}
      {done && (
        <p className="text-leaf-700 text-xs mb-3 flex items-center gap-1">
          <CheckCircle2 size={13} /> Reassigned
        </p>
      )}

      <button
        onClick={submit}
        disabled={submitting}
        className="w-full rounded-xl bg-leaf-600 text-white py-2.5 text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
      >
        {submitting && <Loader2 size={14} className="animate-spin" />}
        Reassign
      </button>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Health tab: why is something not working? Shows whether the scheduler is really running each background job,
// the live AI-feedback queue with the reason each row is waiting or failed, and a "Check everything" button
// that tests every prerequisite and says what to fix. See lib/speaking-club-health.ts.
// ---------------------------------------------------------------------------
type JobStatusRow = {
  job: string;
  label: string;
  howOften: string;
  required: boolean;
  maxGapMin: number;
  lastRunAt: string | null;
  lastOkAt: string | null;
  lastStatus: string | null;
  consecutiveFailures: number;
  lastSummary: Record<string, unknown> | null;
  errorTitle: string | null;
  errorFix: string | null;
  errorMessage: string | null;
};
type QueueRowData = {
  id: string;
  studentUsername: string;
  createdAt: string;
  status: "pending" | "processing" | "failed";
  attempts: number;
  waitingMinutes: number;
  reason: string;
  fix?: string;
};
type QueueData = {
  pending: number;
  processing: number;
  failed: number;
  doneLast24h: number;
  oldestPendingMinutes: number | null;
  coolingUntil: string | null;
  stuckProcessing: number;
  rows: QueueRowData[];
};
type ConnectionData = {
  sessions: number;
  connected: number;
  neverConnected: number;
  slow: number;
  medianConnectSeconds: number | null;
  causes: { code: string; title: string; fix: string; count: number }[];
  recent: { at: string; username: string; roomCode: string | null; title: string; fix: string; facts: string }[];
};
type CheckRow = { key: string; label: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string };

function agoText(iso: string | null): string {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

function waitText(min: number): string {
  return min < 90 ? `${min} min` : `${Math.round((min / 60) * 10) / 10} h`;
}

function HealthTab({ secret }: { secret: string }) {
  const [jobs, setJobs] = useState<JobStatusRow[] | null>(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueueData | null>(null);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [connections, setConnections] = useState<ConnectionData | null>(null);
  const [connectionsError, setConnectionsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checks, setChecks] = useState<CheckRow[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/speaking-club/health", { headers: { "x-admin-secret": secret } });
      const data = await res.json();
      setJobs(data.jobs ?? null);
      setJobsError(data.jobsError ?? null);
      setQueue(data.queue ?? null);
      setQueueError(data.queueError ?? null);
      setConnections(data.connections ?? null);
      setConnectionsError(data.connectionsError ?? null);
    } catch {
      setQueueError("There was a problem loading the health data.");
    } finally {
      setLoading(false);
    }
  }

  async function runCheck() {
    setChecking(true);
    setCheckError(null);
    setChecks(null);
    try {
      const res = await fetch("/api/admin/speaking-club/health", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-secret": secret },
        body: JSON.stringify({ action: "check" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "The check could not run");
      setChecks(data.checks ?? []);
      await load();
    } catch (e: any) {
      setCheckError(e.message ?? "The check could not run");
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const failCount = checks?.filter((c) => c.status === "fail").length ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-black/60 max-w-xl">
          If feedback is late or a background job is not running, this page says why and what to fix. It needs no
          access to the database or the server logs.
        </p>
        <div className="flex items-center gap-2">
          <button onClick={load} disabled={loading} className="rounded-full border border-leaf-300 bg-white px-4 py-2 text-xs font-semibold text-black/60 disabled:opacity-50">
            {loading ? "Refreshing…" : "Refresh"}
          </button>
          <button onClick={runCheck} disabled={checking} className="rounded-full bg-leaf-600 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">
            {checking ? "Checking…" : "Check everything"}
          </button>
        </div>
      </div>

      {checkError && <p className="text-sm text-red-600">{checkError}</p>}
      {checks && (
        <div className="rounded-2xl border border-leaf-300 bg-white p-4">
          <p className="mb-1 text-sm font-semibold">
            {failCount > 0 ? `${failCount} problem${failCount === 1 ? "" : "s"} found` : checks.some((c) => c.status === "warn") ? "No errors, some notes" : "Everything is working"}
          </p>
          <ul className="divide-y divide-leaf-100">
            {checks.map((c) => (
              <li key={c.key} className="py-2.5 text-sm">
                <div className="flex items-start gap-2">
                  <span className={`mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full ${c.status === "ok" ? "bg-leaf-600" : c.status === "warn" ? "bg-amber-500" : "bg-red-600"}`} />
                  <div className="min-w-0">
                    <p className="font-semibold text-black/80">{c.label}</p>
                    <p className="break-words text-black/60">{c.detail}</p>
                    {c.fix && c.status !== "ok" && (
                      <p className="mt-1 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                        <span className="font-semibold">How to fix: </span>
                        {c.fix}
                      </p>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <section className="rounded-2xl border border-leaf-300 bg-white p-4">
        <h3 className="text-sm font-semibold">Background jobs</h3>
        <p className="mb-2 text-xs text-black/50">The scheduler (e.g. cron-job.org) must call each of these. A job that has not run recently means the scheduler is off or its calls are refused.</p>
        {jobsError ? (
          <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
            The job log is not set up yet. Run sql/schema.sql in the Supabase SQL editor ({jobsError}).
          </p>
        ) : !jobs ? (
          <p className="text-xs text-black/40">Loading…</p>
        ) : (
          <ul className="divide-y divide-leaf-100">
            {jobs.map((j) => {
              const gap = j.lastRunAt ? (Date.now() - new Date(j.lastRunAt).getTime()) / 60000 : Infinity;
              const overdue = gap > j.maxGapMin;
              const tone = j.lastStatus === "failed" ? "bg-red-50 text-red-700" : overdue ? (j.required ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700") : "bg-leaf-100 text-leaf-700";
              const label = j.lastRunAt === null ? "Never ran" : j.lastStatus === "failed" ? "Last run failed" : overdue ? "Not running" : "Running";
              return (
                <li key={j.job} className="py-2.5 text-sm">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{label}</span>
                    <span className="font-semibold text-black/80">{j.label}</span>
                    <span className="text-xs text-black/50">last run {agoText(j.lastRunAt)} · should run {j.howOften}</span>
                  </div>
                  {j.lastStatus === "failed" && (
                    <div className="mt-1 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                      <p className="font-semibold">{j.errorTitle ?? "The last run failed"}{j.consecutiveFailures > 1 ? ` (${j.consecutiveFailures} runs in a row)` : ""}</p>
                      {j.errorFix && <p className="mt-0.5">How to fix: {j.errorFix}</p>}
                      {j.errorMessage && <p className="mt-0.5 break-words text-black/50">{j.errorMessage}</p>}
                    </div>
                  )}
                  {(j.lastRunAt === null || overdue) && j.lastStatus !== "failed" && (
                    <p className="mt-1 text-xs text-amber-800">
                      {j.lastRunAt === null ? "No run recorded yet. " : ""}Make sure the scheduler calls /api/cron/{j.job} {j.howOften} with the x-cron-secret header.
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-leaf-300 bg-white p-4">
        <h3 className="text-sm font-semibold">Call connections (last 24 hours)</h3>
        <p className="mb-2 text-xs text-black/50">Every student&apos;s browser reports whether it reached its partner, and if not, what it saw. This is how &quot;stuck on Connecting…&quot; gets a cause.</p>
        {connectionsError ? (
          <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
            The connection report table is not set up yet. Run sql/schema.sql in the Supabase SQL editor ({connectionsError}).
          </p>
        ) : !connections ? (
          <p className="text-xs text-black/40">Loading…</p>
        ) : connections.sessions === 0 ? (
          <p className="text-xs text-black/40">No call attempts reported yet.</p>
        ) : (
          <>
            <p className="text-xs text-black/70">
              {connections.connected} of {connections.sessions} call attempts connected
              {connections.medianConnectSeconds != null ? ` (typically in ${connections.medianConnectSeconds}s)` : ""} · {connections.neverConnected} never connected
              {connections.slow > 0 ? ` · ${connections.slow} needed a retry or took 30s+` : ""}
            </p>
            {connections.causes.length > 0 && (
              <ul className="mt-2 space-y-2">
                {connections.causes.map((c) => (
                  <li key={c.code} className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                    <p className="font-semibold">
                      {c.count} × {c.title}
                    </p>
                    <p className="mt-0.5">How to fix: {c.fix}</p>
                  </li>
                ))}
              </ul>
            )}
            {connections.recent.length > 0 && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs font-medium text-black/60">Who could not connect</summary>
                <ul className="mt-1 divide-y divide-leaf-100">
                  {connections.recent.map((r, i) => (
                    <li key={i} className="py-1.5 text-xs">
                      <p className="text-black/80">
                        <span className="font-medium">{r.username}</span>
                        {r.roomCode ? ` · ${r.roomCode}` : ""} · {agoText(r.at)}
                      </p>
                      <p className="text-black/60">{r.title}</p>
                      <p className="text-black/40">{r.facts}</p>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </section>

      <section className="rounded-2xl border border-leaf-300 bg-white p-4">
        <h3 className="text-sm font-semibold">AI feedback queue</h3>
        {queueError ? (
          <p className="mt-1 text-xs text-red-600">Could not read the queue: {queueError}</p>
        ) : !queue ? (
          <p className="text-xs text-black/40">Loading…</p>
        ) : (
          <>
            <p className="mb-2 mt-1 text-xs text-black/60">
              {queue.pending} waiting · {queue.processing} being processed · {queue.failed} failed · {queue.doneLast24h} finished in the last 24 hours
              {queue.oldestPendingMinutes != null ? ` · oldest waiting ${waitText(queue.oldestPendingMinutes)}` : ""}
            </p>
            {queue.coolingUntil && (
              <p className="mb-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                The queue is paused after a Gemini quota error until {new Date(queue.coolingUntil).toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}. It resumes by itself.
              </p>
            )}
            {queue.rows.length === 0 ? (
              <p className="text-xs text-black/40">Nothing is waiting. 🎉</p>
            ) : (
              <ul className="divide-y divide-leaf-100">
                {queue.rows.map((r) => (
                  <li key={r.id} className="py-2 text-xs">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className={`rounded-full px-2 py-0.5 font-medium ${r.status === "failed" ? "bg-red-50 text-red-700" : r.status === "processing" ? "bg-blue-50 text-blue-700" : "bg-amber-50 text-amber-700"}`}>
                        {r.status === "failed" ? "Failed" : r.status === "processing" ? "Processing" : "Waiting"}
                      </span>
                      <span className="font-medium text-black/80">{r.studentUsername}</span>
                      <span className="text-black/50">sent {waitText(r.waitingMinutes)} ago · {r.attempts} attempt{r.attempts === 1 ? "" : "s"}</span>
                    </div>
                    <p className="mt-0.5 text-black/70">{r.reason}</p>
                    {r.fix && <p className="mt-0.5 text-amber-900">How to fix: {r.fix}</p>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
    </div>
  );
}
