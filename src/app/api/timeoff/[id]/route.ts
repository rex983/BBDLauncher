import { auth } from "@/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { NextRequest, NextResponse } from "next/server";

// Employee cancels their own pending request.
export async function DELETE(
  _req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const supabase = createAdminClient();
  const { data: existing } = await supabase
    .from("time_off_requests")
    .select("profile_id, status")
    .eq("id", id)
    .single();

  if (!existing || existing.profile_id !== session.user.profileId) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (existing.status !== "pending") {
    return NextResponse.json({ error: "Only pending requests can be cancelled" }, { status: 409 });
  }

  const { data: cancelled, error } = await supabase
    .from("time_off_requests")
    .update({ status: "cancelled" })
    .eq("id", id)
    // Still theirs and still pending: a manager may have decided it meanwhile.
    .eq("profile_id", session.user.profileId)
    .eq("status", "pending")
    .select("id");

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!cancelled?.length) {
    return NextResponse.json({ error: "Only pending requests can be cancelled" }, { status: 409 });
  }
  return NextResponse.json({ ok: true });
}
