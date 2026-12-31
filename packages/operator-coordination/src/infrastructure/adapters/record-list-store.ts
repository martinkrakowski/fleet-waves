/**
 * One shared reader for every operator-coordination JSON record-list store.
 *
 * A store file must be a JSON array; the shared state-check parser validates
 * it exactly as `fleet-v2 state check` would. Unreadable bytes never become
 * readable state: the exact bytes are quarantined and a
 * StateFileUnreadableError names the reason. A missing file is known absence
 * (an empty list); any other read failure is thrown as the calling adapter's
 * "could not read" error, so a caller can always tell the two apart.
 */

import { promises as fs } from 'node:fs';

import {
  inspectRecordListBytes,
  quarantineUnreadable,
  StateFileUnreadableReadOnlyError,
} from './file-store.js';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'ENOENT'
  );
}

/**
 * Read one record-list store. With `readOnly` the unreadable path never
 * quarantines (a read-only command must never write): the exact bytes stay
 * untouched and the typed `StateFileUnreadableReadOnlyError` answers instead.
 * The default quarantining read is unchanged. `onAbsent` is called when there is
 * no file, so a caller can tell known absence from an existing empty list.
 */
export async function readRecordList<T>(
  path: string,
  adapterName: string,
  parseRecord: (raw: unknown) => T | undefined,
  readOnly = false,
  onAbsent?: () => void,
): Promise<T[]> {
  let buffer: Buffer;
  try {
    if (readOnly) {
      // A symlink (dangling or not) or a non-regular file is unreadable, never an absent store.
      const info = await fs.lstat(path);
      if (!info.isFile()) {
        throw new StateFileUnreadableReadOnlyError(path, 'not a regular file');
      }
    }
    buffer = await fs.readFile(path);
  } catch (error: unknown) {
    if (isNotFound(error)) {
      onAbsent?.();
      return [];
    }
    if (error instanceof StateFileUnreadableReadOnlyError) {
      throw error;
    }
    throw new Error(`${adapterName} could not read ${path}: ${describe(error)}`);
  }
  const inspection = inspectRecordListBytes(buffer, parseRecord);
  if (inspection.status === 'unreadable') {
    if (readOnly) {
      throw new StateFileUnreadableReadOnlyError(path, inspection.detail);
    }
    return quarantineUnreadable(path, inspection.detail, buffer);
  }
  return [...inspection.records];
}

/**
 * Read one `{ "revision": <n>, "<recordKey>": <record> }` store entry: a plain object with exactly those
 * two own enumerable data properties, `revision` a safe integer ≥ 1. Returns the revision and the raw
 * record value for the caller's own validator, or undefined. Never throws, never runs a getter.
 */
export function readRevisionedEntry(
  raw: unknown,
  recordKey: string,
): { readonly revision: number; readonly record: unknown } | undefined {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return undefined;
    }
    const inputPrototype = Object.getPrototypeOf(raw);
    if (inputPrototype !== Object.prototype && inputPrototype !== null) {
      return undefined;
    }
    const ownKeys = Reflect.ownKeys(raw);
    if (ownKeys.length !== 2) {
      return undefined;
    }
    const keySet = new Set(ownKeys.map((key) => String(key)));
    if (!keySet.has('revision') || !keySet.has(recordKey)) {
      return undefined;
    }
    const revisionDescriptor = Object.getOwnPropertyDescriptor(raw, 'revision');
    const recordDescriptor = Object.getOwnPropertyDescriptor(raw, recordKey);
    if (
      revisionDescriptor === undefined ||
      recordDescriptor === undefined ||
      !revisionDescriptor.enumerable ||
      !recordDescriptor.enumerable ||
      !('value' in revisionDescriptor) ||
      !('value' in recordDescriptor)
    ) {
      return undefined;
    }
    const revision = revisionDescriptor.value;
    if (
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    ) {
      return undefined;
    }
    return { revision, record: recordDescriptor.value };
  } catch {
    return undefined;
  }
}
