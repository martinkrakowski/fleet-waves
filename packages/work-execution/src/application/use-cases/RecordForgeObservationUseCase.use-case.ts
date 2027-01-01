// The forge observation sync (work-board plan §3.4).
/**
 * RecordForgeObservationUseCase reads each target repository once, saves one
 * observation under the store's compare-and-set, and only then writes what the
 * sighting implies: a merge record per merged pull request, and the state of
 * each open or closed one to the owner items.
 *
 * The clock is read once, before the forge: that instant is the observation's
 * revision and travels with every owner-item update. A sync that was overtaken
 * between its save and its updates would leave an older state behind, so after
 * the updates it reads the stored observation again and applies a newer one
 * whose merge has a durable record. A named pull request is folded into the
 * stored observation and saved under the same compare-and-set before it is
 * applied, so a sync that reads the same pull request in between cannot write
 * its own older state back. The pull requests the named read did not see keep
 * their place in the stored observation.
 *
 * Every open merge item is settled from here: a pull request that an open item
 * waits for is read by its number when the listing does not hold it, however
 * long ago it ended and whether or not its merge is already recorded.
 *
 * It opens no owner item: a merge item exists because somebody waits for that
 * merge, and only the owner-item rules close or reopen it.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  FORGE_OBSERVATION_LIMITS,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  ForgeObservation,
  type ForgeObservationPullRequestRecord,
  type ForgeObservationRecord,
} from '../../domain/entities/ForgeObservation.js';
import { MERGE_RECORD_SCHEMA_VERSION } from '../../domain/entities/MergeRecord.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { PLAN_PROJECT_ID_PATTERN } from '../../domain/lane-plan-records.js';
import { pullRequestRefError } from '../../domain/lane-plan-sidecar.js';
import type {
  ForgeRepositorySync,
  ForgeSyncProblem,
  RecordForgeObservationPort,
  RecordForgeObservationRefusalReason,
  RecordForgeObservationRequest,
  RecordForgeObservationResult,
} from '../ports/in/RecordForgeObservationPort.in-port.js';
import type {
  ForgeObservationRepositoryPort,
  ForgeObservationSaveOutcome,
} from '../ports/out/ForgeObservationRepositoryPort.out-port.js';
import type { ForgeReadPort, ForgeRepositoryRef } from '../ports/out/ForgeReadPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { MergeRecordRepositoryPort } from '../ports/out/MergeRecordRepositoryPort.out-port.js';
import type { OwnerItemsReadPort } from '../ports/out/OwnerItemsReadPort.out-port.js';
import type { OwnerItemsWritePort, ResolvePlanDecisionResult } from '../ports/out/OwnerItemsWritePort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../ports/out/ProjectProfileReadPort.out-port.js';

export interface RecordForgeObservationDependencies {
  readonly forgeRead: Pick<ForgeReadPort, 'listPullRequests' | 'readPullRequest'>;
  readonly observations: Pick<ForgeObservationRepositoryPort, 'saveObservation' | 'findObservation'>;
  readonly mergeRecords: Pick<MergeRecordRepositoryPort, 'saveMergeRecord' | 'listMergeRecords'>;
  readonly links: Pick<LanePlanRepositoryPort, 'listPullRequestLinks'>;
  readonly ownerItems: Pick<OwnerItemsWritePort, 'observePullRequest'>;
  /** The open merge items: the pull requests somebody waits for. */
  readonly ownerItemsRead: Pick<OwnerItemsReadPort, 'readOwnerItems'>;
  readonly profiles: ProjectProfileReadPort;
  /** The trusted Proxy detector used for the request snapshot and the observation. */
  readonly isProxy: IsProxy;
  readonly nowIso: () => string;
  /** How far back ended pull requests are listed; absent means 14 days. */
  readonly mergeWindowDays?: number;
}

const DEFAULT_MERGE_WINDOW_DAYS = 14;
const DAY_MS = 86_400_000;
/** Newer observations applied after an overtaken update before the sync gives up and says so. */
const MAX_NEWER_OBSERVATIONS = 3;
const REQUEST_LIMITS = Object.freeze({ maxDepth: 2, maxKeys: 3, maxArrayLength: 0, maxNodes: 8 });
const REQUEST_KEYS: readonly string[] = ['projectId', 'pr', 'mergedSinceIso'];

interface Target {
  readonly projectId: string;
  readonly repository: string;
  readonly ref: ForgeRepositoryRef;
  /** The linked pull requests of the repository that have no merge record, newest first. */
  readonly linked: readonly number[];
  /** The pull requests of the repository an open merge item waits for; null when the items could not be read. */
  readonly awaited: readonly number[] | null;
}

/** The pull requests of one read, or null when the forge could not be read in full. */
type PullRequests = readonly ForgeObservationPullRequestRecord[] | null;

/** One repository's running account; each problem is kept once. */
class SyncAccount {
  pullRequests = 0;
  mergeRecords = 0;
  ownerItems = 0;
  readonly problems = new Set<ForgeSyncProblem>();

  constructor(private readonly target: Target) {}

  report(): ForgeRepositorySync {
    const { projectId, repository } = this.target;
    const { pullRequests, mergeRecords, ownerItems } = this;
    return { projectId, repository, pullRequests, mergeRecords, ownerItems, problems: [...this.problems] };
  }
}

function refused(reason: RecordForgeObservationRefusalReason): RecordForgeObservationResult {
  return { outcome: 'refused', reason };
}

/** `owner/repo` as the forge read's ref; null for any other shape. */
function repositoryRef(repository: string): ForgeRepositoryRef | null {
  const [owner, repo, ...rest] = repository.split('/');
  return owner && repo && rest.length === 0 ? { owner, repo } : null;
}

function sameRepository(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function pullRequestKey(repository: string, number: number): string {
  return `${repository.toLowerCase()}#${number}`;
}

/** Reads the untrusted request once; null for anything but the declared shape. */
function parseRequest(input: unknown, isProxy: IsProxy): RecordForgeObservationRequest | null {
  const snapshot = snapshotPlainData(input, isProxy, REQUEST_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  const request = snapshot.value as Record<string, unknown>;
  if (!Object.keys(request).every((key) => REQUEST_KEYS.includes(key))) return null;
  const { projectId, pr, mergedSinceIso } = request;
  if (projectId !== undefined && (typeof projectId !== 'string' || !PLAN_PROJECT_ID_PATTERN.test(projectId))) {
    return null;
  }
  if (pr !== undefined) {
    if (pullRequestRefError('pr', pr) !== null) return null;
    if (repositoryRef((pr as { readonly repository: string }).repository) === null) return null;
  }
  if (mergedSinceIso !== undefined && !isCanonicalIso(mergedSinceIso)) return null;
  return request as RecordForgeObservationRequest;
}

export class RecordForgeObservationUseCase implements RecordForgeObservationPort {
  constructor(private readonly deps?: RecordForgeObservationDependencies) {}

  async execute(input: unknown): Promise<RecordForgeObservationResult> {
    return this.recordForgeObservation(input as RecordForgeObservationRequest);
  }

  async recordForgeObservation(input: RecordForgeObservationRequest): Promise<RecordForgeObservationResult> {
    const deps = this.deps;
    if (!deps) {
      throw new Error('Not implemented: RecordForgeObservationUseCase');
    }
    const request = parseRequest(input, deps.isProxy);
    if (request === null) return refused('invalid-request');
    const nowIso = readClock(deps);
    if (nowIso === null) return refused('invalid-clock');

    const targets = await resolveTargets(deps, request);
    if (typeof targets === 'string') return refused(targets);

    const windowMs = (deps.mergeWindowDays ?? DEFAULT_MERGE_WINDOW_DAYS) * DAY_MS;
    const mergedSince = request.mergedSinceIso ?? new Date(Date.parse(nowIso) - windowMs).toISOString();
    const repositories: ForgeRepositorySync[] = [];
    for (const target of targets) {
      const account = new SyncAccount(target);
      if (request.pr === undefined) {
        await syncRepository(deps, target, mergedSince, nowIso, account);
      } else {
        await syncOnePullRequest(deps, target, request.pr.number, nowIso, account);
      }
      repositories.push(account.report());
    }
    return repositories.every((repository) => repository.problems.length === 0)
      ? { outcome: 'recorded', repositories }
      : { outcome: 'unavailable', reason: 'sync-incomplete', repositories };
  }
}

function readClock(deps: RecordForgeObservationDependencies): string | null {
  try {
    const nowIso: unknown = deps.nowIso();
    return isCanonicalIso(nowIso) ? nowIso : null;
  } catch {
    return null;
  }
}

/** The active projects the request names, each with its open links; everything is read before the forge is. */
async function resolveTargets(
  deps: RecordForgeObservationDependencies,
  request: RecordForgeObservationRequest,
): Promise<readonly Target[] | RecordForgeObservationRefusalReason> {
  let profiles: readonly ProjectProfileView[];
  try {
    if (request.projectId !== undefined) {
      const profile = await deps.profiles.readProjectProfile(request.projectId);
      profiles = profile === null ? [] : [profile];
    } else {
      const listed = await deps.profiles.listActiveProfiles?.();
      if (!Array.isArray(listed)) return 'profiles-unreadable';
      profiles = listed;
    }
  } catch {
    return 'profiles-unreadable';
  }
  profiles = profiles.filter((profile) => profile.status === 'active');
  if (profiles.length === 0) return 'project-not-active';

  const pr = request.pr;
  if (pr !== undefined) {
    profiles = profiles.filter((profile) => sameRepository(profile.repository, pr.repository));
    if (profiles.length === 0) return 'repository-not-registered';
    if (profiles.length > 1) return 'repository-ambiguous';
  }

  const targets: Target[] = [];
  try {
    const waiting = pr === undefined ? await readAwaitedPullRequests(deps) : [];
    const merges = pr === undefined ? await deps.mergeRecords.listMergeRecords() : [];
    const merged = new Set(merges.map((record) => pullRequestKey(record.repository, record.number)));
    for (const { projectId, repository } of profiles) {
      const ref = repositoryRef(repository);
      if (ref === null) return 'repository-not-registered';
      const links = pr === undefined ? await deps.links.listPullRequestLinks(projectId) : [];
      const linked = links
        .filter((link) => sameRepository(link.repository, repository))
        .filter((link) => !merged.has(pullRequestKey(link.repository, link.number)))
        .map((link) => link.number)
        .sort((left, right) => right - left);
      const awaited = waiting === null
        ? null
        : waiting
            .filter((entry) => entry.projectId === projectId && sameRepository(entry.repository, repository))
            .map((entry) => entry.number);
      targets.push({ projectId, repository, ref, linked: [...new Set(linked)], awaited });
    }
  } catch {
    return 'links-unreadable';
  }
  return targets;
}

/** Every pull request an open merge item names; null when the items could not be read in full. */
async function readAwaitedPullRequests(
  deps: RecordForgeObservationDependencies,
): Promise<readonly { readonly projectId: string; readonly repository: string; readonly number: number }[] | null> {
  try {
    const read = await deps.ownerItemsRead.readOwnerItems();
    if (read.outcome !== 'read') return null;
    return read.items
      .filter((item) => item.kind === 'merge' && item.state === 'open')
      .flatMap(({ projectId, refs }) =>
        refs.flatMap((ref) =>
          ref.kind === 'pr' ? [{ projectId, repository: ref.repository, number: ref.number }] : [],
        ),
      );
  } catch {
    return null;
  }
}

/** A repository scan: one observation, and its consequences only after the store accepted it. */
async function syncRepository(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  const read = await readRepository(deps, target, mergedSince, account);
  let observation = read === null ? null : createObservation(deps, target, readAtIso, read);
  const pullRequests = observation === null ? null : observation.toRecord().pullRequests;
  if (observation === null) {
    // An unread forge is stored as unavailable, never as an empty or partial read.
    account.problems.add('forge-read-unavailable');
    observation = createObservation(deps, target, readAtIso, null);
  }
  if (observation === null) {
    account.problems.add('observation-refused');
    return;
  }
  try {
    const saved = await deps.observations.saveObservation({ observation });
    if (saved.outcome !== 'saved') {
      account.problems.add(saved.outcome === 'conflict' ? 'observation-conflict' : 'observation-refused');
      return;
    }
  } catch {
    account.problems.add('observation-not-saved');
    return;
  }
  if (pullRequests !== null) await applyPullRequests(deps, target, pullRequests, readAtIso, account);
}

/**
 * One named pull request: it is folded into the stored observation and saved under the
 * store's compare-and-set before it is applied, so a sync that runs in between cannot
 * write an older state back over the state this read saw. Two stored states are decided
 * before that fold: a stored merge is final, and a stored listing that failed stays
 * visible while the named read is applied on its own.
 */
async function syncOnePullRequest(
  deps: RecordForgeObservationDependencies,
  target: Target,
  number: number,
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  const read = await readByNumber(deps, target, number);
  if (typeof read === 'string') {
    account.problems.add(read === 'not-found' ? 'pull-request-not-found' : 'forge-read-unavailable');
    return;
  }
  // One pull request was read, whatever the observation store makes of it.
  account.pullRequests = 1;
  // A named read passes the same ForgeObservation.create validation as a listed read before it
  // is folded, compared or applied; an invalid one is unavailable, never a partial observation.
  const validated = createObservation(deps, target, readAtIso, [read]);
  if (validated === null) {
    account.problems.add('forge-read-unavailable');
    return;
  }
  const validRead = validated.toRecord().pullRequests[0];
  let stored: ForgeObservationRecord | null;
  try {
    stored = await deps.observations.findObservation(target.projectId, target.repository);
  } catch {
    account.problems.add('observation-not-saved');
    return;
  }
  if (storedMergeIsFinal(stored, validRead)) {
    return;
  }
  if (storedListingFailed(stored)) {
    await applyReadOverFailedListing(deps, target, stored, validRead, readAtIso, account);
    return;
  }
  const observation = createObservation(deps, target, readAtIso, foldedPullRequests(stored, validRead));
  if (observation === null) {
    account.problems.add('observation-refused');
    return;
  }
  let saved: ForgeObservationSaveOutcome;
  try {
    saved = await deps.observations.saveObservation({
      observation,
      expectedReadAtIso: stored?.readAtIso ?? null,
    });
  } catch {
    account.problems.add('observation-not-saved');
    return;
  }
  if (saved.outcome === 'conflict') {
    // Another observation was stored first: the stored observation and the owner item stay as they
    // were, and the report says that this read was not applied, as a full sync does.
    account.problems.add('observation-conflict');
    return;
  }
  if (saved.outcome === 'refused') {
    account.problems.add('observation-refused');
    return;
  }
  await applyPullRequests(deps, target, [validRead], readAtIso, account);
}

/**
 * The stored observation holds the named pull request as merged: a merge is final, so a
 * read that says open or closed leaves the stored entry exactly as it is.
 */
function storedMergeIsFinal(
  stored: ForgeObservationRecord | null,
  read: ForgeObservationPullRequestRecord,
): boolean {
  if (stored?.outcome !== 'read') return false;
  const previous = stored.pullRequests.find((entry) => entry.number === read.number);
  if (previous?.state !== 'merged') return false;
  return read.state === 'open' || read.state === 'closed';
}

/** The stored observation is a listing that failed: one named read does not replace it. */
function storedListingFailed(
  stored: ForgeObservationRecord | null,
): stored is ForgeObservationRecord & { readonly outcome: 'unavailable' } {
  return stored !== null && stored.outcome === 'unavailable';
}

/**
 * A stored listing that failed stays visible: the named read does not replace it with a
 * whole read observation. A newer read is applied on its own; an older one conflicts with
 * the stored observation and is not applied at all.
 *
 * A full sync, in this process or another, may store a newer observation before this read
 * is applied. That needs no further check: the forge never reopens a merged pull request,
 * so a merge this read saw stays true whatever is stored later, and its record is
 * create-if-absent. An open or closed state is corrected by `updateOwnerItems`, which
 * reads the stored observation again and applies a newer one on top.
 */
async function applyReadOverFailedListing(
  deps: RecordForgeObservationDependencies,
  target: Target,
  stored: ForgeObservationRecord,
  read: ForgeObservationPullRequestRecord,
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  if (readAtIso <= stored.readAtIso) {
    account.problems.add('observation-conflict');
    return;
  }
  await applyPullRequests(deps, target, [read], readAtIso, account);
}

/**
 * The named pull request is folded into the stored observation: the other stored pull
 * requests keep their place and their values, and the named one is replaced in place or
 * appended. When the named entry is already stored, its title is kept; its CI state is
 * kept only while the head is the same, because a new head has not been tested yet.
 * Nothing was stored: the named read is the whole observation. A stored merge that the
 * read contradicts and a stored listing that failed are decided before this fold.
 */
function foldedPullRequests(
  stored: ForgeObservationRecord | null,
  read: ForgeObservationPullRequestRecord,
): readonly ForgeObservationPullRequestRecord[] {
  if (stored?.outcome !== 'read') return [read];
  const previous = stored.pullRequests.find((entry) => entry.number === read.number);
  if (previous === undefined) return [...stored.pullRequests, read];
  const folded: ForgeObservationPullRequestRecord = {
    number: read.number,
    state: read.state,
    headSha: read.headSha,
    headRef: read.headRef,
    baseRef: read.baseRef,
    title: previous.title,
    mergedAtIso: read.mergedAtIso,
    closedAtIso: read.closedAtIso,
    ciState: read.headSha === previous.headSha ? previous.ciState : 'unknown',
  };
  return stored.pullRequests.map((entry) => (entry.number === read.number ? folded : entry));
}

function createObservation(
  deps: RecordForgeObservationDependencies,
  target: Target,
  readAtIso: string,
  pullRequests: PullRequests,
): ForgeObservation | null {
  const created = ForgeObservation.create(
    {
      schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
      projectId: target.projectId,
      repository: target.repository,
      readAtIso,
      ...(pullRequests === null ? { outcome: 'unavailable', reason: 'forge-read-unavailable' } : { outcome: 'read' }),
      pullRequests: pullRequests ?? [],
    },
    deps.isProxy,
  );
  return created.success ? created.value : null;
}

/** The listing, plus each awaited or linked pull request it does not hold; null when any read failed. */
async function readRepository(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  account: SyncAccount,
): Promise<PullRequests> {
  const pullRequests: ForgeObservationPullRequestRecord[] = [];
  try {
    const listed = await deps.forgeRead.listPullRequests?.({ repository: target.ref, mergedSince });
    if (listed?.outcome !== 'listed') return null;
    pullRequests.push(...listed.pullRequests);
  } catch {
    return null;
  }
  const held = new Set(pullRequests.map((pullRequest) => pullRequest.number));
  // The listing is still worth recording when the items could not be read; the report says what was left.
  if (target.awaited === null) account.problems.add('owner-items-not-read');
  for (const number of new Set([...(target.awaited ?? []), ...target.linked])) {
    if (held.has(number)) continue;
    if (pullRequests.length >= FORGE_OBSERVATION_LIMITS.maxPullRequests) {
      // One observation holds no more; the merges recorded now make room for the rest next time.
      account.problems.add('linked-pull-requests-left');
      break;
    }
    const read = await readByNumber(deps, target, number);
    if (read === 'unavailable') return null;
    // A linked pull request that disappeared from the forge is skipped by a bare sync.
    if (read !== 'not-found') pullRequests.push(read);
  }
  account.pullRequests = pullRequests.length;
  return pullRequests;
}

/** A single read carries neither a title nor a CI state, so both stay unknown. */
async function readByNumber(
  deps: RecordForgeObservationDependencies,
  target: Target,
  number: number,
): Promise<ForgeObservationPullRequestRecord | 'not-found' | 'unavailable'> {
  try {
    const read = await deps.forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository: target.ref });
    if (read.outcome !== 'found') return read.outcome === 'not-found' ? 'not-found' : 'unavailable';
    const { state, headSha, headRef, baseRef, mergedAtIso, closedAtIso } = read.pullRequest;
    return { number, state, headSha, headRef, baseRef, title: null, mergedAtIso, closedAtIso, ciState: 'unknown' };
  } catch {
    return 'unavailable';
  }
}

async function applyPullRequests(
  deps: RecordForgeObservationDependencies,
  target: Target,
  pullRequests: readonly ForgeObservationPullRequestRecord[],
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  account.pullRequests = pullRequests.length;
  const mergedRecorded = new Set<number>();
  for (const pullRequest of pullRequests) {
    if (pullRequest.state === 'merged' && await saveMerge(deps, target, pullRequest, readAtIso, account)) {
      mergedRecorded.add(pullRequest.number);
    }
  }
  await updateOwnerItems(deps, target, pullRequests, readAtIso, account, mergedRecorded);
}

/** True when the merge record store accepted the sighting (created, unchanged or merger-upgraded). */
async function saveMerge(
  deps: RecordForgeObservationDependencies,
  target: Target,
  pullRequest: ForgeObservationPullRequestRecord,
  readAtIso: string,
  account: SyncAccount,
): Promise<boolean> {
  try {
    const saved = await deps.mergeRecords.saveMergeRecord({
      schemaVersion: MERGE_RECORD_SCHEMA_VERSION,
      repository: target.repository,
      number: pullRequest.number,
      headSha: pullRequest.headSha,
      mergedAtIso: pullRequest.mergedAtIso as string,
      firstSeenAtIso: readAtIso,
      source: 'forge-observation',
      merger: 'unknown',
    });
    if (saved.outcome === 'created' || saved.outcome === 'unchanged' || saved.outcome === 'merger-upgraded') {
      if (saved.outcome === 'created') account.mergeRecords += 1;
      return true;
    }
    if (saved.outcome === 'integrity-conflict') account.problems.add('merge-record-conflict');
    else if (saved.outcome === 'refused') account.problems.add('merge-record-not-saved');
  } catch {
    account.problems.add('merge-record-not-saved');
  }
  return false;
}

function pullRequestsToSend(
  pullRequests: readonly ForgeObservationPullRequestRecord[],
  mergedRecorded: ReadonlySet<number>,
): Set<number> {
  const sent = new Set<number>();
  for (const { number, state } of pullRequests) {
    if (state !== 'merged' || mergedRecorded.has(number)) sent.add(number);
  }
  return sent;
}

async function sendOwnerItemStates(
  deps: RecordForgeObservationDependencies,
  target: Target,
  states: readonly ForgeObservationPullRequestRecord[],
  sent: ReadonlySet<number>,
  observedAtIso: string,
  durableMerges: Set<number>,
  account: SyncAccount,
): Promise<void> {
  for (const pullRequest of states) {
    const { number, state } = pullRequest;
    if (!sent.has(number)) continue;
    if (state === 'merged' && !durableMerges.has(number)) {
      const saved = await saveMerge(deps, target, pullRequest, observedAtIso, account);
      if (!saved) continue;
      durableMerges.add(number);
    }
    await updateOwnerItem(deps, target, number, state, observedAtIso, account);
  }
}

type NextObservation =
  | { readonly outcome: 'newer'; readonly observation: ForgeObservationRecord }
  | { readonly outcome: 'done' }
  | { readonly outcome: 'superseded' };

async function nextStoredObservation(
  deps: RecordForgeObservationDependencies,
  target: Target,
  observedAtIso: string,
): Promise<NextObservation> {
  let stored: ForgeObservationRecord | null;
  try {
    stored = await deps.observations.findObservation(target.projectId, target.repository);
  } catch {
    return { outcome: 'superseded' };
  }
  if (stored === null || stored.readAtIso <= observedAtIso) return { outcome: 'done' };
  if (stored.outcome !== 'read') return { outcome: 'superseded' };
  return { outcome: 'newer', observation: stored };
}

/**
 * Tells the owner items each observed open, closed or recorded merged state, then reads the stored
 * observation again. A newer one means another sync ran in between and may have written before this
 * one did, so its states are applied on top. A newer merged state is saved as a merge record before
 * it is sent: only an accepted save may close the merge item.
 */
async function updateOwnerItems(
  deps: RecordForgeObservationDependencies,
  target: Target,
  pullRequests: readonly ForgeObservationPullRequestRecord[],
  readAtIso: string,
  account: SyncAccount,
  mergedRecorded: ReadonlySet<number>,
): Promise<void> {
  const sent = pullRequestsToSend(pullRequests, mergedRecorded);
  if (sent.size === 0) return;
  const durableMerges = new Set(mergedRecorded);
  let states = pullRequests;
  let observedAtIso = readAtIso;
  for (let newer = 0; newer <= MAX_NEWER_OBSERVATIONS; newer += 1) {
    await sendOwnerItemStates(deps, target, states, sent, observedAtIso, durableMerges, account);
    const next = await nextStoredObservation(deps, target, observedAtIso);
    if (next.outcome === 'done') return;
    if (next.outcome === 'superseded') break;
    states = next.observation.pullRequests;
    observedAtIso = next.observation.readAtIso;
  }
  account.problems.add('observation-superseded');
}

/**
 * Resolved counts as a write; unchanged, not-found and state refusals are clean no-ops.
 * A clock refusal is a clean no-op only for a non-merged state: a merged item must be settled.
 */
function isCleanOwnerItemAnswer(
  answer: ResolvePlanDecisionResult | undefined,
  state: 'open' | 'closed' | 'merged',
): boolean {
  if (answer === undefined) return false;
  if (answer.outcome === 'resolved' || answer.outcome === 'unchanged' || answer.outcome === 'not-found') return true;
  return answer.outcome === 'refused' && (answer.code === 'state' || (answer.code === 'clock' && state !== 'merged'));
}

async function updateOwnerItem(
  deps: RecordForgeObservationDependencies,
  target: Target,
  number: number,
  state: 'open' | 'closed' | 'merged',
  observedAtIso: string,
  account: SyncAccount,
): Promise<void> {
  try {
    const answer = await deps.ownerItems.observePullRequest?.({
      projectId: target.projectId,
      repository: target.repository,
      number,
      state,
      source: state === 'merged' ? 'merge-record' : 'forge-observation',
      observedAtIso,
    });
    if (answer?.outcome === 'resolved') {
      account.ownerItems += 1;
      return;
    }
    if (isCleanOwnerItemAnswer(answer, state)) return;
    if (state === 'merged' && answer?.outcome === 'refused' && answer.code === 'clock') {
      await settleMergedClockRefusal(deps, target, number, observedAtIso, account);
      return;
    }
    account.problems.add('owner-item-not-updated');
  } catch {
    account.problems.add('owner-item-not-updated');
  }
}

/**
 * A merged item refused the observation as older than its last change: try once more with the
 * newest instant available from the clock or the stored observation, strictly newer than the
 * refused one. Nothing strictly newer, or any refusal of the retry, is reported as a problem.
 */
async function settleMergedClockRefusal(
  deps: RecordForgeObservationDependencies,
  target: Target,
  number: number,
  observedAtIso: string,
  account: SyncAccount,
): Promise<void> {
  let stored: ForgeObservationRecord | null;
  try {
    stored = await deps.observations.findObservation(target.projectId, target.repository);
  } catch {
    stored = null;
  }
  const candidates = [readClock(deps), stored?.readAtIso].filter(
    (instant): instant is string => isCanonicalIso(instant) && instant > observedAtIso,
  );
  const newerIso = candidates.reduce<string | null>(
    (left, right) => (left === null || right > left ? right : left),
    null,
  );
  if (newerIso === null) {
    account.problems.add('owner-item-not-updated');
    return;
  }
  const retry = await deps.ownerItems.observePullRequest?.({
    projectId: target.projectId,
    repository: target.repository,
    number,
    state: 'merged',
    source: 'merge-record',
    observedAtIso: newerIso,
  });
  if (retry?.outcome === 'resolved') account.ownerItems += 1;
  else if (!isCleanOwnerItemAnswer(retry, 'merged')) account.problems.add('owner-item-not-updated');
}
