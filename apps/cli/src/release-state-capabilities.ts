/**
 * Names what a build can read out of a state directory. A release carries
 * `apps/cli/state-capabilities.json` beside its CLI; `readsMovedAttempts` says
 * whether that build can read a moved attempt store of a given schema version.
 *
 * The file is parsed text from disk, so it can hold no accessor and no trap:
 * the decoder here is small, closed and throws nothing. Every refusal is the
 * typed result `false`, never a thrown named error and never an echo of input.
 *
 * The build directory may itself be reached through a link; its real path is
 * resolved once. Below it no link is accepted: after the open, the folder must
 * resolve to exactly `<real build directory>/apps/cli` and the file at that path
 * must be the one that is open. The size is taken from the open handle and the
 * bounded read uses the same handle, so a path changed later does not matter,
 * and a file over the limit is refused without being read.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

import { checkJsonDuplicateKeys } from '@fleet/evidence-and-acceptance';

/** The most bytes of the capability file to read; more is refused before parsing. */
const MAX_BYTES = 4096;
/** The exact key a database store is declared for and its exact version. */
const DATABASE_STORES_KEY = 'databaseStores';
const SCHEMA_KEY = 'schema';
const WORK_EXECUTION_KEY = 'work-execution.db';
const TOP_KEYS = new Set(['version', DATABASE_STORES_KEY, SCHEMA_KEY]);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** The tracked file's shape: exactly these three keys, version 1. */
interface StateCapabilities {
  readonly version: 1;
  readonly databaseStores: readonly string[];
  readonly schema: Readonly<Record<string, number>>;
}

const CAPABILITIES_FILE_NAME = 'state-capabilities.json';

/** A schema version is a safe integer from 1 up, in the file and as the argument. */
const isSchemaVersion = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** True for a plain record holding exactly the wanted keys and no reserved one. */
function isRecordWithKeys(value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const own = new Set(Object.getOwnPropertyNames(record));
  if (own.size !== keys.size) return false;
  for (const key of own) {
    if (!keys.has(key) || RESERVED_KEYS.has(key)) return false;
  }
  return true;
}

/** The bytes as text, or `null` for invalid UTF-8. A byte order mark stays in the text, where the parse refuses it. */
function decodeText(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Decodes the file's bytes or returns `null` for every unreadable or unknown shape. */
function decodeCapabilities(bytes: Buffer): StateCapabilities | null {
  const text = decodeText(bytes);
  if (text === null) return null;
  // `JSON.parse` keeps the last value of a repeated key, so a repeat is refused before it.
  if (!checkJsonDuplicateKeys(text, MAX_BYTES).ok) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecordWithKeys(parsed, TOP_KEYS)) return null;
  if (parsed.version !== 1) return null;
  const stores = parsed[DATABASE_STORES_KEY];
  if (!Array.isArray(stores) || stores.some((entry) => typeof entry !== 'string')) return null;
  const schema = parsed[SCHEMA_KEY];
  if (!isRecordWithKeys(schema, new Set([WORK_EXECUTION_KEY]))) return null;
  const workExecution = schema[WORK_EXECUTION_KEY];
  if (!isSchemaVersion(workExecution)) return null;
  return { version: 1, databaseStores: stores as readonly string[], schema: { [WORK_EXECUTION_KEY]: workExecution } };
}

/**
 * Reads at most `MAX_BYTES + 1` bytes from an open handle. The extra byte
 * tells a file at the limit from one over it, and a file that grows while it
 * is read is refused instead of being read whole.
 */
function readBounded(fd: number): Buffer {
  const buffer = Buffer.alloc(MAX_BYTES + 1);
  let length = 0;
  let count: number;
  do {
    count = readSync(fd, buffer, length, buffer.length - length, null);
    length += count;
  } while (count > 0 && length < buffer.length);
  return buffer.subarray(0, length);
}

/** True when `folder` holds no link and the file at `filePath` is the one open as `opened`. */
function isOpenedInPlace(folder: string, filePath: string, opened: { dev: bigint; ino: bigint }): boolean {
  if (realpathSync(folder) !== folder) return false;
  const found = lstatSync(filePath, { bigint: true });
  return found.dev === opened.dev && found.ino === opened.ino;
}

/**
 * Opens the capability file of a build and reads it within the byte limit.
 * Returns null for a file that is missing, reached through a link below the
 * build directory, not a regular file, over the limit or unreadable.
 */
function readCapabilityBytes(buildDir: string): Buffer | null {
  let fd: number | undefined;
  try {
    const folder = path.join(realpathSync(buildDir), 'apps', 'cli');
    const filePath = path.join(folder, CAPABILITIES_FILE_NAME);
    // O_NOFOLLOW refuses a link at the last component; O_NONBLOCK keeps a pipe
    // from holding the open until a writer arrives.
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || stats.size > MAX_BYTES) return null;
    if (!isOpenedInPlace(folder, filePath, stats)) return null;
    const bytes = readBounded(fd);
    return bytes.length > MAX_BYTES ? null : bytes;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeQuietly(fd);
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // the handle is gone either way
  }
}

/**
 * True only when `schemaVersion` is a safe integer from 1 up and the build at
 * `buildDir` carries a capability file that names `attempts` among its database
 * stores and a `work-execution.db` schema of at least that version. Every other
 * answer is `false`.
 */
export function readsMovedAttempts(buildDir: string, schemaVersion: number): boolean {
  if (!isSchemaVersion(schemaVersion)) return false;
  const bytes = readCapabilityBytes(buildDir);
  if (bytes === null) return false;
  const capabilities = decodeCapabilities(bytes);
  if (capabilities === null) return false;
  if (!capabilities.databaseStores.includes('attempts')) return false;
  const version = capabilities.schema[WORK_EXECUTION_KEY]!;
  return version >= schemaVersion;
}
