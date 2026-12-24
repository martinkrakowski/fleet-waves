/**
 * Runs one caller's work inside a single transaction that the work itself cannot end.
 *
 * `openStateDatabase` opens its own connection and never exposes it; `stateDatabaseOver`
 * applies the same rules over a connection the caller keeps, so a holder can act
 * underneath the wrapper. Work receives a narrow statements object, never the connection.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  openStateConnection,
  type OpenStateConnectionOptions,
  StateDatabaseRefusedError,
  stateDatabaseReasonOf,
  type StateDatabaseReason,
} from './open-state-connection.js';

type RunResult = ReturnType<StatementSync['run']>;

/** Only what one statement needs: no transaction control, no connection handle. */
export interface StateStatements {
  run(sql: string, ...values: unknown[]): RunResult;
  get(sql: string, ...values: unknown[]): unknown;
  all(sql: string, ...values: unknown[]): unknown[];
}

export interface StateDatabase {
  write<T>(work: (statements: StateStatements) => T): T;
  read<T>(work: (statements: StateStatements) => T): T;
  /** How many writes of this handle began their transaction, whether they were committed or not. */
  writeCount(): number;
  close(): void;
}

type Kind = 'read' | 'write';
type Mode = 'idle' | Kind | 'closed';

const WRITE_WORDS: ReadonlySet<string> = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE']);
const FIRST_WORD = /^\s*([A-Za-z]+)/;
const USER_VERSION_IN_WRITE = /^\s*PRAGMA\s+user_version\s*(?:=\s*\d+\s*)?$/i;
const USER_VERSION_IN_READ = /^\s*PRAGMA\s+user_version\s*$/i;
const DATA_VERSION_IN_READ = /^\s*PRAGMA\s+data_version\s*$/i;

function refused(
  reason: StateDatabaseReason,
  fileName: string,
  cause?: unknown,
): StateDatabaseRefusedError {
  const error = new StateDatabaseRefusedError(reason, fileName);
  if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
  return error;
}

function toRefusal(error: unknown, fileName: string): unknown {
  const reason = stateDatabaseReasonOf(error);
  return reason === null ? error : refused(reason, fileName);
}

/** True once SQLite, or a holder of the connection, has ended the transaction. */
function transactionEnded(connection: DatabaseSync): boolean {
  try {
    return !connection.isTransaction;
  } catch {
    // A connection that is no longer open cannot hold a transaction either.
    return true;
  }
}

function statementAllowed(kind: Kind, sql: string): boolean {
  const match = FIRST_WORD.exec(sql);
  if (match === null) return false;
  const word = match[1].toUpperCase();
  if (word === 'PRAGMA') {
    if (kind === 'write') return USER_VERSION_IN_WRITE.test(sql);
    return USER_VERSION_IN_READ.test(sql) || DATA_VERSION_IN_READ.test(sql);
  }
  if (kind === 'read') return word === 'SELECT';
  return WRITE_WORDS.has(word);
}

/** `prepare` silently ignores text after the first statement, so compare what it kept. */
function isSingleStatement(sql: string, statement: StatementSync): boolean {
  const source = (statement as { readonly sourceSQL?: unknown }).sourceSQL;
  if (typeof source !== 'string' || !sql.startsWith(source)) return false;
  return sql.slice(source.length).trim() === '';
}

function prepareSingle(connection: DatabaseSync, fileName: string, sql: string): StatementSync {
  const statement = connection.prepare(sql);
  if (!isSingleStatement(sql, statement)) {
    throw refused('statement-not-allowed', fileName);
  }
  return statement;
}

interface StatementScope {
  readonly statements: StateStatements;
  /** The error of the statement that ended the transaction, as `work` received it. */
  readonly endedBy: () => unknown;
  readonly end: () => void;
}

function makeStatements(connection: DatabaseSync, fileName: string, kind: Kind): StatementScope {
  let alive = true;
  let endedBy: unknown;

  const checkAllowed = (sql: string): void => {
    if (!alive) throw refused('transaction-ended', fileName);
    if (transactionEnded(connection)) throw refused('transaction-ended', fileName, endedBy);
    if (!statementAllowed(kind, sql)) throw refused('statement-not-allowed', fileName);
  };

  const execute = <T>(sql: string, step: (statement: StatementSync) => T): T => {
    checkAllowed(sql);
    try {
      return step(prepareSingle(connection, fileName, sql));
    } catch (error) {
      const failure = toRefusal(error, fileName);
      if (transactionEnded(connection)) endedBy = failure;
      throw failure;
    }
  };

  const statements: StateStatements = {
    run(sql: string, ...values: unknown[]): RunResult {
      return execute(sql, (statement) =>
        (statement.run as (...bound: unknown[]) => RunResult)(...values),
      );
    },
    get(sql: string, ...values: unknown[]): unknown {
      return execute(sql, (statement) =>
        (statement.get as (...bound: unknown[]) => unknown)(...values),
      );
    },
    all(sql: string, ...values: unknown[]): unknown[] {
      return execute(sql, (statement) =>
        (statement.all as (...bound: unknown[]) => unknown[])(...values),
      );
    },
  };

  return {
    statements,
    endedBy: () => endedBy,
    end: () => {
      alive = false;
    },
  };
}

function isThenable(value: unknown): boolean {
  if (value === null) return false;
  if (typeof value !== 'object' && typeof value !== 'function') return false;
  try {
    return typeof (value as { readonly then?: unknown }).then === 'function';
  } catch {
    return true;
  }
}

/** Watches a returned promise so its own rejection cannot end the process later. */
function settlePromise(value: unknown): void {
  // Resolving inside the executor turns a thenable that throws into a rejection as well.
  new Promise<unknown>((resolve) => {
    resolve(value);
  }).catch(() => {
    // The work is already refused; its rejection has nowhere left to go.
  });
}

/**
 * Wraps one opened connection with the transaction rules. The caller keeps the connection
 * and stays responsible for its lifetime when it passed it in itself.
 */
export function stateDatabaseOver(connection: DatabaseSync, fileName: string): StateDatabase {
  let mode: Mode = 'idle';
  let writes = 0;

  const markClosed = (): void => {
    mode = 'closed';
    try {
      connection.close();
    } catch {
      // A failed close must not replace the refusal already on its way out.
    }
  };

  /** Does nothing when SQLite already ended the transaction, so the connection stays usable. */
  const rollBack = (): void => {
    if (transactionEnded(connection)) return;
    try {
      connection.exec('ROLLBACK');
    } catch {
      markClosed();
    }
  };

  /**
   * Picks the error to throw for work that failed. Once the transaction has ended, a part
   * may have been saved, so only a refusal from this transaction's own statements stands.
   * The `cause` stays the error that ended the transaction; a different one is kept beside it.
   */
  const settleWorkError = (error: unknown, endedBy: unknown): unknown => {
    if (!transactionEnded(connection)) {
      rollBack();
      return error;
    }
    if (error instanceof StateDatabaseRefusedError) {
      if (error === endedBy) return error;
      if (error.reason === 'transaction-ended' && error.filePath === fileName) return error;
    }
    const refusal = refused('transaction-ended', fileName, endedBy ?? error);
    if (endedBy !== undefined && error !== endedBy) {
      (refusal as { laterError?: unknown }).laterError = error;
    }
    return refusal;
  };

  const commitWork = <T>(result: T, endedBy: unknown): T => {
    if (transactionEnded(connection)) throw refused('transaction-ended', fileName, endedBy);
    try {
      connection.exec('COMMIT');
    } catch (error) {
      const reason = stateDatabaseReasonOf(error);
      rollBack();
      throw reason === null ? error : refused(reason, fileName);
    }
    return result;
  };

  const runInside = <T>(kind: Kind, work: (statements: StateStatements) => T): T => {
    try {
      connection.exec(kind === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    } catch (error) {
      throw toRefusal(error, fileName);
    }
    try {
      return runBegun(kind, work);
    } finally {
      if (kind === 'write') writes += 1;
    }
  };

  /** The work and its commit, inside a transaction that has begun. */
  const runBegun = <T>(kind: Kind, work: (statements: StateStatements) => T): T => {
    const { statements, endedBy, end } = makeStatements(connection, fileName, kind);
    let result: T;
    try {
      result = work(statements);
    } catch (error) {
      end();
      throw settleWorkError(error, endedBy());
    }
    end();
    if (isThenable(result)) {
      settlePromise(result);
      throw settleWorkError(
        new TypeError('work must be synchronous and cannot return a promise'),
        endedBy(),
      );
    }
    return commitWork(result, endedBy());
  };

  const runTransaction = <T>(kind: Kind, work: (statements: StateStatements) => T): T => {
    if (mode === 'closed') throw refused('closed', fileName);
    if (mode !== 'idle') throw new Error(`a ${kind} cannot run inside a ${mode}`);
    mode = kind;
    try {
      return runInside(kind, work);
    } finally {
      if (mode === kind) mode = 'idle';
    }
  };

  return {
    write<T>(work: (statements: StateStatements) => T): T {
      return runTransaction('write', work);
    },
    read<T>(work: (statements: StateStatements) => T): T {
      return runTransaction('read', work);
    },
    writeCount(): number {
      return writes;
    },
    close(): void {
      if (mode === 'closed') return;
      if (mode !== 'idle') throw new Error('close cannot run inside a read or write');
      markClosed();
    },
  };
}

/** Opens one state database and returns the wrapper that owns the connection. */
export function openStateDatabase(options: OpenStateConnectionOptions): StateDatabase {
  return stateDatabaseOver(openStateConnection(options), options.filePath);
}
