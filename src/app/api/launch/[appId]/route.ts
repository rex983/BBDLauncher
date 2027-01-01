import { auth } from "@/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { generateSamlAssertion, generateAutoSubmitForm } from "@/lib/saml/idp";
import { generateSsoToken } from "@/lib/sso/jwt-issuer";
import { checkAppLaunch } from "@/lib/launcher/launch-gate";
import { canViewAs } from "@/lib/launcher/view-as";
import { rateLimit } from "@/lib/rate-limit";
import { applyAttributeMapping } from "@/app/api/_lib/saml-attributes";
import { safeNextPath } from "@/lib/sso/next-path";
import { NextRequest, NextResponse } from "next/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ appId: string }> }
) {
  try {
  const session = await auth();
  if (!session?.user) {
    const login = new URL("/login", req.url);
    login.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
    return NextResponse.redirect(login);
  }

  const { appId } = await params;
  // Set when the app itself sent them here (/sso/start): where to land in the
  // app afterwards, and errors go back to the app's login page, not raw JSON.
  const fromApp = req.nextUrl.searchParams.get("from") === "app";
  const next = safeNextPath(req.nextUrl.searchParams.get("next"));

  // Cap SSO token minting per user+app. Well above normal use (a rep won't
  // legitimately launch the same app 30x/min) but low enough to blunt token
  // flooding or audit-log spam from a compromised account.
  const rl = rateLimit(`launch:${session.user.profileId}:${appId}`, 30, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many launch requests" },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }
  // View as: an admin or manager previewing the launcher as someone opens the
  // app as that person (JWT apps only; read-only on the app's side). Who may
  // View as whom is launcher_can_view_as (migration 052) — admins anyone,
  // managers the people below them in their office. Access is that person's;
  // the clock gate is the viewer's own.
  const viewAsId = req.nextUrl.searchParams.get("viewAsUser");
  let viewAs: {
    id: string;
    email: string;
    full_name: string | null;
    role: string;
    office: string | null;
    department: string | null;
    is_it: boolean | null;
  } | null = null;
  if (viewAsId && viewAsId !== session.user.profileId) {
    const allowed = UUID.test(viewAsId) ? await canViewAs(session.user.profileId, viewAsId) : false;
    if (allowed === undefined) {
      return NextResponse.json({ error: "Couldn't check View as — try again" }, { status: 503 });
    }
    if (!allowed) {
      return NextResponse.json({ error: "You can't view as this person" }, { status: 403 });
    }
    const { data: target } = await createAdminClient()
      .from("profiles")
      .select("id, email, full_name, role, office, department, is_it")
      .eq("id", viewAsId)
      .eq("is_active", true)
      .maybeSingle();
    if (!target?.email) {
      return NextResponse.json({ error: "That person isn't an active user" }, { status: 404 });
    }
    viewAs = target;
  }

  const gate = await checkAppLaunch(
    viewAs ? { profileId: viewAs.id, role: viewAs.role, office: viewAs.office as typeof session.user.office } : session.user,
    appId,
    session.user,
  );
  if (!gate.ok) {
    switch (gate.reason) {
      case "clock_required": {
        // Refusing to mint tokens keeps downstream apps out of reach while a
        // rep is off the clock.
        const back = new URL("/dashboard", req.url);
        back.searchParams.set("clock_required", "1");
        // <ClockGate> carries on to the app once they've clocked in.
        back.searchParams.set("then", req.nextUrl.pathname + req.nextUrl.search);
        return NextResponse.redirect(back);
      }
      case "forbidden": {
        if (fromApp && !viewAs) {
          const { data: cfg } = await createAdminClient()
            .from("launcher_sso_configs")
            .select("jwt_acs_url")
            .eq("app_id", appId)
            .maybeSingle();
          if (cfg?.jwt_acs_url && /^https?:\/\//i.test(cfg.jwt_acs_url)) {
            const appLogin = new URL("/login", cfg.jwt_acs_url);
            appLogin.searchParams.set("error", "NoAppAccess");
            return NextResponse.redirect(appLogin);
          }
        }
        return NextResponse.json(
          {
            error: viewAs
              ? `${viewAs.full_name || viewAs.email} does not have access to this application`
              : "You do not have access to this application",
          },
          { status: 403 }
        );
      }
      case "not_found":
        return NextResponse.json({ error: "Application not found" }, { status: 404 });
    }
  }
  const { app } = gate;
  const supabase = createAdminClient();

  // Only JWT apps can sign someone in as another person; anything else would
  // silently open as the admin while the launcher shows a preview.
  if (viewAs && app.sso_type !== "jwt") {
    return NextResponse.json(
      { error: `${app.name} doesn't support View as — exit the preview to open it as yourself` },
      { status: 400 },
    );
  }

  // Log the launch. Fail closed if the audit row can't be written — the
  // audit trail is the only forensic record of SSO token issuance and we'd
  // rather deny a launch than mint an untraceable token. The sign-on config
  // (only needed for saml/jwt) is read alongside; it isn't used
  // unless the audit write succeeds.
  const needsConfig = app.sso_type === "saml" || app.sso_type === "jwt";
  const [{ error: auditErr }, configRes] = await Promise.all([
    supabase.from("launcher_sso_audit_log").insert({
      user_id: session.user.profileId,
      app_id: appId,
      // Previews get their own event type so they stay out of usage analytics.
      event_type: viewAs ? "app_launch_view_as" : "app_launch",
      details: viewAs
        ? { sso_type: app.sso_type, app_name: app.name, view_as_profile_id: viewAs.id, view_as_email: viewAs.email }
        : { sso_type: app.sso_type, app_name: app.name },
      ip_address: req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip"),
      user_agent: req.headers.get("user-agent"),
    }),
    needsConfig
      ? supabase
          .from("launcher_sso_configs")
          .select(
            "acs_url, sp_entity_id, name_id_format, attribute_mapping, jwt_acs_url, jwt_audience",
          )
          .eq("app_id", appId)
          .single()
      : null,
  ]);
  const ssoConfig = configRes?.data;
  if (auditErr) {
    console.error("Audit log insert failed:", {
      code: auditErr.code,
      message: auditErr.message,
      details: auditErr.details,
      user_id: session.user.profileId,
      app_id: appId,
    });
    return NextResponse.json(
      { error: "Launch denied: audit log unavailable" },
      { status: 500 }
    );
  }

  // Defense in depth: only redirect to http(s) destinations even if a stale
  // row in the DB has a different scheme. Schema rejects others on write.
  const safeAppUrl = /^https?:\/\//i.test(app.url) ? app.url : null;
  if (!safeAppUrl) {
    return NextResponse.json(
      { error: "Application has an invalid URL" },
      { status: 500 }
    );
  }

  // Route by SSO type
  switch (app.sso_type) {
    case "direct_link":
    case "none":
      return NextResponse.redirect(safeAppUrl);

    case "saml": {
      if (!ssoConfig?.acs_url || !ssoConfig?.sp_entity_id) {
        return NextResponse.json(
          { error: "SAML not configured for this application" },
          { status: 500 }
        );
      }

      // Apply custom attribute mapping (whitelisted) on top of the defaults.
      const attributes = applyAttributeMapping(
        {
          email: session.user.email!,
          name: session.user.name || "",
          role: session.user.role,
        },
        ssoConfig.attribute_mapping,
        session.user,
      );

      const samlResponse = generateSamlAssertion({
        nameId: session.user.email!,
        nameIdFormat: ssoConfig.name_id_format,
        audience: ssoConfig.sp_entity_id,
        acsUrl: ssoConfig.acs_url,
        attributes,
      });

      const html = generateAutoSubmitForm(ssoConfig.acs_url, samlResponse);
      return new NextResponse(html, {
        headers: { "Content-Type": "text/html" },
      });
    }

    case "jwt": {
      if (!ssoConfig?.jwt_acs_url || !ssoConfig?.jwt_audience) {
        return NextResponse.json(
          { error: "JWT SSO not configured for this application" },
          { status: 500 }
        );
      }

      const token = await generateSsoToken(
        viewAs
          ? {
              email: viewAs.email,
              name: viewAs.full_name || "",
              role: viewAs.role,
              profileId: viewAs.id,
              audience: ssoConfig.jwt_audience,
              isIt: !!viewAs.is_it,
              office: viewAs.office,
              department: viewAs.department,
              actor: {
                email: session.user.email!,
                profileId: session.user.profileId,
                name: session.user.name || session.user.email!,
              },
            }
          : {
              email: session.user.email!,
              name: session.user.name || "",
              role: session.user.role,
              profileId: session.user.profileId,
              audience: ssoConfig.jwt_audience,
              isIt: session.user.is_it,
              office: session.user.office,
              department: session.user.department,
            },
      );

      const acsUrl = new URL(ssoConfig.jwt_acs_url);
      acsUrl.searchParams.set("sso_token", token);
      if (next) acsUrl.searchParams.set("next", next);
      return NextResponse.redirect(acsUrl.toString());
    }

    default:
      return NextResponse.redirect(safeAppUrl);
  }
  } catch (err) {
    console.error("Launch error:", err);
    return NextResponse.json(
      { error: "Launch failed" },
      { status: 500 }
    );
  }
}
