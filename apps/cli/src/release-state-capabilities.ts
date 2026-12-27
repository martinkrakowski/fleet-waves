/**
 * Names what a build can read out of a state directory. A release carries
 * `apps/cli/state-capabilities.json` beside its CLI; `readsMovedAttempts` says
 * whether that build can read a moved attempt store of a given schema version.
 *
 * The file is parsed text from disk, so it can hold no accessor and no trap:
 * the decoder here is small, closed and throws nothing. Every refusal is the
 * typed result `false`, never a thrown named error and never an echo of input.
 */

import { lstatSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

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

const capabilitiesPath = (buildDir: string): string =>
  path.join(buildDir, 'apps', 'cli', 'state-capabilities.json');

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

/** Decodes the file's bytes or returns `null` for every unreadable or unknown shape. */
function decodeCapabilities(bytes: Buffer): StateCapabilities | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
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
  if (typeof workExecution !== 'number' || !Number.isSafeInteger(workExecution)) return null;
  return { version: 1, databaseStores: stores as readonly string[], schema: { [WORK_EXECUTION_KEY]: workExecution } };
}

/**
 * True only when the build at `buildDir` carries a capability file that names
 * `attempts` among its database stores and a `work-execution.db` schema that
 * is an integer of at least `schemaVersion`. Every other answer is `false`.
 */
export function readsMovedAttempts(buildDir: string, schemaVersion: number): boolean {
  let bytes: Buffer;
  try {
    const status = lstatSync(capabilitiesPath(buildDir), { throwIfNoEntry: false });
    if (status === undefined) return false;
    if (!status.isFile()) return false;
    bytes = readFileSync(capabilitiesPath(buildDir));
  } catch {
    return false;
  }
  if (bytes.length > MAX_BYTES) return false;
  const capabilities = decodeCapabilities(bytes);
  if (capabilities === null) return false;
  if (!capabilities.databaseStores.includes('attempts')) return false;
  const version = capabilities.schema[WORK_EXECUTION_KEY]!;
  return version >= schemaVersion;
}
