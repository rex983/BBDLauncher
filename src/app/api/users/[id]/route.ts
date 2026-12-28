import { createAdminClient } from "@/lib/supabase/admin";
import { requireSession } from "@/lib/auth/require-session";
import { canManageContent, isAdmin } from "@/lib/auth/permissions";
import { managerAssignError, managerTargetError } from "@/lib/auth/user-admin";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";
import { isKnownDepartment, isKnownOffice } from "@/lib/org/lists";
import { permRoleResolver } from "@/lib/auth/perm-role";
import { USER_COLUMNS } from "@/app/api/_lib/users";
import { revalidateSessionProfiles } from "@/lib/auth/session-profile";

const updateSchema = z.object({
  name: z.string().nullable().optional(),
  role: z.string().min(1).optional(),
  office: z.string().min(1).nullable().optional(),
  department: z.string().min(1).nullable().optional(),
  is_it: z.boolean().optional(),
  can_offboard: z.boolean().optional(),
  is_active: z.boolean().optional(),
});

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const { id } = await params;
  const body = await req.json();
  const parsed = updateSchema.safeParse(body);

  if (!parsed.success) {
    return validationError(parsed.error);
  }

  // Offices and departments are admin-managed (migration 051).
  const [officeOk, departmentOk] = await Promise.all([
    isKnownOffice(parsed.data.office),
    isKnownDepartment(parsed.data.department),
  ]);
  if (!officeOk) return NextResponse.json({ error: "Unknown office" }, { status: 400 });
  if (!departmentOk) return NextResponse.json({ error: "Unknown department" }, { status: 400 });

  const supabase = createAdminClient();

  const updates: Record<string, unknown> = {};
  if (parsed.data.name !== undefined) updates.full_name = parsed.data.name;
  if (parsed.data.role !== undefined) updates.role = parsed.data.role;
  if (parsed.data.office !== undefined) updates.office = parsed.data.office;
  if (parsed.data.department !== undefined) updates.department = parsed.data.department;
  if (parsed.data.is_it !== undefined) updates.is_it = parsed.data.is_it;
  if (parsed.data.can_offboard !== undefined) updates.can_offboard = parsed.data.can_offboard;
  if (parsed.data.is_active !== undefined) updates.is_active = parsed.data.is_active;

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  const securityChange =
    parsed.data.role !== undefined ||
    parsed.data.office !== undefined ||
    parsed.data.department !== undefined ||
    parsed.data.is_it !== undefined ||
    parsed.data.can_offboard !== undefined ||
    parsed.data.is_active !== undefined;
  const viewerIsAdmin = isAdmin(session.user.permRole);
  const needsPrefetch = !viewerIsAdmin || securityChange;
  const deactivating = parsed.data.is_active === false;

  // The role lookup and the target prefetch are independent — run both at once.
  const [roleRes, beforeRes] = await Promise.all([
    parsed.data.role !== undefined
      ? supabase
          .from("launcher_roles")
          .select("name")
          .eq("name", parsed.data.role)
          .maybeSingle()
      : null,
    needsPrefetch
      ? supabase
          .from("profiles")
          .select("role, office, department, is_active, session_version")
          .eq("id", id)
          .single()
      : null,
  ]);

  // Any assigned role must be an existing entry in launcher_roles. Without
  // this check a manager could stamp a user with an arbitrary string that
  // downstream permission helpers wouldn't recognize.
  if (roleRes && !roleRes.data) {
    return NextResponse.json(
      { error: "Unknown role" },
      { status: 400 }
    );
  }

  if (beforeRes) {
    const before = beforeRes.data;
    if (!before) return NextResponse.json({ error: "User not found" }, { status: 404 });

    if (!viewerIsAdmin) {
      const deny = (error: string) => NextResponse.json({ error }, { status: 403 });
      if (id === session.user.profileId) {
        // The form sends every field, so only refuse actual changes.
        const changed =
          (parsed.data.role !== undefined && parsed.data.role !== before.role) ||
          (parsed.data.office !== undefined && parsed.data.office !== before.office) ||
          (parsed.data.department !== undefined && parsed.data.department !== before.department) ||
          (parsed.data.is_active !== undefined && parsed.data.is_active !== before.is_active);
        if (changed) return deny("You can't change your own role, office, department or status.");
      } else {
        // Ranks compare permission roles (acts_as ?? role).
        const permRoleOf = await permRoleResolver();
        const viewer = { role: session.user.permRole, office: session.user.office };
        const targetError = managerTargetError(viewer, { ...before, role: permRoleOf(before.role) });
        if (targetError) return deny(targetError);
        // Deactivating is offboarding's call; undoing it is an admin's.
        if (before.is_active === false && parsed.data.is_active === true) {
          return deny("Only admins can reactivate a deactivated account.");
        }
        const assignError = managerAssignError(viewer, {
          role: parsed.data.role === undefined ? undefined : permRoleOf(parsed.data.role),
          office: parsed.data.office,
        });
        if (assignError) return deny(assignError);
      }
      if (parsed.data.is_it !== undefined) {
        return NextResponse.json(
          { error: "Only admins can change the IT capability." },
          { status: 403 }
        );
      }
      if (parsed.data.can_offboard !== undefined) {
        return NextResponse.json(
          { error: "Only admins can change who runs offboarding." },
          { status: 403 }
        );
      }
    }

    // Bump session_version when role/office changes so live JWTs in sibling
    // apps (QSB, ASC) refresh on next request instead of carrying stale claims.
    if (securityChange) {
      updates.session_version = ((before?.session_version as number | null) ?? 1) + 1;
    }
  }

  // Deactivation also bumps signed_out_at so the launcher jwt callback
  // ejects the user on their very next request rather than waiting for a
  // natural token refresh.
  if (deactivating) {
    updates.signed_out_at = new Date().toISOString();
  }

  const { data, error } = await supabase
    .from("profiles")
    .update(updates)
    .eq("id", id)
    .select(USER_COLUMNS)
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  revalidateSessionProfiles();

  return NextResponse.json(data);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const { id } = await params;

  if (session.user.profileId === id) {
    return NextResponse.json(
      { error: "You cannot delete your own account." },
      { status: 400 }
    );
  }

  const supabase = createAdminClient();

  // Managers can only delete people below them in their own office.
  if (!isAdmin(session.user.permRole)) {
    const { data: target } = await supabase
      .from("profiles")
      .select("role, office")
      .eq("id", id)
      .single();
    if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });
    const permRoleOf = await permRoleResolver();
    const targetError = managerTargetError(
      { role: session.user.permRole, office: session.user.office },
      { ...target, role: permRoleOf(target.role) },
    );
    if (targetError) return NextResponse.json({ error: targetError }, { status: 403 });
  }

  // Delete the profile directly. ASC manages its own auth.users lifecycle —
  // launcher does not touch Supabase Auth users on the shared DB.
  const { error } = await supabase.from("profiles").delete().eq("id", id);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  revalidateSessionProfiles();

  return NextResponse.json({ success: true });
}
