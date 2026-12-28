import { createAdminClient } from "@/lib/supabase/admin";
import { requireSession } from "@/lib/auth/require-session";
import {
  notifyIncidentCompleted,
  type IncidentCompletedPayload,
} from "@/lib/slack/notify";
import type { IncidentSeverity } from "@/lib/incidents/types";
import { hashDocument, hashEmployeeSignature } from "@/lib/incidents/hashing";
import { logIncidentEvent } from "@/lib/incidents/audit";
import { extractActorHeaders } from "@/lib/http";
import { dismissNotificationsByReference } from "@/lib/notifications/service";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";

const bodySchema = z.object({
  signature_text: z.string().min(2).max(200),
  acknowledged: z.literal(true),
});

// POST /api/incidents/[id]/sign — employee acknowledges the report. Locks
// the record (status = completed) with the typed name + timestamp + IP + UA
// for audit. Fires the completion Slack notification so HR knows the loop
// is closed.
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const session = await requireSession();
  if (session instanceof NextResponse) return session;

  const parsed = bodySchema.safeParse(await req.json());
  if (!parsed.success) {
    return validationError(parsed.error);
  }

  // The report and the signer's on-file name are independent — one round-trip.
  const supabase = createAdminClient();
  const [{ data: row }, { data: profile }] = await Promise.all([
    supabase
      .from("incident_reports")
      .select(
        "id, employee_profile_id, title, severity, status, document, document_hash, manager_signature_hash",
      )
      .eq("id", id)
      .single<{
        id: string;
        employee_profile_id: string;
        title: string;
        severity: string;
        status: string;
        document: string;
        document_hash: string | null;
        manager_signature_hash: string | null;
      }>(),
    supabase
      .from("profiles")
      .select("full_name")
      .eq("id", session.user.profileId)
      .single<{ full_name: string | null }>(),
  ]);
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (row.employee_profile_id !== session.user.profileId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (row.status !== "awaiting_employee_sig") {
    return NextResponse.json(
      { error: `Cannot sign in status "${row.status}"` },
      { status: 409 },
    );
  }

  // Tamper check: recompute the document hash from the row's current body
  // and confirm it matches the one recorded when the manager signed. If it
  // doesn't, someone (via direct DB edit) altered the document after the
  // manager's signature — bail rather than issue a signature over a
  // modified document.
  if (row.document_hash) {
    const currentHash = hashDocument(row.document);
    if (currentHash !== row.document_hash) {
      return NextResponse.json(
        {
          error:
            "Document integrity check failed — the report body has changed since the manager signed. Contact an admin.",
        },
        { status: 409 },
      );
    }
  }

  // Typed name must match the employee's on-file name (whitespace-collapsed,
  // case-insensitive). Same policy as the manager sign flow.
  const expected = (profile?.full_name || "").trim().toLowerCase().replace(/\s+/g, " ");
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

  // Chain the employee hash onto the document + manager's hash. Any later
  // edit to the row's manager sig or document text will break the chain
  // when a verifier recomputes.
  const employeeSignatureHash =
    row.document_hash && row.manager_signature_hash
      ? hashEmployeeSignature({
          documentHash: row.document_hash,
          managerSignatureHash: row.manager_signature_hash,
          signatureText,
          signedAt: now,
          ip,
          ua,
        })
      : null;

  const { data: updated, error } = await supabase
    .from("incident_reports")
    .update({
      status: "completed",
      employee_signed_at: now,
      employee_signature_text: signatureText,
      employee_signature_ip: ip,
      employee_signature_ua: ua,
      employee_signature_hash: employeeSignatureHash,
    })
    .eq("id", id)
    .eq("status", "awaiting_employee_sig")
    // Only what the signer may see: a bare select() also returned the
    // manager's private notes and the manager's IP and browser.
    .select("id, status, employee_signed_at, employee_signature_text, employee_signature_hash")
    .single();
  if (error || !updated) {
    return NextResponse.json(
      { error: error?.message || "Sign failed" },
      { status: 500 },
    );
  }

  const payload: IncidentCompletedPayload = {
    incidentId: row.id,
    employeeName: profile?.full_name || "Unknown",
    title: row.title,
    severity: row.severity as IncidentSeverity,
  };
  notifyIncidentCompleted(payload).catch(() => undefined);

  // Auto-dismiss the "awaiting your signature" bell — the workflow is
  // closed so hanging on to the ping just clutters the dropdown.
  dismissNotificationsByReference("incident_report", row.id, session.user.profileId).catch(
    () => undefined,
  );

  logIncidentEvent({
    incidentReportId: row.id,
    eventType: "employee_signed",
    actorProfileId: session.user.profileId,
    actorIp: ip,
    actorUa: ua,
    details: {
      signature_text: signatureText,
      employee_signature_hash: employeeSignatureHash,
    },
  }).catch(() => undefined);

  return NextResponse.json(updated);
}
