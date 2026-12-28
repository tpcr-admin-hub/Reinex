# Go-live

A push to `main` is a release. One workflow run ("Azure Static Web Apps CI/CD") does all of it, and each step starts only after the one before it passed:

tests → the list of database changes → **one approval by the owner** → encrypted backup of the whole database → migrations and snapshot → deploy → readiness check.

When nothing changes in the database, the backup and the migrations are skipped. Approve a release with migrations when nobody works in the system: from the migrations until the end of the deploy, the old version runs on the new database.

## Once, before the first time
1. GitHub, Settings, Environments: create `production-db`.
   - Required reviewers: the owner. Deployment branches: `main` only.
   - Secret `MIGRATION_DATABASE_URL`: the Supabase connection string of the **session pooler** (port 5432, host `...pooler.supabase.com`, user `postgres.<project ref>`). **Why:** the direct address (`db.<project ref>.supabase.co`) has only IPv6, which GitHub's machines cannot reach (`ENETUNREACH`). Port 6543 is refused.
   - Secret `MIGRATION_DATABASE_CA`: the text of the server certificate, downloaded from the database settings in Supabase.
2. In the same place create `production`, with `main` as the only deployment branch. It needs no reviewer: the deploy runs only after the approved database job. A reviewer here is a second approval.
3. Protect `main` with a ruleset: a pull request, no force push, no deletion, and the required checks "Tests / Unit tests", "Tests / Integration tests (local Supabase)", "Tests / Migrations (upgrade an older database)", "Integrity Checks", "API And SQL Integrity", "Error tracking", "Doc links" and "Plan registry". `staging` requires the same tests. A renamed check is renamed in the ruleset too, or every pull request waits for it.
4. Repository secrets of the nightly backup and of the release: `APP_API_BASE_URL` and `BACKUP_SERVICE_KEY`.
5. Keep a copy of every encryption key outside Azure ([`lost-key.md`](lost-key.md) says what is lost without each).
6. A FullCalendar Premium licence, and its key in the repository variable `FULLCALENDAR_LICENSE_KEY` (Settings, Secrets and variables, Actions, Variables). **Why:** the calendar's instructor columns are a Premium feature. Without a key it runs under the GPL option, which does not fit this project's [licence](../../LICENSE).
7. The key pair of the release backups. On the owner's computer: `winget install FiloSottile.age`, and then `age-keygen`.
   - The line `AGE-SECRET-KEY-...` goes in the password manager, and nowhere else: not in Azure and not in GitHub. **Why:** whoever has it and the file reads the whole database; without it the backups cannot be opened.
   - The public key (`age1...`) goes in the repository variable `BACKUP_PUBLIC_KEY`. It only locks. A long key that starts with `age1pq` is the usual one since `age` 1.4; the short kind works too.

**The first release with this workflow** has work to do, but the site cannot give an upload link yet. While that run waits for its approval, do "By hand" steps 1 and 2 below, and then approve it: it finds nothing left to change, and deploys.

## Every time
1. **Settings.** In the Azure app settings set everything that is `required` in [`../../api/_shared/env-contract.js`](../../api/_shared/env-contract.js). `SYSTEM_ADMIN_ALLOW_WITHOUT_MFA` must not be there.
2. **Merge to `main`.** The run stops at "Approve, back up and update the database".
3. **Read the list, and approve.** The page of the run shows the migrations that will run. If it says that they could not be read, the list appears in the log of the approved job before anything changes.
4. **Wait until the run is green.** The last job checks `/api/health/ready`. It accepts `backup_overdue`, which the next nightly backup ends; any other code: [`outage.md`](outage.md).
   - The backup failed: nothing changed, and the old version still runs. Correct the cause and use "Re-run failed jobs".
   - A migration failed: [`rollback.md`](rollback.md) "A migration failed".
5. **After a release that changed roles or the backup format:** run [`../../database/account-roles-overview.sql`](../../database/account-roles-overview.sql) in the Supabase SQL editor (every row must be a person who should have that role today), or do a test restore ([`restore.md`](restore.md) "Test restore").

The uptime monitor is set up once: [`../../tools/monitor/README.md`](../../tools/monitor/README.md).

## The backup of a release
- It is in the managed storage (R2) under `database-dumps/`. How to open it: [`../../tools/backup/README.md`](../../tools/backup/README.md) "A backup from a release".
- The last three stay. An older one is deleted only after a new one was uploaded and verified, and only when it is more than 7 days old. **Why:** otherwise a few false uploads could push out the good ones.
- The nightly backup deletes every one that is more than 45 days old, the last three included. **Why:** it also holds what was deleted from the system since (owner decision 2026-12-28).
- GitHub never has the storage keys: `POST /api/release-backup` (service key) gives it a link that uploads one new file for 15 minutes.
- It is for a return right after a release. It does not replace the nightly backups of the organisations.

## By hand
When the release cannot do it, or before the first one:
1. **Full database dump.** Run [`../../tools/backup/backup.py`](../../tools/backup/README.md), type "Full backup", all schemas. Check that three files exist, that none is empty, and that the data file has the tables `auth.users` and `public.students`. Move them to their encrypted place.
2. **Migrations and snapshot.** Actions, "Database migrations", mode `plan`, and read the list. Then mode `apply`, tick the dump box, approve. The end of the log says `done: N migrations applied`.

An older database that does not have migration 0030 gets it alone first: mode `only-0030`, and then sign in and open the calendar.

## Without the workflow
The same commands run from a computer, on a clean checkout of `main`, with the two `MIGRATION_*` variables set in the terminal:

```
node scripts/migrate.js                 the plan
node scripts/migrate.js --ahead 0030    0030 alone
node scripts/migrate.js --apply         the migrations and the snapshot
```

`--verbose` adds the database's error text, which may hold client data: only on your own screen.

**Never** run a snapshot (`database/setup-sql.js`) older than the deployed version after 0030. **Why:** the snapshot also sets the privileges, so an older one undoes the newer rules.
