/**
 * The pull runner registry: operator-placed JSON naming each runner, its host,
 * its lease scope, its credential file path and an optional heartbeat max age.
 * The file is untrusted input. It is read once under a byte bound, parsed once
 * through `snapshotPlainData`, and every failure is a typed refusal that names
 * a reason only, never a raw value and never file contents.
 */

import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { types } from 'node:util';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

export const RUNNER_REGISTRY_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_HEARTBEAT_AGE_MS = 120_000;
export const MAX_RUNNER_REGISTRY_BYTES = 262_144;
export const MAX_RUNNERS = 256;
export const MAX_HEARTBEAT_AGE_LIMIT_MS = 86_400_000;
export const MAX_SCOPE_LENGTH = 128;
export const MAX_CREDENTIAL_PATH_LENGTH = 512;

/**
 * How lanes of a host are started: over ssh, over ssh with a shadow job beside each start, or by the pull runner.
 * An entry without the field is `ssh`, so a registered runner takes part in nothing until its entry says so.
 */
export const RUNNER_DISPATCH_MODES = ['ssh', 'shadow', 'pull'] as const;
export type RunnerDispatchMode = (typeof RUNNER_DISPATCH_MODES)[number];

export interface RunnerRegistryEntry {
  readonly runnerId: string;
  readonly host: string;
  readonly leaseScope: string;
  readonly credentialFile: string;
  readonly maxHeartbeatAgeMs: number;
  /** Present only when the file names it; read it through `effectiveDispatchMode`. */
  readonly dispatchMode?: RunnerDispatchMode;
}

export function effectiveDispatchMode(entry: Pick<RunnerRegistryEntry, 'dispatchMode'>): RunnerDispatchMode {
  return entry.dispatchMode ?? 'ssh';
}

export interface RunnerRegistry {
  readonly schemaVersion: 1;
  readonly runners: readonly RunnerRegistryEntry[];
}

export type RunnerRegistryRefusalReason =
  | 'missing'
  | 'unreadable'
  | 'too-large'
  | 'invalid-json'
  | 'invalid-shape'
  | 'unknown-version'
  | 'duplicate-runner'
  | 'invalid-entry'
  | 'too-many-runners'
  | 'hostile-input';

export type RunnerRegistryResult =
  | { readonly ok: true; readonly registry: RunnerRegistry }
  | { readonly ok: false; readonly reason: RunnerRegistryRefusalReason };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// eslint-disable-next-line no-control-regex -- the check exists to refuse control characters
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const TOP_KEYS: readonly string[] = ['schemaVersion', 'runners'];
const REQUIRED_ENTRY_KEYS: readonly string[] = ['runnerId', 'host', 'leaseScope', 'credentialFile'];
const AGE_KEY = 'maxHeartbeatAgeMs';
const MODE_KEY = 'dispatchMode';

function refuse(reason: RunnerRegistryRefusalReason): RunnerRegistryResult {
  return { ok: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const keys = Object.keys(record);
  if (!required.every((key) => keys.includes(key))) return false;
  return keys.every((key) => required.includes(key) || optional.includes(key));
}

function validScope(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SCOPE_LENGTH && !CONTROL_PATTERN.test(value);
}

function validCredentialPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CREDENTIAL_PATH_LENGTH &&
    value.startsWith('/') &&
    !CONTROL_PATTERN.test(value)
  );
}

function parseEntry(raw: unknown): RunnerRegistryEntry | undefined {
  if (!isRecord(raw) || !hasKeys(raw, REQUIRED_ENTRY_KEYS, [AGE_KEY, MODE_KEY])) return undefined;
  const { runnerId, host, leaseScope, credentialFile } = raw;
  if (typeof runnerId !== 'string' || !ID_PATTERN.test(runnerId)) return undefined;
  if (typeof host !== 'string' || !ID_PATTERN.test(host)) return undefined;
  if (!validScope(leaseScope) || !validCredentialPath(credentialFile)) return undefined;
  let maxHeartbeatAgeMs = DEFAULT_MAX_HEARTBEAT_AGE_MS;
  if (AGE_KEY in raw) {
    const age = raw[AGE_KEY];
    if (typeof age !== 'number' || !Number.isSafeInteger(age) || age <= 0 || age > MAX_HEARTBEAT_AGE_LIMIT_MS) {
      return undefined;
    }
    maxHeartbeatAgeMs = age;
  }
  const dispatchMode = RUNNER_DISPATCH_MODES.find((mode) => mode === raw[MODE_KEY]);
  if (MODE_KEY in raw && dispatchMode === undefined) return undefined;
  return { runnerId, host, leaseScope, credentialFile, maxHeartbeatAgeMs, ...(dispatchMode === undefined ? {} : { dispatchMode }) };
}

/** Parses an untrusted, already JSON-decoded registry. Never throws. */
export function parseRunnerRegistry(raw: unknown, isProxy: IsProxy = types.isProxy): RunnerRegistryResult {
  try {
    const snapshot = snapshotPlainData(raw, isProxy, {
      maxKeys: 16,
      maxArrayLength: MAX_RUNNERS + 1,
      maxNodes: 8192,
      maxStringLength: MAX_CREDENTIAL_PATH_LENGTH,
      maxDepth: 4,
    });
    if (!snapshot.ok) {
      if (snapshot.reason === 'too-many-items') return refuse('too-many-runners');
      if (snapshot.reason === 'sparse-array' || snapshot.reason === 'unsupported-type') return refuse('invalid-shape');
      return refuse('hostile-input');
    }
    const root = snapshot.value;
    if (!isRecord(root) || !hasKeys(root, TOP_KEYS, [])) return refuse('invalid-shape');
    const version = root.schemaVersion;
    if (typeof version !== 'number' || !Number.isInteger(version)) return refuse('invalid-shape');
    if (version !== RUNNER_REGISTRY_SCHEMA_VERSION) return refuse('unknown-version');
    const runners = root.runners;
    if (!Array.isArray(runners)) return refuse('invalid-shape');
    if (runners.length > MAX_RUNNERS) return refuse('too-many-runners');
    const entries: RunnerRegistryEntry[] = [];
    const seen = new Set<string>();
    for (const item of runners) {
      const entry = parseEntry(item);
      if (entry === undefined) return refuse('invalid-entry');
      if (seen.has(entry.runnerId)) return refuse('duplicate-runner');
      seen.add(entry.runnerId);
      entries.push(entry);
    }
    return { ok: true, registry: { schemaVersion: 1, runners: entries } };
  } catch {
    return refuse('hostile-input');
  }
}

/** The slice of a file handle the reader uses; injectable so a failing handle can be tested. */
export interface RunnerRegistryFileHandle {
  stat(): Promise<{ readonly size: number; isFile(): boolean }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

export interface RunnerRegistryFileDeps {
  readonly open?: (path: string) => Promise<RunnerRegistryFileHandle>;
}

function isMissing(error: unknown): boolean {
  try {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
  } catch {
    return false;
  }
}

// O_NONBLOCK keeps opening a FIFO from blocking; it has no effect on a regular file.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;

/**
 * Reads and parses the registry file. The file is opened once; the handle is
 * inspected with fstat and then read for at most `MAX_RUNNER_REGISTRY_BYTES + 1`
 * bytes, so a file that grows after the open, or a non-file, cannot cost more
 * than the bound. Never throws.
 */
export async function readRunnerRegistryFile(
  configPath: unknown,
  deps: RunnerRegistryFileDeps = {},
): Promise<RunnerRegistryResult> {
  let handle: RunnerRegistryFileHandle | undefined;
  try {
    if (
      typeof configPath !== 'string' ||
      configPath.trim().length === 0 ||
      !configPath.startsWith('/') ||
      configPath.includes('\0') ||
      configPath.length > MAX_CREDENTIAL_PATH_LENGTH
    ) {
      return refuse('invalid-entry');
    }
    const open = deps.open ?? ((path: string) => openFile(path, OPEN_FLAGS) as unknown as Promise<RunnerRegistryFileHandle>);
    try {
      handle = await open(configPath);
    } catch (error) {
      return refuse(isMissing(error) ? 'missing' : 'unreadable');
    }
    let text: string;
    try {
      const info = await handle.stat();
      if (!info.isFile()) return refuse('unreadable');
      if (!Number.isSafeInteger(info.size) || info.size > MAX_RUNNER_REGISTRY_BYTES) return refuse('too-large');
      const buffer = Buffer.alloc(MAX_RUNNER_REGISTRY_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      if (total > MAX_RUNNER_REGISTRY_BYTES) return refuse('too-large');
      text = buffer.subarray(0, total).toString('utf8');
    } catch {
      return refuse('unreadable');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return refuse('invalid-json');
    }
    return parseRunnerRegistry(parsed);
  } catch {
    return refuse('unreadable');
  } finally {
    try {
      await handle?.close();
    } catch {
      // A failed close cannot change the answer.
    }
  }
}
