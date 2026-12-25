# Rollback

First decide what changed since the last good version: only code, or the database too (did "Database migrations" run with `apply`?).

## Only code changed
1. On GitHub, revert the merge commit in a pull request to `main`, and merge it.
2. Approve the deploy. It runs the tests first.
3. Check `/api/health/ready` and the action that was broken.

## A migration failed
Each file runs in one transaction: the failed one changed nothing, and the files before it stay applied.
1. The log names the file and an error code. To read the full error, run `node scripts/migrate.js --apply --verbose` from a computer: it tries the same file again.
2. A file that stops with a message about existing rows found data that breaks a rule. Correct the rows in the system or in the SQL editor, and run `apply` again: it goes on from that file.
3. An error in the file itself: correct it in a pull request. A file that is not recorded as applied anywhere may still be edited.
4. Do not deploy the new version until `apply` finished. If it cannot be finished now, continue with the next section.

## The database changed, and the version must go
There are no reverse migrations: they drop columns and tables that the older version reads. Going back only with the code does not work.
1. **Correct it forward.** Almost always the right choice: a small fix in a pull request, tests, deploy.
2. **Return the whole database to the dump of step 2 in [`go-live.md`](go-live.md).** Everything written since then is lost. Only when the data itself is damaged, and preferably before anyone worked on the new version.
   1. Stop the work in the system, and take another full dump of the present state.
   2. Create a new Supabase project and load the dump into it: roles, schema, data, in this order.
   3. Change `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_ANON_KEY` in the Azure settings, and `MIGRATION_DATABASE_URL` in GitHub.
   4. Revert the code as above, and check sign-in, the calendar and one client.
   5. Keep the old project until everything is checked.

Never "go back" by running an older snapshot on the database: it does not restore what was dropped, and it undoes newer privilege rules.
