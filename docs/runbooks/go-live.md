# Go-live

Do it when nobody works in the system: between step 6 and step 7 the deployed version does not match the database.

## Once, before the first time
1. GitHub, Settings, Environments: create `production-db`.
   - Required reviewers: the owner. Deployment branches: `main` only.
   - Secret `MIGRATION_DATABASE_URL`: the Supabase connection string of the **session pooler** (port 5432, host `...pooler.supabase.com`, user `postgres.<project ref>`). **Why:** the direct address (`db.<project ref>.supabase.co`) has only IPv6, which GitHub's machines cannot reach (`ENETUNREACH`). Port 6543 is refused.
   - Secret `MIGRATION_DATABASE_CA`: the text of the server certificate, downloaded from the database settings in Supabase.
2. In the same place create `production`, with the owner as required reviewer. **Why:** a merge to `main` starts a deploy; with the reviewer it waits for an approval, so the database can be migrated first. Without the reviewer it deploys as soon as the tests pass.
3. Protect `main` with a ruleset: a pull request, no force push, no deletion, and the required checks "Tests / Unit tests", "Tests / Integration tests (local Supabase)", "Tests / Migrations (upgrade an older database)", "Integrity Checks", "API And SQL Integrity", "Error tracking", "Doc links" and "Plan registry". `staging` requires the same tests. A renamed check is renamed in the ruleset too, or every pull request waits for it.
4. Repository secrets of the nightly backup: `APP_API_BASE_URL` and `BACKUP_SERVICE_KEY`.
5. Keep a copy of every encryption key outside Azure ([`lost-key.md`](lost-key.md) says what is lost without each).
6. A FullCalendar Premium licence, and its key in the repository variable `FULLCALENDAR_LICENSE_KEY` (Settings, Secrets and variables, Actions, Variables). **Why:** the calendar's instructor columns are a Premium feature. Without a key it runs under the GPL option, which does not fit this project's [licence](../../LICENSE).

## Every time
1. **Merge to `main`.** The deploy job must stop at "Waiting for review". Do not approve it yet. If it did not stop, the environment `production` has no reviewer: cancel the run.
2. **Full database dump.** Run [`../../tools/backup/backup.py`](../../tools/backup/README.md), type "Full backup", all schemas. Check that three files exist, that none is empty, and that the data file has the tables `auth.users` and `public.students`. Move them to their encrypted place.
3. **Migration 0030, alone.** Only when the plan does not list it as applied (Actions, "Database migrations", mode `plan`). The same workflow, mode `only-0030`, tick the dump box, approve. Then sign in to the system and open the calendar.
4. **Account review.** Run [`../../database/account-roles-overview.sql`](../../database/account-roles-overview.sql) in the Supabase SQL editor. Every row must be a person who should have that role today; remove the others.
5. **Settings.** In the Azure app settings set everything that is `required` in [`../../api/_shared/env-contract.js`](../../api/_shared/env-contract.js). `SYSTEM_ADMIN_ALLOW_WITHOUT_MFA` must not be there.
6. **Migrations and snapshot.** Run "Database migrations" with mode `plan`, and read the list: it shows what is applied and what is pending. Then run mode `apply`, tick the dump box, approve. It runs each pending file in order and then the snapshot. The end of the log says `done: N migrations applied`. If it stopped: [`rollback.md`](rollback.md) "A migration failed".
7. **Deploy.** Approve the waiting deploy job and wait until it is green.
8. **Readiness.** Open `/api/health/ready` on the site. It must answer 200 and `ready`. `backup_overdue` is expected until step 9; any other code: [`outage.md`](outage.md).
9. **Backup.** Actions, "Nightly Backup", Run workflow. It must be green. A minute later the readiness check answers `ready`.
10. **Test restore.** Restore that backup into another project: [`restore.md`](restore.md) "Test restore".
11. The uptime monitor. The first time: set it up ([`../../tools/monitor/README.md`](../../tools/monitor/README.md)). After that: check that its last email says the system works.

## Without the workflow
The same commands run from a computer, on a clean checkout of `main`, with the two `MIGRATION_*` variables set in the terminal:

```
node scripts/migrate.js                 the plan
node scripts/migrate.js --ahead 0030    step 3
node scripts/migrate.js --apply         step 6
```

`--verbose` adds the database's error text, which may hold client data: only on your own screen.

**Never** run a snapshot (`database/setup-sql.js`) older than the deployed version after 0030. **Why:** the snapshot also sets the privileges, so an older one undoes the newer rules.
