/**
 * What a database's public schema holds, as text lines that can be compared: tables and columns,
 * constraints, indexes, triggers, functions, views, policies, row level security, the privileges of every
 * role and the default privileges. Column order is left out: an upgraded table has its new columns last.
 */
const QUERIES = {
  column: `
    SELECT c.relname || '.' || a.attname AS name,
      concat_ws(' ', format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'not null' END,
        'default ' || pg_get_expr(d.adbin, d.adrelid), nullif(a.attidentity::text, ''), nullif(a.attgenerated::text, '')) AS definition
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
  relation: `
    SELECT c.relname AS name, concat_ws(' ', c.relkind::text, 'rls=' || c.relrowsecurity, 'force=' || c.relforcerowsecurity,
      array_to_string(c.reloptions, ',')) AS definition
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
  constraint: `
    SELECT conrelid::regclass || ' ' || conname AS name, pg_get_constraintdef(oid) || ' validated=' || convalidated AS definition
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'`,
  index: `
    SELECT i.indexrelid::regclass::text AS name, pg_get_indexdef(i.indexrelid) || ' valid=' || i.indisvalid AS definition
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace = 'public'::regnamespace`,
  trigger: `
    SELECT t.tgrelid::regclass || ' ' || t.tgname AS name, pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text AS definition
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal`,
  function: `
    SELECT p.oid::regprocedure::text AS name, replace(pg_get_functiondef(p.oid), E'\\r', '') AS definition
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p')`,
  view: `
    SELECT viewname AS name, definition FROM pg_views WHERE schemaname = 'public'`,
  type: `
    SELECT t.typname || '.' || e.enumlabel AS name, e.enumsortorder::text AS definition
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typnamespace = 'public'::regnamespace`,
  policy: `
    SELECT tablename || ' ' || policyname AS name,
      concat_ws(' ', permissive, cmd, roles::text, 'using', qual, 'check', with_check) AS definition
    FROM pg_policies WHERE schemaname = 'public'`,
  'relation privilege': `
    SELECT c.relname || ' ' || coalesce(nullif(acl.grantee, 0)::regrole::text, 'PUBLIC') AS name,
      string_agg(acl.privilege_type, ',' ORDER BY acl.privilege_type) AS definition
    FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) AS acl
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    GROUP BY 1`,
  'column privilege': `
    SELECT c.relname || '.' || a.attname || ' ' || coalesce(nullif(acl.grantee, 0)::regrole::text, 'PUBLIC') AS name,
      string_agg(acl.privilege_type, ',' ORDER BY acl.privilege_type) AS definition
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped, aclexplode(a.attacl) AS acl
    WHERE c.relnamespace = 'public'::regnamespace GROUP BY 1`,
  'function privilege': `
    SELECT p.oid::regprocedure || ' ' || coalesce(nullif(acl.grantee, 0)::regrole::text, 'PUBLIC') AS name,
      string_agg(acl.privilege_type, ',' ORDER BY acl.privilege_type) AS definition
    FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
    WHERE p.pronamespace = 'public'::regnamespace GROUP BY 1`,
  'default privilege': `
    SELECT concat_ws(' ', d.defaclrole::regrole, coalesce(n.nspname, 'any schema'), d.defaclobjtype::text,
        coalesce(nullif(acl.grantee, 0)::regrole::text, 'PUBLIC')) AS name,
      string_agg(acl.privilege_type, ',' ORDER BY acl.privilege_type) AS definition
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) AS acl
    WHERE n.nspname IS NULL OR n.nspname = 'public' GROUP BY 1`,
};

/** A Map from "kind name" to its definition. */
export async function readSchemaCatalog(client) {
  const catalog = new Map();
  for (const [kind, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql);
    for (const row of rows) catalog.set(`${kind} ${row.name}`, row.definition);
  }
  return catalog;
}

/** The differences as readable lines; empty when the two schemas are the same. */
export function compareSchemaCatalogs(actual, expected) {
  const lines = [];
  for (const [name, definition] of expected) {
    if (!actual.has(name)) lines.push(`missing: ${name}: ${definition}`);
    else if (actual.get(name) !== definition) lines.push(`different: ${name}\n    is:        ${actual.get(name)}\n    should be: ${definition}`);
  }
  for (const [name, definition] of actual) {
    if (!expected.has(name)) lines.push(`left over: ${name}: ${definition}`);
  }
  return lines.sort();
}
