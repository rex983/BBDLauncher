// Memos a person still has to acknowledge. The time clock refuses a clock-in
// or clock-out while this list is non-empty, and the clock gate shows these
// memos in full so they can be read and acknowledged right there.

import { createAdminClient } from "@/lib/supabase/admin";
import type { MemoAcknowledgementMode, MemoAttachment } from "@/lib/memos/types";

export interface PendingMemo {
  id: string;
  number: number | null;
  title: string;
  body: string;
  acknowledgement_mode: MemoAcknowledgementMode;
  published_at: string | null;
  attachments: MemoAttachment[] | null;
  author_name: string | null;
}

interface RawRow {
  memo: {
    id: string;
    number: number | null;
    title: string;
    body: string;
    acknowledgement_mode: MemoAcknowledgementMode;
    published_at: string | null;
    attachments: MemoAttachment[] | null;
    status: string;
    author: { full_name: string | null } | null;
  } | null;
}

// Oldest first. Informational memos never ask for an acknowledgement, so
// they never hold up the clock. Fails open: if the read breaks, nobody is
// locked out of clocking in or out over it.
export async function pendingMemosFor(profileId: string): Promise<PendingMemo[]> {
  try {
    const { data, error } = await createAdminClient()
      .from("office_memo_recipients")
      .select(
        `memo:office_memos!inner(id, number, title, body, acknowledgement_mode,
           published_at, attachments, status,
           author:profiles!author_profile_id(full_name))`,
      )
      .eq("profile_id", profileId)
      .is("acknowledged_at", null)
      .eq("memo.status", "published")
      .neq("memo.acknowledgement_mode", "informational")
      .order("delivered_at", { ascending: true })
      .returns<RawRow[]>();
    if (error) {
      console.error("[memos] pending read failed:", error.message);
      return [];
    }
    return (data || [])
      .filter((r): r is RawRow & { memo: NonNullable<RawRow["memo"]> } => r.memo !== null)
      .map(({ memo }) => ({
        id: memo.id,
        number: memo.number,
        title: memo.title,
        body: memo.body,
        acknowledgement_mode: memo.acknowledgement_mode,
        published_at: memo.published_at,
        attachments: memo.attachments,
        author_name: memo.author?.full_name ?? null,
      }));
  } catch (e) {
    console.error("[memos] pending read failed:", e);
    return [];
  }
}
