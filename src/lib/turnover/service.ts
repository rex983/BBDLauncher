import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { OffboardingReason } from "@/lib/offboarding/types";
import { TRACKING_START, daysBetween, type Departure, type Hire, type Span, type TurnoverData } from "./metrics";

// Hires and departures, worked out from records the launcher already keeps:
//
//   hired  the hire date on their onboarding request; without one, the day
//          their account was added. Accounts loaded on TRACKING_START have
//          no known hire date.
//   left   the last day and reason on their offboarding case (cancelled
//          cases don't count). An account turned off without a case uses the
//          day the audit log saw it happen, with no reason recorded.
//
// Callers must check canRunOffboarding first: this includes why people left.

type ProfileRow = {
  id: string;
  email: string;
  full_name: string | null;
  role: string | null;
  office: string | null;
  is_active: boolean | null;
  created_at: string;
};
type CaseRow = {
  id: string;
  profile_id: string | null;
  employee_name: string | null;
  employee_email: string;
  employee_role: string | null;
  employee_office: string | null;
  last_day: string;
  reason: OffboardingReason;
  status: string;
};
type RequestRow = {
  id: string;
  first_name: string;
  last_name: string;
  hire_date: string;
  account_email: string | null;
};

const easternDay = (d: string | Date) => new Date(d).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const norm = (s: string | null) => (s ?? "").trim().toLowerCase();

export async function loadTurnover(): Promise<TurnoverData> {
  const supabase = createAdminClient();
  const [profilesRes, casesRes, requestsRes, offRes] = await Promise.all([
    supabase.from("profiles").select("id, email, full_name, role, office, is_active, created_at"),
    supabase
      .from("offboarding_cases")
      .select("id, profile_id, employee_name, employee_email, employee_role, employee_office, last_day, reason, status")
      .neq("status", "cancelled")
      .order("last_day"),
    supabase.from("onboarding_requests").select("id, first_name, last_name, hire_date, account_email"),
    supabase
      .from("audit_log")
      .select("row_id, at")
      .eq("table_name", "profiles")
      .eq("action", "update")
      .eq("changes->is_active->>to", "false")
      .order("at", { ascending: false }),
  ]);
  for (const r of [profilesRes, casesRes, requestsRes, offRes]) if (r.error) throw new Error(r.error.message);

  const today = easternDay(new Date());
  const profiles = (profilesRes.data ?? []) as ProfileRow[];
  const cases = (casesRes.data ?? []) as CaseRow[];
  const requests = (requestsRes.data ?? []) as RequestRow[];

  const byEmail = new Map(profiles.map((p) => [norm(p.email), p]));
  const byName = new Map(profiles.filter((p) => p.full_name).map((p) => [norm(p.full_name), p]));
  const turnedOff = new Map<string, string>(); // most recent wins
  for (const r of offRes.data ?? []) {
    if (r.row_id && !turnedOff.has(r.row_id)) turnedOff.set(r.row_id, easternDay(r.at));
  }

  // ---- hires ----
  const hires: Hire[] = [];
  const hireDays = new Map<string, string[]>(); // profile id → hire dates
  for (const r of requests) {
    const name = `${r.first_name} ${r.last_name}`;
    const p = byEmail.get(norm(r.account_email)) ?? byName.get(norm(name));
    hires.push({
      key: r.id,
      profile_id: p?.id ?? null,
      name: p?.full_name || name,
      office: p?.office ?? null,
      role: p?.role ?? null,
      date: r.hire_date,
    });
    if (p) hireDays.set(p.id, [...(hireDays.get(p.id) ?? []), r.hire_date]);
  }
  for (const p of profiles) {
    const added = easternDay(p.created_at);
    if (hireDays.has(p.id) || added <= TRACKING_START) continue;
    hires.push({ key: p.id, profile_id: p.id, name: p.full_name || p.email, office: p.office, role: p.role, date: added });
    hireDays.set(p.id, [added]);
  }

  // The hire this departure ended: the latest one on or before the last day.
  const tenure = (profileId: string | null, lastDay: string): number | null => {
    const start = (hireDays.get(profileId ?? "") ?? []).filter((d) => d <= lastDay).sort().at(-1);
    return start ? daysBetween(start, lastDay) : null;
  };

  // ---- departures ----
  const departures: Departure[] = [];
  const lastCase = new Map<string, CaseRow>(); // cases are ordered by last_day
  const spans: Span[] = [];
  for (const c of cases) {
    if (c.profile_id) lastCase.set(c.profile_id, c);
    // Account since removed: they were here until their last day.
    else spans.push({ office: c.employee_office, start: null, end: c.last_day });
    departures.push({
      key: c.id,
      case_id: c.id,
      profile_id: c.profile_id,
      name: c.employee_name || c.employee_email,
      office: c.employee_office,
      role: c.employee_role,
      date: c.last_day,
      reason: c.reason,
      tenure_days: tenure(c.profile_id, c.last_day),
    });
  }

  const undated: TurnoverData["undated"] = [];
  for (const p of profiles) {
    const who = { profile_id: p.id, name: p.full_name || p.email, office: p.office, role: p.role };
    const c = lastCase.get(p.id);
    let end: string | null = null;
    if (c) {
      // Active again after a finished case = they came back.
      end = p.is_active !== false && c.status === "completed" ? null : c.last_day;
    } else if (p.is_active === false) {
      const off = turnedOff.get(p.id);
      if (!off) {
        undated.push(who);
        continue;
      }
      end = off;
      departures.push({ ...who, key: p.id, case_id: null, date: off, reason: "unrecorded", tenure_days: tenure(p.id, off) });
    }
    const start = (hireDays.get(p.id) ?? []).sort()[0] ?? null;
    spans.push({ office: p.office, start, end });
  }

  const newestFirst = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date);
  return {
    today,
    hires: hires.sort(newestFirst),
    departures: departures.sort(newestFirst),
    spans,
    undated: undated.sort((a, b) => a.name.localeCompare(b.name)),
  };
}
