import { auth } from "@/auth";
import { canManageContent } from "@/lib/auth/permissions";
import { redirect } from "next/navigation";
import { getCachedSections } from "@/lib/launcher/cache";
import { SectionsShell } from "./SectionsShell";

// Server-rendered first paint from the launcher cache (same rows as GET
// /api/sections). The shell refetches the API after mutations.
export default async function AdminSectionsPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canManageContent(session.user.permRole)) redirect("/dashboard");
  return <SectionsShell initial={await getCachedSections()} />;
}
