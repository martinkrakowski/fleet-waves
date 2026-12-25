/**
 * While the attempt store is in shadow, `attempts.json` stays the truth and each
 * saved record is also written to the state database. Nothing here fails a save:
 * every failure comes back as a result and is noted by its reason code only.
 *
 * Nothing here creates a database or a schema, and no row is deleted.
 */

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, writeSync, type Stats } from 'node:fs';
import * as path from 'node:path';

import type { AttemptRecord } from '../../domain/execution-records.js';
import { StateDatabaseRefusedError } from './open-state-connection.js';
import { writeAttemptRow } from './sqlite-attempt-rows.js';
import { openStateDatabase, type StateDatabase } from './state-database.js';
import { STATE_DATABASE_FILE_NAME } from './store-marker.js';
import { ensureWorkExecutionSchema, StateSchemaRefusedError } from './work-execution-schema.js';

export const SHADOW_ERROR_FILE_NAME = 'attempts-shadow-errors.jsonl';

/** No line is appended to an error file of this size or larger. */
export const SHADOW_ERROR_FILE_MAX_BYTES = 1024 * 1024;

/** How long a held database lock is waited for; the caller holds the lock of the JSON file meanwhile. */
const BUSY_TIMEOUT_MS = 250;

const SELECT_MODE = 'SELECT substr(mode, 1, 16) AS mode FROM store_state WHERE store = ?';

export type AttemptShadowResult =
  | { readonly kind: 'written' }
  | { readonly kind: 'inactive' }
  | { readonly kind: 'failed'; readonly reason: string };

const INACTIVE: AttemptShadowResult = { kind: 'inactive' };

interface KeptHandle {
  readonly identity: string;
  readonly handle: StateDatabase;
}

/** One handle per database path, kept for as long as the path names the same file. */
const HANDLES = new Map<string, KeptHandle>();

/** The database file's status without following a link, or `undefined` when there is none. */
function statusOf(filePath: string): Stats | undefined {
  return lstatSync(filePath, { throwIfNoEntry: false });
}

function userVersionOf(handle: StateDatabase): unknown {
  const answer = handle.read((statements) => statements.get('PRAGMA user_version'));
  return (answer as { user_version?: unknown } | undefined)?.user_version;
}

/** Opens a database that already holds the schema, or `null` when it holds none yet. */
function openWithSchema(filePath: string): StateDatabase | null {
  const handle = openStateDatabase({ filePath, create: false, busyTimeoutMs: BUSY_TIMEOUT_MS });
  let keep = false;
  try {
    // Version 0 is left alone: `ensureWorkExecutionSchema` would create the tables.
    if (userVersionOf(handle) === 0) return null;
    ensureWorkExecutionSchema(handle);
    keep = true;
    return handle;
  } finally {
    if (!keep) handle.close();
  }
}

function handleFor(filePath: string, status: Stats): StateDatabase | null {
  const identity = `${status.dev}:${status.ino}`;
  const kept = HANDLES.get(filePath);
  if (kept?.identity === identity) return kept.handle;
  HANDLES.delete(filePath);
  kept?.handle.close();
  const handle = openWithSchema(filePath);
  if (handle !== null) HANDLES.set(filePath, { identity, handle });
  return handle;
}

/** The mode is read in the transaction that writes the row, so a mode changed meanwhile writes nothing. */
function writeWhileShadow(handle: StateDatabase, record: AttemptRecord): AttemptShadowResult {
  return handle.write((statements) => {
    const row = statements.get(SELECT_MODE, 'attempts') as { mode?: unknown } | undefined;
    if (row?.mode !== 'shadow') return INACTIVE;
    writeAttemptRow(statements, record);
    return { kind: 'written' };
  });
}

function writeRow(filePath: string, record: AttemptRecord): AttemptShadowResult {
  const status = statusOf(filePath);
  // An empty file holds no row, and opening it would write to it.
  if (status === undefined || (status.isFile() && status.size === 0)) return INACTIVE;
  const handle = handleFor(filePath, status);
  return handle === null ? INACTIVE : writeWhileShadow(handle, record);
}

/** The code of a named refusal; never a message, which could carry SQL or a path. */
function reasonCodeOf(error: unknown): string {
  const named = error instanceof StateDatabaseRefusedError || error instanceof StateSchemaRefusedError;
  return named ? error.reason : 'unknown';
}

/** Appends one line to a regular file below the size limit; a failure to append is ignored. */
function noteFailure(stateDir: string, attemptId: string, reason: string): void {
  const line = `${JSON.stringify({ time: new Date().toISOString(), attemptId, reason })}\n`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT;
  try {
    const fd = openSync(
      path.join(stateDir, SHADOW_ERROR_FILE_NAME),
      flags | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      0o600,
    );
    try {
      const status = fstatSync(fd);
      if (status.isFile() && status.size < SHADOW_ERROR_FILE_MAX_BYTES) writeSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The save has succeeded; a lost line must not change that.
  }
}

/** Writes one normalised record to the database when its row says shadow. Never throws. */
export function writeAttemptShadow(stateDir: string, record: AttemptRecord): AttemptShadowResult {
  try {
    return writeRow(path.resolve(stateDir, STATE_DATABASE_FILE_NAME), record);
  } catch (error) {
    const reason = reasonCodeOf(error);
    noteFailure(stateDir, record.id, reason);
    return { kind: 'failed', reason };
  }
}
