/**
 * PassScopedArtifactMemo is a bounded in-memory memo of successful artifact
 * reads (the frozen brief prose and its manifest) for one conductor pass. It
 * stores only the exact stdout string of a read that exited 0; it never stores
 * a digest, a verified flag, a null, a failure or a non-string. A lookup is a
 * hit only for a stored string while the pass token is unchanged: the caller
 * still compares the returned bytes itself. The helper performs no I/O and
 * starts no process.
 */

import { types } from 'node:util';

export const PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRIES = 64;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES = 262_144;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES = 2_097_152;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_HOST_CHARS = 128;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_WORKTREE_CHARS = 4096;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_RELATIVE_CHARS = 256;
export const PASS_SCOPED_ARTIFACT_MEMO_MAX_TOKEN_CHARS = 128;

export type PassScopedArtifactMemoCode =
  | 'invalid-key'
  | 'hostile-input'
  | 'invalid-pass-token'
  | 'no-pass'
  | 'not-a-string'
  | 'oversized';

/** The three components of a memo key. */
export interface PassScopedArtifactKey {
  readonly host: string;
  readonly worktreePath: string;
  readonly relativePath: string;
}

export interface PassScopedArtifactMemoRefusal {
  readonly outcome: 'refused';
  readonly code: PassScopedArtifactMemoCode;
}

export type PassScopedArtifactBeginResult =
  | { readonly outcome: 'begun' }
  | PassScopedArtifactMemoRefusal;

export type PassScopedArtifactLookupResult =
  | { readonly outcome: 'hit'; readonly text: string }
  | { readonly outcome: 'miss' }
  | PassScopedArtifactMemoRefusal;

export type PassScopedArtifactStoreResult =
  | { readonly outcome: 'stored' }
  | PassScopedArtifactMemoRefusal;

export type PassScopedArtifactInvalidateResult =
  | { readonly outcome: 'miss' }
  | PassScopedArtifactMemoRefusal;

export type ArtifactMemoHostKeyResult =
  | { readonly outcome: 'ok'; readonly host: string }
  | { readonly outcome: 'bypass' };

const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_OWN_KEYS = 8;
const KEY_FIELDS = [
  ['host', PASS_SCOPED_ARTIFACT_MEMO_MAX_HOST_CHARS],
  ['worktreePath', PASS_SCOPED_ARTIFACT_MEMO_MAX_WORKTREE_CHARS],
  ['relativePath', PASS_SCOPED_ARTIFACT_MEMO_MAX_RELATIVE_CHARS],
] as const;

type KeyCheck =
  | { readonly ok: true; readonly mapKey: string }
  | { readonly ok: false; readonly code: PassScopedArtifactMemoCode };

const HOSTILE: KeyCheck = { ok: false, code: 'hostile-input' };
const INVALID: KeyCheck = { ok: false, code: 'invalid-key' };

function readKeyField(key: object, field: string): { readonly ok: boolean; readonly value?: unknown; readonly code?: PassScopedArtifactMemoCode } {
  const first = Object.getOwnPropertyDescriptor(key, field);
  if (first === undefined) return { ok: false, code: 'invalid-key' };
  if (!('value' in first)) return { ok: false, code: 'hostile-input' };
  if (first.enumerable !== true) return { ok: false, code: 'invalid-key' };
  const second = Object.getOwnPropertyDescriptor(key, field);
  if (second === undefined || !('value' in second) || !Object.is(first.value, second.value)) {
    return { ok: false, code: 'hostile-input' };
  }
  return { ok: true, value: first.value };
}

function checkKey(key: unknown): KeyCheck {
  if (typeof key !== 'object' || key === null) return INVALID;
  try {
    if (types.isProxy(key) || Array.isArray(key)) return HOSTILE;
    const ownKeys = Reflect.ownKeys(key);
    if (ownKeys.length > MAX_OWN_KEYS) return HOSTILE;
    const prototype = Object.getPrototypeOf(key);
    if (prototype !== Object.prototype && prototype !== null) return INVALID;
    if (ownKeys.length !== KEY_FIELDS.length) return INVALID;
    for (const [field] of KEY_FIELDS) {
      if (!ownKeys.includes(field)) return INVALID;
    }
    const parts: string[] = [];
    for (const [field, cap] of KEY_FIELDS) {
      const read = readKeyField(key, field);
      if (!read.ok) return { ok: false, code: read.code ?? 'hostile-input' };
      const value = read.value;
      if (typeof value !== 'string' || value.length > cap || value.includes('\0')) return INVALID;
      parts.push(value);
    }
    return { ok: true, mapKey: parts.join('\0') };
  } catch {
    return HOSTILE;
  }
}

function checkToken(token: unknown): PassScopedArtifactMemoCode | null {
  if (typeof token === 'string') {
    if (token.length > PASS_SCOPED_ARTIFACT_MEMO_MAX_TOKEN_CHARS || !TOKEN_PATTERN.test(token)) {
      return 'invalid-pass-token';
    }
    return null;
  }
  if ((typeof token === 'object' && token !== null) || typeof token === 'function') {
    try {
      if (types.isProxy(token)) return 'hostile-input';
      if (typeof token === 'function' || types.isStringObject(token)) return 'invalid-pass-token';
      return 'hostile-input';
    } catch {
      return 'hostile-input';
    }
  }
  return 'invalid-pass-token';
}

interface Entry {
  readonly text: string;
  readonly bytes: number;
}

export class PassScopedArtifactMemo {
  private readonly entries = new Map<string, Entry>();
  private token: string | null = null;
  private bytes = 0;
  private changes = 0;

  get entryCount(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  /**
   * Counts every change that can make bytes read earlier stale: a new pass
   * token, `clear()` and a well-formed `invalidate`. A caller that read while
   * this moved must not store what it read.
   */
  get generation(): number {
    return this.changes;
  }

  beginPass(token: unknown): PassScopedArtifactBeginResult {
    const code = checkToken(token);
    if (code !== null) return { outcome: 'refused', code };
    if (token !== this.token) {
      this.dropAll();
      this.token = token as string;
    }
    return { outcome: 'begun' };
  }

  clear(): void {
    this.dropAll();
    this.token = null;
  }

  lookup(key: unknown): PassScopedArtifactLookupResult {
    const checked = checkKey(key);
    if (!checked.ok) return { outcome: 'refused', code: checked.code };
    if (this.token === null) return { outcome: 'miss' };
    const entry = this.entries.get(checked.mapKey);
    return entry === undefined ? { outcome: 'miss' } : { outcome: 'hit', text: entry.text };
  }

  store(key: unknown, text: unknown): PassScopedArtifactStoreResult {
    const checked = checkKey(key);
    if (!checked.ok) return { outcome: 'refused', code: checked.code };
    if (this.token === null) return { outcome: 'refused', code: 'no-pass' };
    if (typeof text !== 'string') return { outcome: 'refused', code: 'not-a-string' };

    // A UTF-16 code unit is at least one UTF-8 byte, so a longer string is oversized without a scan.
    if (text.length > PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES) {
      return { outcome: 'refused', code: 'oversized' };
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES) {
      return { outcome: 'refused', code: 'oversized' };
    }
    this.remove(checked.mapKey);
    while (
      this.entries.size > 0 &&
      (this.entries.size + 1 > PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRIES ||
        this.bytes + bytes > PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES)
    ) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.remove(oldest.value);
    }
    this.entries.set(checked.mapKey, { text, bytes });
    this.bytes += bytes;
    return { outcome: 'stored' };
  }

  invalidate(key: unknown): PassScopedArtifactInvalidateResult {
    const checked = checkKey(key);
    if (!checked.ok) return { outcome: 'refused', code: checked.code };
    this.remove(checked.mapKey);
    this.changes += 1;
    return { outcome: 'miss' };
  }

  private remove(mapKey: string): void {
    const entry = this.entries.get(mapKey);
    if (entry === undefined) return;
    this.entries.delete(mapKey);
    this.bytes -= entry.bytes;
  }

  private dropAll(): void {
    this.entries.clear();
    this.bytes = 0;
    this.changes += 1;
  }
}

function ownDataString(
  record: object,
  field: string,
): { readonly kind: 'absent' } | { readonly kind: 'string'; readonly value: string } | { readonly kind: 'bypass' } {
  const descriptor = Object.getOwnPropertyDescriptor(record, field);
  if (descriptor === undefined) return { kind: 'absent' };
  if (!('value' in descriptor)) return { kind: 'bypass' };
  const value: unknown = descriptor.value;
  if (value === null) return { kind: 'absent' };
  return typeof value === 'string' ? { kind: 'string', value } : { kind: 'bypass' };
}

function usableHostString(value: string): 'ok' | 'blank' | 'bad' {
  if (value.length > PASS_SCOPED_ARTIFACT_MEMO_MAX_HOST_CHARS || value.includes('\0')) return 'bad';
  return value.trim() === '' ? 'blank' : 'ok';
}

/**
 * The host component of a memo key for a recorded runner block. A name and an
 * alias never share a key with each other or with the local host. Anything
 * that cannot be read as plain data bypasses the memo.
 */
export function artifactMemoHostKey(recordedHost: unknown): ArtifactMemoHostKeyResult {
  if (recordedHost === null || recordedHost === undefined) return { outcome: 'ok', host: 'local' };
  const bypass: ArtifactMemoHostKeyResult = { outcome: 'bypass' };
  if (typeof recordedHost !== 'object') return bypass;
  try {
    if (types.isProxy(recordedHost) || Array.isArray(recordedHost)) return bypass;
    const reads = [
      { prefix: 'name:', read: ownDataString(recordedHost, 'hostName') },
      { prefix: 'alias:', read: ownDataString(recordedHost, 'host') },
    ] as const;
    // Both fields are checked before either one may decide the key.
    if (reads.some((entry) => entry.read.kind === 'bypass')) return bypass;
    for (const { prefix, read } of reads) {
      if (read.kind !== 'string') continue;
      const usable = usableHostString(read.value);
      if (usable === 'bad') return bypass;
      if (usable === 'ok') return { outcome: 'ok', host: prefix + read.value };
    }
    return { outcome: 'ok', host: 'local' };
  } catch {
    return bypass;
  }
}
