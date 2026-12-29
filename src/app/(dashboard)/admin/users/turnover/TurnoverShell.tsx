"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { BarList } from "@/components/features/admin/usage-charts";
import { fmtDay } from "@/components/shared/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatCard } from "@/components/ui/stat-card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { OFFBOARDING_REASONS } from "@/lib/offboarding/types";
import { orgLabel, type OrgItem } from "@/lib/org/constants";
import {
  EARLY_DAYS,
  TRACKING_START,
  addMonths,
  summarize,
  type LeaveReason,
  type MonthRow,
  type TurnoverData,
} from "@/lib/turnover/metrics";

const ALL = "__all__";
const NONE = "__none__";

const REASONS: { value: LeaveReason; label: string }[] = [
  ...OFFBOARDING_REASONS,
  { value: "unrecorded", label: "No reason recorded" },
];
const reasonLabel = (r: LeaveReason) => REASONS.find((x) => x.value === r)?.label ?? r;

const PERIODS = [
  { value: "3", label: "Last 3 months" },
  { value: "6", label: "Last 6 months" },
  { value: "12", label: "Last 12 months" },
  { value: "year", label: "This year" },
  { value: "all", label: "All time" },
] as const;
type Period = (typeof PERIODS)[number]["value"];

function firstMonthOf(period: Period, today: string): string {
  if (period === "all") return TRACKING_START.slice(0, 7);
  if (period === "year") return `${today.slice(0, 4)}-01`;
  return addMonths(today.slice(0, 7), 1 - Number(period));
}

const fmtMonth = (m: string) =>
  new Date(`${m}-01T00:00:00`).toLocaleDateString("en-US", { month: "short", year: "numeric" });
const fmtRate = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);
const fmtStay = (days: number | null) =>
  days === null ? "—" : days < 60 ? `${days} day${days === 1 ? "" : "s"}` : `${Math.round(days / 30.44)} months`;
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

export function TurnoverShell({
  data,
  roles,
  offices,
  isAdmin,
}: {
  data: TurnoverData;
  roles: { name: string; display_name: string }[];
  offices: OrgItem[];
  isAdmin: boolean;
}) {
  const [period, setPeriod] = useState<Period>("12");
  const [office, setOffice] = useState(ALL);

  const scoped = useMemo<TurnoverData>(() => {
    if (office === ALL) return data;
    const here = (r: { office: string | null }) => (r.office ?? NONE) === office;
    return {
      today: data.today,
      hires: data.hires.filter(here),
      departures: data.departures.filter(here),
      spans: data.spans.filter(here),
      undated: data.undated.filter(here),
    };
  }, [data, office]);
  const s = useMemo(() => summarize(scoped, firstMonthOf(period, data.today)), [scoped, period, data.today]);

  const roleLabel = (r: string | null) => (r ? (roles.find((x) => x.name === r)?.display_name ?? r) : "—");
  const net = s.hires.length - s.departures.length;
  // Before the first recorded departure, "0 left" means nobody was writing it down.
  const firstDeparture = data.departures.at(-1)?.date ?? null;
  const leavingTracked = (month: string) => firstDeparture !== null && month >= firstDeparture.slice(0, 7);
  const upcoming = [
    ...s.upcomingHires.map((h) => ({ ...h, what: "Starts" })),
    ...s.upcomingDepartures.map((d) => ({ ...d, what: "Last day" })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  // Turned-off people's profiles only open for admins.
  const personLink = (name: string, href: string | null) =>
    href ? (
      <Link href={href} className="font-medium hover:underline">
        {name}
      </Link>
    ) : (
      <span className="font-medium">{name}</span>
    );
  const profileHref = (id: string | null) => (isAdmin && id ? `/admin/users/${id}` : null);

  return (
    <div className="space-y-4 [--hired:#257de0] [--left:#f47230] dark:[--hired:#338ced] dark:[--left:#e76624]">
      <div>
        <Button asChild variant="ghost" size="sm" className="-ml-2 mb-1">
          <Link href="/admin/users">
            <ArrowLeft className="h-4 w-4" />
            Users
          </Link>
        </Button>
        <h1 className="text-2xl font-bold">Hiring &amp; turnover</h1>
        <p className="text-muted-foreground">Who joined, who left and why, from onboarding and offboarding.</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Select value={period} onValueChange={(v) => setPeriod(v as Period)}>
          <SelectTrigger className="w-[170px]" aria-label="Period">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PERIODS.map((p) => (
              <SelectItem key={p.value} value={p.value}>
                {p.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={office} onValueChange={setOffice}>
          <SelectTrigger className="w-[170px]" aria-label="Office">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All offices</SelectItem>
            {offices.map((o) => (
              <SelectItem key={o.name} value={o.name}>
                {o.display_name}
              </SelectItem>
            ))}
            <SelectItem value={NONE}>No office</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground">
          {fmtDay(s.from)} to {fmtDay(data.today)}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard label="People now" value={String(s.headcount)} />
        <StatCard label="Hired" value={String(s.hires.length)} />
        <StatCard
          label="Left"
          value={String(s.departures.length)}
          sub={`Net change ${net > 0 ? "+" : net < 0 ? "−" : ""}${Math.abs(net)}`}
        />
        <StatCard label="Turnover" value={fmtRate(s.rate)} sub="Left ÷ average headcount, this period" />
        <StatCard
          label={`Left within ${EARLY_DAYS} days`}
          value={s.knownTenure ? `${s.early} of ${s.knownTenure}` : "—"}
          sub="Leavers with a known hire date"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Hired and left by month</CardTitle>
            {firstDeparture && s.from < firstDeparture && (
              <CardDescription>
                The first recorded departure is {fmtDay(firstDeparture)}. Anyone who left earlier isn&apos;t shown.
              </CardDescription>
            )}
          </CardHeader>
          <CardContent>
            <MonthChart months={s.months} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Why people left</CardTitle>
          </CardHeader>
          <CardContent>
            <BarList
              rows={REASONS.filter((r) => s.reasons[r.value])
                .map((r) => ({ key: r.value, label: r.label, n: s.reasons[r.value]! }))
                .sort((a, b) => b.n - a.n)}
              empty="Nobody left in this period."
            />
          </CardContent>
        </Card>
      </div>

      {upcoming.length > 0 && (
        <Section title="Coming up">
          <TableHeader>
            <TableRow>
              <TableHead>Person</TableHead>
              <TableHead>What</TableHead>
              <TableHead>Date</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {upcoming.map((u) => (
              <TableRow key={`${u.what}-${u.key}`}>
                <TableCell>{personLink(u.name, profileHref(u.profile_id))}</TableCell>
                <TableCell>{u.what}</TableCell>
                <TableCell>{fmtDay(u.date)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Section>
      )}

      <Section title="Who left">
        <TableHeader>
          <TableRow>
            <TableHead>Person</TableHead>
            <TableHead>Office</TableHead>
            <TableHead>Role</TableHead>
            <TableHead>Last day</TableHead>
            <TableHead>Reason</TableHead>
            <TableHead>Stayed</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {s.departures.length === 0 && <EmptyRow cols={6}>Nobody left in this period.</EmptyRow>}
          {s.departures.map((d) => (
            <TableRow key={d.key}>
              <TableCell>{personLink(d.name, d.case_id ? `/offboarding/${d.case_id}` : profileHref(d.profile_id))}</TableCell>
              <TableCell>{orgLabel(offices, d.office)}</TableCell>
              <TableCell>{roleLabel(d.role)}</TableCell>
              <TableCell>{fmtDay(d.date)}</TableCell>
              <TableCell>
                <Badge variant="outline">{reasonLabel(d.reason)}</Badge>
              </TableCell>
              <TableCell>{fmtStay(d.tenure_days)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Section>

      <Section title="Who was hired">
        <TableHeader>
          <TableRow>
            <TableHead>Person</TableHead>
            <TableHead>Office</TableHead>
            <TableHead>Role</TableHead>
            <TableHead>Hired</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {s.hires.length === 0 && <EmptyRow cols={4}>Nobody was hired in this period.</EmptyRow>}
          {s.hires.map((h) => (
            <TableRow key={h.key}>
              <TableCell>{personLink(h.name, profileHref(h.profile_id))}</TableCell>
              <TableCell>{orgLabel(offices, h.office)}</TableCell>
              <TableCell>{roleLabel(h.role)}</TableCell>
              <TableCell>{fmtDay(h.date)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Section>

      <Section title="Month by month">
        <TableHeader>
          <TableRow>
            <TableHead>Month</TableHead>
            <TableHead className="text-right">Hired</TableHead>
            <TableHead className="text-right">Left</TableHead>
            <TableHead>Reasons</TableHead>
            <TableHead className="text-right">People at month end</TableHead>
            <TableHead className="text-right">Turnover</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="tabular-nums">
          {[...s.months].reverse().map((m) => (
            <TableRow key={m.month}>
              <TableCell>{fmtMonth(m.month)}</TableCell>
              <TableCell className="text-right">{m.hired}</TableCell>
              <TableCell className="text-right">{leavingTracked(m.month) ? m.left : "—"}</TableCell>
              <TableCell className="text-muted-foreground">{reasonText(m) || "—"}</TableCell>
              <TableCell className="text-right">{m.headcount}</TableCell>
              <TableCell className="text-right">{leavingTracked(m.month) ? fmtRate(m.rate) : "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Section>

      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          Hire dates come from onboarding, or the day the account was added if there was no onboarding request. People
          already here on {fmtDay(TRACKING_START)} have no hire date on file, so they aren&apos;t counted as hires.
        </p>
        {scoped.undated.length > 0 && (
          <p>
            Not counted: {people(scoped.undated.length)} whose account is off with no leave date on file (
            {scoped.undated.map((u) => u.name).join(", ")}). Open an{" "}
            <Link href="/offboarding" className="underline underline-offset-4">
              offboarding case
            </Link>{" "}
            with their last day and reason to include them.
          </p>
        )}
      </div>
    </div>
  );
}

function reasonText(m: MonthRow): string {
  return REASONS.filter((r) => m.reasons[r.value])
    .map((r) => `${m.reasons[r.value]} ${r.label.toLowerCase()}`)
    .join(", ");
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">{title}</h2>
      <div className="rounded-md border">
        <Table>{children}</Table>
      </div>
    </section>
  );
}

function EmptyRow({ cols, children }: { cols: number; children: React.ReactNode }) {
  return (
    <TableRow>
      <TableCell colSpan={cols} className="py-8 text-center text-muted-foreground">
        {children}
      </TableCell>
    </TableRow>
  );
}

const AXIS = { fontSize: 12, fill: "var(--muted-foreground)" };

function MonthChart({ months }: { months: MonthRow[] }) {
  if (!months.some((m) => m.hired || m.left)) {
    return <p className="flex h-64 items-center justify-center text-sm text-muted-foreground">Nothing in this period yet.</p>;
  }
  return (
    <div className="h-64">
      <ResponsiveContainer>
        <BarChart data={months} margin={{ left: -20, right: 8 }} barGap={2}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="month" tickFormatter={fmtMonth} tick={AXIS} tickLine={false} axisLine={false} minTickGap={12} />
          <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
          <Tooltip
            cursor={{ fill: "var(--muted)", opacity: 0.5 }}
            content={({ active, payload }) => {
              const m = payload?.[0]?.payload as MonthRow | undefined;
              if (!active || !m) return null;
              const why = reasonText(m);
              return (
                <div className="max-w-72 rounded-lg border bg-popover p-2.5 text-xs text-popover-foreground shadow-md">
                  <div className="mb-1 font-semibold">{fmtMonth(m.month)}</div>
                  <TipRow color="var(--hired)" n={m.hired} label="hired" />
                  <TipRow color="var(--left)" n={m.left} label="left" />
                  {why && <div className="pl-5 text-muted-foreground">{why}</div>}
                </div>
              );
            }}
          />
          <Legend
            iconType="square"
            wrapperStyle={{ fontSize: 12 }}
            formatter={(v) => <span className="text-muted-foreground">{v}</span>}
          />
          <Bar dataKey="hired" name="Hired" fill="var(--hired)" isAnimationActive={false} maxBarSize={24} radius={[4, 4, 0, 0]} />
          <Bar dataKey="left" name="Left" fill="var(--left)" isAnimationActive={false} maxBarSize={24} radius={[4, 4, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function TipRow({ color, n, label }: { color: string; n: number; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="h-0.5 w-3 rounded-full" style={{ background: color }} />
      <span className="font-semibold tabular-nums">{n}</span>
      <span className="text-muted-foreground">{label}</span>
    </div>
  );
}
