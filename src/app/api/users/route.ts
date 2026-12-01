import { createAdminClient } from "@/lib/supabase/admin";
import { syncApps } from "@/lib/cache-clear";
import { requireSession } from "@/lib/auth/require-session";
import { canManageContent, isAdmin } from "@/lib/auth/permissions";
import { managerAssignError } from "@/lib/auth/user-admin";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";
import { isKnownDepartment, isKnownOffice } from "@/lib/org/lists";
import { USER_COLUMNS } from "@/app/api/_lib/users";
import { permRoleResolver } from "@/lib/auth/perm-role";
import { getCachedRoles } from "@/lib/launcher/cache";
import { canManagePerson } from "@/lib/people/summary";

type UserRow = { role: string; office: string | null; avatar_url: string | null } & Record<string, unknown>;

const createSchema = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
  name: z.string().optional(),
  role: z.string().min(1).default("sales_rep"),
  office: z.string().min(1).nullable().optional(),
  department: z.string().min(1).nullable().optional(),
  is_it: z.boolean().optional(),
  can_offboard: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const viewerIsAdmin = isAdmin(session.user.permRole);
  // Managers only ever see active users. Admins default to active but can
  // opt into the full list with ?includeInactive=1 (used by the admin UI's
  // "Show inactive" toggle).
  const includeInactive =
    viewerIsAdmin && req.nextUrl.searchParams.get("includeInactive") === "1";

  const supabase = createAdminClient();
  let query = supabase
    .from("profiles")
    .select(`${USER_COLUMNS}, avatar_url`)
    .order("email");
  if (!includeInactive) {
    query = query.eq("is_active", true);
  }

  const [{ data: users }, roles] = await Promise.all([query, getCachedRoles().catch(() => [])]);
  // has_photo lets the list draw initials without a request per row;
  // can_manage is whether this viewer may edit / deactivate / remove them.
  return NextResponse.json(
    ((users || []) as unknown as Array<UserRow>).map(({ avatar_url, ...u }) => ({
      ...u,
      has_photo: !!avatar_url,
      can_manage: canManagePerson(session.user, u, roles),
    })),
  );
}

export async function POST(req: NextRequest) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const body = await req.json();
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return validationError(parsed.error);
  }

  const { email, name, role, office, department, is_it, can_offboard } = parsed.data;

  // Offices and departments are admin-managed (migration 051).
  const [officeOk, departmentOk] = await Promise.all([isKnownOffice(office), isKnownDepartment(department)]);
  if (!officeOk) return NextResponse.json({ error: "Unknown office" }, { status: 400 });
  if (!departmentOk) return NextResponse.json({ error: "Unknown department" }, { status: 400 });

  // Managers can only add people below their own role, in their own office.
  // Ranks compare permission roles (acts_as ?? role).
  if (!isAdmin(session.user.permRole)) {
    const permRoleOf = await permRoleResolver();
    const assignError = managerAssignError(
      { role: session.user.permRole, office: session.user.office },
      { role: permRoleOf(role), office: office ?? null },
    );
    if (assignError) return NextResponse.json({ error: assignError }, { status: 403 });
  }

  // IT capability gates the Help Desk queue — admin-only to grant.
  if (is_it && !isAdmin(session.user.permRole)) {
    return NextResponse.json(
      { error: "Only admins can grant the IT capability." },
      { status: 403 }
    );
  }
  if (can_offboard && !isAdmin(session.user.permRole)) {
    return NextResponse.json(
      { error: "Only admins can grant offboarding." },
      { status: 403 }
    );
  }

  const supabase = createAdminClient();

  const { data: roleRow } = await supabase
    .from("launcher_roles")
    .select("name")
    .eq("name", role)
    .maybeSingle();
  if (!roleRow) return NextResponse.json({ error: "Unknown role" }, { status: 400 });

  // Insert the profile directly. The shared DB has no auth.users FK on
  // profiles.id, and we don't manage Supabase Auth from the launcher —
  // users sign in via NextAuth (Google), which matches by email.
  // `approved: true` is required because ASC Engineering's signIn gate
  // blocks `approved === false`, and the column default is false.
  const { data: profile, error } = await supabase
    .from("profiles")
    .insert({
      email,
      full_name: name ?? null,
      role,
      office: office ?? null,
      department: department ?? null,
      is_it: is_it ?? false,
      can_offboard: can_offboard ?? false,
      approved: true,
    })
    .select(USER_COLUMNS)
    .single();

  if (error) {
    if (error.code === "23505") {
      return NextResponse.json(
        { error: "A user with that email already exists." },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  syncApps("user added");
  return NextResponse.json(profile, { status: 201 });
}
