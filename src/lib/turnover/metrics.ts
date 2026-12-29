// Client-safe hiring / turnover types and math. The data is loaded by
// ./service.ts. Every date is a YYYY-MM-DD day, so plain string comparison
// orders them.

import type { OffboardingReason } from "@/lib/offboarding/types";

/**
 * The day everyone already working here was loaded into the launcher. Those
 * accounts say nothing about when the person was hired, so they count toward
 * headcount but never as hires, and their length of stay is unknown.
 */
export const TRACKING_START = "2026-04-16";

export const EARLY_DAYS = 90;

/** "unrecorded": the account was turned off without an offboarding case. */
export type LeaveReason = OffboardingReason | "unrecorded";

interface Who {
  /** null once the account has been removed. */
  profile_id: string | null;
  name: string;
  office: string | null;
  role: string | null;
}

export interface Hire extends Who {
  key: string;
  date: string;
}

export interface Departure extends Who {
  key: string;
  case_id: string | null;
  date: string;
  reason: LeaveReason;
  /** Days from hire to last day; null when the hire date isn't known. */
  tenure_days: number | null;
}

/** When someone counted toward headcount. Null start = before tracking. */
export interface Span {
  office: string | null;
  start: string | null;
  end: string | null;
}

export interface TurnoverData {
  today: string;
  hires: Hire[];
  departures: Departure[];
  spans: Span[];
  /** Turned-off accounts with no case and no known date: not counted. */
  undated: Who[];
}

export interface MonthRow {
  month: string; // YYYY-MM
  hired: number;
  left: number;
  reasons: Partial<Record<LeaveReason, number>>;
  /** Headcount at the end of the month (or today, for the current one). */
  headcount: number;
  rate: number | null;
}

const DAY_MS = 86_400_000;

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
}

function dayBefore(day: string): string {
  return new Date(Date.parse(day) - DAY_MS).toISOString().slice(0, 10);
}

/** "2026-12" moved by n months. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** People employed at the end of `day`. */
export function headcountOn(spans: Span[], day: string): number {
  return spans.filter((s) => (s.start === null || s.start <= day) && (s.end === null || s.end > day)).length;
}

/** People who left as a share of the average of opening and closing headcount. */
function turnoverRate(left: number, opening: number, closing: number): number | null {
  const avg = (opening + closing) / 2;
  return avg > 0 ? left / avg : null;
}

function countReasons(rows: Departure[]): Partial<Record<LeaveReason, number>> {
  const out: Partial<Record<LeaveReason, number>> = {};
  for (const d of rows) out[d.reason] = (out[d.reason] ?? 0) + 1;
  return out;
}

/** Everything the page shows for the months from `fromMonth` up to today. */
export function summarize(data: TurnoverData, fromMonth: string) {
  const { today, spans } = data;
  const firstMonth = TRACKING_START.slice(0, 7);
  const start = fromMonth < firstMonth ? firstMonth : fromMonth;
  const from = start === firstMonth ? TRACKING_START : `${start}-01`;
  // The day tracking began already holds everyone who was loaded that day.
  const openingOf = (day: string) => headcountOn(spans, day === TRACKING_START ? day : dayBefore(day));

  const inRange = (r: { date: string }) => r.date >= from && r.date <= today;
  const hires = data.hires.filter(inRange);
  const departures = data.departures.filter(inRange);

  const months: MonthRow[] = [];
  for (let m = start; m <= today.slice(0, 7); m = addMonths(m, 1)) {
    const monthEnd = dayBefore(`${addMonths(m, 1)}-01`);
    const close = headcountOn(spans, monthEnd < today ? monthEnd : today);
    const open = openingOf(m === firstMonth ? TRACKING_START : `${m}-01`);
    const left = departures.filter((d) => d.date.startsWith(m));
    months.push({
      month: m,
      hired: hires.filter((h) => h.date.startsWith(m)).length,
      left: left.length,
      reasons: countReasons(left),
      headcount: close,
      rate: turnoverRate(left.length, open, close),
    });
  }

  const headcount = headcountOn(spans, today);
  const known = departures.filter((d) => d.tenure_days !== null);
  return {
    from,
    hires,
    departures,
    months,
    headcount,
    rate: turnoverRate(departures.length, openingOf(from), headcount),
    reasons: countReasons(departures),
    early: known.filter((d) => d.tenure_days! < EARLY_DAYS).length,
    knownTenure: known.length,
    upcomingHires: data.hires.filter((h) => h.date > today),
    upcomingDepartures: data.departures.filter((d) => d.date > today),
  };
}
