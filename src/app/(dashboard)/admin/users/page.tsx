import { auth } from "@/auth";
import { canManageContent, canRunOffboarding } from "@/lib/auth/permissions";
import { redirect } from "next/navigation";
import { getCachedRoles } from "@/lib/launcher/cache";
import { getOrgLists } from "@/lib/org/lists";
import { UsersShell } from "./UsersShell";

// The admin layout limits this page to admins + manager-tier; the user list
// itself loads client-side from /api/users.
export default async function AdminUsersPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canManageContent(session.user.permRole)) redirect("/dashboard");
  const [roles, { offices, departments }] = await Promise.all([getCachedRoles(), getOrgLists()]);
  return (
    <UsersShell
      roles={roles.map((r) => ({ name: r.name, display_name: r.display_name }))}
      offices={offices}
      departments={departments}
      showTurnover={canRunOffboarding(session.user.permRole, session.user.can_offboard)}
    />
  );
}
