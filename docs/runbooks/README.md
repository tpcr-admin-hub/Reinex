# Runbooks

What to do, in order, when the production system is changed or fails. Each step says how to know it worked; do not go on to the next one before that.

| When | Runbook |
|---|---|
| Putting a version with database migrations in production, the first one included | [`go-live.md`](go-live.md) |
| A new version is worse than the one before it, or a migration failed | [`rollback.md`](rollback.md) |
| Data of one organisation is wrong or gone, or a test of the backups | [`restore.md`](restore.md) |
| A key is lost, leaked or replaced | [`lost-key.md`](lost-key.md) |
| The system does not answer, or the readiness check or the nightly backup is red | [`outage.md`](outage.md) |

**Rules for all of them**
- Keys, connection strings, dumps and the output of `--verbose` never go into this repository, an issue, a pull request or a chat. **Why:** the repository and its workflow logs are public.
- Dumps are kept encrypted, outside the repository. **Why:** a dump holds the clients' details unencrypted.
- The settings and what each is for: [`../../api/_shared/env-contract.js`](../../api/_shared/env-contract.js).
