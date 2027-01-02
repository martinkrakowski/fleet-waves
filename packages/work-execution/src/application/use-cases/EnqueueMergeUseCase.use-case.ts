// @generated use-case scaffold — refined for lane DT4.
import { repositorySpellings, snapshotPlainData, type IsProxy, type PlainDataSnapshot } from '@fleet/shared';
import type { MergeQueueEnqueueCommand, MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { MergeEnqueueDecision } from '../../domain/merge-queue-operations.js';
import type { EnqueueMergePort } from '../ports/in/EnqueueMergePort.in-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../ports/out/KillallTrainPausePort.out-port.js';
import type { LandAdoptionRepositoryPort } from '../ports/out/LandAdoptionRepositoryPort.out-port.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { isTrainStepBlocked } from './chain-pass-halt.js';

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const COMMAND_KEYS = [
  'repository', 'pullRequest', 'headOid', 'tier', 'enqueuedBy', 'runId',
  'entryId', 'successorEntryId', 'enqueuedAtIso', 'deadlineIso',
] as const;
const REPOSITORY_KEYS = ['owner', 'repo'] as const;
const ENQUEUED_BY = ['conductor', 'cli', 'adopt', 'operator'] as const;
/** One bounded snapshot per enqueue command; the command declares no array. */
const REQUEST_LIMITS = Object.freeze({
  maxDepth: 3,
  maxKeys: 16,
  maxArrayLength: 0,
  maxNodes: 24,
  maxStringLength: 256,
});

/** The verdict of asking the adoption store about one pull request. */
export type AdoptionVerdict = 'clear' | 'adopted-live' | 'adoption-unreadable';

export type AdoptionsGuard = {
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

/**
 * Ask the adoption store under every accepted spelling of the target's
 * repository and give the first verdict that is not `clear`. A missing record
 * and an absent or `shadow` mode are clear; `live` is `adopted-live`; any other
 * answer, a digest that is not 64 hex or a throw fails closed as
 * `adoption-unreadable`. This function never throws.
 */
export async function readAdoptionVerdict(
  target: Pick<MergeQueueEnqueueCommand, 'repository' | 'pullRequest'>,
  adoptions: AdoptionsGuard,
): Promise<AdoptionVerdict> {
  const slug = `${target.repository.owner}/${target.repository.repo}`;
  for (const spelling of repositorySpellings(slug)) {
    let digest: string;
    try {
      digest = adoptions.repositoryDigest(spelling);
    } catch {
      return 'adoption-unreadable';
    }
    if (typeof digest !== 'string' || !HEX_DIGEST.test(digest)) return 'adoption-unreadable';
    let answer: unknown;
    try {
      answer = await adoptions.store.read({ repositoryDigest: digest, pullRequest: target.pullRequest });
    } catch {
      return 'adoption-unreadable';
    }
    try {
      const envelope = snapshotPlainDataRecord(answer);
      if (envelope === null) return 'adoption-unreadable';
      const status = envelope['status'];
      if (status === 'missing') continue;
      if (status !== 'ok') return 'adoption-unreadable';
      // The repository adapter owns the stored record's single boundary decode.
      const record = envelope['record'];
      if (!isPlainRecord(record)) return 'adoption-unreadable';
      const mode = record['mode'];
      if (mode === undefined || mode === 'shadow') continue;
      if (mode === 'live') return 'adopted-live';
      return 'adoption-unreadable';
    } catch {
      return 'adoption-unreadable';
    }
  }
  return 'clear';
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
      copy.enqueuedBy !== 'adopt' &&
      (await readAdoptionVerdict(copy, this.deps.adoptions)) !== 'clear'
    ) {
      return { outcome: 'refused', reason: 'adopted-live' };
    }
    return this.deps.queue.enqueueMergeEntry(copy);
  }
}
