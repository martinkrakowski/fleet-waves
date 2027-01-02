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
 * Every merge item is settled from here, and apart from the listing: a pull
 * request that an item waits for is read by its number when the listing could
 * not be read or does not hold it. It is read under the repository the item
 * names, which after a rename is not the one the project profile names; that
 * repository must then be named by a stored work order of the same project.
 *
 * It opens no owner item: a merge item exists because somebody waits for that
 * merge, and only the owner-item rules close or reopen it.
 */

import { repositoryKey, sameRepository, snapshotPlainData, type IsProxy } from '@fleet/shared';

import {
  FORGE_OBSERVATION_LIMITS,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  ForgeObservation,
  type ForgeObservationPullRequestRecord,
  type ForgeObservationRecord,
} from '../../domain/entities/ForgeObservation.js';
import { parseForgeRepositoryCoordinates } from '../../domain/held-work-order.js';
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
import {
  MAX_MERGE_RECORD_BACKFILL,
  type ForgeReadPort,
  type ForgeRepositoryRef,
  type MergedPullRequestSinceSummary,
} from '../ports/out/ForgeReadPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { MergeRecordRepositoryPort } from '../ports/out/MergeRecordRepositoryPort.out-port.js';
import type { AwaitedMerge, AwaitedMergesReader } from '../ports/out/OwnerItemsReadPort.out-port.js';
import type { OwnerItemsWritePort, ResolvePlanDecisionResult } from '../ports/out/OwnerItemsWritePort.out-port.js';
import type { ProjectProfileReadPort, ProjectProfileView } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export interface RecordForgeObservationDependencies {
  readonly forgeRead: Pick<ForgeReadPort, 'listPullRequests' | 'readPullRequest'> &
    Partial<Pick<ForgeReadPort, 'listMergedPullRequestsSince'>>;
  readonly observations: Pick<ForgeObservationRepositoryPort, 'saveObservation' | 'findObservation'>;
  readonly mergeRecords: Pick<MergeRecordRepositoryPort, 'saveMergeRecord' | 'listMergeRecords'>;
  readonly links: Pick<LanePlanRepositoryPort, 'listPullRequestLinks'>;
  readonly ownerItems: Pick<OwnerItemsWritePort, 'observePullRequest'>;
  /** The merge items: the pull requests somebody waits for. */
  readonly ownerItemsRead: AwaitedMergesReader;
  readonly workOrders: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  readonly profiles: ProjectProfileReadPort;
  /** The trusted Proxy detector used for the request snapshot and the observation. */
  readonly isProxy: IsProxy;
  readonly nowIso: () => string;
  /** How far back ended pull requests are listed; absent means 14 days. */
  readonly mergeWindowDays?: number;
}

const DEFAULT_MERGE_WINDOW_DAYS = 14;
const DAY_MS = 86_400_000;
/** The window of a second listing, when the whole window holds more than one answer carries. */
const SHORT_MERGE_WINDOW_MS = DAY_MS;
/** Newer observations applied after an overtaken update before the sync gives up and says so. */
const MAX_NEWER_OBSERVATIONS = 3;
/** The most pull requests one sync reads for merge items, over every project. */
const MAX_AWAITED_READS = 200;
/** Stands in the report for a repository text that is no address; the text itself is never repeated. */
const UNREADABLE_REPOSITORY = 'not-readable';
const REQUEST_LIMITS = Object.freeze({ maxDepth: 2, maxKeys: 3, maxArrayLength: 0, maxNodes: 8 });
const REQUEST_KEYS: readonly string[] = ['projectId', 'pr', 'mergedSinceIso'];

interface Target {
  readonly projectId: string;
  /** `owner/repo`, whatever form of address the profile holds. */
  readonly repository: string;
  readonly ref: ForgeRepositoryRef;
  /** The linked pull requests of the repository that have no merge record, newest first. */
  readonly linked: readonly number[];
  /** The `pullRequestKey` of every merge that had a record before the forge was read. */
  readonly recorded: ReadonlySet<string>;
}

/** The pull requests of one read, or null when the forge could not be read in full. */
type PullRequests = readonly ForgeObservationPullRequestRecord[] | null;

/** One repository's running account; each problem is kept once. */
class SyncAccount {
  pullRequests = 0;
  mergeRecords = 0;
  ownerItems = 0;
  readonly problems = new Set<ForgeSyncProblem>();

  constructor(private readonly target: Pick<Target, 'projectId' | 'repository'>) {}

  report(): ForgeRepositorySync {
    const { projectId, repository } = this.target;
    const { pullRequests, mergeRecords, ownerItems } = this;
    return { projectId, repository, pullRequests, mergeRecords, ownerItems, problems: [...this.problems] };
  }
}

/** One account per project and repository, in the order they are first asked for. */
class SyncAccounts {
  private readonly accounts = new Map<string, SyncAccount>();

  of(target: Pick<Target, 'projectId' | 'repository'>): SyncAccount {
    const key = `${target.projectId}:${target.repository.toLowerCase()}`;
    const account = this.accounts.get(key) ?? new SyncAccount(target);
    this.accounts.set(key, account);
    return account;
  }

  addToAll(problem: ForgeSyncProblem): void {
    for (const account of this.accounts.values()) account.problems.add(problem);
  }

  reports(): ForgeRepositorySync[] {
    return [...this.accounts.values()].map((account) => account.report());
  }
}

function refused(reason: RecordForgeObservationRefusalReason): RecordForgeObservationResult {
  return { outcome: 'refused', reason };
}

/** A stored repository address as the forge read's ref and its `owner/repo` text; null for anything else. */
function readRepositoryAddress(address: string): Pick<Target, 'repository' | 'ref'> | null {
  const ref = parseForgeRepositoryCoordinates(address);
  return ref === null ? null : { repository: `${ref.owner}/${ref.repo}`, ref };
}

/** The same key for the earlier and the current name of a renamed repository, where the rename is declared. */
function pullRequestKey(repository: string, number: number): string {
  return `${repositoryKey(repository)}#${number}`;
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
    if (readRepositoryAddress((pr as { readonly repository: string }).repository) === null) return null;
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

    const resolved = await resolveTargets(deps, request);
    if (typeof resolved === 'string') return refused(resolved);
    const { projects, targets } = resolved;

    const windowMs = (deps.mergeWindowDays ?? DEFAULT_MERGE_WINDOW_DAYS) * DAY_MS;
    const mergedSince = request.mergedSinceIso ?? new Date(Date.parse(nowIso) - windowMs).toISOString();
    const shorterSince =
      request.mergedSinceIso === undefined && windowMs > SHORT_MERGE_WINDOW_MS
        ? new Date(Date.parse(nowIso) - SHORT_MERGE_WINDOW_MS).toISOString()
        : null;
    const accounts = new SyncAccounts();
    for (const projectId of projects) {
      if (!targets.some((target) => target.projectId === projectId)) {
        accounts.of({ projectId, repository: UNREADABLE_REPOSITORY }).problems.add('repository-not-readable');
      }
    }
    const applied = new Set<string>();
    const notStored: Target[] = [];
    for (const target of targets) {
      const account = accounts.of(target);
      if (request.pr === undefined) {
        const numbers = await syncRepository(deps, target, mergedSince, shorterSince, nowIso, account);
        if (numbers === null) notStored.push(target);
        for (const number of numbers ?? []) applied.add(awaitedKey({ ...target, number }));
      } else {
        await syncOnePullRequest(deps, target, request.pr.number, nowIso, account);
      }
    }
    if (request.pr === undefined) {
      await settleAwaited(deps, { projects, targets, notStored, applied, closedSinceIso: mergedSince, readAtIso: nowIso }, accounts);
    }
    const repositories = accounts.reports();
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
): Promise<{ readonly projects: readonly string[]; readonly targets: readonly Target[] } | RecordForgeObservationRefusalReason> {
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
    profiles = profiles.filter((profile) => {
      const address = readRepositoryAddress(profile.repository);
      return address !== null && sameRepository(address.repository, pr.repository);
    });
    if (profiles.length === 0) return 'repository-not-registered';
    if (profiles.length > 1) return 'repository-ambiguous';
  }

  const targets: Target[] = [];
  try {
    const merges = pr === undefined ? await deps.mergeRecords.listMergeRecords() : [];
    const merged = new Set(merges.map((record) => pullRequestKey(record.repository, record.number)));
    for (const { projectId, repository: stored } of profiles) {
      const address = readRepositoryAddress(stored);
      // The caller reports it; the project's merge items name their own repository and are still settled.
      if (address === null) continue;
      const { repository, ref } = address;
      const links = pr === undefined ? await deps.links.listPullRequestLinks(projectId) : [];
      const linked = links
        .filter((link) => sameRepository(link.repository, repository))
        .filter((link) => !merged.has(pullRequestKey(link.repository, link.number)))
        .map((link) => link.number)
        .sort((left, right) => right - left);
      targets.push({ projectId, repository, ref, linked: [...new Set(linked)], recorded: merged });
    }
  } catch {
    return 'links-unreadable';
  }
  return { projects: profiles.map(({ projectId }) => projectId), targets };
}

interface AwaitedScope {
  readonly projects: readonly string[];
  readonly targets: readonly Target[];
  /** The repositories whose observation was not stored: a newer sync or a broken store, already reported. */
  readonly notStored: readonly Target[];
  /** The `awaitedKey` of each pull request the listings already settled. */
  readonly applied: ReadonlySet<string>;
  readonly closedSinceIso: string;
  readonly readAtIso: string;
}

function awaitedKey({ projectId, repository, number }: AwaitedMerge): string {
  return `${projectId}:${pullRequestKey(repository, number)}`;
}

/**
 * Settles each merge item whose pull request no listing settled, one read at a time: one that cannot be
 * read is reported and the others go on. Nothing here is folded into the stored observation, which says
 * what a listing held.
 */
async function settleAwaited(
  deps: RecordForgeObservationDependencies,
  scope: AwaitedScope,
  accounts: SyncAccounts,
): Promise<void> {
  const read = await deps.ownerItemsRead
    .readAwaitedMerges({ closedSinceIso: scope.closedSinceIso })
    .catch(() => null);
  if (read?.outcome !== 'read') {
    accounts.addToAll('owner-items-not-read');
    return;
  }
  if (!read.complete) accounts.addToAll('awaited-pull-requests-left');
  const repositoryProblem = awaitedRepositoryCheck(deps, scope.targets);
  const seen = new Set(scope.applied);
  let reads = 0;
  for (const { projectId, repository: stored, number } of read.awaited) {
    if (!scope.projects.includes(projectId)) continue;
    const address = readRepositoryAddress(stored);
    if (address === null) {
      accounts.of({ projectId, repository: UNREADABLE_REPOSITORY }).problems.add('repository-not-readable');
      continue;
    }
    const key = awaitedKey({ projectId, repository: address.repository, number });
    if (seen.has(key)) continue;
    seen.add(key);
    const target: Target = { projectId, ...address, linked: [], recorded: new Set() };
    if (holdsRepository(scope.notStored, target)) continue;
    const account = accounts.of(target);
    const problem = reads >= MAX_AWAITED_READS ? 'awaited-pull-requests-left' : await repositoryProblem(target);
    if (problem !== null) {
      account.problems.add(problem);
      continue;
    }
    reads += 1;
    await settleOneAwaited(deps, target, number, scope.readAtIso, account);
  }
}

async function settleOneAwaited(
  deps: RecordForgeObservationDependencies,
  target: Target,
  number: number,
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  const pullRequest = await readByNumber(deps, target, number);
  // The same validation as a listed read; a read it refuses proves nothing.
  const validated = typeof pullRequest === 'string' ? null : createObservation(deps, target, readAtIso, [pullRequest]);
  if (validated === null) {
    account.problems.add(pullRequest === 'not-found' ? 'pull-request-not-found' : 'awaited-pull-request-not-read');
    return;
  }
  account.pullRequests += 1;
  await applyPullRequests(deps, target, validated.toRecord().pullRequests, readAtIso, account);
}

function holdsRepository(targets: readonly Target[], { projectId, repository }: Target): boolean {
  return targets.some((own) => own.projectId === projectId && sameRepository(own.repository, repository));
}

/** Why an item's repository may not be read, or null: it is the project's own, or a stored work order of the project names it. */
function awaitedRepositoryCheck(
  deps: RecordForgeObservationDependencies,
  targets: readonly Target[],
): (target: Target) => Promise<ForgeSyncProblem | null> {
  const named = new Map<string, ReadonlySet<string> | null>();
  const namedByWorkOrders = async (projectId: string): Promise<ReadonlySet<string> | null> => {
    try {
      const orders = await deps.workOrders.listWorkOrdersByProject(projectId);
      const addresses = orders
        .filter((order) => order.projectId === projectId)
        .map((order) => readRepositoryAddress(order.repository));
      return new Set(addresses.flatMap((address) => (address === null ? [] : [repositoryKey(address.repository)])));
    } catch {
      return null;
    }
  };
  return async (target) => {
    const { projectId, repository } = target;
    if (holdsRepository(targets, target)) return null;
    if (!named.has(projectId)) named.set(projectId, await namedByWorkOrders(projectId));
    const repositories = named.get(projectId);
    if (!repositories) return 'work-orders-not-read';
    return repositories.has(repositoryKey(repository)) ? null : 'awaited-repository-unknown';
  };
}

/** A repository scan: one observation, and its consequences only after the store accepted it. Answers the pull requests it applied, or null when the observation was not stored: the repository is then left alone. */
async function syncRepository(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  shorterSince: string | null,
  readAtIso: string,
  account: SyncAccount,
): Promise<readonly number[] | null> {
  const read = await readRepository(deps, target, mergedSince, shorterSince, account);
  let observation = read === null ? null : createObservation(deps, target, readAtIso, read);
  const pullRequests = observation === null ? null : observation.toRecord().pullRequests;
  if (observation === null) {
    // An unread forge is stored as unavailable, never as an empty or partial read.
    account.problems.add('forge-read-unavailable');
    observation = createObservation(deps, target, readAtIso, null);
  }
  if (observation === null) {
    account.problems.add('observation-refused');
    return null;
  }
  try {
    const saved = await deps.observations.saveObservation({ observation });
    if (saved.outcome !== 'saved') {
      account.problems.add(saved.outcome === 'conflict' ? 'observation-conflict' : 'observation-refused');
      return null;
    }
  } catch {
    account.problems.add('observation-not-saved');
    return null;
  }
  if (pullRequests === null) return [];
  await applyPullRequests(deps, target, pullRequests, readAtIso, account);
  if (account.problems.has('merge-window-shortened')) {
    await recordWindowMerges(deps, target, mergedSince, pullRequests, readAtIso, account);
  }
  return pullRequests.map(({ number }) => number);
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

/**
 * The listing from the start of the merge window. A window that holds more than one answer carries is
 * listed once more from the later start, and the account says so: a stored read may itself hold one day
 * only, so it never stands in for the days before. Null when nothing could be listed.
 */
async function listRepository(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  shorterSince: string | null,
  account: SyncAccount,
): Promise<PullRequests> {
  try {
    const listed = await deps.forgeRead.listPullRequests?.({ repository: target.ref, mergedSince });
    if (listed?.outcome === 'listed') return listed.pullRequests;
    if (listed?.reason !== 'partial-pull-requests' || shorterSince === null) return null;
    const recent = await deps.forgeRead.listPullRequests?.({ repository: target.ref, mergedSince: shorterSince });
    if (recent?.outcome !== 'listed') return null;
    account.problems.add('merge-window-shortened');
    return recent.pullRequests;
  } catch {
    return null;
  }
}

/** The listing, plus each linked pull request it does not hold; null when any read failed. */
async function readRepository(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  shorterSince: string | null,
  account: SyncAccount,
): Promise<PullRequests> {
  const listed = await listRepository(deps, target, mergedSince, shorterSince, account);
  if (listed === null) return null;
  const pullRequests: ForgeObservationPullRequestRecord[] = [...listed];
  const held = new Set(pullRequests.map((pullRequest) => pullRequest.number));
  for (const number of target.linked) {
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
  const mergedRecorded = new Set<number>();
  for (const pullRequest of pullRequests) {
    if (pullRequest.state === 'merged' && await saveMerge(deps, target, pullRequest, readAtIso, account)) {
      mergedRecorded.add(pullRequest.number);
    }
  }
  await updateOwnerItems(deps, target, pullRequests, readAtIso, account, mergedRecorded);
}

/**
 * After a shortened listing: saves the merge record of every merge of the whole window that has none yet.
 * The shorter window is reported no more only when all of them are recorded; a read that is missing, fails,
 * is partial, or does not hold every merge of the shortened listing leaves the report as it is. Neither the
 * observation nor an owner item changes here.
 */
async function recordWindowMerges(
  deps: RecordForgeObservationDependencies,
  target: Target,
  mergedSince: string,
  listed: readonly ForgeObservationPullRequestRecord[],
  readAtIso: string,
  account: SyncAccount,
): Promise<void> {
  let merges: readonly MergedPullRequestSinceSummary[];
  try {
    const read = await deps.forgeRead.listMergedPullRequestsSince?.({
      repository: target.ref,
      sinceIso: mergedSince,
      limit: MAX_MERGE_RECORD_BACKFILL,
    });
    if (read?.outcome !== 'listed') return;
    merges = read.pullRequests;
  } catch {
    return;
  }
  // The shortened listing is part of the window: a whole window that lacks one of its merges, or has none, is not whole.
  const inWindow = new Set(merges.map(({ number }) => number));
  let complete = merges.length > 0 && listed.every((pull) => !mergedWithin(pull, mergedSince) || inWindow.has(pull.number));
  for (const { number, headRefOid, mergedAtIso } of merges) {
    if (target.recorded.has(pullRequestKey(target.repository, number))) continue;
    const saved = await saveMerge(deps, target, { number, headSha: headRefOid, mergedAtIso }, readAtIso, account);
    complete = complete && saved;
  }
  if (complete) account.problems.delete('merge-window-shortened');
}

/** Whether the pull request was merged in the window that begins at `sinceIso`. */
function mergedWithin({ state, mergedAtIso }: ForgeObservationPullRequestRecord, sinceIso: string): boolean {
  return state === 'merged' && mergedAtIso !== null && Date.parse(mergedAtIso) >= Date.parse(sinceIso);
}

/** True when the merge record store accepted the sighting (created, unchanged or merger-upgraded). */
async function saveMerge(
  deps: RecordForgeObservationDependencies,
  target: Target,
  pullRequest: Pick<ForgeObservationPullRequestRecord, 'number' | 'headSha' | 'mergedAtIso'>,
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
