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
  close(): void;
}

type Kind = 'read' | 'write';
type Mode = 'idle' | Kind | 'closed';

const WRITE_WORDS: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE'];
const FIRST_WORD = /^\s*([A-Za-z]+)/;
const USER_VERSION_IN_WRITE = /^\s*PRAGMA\s+user_version\s*(?:=\s*\d+\s*)?$/i;
const USER_VERSION_IN_READ = /^\s*PRAGMA\s+user_version\s*$/i;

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

/**
 * Detects a transaction SQLite has ended on its own: `BEGIN` only succeeds when none is
 * open. The probe transaction it briefly starts is empty, so undoing it saves nothing.
 */
function transactionEnded(connection: DatabaseSync): boolean {
  try {
    connection.exec('BEGIN');
  } catch {
    return false;
  }
  try {
    connection.exec('ROLLBACK');
  } catch {
    // The probe wrote nothing; a failed undo leaves nothing behind either.
  }
  return true;
}

function statementAllowed(kind: Kind, sql: string): boolean {
  const match = FIRST_WORD.exec(sql);
  if (match === null) return false;
  const word = match[1].toUpperCase();
  if (word === 'PRAGMA') {
    return kind === 'write' ? USER_VERSION_IN_WRITE.test(sql) : USER_VERSION_IN_READ.test(sql);
  }
  if (kind === 'read') return word === 'SELECT';
  return WRITE_WORDS.includes(word);
}

/** `prepare` silently ignores text after the first statement, so compare what it kept. */
function isSingleStatement(sql: string, statement: StatementSync): boolean {
  const source = (statement as { readonly sourceSQL?: unknown }).sourceSQL;
  if (typeof source !== 'string' || !sql.startsWith(source)) return false;
  return sql.slice(source.length).trim() === '';
}

function prepareSingle(connection: DatabaseSync, fileName: string, sql: string): StatementSync {
  let statement: StatementSync;
  try {
    statement = connection.prepare(sql);
  } catch (error) {
    throw toRefusal(error, fileName);
  }
  if (!isSingleStatement(sql, statement)) {
    throw refused('statement-not-allowed', fileName);
  }
  return statement;
}

function makeStatements(connection: DatabaseSync, fileName: string, kind: Kind): {
  readonly statements: StateStatements;
  readonly end: () => void;
} {
  let alive = true;

  const gate = (sql: string): StatementSync => {
    if (!alive) throw refused('transaction-ended', fileName);
    if (transactionEnded(connection)) throw refused('transaction-ended', fileName);
    if (!statementAllowed(kind, sql)) throw refused('statement-not-allowed', fileName);
    return prepareSingle(connection, fileName, sql);
  };

  const statements: StateStatements = {
    run(sql: string, ...values: unknown[]): RunResult {
      const statement = gate(sql);
      try {
        return (statement.run as (...bound: unknown[]) => RunResult)(...values);
      } catch (error) {
        throw toRefusal(error, fileName);
      }
    },
    get(sql: string, ...values: unknown[]): unknown {
      const statement = gate(sql);
      try {
        return (statement.get as (...bound: unknown[]) => unknown)(...values);
      } catch (error) {
        throw toRefusal(error, fileName);
      }
    },
    all(sql: string, ...values: unknown[]): unknown[] {
      const statement = gate(sql);
      try {
        return (statement.all as (...bound: unknown[]) => unknown[])(...values);
      } catch (error) {
        throw toRefusal(error, fileName);
      }
    },
  };

  return { statements, end: () => { alive = false; } };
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
  try {
    Promise.resolve(value).catch(() => {
      // The work is already refused; its rejection has nowhere left to go.
    });
  } catch {
    // A thenable that breaks while being watched is still only a refusal.
  }
}

/**
 * Wraps one opened connection with the transaction rules. The caller keeps the connection
 * and stays responsible for its lifetime when it passed it in itself.
 */
export function stateDatabaseOver(connection: DatabaseSync, fileName: string): StateDatabase {
  let mode: Mode = 'idle';

  const markClosed = (): void => {
    mode = 'closed';
    try {
      connection.close();
    } catch {
      // A failed close must not replace the refusal already on its way out.
    }
  };

  const rollBack = (): void => {
    try {
      connection.exec('ROLLBACK');
    } catch {
      markClosed();
    }
  };

  const settleWorkError = (error: unknown): unknown => {
    if (error instanceof StateDatabaseRefusedError) {
      if (!transactionEnded(connection)) rollBack();
      return error;
    }
    if (transactionEnded(connection)) return refused('transaction-ended', fileName, error);
    rollBack();
    return error;
  };

  const commitWork = <T>(result: T): T => {
    if (transactionEnded(connection)) throw refused('transaction-ended', fileName);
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
    const { statements, end } = makeStatements(connection, fileName, kind);
    let result: T;
    try {
      result = work(statements);
    } catch (error) {
      end();
      throw settleWorkError(error);
    }
    end();
    if (isThenable(result)) {
      settlePromise(result);
      rollBack();
      throw new TypeError('work must be synchronous and cannot return a promise');
    }
    return commitWork(result);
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
