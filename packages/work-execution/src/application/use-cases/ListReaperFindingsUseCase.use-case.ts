/**
 * ListReaperFindingsUseCase: the read-only, bounded list of open reaper
 * findings. The request is snapshotted before any field is read; the store
 * answer and every record and finding it contains are screened with the
 * injected Proxy detector and snapshotted before any field is read, so no
 * getter or Proxy trap runs. Only a plain native promise is unwrapped, through
 * the intrinsic `then`, so no `then` or `constructor` accessor of the store's
 * own value runs either. A store failure, a hostile answer, an
 * oversized answer, a finding of an unknown schema version, a malformed record
 * or sighting time, or a screened subject is reported unreadable with a fixed reason code and never as an empty readable
 * list. The result carries only the listed fields; no path, secret or store
 * message is echoed.
 */

import { parseIsoInstantMs, readOwnStringDataProperties, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

import {
  REAPER_FINDING_KINDS,
  REAPER_SUBJECT_ID_PATTERN,
  REQUEST_ID_PATTERN,
} from '../../domain/lane-run-keys.js';
import type { ReaperFindingKind } from '../../domain/lane-run-keys.js';
import { isReaperSubjectSecretShaped, REAPER_FINDING_SCHEMA_VERSION } from '../../domain/reaper-findings.js';
import type { ReaperFindingAction } from '../../domain/reaper-findings.js';
import { readBoundedDenseArray, readDataProperty, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { ReaperFindingRepositoryPort } from '../ports/out/ReaperFindingRepositoryPort.out-port.js';
import type {
  ListReaperFindingsPort,
  ListReaperFindingsRequest,
  ListReaperFindingsResult,
  ListReaperFindingsStoreReason,
  ListedReaperFinding,
} from '../ports/in/ListReaperFindingsPort.in-port.js';
import {
  LIST_REAPER_FINDINGS_DEFAULT_LIMIT,
  LIST_REAPER_FINDINGS_MAX_LIMIT,
} from '../ports/in/ListReaperFindingsPort.in-port.js';

const MAX_STORED_RECORDS = 1000;

export interface ListReaperFindingsDependencies {
  readonly findings: Pick<ReaperFindingRepositoryPort, 'listOpenFindings'>;
  readonly isProxy: IsProxy;
}

type ParsedRequest =
  | { readonly ok: true; readonly limit: number }
  | { readonly ok: false; readonly reason: 'invalid-request' | 'invalid-limit' };

type ProxyCheck = 'no-proxy' | 'refused';

const INVALID_SIGHTING = Symbol('invalid-sighting');

function checkNotProxy(value: unknown, isProxy: IsProxy): ProxyCheck {
  try {
    return isProxy(value) === false ? 'no-proxy' : 'refused';
  } catch {
    return 'refused';
  }
}

/** The store's answer: the value it answered with, or the error it failed with. */
type StoreAnswer =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

/**
 * True when the store answered with a promise that the intrinsic `then` can
 * take without running any accessor: the `constructor` it reads resolves,
 * through data properties only, to the intrinsic `Promise`. A subclass or a
 * replaced `constructor` is not accepted.
 */
function isPlainPromise(value: unknown, isProxy: IsProxy): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const read = readDataProperty(value, 'constructor', isProxy);
  return read.ok && read.value === Promise;
}

/**
 * Unwraps the store's promise without reading any `then` property: awaiting a
 * value reads `then` and calls it, so a promise carrying a `then` accessor
 * would run that accessor before the answer was ever validated. The intrinsic
 * `Promise.prototype.then` is called on the promise itself and never reads
 * that property, and the settled value is handed over inside a plain wrapper
 * so the promise machinery reads no `then` on the value either. An object that
 * only inherits from `Promise.prototype` makes the intrinsic throw, which is answered as a
 * store failure.
 */
function unwrapStorePromise(pending: Promise<unknown>): Promise<StoreAnswer> {
  return new Promise<StoreAnswer>((resolve) => {
    void Promise.prototype.then.call(
      pending,
      (value: unknown) => {
        resolve({ ok: true, value });
      },
      (error: unknown) => {
        resolve({ ok: false, error });
      },
    );
  }).catch((error: unknown): StoreAnswer => ({ ok: false, error }));
}

/** Calls the store once; its return value stays unread until it is screened. */
function callStore(findings: ListReaperFindingsDependencies['findings']): StoreAnswer {
  const list: () => unknown = () => findings.listOpenFindings();
  try {
    return { ok: true, value: list() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

/**
 * A refused store value may be a promise that later rejects, and a rejection
 * with no handler ends the process. This attaches one without awaiting it. On a
 * value known not to be a Proxy, an own `constructor` data property is set
 * first, so the intrinsic `then` reads no accessor and no species of the
 * store's own; where that property cannot be set, nothing is attached. When the
 * detector cannot answer, the intrinsic is called as is: it refuses a Proxy or
 * a non-promise before reading anything. Arrays are never promises and stay
 * untouched, because they are still decoded.
 */
function ignoreRefusedRejection(value: unknown, isProxy: IsProxy): void {
  if (checkNotProxy(value, isProxy) === 'no-proxy') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return;
    }
    if (!Reflect.defineProperty(value, 'constructor', { value: Promise, configurable: true })) {
      return;
    }
  }
  void unwrapStorePromise(value as Promise<unknown>);
}

function safeSnapshotRecord(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

function unreadable(reason: ListReaperFindingsStoreReason): ListReaperFindingsResult {
  return {
    outcome: 'listed',
    store: 'unreadable',
    findings: [],
    total: 0,
    truncated: false,
    reason,
  };
}

function parseLimit(value: unknown): ParsedRequest {
  let limit: number;
  if (typeof value === 'number') {
    limit = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    limit = Number(value);
  } else {
    return { ok: false, reason: 'invalid-limit' };
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_REAPER_FINDINGS_MAX_LIMIT) {
    return { ok: false, reason: 'invalid-limit' };
  }
  return { ok: true, limit };
}

function parseRequest(input: unknown, isProxy: IsProxy): ParsedRequest {
  const snapshot = snapshotPlainData(input, isProxy);
  if (!snapshot.ok) {
    return { ok: false, reason: 'invalid-request' };
  }
  const value = snapshot.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'invalid-request' };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'limit') {
      return { ok: false, reason: 'invalid-request' };
    }
  }
  if (!Object.hasOwn(record, 'limit')) {
    return { ok: true, limit: LIST_REAPER_FINDINGS_DEFAULT_LIMIT };
  }
  return parseLimit(record['limit']);
}

function reasonOfThrown(error: unknown, isProxy: IsProxy): 'unknown-version' | 'unreadable' {
  try {
    if (isProxy(error) !== false) {
      return 'unreadable';
    }
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      return 'unreadable';
    }
    // The shared reader never runs an accessor: it refuses one instead.
    const read = readOwnStringDataProperties(error, ['reason']);
    if (!read.ok) {
      return 'unreadable';
    }
    return read.properties['reason']?.value === 'unknown-version' ? 'unknown-version' : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/**
 * True for an array longer than the record cap. The caller has already refused
 * a Proxy, and the `length` of a real array is always its own data property,
 * so the plain read runs no getter and no trap.
 */
function isOversizedArray(value: unknown): boolean {
  try {
    return Array.isArray(value) && value.length > MAX_STORED_RECORDS;
  } catch {
    return false;
  }
}

/**
 * True when the subject names a path instead of an identifier: it contains a
 * separator, starts with `~`, or is `.` or `..`. Any other name, `.env` and
 * `C:foo` included, is an identifier.
 */
function isPathLike(subject: string): boolean {
  return (
    subject.includes('/') ||
    subject.includes('\\') ||
    subject.startsWith('~') ||
    subject === '.' ||
    subject === '..'
  );
}

function isReaperFindingKind(value: unknown): value is ReaperFindingKind {
  return typeof value === 'string' && (REAPER_FINDING_KINDS as readonly string[]).includes(value);
}

function isReaperFindingAction(value: unknown): value is ReaperFindingAction {
  return value === 'report' || value === 'repair' || value === 'wait';
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseSighting(value: unknown): string | null | typeof INVALID_SIGHTING {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || parseIsoInstantMs(value) === null) {
    return INVALID_SIGHTING;
  }
  return value;
}

interface DecodedRecord {
  readonly record: Record<string, unknown>;
  readonly finding: Record<string, unknown>;
}

type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly result: ListReaperFindingsResult };

function failure(reason: ListReaperFindingsStoreReason): { readonly ok: false; readonly result: ListReaperFindingsResult } {
  return { ok: false, result: unreadable(reason) };
}

function decodeRecords(answer: unknown, isProxy: IsProxy): Outcome<readonly DecodedRecord[]> {
  if (checkNotProxy(answer, isProxy) !== 'no-proxy') {
    return failure('malformed');
  }
  if (isOversizedArray(answer)) {
    return failure('oversized');
  }
  const bounded = readBoundedDenseArray(answer, MAX_STORED_RECORDS);
  if (bounded === null) {
    return failure('malformed');
  }
  const decoded: DecodedRecord[] = [];
  for (const item of bounded.array) {
    if (checkNotProxy(item, isProxy) !== 'no-proxy') {
      return failure('malformed');
    }
    const record = safeSnapshotRecord(item);
    if (record === null) {
      return failure('malformed');
    }
    const rawFinding = record['finding'];
    if (checkNotProxy(rawFinding, isProxy) !== 'no-proxy') {
      return failure('malformed');
    }
    const finding = safeSnapshotRecord(rawFinding);
    if (finding === null) {
      return failure('malformed');
    }
    decoded.push({ record, finding });
  }
  return { ok: true, value: decoded };
}

function screenSubjects(decoded: readonly DecodedRecord[]): Outcome<null> {
  for (const { finding } of decoded) {
    const subject = finding['subject'];
    if (typeof subject === 'string' && (isReaperSubjectSecretShaped(subject) || isPathLike(subject))) {
      return failure('unsafe-subject');
    }
  }
  for (const { finding } of decoded) {
    const subject = finding['subject'];
    if (typeof subject !== 'string' || !REAPER_SUBJECT_ID_PATTERN.test(subject)) {
      return failure('malformed');
    }
  }
  return { ok: true, value: null };
}

function buildListed(decoded: readonly DecodedRecord[]): Outcome<readonly ListedReaperFinding[]> {
  const listed: ListedReaperFinding[] = [];
  for (const { record, finding } of decoded) {
    // The stored finding names its own schema version: a version this code does
    // not know is reported as an unknown version, never decoded as if it were
    // the current one, and a missing or unreadable version is malformed.
    const schemaVersion = finding['schemaVersion'];
    if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion)) {
      return failure('malformed');
    }
    if (schemaVersion !== REAPER_FINDING_SCHEMA_VERSION) {
      return failure('unknown-version');
    }
    const findingId = record['findingId'];
    const revision = record['revision'];
    const state = record['state'];
    const kind = finding['kind'];
    const subject = finding['subject'];
    const action = finding['action'];
    const sightings = finding['sightings'];
    if (typeof findingId !== 'string' || !REQUEST_ID_PATTERN.test(findingId)) {
      return failure('malformed');
    }
    if (!isReaperFindingKind(kind) || !isReaperFindingAction(action)) {
      return failure('malformed');
    }
    if (state !== 'open' || !isNonNegativeSafeInteger(revision) || !isNonNegativeSafeInteger(sightings)) {
      return failure('malformed');
    }
    if (typeof subject !== 'string') {
      return failure('malformed');
    }
    const firstSightingIso = parseSighting(finding['firstSightingIso']);
    const lastSightingIso = parseSighting(finding['lastSightingIso']);
    if (firstSightingIso === INVALID_SIGHTING || lastSightingIso === INVALID_SIGHTING) {
      return failure('malformed');
    }
    listed.push({
      findingId,
      kind,
      subject,
      action,
      state: 'open',
      sightings,
      firstSightingIso,
      lastSightingIso,
      revision,
    });
  }
  return { ok: true, value: listed };
}

async function listFindings(
  deps: ListReaperFindingsDependencies,
  limit: number,
): Promise<ListReaperFindingsResult> {
  const called = callStore(deps.findings);
  if (!called.ok) {
    return unreadable(reasonOfThrown(called.error, deps.isProxy));
  }
  const pending = called.value;
  if (checkNotProxy(pending, deps.isProxy) !== 'no-proxy') {
    ignoreRefusedRejection(pending, deps.isProxy);
    return unreadable('malformed');
  }
  let answer: unknown;
  if (isPlainPromise(pending, deps.isProxy)) {
    const settled = await unwrapStorePromise(pending);
    if (!settled.ok) {
      return unreadable(reasonOfThrown(settled.error, deps.isProxy));
    }
    answer = settled.value;
  } else {
    // A store that answers with the value itself is never awaited: awaiting a
    // value reads its `then` property, which would run a `then` accessor.
    ignoreRefusedRejection(pending, deps.isProxy);
    answer = pending;
  }
  const decoded = decodeRecords(answer, deps.isProxy);
  if (!decoded.ok) {
    return decoded.result;
  }
  const screened = screenSubjects(decoded.value);
  if (!screened.ok) {
    return screened.result;
  }
  const built = buildListed(decoded.value);
  if (!built.ok) {
    return built.result;
  }
  const findings = built.value;
  const total = findings.length;
  return {
    outcome: 'listed',
    store: 'readable',
    findings: findings.slice(0, limit),
    total,
    truncated: total > limit,
  };
}

export class ListReaperFindingsUseCase implements ListReaperFindingsPort {
  constructor(private readonly deps?: ListReaperFindingsDependencies) {}

  async execute(input?: unknown): Promise<ListReaperFindingsResult> {
    return await this.run(input);
  }

  async listReaperFindings(request: ListReaperFindingsRequest): Promise<ListReaperFindingsResult> {
    return await this.run(request);
  }

  private async run(input: unknown): Promise<ListReaperFindingsResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListReaperFindingsUseCase');
    }
    const parsed = parseRequest(input, this.deps.isProxy);
    if (!parsed.ok) {
      return { outcome: 'rejected', reason: parsed.reason };
    }
    return await listFindings(this.deps, parsed.limit);
  }
}
