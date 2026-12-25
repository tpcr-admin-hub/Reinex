/* eslint-env node */
/**
 * A Supabase client stand-in for code that reads whole tables: it answers `select` with `eq`, `gt`,
 * `order` and `limit`, and never returns more than `maxRows` rows, as PostgREST does.
 *
 * @param {Record<string, object[]>} tables - rows by table name
 * @param {{ maxRows?: number, failing?: string[], countOf?: (table: string, count: number) => number, liveTables?: string[] }} [options]
 */
export function pagedTablesClient(tables, { maxRows = 1000, failing = [], countOf = (_table, count) => count, liveTables } = {}) {
  return {
    rpc: async () => ({ data: (liveTables ?? Object.keys(tables)).map((table_name) => ({ table_name })), error: null }),
    from: (table) => ({
      select(_columns, { count } = {}) {
        const filters = [];
        let orderBy = null;
        let limit = Infinity;
        const query = {
          eq(column, value) { filters.push((row) => row[column] === value); return query; },
          gt(column, value) { filters.push((row) => row[column] > value); return query; },
          order(column) { orderBy = column; return query; },
          limit(size) { limit = size; return query; },
          then(resolve, reject) {
            const answer = () => {
              if (failing.includes(table)) return { data: null, count: null, error: { message: `${table} is broken` } };
              const rows = (tables[table] ?? []).filter((row) => filters.every((matches) => matches(row)));
              if (orderBy) rows.sort((a, b) => (a[orderBy] < b[orderBy] ? -1 : 1));
              return {
                data: rows.slice(0, Math.min(limit, maxRows)),
                count: count ? countOf(table, rows.length) : null,
                error: null,
              };
            };
            return Promise.resolve().then(answer).then(resolve, reject);
          },
        };
        return query;
      },
    }),
  };
}

/** Rows with fixed-width ids, so their text order is their number order; stored in reverse. */
export function numberedRows(count, orgId, primaryKey = 'id') {
  return Array.from({ length: count }, (_, index) => (
    { [primaryKey]: `row-${String(index).padStart(6, '0')}`, org_id: orgId }
  )).reverse();
}
