import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { memoTrackingScope, type MemoPerson } from "@/lib/memos/scope";
import { canViewTimeData, isAdmin } from "@/lib/auth/permissions";
import type { MemoEventType } from "@/lib/memos/audit";
import type {
  MemoAcknowledgementMode,
  MemoAttachment,
  MemoAudienceScope,
  MemoCategory,
  MemoPriority,
  MemoStatus,
} from "@/lib/memos/types";
import { ManagerMemoView } from "./ManagerMemoView";

export interface ManagerMemoPageData {
  id: string;
  number: number | null;
  title: string;
  body: string;
  category: MemoCategory;
  priority: MemoPriority;
  acknowledgement_mode: MemoAcknowledgementMode;
  audience_scope: MemoAudienceScope;
  audience_office: string | null;
  audience_department: string | null;
  effective_date: string | null;
  published_at: string | null;
  status: MemoStatus;
  attachments: MemoAttachment[] | null;
  edit_count: number;
  last_edited_at: string | null;
  document_hash: string | null;
  author_signature_text: string | null;
  author_signature_hash: string | null;
  author_signed_at: string | null;
  author: { id: string; name: string | null; email: string | null } | null;
  recipients: {
    id: string;
    profile_id: string;
    delivered_at: string;
    read_at: string | null;
    acknowledged_at: string | null;
    signature_text: string | null;
    name: string | null;
    office: string | null;
    is_active: boolean;
  }[];
  events: {
    id: string;
    event_type: MemoEventType | string;
    actor_profile_id: string | null;
    details: Record<string, unknown> | null;
    created_at: string;
    actor_name: string | null;
  }[];
  stats: { delivered: number; read: number; acknowledged: number };
}

interface ProfileSlice {
  id: string;
  full_name: string | null;
  email: string | null;
}

// Full-page manager view: memo body + recipient roster + audit timeline
// + edit/publish/archive controls. Replaces the modal dialog so memos —
// which can carry a lot of body text + a long recipient list — have room
// to breathe. Same visibility rules as GET /api/management/memos/[id].
export default async function ManagerMemoDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!canViewTimeData(session.user.permRole)) redirect("/dashboard");

  const supabase = createAdminClient();
  // One read stage: the author, recipient and actor profiles ride along as
  // embeds, and the recipient/event reads run alongside the memo read —
  // the scope check below runs before any of them reach the page.
  const [{ data: memoRow }, recipRes, eventsRes] = await Promise.all([
    supabase
      .from("office_memos")
      .select(
        "id, number, title, body, category, priority, acknowledgement_mode, audience_scope, audience_office, audience_department, effective_date, published_at, status, attachments, edit_count, last_edited_at, document_hash, author_signature_text, author_signature_hash, author_signed_at, author_profile_id, author:profiles!author_profile_id(id, full_name, email)",
      )
      .eq("id", id)
      .single(),
    supabase
      .from("office_memo_recipients")
      .select(
        "id, profile_id, delivered_at, read_at, acknowledged_at, signature_text, person:profiles!profile_id(id, full_name, email, department, office, is_active)",
      )
      .eq("memo_id", id)
      .order("delivered_at", { ascending: true }),
    supabase
      .from("office_memo_events")
      .select(
        "id, event_type, actor_profile_id, details, created_at, person:profiles!actor_profile_id(id, full_name, email, department, office, is_active)",
      )
      .eq("memo_id", id)
      .order("created_at", { ascending: true }),
  ]);
  if (!memoRow) notFound();
  const { author: authorEmbed, ...memo } = memoRow;
  // Many-to-one embeds come back as a single object (or null); the
  // generic client types them as arrays.
  const author = authorEmbed as unknown as ProfileSlice | null;

  // Scope: author + admin always see; other manager-tier only see if
  // published AND their scope overlaps the audience.
  const admin = isAdmin(session.user.permRole);
  const isAuthor = memo.author_profile_id === session.user.profileId;
  if (!admin && !isAuthor) {
    if (memo.status !== "published") notFound();
    const overlaps =
      memo.audience_scope === "company" ||
      (memo.audience_scope === "office" &&
        memo.audience_office === session.user.office) ||
      (memo.audience_scope === "department" &&
        memo.audience_department === session.user.department);
    if (!overlaps) notFound();
  }

  const nameMap = new Map<string, string>();
  const peopleMap = new Map<string, MemoPerson>();
  for (const row of [...(recipRes.data || []), ...(eventsRes.data || [])]) {
    const p = row.person as unknown as (ProfileSlice & MemoPerson) | null;
    if (!p) continue;
    nameMap.set(p.id, p.full_name || p.email || p.id);
    peopleMap.set(p.id, p);
  }

  // Non-author managers only see tracking for their own team.
  const visible = memoTrackingScope(session.user, isAuthor);
  const recipients = (recipRes.data || [])
    .filter((r) => !visible || visible(peopleMap.get(r.profile_id)))
    .map((r) => ({
      id: r.id,
      profile_id: r.profile_id,
      delivered_at: r.delivered_at,
      read_at: r.read_at,
      acknowledged_at: r.acknowledged_at,
      signature_text: r.signature_text,
      name: nameMap.get(r.profile_id) || null,
      office: peopleMap.get(r.profile_id)?.office ?? null,
      is_active: peopleMap.get(r.profile_id)?.is_active ?? false,
    }));
  const events = (eventsRes.data || [])
    .filter(
      (e) =>
        !visible ||
        !e.actor_profile_id ||
        e.actor_profile_id === memo.author_profile_id ||
        visible(peopleMap.get(e.actor_profile_id)),
    )
    .map((e) => ({
      id: e.id,
      event_type: e.event_type,
      actor_profile_id: e.actor_profile_id,
      details: e.details,
      created_at: e.created_at,
      actor_name: e.actor_profile_id ? nameMap.get(e.actor_profile_id) || null : null,
    }));

  const data: ManagerMemoPageData = {
    ...memo,
    author: author ? { id: author.id, name: author.full_name, email: author.email } : null,
    recipients,
    events,
    stats: {
      delivered: recipients.length,
      read: recipients.filter((r) => r.read_at).length,
      acknowledged: recipients.filter((r) => r.acknowledged_at).length,
    },
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div className="text-sm text-muted-foreground print:hidden">
        <Link href="/management/memos" className="hover:underline">
          ← Back to memos
        </Link>
      </div>
      <ManagerMemoView
        data={data}
        viewerProfileId={session.user.profileId}
        viewerIsAdmin={admin}
      />
    </div>
  );
}
