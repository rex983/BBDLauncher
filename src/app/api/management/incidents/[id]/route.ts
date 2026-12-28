import {
  isOwnRecord,
  isTargetInScope,
  ownRecordResponse,
  outrankedResponse,
  targetOutranksViewer,
  requireTimeDataAccess,
} from "@/lib/auth/scope-check";
import {
  EVENT_LABEL,
  logIncidentEvent,
  type FieldChange,
} from "@/lib/incidents/audit";
import { extractActorHeaders } from "@/lib/http";
import { composeIncidentDocument } from "@/lib/incidents/types";
import { isOwnedObjectPath } from "@/lib/attachments/safe-path";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";

// GET one report with full body + signatures + activity timeline. Scope-
// gated on the subject employee — same access rules as list, plus the
// incident row must belong to someone the viewer can see.
export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });

  const gate = await requireTimeDataAccess(null, "view");
  if (!gate.ok) return gate.response;
  const { session, supabase, scope, viewerIsAdmin } = gate;

  const { data: row, error } = await supabase
    .from("incident_reports")
    .select(
      "id, number, employee_profile_id, reporter_profile_id, title, severity, category, status, occurred_at, description, document, problem, proposed_solution, manager_notes, acknowledgement_text, attachments, manager_signed_at, manager_signature_text, employee_signed_at, employee_signature_text, document_hash, manager_signature_hash, employee_signature_hash, cancelled_at, cancelled_reason, created_at, updated_at",
    )
    .eq("id", id)
    .single();
  if (error || !row) {
    return NextResponse.json({ error: error?.message || "Not found" }, { status: 404 });
  }
  // A report filed against you is read through /api/incidents (no manager notes).
  if (isOwnRecord(viewerIsAdmin, session, row.employee_profile_id)) return ownRecordResponse();

  // Events first — the actor id list depends on the event rows. Then a
  // single batched profile fetch covers the reporter, the subject
  // employee (which the scope check also reads), and every actor referenced
  // by the audit trail. Old flow ran the employee scope check as its own
  // query on top of these; folding it into the batch saves one round-trip.
  const { data: events } = await supabase
    .from("incident_report_events")
    .select("id, event_type, actor_profile_id, actor_ip, actor_ua, details, created_at")
    .eq("incident_report_id", row.id)
    .order("created_at", { ascending: true });

  const actorIds = new Set<string>();
  if (row.reporter_profile_id) actorIds.add(row.reporter_profile_id);
  actorIds.add(row.employee_profile_id);
  for (const e of events || []) {
    if (e.actor_profile_id) actorIds.add(e.actor_profile_id as string);
  }
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, email, name:full_name, office, department, is_active, role")
    .in("id", Array.from(actorIds));
  const profileMap = new Map((profiles || []).map((p) => [p.id, p]));

  if (!viewerIsAdmin) {
    const emp = profileMap.get(row.employee_profile_id);
    if (!emp) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!isTargetInScope(scope, emp)) {
      return NextResponse.json({ error: "Out of scope" }, { status: 403 });
    }
    if (await targetOutranksViewer(session, row.employee_profile_id, emp.role)) return outrankedResponse();
  }

  return NextResponse.json({
    ...row,
    employee: profileMap.get(row.employee_profile_id) || null,
    reporter: row.reporter_profile_id
      ? profileMap.get(row.reporter_profile_id) || null
      : null,
    events: (events || []).map((e) => ({
      ...e,
      event_label: EVENT_LABEL[e.event_type as keyof typeof EVENT_LABEL] ?? e.event_type,
      actor: e.actor_profile_id ? profileMap.get(e.actor_profile_id as string) || null : null,
    })),
  });
}

const attachmentSchema = z.object({
  path: z.string().min(1),
  filename: z.string().min(1),
  size: z.number().nonnegative(),
  mime: z.string().min(1),
});

const editSchema = z.object({
  title: z.string().min(3).max(200).optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  category: z
    .enum(["attendance", "performance", "conduct", "safety", "policy", "other"])
    .optional(),
  // New callers send the three sections; the endpoint recomposes `document`
  // from problem + proposed_solution whenever either changes. Legacy
  // callers can still send `document` directly.
  problem: z.string().min(3).max(15_000).optional(),
  proposed_solution: z.string().min(3).max(15_000).optional(),
  manager_notes: z.string().max(15_000).nullable().optional(),
  document: z.string().min(10).max(30_000).optional(),
  acknowledgement_text: z.string().max(5_000).optional(),
  // Full attachment list at edit-save time — server diffs against the
  // existing array to produce an audit log entry showing what was added
  // or removed. Absent means "no change".
  attachments: z.array(attachmentSchema).max(10).optional(),
});

// PATCH — edit an incident report.
//
//   * Managers can edit only while status is draft OR awaiting_manager_sig.
//   * Admins can also edit once the report is signed. When an admin edits
//     a signed row (awaiting_employee_sig / completed), we invalidate every
//     signature + hash on the row and roll the status back to
//     awaiting_manager_sig — substantive edits require re-signing. The
//     event is written to the audit log with type "admin_override_edit"
//     so HR can see later who touched what and when.
//   * Cancelled rows can't be edited (uncancel first via a separate flow —
//     not implemented; this is on purpose to keep terminal states terminal).
export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const parsed = editSchema.safeParse(await req.json());
  if (!parsed.success) {
    return validationError(parsed.error);
  }

  const gate = await requireTimeDataAccess(null, "edit");
  if (!gate.ok) return gate.response;
  const { session, supabase, scope, viewerIsAdmin } = gate;

  const { data: existing } = await supabase
    .from("incident_reports")
    .select(
      "id, employee_profile_id, status, title, severity, category, document, problem, proposed_solution, manager_notes, acknowledgement_text, attachments, manager_signed_at, employee_signed_at",
    )
    .eq("id", id)
    .single<{
      id: string;
      employee_profile_id: string;
      status: string;
      title: string;
      severity: string;
      category: string;
      document: string;
      problem: string | null;
      proposed_solution: string | null;
      manager_notes: string | null;
      acknowledgement_text: string;
      attachments: { path: string; filename: string; size: number; mime: string }[] | null;
      manager_signed_at: string | null;
      employee_signed_at: string | null;
    }>();
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (isOwnRecord(viewerIsAdmin, session, existing.employee_profile_id)) return ownRecordResponse();

  if (!viewerIsAdmin) {
    const { data: emp } = await supabase
      .from("profiles")
      .select("department, office, is_active, role")
      .eq("id", existing.employee_profile_id)
      .single();
    if (!emp) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!isTargetInScope(scope, emp)) {
      return NextResponse.json({ error: "Out of scope" }, { status: 403 });
    }
    if (await targetOutranksViewer(session, existing.employee_profile_id, emp.role)) return outrankedResponse();
  }

  if (existing.status === "cancelled") {
    return NextResponse.json(
      { error: "Cannot edit a cancelled report" },
      { status: 409 },
    );
  }

  const preSigning =
    existing.status === "draft" || existing.status === "awaiting_manager_sig";
  const isAdminOverride = !preSigning;
  if (isAdminOverride && !viewerIsAdmin) {
    return NextResponse.json(
      { error: "Cannot edit a report after signing has begun" },
      { status: 409 },
    );
  }

  // Diff the incoming values against the current row so the audit log shows
  // exactly what changed. Fields absent from the request stay untouched.
  const changes: FieldChange[] = [];
  const update: Record<string, unknown> = {};
  const fields: [string, string | null | undefined][] = [
    ["title", parsed.data.title],
    ["severity", parsed.data.severity],
    ["category", parsed.data.category],
    ["problem", parsed.data.problem],
    ["proposed_solution", parsed.data.proposed_solution],
    ["manager_notes", parsed.data.manager_notes],
    ["acknowledgement_text", parsed.data.acknowledgement_text],
  ];
  for (const [field, incoming] of fields) {
    if (incoming === undefined) continue;
    const current = (existing[field as keyof typeof existing] ?? null) as
      | string
      | null;
    const incomingValue = incoming === null ? null : incoming;
    if (incomingValue === current) continue;
    update[field] = incomingValue;
    changes.push({ field, from: current, to: incomingValue });
  }

  // If problem or proposed_solution changed (or the client sent an explicit
  // `document`), recompose the signed body. Legacy `document` wins if
  // present — that's how a caller can still edit the raw body.
  const nextProblem =
    (update.problem as string | undefined) ?? existing.problem;
  const nextSolution =
    (update.proposed_solution as string | undefined) ??
    existing.proposed_solution;
  if (parsed.data.document !== undefined) {
    if (parsed.data.document !== existing.document) {
      update.document = parsed.data.document;
      changes.push({
        field: "document",
        from: existing.document,
        to: parsed.data.document,
      });
    }
  } else if (
    (update.problem !== undefined || update.proposed_solution !== undefined) &&
    nextProblem &&
    nextSolution
  ) {
    const nextDoc = composeIncidentDocument({
      problem: nextProblem,
      proposedSolution: nextSolution,
    });
    if (nextDoc !== existing.document) {
      update.document = nextDoc;
      changes.push({
        field: "document",
        from: existing.document,
        to: nextDoc,
      });
    }
  }

  // Attachment diff — added / removed lists are recorded in the audit log
  // and the whole array is replaced on the row. Attachment changes are
  // NOT considered document-body edits, so they don't reset signatures
  // (see comment on `resetSignatures` below).
  if (parsed.data.attachments !== undefined) {
    const currentAttachments = Array.isArray(existing.attachments)
      ? existing.attachments
      : [];
    const currentPaths = new Set(currentAttachments.map((a) => a.path));
    const incomingPaths = new Set(parsed.data.attachments.map((a) => a.path));

    // Any newly-added attachment path must belong to this report's employee —
    // stops a manager smuggling in a file uploaded against a different
    // employee. Existing paths (retained from before this edit) are trusted.
    for (const a of parsed.data.attachments) {
      if (!currentPaths.has(a.path)) {
        if (!isOwnedObjectPath(a.path, existing.employee_profile_id)) {
          return NextResponse.json(
            { error: "Invalid attachment path" },
            { status: 400 },
          );
        }
      }
    }

    const added = parsed.data.attachments.filter((a) => !currentPaths.has(a.path));
    const removed = currentAttachments.filter((a) => !incomingPaths.has(a.path));
    if (added.length > 0 || removed.length > 0) {
      update.attachments = parsed.data.attachments;
      changes.push({
        field: "attachments",
        from: currentAttachments.map((a) => a.filename),
        to: parsed.data.attachments.map((a) => a.filename),
      });
    }
  }

  if (changes.length === 0) {
    return NextResponse.json({ error: "No changes" }, { status: 400 });
  }

  // Admin override on a signed report ONLY resets signatures when the
  // signed document body actually changed. Metadata edits (title, severity,
  // category, private manager_notes) leave the signature chain intact —
  // signatures only cover the document body itself, and manager_notes is
  // never visible to the employee so amending it can't affect their
  // acknowledgement.
  const documentChanged = "document" in update;
  const resetSignatures = isAdminOverride && documentChanged;
  if (resetSignatures) {
    update.status = "awaiting_manager_sig";
    update.document_hash = null;
    update.manager_signed_at = null;
    update.manager_signature_text = null;
    update.manager_signature_ip = null;
    update.manager_signature_ua = null;
    update.manager_signature_hash = null;
    update.employee_signed_at = null;
    update.employee_signature_text = null;
    update.employee_signature_ip = null;
    update.employee_signature_ua = null;
    update.employee_signature_hash = null;
  }

  const { data, error } = await supabase
    .from("incident_reports")
    .update(update)
    .eq("id", id)
    .select()
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const { ip, ua } = extractActorHeaders(req);
  logIncidentEvent({
    incidentReportId: id,
    eventType: isAdminOverride ? "admin_override_edit" : "edited",
    actorProfileId: session.user.profileId,
    actorIp: ip,
    actorUa: ua,
    details: {
      previous_status: existing.status,
      changes,
      signatures_reset: resetSignatures,
    },
  }).catch(() => undefined);

  return NextResponse.json(data);
}

// DELETE — soft-cancel. The row stays for audit history; status flips to
// 'cancelled' with a timestamp + who did it. Admins can cancel completed
// reports as an override (logged separately). Managers can only cancel
// while the report is still in flight.
export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const url = new URL(req.url);
  const reason = url.searchParams.get("reason")?.slice(0, 500) || null;

  const gate = await requireTimeDataAccess(null, "edit");
  if (!gate.ok) return gate.response;
  const { session, supabase, scope, viewerIsAdmin } = gate;

  const { data: existing } = await supabase
    .from("incident_reports")
    .select("id, employee_profile_id, status")
    .eq("id", id)
    .single();
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (isOwnRecord(viewerIsAdmin, session, existing.employee_profile_id)) return ownRecordResponse();

  if (!viewerIsAdmin) {
    const { data: emp } = await supabase
      .from("profiles")
      .select("department, office, is_active, role")
      .eq("id", existing.employee_profile_id)
      .single();
    if (!emp) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (!isTargetInScope(scope, emp)) {
      return NextResponse.json({ error: "Out of scope" }, { status: 403 });
    }
    if (await targetOutranksViewer(session, existing.employee_profile_id, emp.role)) return outrankedResponse();
  }

  if (existing.status === "completed" && !viewerIsAdmin) {
    return NextResponse.json(
      { error: "Only admins can cancel a completed incident report" },
      { status: 409 },
    );
  }
  if (existing.status === "cancelled") {
    return NextResponse.json({ ok: true, alreadyCancelled: true });
  }

  const isAdminOverride = existing.status === "completed";

  const { error } = await supabase
    .from("incident_reports")
    .update({
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      cancelled_by: session.user.profileId,
      cancelled_reason: reason,
    })
    .eq("id", id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const { ip, ua } = extractActorHeaders(req);
  logIncidentEvent({
    incidentReportId: id,
    eventType: isAdminOverride ? "admin_override_delete" : "cancelled",
    actorProfileId: session.user.profileId,
    actorIp: ip,
    actorUa: ua,
    details: {
      previous_status: existing.status,
      reason: reason ?? undefined,
    },
  }).catch(() => undefined);

  return NextResponse.json({ ok: true });
}
