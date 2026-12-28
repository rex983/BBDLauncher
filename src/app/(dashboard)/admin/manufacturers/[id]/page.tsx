import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { canManageContent } from "@/lib/auth/permissions";
import { loadManufacturerDetail } from "@/lib/manufacturers/summary";
import { ManufacturerDetailShell } from "@/components/features/manufacturers/ManufacturerDetailShell";

// One manufacturer: what the launcher holds about it, its deposit as synced
// from Strapi, and who changed what. The admin layout limits this to admins
// + manager-tier.
export default async function ManufacturerPage({ params }: { params: Promise<{ id: string }> }) {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canManageContent(session.user.permRole)) redirect("/dashboard");
  const { id } = await params;
  const manufacturer = await loadManufacturerDetail(id);
  if (!manufacturer) notFound();
  return <ManufacturerDetailShell manufacturer={manufacturer} />;
}
