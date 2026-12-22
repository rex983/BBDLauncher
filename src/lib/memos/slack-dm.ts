// Slack direct messages about a memo, sent as the launcher's bot
// (SLACK_BOT_TOKEN). Used when a memo is published and when a manager
// presses Remind. Never throws: a Slack problem can't fail the publish.

import { createAdminClient } from "@/lib/supabase/admin";
import { slackApi, slackUserId } from "@/lib/slack/bot";
import { slackEscape } from "@/lib/slack/escape";

const LAUNCHER_URL = process.env.LAUNCHER_URL || "https://bbd-launcher.vercel.app";

/** The link every memo DM carries: the person's own copy of the memo. */
export function memoLink(memoId: string, label: string): string {
  return `<${LAUNCHER_URL}/memos/${memoId}|${label}>`;
}

/** "MEMO-003 · *Title*", safe to drop into Slack text. */
export function memoSlackTitle(numberLabel: string, title: string): string {
  return `${numberLabel ? `${numberLabel} · ` : ""}*${slackEscape(title)}*`;
}

// DMs the same text to each active person. Returns how many landed, or null
// when the bot isn't set up. A few at a time, to stay inside Slack's rate
// limits on a company-wide memo.
export async function dmMemoPeople(profileIds: string[], text: string): Promise<number | null> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return null;
  if (profileIds.length === 0) return 0;
  try {
    const { data } = await createAdminClient()
      .from("profiles")
      .select("email, is_active")
      .in("id", profileIds);
    const emails = (data || [])
      .filter((p) => p.is_active !== false && !!p.email)
      .map((p) => p.email as string);
    let sent = 0;
    for (let i = 0; i < emails.length; i += 5) {
      const results = await Promise.all(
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
            if (!res.ok) console.error("[memo-dm] slack DM failed:", res.error);
            return res.ok;
          } catch {
            return false;
          }
        }),
      );
      sent += results.filter(Boolean).length;
    }
    return sent;
  } catch (e) {
    console.error("[memo-dm] failed:", e);
    return 0;
  }
}
