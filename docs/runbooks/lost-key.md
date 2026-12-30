# A key is lost, leaked or replaced

**Lost** means that no copy exists any more: check the password manager and the Azure settings first. **Leaked** means that someone else may have it: replace it today, in the order written here. New 64-character key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

| Key | What stops without it | Lost for good? |
|---|---|---|
| `STUDENT_PII_ENCRYPTION_KEY` | Opening the sealed details of a client | **Yes**, for everything sealed with it |
| `BACKUP_ENCRYPTION_KEY` | Opening every earlier backup | **Yes**, for those backups |
| `SECURITY_ENCRYPTION_SECRET` | Links of forms already sent; an organisation's own storage credentials | No: send the forms again, enter the credentials again |
| `BACKUP_SERVICE_KEY` | The nightly backup, and the backup of a release | No |
| The private key of the release backups (`AGE-SECRET-KEY-...`; only in the password manager) | Opening the earlier backups of releases | **Yes**, for those backups |
| `ORG_PURGE_CHALLENGE_SECRET` | An organisation purge that has started | No: start it again |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` | Everything | No: Supabase issues new ones |
| `SYSTEM_R2_ACCESS_KEY`, `SYSTEM_R2_SECRET_KEY` | Files and backups | No: the storage provider issues new ones |
| `BREVO_API_KEY` | Email | No: Brevo issues a new one |

| The authenticator app of the system admin | The system admin console | No: see below |

After every change: open `/api/health/ready`, and store the new key outside Azure too.

## `STUDENT_PII_ENCRYPTION_KEY`
- **Replacing:** put the present key at the start of `STUDENT_PII_ENCRYPTION_KEY_OLD` (comma separated) and the new one in `STUDENT_PII_ENCRYPTION_KEY`, in one save. Never remove a key from the old list. **Why:** what was sealed stays sealed with the key of that day.
- **Lost:** do not seal anything until a new key is set. A backup or a dump from before the sealing may still hold the details; keep it.

## `BACKUP_ENCRYPTION_KEY`
1. Set the new key and run "Nightly Backup" at once. It must be green.
2. Keep the replaced key, with its dates, outside Azure for as long as its backups exist. To open an old backup, run the tools in [`restore.md`](restore.md) with the old key in the terminal.

## `SECURITY_ENCRYPTION_SECRET`
Put the present value in `SECURITY_ENCRYPTION_SECRET_OLD` and the new one in `SECURITY_ENCRYPTION_SECRET`, in one save. The old one is needed until every form sent with it was filled or expired, and every organisation with its own storage saved its credentials again.

## `BACKUP_SERVICE_KEY`
Set the same new value in the Azure settings and in the GitHub secret, and run "Nightly Backup".

## The private key of the release backups
Make a new pair and set its public key in GitHub ([`go-live.md`](go-live.md) "Once, before the first time", step 7). Lost: the next release has a backup that opens again. Leaked: also delete the files under `database-dumps/` in R2.

## The authenticator app of the system admin
Connect two apps on two devices in `/system-admin/mfa`, so that this is rarely needed: a code from either opens the console, and the lost one is disconnected there.
1. No app left: sign in to the Supabase dashboard → Authentication → Users → the user → "Remove MFA factors".
2. Sign in to Reinex at once and connect a new app in `/system-admin/mfa`. **Why at once:** until then the password alone is enough to connect one.
3. Connect a second app.

The Supabase account itself is protected by its own second factor. **Why there and not in Reinex:** a reset by password or email would open the console to whoever holds them.

## Keys of Supabase, the storage and Brevo
1. Create a new key at the provider, without cancelling the old one.
2. Change the setting in Azure, check `/api/health/ready`, sign in and open a file.
3. Cancel the old key. A leaked key is cancelled at once, even if the system stops for a few minutes.

The database password: change it in Supabase and in the GitHub secret `MIGRATION_DATABASE_URL`.
