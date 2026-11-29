/**
 * The PostgreSQL execution journal DDL statements, as a frozen constant of SQL
 * text only: no `node:*` import, no clock, no I/O, no database driver, no
 * network, no console. No untrusted input is read, so no snapshot guard or cost
 * bound is needed beyond the constant's own fixed size.
 *
 * NOTE: row-level-security (RLS) policy is NOT in this unit; it is deferred to
 * a later unit.
 */

/**
 * The ordered DDL statements that create the append-only execution journal and
 * its immutability triggers. Each statement is trimmed, LF-only and
 * semicolon-terminated.
 *
 * `BEFORE UPDATE OR DELETE` does not stop `TRUNCATE`, and `BEFORE TRUNCATE`
 * requires `FOR EACH STATEMENT`, so the two triggers are separate statements.
 * No `UPDATE` or `DELETE` `GRANT` is included.
 */
export const EXECUTION_JOURNAL_DDL_STATEMENTS: readonly string[] = Object.freeze([
  `CREATE TABLE execution_journal (
  org_id text NOT NULL,
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('intent', 'result')),
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  UNIQUE (org_id, key, kind)
);`,
  `CREATE OR REPLACE FUNCTION execution_journal_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'execution journal is append-only: % on % is refused', TG_OP, TG_TABLE_NAME;
END;
$$;`,
  `CREATE TRIGGER execution_journal_reject_update_delete
BEFORE UPDATE OR DELETE ON execution_journal
FOR EACH ROW
EXECUTE FUNCTION execution_journal_reject_mutation();`,
  `CREATE TRIGGER execution_journal_reject_truncate
BEFORE TRUNCATE ON execution_journal
FOR EACH STATEMENT
EXECUTE FUNCTION execution_journal_reject_mutation();`,
]);
