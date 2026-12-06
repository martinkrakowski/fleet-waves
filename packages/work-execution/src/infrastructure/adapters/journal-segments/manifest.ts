/**
 * The journal `MANIFEST.json` model (JAO2): which `active-<gen>.jsonl` segment takes appends and
 * which `sealed-<n>.jsonl` segments, in file order, hold the earlier history. Everything here
 * fails closed: a missing, unreadable, malformed or unknown-version manifest is reported, never
 * defaulted, and an invalid manifest is never written.
 *
 * Validation reads input only through own data property descriptors, so a getter is never invoked,
 * and refuses `Proxy` values, sparse arrays, symbols, unknown keys and the prototype-polluting keys
 * `__proto__`, `constructor` and `prototype`. Writes never use `writeJsonAtomically`: they write a
 * same-directory temp file, `fsync` it, rename it over the target and `fsync` the directory.
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fsPromises } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { types } from 'node:util';

import { fsyncDirectory, type JournalSegmentFs } from './jsonl-segment.js';

export const MANIFEST_SCHEMA_VERSION = 1;

export const MANIFEST_FILE_NAME = 'MANIFEST.json';

export interface SealedSegmentRef {
  readonly file: string;
  readonly idxFile: string;
  readonly entryCount: number;
  readonly byteLength: number;
}

export interface JournalManifest {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly active: string;
  readonly sealed: readonly SealedSegmentRef[];
}

export type ManifestRefusalReason = 'missing' | 'unreadable' | 'unknown-version' | 'invalid';

export type ManifestResult =
  | { readonly ok: true; readonly manifest: JournalManifest }
  | { readonly ok: false; readonly reason: ManifestRefusalReason; readonly detail?: string };

export type ManifestValidation =
  | { readonly ok: true; readonly manifest: JournalManifest }
  | { readonly ok: false; readonly reason: 'unknown-version' | 'invalid'; readonly detail?: string };

export class InvalidManifestError extends Error {
  readonly reason: 'unknown-version' | 'invalid';

  constructor(reason: 'unknown-version' | 'invalid', detail?: string) {
    super(`journal manifest refused: ${reason}${detail === undefined ? '' : ` (${detail})`}`);
    this.name = 'InvalidManifestError';
    this.reason = reason;
  }
}

/** The filesystem hooks of the manifest and sealed-index readers and writers. */
export interface DurableFileFs {
  readonly open: (path: string, flags: number, mode?: number) => Promise<FileHandle>;
  readonly mkdir: (path: string, options: { recursive: true; mode: number }) => Promise<unknown>;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
  readonly lstat: (path: string) => Promise<{ isSymbolicLink(): boolean }>;
  readonly constants: JournalSegmentFs['constants'] & Pick<typeof fsConstants, 'O_EXCL'>;
}

const DEFAULT_FS: DurableFileFs = {
  open: (path, flags, mode) => fsPromises.open(path, flags, mode),
  mkdir: (path, options) => fsPromises.mkdir(path, options),
  rename: (from, to) => fsPromises.rename(from, to),
  unlink: (path) => fsPromises.unlink(path),
  lstat: (path) => fsPromises.lstat(path),
  constants: fsConstants,
};

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MANIFEST_KEYS = ['schemaVersion', 'generation', 'active', 'sealed'] as const;
const SEALED_REF_KEYS = ['file', 'idxFile', 'entryCount', 'byteLength'] as const;

class ShapeError extends Error {}

function shapeFail(detail: string): never {
  throw new ShapeError(detail);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Own enumerable data properties of a plain object, read without invoking any getter. */
export function readPlainDictionary(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return shapeFail(`${where} is not an object`);
  }
  if (types.isProxy(value)) {
    return shapeFail(`${where} is a Proxy`);
  }
  if (Array.isArray(value)) {
    return shapeFail(`${where} is an array`);
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    return shapeFail(`${where} is not a plain object`);
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      return shapeFail(`${where} has a symbol key`);
    }
    if (FORBIDDEN_KEYS.has(key)) {
      return shapeFail(`${where} has the prototype-polluting key ${key}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return shapeFail(`${where}.${key} is not an enumerable data property`);
    }
    out[key] = descriptor.value;
  }
  return out;
}

/** A plain object with exactly the given keys. */
export function readPlainRecord(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  const record = readPlainDictionary(value, where);
  for (const key of keys) {
    if (!(key in record)) {
      return shapeFail(`${where}.${key} is missing`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      return shapeFail(`${where} has the unexpected key ${key}`);
    }
  }
  return record;
}

/** A dense plain array, read without invoking any getter. */
export function readPlainArray(value: unknown, where: string): unknown[] {
  if (typeof value !== 'object' || value === null || types.isProxy(value) || !Array.isArray(value)) {
    return shapeFail(`${where} is not an array`);
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    return shapeFail(`${where} is not a plain array`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? (lengthDescriptor.value as unknown) : undefined;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    return shapeFail(`${where} has no valid length`);
  }
  const out: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined) {
      return shapeFail(`${where} is sparse at index ${index}`);
    }
    if (!('value' in descriptor) || descriptor.enumerable !== true) {
      return shapeFail(`${where}[${index}] is not an enumerable data property`);
    }
    out.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).length !== length + 1) {
    return shapeFail(`${where} has extra properties`);
  }
  return out;
}

export function readNonNegativeInteger(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return shapeFail(`${where} is not a non-negative integer`);
  }
  return value;
}

/** A file name inside the journal directory: never empty, never a path. */
export function readFileName(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    return shapeFail(`${where} is not a non-empty string`);
  }
  if (!isSafeFileName(value)) {
    return shapeFail(`${where} is not a plain file name`);
  }
  return value;
}

export function isSafeFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function validateSealedRef(value: unknown, where: string): SealedSegmentRef {
  const record = readPlainRecord(value, SEALED_REF_KEYS, where);
  return {
    file: readFileName(record.file, `${where}.file`),
    idxFile: readFileName(record.idxFile, `${where}.idxFile`),
    entryCount: readNonNegativeInteger(record.entryCount, `${where}.entryCount`),
    byteLength: readNonNegativeInteger(record.byteLength, `${where}.byteLength`),
  };
}

/** Validate untrusted input as a manifest and return a fresh copy. Never throws. */
export function validateManifest(raw: unknown): ManifestValidation {
  try {
    const dictionary = readPlainDictionary(raw, 'manifest');
    const version = dictionary.schemaVersion;
    if (typeof version !== 'number') {
      return { ok: false, reason: 'invalid', detail: 'manifest.schemaVersion is not a number' };
    }
    if (version !== MANIFEST_SCHEMA_VERSION) {
      return { ok: false, reason: 'unknown-version', detail: `schemaVersion ${String(version)}` };
    }
    const record = readPlainRecord(dictionary, MANIFEST_KEYS, 'manifest');
    const generation = readNonNegativeInteger(record.generation, 'manifest.generation');
    const active = readFileName(record.active, 'manifest.active');
    const sealed = readPlainArray(record.sealed, 'manifest.sealed').map((ref, index) =>
      validateSealedRef(ref, `manifest.sealed[${index}]`),
    );
    const seen = new Set<string>([active]);
    for (const ref of sealed) {
      for (const name of [ref.file, ref.idxFile]) {
        if (seen.has(name)) {
          return shapeFail(`manifest names ${name} more than once`);
        }
        seen.add(name);
      }
    }
    return { ok: true, manifest: { schemaVersion: MANIFEST_SCHEMA_VERSION, generation, active, sealed } };
  } catch (error: unknown) {
    return { ok: false, reason: 'invalid', detail: describeError(error) };
  }
}

/**
 * Read a regular file as UTF-8 without following a symlink. `ENOENT` is reported as `missing`,
 * every other failure as `unreadable`.
 */
export async function readFileText(
  path: string,
  fsDeps?: Partial<DurableFileFs>,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: 'missing' | 'unreadable'; readonly detail?: string }> {
  const fs = { ...DEFAULT_FS, ...fsDeps };
  let handle: FileHandle;
  try {
    handle = await fs.open(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') {
      return { ok: false, reason: 'missing' };
    }
    return { ok: false, reason: 'unreadable', detail: describeError(error) };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, reason: 'unreadable', detail: 'not a regular file' };
    }
    const bytes = await handle.readFile();
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch (error: unknown) {
    return { ok: false, reason: 'unreadable', detail: describeError(error) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Read and validate `MANIFEST.json`. Never writes or fabricates a manifest. */
export async function readManifest(manifestPath: string, fsDeps?: Partial<DurableFileFs>): Promise<ManifestResult> {
  const read = await readFileText(manifestPath, fsDeps);
  if (!read.ok) {
    return read.detail === undefined ? { ok: false, reason: read.reason } : { ok: false, reason: read.reason, detail: read.detail };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch (error: unknown) {
    return { ok: false, reason: 'invalid', detail: `corrupt JSON: ${describeError(error)}` };
  }
  return validateManifest(parsed);
}

/**
 * The prior content of the write target, snapshotted before the rename so a failure after the
 * rename (the directory `fsync`) can restore it: once `rename` succeeded the target is already
 * replaced, and rejecting then would leave the caller with a new file it was told was not written.
 */
type PriorContent = { readonly kind: 'absent' } | { readonly kind: 'text'; readonly text: string } | { readonly kind: 'unknown' };

async function readPriorContent(fs: DurableFileFs, targetPath: string): Promise<PriorContent> {
  let handle: FileHandle;
  try {
    handle = await fs.open(targetPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error: unknown) {
    return errorCode(error) === 'ENOENT' ? { kind: 'absent' } : { kind: 'unknown' };
  }
  try {
    return { kind: 'text', text: (await handle.readFile()).toString('utf8') };
  } catch {
    return { kind: 'unknown' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Best-effort restoration of the prior target content after a post-rename failure. */
async function restorePriorContent(targetPath: string, prior: PriorContent): Promise<void> {
  const fs = DEFAULT_FS;
  if (prior.kind === 'absent') {
    await fs.unlink(targetPath).catch(() => undefined);
    return;
  }
  if (prior.kind !== 'text') {
    return;
  }
  const restorePath = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomUUID()}.restore.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  try {
    handle = await fs.open(restorePath, flags, FILE_MODE);
    await handle.writeFile(prior.text, 'utf8');
    await handle.sync();
    const closing = handle;
    handle = undefined;
    await closing.close();
    await fs.rename(restorePath, targetPath);
  } catch {
    // Best effort only: the original write failure is what the caller must see.
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(restorePath).catch(() => undefined);
  }
}

/**
 * Durably replace `targetPath` with `text`: a unique same-directory temp file is written and
 * `fsync`ed, renamed over the target, then the directory is `fsync`ed. The temp file is removed
 * best-effort on failure and the original error is rethrown. The target is untouched by any
 * failure before the rename; after the rename the target already holds the new text, so the prior
 * content is snapshotted before the rename and restored best-effort before the error is rethrown.
 */
export async function writeFileDurably(targetPath: string, text: string, fsDeps?: Partial<DurableFileFs>): Promise<void> {
  const fs = { ...DEFAULT_FS, ...fsDeps };
  const directory = dirname(targetPath);
  await fs.mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
  const tempPath = join(directory, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  let renamed = false;
  let prior: PriorContent = { kind: 'unknown' };
  try {
    handle = await fs.open(tempPath, flags, FILE_MODE);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    const closing = handle;
    handle = undefined;
    await closing.close();
    prior = await readPriorContent(fs, targetPath);
    await fs.rename(tempPath, targetPath);
    renamed = true;
    await fsyncDirectory(directory, { fs: { open: fs.open, lstat: fs.lstat, constants: fs.constants } });
  } catch (error: unknown) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (renamed) {
      await restorePriorContent(targetPath, prior);
    } else {
      await fs.unlink(tempPath).catch(() => undefined);
    }
    throw error;
  }
}

/** Validate then durably write `MANIFEST.json`. An invalid manifest is refused before any I/O. */
export async function writeManifest(
  manifestPath: string,
  manifest: JournalManifest,
  fsDeps?: Partial<DurableFileFs>,
): Promise<void> {
  const validated = validateManifest(manifest);
  if (!validated.ok) {
    throw new InvalidManifestError(validated.reason, validated.detail);
  }
  const canonical = validated.manifest;
  const text = JSON.stringify({
    schemaVersion: canonical.schemaVersion,
    generation: canonical.generation,
    active: canonical.active,
    sealed: canonical.sealed.map((ref) => ({
      file: ref.file,
      idxFile: ref.idxFile,
      entryCount: ref.entryCount,
      byteLength: ref.byteLength,
    })),
  });
  await writeFileDurably(manifestPath, `${text}\n`, fsDeps);
}
