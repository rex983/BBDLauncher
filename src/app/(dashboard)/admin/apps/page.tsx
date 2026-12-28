import { auth } from "@/auth";
import { canManageContent, isAdmin } from "@/lib/auth/permissions";
import { redirect } from "next/navigation";
import { loadAdminApps } from "@/lib/launcher/admin-apps";
import { AppsShell } from "./AppsShell";
import { getCachedRoles } from "@/lib/launcher/cache";
import { getOffices } from "@/lib/org/lists";

// Server-rendered first paint: same data and gating as GET /api/apps (the
// admin layout already limits this page to admins + managers; SSO configs
// only load for admins). The shell refetches the API after mutations.
export default async function AdminAppsPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canManageContent(session.user.permRole)) redirect("/dashboard");
  const [{ data }, roles, offices] = await Promise.all([
    loadAdminApps(isAdmin(session.user.permRole)),
    getCachedRoles(),
    getOffices(),
  ]);
  return <AppsShell initial={data} roles={roles} offices={offices} />;
}
