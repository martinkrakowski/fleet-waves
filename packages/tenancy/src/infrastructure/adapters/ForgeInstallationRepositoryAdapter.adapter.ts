// @generated adapter scaffold — implemented for FC7D2 (forge installation repository).
/**
 * ForgeInstallationRepositoryAdapter implements ForgeInstallationRepositoryPort
 * (local-transactional-store). One record per `(organizationId,
 * installationId)` pair. Installation records live in an in-memory nested map
 * by default; when `stateDir` is configured they persist in
 * `forge-installations.json` as a JSON array of flat
 * `{ schemaVersion: 1, revision, ...record }` envelopes, written via an
 * atomic temp-file-then-rename write under an exclusive lock.
 * `createInstallation` stores at revision 0 and `saveInstallation` is a
 * compare-and-swap that stores only at the stored revision plus one. An
 * absent `schemaVersion` on disk reads as 1 forever; any other unsupported
 * version refuses the whole read with `StateFileUnknownVersionError` without
 * quarantining, and an unreadable store keeps a quarantine copy.
 */

import { types } from 'node:util';
import * as path from 'node:path';

import {
  type ForgeInstallationRecord,
  parseForgeInstallationRecord,
} from '../../domain/entities/ForgeInstallation.js';
import {
  UnsafeForgeInstallationKeyError,
  type ForgeInstallationRepositoryPort,
  ForgeInstallationWriteOutcome,
  type StoredForgeInstallation,
} from '../../application/ports/out/ForgeInstallationRepositoryPort.out-port.js';
import {
  assertValidSchemaVersionPolicy,
  readOrQuarantineVersionedRecordList,
  readStoreRecordSchemaVersion,
  withFileLock,
  writeJsonAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';

/** The schema-version policy of `forge-installations.json`. */
export const FORGE_INSTALLATION_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy(
  'forge-installations.json',
  { writerVersion: 1, acceptedVersions: [1] },
);

export interface ForgeInstallationRepositoryAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted. */
  readonly stateDir?: string;
}

const FORGE_INSTALLATION_STORE_NAME = 'forge-installations.json';

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

/** A trusted `types.isProxy` adapted to the domain's `IsProxy` signature. */
function isProxy(value: unknown): boolean {
  return types.isProxy(value as object);
}

/**
 * Validate an untrusted create/save input. `parseForgeInstallationRecord`
 * snapshots it once through the shared `snapshotPlainData` reader, so no
 * getter and no Proxy trap ever runs, an extra key (including `revision`,
 * which the caller never supplies, and the prototype-polluting keys) is
 * refused, and the accepted record is a frozen copy.
 * Cost bound: O(m) where m <= 500 is `repositories.length` — one bounded
 * snapshot pass over at most 509 nodes and one pass over the repositories.
 */
function snapshotInstallationInput(
  input: unknown,
): { ok: true; record: ForgeInstallationRecord } | { ok: false } {
  const validated = parseForgeInstallationRecord(input, isProxy);
  if (!validated.ok) {
    return { ok: false };
  }
  // `schemaVersion` is a storage envelope concern: it is stripped here so a
  // caller-supplied `schemaVersion: 1` is stored and returned identically in
  // memory and on disk (where the envelope writes its own).
  const { schemaVersion: _envelope, ...record } = validated.record;
  void _envelope;
  return { ok: true, record };
}

/**
 * Deep-copy a validated record and its repositories array so caller-retained
 * mutable aliases cannot mutate stored or returned state.
 * Cost bound: O(m) where m <= 500 is `repositories.length`.
 */
function cloneRecord(record: ForgeInstallationRecord): ForgeInstallationRecord {
  return { ...record, repositories: [...record.repositories] };
}

/**
 * Split one persisted element into its plain record fields and its revision
 * (an absent `revision` reads as 0). An accessor, symbol key or non-safe
 * revision answers null; no getter ever runs. Cost bound: O(k) over the
 * element's own keys.
 */
function splitStoredEnvelope(
  raw: unknown,
): { plain: Record<string, unknown>; revision: number } | null {
  const descriptors = Object.getOwnPropertyDescriptors(raw as object);
  const plain: Record<string, unknown> = {};
  let revision: unknown = 0;
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key as string];
    if (typeof key !== 'string' || descriptor === undefined || !('value' in descriptor)) {
      return null;
    }
    if (key === 'revision') {
      revision = descriptor.value;
    } else if (key !== 'schemaVersion') {
      Object.defineProperty(plain, key, {
        value: descriptor.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return isNonNegativeSafeInteger(revision) ? { plain, revision } : null;
}

/**
 * The versioned reader's record parser, shared with the store's inspection:
 * the Proxy check runs first, then the `schemaVersion` check and the envelope
 * validation. Pure and never throws. The returned record carries no
 * `schemaVersion` key — it was stripped before validation. An absent
 * `revision` reads as 0.
 *
 * Cost bound: O(k) per record over its own keys (a persisted element is a
 * bounded JSON object) plus one bounded validation pass of O(m) over at
 * most 500 repositories and one version check.
 */
export function parseVersionedForgeInstallationStateRecord(
  raw: unknown,
): VersionedRecordParseResult<StoredForgeInstallation> {
  try {
    // A Proxy is refused before any reflection. Both `readStoreRecordSchemaVersion`
    // (`Object.getPrototypeOf`, `getOwnPropertyDescriptor`) and
    // `splitStoredEnvelope` (`getOwnPropertyDescriptors`) inspect `raw`
    // reflectively, so without this check a Proxy's traps could run first.
    // must stay first. Cost bound: O(1) — one detector call.
    if (isProxy(raw)) {
      return { status: 'invalid' };
    }
    const versionCheck = readStoreRecordSchemaVersion(raw, FORGE_INSTALLATION_STORE_VERSION_POLICY);
    if (versionCheck.status !== 'ok') {
      return versionCheck;
    }
    // `raw` is a JSON-parsed element; the shared helper copies every own data
    // property except the two storage keys, and the parser then refuses any
    // extra key, accessor or hostile shape in its own single snapshot.
    const envelope = splitStoredEnvelope(raw);
    if (envelope === null) {
      return { status: 'invalid' };
    }
    const { plain, revision } = envelope;
    const validated = parseForgeInstallationRecord(plain, isProxy);
    if (!validated.ok) {
      return { status: 'invalid' };
    }
    return {
      status: 'ok',
      record: { record: validated.record, revision },
      schemaVersion: versionCheck.schemaVersion,
    };
  } catch {
    // A hostile getter on `raw` must never throw out of the parser.
    return { status: 'invalid' };
  }
}

/**
 * Two records for one `(organizationId, installationId)` pair cannot be
 * merged safely: the file is treated as unreadable. Nested per-organisation
 * sets keep ids containing the separator from aliasing each other.
 * Cost bound: O(n) over the bounded record list.
 */
function duplicateInstallationKeyError(
  records: readonly StoredForgeInstallation[],
): string | undefined {
  const seen = new Map<string, Set<string>>();
  for (const item of records) {
    let ids = seen.get(item.record.organizationId);
    if (ids === undefined) {
      ids = new Set();
      seen.set(item.record.organizationId, ids);
    } else if (ids.has(item.record.installationId)) {
      return 'duplicate (organizationId, installationId) key';
    }
    ids.add(item.record.installationId);
  }
  return undefined;
}

export class ForgeInstallationRepositoryAdapter implements ForgeInstallationRepositoryPort {
  private readonly options: ForgeInstallationRepositoryAdapterOptions | undefined;
  /** In-memory installations keyed by organizationId, then installationId. */
  private readonly inMemoryRecords = new Map<string, Map<string, StoredForgeInstallation>>();

  constructor(options?: ForgeInstallationRepositoryAdapterOptions) {
    this.options = options;
  }

  async findInstallation(
    organizationId: string,
    installationId: string,
  ): Promise<StoredForgeInstallation | null> {
    if (typeof organizationId !== 'string' || organizationId.length === 0) {
      throw new UnsafeForgeInstallationKeyError();
    }
    if (typeof installationId !== 'string' || installationId.length === 0) {
      throw new UnsafeForgeInstallationKeyError();
    }
    const stateDir = this.options?.stateDir;
    const installations =
      stateDir === undefined
        ? this.inMemoryRecords
        : await this.readInstallationsFromDisk(path.join(stateDir, FORGE_INSTALLATION_STORE_NAME));
    const stored = installations.get(organizationId)?.get(installationId);
    return stored === undefined
      ? null
      : { record: cloneRecord(stored.record), revision: stored.revision };
  }

  async listInstallations(organizationId: string): Promise<readonly StoredForgeInstallation[]> {
    if (typeof organizationId !== 'string' || organizationId.length === 0) {
      throw new UnsafeForgeInstallationKeyError();
    }
    const stateDir = this.options?.stateDir;
    const installations =
      stateDir === undefined
        ? this.inMemoryRecords
        : await this.readInstallationsFromDisk(path.join(stateDir, FORGE_INSTALLATION_STORE_NAME));
    const owned = installations.get(organizationId);
    return (owned === undefined ? [] : [...owned.values()]).map((stored) => ({
      record: cloneRecord(stored.record),
      revision: stored.revision,
    }));
  }

  async createInstallation(
    record: ForgeInstallationRecord,
  ): Promise<ForgeInstallationWriteOutcome> {
    const snapshot = snapshotInstallationInput(record);
    if (!snapshot.ok) {
      return { status: 'refused', reason: 'invalid-record' };
    }
    return this.writeInstallation(snapshot.record, null, 0);
  }

  async saveInstallation(
    record: ForgeInstallationRecord,
    expectedRevision: number,
  ): Promise<ForgeInstallationWriteOutcome> {
    if (!isNonNegativeSafeInteger(expectedRevision)) {
      // Cost bound: O(1) — fixed numeric checks.
      return { status: 'refused', reason: 'invalid-record' };
    }
    const snapshot = snapshotInstallationInput(record);
    if (!snapshot.ok) {
      return { status: 'refused', reason: 'invalid-record' };
    }
    return this.writeInstallation(
      snapshot.record,
      { organizationId: snapshot.record.organizationId, installationId: snapshot.record.installationId },
      expectedRevision,
    );
  }

  private async writeInstallation(
    record: ForgeInstallationRecord,
    expected: { organizationId: string; installationId: string } | null,
    expectedRevision: number,
  ): Promise<ForgeInstallationWriteOutcome> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return this.writeInMemory(record, expected, expectedRevision);
    }
    return this.writeOnDisk(record, expected, expectedRevision, stateDir);
  }

  private writeInMemory(
    record: ForgeInstallationRecord,
    expected: { organizationId: string; installationId: string } | null,
    expectedRevision: number,
  ): ForgeInstallationWriteOutcome {
    let owned = this.inMemoryRecords.get(record.organizationId);
    if (owned === undefined) {
      owned = new Map();
      this.inMemoryRecords.set(record.organizationId, owned);
    }
    const stored = owned.get(record.installationId);
    let revision: number;
    if (expected === null) {
      if (stored !== undefined) {
        return { status: 'refused', reason: 'already-exists' };
      }
      revision = 0;
    } else {
      if (stored === undefined) {
        return { status: 'refused', reason: 'not-found' };
      }
      if (stored.revision !== expectedRevision) {
        return { status: 'refused', reason: 'stale-revision' };
      }
      if (expectedRevision === Number.MAX_SAFE_INTEGER) {
        // Overflow guard: the compare-and-swap would store `expectedRevision + 1`,
        // which leaves the safe-integer range — a revision that is persisted but
        // rejected on read. Refuse only when the revision actually matches, so a
        // mismatched revision still reports stale-revision. Cost bound: O(1) —
        // one comparison.
        return { status: 'refused', reason: 'invalid-record' };
      }
      revision = expectedRevision + 1;
    }
    // Store copies so a caller retaining a mutable alias cannot change the
    // saved record, its repositories array or the revision without going
    // through the compare-and-swap.
    const next: StoredForgeInstallation = { record: cloneRecord(record), revision };
    owned.set(record.installationId, next);
    return { status: 'saved', record: cloneRecord(record), revision };
  }

  private async writeOnDisk(
    record: ForgeInstallationRecord,
    expected: { organizationId: string; installationId: string } | null,
    expectedRevision: number,
    stateDir: string,
  ): Promise<ForgeInstallationWriteOutcome> {
    const target = path.join(stateDir, FORGE_INSTALLATION_STORE_NAME);
    const lockPath = path.join(stateDir, `${FORGE_INSTALLATION_STORE_NAME}.lock`);
    let outcome: ForgeInstallationWriteOutcome = { status: 'refused', reason: 'invalid-record' };
    await withFileLock(lockPath, async () => {
      const installations = await this.readInstallationsFromDisk(target, true);
      let owned = installations.get(record.organizationId);
      if (owned === undefined) {
        owned = new Map();
        installations.set(record.organizationId, owned);
      }
      const stored = owned.get(record.installationId);
      let revision: number;
      if (expected === null) {
        if (stored !== undefined) {
          outcome = { status: 'refused', reason: 'already-exists' };
          return;
        }
        revision = 0;
      } else {
        if (stored === undefined) {
          outcome = { status: 'refused', reason: 'not-found' };
          return;
        }
        if (stored.revision !== expectedRevision) {
          outcome = { status: 'refused', reason: 'stale-revision' };
          return;
        }
        if (expectedRevision === Number.MAX_SAFE_INTEGER) {
          // Overflow guard: see writeInMemory — refuse only on a matching
          // revision, before touching disk. Cost bound: O(1).
          outcome = { status: 'refused', reason: 'invalid-record' };
          return;
        }
        revision = expectedRevision + 1;
      }
      const next: StoredForgeInstallation = { record: cloneRecord(record), revision };
      owned.set(record.installationId, next);
      // The flat envelope: `schemaVersion` and `revision` beside the record
      // fields. `record` carries neither key (both were stripped before
      // validation), so the spread cannot overwrite them.
      const payload = [...installations.values()].flatMap((items) =>
        [...items.values()].map((item) => ({
          schemaVersion: FORGE_INSTALLATION_STORE_VERSION_POLICY.writerVersion,
          revision: item.revision,
          ...item.record,
        })),
      );
      await writeJsonAtomically(target, payload);
      outcome = { status: 'saved', record: cloneRecord(record), revision };
    });
    return outcome;
  }

  private async readInstallationsFromDisk(
    target: string,
    lockHeld = false,
  ): Promise<Map<string, Map<string, StoredForgeInstallation>>> {
    const map = new Map<string, Map<string, StoredForgeInstallation>>();
    const records = await readOrQuarantineVersionedRecordList({
      filePath: target,
      parseRecord: parseVersionedForgeInstallationStateRecord,
      findListError: duplicateInstallationKeyError,
      lockHeld,
    });
    for (const item of records) {
      let owned = map.get(item.record.organizationId);
      if (owned === undefined) {
        owned = new Map();
        map.set(item.record.organizationId, owned);
      }
      owned.set(item.record.installationId, item);
    }
    return map;
  }
}
