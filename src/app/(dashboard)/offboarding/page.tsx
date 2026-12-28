import { auth } from "@/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { canRunOffboarding, isAdmin } from "@/lib/auth/permissions";
import { notFound } from "next/navigation";
import { listCases } from "@/lib/offboarding/service";
import { OffboardingListShell } from "@/components/features/offboarding/OffboardingListShell";

export default async function OffboardingPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canRunOffboarding(session.user.permRole, session.user.can_offboard)) notFound();
  const supabase = createAdminClient();
  const [cases, { data: people }] = await Promise.all([
    listCases(),
    supabase
      .from("profiles")
      .select("id, email, name:full_name, role, office, department, is_active, can_offboard")
      .order("full_name", { ascending: true }),
  ]);
  return <OffboardingListShell initialCases={cases} people={people || []} isAdmin={isAdmin(session.user.permRole)} />;
}
