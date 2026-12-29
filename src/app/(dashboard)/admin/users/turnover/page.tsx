import { auth } from "@/auth";
import { notFound } from "next/navigation";
import { canManageContent, canRunOffboarding, isAdmin } from "@/lib/auth/permissions";
import { getCachedRoles } from "@/lib/launcher/cache";
import { getOffices } from "@/lib/org/lists";
import { loadTurnover } from "@/lib/turnover/service";
import { TurnoverShell } from "./TurnoverShell";

export const metadata = { title: "Hiring & turnover" };

// Who joined, who left and why. Reasons for leaving are offboarding data, so
// this follows /offboarding's rule (admins + the offboarding team), not the
// Users page's. Checked here, not only in the layout: layouts aren't re-run
// on every navigation.
export default async function TurnoverPage() {
  const session = await auth();
  const user = session?.user;
  if (!user || !canManageContent(user.permRole) || !canRunOffboarding(user.permRole, user.can_offboard)) notFound();

  const [data, roles, offices] = await Promise.all([loadTurnover(), getCachedRoles(), getOffices()]);
  return (
    <TurnoverShell
      data={data}
      roles={roles.map((r) => ({ name: r.name, display_name: r.display_name }))}
      offices={offices}
      isAdmin={isAdmin(user.permRole)}
    />
  );
}
