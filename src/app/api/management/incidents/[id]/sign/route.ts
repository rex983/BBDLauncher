import { isTargetInScope, outrankedResponse, requireTimeDataAccess, targetOutranksViewer } from "@/lib/auth/scope-check";
import {
  notifyIncidentSubmitted,
  type IncidentSubmittedPayload,
} from "@/lib/slack/notify";
import type { IncidentSeverity, IncidentCategory } from "@/lib/incidents/types";
import { hashDocument, hashManagerSignature } from "@/lib/incidents/hashing";
import { formatIncidentNumber } from "@/lib/incidents/types";
import { logIncidentEvent } from "@/lib/incidents/audit";
import { extractActorHeaders } from "@/lib/http";
import { createNotification } from "@/lib/notifications/service";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";

const bodySchema = z.object({
  // Typed signature — must match the manager's profile name exactly. UI
  // enforces this too, but the server is the authority.
  signature_text: z.string().min(2).max(200),
});

// POST /api/management/incidents/[id]/sign — manager signs the report.
// Only valid from awaiting_manager_sig; flips to awaiting_employee_sig and
// notifies HR via Slack (fire-and-forget).
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const parsed = bodySchema.safeParse(await req.json());
  if (!parsed.success) {
    return validationError(parsed.error);
  }

  const gate = await requireTimeDataAccess(null, "edit");
  if (!gate.ok) return gate.response;
  const { session, supabase, scope, viewerIsAdmin } = gate;

  const { data: row } = await supabase
    .from("incident_reports")
    .select(
      "id, number, employee_profile_id, reporter_profile_id, title, severity, category, status, document, attachments",
    )
    .eq("id", id)
    .single<{
      id: string;
      number: number | null;
      employee_profile_id: string;
      reporter_profile_id: string | null;
      title: string;
      severity: string;
      category: string;
      status: string;
      document: string;
      attachments: unknown;
    }>();
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  if (row.status !== "awaiting_manager_sig") {
    return NextResponse.json(
      { error: `Cannot sign in status "${row.status}"` },
      { status: 409 },
    );
  }

  // Subject employee (scope check + Slack payload) and the signer's on-file
  // name are independent lookups — fetch both in one round-trip.
  const [{ data: emp }, { data: reporterProfile }] = await Promise.all([
    supabase
      .from("profiles")
      .select("department, office, is_active, full_name, email, role")
      .eq("id", row.employee_profile_id)
      .single<{
        department: string | null;
        office: string | null;
        is_active: boolean;
        full_name: string | null;
        email: string | null;
        role: string | null;
      }>(),
    supabase
      .from("profiles")
      .select("full_name")
      .eq("id", session.user.profileId)
      .single<{ full_name: string | null }>(),
  ]);

  // Scope check on the subject employee.
  if (!viewerIsAdmin) {
    if (!emp) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!isTargetInScope(scope, emp)) {
      return NextResponse.json({ error: "Out of scope" }, { status: 403 });
    }
    if (await targetOutranksViewer(session, row.employee_profile_id, emp.role)) return outrankedResponse();
  }

  // Sanity check: manager can only sign a report they filed (or admin
  // override). Prevents random managers in the same scope from signing
  // someone else's draft.
  if (
    row.reporter_profile_id !== session.user.profileId &&
    !viewerIsAdmin
  ) {
    return NextResponse.json(
      { error: "Only the reporter can sign this report" },
      { status: 403 },
    );
  }

  // Confirm the typed name matches the manager's on-file full_name. Case-
  // insensitive because employees type "brandyn brumfield" as much as
  // "Brandyn Brumfield" — but whitespace must collapse identically.
  const expected = (reporterProfile?.full_name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const provided = parsed.data.signature_text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!expected || provided !== expected) {
    return NextResponse.json(
      { error: "Signature must match your full name on file" },
      { status: 400 },
    );
  }

  const now = new Date().toISOString();
  const { ip, ua } = extractActorHeaders(req);
  const signatureText = parsed.data.signature_text.trim();

  // Freeze the document at manager-sign time by hashing it. The employee
  // sign endpoint recomputes this same hash from the row's document to
  // verify no one edited the body between signatures.
  const documentHash = hashDocument(row.document);
  const managerSignatureHash = hashManagerSignature({
    documentHash,
    signatureText,
    signedAt: now,
    ip,
    ua,
  });

  const { data: updated, error } = await supabase
    .from("incident_reports")
    .update({
      status: "awaiting_employee_sig",
      manager_signed_at: now,
      manager_signature_text: signatureText,
      manager_signature_ip: ip,
      manager_signature_ua: ua,
      document_hash: documentHash,
      manager_signature_hash: managerSignatureHash,
    })
    .eq("id", id)
    .eq("status", "awaiting_manager_sig") // guard race
    .select()
    .single();
  if (error || !updated) {
    return NextResponse.json(
      { error: error?.message || "Sign failed" },
      { status: 500 },
    );
  }

  // Notify HR channel. Fire-and-forget — if slack is down or the webhook is
  // misconfigured, the sign action still succeeds.
  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  const payload: IncidentSubmittedPayload = {
    incidentId: row.id,
    employeeName: emp?.full_name || "Unknown",
    employeeEmail: emp?.email || "",
    reporterName: reporterProfile?.full_name || "Unknown",
    title: row.title,
    severity: row.severity as IncidentSeverity,
    category: row.category as IncidentCategory,
    attachmentCount: attachments.length,
  };
  notifyIncidentSubmitted(payload).catch(() => undefined);

  logIncidentEvent({
    incidentReportId: row.id,
    eventType: "manager_signed",
    actorProfileId: session.user.profileId,
    actorIp: ip,
    actorUa: ua,
    details: {
      signature_text: signatureText,
      document_hash: documentHash,
      manager_signature_hash: managerSignatureHash,
    },
  }).catch(() => undefined);

  // In-app bell: the employee sees this the moment we return — the
  // notifications realtime subscription on their session pushes the row
  // into the header immediately. Href deep-links to the specific report
  // (`openIncident` param), and IncidentPanel auto-opens the sign dialog
  // on mount when it matches a row it holds.
  const numberLabel = formatIncidentNumber(row.number);
  createNotification({
    userId: row.employee_profile_id,
    type: "incident_report_awaiting",
    title: "BBD management has sent you an incident report.",
    body: numberLabel ? `${numberLabel} · ${row.title}` : row.title,
    href: `/profile?openIncident=${row.id}#incidents`,
    referenceType: "incident_report",
    referenceId: row.id,
  }).catch(() => undefined);

  return NextResponse.json(updated);
}
