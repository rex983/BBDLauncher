import { createAdminClient } from "@/lib/supabase/admin";
import { requireSession } from "@/lib/auth/require-session";
import { canManageContent, isAdmin } from "@/lib/auth/permissions";
import { bustLauncherCache } from "@/lib/launcher/cache";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";
import { rowsFromCells } from "@/lib/launcher/access";
import { getOfficeNames } from "@/lib/org/lists";
import { NO_OFFICE } from "@/lib/org/constants";
import { setUserIds } from "@/lib/launcher/user-access";
import { httpUrl, ssoConfigSchema } from "@/lib/launcher/app-schema";

const appUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  url: httpUrl.optional(),
  icon_url: z.string().nullable().optional(),
  sso_type: z.enum(["none", "saml", "direct_link", "jwt"]).optional(),
  status: z.enum(["active", "inactive", "maintenance"]).optional(),
  display_order: z.number().optional(),
  open_in_new_tab: z.boolean().optional(),
  section_id: z.string().uuid().nullable().optional(),
  offices: z.array(z.string().min(1)).optional(),
  roles: z.array(z.string()).optional(),
  /** Office × role grid cells that can open the app. Replaces roles + offices. */
  access: z
    .array(z.object({ role: z.string().min(1), office: z.string().min(1) }))
    .max(500)
    .optional(),
  /** Individual people who can open the app, on top of the grid. */
  user_ids: z.array(z.string().uuid()).max(500).optional(),
  sso_config: ssoConfigSchema.nullable().optional(),
});

// True for an app with launcher sign-on (SAML or JWT), and when the read
// fails: unknown is treated as the protected case.
async function isSsoApp(id: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("launcher_apps")
    .select("sso_type")
    .eq("id", id)
    .maybeSingle();
  if (error) return true;
  return data?.sso_type === "saml" || data?.sso_type === "jwt";
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const { id } = await params;
  const body = await req.json();
  const parsed = appUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return validationError(parsed.error);
  }
  const { roles, access, user_ids, sso_config, ...appData } = parsed.data;
  // Offices are admin-managed (migration 051); "none" is the grid's no-office row.
  const officeNames = await getOfficeNames();
  const unknownOffice =
    (appData.offices ?? []).find((o) => !officeNames.includes(o)) ??
    access?.find((c) => c.office !== NO_OFFICE && !officeNames.includes(c.office))?.office;
  if (unknownOffice) {
    return NextResponse.json({ error: `Unknown office "${unknownOffice}"` }, { status: 400 });
  }
  // The grid holds office limits now; the app's own office list stays empty.
  if (access) appData.offices = [];
  // Single sign-on decides where launch tokens (which carry the launching
  // user's role) get sent, so only admins can change it.
  const viewerIsAdmin = isAdmin(session.user.permRole);
  if (!viewerIsAdmin) delete appData.sso_type;
  const supabase = createAdminClient();
  // An app people sign in to through the launcher is the admins' to switch
  // off or point elsewhere; managers keep its name, icon, section and access.
  if (!viewerIsAdmin && (appData.status !== undefined || appData.url !== undefined)) {
    if (await isSsoApp(id)) {
      delete appData.status;
      delete appData.url;
    }
  }

  const { data: app, error } = await supabase
    .from("launcher_apps")
    .update(appData)
    .eq("id", id)
    .select()
    .single();

  if (error || !app) {
    return NextResponse.json({ error: error?.message || "Failed to update" }, { status: 500 });
  }

  // Update access: the grid if sent, otherwise the older role list (every office).
  if (access !== undefined || roles !== undefined) {
    const rows = access
      ? rowsFromCells(id, access, officeNames)
      : (roles || []).map((role_name: string) => ({ role_name, app_id: id, office: null }));
    const { error: delError } = await supabase.from("launcher_role_app_access").delete().eq("app_id", id);
    if (delError) return NextResponse.json({ error: delError.message }, { status: 500 });
    if (rows.length) {
      const { error: insError } = await supabase.from("launcher_role_app_access").insert(rows);
      if (insError) return NextResponse.json({ error: insError.message }, { status: 500 });
    }
  }

  if (user_ids !== undefined) {
    const userError = await setUserIds("app_id", id, user_ids);
    if (userError) return NextResponse.json({ error: userError }, { status: 500 });
  }

  // Update SSO config
  if (sso_config !== undefined && viewerIsAdmin) {
    await supabase.from("launcher_sso_configs").delete().eq("app_id", id);
    // The stored type, so a request that leaves sso_type out keeps the config.
    if (sso_config && (app.sso_type === "saml" || app.sso_type === "jwt")) {
      const { error: ssoError } = await supabase.from("launcher_sso_configs").insert({
        app_id: id,
        ...sso_config,
      });
      if (ssoError) {
        bustLauncherCache("apps");
        return NextResponse.json({ error: `Saved, but the sign-on settings were not: ${ssoError.message}` }, { status: 500 });
      }
    }
  }

  bustLauncherCache("apps");
  return NextResponse.json(app);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const { id } = await params;
  const supabase = createAdminClient();

  // Deleting an app takes its sign-on settings with it, which only admins
  // can put back.
  if (!isAdmin(session.user.permRole) && (await isSsoApp(id))) {
    return NextResponse.json(
      { error: "Only admins can delete an app that signs in through the launcher." },
      { status: 403 },
    );
  }

  const { error } = await supabase.from("launcher_apps").delete().eq("id", id);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  bustLauncherCache("apps");
  return NextResponse.json({ success: true });
}
