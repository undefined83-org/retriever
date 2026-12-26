import type { Pool } from 'pg';

/**
 * Foreign keys in our schema with no usable leading index on a referencing column
 * (safe-migrations rule 14, retriever#30). Without one, deleting or re-keying a parent row
 * scans the whole child table. A partial index counts only when its predicate is
 * `<col> IS NOT NULL`; Postgres cannot use a business-filtered one for these checks.
 * Only the current schema is checked: pg-boss owns its own schema.
 */
export async function unindexedForeignKeys(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query(String.raw`
    SELECT c.conrelid::regclass AS child_table, c.conname AS constraint_name, c.confrelid::regclass AS parent_table
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f'
      AND n.nspname = current_schema()
      AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = c.conrelid
          AND i.indisvalid AND i.indisready
          AND i.indkey[0] = ANY(c.conkey)
          AND (
            i.indpred IS NULL
            OR pg_get_expr(i.indpred, i.indrelid) ~* ('^\(?"?' || a.attname || '"? IS NOT NULL\)?$')
          )
      )
    ORDER BY parent_table, child_table, constraint_name`);
  return rows.map((r) => `${r.parent_table} <- ${r.child_table} (${r.constraint_name})`);
}
