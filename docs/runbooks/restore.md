# Restore

A backup holds one organisation's data. It does not hold users, passwords, memberships, the organisation's own row, the audit log or the document files. For a lost project use the full database dump ([`rollback.md`](rollback.md), last section). The full rules: [`90`](../project-rules/90-settings-documents-storage.md) "Backup and restore".

## Test restore
Into another project, never into production. Once after go-live, after a change of the backup format, and at least every three months.
1. Make an empty target: a new Supabase project, or a local one (`supabase start`).
2. Build its schema: `node scripts/migrate.js --baseline`, with `MIGRATION_DATABASE_URL` of the target (and `MIGRATION_DATABASE_CA` when it is not local).
3. In its SQL editor create the organisation with the same id:
   `INSERT INTO public.organizations (id, name, slug) VALUES ('<orgId>', 'restore test', 'restore-test');`
4. In a new terminal set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` **of the target**, and `SYSTEM_R2_*` and `BACKUP_ENCRYPTION_KEY` of production.
5. `node tools/backup/restore-backup.js <orgId> <YYYY-MM-DD>`. It prints the host of the target and asks for the organisation id: read the host before you type.
6. It ends with the number of restored rows. Compare the number of students and of lessons with production. `unlinked` counts the references to users, who do not exist in the target.
7. Write down the date and the result outside this repository, delete the target, and close the terminal. **Why:** it holds real client data and the production keys.

## Restoring an organisation in production
1. Stop the work of that organisation in the system.
2. Take a full database dump ([`go-live.md`](go-live.md) "By hand", step 1).
3. Choose the backup: the last one before the damage. Check that it opens: `node tools/backup/verify-backup.cjs <orgId> <YYYY-MM-DD>`.
4. Restore from the system admin console, or, for a large organisation, with `tools/backup/restore-backup.js` as above and the production settings. Into an organisation that has data it asks for a second confirmation (`--replace-existing` in the tool): it stores a copy of the present data, deletes it and writes the backup. Everything written after the backup is lost.
5. **`restore_incomplete`:** the organisation holds part of the data. Run the same restore again with replacement. The copy of the data from before is in the backup history, with the ending `-before-restore`.
6. Check the calendar of today, one client's balance and one employee's month.

A wrong change to a few rows does not need a restore: the change history (`history_log`) holds the earlier values.
