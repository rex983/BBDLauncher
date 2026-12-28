import { createAdminClient } from "@/lib/supabase/admin";
import { requireSession } from "@/lib/auth/require-session";
import { canManageContent } from "@/lib/auth/permissions";
import { NextRequest, NextResponse } from "next/server";
import { validationError } from "@/app/api/_lib/validation";
import { z } from "zod";
import { listManufacturers } from "@/lib/manufacturers/summary";

// Deposits are managed in Strapi and synced into manufacturer_config by the
// Manufacturer Hub (one way). The launcher must not write them: any deposit
// fields in a request are dropped by the schema below.
const createSchema = z.object({
  name: z.string().min(1).max(200),
  sku: z.string().nullable().optional(),
  sign_now_template_id: z.string().default(""),
  active: z.boolean().default(true),
});

export async function GET() {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  // Plus the hub's logo, headline, HQ and page link where it has them.
  try {
    return NextResponse.json(await listManufacturers());
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed to load" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const session = await requireSession(canManageContent);
  if (session instanceof NextResponse) return session;

  const body = await req.json();
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return validationError(parsed.error);
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("manufacturer_config")
    .insert({
      name: parsed.data.name,
      sku: parsed.data.sku ?? null,
      sign_now_template_id: parsed.data.sign_now_template_id,
      active: parsed.data.active,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  await supabase.from("manufacturer_config_changelog").insert({
    config_id: data.id,
    config_name: data.name,
    action: "created",
    changes: [
      { field: "name", oldValue: null, newValue: data.name },
      { field: "sku", oldValue: null, newValue: data.sku },
      { field: "sign_now_template_id", oldValue: null, newValue: data.sign_now_template_id },
      { field: "active", oldValue: null, newValue: data.active },
    ],
    user_id: session.user.profileId,
    user_email: session.user.email,
  });

  return NextResponse.json(data, { status: 201 });
}
