# Outage

1. Open `/api/health`. It reads nothing.
   - No answer: the site or the API does not run. Look at the last deploy in GitHub Actions and at the status page of Azure. If the trouble started with a deploy: [`rollback.md`](rollback.md).
2. Open `/api/health/ready`. Its answer is kept for a minute, so after a fix wait a minute.

| Answer | Meaning | What to do |
|---|---|---|
| 200 `ready` | Settings, database, schema and backups are in order | Continue with step 3 |
| 503 `settings_incomplete` | A required setting is missing or has the wrong form | Compare the Azure settings with [`env-contract.js`](../../api/_shared/env-contract.js); the names are in the support record |
| 503 `database_unavailable` | The database did not answer in 5 seconds | The project's page in Supabase: paused, full, or an incident. A replaced key: [`lost-key.md`](lost-key.md) |
| 503 `schema_behind` | The deployed version expects a migration that was not applied | [`go-live.md`](go-live.md), step 6 |
| 503 `backup_overdue` | An organisation has no completed backup in the last 26 hours | "The nightly backup is red" below. The system itself works |

3. **Only some actions fail.** The message on the screen has a support code. Search it in the system admin console, under errors: it holds the route and the full error. Without a code, look by the hour of the failure.
4. **Email does not arrive.** The email log in the system admin console, then the status page of Brevo.
5. **Files do not open.** The storage provider's status page, then its keys.
6. **The monitor's daily email did not arrive.** The monitor or Brevo stopped, not necessarily the system: [`../../tools/monitor/README.md`](../../tools/monitor/README.md), step 5 of the setup.

## The nightly backup is red
1. The log says only counts and an HTTP status. 401: the GitHub secret and the Azure setting `BACKUP_SERVICE_KEY` differ. 500: search the errors in the system admin console.
2. When only some organisations failed, their backup history in the system admin console holds the reason.
3. Correct it and run the workflow again the same day. The old backups are not deleted while new ones fail.

## Afterwards
Write what happened, from when until when, and what will prevent it, in an issue, without names of clients or organisations. If client data may have been seen or lost, tell the owner at once and follow [`../product/data-security.md`](../product/data-security.md), part 4: a severe incident is reported immediately.
