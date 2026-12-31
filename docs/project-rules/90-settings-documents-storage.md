# 90 Settings Documents Storage

## When to read
- Settings page work.
- Document upload/download work.
- Storage config, backup, or audit-log work.

## Start here
These files are an entry point, not a boundary: follow imports, callers (grep the symbol), dependencies, cross-domain effects and tests as far as the change needs.
- [`../../src/pages/Settings.jsx`](../../src/pages/Settings.jsx)
- [`../../src/components/settings/`](../../src/components/settings/)
- [`../../src/features/settings/api/settings.js`](../../src/features/settings/api/settings.js)
- [`../../src/features/settings/api/storage.js`](../../src/features/settings/api/storage.js)
- [`../../src/hooks/useDocuments.js`](../../src/hooks/useDocuments.js)
- [`../../api/settings/index.js`](../../api/settings/index.js)
- [`../../api/org-settings-storage/index.js`](../../api/org-settings-storage/index.js)
- [`../../api/documents/index.js`](../../api/documents/index.js)
- [`../../api/documents-download/index.js`](../../api/documents-download/index.js)
- [`../../api/backup/index.js`](../../api/backup/index.js)
- [`../../api/local-export/index.js`](../../api/local-export/index.js)
- [`../../api/local-import/index.js`](../../api/local-import/index.js)
- [`../../api/audit-log/index.js`](../../api/audit-log/index.js)
- [`../../api/cross-platform/storage-drivers/index.js`](../../api/cross-platform/storage-drivers/index.js)
- [`../../api/_shared/backup-utils.js`](../../api/_shared/backup-utils.js)
- [`../../api/_shared/backup-restore.js`](../../api/_shared/backup-restore.js)
- [`../../api/_shared/local-export-import.js`](../../api/_shared/local-export-import.js)
- [`../../api/_shared/storage-encryption.js`](../../api/_shared/storage-encryption.js)
- [`../../api/_shared/history-quota.js`](../../api/_shared/history-quota.js)

## Shared helpers to reuse
- `fetchSettings`, `fetchSettingsValue`, `fetchSettingsValueWithMeta`, `upsertSettings`, `upsertSetting`
- `fetchStorageConfiguration`, `saveStorageConfiguration`, `deleteStorageConfiguration`, `reconnectStorageConfiguration`, `testStorageConnection`
- `useDocuments` for document flows
- `getStorageDriver` and provider adapters under [`../../api/cross-platform/storage-drivers/`](../../api/cross-platform/storage-drivers/). S3/R2 drivers expose `exists(path)` for cheap server-side object availability checks without downloading the file.
- Backup helpers in [`../../api/_shared/backup-utils.js`](../../api/_shared/backup-utils.js), [`backup-restore.js`](../../api/_shared/backup-restore.js) and [`backup-history.js`](../../api/_shared/backup-history.js)
- `readAllOrgRows(client, table, orgId)` in [`../../api/_shared/org-table-reader.js`](../../api/_shared/org-table-reader.js) reads every row an org has in a table, or throws. The backup and the local export use it. **Why:** one request returns at most 1000 rows, and a plain `select` cuts the rest without an error.
- Local export/import helpers in [`../../api/_shared/local-export-import.js`](../../api/_shared/local-export-import.js); use the explicit table allow-list and import sanitizer rather than ad hoc table iteration.
- `ensureCapacity`, `computeApproxEntryBytes` in [`../../api/_shared/history-quota.js`](../../api/_shared/history-quota.js) — call before appending to versioned Settings keys; currently observe-only (logs when quota would be exceeded, never blocks)
- `normalizeExternalHttpUrl`

## Known patterns / do not reinvent
- **Local import** ([`../../api/_shared/local-export-import.js`](../../api/_shared/local-export-import.js)) gives every imported row a new id. A table comes after the tables it references (forms before `Services`), and an id kept inside JSON is remapped through the table's `jsonColumns`. **Why:** an id that is not remapped points at nothing, or at a row of the source org.
- The organisation tags are read and written only through `settings/student-tags`.
- Settings reads/writes should go through the settings API wrappers and endpoint; do not probe `Settings` directly from random components.
- Supabase connection/setup assistant is system-admin owned and should live under `/system-admin` (not the regular Settings page).
- The settings endpoint already diagnoses missing table/policy/metadata-column problems; keep that behavior centralized.
- Documents are unified under `/api/documents` with `entity_type` + `entity_id`; do not add new student/instructor/org-specific file APIs.
- Who may read, write or delete a document is decided only by `checkDocumentAccess` (`api/_shared/document-access.js`), which also checks that the entity is in the org. Students: admin and office all, an instructor their own students without editing or deleting. Employees: admin and office all, everyone their own without deleting. Org documents: admin and office all; instructors read when the org's setting allows it.
- `api/storage-bulk-download` (admin and owner) puts every student's files in one ZIP, read with `readAllPages`, without the files of a sealed client. **Why:** the same rule as opening one file.
- The type and extension of an uploaded file come from its content (`detectDocumentType`, `api/_shared/document-file-type.js`), and only pictures and PDF open inside the browser. **Why:** the name and content type of a request are whatever the sender wrote.
- A browser gets a file address only from `getDownloadUrl`: signed, for 5 minutes, for a preview too. The bucket needs no public address, and the stored `url` is not returned. **Why:** a permanent address of a medical document works for anyone who has it.
- The files of an import workspace are only those under `imports/<org_id>/<workspace_id>/` (`api/_shared/import-object-keys.js`). **Why:** the workspace's config is written by the browser.
- For employee/instructor documents, `entity_type='instructor'` is historical naming only; the canonical entity id is the `Employees.id` row, and self-service permission checks must resolve through `Employees.user_id`.
- In one upload (`POST /api/documents`) the names and dates are matched to the files by their order, so the screen sends an empty value where there is none; one `definition_id` is the definition of every file in the request. **Why:** both sides of a form are two files of one required document.
- Storage supports managed mode and BYOS through the driver factory; do not branch provider logic in every endpoint.
  - The profile is `organizations.storage_profile` (jsonb, `mode`: `managed` or `byos`). `api/cross-platform/storage-config/` only validates and stores it (a BYOS endpoint must be `https://` on the public internet, which the driver checks again when it connects); it never creates buckets.
  - Managed storage reads `SYSTEM_R2_*` from the Function App settings and keeps every object under `managed/<org_id>/…`.
  - BYOS credentials are encrypted at rest with `encryptStorageProfile` / `decryptStorageProfile` (`api/_shared/storage-encryption.js`); never store them in plain text. The browser gets `********` in their place (`toPublicStorageProfile`); the mask sent back keeps the stored keys, for the same provider, endpoint and bucket only.
  - Files are deleted at the end of a grace period only for managed storage that is still disconnected (`api/storage-cleanup-expired`). Connecting or saving a storage clears `storage_grace_ends_at`, and the cleanup takes the org by that date before it deletes.
- **Permissions registry.** `permission_registry` (in the shared schema) lists every org permission with its default; an org's values are `organizations.permissions`. `initialize_org_permissions(org_id)` fills missing keys from the defaults; the Settings page asks for it through `PATCH /api/organizations` (admin or owner), which accepts no permission value. Read them in the API with `ensureOrgPermissions` (`api/_shared/permissions-utils.js`); metadata for screens comes from `GET /api/permissions-registry`. A new permission is a registry row in `database/setup-sql.js` plus its server-side check.
- Backup permissions live on `organizations.permissions` and are enforced server-side.
- Backups and restores follow "Backup and restore" below.
- Org purge's C7 backup guard must verify both the recent completed `backup_history` row and the existence of the referenced encrypted object under `backups/<org_id>/YYYY-MM-DD.enc` in managed storage. History alone is not enough to prove the backup is restorable.
- Execute permission for `public.get_public_base_tables()` is intentionally restricted to `service_role` only; do not grant it to `authenticated` or `app_user`.
- Local export/import is an MVP data portability aid, not a full backup/restore mechanism. UI copy must use `ייצוא מקומי` / `ייבוא מקומי`, not backup/restore claims.
- Local export/import endpoints must remain org-scoped, owner/admin only, audit-logged, and non-destructive. Import must dry-run first, must never trust file `org_id`, must force the current authorized org, and must not implement `clearExisting`.
- Document binary files are excluded from local export/import v1. Only `Documents` metadata may be included, and imported metadata must not point to the original provider URL/path as if the binary was available.
- Audit logs redact sensitive values before returning them.

## Backup and restore
**The backup**
- **Complete or failed.** `createVerifiedBackup` exports every tenant table in full, encrypts, uploads and reads the stored file back. A table that cannot be read, a row count that does not match, or a stored file that differs fails that org's backup: nothing is recorded as completed. **Why:** a partial backup that looks good is found out only on the day it is needed.
- **Every table is listed.** `EXPORT_TABLES` holds every tenant table, each after the tables it references. A tenant table of the database that is not in the list fails the backup (`get_public_base_tables`); a listed table the database does not have yet is skipped with a warning. A new table goes in the list; a new column that references a user or its own table goes in `USER_REFERENCE_COLUMNS` or `SELF_REFERENCE_COLUMNS` (`backup-restore.js`); a primary key other than `id` goes in `org-table-reader.js`. Tests compare all of them with `setup-sql.js`.
- **The format** is `BACKUP_FORMAT_VERSION`. A restore refuses any other format (`unsupported_manifest_version`) and a file whose tables do not match its own counts (`incomplete_backup`) before it writes anything. An old backup is not converted (owner decision 2026-12-13). When a schema change makes the backups unrestorable, raise the format in the same change.
- **History** is `organizations.backup_history`, written only through `appendBackupHistory`, which throws when it cannot read the stored history. **Why:** writing after a failed read would replace the history with one entry.
- **What it does not hold:** organisations, users and their passwords, memberships, `audit_log`, the other platform tables, and the document files. A backup restores one farm into a working project; it does not rebuild a lost project.

**The nightly run**
- `POST /api/backup-run` (service key) backs up a group of orgs, starting new ones for 20 seconds, and returns `{ succeeded, failed, errors, next }`; the following request sends `{ after: next }` until `next` is null. **Why:** the hosting cuts an API request at 45 seconds (issue [#93](https://github.com/yosefshaked/Reinex/issues/93); owner decision 2026-12-23: groups, not one request per org).
- [`../../scripts/nightly-backup.js`](../../scripts/nightly-backup.js) runs the groups from the workflow and fails unless every answer is 200 with counts, at least one org was backed up and nothing failed. It prints counts only. **Why:** the repository's logs are public, and the answer names orgs and errors.
- **Retention.** An org's old files are deleted only right after a new backup of that org was read back and recorded (`selectExpiredOrgBackups`): files older than 14 days go, but the 3 newest good nightly files always stay. A purged org gets no new backups, and its last ones go 45 days after the purge (`selectExpiredPurgedOrgBackups`; owner decision 2026-12-25). **Why:** while backups fail, the old files are the only ones there are.

**The backup of a release** is a dump of the whole database, taken by [`../../scripts/release-database.js`](../../scripts/release-database.js) before migrations run ([`../runbooks/go-live.md`](../runbooks/go-live.md) "The backup of a release").
- `POST /api/release-backup` (service key) gives the workflow an upload link for one new file, checks the size and the MD5 of what arrived, and only then deletes expired dumps (`expiredDumps`). The server chooses the name. **Why:** the storage keys stay in Azure, and an upload cannot replace a file.
- The nightly run deletes every dump after 45 days, the last ones included (`outdatedDumps`).
- The file is encrypted before it leaves the runner, with a public key. The system cannot open it.

**The restore** is run by a system admin; the farm has no backup screen (`restoreOrgBackup`, used by `api/restore`, `api/system-admin-backups` and `tools/backup/restore-backup.js`)
- **Never mixed.** Into an org that has any tenant row it is refused with 409 `restore_target_not_empty`. With `replace_existing: true`, which the screens send only after a second confirmation, it first stores a verified copy of the current data (`backups/<org>/<time>-before-restore.enc`, listed in the history), then deletes the org's tenant rows and writes the backup. A copy that fails stops the restore before anything is deleted.
- **All or reported.** It writes parents first, stops at the first error and compares the row counts at the end. A failure answers 500 `restore_incomplete` and is recorded as `failed`; the org then holds partial data, and running the restore again with replacement repairs it. There is no transaction over the whole restore.
- **Plain inserts**, not upserts. **Why:** an upsert by `id` could overwrite and move a row that belongs to another org.
- **Missing users.** When a user in the backup has no login in the project, the columns with a foreign key to users are emptied, as the database does when a user is deleted, and `unlinked` counts them per column in the answer, the history and the audit log. `Employees.user_id` has no foreign key: it keeps its value and is counted too.
- **A purged org** is live again after a restore (`purged_at` is cleared). Its name, permissions and memberships were wiped by the purge and are not in the backup: a system admin sets them again.
- **Large orgs.** Writing about 1,000 rows a second, a restore may pass the 45 seconds of an API request; use [`../../tools/backup/restore-backup.js`](../../tools/backup/restore-backup.js).

## The audit log
`audit_log` records who did what: the user and role, the action (`event_type`), the record by type and id, the org and when. It serves usage and terms-of-use review and the access record of the Privacy Protection (Data Security) Regulations, reg. 10 (owner decisions 2026-12-22). What an entity looked like before and after a change is the entity history, `history_log` ([`30-backend-shared-helpers.md`](30-backend-shared-helpers.md) "Who changed: history_log").
- **No content.** An entry holds ids, statuses, dates, amounts, counts, codes and the names of the changed fields (`updated_fields`, from `changedFieldNames` in `tenant-audit.js`), never a name, phone, email, identity number, free text, form content or a whole row. A failure is recorded by `auditErrorCode(error)`, not by its message. Every entry passes `orgId`, or the farm does not see it. **Why:** an entry cannot be edited and outlives the record, so a value written there stays after the client's details were sealed; the values before and after are in `history_log`.
- **The rule is enforced twice.** The three writers pass `details` and `metadata` through `withoutPersonalValues` ([`../../api/_shared/audit-content.js`](../../api/_shared/audit-content.js)), which drops a personal value and leaves its field name in `removed_fields`; and [`../../tests/audit-writers.test.js`](../../tests/audit-writers.test.js) reads every writer in `api/` and fails on such a key, a state, a whole row, an error message or a direct insert. A new kind of personal field is added to the key list in `audit-content.js`. **Kept as written:** a system admin's `reason` and `legal_basis`, and what a user writes when closing their own account (`reason_text`; the screen says it is saved in the audit log).
- **Access to sensitive records is recorded** with `logRecordAccess(client, { orgId, userId, resourceType, resourceId, action })` from [`../../api/_shared/tenant-audit.js`](../../api/_shared/tenant-audit.js) (`action` 'viewed', 'downloaded' or 'exported'; event `access.<type>.<action>`): opening a student's file (`students-list/{id}`) or a client's file (`client-profiles/{id}`), viewing or downloading a document, exporting the students' maintenance file. A new read of a whole file, a document or an export calls it. **A refused attempt is recorded too:** pass `refusedReason` (the response code) before the 403; the event is `access.<type>.<action>.refused`. The helper puts it in the org's log only when the caller has a membership there; for anyone else the entry has no `org_id` (the org asked for is in `metadata.requested_org_id`), at most five per user and hour. **Why:** reg. 10 asks whether the access was allowed, and the org id of a refused request is only what the caller sent, so an outsider could otherwise fill another farm's log.
- **Money is recorded** with `logMoneyAudit` from [`../../api/_shared/money-audit.js`](../../api/_shared/money-audit.js) (events `money.*`, category `finance`): a payment or manual charge and its cancellation, every action on a fund's month, a fund, a track and a student's fund authorization, a pay rate (with `rate_before`, the rate that applied until then), office hours and a pay correction. A new endpoint that changes money calls it after the save, and not for a repeated request that saved nothing. **Why:** a month's pay and a client's balance are computed live, so the log is where the owner sees who changed a past amount.
- **An endpoint that writes leaves an entry.** `tests/audit-writers.test.js` lists the few that do not, each with its reason; a new one is audited or added there. **Why:** the owner looks for an action in the log, and a missing one reads as if it never happened.
- **The log names whom an entry is about when it is read:** `api/audit-log` adds `subject_name` through `loadAuditSubjectNames` ([`../../api/_shared/audit-subjects.js`](../../api/_shared/audit-subjects.js)), so nothing personal is stored; an entry on a membership is named by its account (`target_user_id`, `removed_user_id`). The "פעילות" tab of an employee (`api/employee-activity`) finds a change of role by the same account id. The same call returns `names` (id to name) for the ids in the details: a service, an employee, a student, a client, a form, a fund. A new detail that holds an id is added to `SOURCE_OF_DETAIL` there. A deleted document is told by its owner (`entity_id`), because its file name was never stored.
- **Everything the log shows has a Hebrew name.** The names are in [`../../src/lib/audit-labels.js`](../../src/lib/audit-labels.js): events, record types, categories, roles, details, fields and coded values. [`../../tests/audit-names.test.js`](../../tests/audit-names.test.js) reads every writer in `api/` and fails on one without a name; a detail that serves only the code or the support team is listed in `TECHNICAL_DETAILS` and is not shown. Both screens (the farm's log and a student's history) build their rows with `describeAuditDetails` in `src/lib/audit-log-ui.js`. **Why:** an English code or an id tells the owner nothing.
- **Kept at least 24 months** (reg. 10): `set_audit_log_expiry` gives a row 24 months, or 7 years for a critical event, and `purge_expired_audit_log()`, run by the nightly job (`api/backup`), deletes the expired rows. Nothing else deletes them. The same job deletes `email_log` rows after 24 months (`purge_expired_email_log`).
- **Append-only:** `protect_log_rows` refuses an update or a delete (the foreign key's `ON DELETE SET NULL` on `org_id` is the one update allowed).
- **A failed write is tracked:** `logAuditEvent`, `logSystemAuditEvent` and `logTenantAuditEvent` save the failure to `error_events` (`audit_log_write_failed`) through `reportAuditWriteFailure` in [`../../api/_shared/audit-log.js`](../../api/_shared/audit-log.js), and the action goes on.

The database definition, the security procedure, the regular reviews and the incident procedure are drafted in [`../product/data-security.md`](../product/data-security.md). What is still open is in issue [#90](https://github.com/yosefshaked/Reinex/issues/90).

**Why:** the access record must show who opened sensitive information, survive 24 months and not be changeable, or it proves nothing after a breach; and a copy of personal data in a log nobody reads is exposure with no use.
