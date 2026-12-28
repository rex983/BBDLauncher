import { notFound } from "next/navigation";
import { auth } from "@/auth";
import { canRunOffboarding } from "@/lib/auth/permissions";
import { getTemplate } from "@/lib/offboarding/service";
import { ChecklistTemplateShell } from "@/components/features/offboarding/ChecklistTemplateShell";

export default async function OffboardingChecklistPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canRunOffboarding(session.user.permRole, session.user.can_offboard)) notFound();
  const { sections, items } = await getTemplate();
  return <ChecklistTemplateShell initialSections={sections} initialItems={items} />;
}
