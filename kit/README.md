# Launcher kit

The code every BBD app uses to sign in through the launcher and keep its
users and roles in sync with it. It is copied, unchanged, into each app's
`src/lib/launcher-kit/`. This folder is the only place to edit it.

| File | What it does |
|---|---|
| `verifier.ts` | Verifies the launcher's sign-in token (ES256, 60s, single use, optional View-as `act` claim) |
| `access.ts` | `checkLauncherAccess`, `resolvePermissionRole` ("Permissions like"), `launcherAppMembers` |
| `session.ts` | `launcherSignIn` (every provider) and `recheckLauncherSession` (the 60s recheck) |
| `clock.ts` | The time-clock rule: off the clock, no apps (admins and owners exempt). Used by `session.ts` at sign-in and on every recheck |
| `view-as.ts` | Read-only View as: `viewAsWriteBlock` for middleware, `assertNotViewingAs` for server code |
| `view-as-banner.tsx` | The "Viewing as … read-only" banner with Exit |
| `org.ts` | Offices, departments, roles and teams (`getLauncherTeams`, `teamOfProfile`, `teamsLedBy`) from the launcher, cached 60s |
| `sign-in-errors.ts` | Error codes and messages for the login page |
| `sign-in-page.tsx` | `LauncherSignInPage`: each app's whole /login page. Signed-out visits go through the launcher (straight in if signed in there); otherwise one "Sign in on the launcher" button |
| `usage.ts` | `POST` for each app's `/api/launcher-usage`: records an active minute for the PM (`pm_record_usage`); skips View as. 401 once the session has ended, else 204 |
| `usage-beacon.tsx` | `UsageBeacon`: mount once in the signed-in layout. Pings `/api/launcher-usage` once a minute while the tab is visible and in use (idle after 5 min), and covers the page when the answer is 401 (clocked out) |
| `presence.ts` | `POST` for each app's `/api/launcher-presence`: records this tab (`launcher_presence_ping`, launcher migration 058) and returns who else is in the app and whether they're on the same page; skips View as |
| `presence-avatars.tsx` | `PresenceAvatars`: "currently viewing" avatars (Google Sheets style) for the header; `variant="floating"` for apps without one. Pings every 15s while visible, leaves when hidden |
| `cache-clear.ts` | `cacheClearRoute`: `POST` for each app's `/api/launcher-cache` (public in the proxy). The launcher's Admin → Clear Cache calls it with a signed `purpose: "cache-clear"` token; it expires every cached read in the app, the 60s recheck memo and any in-memory caches the app passes in |
| `urls.ts` | Launcher URLs (`NEXT_PUBLIC_LAUNCHER_URL` overrides), `launcherSignInUrl`, `safeNext` |
| `config.example.ts` | Template for the one per-app file, `config.ts` (audience, name, DB client) |

The rules themselves live in the shared database (launcher migrations 049
and 051: `launcher_can_open_app`, `launcher_permission_role`,
`launcher_app_members`). This kit only asks them.

## Changing it

1. Edit the file here.
2. `node kit/sync.mjs` copies it into every app checked out next to this repo
   (`C:\Users\Redir\<app>`).
3. Type-check and commit each app.

`node kit/sync.mjs --check` lists apps whose copy has drifted.

What stays in each app: its `auth.ts` (providers, break-glass, how fields
map onto its session), its middleware allow-list, and its own role rules
(what a senior manager may do in that app).
