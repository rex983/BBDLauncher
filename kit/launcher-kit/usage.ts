import { auth } from "@/auth";
import { adminClient, APP_AUDIENCE } from "./config";

// Active-minutes heartbeat, the server half of usage-beacon.tsx. Each app's
// src/app/api/launcher-usage/route.ts is just:
//
//   export { POST } from "@/lib/launcher-kit/usage";
//
// Records one minute of use for the signed-in person in this app
// (pm_record_usage dedupes per minute). "View as" sessions are never counted.
// Answers 401 once the session has ended (clocked out, signed out), which is how
// an open page finds out and locks itself; 204 otherwise, whatever goes wrong.

export async function POST(): Promise<Response> {
  const done = new Response(null, { status: 204 });
  try {
    const session = await auth();
    const profileId = session?.user?.profileId;
    if (!profileId) return new Response(null, { status: 401 });
    if (session.viewAs) return done;
    const { error } = await adminClient().rpc("pm_record_usage", {
      p_profile_id: profileId,
      p_audience: APP_AUDIENCE,
    });
    if (error) console.warn(`[launcher-kit] pm_record_usage failed (${error.code})`);
  } catch (e) {
    console.warn(`[launcher-kit] pm_record_usage threw: ${String(e)}`);
  }
  return done;
}
