import { adminClient } from "./config";

// "Not clocked in, no apps." The launcher checks the time clock when it opens
// an app; this is the same rule for someone who already has the app open, so
// clocking out (or being clocked out at the end of a shift) closes it too.
// Keep it in step with isClockedIn in the launcher's lib/timesheets/server.ts.

/** Admins and owners may use apps off the clock, as in the launcher. */
const CLOCK_EXEMPT = new Set(["admin", "owner"]);

export function needsClock(role: string): boolean {
  return !CLOCK_EXEMPT.has(role);
}

const easternDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Is this the latest punch of someone on the clock? Lunch and breaks count as
 * on the clock. A punch from an earlier Eastern day never does: a shift ends
 * at midnight.
 */
export function isOnClock(
  latest: { event_type: string; occurred_at: string } | null,
  now = new Date(),
): boolean {
  return (
    !!latest &&
    latest.event_type !== "clock_out" &&
    easternDay.format(new Date(latest.occurred_at)) === easternDay.format(now)
  );
}

/** Clocked in right now? `undefined` = the launcher's database couldn't answer. */
export async function readClockedIn(profileId: string): Promise<boolean | undefined> {
  const { data, error } = await adminClient()
    .from("time_punches")
    .select("event_type, occurred_at")
    .eq("profile_id", profileId)
    .order("occurred_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.warn(`[launcher-kit] clock read failed (${error.code})`);
    return undefined;
  }
  return isOnClock(data as { event_type: string; occurred_at: string } | null);
}
