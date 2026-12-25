// What the browser roles may do with the tables of schema public.
//
// The rule (docs/project-rules/00-core-rules.md, "Browser access to the database"): the browser reads and
// writes data only through the API. The API works with the service role. The roles a browser request can
// have (anon, authenticated) and app_user hold no privilege on any table, view or sequence of schema
// public, except the entries below, and each entry has a policy of its own. A new table needs nothing
// here: it starts closed (the default privileges at the top of database/setup-sql.js), and the snapshot's
// "Browser role access" section closes everything again on every run.
//
// `npm run lint:sql` (SQL005, SQL006), tests/table-privileges.test.js and
// tests/integration/browser-access.test.js check the snapshot, the browser code and a live database
// against this list. The functions a browser may call are in database/function-privileges.js.

export const BROWSER_ROLES = Object.freeze(['anon', 'authenticated', 'app_user']);

export const BROWSER_TABLE_GRANTS = Object.freeze([
  {
    table: 'profiles',
    role: 'authenticated',
    privileges: ['SELECT'],
    policy: 'profiles_select',
    reason: 'src/admin/authProvider.js reads is_system_admin of the signed-in user, own row only (id = auth.uid()).',
  },
]);

export const BROWSER_ACCESS_SECTION_MARKER = '-- Browser role access\n';

/** The default privileges the snapshot sets, so that a new object starts closed to the browser roles. */
export const DEFAULT_PRIVILEGE_STATEMENTS = Object.freeze([
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, app_user;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, app_user;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, app_user;',
  'ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;',
  'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;',
]);

const unquoted = (name) => name.replace(/"/g, '');
const normalized = (statement) => statement.replace(/\s+/g, ' ').trim();
const BROWSER_GRANTEES = new Set(['public', ...BROWSER_ROLES]);

/**
 * Checks the snapshot text against the rule at the top of this file. `functionGrants` is
 * FUNCTION_EXECUTE_GRANTS. Returns `{ grants, policies, structure }`, each a list of problems.
 */
export function checkBrowserAccess(sqlText, { tableGrants = BROWSER_TABLE_GRANTS, functionGrants = [] } = {}) {
  const text = String(sqlText || '').replace(/\r\n/g, '\n');
  const code = text.replace(/--[^\n]*/g, (comment) => ' '.repeat(comment.length));
  const problems = { grants: [], policies: [], structure: [] };

  const allowed = new Set([
    ...tableGrants.map((grant) => `GRANT ${grant.privileges.join(', ')} ON TABLE public.${grant.table} TO ${grant.role};`),
    ...functionGrants.map((entry) => `GRANT EXECUTE ON FUNCTION ${entry.signature} TO ${entry.grants.join(', ')};`),
  ]);
  for (const [raw, grantees] of code.matchAll(/^[ \t]*GRANT\s[^;']*?\sTO\s+([^;']+);/gim)) {
    const statement = normalized(raw);
    const reachesBrowser = grantees.split(',').some((role) => BROWSER_GRANTEES.has(unquoted(role.trim()).toLowerCase()));
    if (reachesBrowser && !allowed.has(statement)) {
      problems.grants.push(`"${statement}" opens the database to a browser role. The browser goes through the API; an exception needs an entry in database/table-privileges.js or database/function-privileges.js.`);
    }
  }

  const allowedPolicies = new Set(tableGrants.map((grant) => `${grant.policy} ${grant.table}`));
  for (const [, policy, table] of code.matchAll(/CREATE\s+POLICY\s+("?[\w %]+"?)\s+ON\s+(?:public\.)?("?[\w%]+"?)/gi)) {
    if (!allowedPolicies.has(`${unquoted(policy)} ${unquoted(table)}`)) {
      problems.policies.push(`Policy ${policy} on ${table} is not listed in database/table-privileges.js. Tables have RLS enabled and no policy.`);
    }
  }

  for (const statement of DEFAULT_PRIVILEGE_STATEMENTS) {
    const at = code.indexOf(statement);
    if (at === -1 || at > code.search(/CREATE TABLE/i)) {
      problems.structure.push(`Missing before the first table: ${statement}`);
    }
  }
  const sectionAt = text.indexOf(BROWSER_ACCESS_SECTION_MARKER);
  const lastCreate = [...code.matchAll(/^[ \t]*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|MATERIALIZED|SEQUENCE|FUNCTION|PROCEDURE)\b/gim)].at(-1)?.index ?? -1;
  if (sectionAt === -1) {
    problems.structure.push('The section "Browser role access" is missing.');
  } else if (lastCreate > sectionAt) {
    problems.structure.push('The section "Browser role access" must come after every table, view and function.');
  }
  return problems;
}
