# Database

The schema of the one Supabase Postgres project that every organisation shares.

- [`setup-sql.js`](setup-sql.js) exports `SETUP_SQL_SCRIPT`, the snapshot of the schema as it should be. It is safe to run again; the Setup Assistant in the app shows the same script.
- [`table-privileges.js`](table-privileges.js) and [`function-privileges.js`](function-privileges.js) list what a browser session may read or call directly; everything else goes through the API.
- [`account-roles-overview.sql`](account-roles-overview.sql) is a read-only query that lists the accounts with a platform or organisation admin role, for a periodic review.
- [`migrations/`](migrations/README.md) holds the numbered one-time changes an existing database needs (drops, data moves).

**A new database:** run the snapshot only.

**An existing database:** run the migrations it has not run yet, in order, then the snapshot.

Both are applied by hand; nothing in CI or the deploy touches a database. Rules for changing the schema: [`docs/project-rules/00-core-rules.md`](../docs/project-rules/00-core-rules.md) "Schema"; checks: `npm run lint:sql` and `npm run lint:upsert-conflicts`.
