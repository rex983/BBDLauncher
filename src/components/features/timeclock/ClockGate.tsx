"use client";

import { signOut } from "next-auth/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { AlarmClock, CalendarCheck, Clock, LogIn, LogOut } from "lucide-react";
import { fmtTime } from "@/components/shared/format";
import { MemoGateCard } from "./MemoGateCard";
import type { PendingMemo } from "@/lib/memos/pending";
import { MyNumbersCompact, TeamReportsCompact } from "@/components/features/goals/MyGoals";
import type { LiveState, PunchEventType } from "@/lib/timesheets/state";
import type { TodayScheduleData } from "@/lib/timesheets/server";
import {
  TIME_OFF_TYPE_LABEL,
  todayISO,
  type TimeOffStatus,
  type TimeOffType,
} from "@/lib/timeoff/types";

// Single owner of the viewer's live clock state for every (dashboard) page.
// TimeClockShell and ShiftEndPrompt read it via useTimeClock() instead of
// keeping their own copies — separate copies drifted apart after a punch
// (the gate would unlock while the dashboard card still showed "clocked
// out", and a second clock-in then 409'd).
// Today's schedule rides along: ShiftEndPrompt counts down to its effective
// end and TimeClockShell shows it, and both used to fetch it on their own.
export type ScheduleData = Pick<
  TodayScheduleData,
  "scheduled" | "end_of_day_iso" | "extension_until_iso" | "effective_end_iso"
>;

interface TimeClockContextValue {
  state: LiveState | null;
  loading: boolean;
  punch: (event_type: PunchEventType) => Promise<string | null>;
  schedule: ScheduleData | null;
  setSchedule: (schedule: ScheduleData | null) => void;
}

// Coming back to the tab re-checks the clock (the midnight cron may have
// clocked them out, or an extension was granted elsewhere), but not more
// often than this. Alt-tabbing used to fire a request every time.
const REFRESH_EVERY_MS = 60_000;

// A visible window also re-checks on this beat with no focus change at all.
// Reps who installed the launcher as a desktop app leave that window open
// on a second monitor for days — it never loses visibility, so without this
// it kept showing "clocked in" after the shift-end auto clock-out and stayed
// on the dashboard after the midnight sign-out.
const POLL_EVERY_MS = 2 * 60_000;

// The server no longer accepts this session (midnight sign-out, signed out
// elsewhere, deactivated). Reload onto the login page so the window follows
// the same sign-in rules as a fresh browser tab instead of sitting on a
// stale dashboard.
function sendToLogin() {
  const here = window.location.pathname + window.location.search;
  window.location.assign(`/login?callbackUrl=${encodeURIComponent(here)}`);
}

// 401 from our API, or middleware bounced a cookie-less request to /login
// (fetch follows the redirect and gets the login page's HTML).
function sessionGone(res: Response): boolean {
  return res.status === 401 || (res.redirected && new URL(res.url).pathname === "/login");
}

// Sent here by /api/launch for being clocked out: the app they were opening.
// Only ever a launch path, so the address can't send anyone elsewhere.
function pendingLaunch(): string | null {
  const then = new URLSearchParams(window.location.search).get("then");
  return then && /^\/api\/launch\/[0-9a-f-]{36}(\?|$)/i.test(then) ? then : null;
}

const TimeClockContext = createContext<TimeClockContextValue | null>(null);

export function useTimeClock(): TimeClockContextValue {
  const ctx = useContext(TimeClockContext);
  if (!ctx) throw new Error("useTimeClock must be used inside <ClockGate>");
  return ctx;
}

interface MyTimeOffRow {
  id: string;
  type: TimeOffType;
  subcategory: string | null;
  start_date: string;
  end_date: string;
  full_day: boolean;
  hours: number | null;
  status: TimeOffStatus;
}

// Full-viewport clock-in gate. Sits at the top of the dashboard layout and
// throws a modal-style overlay in front of everything (sidebar, header,
// main content) whenever the viewer is clocked out. While the overlay is
// up, no click reaches the app underneath — enforced by fixed positioning
// + z-index 60 + full-screen backdrop.
//
// Break / lunch don't lock — those states count as clocked in per the
// company policy. The only escape hatches from the overlay are the
// clock-in button and Sign out. There's no bypass for admins or managers.
export function ClockGate({
  children,
  initialState = null,
  initialSchedule = null,
  initialMemos = [],
}: {
  children: React.ReactNode;
  // Server-fetched in the layout so the gate paints correctly on the first
  // frame instead of flashing the app (or the overlay) while /me resolves.
  initialState?: LiveState | null;
  initialSchedule?: ScheduleData | null;
  // Memos this person still has to acknowledge before clocking in or out.
  initialMemos?: PendingMemo[];
}) {
  const [state, setState] = useState<LiveState | null>(initialState);
  const [schedule, setSchedule] = useState<ScheduleData | null>(initialSchedule);
  const loadedAt = useRef(initialState === null ? 0 : Date.now());
  const [loading, setLoading] = useState(initialState === null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when the server rejects a late clock-in for want of a reason.
  const [late, setLate] = useState<{ minutes: number; scheduled_start: string } | null>(null);
  const [lateReason, setLateReason] = useState("");
  const [memos, setMemos] = useState<PendingMemo[]>(initialMemos);
  // Set when a clock-out was stopped by an unacknowledged memo; it goes
  // through on its own once the last memo is acknowledged.
  const [heldClockOut, setHeldClockOut] = useState(false);

  const load = useCallback(async () => {
    loadedAt.current = Date.now();
    try {
      const res = await fetch("/api/timeclock/me", { cache: "no-store" });
      if (sessionGone(res)) {
        sendToLogin();
        return;
      }
      if (!res.ok) throw new Error(`Clock check failed (${res.status})`);
      const data = await res.json();
      setState(data.state ?? null);
      if (data.schedule) setSchedule(data.schedule);
      if (Array.isArray(data.memos)) setMemos(data.memos);
    } catch {
      // No answer from the API: keep what we last knew. With nothing known yet,
      // fail open rather than lock the user out of the launcher (opening an
      // app is still checked on the server).
      setState((known) => known ?? {
        status: "working",
        worked_ms: 0,
        lunch_ms: 0,
        break_ms: 0,
        session_start: null,
        last_event_at: null,
        current_span_started_at: null,
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (loadedAt.current === 0) load();
    const onBack = () => {
      if (document.visibilityState === "visible" && Date.now() - loadedAt.current > REFRESH_EVERY_MS) load();
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);
    const poll = window.setInterval(onBack, POLL_EVERY_MS);
    return () => {
      window.clearInterval(poll);
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
    };
  }, [load]);

  // Returns an error message, or null on success. A 409 means our state
  // was stale (e.g. punched from another tab) — resync so the UI matches
  // the server instead of leaving the user stuck on the wrong button.
  const punch = useCallback(
    async (event_type: PunchEventType): Promise<string | null> => {
      const res = await fetch("/api/timeclock/punch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event_type }),
      });
      if (sessionGone(res)) {
        sendToLogin();
        return null;
      }
      if (!res.ok) {
        if (res.status === 409) {
          await load();
          return null;
        }
        const b = await res.json().catch(() => ({}));
        if (res.status === 422 && b.memos_required && Array.isArray(b.memos)) {
          // The gate puts the memo up; the clock-out follows the last one.
          setMemos(b.memos);
          setHeldClockOut(event_type === "clock_out");
          return null;
        }
        return typeof b.error === "string" ? b.error : "Punch failed";
      }
      const data = await res.json();
      setState(data.state);
      // The server only lets a clock-in/out through with nothing waiting.
      if (event_type === "clock_in" || event_type === "clock_out") setMemos([]);
      return null;
    },
    [load],
  );

  // Clock-in can't go through punch(): a late first clock-in comes back 422
  // asking for a reason, which swaps the card into the "why are you late"
  // form instead of showing an error.
  const clockIn = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/timeclock/punch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_type: "clock_in",
          late_reason: late ? lateReason.trim() : undefined,
        }),
      });
      if (sessionGone(res)) {
        sendToLogin();
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setState(body.state);
        setLate(null);
        setLateReason("");
        setMemos([]);
        // After hours, stay for <ShiftEndPrompt>: without an extension they'd be
        // clocked out again within 5 minutes.
        const shiftEnd = schedule?.effective_end_iso;
        const launch = pendingLaunch();
        if (launch && !(shiftEnd && Date.now() >= Date.parse(shiftEnd))) window.location.assign(launch);
      } else if (res.status === 422 && body.memos_required && Array.isArray(body.memos)) {
        setMemos(body.memos);
      } else if (res.status === 422 && body.late_reason_required) {
        setLate({ minutes: body.minutes_late, scheduled_start: body.scheduled_start });
      } else if (res.status === 409) {
        await load();
      } else {
        setError(typeof body.error === "string" ? body.error : "Clock in failed");
      }
    } catch {
      setError("Clock in failed");
    } finally {
      setBusy(false);
    }
  };
  const reasonReady = lateReason.trim().length >= 3;

  const locked = !loading && (state === null || state.status === "clocked_out");
  const memoHold = !locked && heldClockOut && memos.length > 0;

  const memoAcknowledged = async (memoId: string) => {
    const rest = memos.filter((m) => m.id !== memoId);
    setMemos(rest);
    if (rest.length > 0 || !heldClockOut) return;
    setHeldClockOut(false);
    const err = await punch("clock_out");
    if (err) alert(err);
  };
  const ctx = useMemo(
    () => ({ state, loading, punch, schedule, setSchedule }),
    [state, loading, punch, schedule],
  );

  return (
    <TimeClockContext.Provider value={ctx}>
      {children}
      {(locked || memoHold) && (
        <div
          className="fixed inset-0 z-[60] flex overflow-y-auto bg-background/90 p-4 backdrop-blur-md"
          role="dialog"
          aria-modal="true"
        >
          {memos.length > 0 ? (
            <div className="m-auto w-full max-w-2xl rounded-xl border bg-card p-8 shadow-lg">
              <MemoGateCard
                key={memos[0].id}
                memo={memos[0]}
                remaining={memos.length}
                action={locked ? "in" : "out"}
                onAcknowledged={memoAcknowledged}
                onCancel={locked ? undefined : () => setHeldClockOut(false)}
              />
              {locked && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-3 w-full text-muted-foreground"
                  onClick={() => signOut({ callbackUrl: "/login" })}
                >
                  <LogOut className="mr-2 h-4 w-4" />
                  Sign out
                </Button>
              )}
            </div>
          ) : (
          <div className="m-auto w-full max-w-md rounded-xl border bg-card p-8 text-center shadow-lg">
            {late ? (
              <>
                <AlarmClock className="mx-auto h-10 w-10 text-amber-500" />
                <h2 className="mt-3 text-xl font-bold">
                  You&rsquo;re {late.minutes} minute{late.minutes === 1 ? "" : "s"} late
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Your shift started at {fmtTime(late.scheduled_start)}. Let your
                  manager know why, then clock in.
                </p>
                <Textarea
                  autoFocus
                  className="mt-4 text-left"
                  rows={3}
                  maxLength={500}
                  placeholder="e.g. Traffic on the highway, doctor's appointment ran over"
                  value={lateReason}
                  onChange={(e) => setLateReason(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && reasonReady) {
                      e.preventDefault();
                      clockIn();
                    }
                  }}
                />
              </>
            ) : (
              <>
                <Clock className="mx-auto h-10 w-10 text-primary" />
                <h2 className="mt-3 text-xl font-bold">You&rsquo;re clocked out</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Clock in to access the launcher. Everyone clocks in — including
                  managers and admins.
                </p>
              </>
            )}
            {error && (
              <p className="mt-3 text-sm text-destructive">{error}</p>
            )}
            <Button
              size="lg"
              className="mt-6 w-full"
              onClick={clockIn}
              disabled={busy || (!!late && !reasonReady)}
            >
              <LogIn className="mr-2 h-5 w-5" />
              {busy ? "Clocking in…" : "Clock in"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="mt-3 w-full text-muted-foreground"
              onClick={() => signOut({ callbackUrl: "/login" })}
              disabled={busy}
            >
              <LogOut className="mr-2 h-4 w-4" />
              Sign out
            </Button>
            <MyNumbersCompact />
            <TeamReportsCompact />
            <UpcomingTimeOff />
          </div>
          )}
        </div>
      )}
    </TimeClockContext.Provider>
  );
}

function fmtRange(start: string, end: string) {
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  const s = new Date(start + "T00:00:00").toLocaleDateString([], opts);
  if (start === end) return s;
  const e = new Date(end + "T00:00:00").toLocaleDateString([], opts);
  return `${s} – ${e}`;
}

// Compact list of the viewer's own upcoming time off — pending + approved
// only, end_date >= today. Fetched only while the gate is showing; renders
// nothing on quiet days so the clock-in card stays clean.
function UpcomingTimeOff() {
  const [rows, setRows] = useState<MyTimeOffRow[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/timeoff")
      .then((r) => (r.ok ? r.json() : []))
      .then((all: MyTimeOffRow[]) => {
        if (cancelled) return;
        const today = todayISO();
        setRows(
          all
            .filter((r) => r.end_date >= today && (r.status === "pending" || r.status === "approved"))
            .sort((a, b) => a.start_date.localeCompare(b.start_date)),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (rows.length === 0) return null;
  return (
    <div className="mt-6 pt-4 border-t text-left space-y-2">
      <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
        <CalendarCheck className="h-3.5 w-3.5" />
        Upcoming time off
      </div>
      <ul className="space-y-1.5">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center gap-2 text-sm">
            <Badge
              variant={r.status === "approved" ? "default" : "outline"}
              className="text-[10px] capitalize"
            >
              {r.status}
            </Badge>
            <span className="font-medium">{fmtRange(r.start_date, r.end_date)}</span>
            <span className="text-xs text-muted-foreground truncate">
              {TIME_OFF_TYPE_LABEL[r.type]}
              {r.subcategory ? ` · ${r.subcategory}` : ""}
              {!r.full_day && r.hours ? ` · ${r.hours}h` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
