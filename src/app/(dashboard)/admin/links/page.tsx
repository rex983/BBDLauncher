import { auth } from "@/auth";
import { canManageContent } from "@/lib/auth/permissions";
import { redirect } from "next/navigation";
import { getCachedLinks, getCachedUserAccess } from "@/lib/launcher/cache";
import type { ImportantLink } from "@/types/link";
import { LinksShell } from "./LinksShell";
import { getOffices } from "@/lib/org/lists";

// Server-rendered first paint from the launcher cache — the same rows GET
// /api/links returns to content managers (the admin layout gates this page
// to them), people included. The shell refetches the API after mutations.
export default async function AdminLinksPage() {
  // Checked here as well as in the layout: a layout isn't re-run on every
  // navigation, so it can't be the only gate on what this page loads.
  const session = await auth();
  if (!session?.user || !canManageContent(session.user.permRole)) redirect("/dashboard");
  const [links, userAccess, offices] = await Promise.all([
    getCachedLinks(),
    getCachedUserAccess(),
    getOffices(),
  ]);
  const usersByLinkId = new Map<string, string[]>();
  for (const u of userAccess) {
    if (!u.link_id) continue;
    const list = usersByLinkId.get(u.link_id) ?? [];
    list.push(u.profile_id);
    usersByLinkId.set(u.link_id, list);
  }
  const initial: ImportantLink[] = links.map((l) => ({ ...l, user_ids: usersByLinkId.get(l.id) || [] }));
  return <LinksShell initial={initial} offices={offices} />;
}
