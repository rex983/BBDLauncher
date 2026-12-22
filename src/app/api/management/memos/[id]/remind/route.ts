import { createAdminClient } from "@/lib/supabase/admin";
import { memoTrackingScope, type MemoPerson } from "@/lib/memos/scope";
import { requireSession } from "@/lib/auth/require-session";
import { canViewTimeData, isAdmin } from "@/lib/auth/permissions";
import { logMemoEvent } from "@/lib/memos/audit";
import { createNotifications } from "@/lib/notifications/service";
import { formatMemoNumber } from "@/lib/memos/types";
import { extractActorHeaders } from "@/lib/http";
import { slackApi, slackUserId } from "@/lib/slack/bot";
import { slackEscapeFields } from "@/lib/slack/escape";
import { NextRequest, NextResponse } from "next/server";

const LAUNCHER_URL = process.env.LAUNCHER_URL || "https://bbd-launcher.vercel.app";

// POST /api/management/memos/[id]/remind — send a fresh bell to every
// recipient who has not acknowledged yet. Same visibility as the memo page:
// admins and the author remind everyone still waiting; another manager
// reminds only the people whose status they can see (their own team).
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const session = await requireSession(canViewTimeData);
  if (session instanceof NextResponse) return session;

  const supabase = createAdminClient();
  const { data: memo } = await supabase
    .from("office_memos")
    .select(
      "id, number, title, status, acknowledgement_mode, author_profile_id, audience_scope, audience_office, audience_department",
    )
    .eq("id", id)
    .single();
  if (!memo) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const admin = isAdmin(session.user.permRole);
  const isAuthor = memo.author_profile_id === session.user.profileId;
  if (!admin && !isAuthor) {
    const overlaps =
      memo.audience_scope === "company" ||
      (memo.audience_scope === "office" &&
        memo.audience_office === session.user.office) ||
      (memo.audience_scope === "department" &&
        memo.audience_department === session.user.department);
    if (memo.status !== "published" || !overlaps) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
  }
  if (memo.status !== "published") {
    return NextResponse.json(
      { error: "Only a published memo can be reminded." },
      { status: 400 },
    );
  }

  if (memo.acknowledgement_mode === "informational") {
    return NextResponse.json(
      { error: "This memo is informational, so there is nothing to acknowledge." },
      { status: 400 },
    );
  }

  const { data: waiting, error } = await supabase
    .from("office_memo_recipients")
    .select("profile_id, person:profiles!profile_id(email, department, office, is_active)")
    .eq("memo_id", id)
    .is("acknowledged_at", null);
  if (error) {
    return NextResponse.json({ error: "Could not load recipients." }, { status: 500 });
  }

  const visible = memoTrackingScope(session.user, isAuthor);
  const people = (waiting || [])
    .map((r) => ({
      id: r.profile_id as string,
      person: r.person as unknown as (MemoPerson & { email: string | null }) | null,
    }))
    // No point reminding someone who can no longer sign in.
    .filter(({ person }) => !!person?.is_active && (!visible || visible(person)));
  const profileIds = people.map((p) => p.id);

  if (profileIds.length === 0) {
    return NextResponse.json({ reminded: 0 });
  }

  // Replace the earlier bell for this memo instead of stacking a second one.
  await supabase
    .from("notifications")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("reference_type", "office_memo")
    .eq("reference_id", id)
    .in("user_id", profileIds)
    .is("dismissed_at", null);

  const numberLabel = formatMemoNumber(memo.number);
  await createNotifications(profileIds, {
    type: "office_memo_published",
    title: "Reminder: a memo is waiting for you to acknowledge.",
    body: numberLabel ? `${numberLabel} · ${memo.title}` : memo.title,
    href: `/memos/${id}`,
    referenceType: "office_memo",
    referenceId: id,
    metadata: { reminder: true },
  });

  // Slack DM from the launcher's bot, alongside the bell. Null when the bot
  // isn't set up; otherwise how many DMs landed. A few at a time, to stay
  // inside Slack's rate limits on a company-wide memo.
  const token = process.env.SLACK_BOT_TOKEN;
  let slack: number | null = null;
  if (token) {
    const { title: safeTitle } = slackEscapeFields({ title: memo.title });
    const text =
      `:bell: *Reminder:* please read and acknowledge ${numberLabel ? `${numberLabel} · ` : ""}*${safeTitle}*.\n` +
      `You'll need to acknowledge it before you can clock in or out. <${LAUNCHER_URL}/memos/${id}|Open the memo>`;
    const emails = people.map((p) => p.person?.email).filter((e): e is string => !!e);
    slack = 0;
    for (let i = 0; i < emails.length; i += 5) {
      const sent = await Promise.all(
        emails.slice(i, i + 5).map(async (email) => {
          try {
            const userId = await slackUserId(token, email);
            if (!userId) return false;
            const res = await slackApi("chat.postMessage", token, {
              channel: userId,
              text,
              unfurl_links: false,
              unfurl_media: false,
            });
            if (!res.ok) console.error("[memo-remind] slack DM failed:", res.error);
            return res.ok;
          } catch {
            return false;
          }
        }),
      );
      slack += sent.filter(Boolean).length;
    }
  }

  const { ip, ua } = extractActorHeaders(req);
  await logMemoEvent({
    memoId: id,
    eventType: "reminder_sent",
    actorProfileId: session.user.profileId,
    actorIp: ip,
    actorUa: ua,
    details: { count: profileIds.length, slack },
  });

  return NextResponse.json({ reminded: profileIds.length, slack });
}
