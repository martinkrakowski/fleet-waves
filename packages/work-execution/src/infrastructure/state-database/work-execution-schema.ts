/**
 * Makes sure an open state database holds schema version 1 of the work-execution store.
 *
 * The schema is exactly the four objects declared here; a file that holds anything
 * else, or one of them with another definition, is refused and never repaired.
 * Version and objects are always checked together, in one transaction, so no
 * half-finished schema is ever completed or mistaken for a current one.
 */

import type { StateDatabase, StateStatements } from './state-database.js';

/** The named refusals of `ensureWorkExecutionSchema`. */
export type WorkExecutionSchemaReason =
  | 'schema-version-unknown'
  | 'schema-incomplete'
  | 'schema-differs';

/** Thrown when the schema check refuses; the message never carries text read from the file. */
export class StateSchemaRefusedError extends Error {
  readonly reason: WorkExecutionSchemaReason;

  constructor(reason: WorkExecutionSchemaReason, objectName?: string) {
    super(
      `Work-execution schema refused (${reason})` +
        (objectName === undefined ? '' : `: ${objectName}`),
    );
    this.name = 'StateSchemaRefusedError';
    this.reason = reason;
  }
}

/** One object of schema version 1: its fixed statement and where it belongs. */
export interface WorkExecutionSchemaObject {
  readonly name: string;
  readonly type: 'table' | 'index';
  /** The table the object belongs to; for a table, the table itself. */
  readonly table: string;
  /** The statement SQLite stores unchanged in `sqlite_schema.sql`, without a final `;`. */
  readonly sql: string;
}

/** The four objects of schema version 1, in the order they are created. */
export const WORK_EXECUTION_SCHEMA_OBJECTS: readonly WorkExecutionSchemaObject[] = [
  {
    name: 'store_state',
    type: 'table',
    table: 'store_state',
    sql: `CREATE TABLE store_state (
  store TEXT PRIMARY KEY NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shadow', 'database')),
  generation TEXT NOT NULL,
  changed_at TEXT NOT NULL
) STRICT`,
  },
  {
    name: 'attempt',
    type: 'table',
    table: 'attempt',
    sql: `CREATE TABLE attempt (
  id TEXT PRIMARY KEY NOT NULL,
  work_order_id TEXT NOT NULL,
  state TEXT,
  revision INTEGER NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  body TEXT NOT NULL
) STRICT`,
  },
  {
    name: 'attempt_work_order',
    type: 'index',
    table: 'attempt',
    sql: 'CREATE INDEX attempt_work_order ON attempt (work_order_id)',
  },
  {
    name: 'attempt_updated_at',
    type: 'index',
    table: 'attempt',
    sql: 'CREATE INDEX attempt_updated_at ON attempt (updated_at)',
  },
];

const EXPECTED_BY_NAME: ReadonlyMap<string, WorkExecutionSchemaObject> = new Map(
  WORK_EXECUTION_SCHEMA_OBJECTS.map((object) => [object.name, object]),
);

const SCHEMA_VERSION_1 = 1;

const SCHEMA_ROWS_SQL =
  'SELECT substr(type, 1, 4001) AS type, substr(name, 1, 4001) AS name, ' +
  'substr(tbl_name, 1, 4001) AS tbl_name, substr(sql, 1, 4001) AS sql FROM sqlite_schema ' +
  "WHERE substr(name, 1, 7) <> 'sqlite_' LIMIT 5";
const READ_USER_VERSION_SQL = 'PRAGMA user_version';
const WRITE_USER_VERSION_SQL = 'PRAGMA user_version = 1';

interface SchemaRow {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly tbl_name?: unknown;
  readonly sql?: unknown;
}

function refuse(reason: WorkExecutionSchemaReason, objectName?: string): StateSchemaRefusedError {
  return new StateSchemaRefusedError(reason, objectName);
}

/** `PRAGMA user_version` answers one row; anything but the integer 0 or 1 is unknown. */
function userVersionOf(answer: unknown): number {
  if (answer === null || typeof answer !== 'object') throw refuse('schema-version-unknown');
  const version = (answer as { user_version?: unknown }).user_version;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw refuse('schema-version-unknown');
  }
  if (version < 0 || version > SCHEMA_VERSION_1) throw refuse('schema-version-unknown');
  return version;
}

function schemaRowOf(row: unknown): SchemaRow | null {
  if (row === null || typeof row !== 'object') return null;
  return row as SchemaRow;
}

/**
 * Judges the version together with the objects read beside it. Version 0 over an empty
 * database asks the caller to create the schema; every other answer is `current` or a refusal.
 */
function judgeSchema(version: number, rows: readonly unknown[]): 'current' | 'empty' {
  if (version === 0) {
    if (rows.length !== 0) throw refuse('schema-incomplete');
    return 'empty';
  }
  const found = new Map<string, SchemaRow>();
  for (const row of rows) {
    const record = schemaRowOf(row);
    const name = record?.name;
    if (typeof name !== 'string' || !EXPECTED_BY_NAME.has(name) || found.has(name)) {
      throw refuse('schema-differs');
    }
    found.set(name, record as SchemaRow);
  }
  for (const expected of WORK_EXECUTION_SCHEMA_OBJECTS) {
    const row = found.get(expected.name);
    if (row === undefined) throw refuse('schema-incomplete', expected.name);
    if (row.type !== expected.type || row.tbl_name !== expected.table || row.sql !== expected.sql) {
      throw refuse('schema-differs', expected.name);
    }
  }
  return 'current';
}

/** Reads the version and the objects once, inside the caller's transaction. */
function inspectSchema(statements: StateStatements): 'current' | 'empty' {
  const version = userVersionOf(statements.get(READ_USER_VERSION_SQL));
  return judgeSchema(version, statements.all(SCHEMA_ROWS_SQL));
}

export interface WorkExecutionSchemaStatus {
  readonly status: 'created' | 'current';
  readonly version: typeof SCHEMA_VERSION_1;
}

/**
 * Makes sure the database holds schema version 1. Returns `current` when it already did
 * and `created` when this call created it; throws `StateSchemaRefusedError` otherwise and
 * leaves the file as it was.
 */
export function ensureWorkExecutionSchema(database: StateDatabase): WorkExecutionSchemaStatus {
  if (database.read(inspectSchema) === 'current') return { status: 'current', version: 1 };
  return database.write((statements) => {
    if (inspectSchema(statements) === 'current') return { status: 'current', version: 1 };
    for (const object of WORK_EXECUTION_SCHEMA_OBJECTS) statements.run(object.sql);
    statements.run(WRITE_USER_VERSION_SQL);
    if (inspectSchema(statements) !== 'current') throw refuse('schema-differs');
    return { status: 'created', version: 1 };
  });
}
