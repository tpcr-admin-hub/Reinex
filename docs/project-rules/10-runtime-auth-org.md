# 10 Runtime Auth Org

## When to read
- Login issues.
- Runtime config boot issues.
- Org selection, active org, or auth lifecycle changes.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/main.jsx`](../../src/main.jsx)
- [`../../src/runtime/config.js`](../../src/runtime/config.js)
- [`../../src/context/SupabaseContext.jsx`](../../src/context/SupabaseContext.jsx)
- [`../../src/lib/supabase-manager.js`](../../src/lib/supabase-manager.js)
- [`../../src/auth/AuthContext.jsx`](../../src/auth/AuthContext.jsx)
- [`../../src/auth/AuthGuard.jsx`](../../src/auth/AuthGuard.jsx)
- [`../../src/account/AccountContext.jsx`](../../src/account/AccountContext.jsx)
- [`../../src/org/OrgContext.jsx`](../../src/org/OrgContext.jsx)
- [`../../src/pages/Login.jsx`](../../src/pages/Login.jsx)
- [`../../src/pages/OrgSelection.jsx`](../../src/pages/OrgSelection.jsx)
- [`../../src/pages/AccountSetupPage.jsx`](../../src/pages/AccountSetupPage.jsx)
- [`../../src/pages/AccountReactivationPage.jsx`](../../src/pages/AccountReactivationPage.jsx)
- [`../../src/api/organizations.js`](../../src/api/organizations.js)

## Shared helpers to reuse
- `loadRuntimeConfig`, `activateConfig`, `getCurrentConfig`, `waitConfigReady` in [`../../src/runtime/config.js`](../../src/runtime/config.js)
- `initializeAuthClient`, `getAuthClient` in [`../../src/lib/supabase-manager.js`](../../src/lib/supabase-manager.js)
- `useSupabase`, `useAuth`, `useAccount`, `useOrg`
- Org creation wrapper in [`../../src/api/organizations.js`](../../src/api/organizations.js)

## Known patterns / do not reinvent
- App boot starts in [`../../src/main.jsx`](../../src/main.jsx); auth/org providers are part of the main route tree.
- Single-DB auth client is initialized from runtime config once; do not create extra global Supabase auth clients.
- `SupabaseContext` exposes one runtime client for both auth and data access.
- `AccountProvider` is the canonical runtime source for the signed-in user's personal profile/setup state; load personal-account state through it instead of duplicating `/api/me` calls inside layout code.
- `OrgContext` loads memberships from the shared DB; no per-org credential fetch happens during org switching.
- **The active org belongs to the tab.** [`src/lib/active-org.js`](../../src/lib/active-org.js) keeps it in memory for `x-org-id` and saves it in localStorage (`active_org_id`) only as the starting point of the next load. When another tab switches org, the tab is blocked with "הארגון הוחלף, יש לרענן"; with unsaved typing the user may go back and save first. **Why:** a request that read the shared value would write one org's data into another.
- **A session that ends by itself does not drop typing.** While a form holds unsaved typing, `SupabaseContext` keeps the last session on screen ([`src/auth/session-hold.js`](../../src/auth/session-hold.js)) and `AuthGuard` asks the user to sign in from a new tab. Read the session from `useAuth()` / `useSupabase()`; do not subscribe to auth events in a page.
- **Sign out through `useAuth().signOut()`.** It ends the session of this device only (`scope: 'local'`). **Why:** the default scope signs the user out of every device, including one in the middle of a report.
- **The way back after login** keeps the path and its query, also through Google and Microsoft ([`src/auth/login-return.js`](../../src/auth/login-return.js)). A chosen sign-out leaves no way back. **Why:** the next person on a shared computer should not land on the previous one's page.
- Access-token rotation and short tab switches must not be treated as a signal to reload account/org/page data. React to meaningful auth identity changes (login/logout/user switch), not every session object refresh.
- Account setup gating happens before org selection. Authenticated users with incomplete personal profile data must be redirected to `/account/setup` before entering the app shell or org picker.
- Setup gating must preserve continuation context. If setup interrupts `/accept-invite` or another authenticated flow, route through `/account/setup?returnTo=...` and send the user back to the interrupted path after save.
- An invited employee gets the setup form filled from the employee file of the open invitation (`setup_suggestions` in `GET /api/me`, `api/_shared/pending-invitation.js`). They fill empty fields only, go only to the confirmed address that was invited, and are saved only when the user submits. **Why:** the profile belongs to the person across farms, so a farm may suggest its content and never write it.
- Disabled accounts are enforced at the app-account layer: authenticated disabled users are redirected to `/account/reactivate` until they reactivate themselves.
- Auth emails should not be sent directly from the frontend runtime client. Invitation and password-reset emails should go through backend endpoints that use Brevo for delivery, while the frontend continues to use Supabase only for session/token verification and password update.
- Frontend API calls carry org context using `x-org-id` (via [`../../src/lib/api-client.js`](../../src/lib/api-client.js)).
- If you need org-aware frontend data, use `useOrg()` and existing wrappers instead of rebuilding org/session lookup.
- Personal account management is a first-class header action under `/account`; org switching moved to the logo click target rather than living in org settings.
- The top-header account button is user-scoped, not org-scoped. Keep personal settings separate from organization settings and org switching.
- App-shell stale-data UX should prefer an explicit refresh prompt after meaningful inactivity (currently 5 minutes hidden) instead of forcing automatic refresh on every quick return to the tab.
- Keep `/system-admin/mfa` reachable while the session is `aal1`: the code is entered there. A lost authenticator app is never replaced from the app without a code: a second connected app is the way back, and when none is left the factors are removed in the Supabase dashboard (owner decision, 2026-12-30). **Why:** a reset by password or email would open the console to whoever holds them. The calls to Supabase Auth are in [`src/auth/mfa.js`](../../src/auth/mfa.js); changing a password asks for a code too, since Supabase Auth requires it. The console's own pages render only after a check found the second factor approved for the current user ([`src/admin/admin-gate.js`](../../src/admin/admin-gate.js)).
