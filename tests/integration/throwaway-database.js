/**
 * A database of its own for tests that run migrations, created on the local Supabase Postgres server
 * and dropped at the end. The shared `postgres` database is only used to create and drop it.
 *
 * DB_URL (or the local stack's default address) names the server; anything but this machine is refused.
 */
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import pg from 'pg';

const DEFAULT_LOCAL_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const NAME_PREFIX = 'reinex_migration_test_';

// What a Supabase project has before the Reinex schema: the auth schema's parts the schema uses, the
// extensions schema, and the default privileges of public. The roles exist on the whole server.
const SUPABASE_BASE = `
  CREATE SCHEMA extensions;
  GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
  CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
  CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions;
  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb, raw_app_meta_data jsonb,
    created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz
  );
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
    $$ SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$ SELECT (auth.jwt() ->> 'sub')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
    $$ SELECT auth.jwt() ->> 'role' $$;
  CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS
    $$ SELECT auth.jwt() ->> 'email' $$;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`;

function serverUrl() {
  const url = new URL(process.env.DB_URL || DEFAULT_LOCAL_URL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('These tests run only against a database server on this machine.');
  }
  return url;
}

async function onServer(work) {
  const client = new pg.Client({ connectionString: serverUrl().toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Runs work({ url, connect }) with a new empty database; connect() returns an open client. */
export async function withThrowawayDatabase(work) {
  const name = `${NAME_PREFIX}${Date.now()}_${randomBytes(4).toString('hex')}`;
  const url = serverUrl();
  url.pathname = `/${name}`;
  const clients = [];
  const connect = async () => {
    const client = new pg.Client({ connectionString: url.toString() });
    // Dropping the database ends a connection that a failed test left open.
    client.on('error', () => {});
    await client.connect();
    clients.push(client);
    return client;
  };
  await onServer((server) => server.query(`CREATE DATABASE ${name} TEMPLATE template0`));
  try {
    const base = await connect();
    await base.query(SUPABASE_BASE);
    return await work({ url: url.toString(), connect });
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
    await onServer((server) => server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  }
}
