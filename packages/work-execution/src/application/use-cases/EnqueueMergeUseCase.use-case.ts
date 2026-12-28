// @generated use-case scaffold — refined for lane DT4.
import { repositorySpellings, snapshotPlainData, type IsProxy, type PlainDataSnapshot } from '@fleet/shared';
import type { MergeQueueEnqueueCommand, MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeEnqueueDecision } from '../../domain/merge-queue-operations.js';
import type { EnqueueMergePort } from '../ports/in/EnqueueMergePort.in-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../ports/out/KillallTrainPausePort.out-port.js';
import type { LandAdoptionRepositoryPort } from '../ports/out/LandAdoptionRepositoryPort.out-port.js';
import { readLandAdoption } from '../../domain/land-adoption.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { isTrainStepBlocked } from './chain-pass-halt.js';

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const COMMAND_KEYS = [
  'repository', 'pullRequest', 'headOid', 'tier', 'enqueuedBy', 'runId',
  'entryId', 'successorEntryId', 'enqueuedAtIso', 'deadlineIso',
] as const;
const REPOSITORY_KEYS = ['owner', 'repo'] as const;
const ENQUEUED_BY = ['conductor', 'cli', 'adopt'] as const;
/** One bounded snapshot per enqueue command; the command declares no array. */
const REQUEST_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 24,
  maxStringLength: 256,
});

type AdoptionsGuard = {
  readonly store: Pick<LandAdoptionRepositoryPort, 'read'>;
  readonly repositoryDigest: (spelling: string) => string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validRepository(value: unknown): value is { readonly owner: string; readonly repo: string } {
  if (!isPlainRecord(value) || !exactKeys(value, REPOSITORY_KEYS)) return false;
  const { owner, repo } = value;
  return (
    typeof owner === 'string' && typeof repo === 'string' &&
    REPOSITORY_SEGMENT_PATTERN.test(owner) && REPOSITORY_SEGMENT_PATTERN.test(repo) &&
    owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..'
  );
}

function validCommandFields(raw: Record<string, unknown>): boolean {
  return (
    typeof raw['pullRequest'] === 'number' && Number.isSafeInteger(raw['pullRequest']) && raw['pullRequest'] >= 1 &&
    typeof raw['headOid'] === 'string' &&
    typeof raw['tier'] === 'number' &&
    typeof raw['enqueuedBy'] === 'string' && (ENQUEUED_BY as readonly string[]).includes(raw['enqueuedBy']) &&
    (raw['runId'] === null || typeof raw['runId'] === 'string') &&
    typeof raw['entryId'] === 'string' &&
    typeof raw['successorEntryId'] === 'string' &&
    typeof raw['enqueuedAtIso'] === 'string' &&
    typeof raw['deadlineIso'] === 'string'
  );
}

/** Whether the injected detector accepts a fresh plain object rather than flagging every value. */
function detectorAcceptsPlainObject(isProxy: IsProxy): boolean {
  try {
    return isProxy({}) === false;
  } catch {
    return false;
  }
}

/** The one bounded snapshot, judged and queued as the same frozen copy. */
function asCommand(snapshot: PlainDataSnapshot): MergeQueueEnqueueCommand | null {
  if (!snapshot.ok || !isPlainRecord(snapshot.value) || !exactKeys(snapshot.value, COMMAND_KEYS)) return null;
  const raw = snapshot.value;
  if (!validRepository(raw['repository']) || !validCommandFields(raw)) return null;
  return Object.freeze({
    repository: raw['repository'],
    pullRequest: raw['pullRequest'] as number,
    headOid: raw['headOid'] as string,
    tier: raw['tier'] as number,
    enqueuedBy: raw['enqueuedBy'] as MergeQueueEnqueueCommand['enqueuedBy'],
    runId: raw['runId'] as string | null,
    entryId: raw['entryId'] as string,
    successorEntryId: raw['successorEntryId'] as string,
    enqueuedAtIso: raw['enqueuedAtIso'] as string,
    deadlineIso: raw['deadlineIso'] as string,
  });
}

/** Whether one spelling's adoption answer allows another enqueuer. */
function adoptionAllows(answer: unknown, isProxy: IsProxy): boolean {
  try {
    const envelope = snapshotPlainDataRecord(answer);
    if (envelope === null) return false;
    const status = envelope['status'];
    if (status === 'missing') return true;
    if (status !== 'ok') return false;
    // The store owns the stored record's decoding; reading the answer's record
    // through the same reader means a malformed record never reads as absent.
    const read = readLandAdoption(envelope['record'], isProxy);
    return read.ok && (read.record.mode === undefined || read.record.mode === 'shadow');
  } catch {
    return false;
  }
}

/**
 * A pull request adopted live is landed only by the adoption path. Every
 * accepted spelling of its repository is checked; a missing record, an absent
 * or `shadow` mode admits, and any unreadable, unknown-version or malformed
 * answer fails closed.
 */
async function isAdoptionBlocked(
  copy: MergeQueueEnqueueCommand,
  adoptions: AdoptionsGuard,
  isProxy: IsProxy,
): Promise<boolean> {
  if (copy.enqueuedBy === 'adopt') return false;
  const slug = `${copy.repository.owner}/${copy.repository.repo}`;
  for (const spelling of repositorySpellings(slug)) {
    let digest: string;
    try {
      digest = adoptions.repositoryDigest(spelling);
    } catch {
      return true;
    }
    if (typeof digest !== 'string' || !HEX_DIGEST.test(digest)) return true;
    let answer: unknown;
    try {
      answer = await adoptions.store.read({ repositoryDigest: digest, pullRequest: copy.pullRequest });
    } catch {
      return true;
    }
    if (!adoptionAllows(answer, isProxy)) return true;
  }
  return false;
}

/** Enqueue one pull request head; validates the request envelope before delegating. */
export class EnqueueMergeUseCase implements EnqueueMergePort {
  constructor(
    private readonly deps: {
      readonly queue: MergeQueueRepositoryPort;
      /** KA3-1: the conductor halt; absent or null reads as not halted here. */
      readonly halt?: Pick<ConductorHaltPort, 'read'> | null;
      /** KA3-1: the killall halt marker; absent or without `read` reads as not halted. */
      readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
      /** KA3-1: the killall train pause; absent reads as not paused. */
      readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'> | null;
      /** The trusted Proxy detector (`types.isProxy`, bound in
       * infrastructure), so a Proxy port is refused before its traps run.
       * Required: there is no neutral default. */
      readonly isProxy: IsProxy;
      /** Optional live-adoption guard; absent leaves the enqueue unchanged. */
      readonly adoptions?: AdoptionsGuard | null;
    },
  ) {}

  async enqueue(request: MergeQueueEnqueueCommand): Promise<MergeEnqueueDecision> {
    const snapshot = snapshotPlainData(request, this.deps.isProxy, REQUEST_LIMITS);
    if (!snapshot.ok) {
      // A detector that flags even a fresh plain object is unusable, so every
      // port read through it fails closed as `halted`. A genuine Proxy request
      // with a working detector is an invalid request before any read.
      if (!detectorAcceptsPlainObject(this.deps.isProxy)) {
        return { outcome: 'refused', reason: 'halted' };
      }
      return { outcome: 'refused', reason: 'invalid-repository' };
    }
    const copy = asCommand(snapshot);
    if (copy === null) {
      return { outcome: 'refused', reason: 'invalid-repository' };
    }
    // KA3-1, fail closed: a halted conductor, a halted killall marker or a
    // paused merge train refuses the enqueue before the queue is touched.
    if (await isTrainStepBlocked(this.deps, false, this.deps.isProxy)) {
      return { outcome: 'refused', reason: 'halted' };
    }
    if (
      this.deps.adoptions !== undefined && this.deps.adoptions !== null &&
      await isAdoptionBlocked(copy, this.deps.adoptions, this.deps.isProxy)
    ) {
      return { outcome: 'refused', reason: 'adopted-live' };
    }
    return this.deps.queue.enqueueMergeEntry(copy);
  }
}
