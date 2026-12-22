// Server-side memo helpers. `publishMemo` is the fan-out worker used by
// manual publish (POST /api/management/memos/[id]/publish) — the only
// path from draft → published. Idempotent: publishing an
// already-published memo returns the existing recipient list without
// re-inserting rows.

import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveMemoAudience } from "@/lib/memos/audience";
import { logMemoEvent } from "@/lib/memos/audit";
import { createNotification, createNotifications } from "@/lib/notifications/service";
import { notifyMemoPublished } from "@/lib/slack/notify";
import { dmMemoPeople, memoLink, memoSlackTitle } from "@/lib/memos/slack-dm";
import { slackEscape } from "@/lib/slack/escape";
import { after } from "next/server";
import {
  formatMemoNumber,
  type MemoAcknowledgementMode,
  type MemoAudienceScope,
  type MemoCategory,
  type MemoPriority,
} from "@/lib/memos/types";

interface MemoRow {
  id: string;
  number: number | null;
  author_profile_id: string | null;
  title: string;
  category: MemoCategory;
  priority: MemoPriority;
  acknowledgement_mode: MemoAcknowledgementMode;
  audience_scope: MemoAudienceScope;
  audience_office: string | null;
  audience_department: string | null;
  status: string;
}

export interface PublishResult {
  memoId: string;
  recipientCount: number;
  alreadyPublished: boolean;
}

export async function publishMemo(params: {
  supabase: SupabaseClient;
  memoId: string;
  actorProfileId: string | null;
  actorIp: string | null;
  actorUa: string | null;
  customProfileIds?: string[];
}): Promise<PublishResult> {
  const { supabase, memoId, actorProfileId, actorIp, actorUa } = params;

  const { data: memo, error: fetchErr } = await supabase
    .from("office_memos")
    .select(
      "id, number, author_profile_id, title, category, priority, acknowledgement_mode, audience_scope, audience_office, audience_department, status",
    )
    .eq("id", memoId)
    .single<MemoRow>();
  if (fetchErr || !memo) {
    throw new Error(fetchErr?.message || "Memo not found");
  }

  if (memo.status === "published") {
    const { count } = await supabase
      .from("office_memo_recipients")
      .select("id", { count: "exact", head: true })
      .eq("memo_id", memoId);
    return {
      memoId,
      recipientCount: count ?? 0,
      alreadyPublished: true,
    };
  }

  // The author's name (for Slack) is independent of the audience, so look it
  // up alongside.
  const [{ profileIds, audienceLabel }, authorName] = await Promise.all([
    resolveMemoAudience({
      supabase,
      scope: memo.audience_scope,
      office: memo.audience_office,
      department: memo.audience_department,
      customProfileIds: params.customProfileIds ?? [],
    }),
    memo.author_profile_id
      ? supabase
          .from("profiles")
          .select("full_name")
          .eq("id", memo.author_profile_id)
          .single<{ full_name: string | null }>()
          .then(({ data }) => data?.full_name ?? null)
      : null,
  ]);

  const now = new Date().toISOString();

  if (profileIds.length > 0) {
    const rows = profileIds.map((profile_id) => ({
      memo_id: memoId,
      profile_id,
      delivered_at: now,
    }));
    const { error: insertErr } = await supabase
      .from("office_memo_recipients")
      .upsert(rows, { onConflict: "memo_id,profile_id", ignoreDuplicates: true });
    if (insertErr) {
      throw new Error(`Recipient fan-out failed: ${insertErr.message}`);
    }
  }

  const { error: updateErr } = await supabase
    .from("office_memos")
    .update({ status: "published", published_at: now })
    .eq("id", memoId);
  if (updateErr) {
    throw new Error(`Publish status update failed: ${updateErr.message}`);
  }

  logMemoEvent({
    memoId,
    eventType: "published",
    actorProfileId,
    actorIp,
    actorUa,
    details: {
      recipient_count: profileIds.length,
      audience_label: audienceLabel,
    },
  }).catch(() => undefined);

  // Bell notifications — one per recipient, in a single insert.
  // Fire-and-forget: a failure is logged, never thrown.
  const numberLabel = formatMemoNumber(memo.number);
  const bodyLine = numberLabel ? `${numberLabel} · ${memo.title}` : memo.title;
  await createNotifications(profileIds, {
    type: "office_memo_published",
    title: "New memo from BBD management.",
    body: bodyLine,
    href: `/memos/${memoId}`,
    referenceType: "office_memo",
    referenceId: memoId,
  }).catch(() => undefined);

  // Confirmation ping for the author so they see the publish landed
  // even when they're not in the recipient list (e.g., publishing to
  // a department they're not in). Routes back to the manager detail
  // page. Skipped when the author is also a recipient AND is the
  // publish actor — the recipient notification already covers them
  // and a second bell for the same event is noise.
  const authorId = memo.author_profile_id;
  if (authorId) {
    const authorIsAlreadyRecipient = profileIds.includes(authorId);
    if (!authorIsAlreadyRecipient) {
      createNotification({
        userId: authorId,
        type: "office_memo_published",
        title: "Your memo was published.",
        body: `${bodyLine} · sent to ${profileIds.length} recipient${
          profileIds.length === 1 ? "" : "s"
        }`,
        href: `/management/memos/${memoId}`,
        referenceType: "office_memo",
        referenceId: memoId,
      }).catch(() => undefined);
    }
  }

  // Slack DM to every recipient: check your memos, with the link and who
  // sent it. Runs after the response so a company-wide memo doesn't keep
  // the publisher waiting on Slack.
  const dmText =
    `:memo: *You have a new memo in the Launcher:* ${memoSlackTitle(numberLabel, memo.title)}\n` +
    (memo.acknowledgement_mode === "informational"
      ? "Please check your memos and read it. "
      : "Please check your memos, then read and acknowledge it. You'll need to before you can clock in or out. ") +
    `${memoLink(memoId, "Open the memo")}\n` +
    `Sent by ${slackEscape(authorName || "BBD management")}`;
  after(async () => {
    const sent = await dmMemoPeople(profileIds, dmText);
    await logMemoEvent({
      memoId,
      eventType: "slack_dm_sent",
      actorProfileId,
      details: { count: sent ?? 0, of: profileIds.length, connected: sent !== null },
    });
  });

  // Slack: fire-and-forget notification with author + audience summary.
  notifyMemoPublished({
    memoId,
    numberLabel,
    title: memo.title,
    category: memo.category,
    priority: memo.priority,
    audienceLabel,
    recipientCount: profileIds.length,
    authorName: authorName || "Unknown",
    ackMode: memo.acknowledgement_mode,
  }).catch(() => undefined);

  return {
    memoId,
    recipientCount: profileIds.length,
    alreadyPublished: false,
  };
}
