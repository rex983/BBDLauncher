import { auth } from "@/auth";
import { getMyScheduleToday, getMyStateToday } from "@/lib/timesheets/server";
import { pendingMemosFor } from "@/lib/memos/pending";
import { NextResponse } from "next/server";

// Live clock state plus today's schedule (effective end = when the
// auto-clockout cron fires and what the T-5 min prompt counts back from).
// One request so <ClockGate> refreshes both on tab focus.
export async function GET() {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const [{ state }, schedule, memos] = await Promise.all([
    getMyStateToday(session.user.profileId),
    getMyScheduleToday(session.user.profileId),
    // Memos still to acknowledge: the gate shows them before the clock-in.
    pendingMemosFor(session.user.profileId),
  ]);
  return NextResponse.json({ state, schedule, memos });
}
