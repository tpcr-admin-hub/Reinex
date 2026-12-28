# Backup tools

Three standalone tools for the database and the organisation backups. Run them from this folder.

- **`backup.py`** (or double-click `backup.bat`): an interactive `supabase db dump` of a Supabase database. Described below.
- **`verify-backup.cjs`**: checks that one organisation's encrypted backup in managed storage (`backups/<orgId>/<date>.enc`, written by `api/backup`) can be decrypted and holds a valid manifest. From the repository root: `node tools/backup/verify-backup.cjs <orgId> <YYYY-MM-DD>`. It reads the storage and the backup encryption settings from the environment, like the API.
- **`restore-backup.js`**: restores one organisation from its encrypted backup with the same code as the system admin screen, for an organisation too large for the 45-second limit of an API request. From the repository root: `node tools/backup/restore-backup.js <orgId> <YYYY-MM-DD> [--replace-existing]`. It asks to type the organisation id before it starts. It also needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. The rules of a restore: [`90`](../../docs/project-rules/90-settings-documents-storage.md) "Backup and restore".

## A backup from a release

Each release that changes the database stores an encrypted dump in R2, `database-dumps/<date>-<time UTC>-<random>.tar.gz.age` ([`scripts/release-database.js`](../../scripts/release-database.js)). To open it:

1. Download the file from the R2 dashboard into an encrypted folder outside the repository.
2. Write the private key (`AGE-SECRET-KEY-...`, in the owner's password manager) to `key.txt` in the same folder.
3. `age -d -i key.txt -o dump.tar.gz <file>`, and then `tar -xzf dump.tar.gz`. It holds `roles.sql`, `schema.sql` and `data.sql`; load them in this order with `psql`.
4. Delete `key.txt` and the open files when done.

## Database dump (`backup.py`)

Double-click `backup.bat` (or run `python backup.py` in this folder) to start the interactive backup tool.

## Prerequisites

| Tool | Install |
|------|---------|
| Python 3.8+ | https://www.python.org/downloads/ |
| Supabase CLI | `scoop install supabase` or `npm install -g supabase` |

## What it does

Uses [`supabase db dump`](https://supabase.com/docs/reference/cli/supabase-db-dump) to create a logical backup of your remote Supabase database.

## Interactive options

1. **Connection method**
   - `--linked` — uses a previously linked project (`supabase link --project-ref <ref>`)
   - `--db-url` — direct PostgreSQL connection string
   - Auto-link — enter a project ref and the tool runs `supabase link` for you

2. **Schema filter** — leave blank for all schemas, or specify e.g. `public,auth`

3. **Dump type**
   - Schema only (DDL — default)
   - Data only (`--data-only`)
   - Roles only (`--role-only`)
   - Full backup (all three, saved as separate files)

## Output

Backups are saved under `local/backups/db-dump/YYYY-MM-DD_HH-MM-SS/` at the repository root, which Git ignores (see `local/README.md`):

```
local/backups/db-dump/
  2026-05-25_14-30-00/
    schema.sql      ← table definitions, functions, policies …
    data.sql        ← row data (full backup only)
    roles.sql       ← cluster roles (full backup only)
```

## Notes

- The DB password for custom roles is **not** stored in schema dumps (Supabase security policy). Reset custom role passwords after restoring from a backup.
- Storage objects (files) are **not** included — only database metadata.
- For first-time use, link your project once: `supabase link --project-ref <your-ref>`. Run it in this folder: the CLI keeps the link in `tools/backup/supabase/`, which Git ignores.
