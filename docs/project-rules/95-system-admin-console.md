# 95 System Admin Console

## When to read
- Any work touching `/system-admin/*` routes, views, or API endpoints.
- Changes to `admin_data`, `email_log`, or `announcement` infrastructure.
- Changes to the `AnnouncementBanner` or `AppShell` header.
- Adding or wiring a new admin module.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/admin/AdminApp.jsx`](../../src/admin/AdminApp.jsx)
- [`../../src/admin/ui/navConfig.js`](../../src/admin/ui/navConfig.js)
- [`../../src/admin/lib/useAdminStore.js`](../../src/admin/lib/useAdminStore.js)
- [`../../api/_shared/org-bff.js`](../../api/_shared/org-bff.js) — `ensureSystemAdmin`
- [`../../docs/plans/admin/system-admin-console.md`](../plans/admin/system-admin-console.md) — full design record

## Architecture Overview

The system-admin console is a separate React app mounted at `/system-admin/*`. It is completely isolated from the regular tenant app: different shell (`AdminShell`), different auth guard (`AdminGate` → AAL2 + `is_system_admin`), different API endpoints.

## Auth Guard — `ensureSystemAdmin`

Every system-admin API endpoint must call `ensureSystemAdmin` before touching data:
1. Extract Bearer token via `resolveBearerAuthorization(req)`
2. Validate token server-side: `supabase.auth.getUser(token)`
3. Check AAL2: `decodeJwtPayload(token).aal === 'aal2'`
4. Check DB flag: `profiles.is_system_admin = true` (only settable via direct DB — no API can set it)
5. Write audit attempt to `audit_log`

**Local development without MFA:** set `SYSTEM_ADMIN_ALLOW_WITHOUT_MFA=true` in `api/local.settings.json` to let test system admins without an authenticator app skip step 3. `isSystemAdminMfaBypassAllowed` (org-bff.js) honours the flag only when the Supabase URL is a loopback host (`localhost` / `127.0.0.1`) and `AZURE_FUNCTIONS_ENVIRONMENT` is not `Production`, so it can never apply to a deployed environment. `/api/config` returns `systemAdminMfaOptional: true` in that case, and `src/admin/authProvider.js` then skips the redirect to `/system-admin/mfa`. It's a single variable; the API is the gate. Never set it in Azure app settings.

## API Naming Rule

All system-admin endpoints use the prefix `system-admin-*` (e.g., `system-admin-store`, `system-admin-users`).

**Do NOT** start route names with `admin` — Azure host reserves `/admin/*` for its management routes.

The one exception is the public announcement endpoint (`api/announcement/`) which has no auth and no prefix.

## Adding a New Live Module

1. Create the view at `src/admin/modules/<Name>View.jsx`
2. Create the API endpoint(s) at `api/system-admin-<name>/` (function.json + index.js)
3. In `navConfig.js`: set `status: 'live'` for the nav item
4. In `AdminApp.jsx`: add import, add to `LIVE_ELEMENTS`, add `<Route path="<name>" element={...} />`

Current example: `Data Quality` lives at `/system-admin/data-quality`. (The `Admin Tools` page held one diagnostic, the HMO claim batch readiness, and was removed with the claim batches in stage 7 S7.)

A console write job uses `POST` with `tool` in the body and follows this pattern: preview then apply, one page per request (the console loops on `next_cursor`), shared plan/apply code with the product flow, and an audit row for every apply page that changes data.

If you only add to `LIVE_ELEMENTS` but forget the `<Route>`, navigation will hit the catch-all `path="*"` and redirect loop (triggers repeated `is_system_admin` checks visible as network spam).

## Org features — Organizations → Features

The organization drawer has three tabs: **Overview** (details, members, activity, import cleanup), **Privacy** (next section) and **Features**, where the system admin turns an org's features on and off and sets their values (`organizations.permissions`).

- **The catalog.** [`../../api/_shared/org-features.js`](../../api/_shared/org-features.js) `ORG_FEATURES` lists every `permission_registry` key with its label, a one-line explanation of what it does in the code today, its kind (`boolean`, `number`, `storage_access`) and its status: `available`, `not_available` (setting it has no effect yet; the tab tags it "Not available yet") or `global` (the code reads only the registry default; the tab shows it read-only as "Same for all orgs"). **Why:** the admin must know what a switch really does before turning it on for a customer.
- **Adding or changing a feature.** A new registry key needs its seed row in `database/setup-sql.js` (and a migration for existing databases) and a catalog entry. When a feature is built or removed, change its status and explanation in the same change. `api/_shared/org-features.test.js` fails when a key and the catalog differ, when an `available` key is read by no code, or when an explanation is longer than one line.
- **Writing.** `system-admin-org-features` (GET `?org_id`, POST `{ org_id, key, value }`) accepts only catalog keys and values of their kind. Every console write of an org permission goes through `setOrgPermission`, the Backups gate included: it updates only while `updated_at` is unchanged and retries on the new row, so two changes never overwrite each other, and it writes one `audit_log` row (`permission.enabled`, `permission.disabled` or `permission.updated`, with the previous value). **Why:** the audit row is the record of who turned on what for a customer.

## Sealing, recovery and legal hold — Organizations → Privacy

A client's sensitive details can be sealed: encrypted into `pii_encrypted_data`, with the readable columns emptied. The forms, the names of documents, the edits of session reports, waiting list and HMO notes, imported source rows and emails to the client are sealed with it, and the files do not open (`client_sealed`). The name, lessons and money stay. It is a restricted archive, not a deletion. **Why:** the details must stay recoverable under a legal demand (owner direction, 2026-12-25). The approved rules: [`../product/privacy-retention-options.md`](../product/privacy-retention-options.md).

- **One module.** [`../../api/_shared/pii-sealing.js`](../../api/_shared/pii-sealing.js) holds the sealed columns, the format and the reading. A new sensitive column of `students`, `client_profiles` or `guardians` goes into `SEALED_FIELDS` and into the function `seal_client_pii`, together. A sensitive column of any other record of a client goes into `SEALED_RECORDS` and `sealed_record_blank`, together (`pii-sealing.test.js` compares them); a new table also needs its owner rule in `seal_client_record` and its reading in `recordsToSeal`. Its encrypted copy is a row of `sealed_client_records`.
- **All or nothing.** `seal_client_pii` writes every row of the client in one transaction, compares each with what was read (`seal_conflict`) and refuses a client on hold. A client with readable details left can be sealed again.
- **Who is refused:** an active client, a client with an open balance, a client on hold, and everyone when `STUDENT_PII_ENCRYPTION_KEY` is missing or malformed. A guardian of another client that is not sealed stays readable.
- **Keys.** The stored value names its key. A replaced key moves to `STUDENT_PII_ENCRYPTION_KEY_OLD` and is never removed ([lost or replaced key](../runbooks/lost-key.md)).
- **Recovery** (`system-admin-client-privacy`, action `recover`) needs who asked (`requested_by`: `farm_owner`, with the signed form 2 of [`../product/privacy-documents.md`](../product/privacy-documents.md), or `legal_demand`) and a written basis. It returns the original values, with a link to each document that works for an hour, and changes no row. A missing key answers `pii_key_missing`, a value that does not open `pii_data_unreadable`; never a partial answer.
- **Legal hold** (`client_profiles.legal_hold_at`; actions `place_hold`, `release_hold`) blocks sealing the client and purging the whole org ([`org-purge.md`](org-purge.md), check C8).
- **Audit first.** A hold or a recovery whose audit row cannot be written does not happen. The reason names a case, never a person: an identity number, a phone or an email in it is refused. **Why:** the row is kept for 7 years and cannot be edited.
- **The end of the period.** The nightly job (`api/backup`) deletes each client whose period ended, with no approval, through [`../../api/_shared/client-retention.js`](../../api/_shared/client-retention.js): the managed files first, then the rows in one transaction (`delete_expired_client`), which checks the period and the legal hold again. The period is `client_delete_after`: 8 years after the end of the year of the last activity, or age 26, whichever is later. A client without a birth date counts as born when the record was created. **When you add a table that points to a client, a student, a lesson participant or a form**, add it to `delete_expired_client`, add its date to `client_delete_after`, and seed a row in `tests/integration/client-retention.test.js`. **Why:** a table that is missing there either stops the deletion or keeps personal data after it. Pay records of employees are not deleted.
- **A restore** brings back the rows as they were on the day of the backup, holds and sealing included: check both after restoring an org.

## `admin_data` Table — Generic Module Storage

Modules that need shared persistent state (Incidents, Knowledge Base, Future Ideas, Compliance, Announcements) use the `admin_data` table via the `system-admin-store` endpoint and the `useAdminStore` hook.

- `module` + `record_id` = unique key
- `data` JSONB stores the full record

### `useAdminStore(module, options?)`

```js
const { items, loading, error, upsert, remove } = useAdminStore('incidents');
```

- `items` — array from DB, starts `[]` (never use a `seed` option — seed causes a visible flash on mount because it renders immediately before the API response arrives)
- `upsert(record)` — optimistic: updates state immediately, fires `POST system-admin-store` in background
- `remove(id)` — optimistic: removes immediately, fires `DELETE system-admin-store` in background
- Do NOT pass `{ seed: [...] }` — it will flash placeholder data on every mount

## `email_log` Table

Every outbound Brevo email is logged via `sendAndLogBrevoEmail` in `api/_shared/email-log.js`. It is a drop-in replacement for `sendBrevoEmail` that wraps the call and appends to `email_log`.

- Call sites: `_shared/invitation-email.js`, `_shared/password-reset-email.js`, `api/form-submissions/index.js`, `api/waiting-list-intake/index.js`

## `error_events` Table

Operational support/debug events are stored in `error_events` via `respondTrackedError` / `trackErrorEvent` in `api/_shared/error-events.js`.

- Retained for 90 days through `expires_at`; cleanup runs opportunistically from the helper.
- System admins inspect raw internal error detail in `/system-admin/error-events`.
- Frontend users receive only stable public codes plus `error_id`; raw DB/provider/stack detail must never be returned in normal API responses.

## Support sessions (impersonation)

- `api/system-admin-impersonation-start` records the session and signs in as the target user on the server; `bind_impersonation_session` ties that sign-in (`impersonation_sessions.auth_session_id`) to the record and stops its renewal at `expires_at`.
- End a session only through `end_impersonation_session` (exit, revoke) or `expire_impersonation_sessions` (the start and list endpoints call it, and `ensureMembership` at most once a minute per process). **Why:** they delete the sign-in with it, so the target's token is refused on the next request. Changing `status` alone leaves the token working.
- A session opened for an org (`target_org_id`) needs a user with active access to it (`ensureMembership`; else 409 `target_not_in_org`), and the tab shows that org only (`organizationsInSession`). Opened from the user's page it names no org. **Why:** the record and the banner say which farm was opened.
- The browser restores the admin's session first and then calls the exit endpoint; if the admin's session cannot be restored, the tab is signed out.
- What the admin does in the session is logged under the target user; the session row says who, when and why.

## Org Purge

The destructive org purge flow lives under `/system-admin/org-purge` and uses `api/org-purge/prepare` plus `api/org-purge/execute`.

- The deletion order is owned by `api/org-purge/purge-manifest.js`; update it whenever an org-scoped table is added.
- The org's files in managed storage (`managed/{orgId}/`, `imports/{orgId}/`) are deleted before any row, and a storage failure stops the purge with no row deleted (owner decision 2026-12-16: no orphaned files; `org-purge.md` Section 8). A new kind of org file in managed storage needs its prefix added to `managedPrefixes` in `api/org-purge/storage-handler.js`.
- `docs/project-rules/org-purge.md` is the design record and must be kept in sync with the manifest version, phase table, and retained platform table list.
- `error_events`, `audit_log`, and `impersonation_sessions` are retained platform/support records whose org FK points to the tombstoned organization while retained.
- The C7 backup guard reads `organizations.backup_history` through `api/_shared/backup-history.js` and verifies that the referenced encrypted backup file still exists in managed storage. Do not treat a stale history row as enough to unblock purge.
- Run `node --test api/org-purge/purge-manifest.test.js` after manifest changes; it statically checks `database/setup-sql.js` coverage so C1 drift is caught before deployment.

## Announcement Banner

- **Admin side:** `AnnouncementsView.jsx` uses `useAdminStore('announcements')`. Single record `id='active-banner'` with `{ active: boolean, text: string }`.
- **Public endpoint:** `api/announcement/index.js` — no auth, reads `admin_data` via service_role, returns `{ active, text }`. Fails silently (returns `{ active: false }`) on any error.
- **Product side:** `src/components/AnnouncementBanner.jsx` — renders a compact amber chip. Mounted in the **center of the AppShell header** (flex-1 area between org name chip and accessibility button). Renders nothing when `active` is false — no layout shift.

## Adding a platform table

A table that belongs to the platform and not to one org is listed in `PLATFORM_TABLES` in `scripts/validate-setup-sql.js`; every other table must have `org_id` (SQL010). Access is the same as for every table: the API's service role only ([`00`](00-core-rules.md) "Schema").
