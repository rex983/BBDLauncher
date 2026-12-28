import { notFound } from "next/navigation";
import { auth } from "@/auth";
import { canRunOffboarding, isAdmin } from "@/lib/auth/permissions";
import { getCaseDetail } from "@/lib/offboarding/service";
import { OffboardingCaseShell } from "@/components/features/offboarding/OffboardingCaseShell";

export default async function OffboardingCasePage({ params }: { params: Promise<{ id: string }> }) {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canRunOffboarding(session.user.permRole, session.user.can_offboard)) notFound();
  const { id } = await params;
  const detail = await getCaseDetail(id);
  if (!detail) notFound();
  return <OffboardingCaseShell initial={detail} isAdmin={isAdmin(session.user.permRole)} />;
}
