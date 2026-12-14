/**
 * Work-execution host composition (SPLIT-2): builds the execution stores,
 * recorded-host executors, runners and the forge delegate from the shared
 * root inputs; called by the CLI composition root.
 */
import { existsSync } from 'node:fs';

import { isValidBriefPackageDigest, isValidBriefProjectId } from '@fleet/evidence-and-acceptance';
import {
  AgyRunnerAdapter,
  AttemptArtifactAdapter,
  AttemptRepositoryAdapter,
  AttemptReviewLocator,
  BriefAuthoringAdapter,
  ExecutionJournalAdapter,
  ExecutionRunnerAdapter,
  ExecutorForHost,
  ForgeActionAdapter,
  MergeGrantAdapter,
  OpencodeApiUsageAdapter,
  RunnerForAttemptAdapter,
  RunnerSelectorAdapter,
  ShadowLedgerFileAdapter,
  ShadowPullRunnerAdapter,
  LaneRunRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  WorkspaceAdapter,
  isSafeSshHost,
  resolveRunnerCapabilityProfile,
  type AttemptRecord,
  type ExecutionRunnerHost,
  type ExecutionRunnerPort,
  type ExecutorForRecordedHostResult,
  type ForgeActionDelegate,
  type ForgeActionRequest,
  type ForgeReadAdapter,
  type GhInvocationResult,
  type resolveRoleExecutors,
  type UsageRoute,
  type UsageRouteRefusal,
  forgeActionPushesBranch,
} from '@fleet/work-execution';
import type { FleetInstallationModel } from '@fleet/installation';
import type {
  IssueMergeGrantUseCase,
  IssuePolicyForgeGrantUseCase,
} from '@fleet/operator-coordination';

import type { FleetCliRuntimeOptions } from '../composition.js';
import type {
  headRouteForExecutor,
  readGitHead,
  readGitHeadLocally,
  readGitHeadOverSsh,
  RecordedHeadRoute,
} from '../composition.js';

export interface ComposeExecutionHostsInput {
  readonly stateDir?: string;
  readonly options?: FleetCliRuntimeOptions;
  readonly roleExecutors: ReturnType<typeof resolveRoleExecutors>;
  readonly reviewLocatorRef: { locator?: AttemptReviewLocator };
  readonly runnerRemotePort?: number;
  readonly runnerRemoteHost?: string;
  readonly ocmRunBin?: string;
  readonly runnerHost?: ExecutionRunnerHost;
  readonly runnerProfile: ReturnType<typeof resolveRunnerCapabilityProfile>;
  readonly executorForHostName: (name: string) => ExecutorForRecordedHostResult;
  readonly agyHost?: {
    readonly name: string;
    readonly mode: 'edit-only' | 'full';
    readonly sshAlias?: string;
  };
  readonly installationModel?: FleetInstallationModel;
  readonly runGhSubprocess: (
    args: readonly string[],
    candidates?: readonly string[],
    env?: Record<string, string>,
    timeoutMs?: number,
  ) => Promise<GhInvocationResult>;
  readonly ghBinaryCandidates: readonly string[];
  readonly forgeRead: ForgeReadAdapter;
  readonly forgeGithubSection?: Extract<FleetInstallationModel['forge'], { mode: 'github' }>;
  readonly worktreeSshHost?: string;
  readonly forgeActionOverrides: (
    delegate: Pick<ForgeActionDelegate, 'runGh' | 'verifyCurrentHeadSha'> | undefined,
  ) => Partial<Pick<ForgeActionDelegate, 'runGh' | 'verifyCurrentHeadSha'>>;
  readonly readGitHeadOverSsh: typeof readGitHeadOverSsh;
  readonly readGitHeadLocally: typeof readGitHeadLocally;
  readonly readGitHead: typeof readGitHead;
  readonly headRouteForExecutor: typeof headRouteForExecutor;
  readonly runGitCommand: (args: readonly string[]) => Promise<string>;
  /** The policy grant issuer behind the attempt-bound merge grant (DT6b). */
  readonly issuePolicyForgeGrantUseCase?: IssuePolicyForgeGrantUseCase;
  /** The attempt-less merge grant issuer (DT6b). */
  readonly issueMergeGrantUseCase?: IssueMergeGrantUseCase;
}

/**
 * `brief:` + a project id of at most 200 characters + `:` + a 64-hex digest.
 * A longer id is refused before any slice of the body or any repository read.
 * The length is read once.
 */
export const MAX_BRIEF_ATTEMPT_ID_LENGTH = 'brief:'.length + 200 + 1 + 64;

/**
 * A longer attempt list cannot prove a unique match, so the locator returns
 * null (the same result as two matches). The length is read once and the
 * scan never exceeds that count.
 */
export const MAX_BRIEF_ATTEMPTS_READ = 4096;

const BRIEF_ATTEMPT_PREFIX = 'brief:';
const BRIEF_DIGEST_LENGTH = 64;

interface BriefAttemptStore {
  findAttemptById(attemptId: string): Promise<AttemptRecord | null>;
  listAllAttempts(): Promise<readonly AttemptRecord[]>;
}

interface BriefWorkOrderStore {
  findWorkOrderById(workOrderId: string): Promise<{ readonly projectId: string } | null>;
}

type BriefAttemptIdClass =
  | { readonly kind: 'other' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'brief'; readonly projectId: string; readonly digest: string };

/**
 * A string that is not `brief:` stays `other`. A `brief:` string that is not
 * exactly `brief:<projectId>:<64 lowercase hex>` is `malformed`. Non-strings
 * are `other` and are never read (a throwing getter or a Proxy trap must not
 * run). The body is sliced only after the length cap.
 */
function classifyBriefAttemptId(attemptId: unknown): BriefAttemptIdClass {
  if (typeof attemptId !== 'string' || !attemptId.startsWith(BRIEF_ATTEMPT_PREFIX)) {
    return { kind: 'other' };
  }
  if (attemptId.length > MAX_BRIEF_ATTEMPT_ID_LENGTH) {
    return { kind: 'malformed' };
  }
  const body = attemptId.slice(BRIEF_ATTEMPT_PREFIX.length);
  const splitAt = body.lastIndexOf(':');
  if (splitAt <= 0) {
    return { kind: 'malformed' };
  }
  const projectId = body.slice(0, splitAt);
  const digest = body.slice(splitAt + 1);
  // The digest is the whole suffix after the final `:`, and that suffix is
  // exactly 64 characters. Anything else is a different shape.
  if (digest.length !== BRIEF_DIGEST_LENGTH) {
    return { kind: 'malformed' };
  }
  if (!isValidBriefProjectId(projectId) || !isValidBriefPackageDigest(digest)) {
    return { kind: 'malformed' };
  }
  return { kind: 'brief', projectId, digest };
}

/**
 * Exactly one attempt whose `briefDigest` is `digest` and whose work order's
 * project is `projectId`. Zero matches and several matches both return null.
 * Taking the first match is order-dependent and forbidden: two attempts of
 * one work order, or two work orders that share a brief digest, must not
 * pick one arbitrarily. A list longer than `MAX_BRIEF_ATTEMPTS_READ` cannot
 * prove uniqueness, so it returns null too. The length is read once and the
 * loop stops at that count. A repository failure is NOT "no attempt": a throw
 * while listing or reading a work order, or a list whose shape the locator
 * cannot read, propagates as the locator's failure, never as a null that
 * would read as "No attempt is recorded for ...". Only a successfully read
 * store with zero (or several) matches returns null.
 */
/**
 * Read the attempt list and its length once, refusing a list whose shape the
 * locator cannot read. Over the cap the list cannot prove a unique match, so
 * the result is null (fail closed); a readable list comes back with the
 * length captured exactly once, so the scan never re-reads it.
 */
async function readBoundedAttemptList(
  attemptRepository: BriefAttemptStore,
): Promise<{ readonly attempts: readonly unknown[]; readonly count: number } | null> {
  const listed = await attemptRepository.listAllAttempts();
  if (!Array.isArray(listed)) {
    throw new Error('The attempt repository returned a list that cannot be read');
  }
  const count = listed.length;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('The attempt repository returned a list whose length cannot be read');
  }
  if (count > MAX_BRIEF_ATTEMPTS_READ) {
    return null;
  }
  return { attempts: listed, count };
}

/**
 * The entry's work order id when it is an object whose brief digest matches
 * and whose work order id is a string; null otherwise (sparse holes, null,
 * non-object entries and digest mismatches all skip). The untrusted entry's
 * `workOrderId` is read exactly once here — a throwing getter or a changing
 * value is observed the same single time the original guard read it.
 */
function hasBriefDigestAndWorkOrderId(attempt: unknown, digest: string): string | null {
  if (attempt === undefined || attempt === null || typeof attempt !== 'object') {
    return null;
  }
  const record = attempt as AttemptRecord;
  if (record.briefDigest !== digest) {
    return null;
  }
  const workOrderId = record.workOrderId;
  return typeof workOrderId === 'string' ? workOrderId : null;
}

/**
 * The matched entry's work order must belong to `projectId`. A repository
 * failure propagates; an `undefined` record is a store the locator cannot
 * read and throws. A `null` record is simply not that project.
 */
async function matchesProjectWorkOrder(
  workOrderId: string,
  projectId: string,
  workOrderRepository: BriefWorkOrderStore,
): Promise<boolean> {
  const workOrder = await workOrderRepository.findWorkOrderById(workOrderId);
  if (workOrder === undefined) {
    throw new Error('The work order repository returned a record that cannot be read');
  }
  return workOrder?.projectId === projectId;
}

async function findUniqueBriefAttempt(
  projectId: string,
  digest: string,
  attemptRepository: BriefAttemptStore,
  workOrderRepository: BriefWorkOrderStore,
): Promise<AttemptRecord | null> {
  const bounded = await readBoundedAttemptList(attemptRepository);
  if (bounded === null) {
    return null;
  }
  const { attempts: listed, count } = bounded;
  let match: AttemptRecord | null = null;
  for (let index = 0; index < count; index += 1) {
    const attempt = listed[index];
    const workOrderId = hasBriefDigestAndWorkOrderId(attempt, digest);
    if (workOrderId === null) {
      continue;
    }
    if (!(await matchesProjectWorkOrder(workOrderId, projectId, workOrderRepository))) {
      continue;
    }
    if (match !== null) {
      return null;
    }
    match = attempt as AttemptRecord;
  }
  return match;
}

/**
 * The review locator's attempt read. A well-formed `brief:<projectId>:<digest>`
 * id resolves through `findUniqueBriefAttempt`. A malformed or unmatched
 * `brief:` id returns null and is not passed to `findAttemptById`, so an
 * attempt stored under that same string is not a match. Every other string
 * keeps `findAttemptById`. A non-string returns null without a repository
 * read. A repository failure (a throw, or a list the locator cannot read)
 * propagates to `locate`'s caller instead of reading as "no attempt".
 */
export async function findAttemptForReview(
  attemptId: unknown,
  attemptRepository: BriefAttemptStore,
  workOrderRepository: BriefWorkOrderStore,
): Promise<AttemptRecord | null> {
  const parsed = classifyBriefAttemptId(attemptId);
  if (parsed.kind === 'malformed') {
    return null;
  }
  if (parsed.kind === 'brief') {
    return findUniqueBriefAttempt(parsed.projectId, parsed.digest, attemptRepository, workOrderRepository);
  }
  if (typeof attemptId !== 'string') {
    return null;
  }
  return attemptRepository.findAttemptById(attemptId);
}

/** The attempt read both runner adapters share: one recorded attempt per id. */
function buildAttemptResolvers(attemptRepository: BriefAttemptStore): {
  resolveWorktreePath: (attemptId: string) => Promise<string | null>;
  resolveAttempt: (attemptId: string) => Promise<AttemptRecord | null>;
} {
  return {
    resolveWorktreePath: async (attemptId) =>
      (await attemptRepository.findAttemptById(attemptId))?.worktreePath ?? null,
    resolveAttempt: async (attemptId) => await attemptRepository.findAttemptById(attemptId),
  };
}

/**
 * The runner capability fields the single runner and the per-attempt runner
 * both take from the lane-runner profile; an absent profile contributes
 * nothing (the adapter keeps its own defaults).
 */
function buildRunnerProfileFields(
  runnerProfile: ReturnType<typeof resolveRunnerCapabilityProfile>,
): {
  capabilities?: NonNullable<ReturnType<typeof resolveRunnerCapabilityProfile>>['capabilities'];
  runnerTransport?: NonNullable<ReturnType<typeof resolveRunnerCapabilityProfile>>['transport'];
} {
  if (runnerProfile === undefined) {
    return {};
  }
  return { capabilities: runnerProfile.capabilities, runnerTransport: runnerProfile.transport };
}

/**
 * AG-5: the agy runner of the installation's agy lane-runner host. Its
 * executor runs `bin/agy-run` on that host; its mode is the host's declared
 * agyMode (D7). Absent host or executor: no agy runner, and an agy
 * reservation is refused as runner-not-available.
 */
function buildAgyRunner(
  agyHost: NonNullable<ComposeExecutionHostsInput['agyHost']> | undefined,
  executorForHostName: ComposeExecutionHostsInput['executorForHostName'],
  installationModel: FleetInstallationModel | undefined,
  resolvers: ReturnType<typeof buildAttemptResolvers>,
): AgyRunnerAdapter | undefined {
  if (agyHost === undefined) {
    return undefined;
  }
  const agyExecutor = executorForHostName(agyHost.name);
  if (!agyExecutor.ok) {
    return undefined;
  }
  const agyProfile = resolveRunnerCapabilityProfile({
    [agyHost.name]: installationModel!.hosts[agyHost.name],
  });
  return new AgyRunnerAdapter({
    executor: agyExecutor.executor,
    hostName: agyHost.name,
    ...(agyHost.sshAlias !== undefined ? { sshAlias: agyHost.sshAlias } : {}),
    mode: agyHost.mode,
    ...(agyProfile !== undefined
      ? { capabilities: agyProfile.capabilities, transport: agyProfile.transport }
      : {}),
    resolveWorktreePath: resolvers.resolveWorktreePath,
    resolveAttempt: resolvers.resolveAttempt,
  });
}

/**
 * KF-15b: the usage read asks the opencode server that ran the session
 * (`ocm-run --usage`) over the route a review of the same attempt dials: the
 * installation host's alias, port and auth file, or the legacy environment
 * route. A route that cannot be built refuses, which the adapter reports as
 * `unavailable` without running anything.
 */
function buildOpencodeRouteForAttempt(
  reviewLocatorRef: ComposeExecutionHostsInput['reviewLocatorRef'],
): (attempt: AttemptRecord) => UsageRoute | UsageRouteRefusal {
  return (attempt) => {
    const locator = reviewLocatorRef.locator;
    if (locator === undefined) {
      return { ok: false, reason: 'no review locator composed' };
    }
    const route = locator.routeFor(attempt.runner ?? null);
    if (route.kind === 'none') {
      return { ok: false, reason: route.reason };
    }
    if (route.remotePort === undefined) {
      return { ok: false, reason: 'no runner port recorded or configured' };
    }
    const sshHost = route.remoteHost !== undefined && route.remoteHost !== '' ? route.remoteHost : null;
    return {
      ok: true,
      remotePort: route.remotePort,
      sshHost,
      authFile: route.kind === 'installation' && route.authFile !== undefined ? route.authFile : null,
      transport: sshHost === null ? 'local' : 'ssh',
    };
  };
}

/** The ports and configuration the head verification reads through. */
interface VerifyHeadDeps {
  readonly worktreeSshHost: string | undefined;
  readonly readGitHeadOverSsh: typeof readGitHeadOverSsh;
  readonly readGitHeadLocally: typeof readGitHeadLocally;
  readonly readGitHead: typeof readGitHead;
  readonly runGitCommand: (args: readonly string[]) => Promise<string>;
}

/** The recorded route's ssh alias, or null for a local (or absent) route. */
function recordedSshAliasOf(recordedRoute: RecordedHeadRoute | null): string | null {
  return recordedRoute !== null && recordedRoute.route === 'ssh' ? recordedRoute.alias : null;
}

/**
 * Read the verified HEAD through the recorded host's transport: an ssh host
 * through its alias, a local recorded host locally, and a legacy record
 * through the legacy route exactly as before.
 */
async function readAttemptHeadSha(
  attempt: AttemptRecord,
  recordedRoute: RecordedHeadRoute | null,
  deps: VerifyHeadDeps,
): Promise<string> {
  if (recordedRoute === null) {
    return deps.readGitHead(attempt.worktreePath, deps.worktreeSshHost);
  }
  if (recordedRoute.route === 'ssh') {
    return deps.readGitHeadOverSsh(attempt.worktreePath, recordedRoute.alias);
  }
  return deps.readGitHeadLocally(attempt.worktreePath);
}

/** Refuse a worktree path that git could not safely be given as a repository. */
export function assertUsableWorktreePath(path: string): void {
  if (path === '' || path.includes('\0') || path.startsWith('-')) {
    throw new Error('Refusing to fetch from unusable worktree path');
  }
}

/**
 * Fetch the verified branch head across from a worktree on another host and
 * push it to origin. An unsafe ssh host refuses before any git command runs.
 */
export async function fetchAndPushBranchFromSshHost(
  sshHost: string,
  worktreePath: () => string,
  branchRef: string,
  pushArgs: readonly string[],
  runGitCommand: (args: readonly string[]) => Promise<string>,
): Promise<void> {
  if (!isSafeSshHost(sshHost)) {
    throw new Error(`Refusing to fetch from unsafe SSH host: '${sshHost}'`);
  }
  // The worktree path is read only after the host is accepted, so a changing
  // or throwing getter can never run ahead of the refusal.
  const path = worktreePath();
  assertUsableWorktreePath(path);
  await runGitCommand(['fetch', '--force', '--', `${sshHost}:${path}`, branchRef]);
  await runGitCommand(pushArgs);
}

/**
 * A worktree that lives on another host has its branch only on that host's
 * repository; `gh pr create` (and `push-to-pr`, which updates an existing
 * PR's branch) needs the branch on origin, so the verified head is fetched
 * across and pushed before the PR is opened. Only the recorded-ssh, recorded
 * local with the push-origin flag, and legacy-ssh paths seed; every other
 * shape seeds nothing.
 */
async function seedOriginIfNeeded(input: {
  readonly shouldSeedOrigin: boolean;
  readonly recordedResolved: boolean;
  readonly recordedSshAlias: string | null;
  readonly worktreeSshHost: string | undefined;
  /** Read lazily: never touched before the seeding gate or the host refusal. */
  readonly worktreePath: () => string;
  readonly branchRef: string;
  readonly pushArgs: readonly string[];
} & Pick<VerifyHeadDeps, 'runGitCommand'>): Promise<void> {
  const {
    shouldSeedOrigin,
    recordedResolved,
    recordedSshAlias,
    worktreeSshHost,
    worktreePath,
    branchRef,
    pushArgs,
    runGitCommand,
  } = input;
  if (!shouldSeedOrigin) {
    return;
  }
  if (recordedSshAlias !== null) {
    await fetchAndPushBranchFromSshHost(recordedSshAlias, worktreePath, branchRef, pushArgs, runGitCommand);
    return;
  }
  if (recordedResolved && process.env.FLEET_FORGE_PUSH_ORIGIN === '1') {
    // A recorded local host: the worktree lives on this machine, so the
    // orchestrator fetches from the worktree path itself.
    const localPath = worktreePath();
    assertUsableWorktreePath(localPath);
    await runGitCommand(['fetch', '--force', '--', localPath, branchRef]);
    await runGitCommand(pushArgs);
    return;
  }
  if (!recordedResolved && worktreeSshHost !== undefined && !existsSync(worktreePath())) {
    // Legacy record: today's fetch across the configured worktree ssh host,
    // unchanged.
    await fetchAndPushBranchFromSshHost(worktreeSshHost, worktreePath, branchRef, pushArgs, runGitCommand);
  }
}

/**
 * The reviewed GitHub CLI subprocess verifies the live HEAD of the attempt's
 * own worktree before anything is pushed or merged, so a moved branch head is
 * never pushed or merged on stale readiness.
 */
function createVerifyCurrentHeadSha(deps: {
  readonly attemptRepository: BriefAttemptStore;
  readonly executorForHost: ExecutorForHost;
  readonly headRouteForExecutor: typeof headRouteForExecutor;
} & VerifyHeadDeps): (branchName: string, request: ForgeActionRequest) => Promise<string> {
  return async (branchName, request) => {
    const attempt = await deps.attemptRepository.findAttemptById(request.attemptId);
    if (attempt === null) {
      throw new Error(`No attempt is recorded for ${request.attemptId}`);
    }
    // H9b2: the recorded host is the truth. Every recorded runner block is
    // resolved through the ExecutorForHost helper: a record with a hostName
    // is confirmed against the installation, and an alias-only record
    // resolves through the single installation ssh host with that alias or
    // is refused, naming the record (owner decision D2) — it never falls
    // back to the legacy route. When the helper resolves an installation
    // host, the recorded host's transport reads HEAD, seeds and fetches —
    // local reads locally, an ssh host through its alias — and a host that
    // changed or was removed refuses. A legacy record (no runner block, or
    // the helper's legacy executor) keeps today's behaviour exactly, with
    // the `existsSync(worktreePath)` heuristic behind the legacy branch
    // only.
    const recorded = attempt.runner ?? null;
    const recordedResolution = deps.executorForHost.executorForRecordedHost(recorded);
    if (!recordedResolution.ok) {
      // A changed, removed or unresolvable host refuses, naming the record.
      throw new Error(recordedResolution.reason);
    }
    const recordedResolved = recordedResolution.hostSpec !== undefined;
    const recordedRoute = recordedResolved
      ? deps.headRouteForExecutor(recordedResolution.executor)
      : null;
    const head = await readAttemptHeadSha(attempt, recordedRoute, deps);
    // Only the branch-pushing kinds (push-and-open-pr, push-to-pr) build the
    // push plumbing; every other kind (post-status, merge-pr) returns the
    // verified head unchanged (KS7a-2).
    if (!forgeActionPushesBranch(request.kind)) {
      return head;
    }
    const branchRef = `${head}:refs/heads/${branchName}`;
    // push-to-pr updates an existing PR branch: never force it (a non-fast-forward
    // push fails and the action is ambiguous); the other kinds keep `-f`.
    const pushArgs =
      request.kind === 'push-to-pr'
        ? ['push', 'origin', branchRef]
        : ['push', '-f', 'origin', branchRef];
    const recordedSshAlias = recordedSshAliasOf(recordedRoute);
    const recordedWantsSeed = recordedResolved
      ? recordedSshAlias !== null || process.env.FLEET_FORGE_PUSH_ORIGIN === '1'
      : null;
    const shouldSeedOrigin =
      forgeActionPushesBranch(request.kind) &&
      head === request.expectedHeadSha &&
      (recordedWantsSeed !== null
        ? recordedWantsSeed
        : deps.worktreeSshHost !== undefined || process.env.FLEET_FORGE_PUSH_ORIGIN === '1');
    await seedOriginIfNeeded({
      shouldSeedOrigin,
      recordedResolved,
      recordedSshAlias,
      worktreeSshHost: deps.worktreeSshHost,
      worktreePath: () => attempt.worktreePath,
      branchRef,
      pushArgs,
      runGitCommand: deps.runGitCommand,
    });
    return head;
  };
}

export function composeExecutionHosts(input: ComposeExecutionHostsInput) {
  const {
    stateDir,
    options,
    roleExecutors,
    reviewLocatorRef,
    runnerRemotePort,
    runnerRemoteHost,
    ocmRunBin,
    runnerHost,
    runnerProfile,
    executorForHostName,
    agyHost,
    installationModel,
    runGhSubprocess,
    ghBinaryCandidates,
    forgeRead,
    forgeGithubSection,
    worktreeSshHost,
    forgeActionOverrides,
    readGitHeadOverSsh,
    readGitHeadLocally,
    readGitHead,
    headRouteForExecutor,
    runGitCommand,
    issuePolicyForgeGrantUseCase,
    issueMergeGrantUseCase,
  } = input;

  // --- work-execution ---------------------------------------------------------

  const workOrderRepository = new WorkOrderRepositoryAdapter({ stateDir });
  const attemptRepository = new AttemptRepositoryAdapter({ stateDir });
  const executionJournal = new ExecutionJournalAdapter({ stateDir });
  // H9b2: workspace and artifact reads for an attempt recorded on a named
  // host run through that recorded host's executor (the recorded host is the
  // truth); legacy records keep the worktree-role executor exactly as before.
  const executorForHost = new ExecutorForHost({
    hosts: options?.installation?.hosts,
    legacyExecutor: roleExecutors.worktree,
  });
  // The review locator reads attempt records and recorded-host executors from
  // this work context; it is filled in here so the router bound above only
  // runs after composition finishes. A `brief:<projectId>:<digest>` id
  // resolves to the one recorded attempt with that digest whose work order
  // is that project. Exactly one match is returned; zero or several return
  // null. Taking the first match is order-dependent and forbidden. A
  // malformed or unmatched `brief:` id returns null and is not looked up
  // with findAttemptById.
  reviewLocatorRef.locator = new AttemptReviewLocator({
    findAttempt: (attemptId) => findAttemptForReview(attemptId, attemptRepository, workOrderRepository),
    executorForHost,
    hosts: options?.installation?.hosts,
    legacyRoute: {
      ...(runnerRemotePort !== undefined ? { remotePort: runnerRemotePort } : {}),
      ...(runnerRemoteHost !== undefined ? { remoteHost: runnerRemoteHost } : {}),
    },
  });
  // C2': the artifact adapter is built before the workspace adapter so the
  // removal's fail-closed manifest gate reads through the same executors.
  const attemptArtifact = new AttemptArtifactAdapter({
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
  });
  const workspace = new WorkspaceAdapter({
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
    checkArtifactManifest: (request) => attemptArtifact.checkArtifactManifestForRemoval(request),
  });
  // Wraps the reviewed `ocm-run` runner subprocess. The bundled repository
  // script is the default; the worktree locator is resolved from the recorded
  // attempt so a later CLI process (reconcile, stop, collect) addresses the
  // same directory the dispatch used.
  const attemptResolvers = buildAttemptResolvers(attemptRepository);
  const runner = new ExecutionRunnerAdapter({
    ocmRunBin,
    remotePort: runnerRemotePort,
    remoteHost: runnerRemoteHost,
    // A v2 installation routes the runner from its selected lane-runner host;
    // the host's presence switches the adapter to v2 mode (no env fallbacks,
    // OCM_HOST/OCM_REMOTE_PORT/OPENCODE_AUTH_FILE set from the host alone).
    ...(runnerHost !== undefined ? { host: runnerHost } : {}),
    executor: roleExecutors.orchestrator,
    runSubprocess: options?.runSubprocess,
    // The capability report comes from the installation's lane-runner entry
    // with the loader-derived source (D4); the transport trims the runner
    // environment on a single machine (D5).
    ...buildRunnerProfileFields(runnerProfile),
    resolveWorktreePath: attemptResolvers.resolveWorktreePath,
    resolveAttempt: attemptResolvers.resolveAttempt,
  });
  // SSHR-L5a fix: the dispatch use case's runner is the shadow decorator, so a
  // started SSH session records one `shadow-pending` entry. Without a durable
  // state directory there is no ledger file and dispatch keeps the plain
  // runner. The decorator returns the SSH result (or rethrows the SSH error)
  // unchanged and swallows every shadow failure, so dispatch behaviour is
  // unchanged. The composition root is process-wide while the run id and
  // repository are per run: the run id resolves from the attempt's lane run,
  // the repository from the attempt's work order; `request.runId` wins once
  // SSHR-L5b wires it. `runner` stays the plain adapter for the use cases that
  // only inspect, stop and collect.
  const shadowLaneRunReads = stateDir === undefined ? undefined : new LaneRunRepositoryAdapter({ stateDir });
  const shadowRunner: ExecutionRunnerPort =
    stateDir === undefined || shadowLaneRunReads === undefined
      ? runner
      : new ShadowPullRunnerAdapter({
          mode: 'shadow',
          inner: runner,
          ledger: new ShadowLedgerFileAdapter({ stateDir }),
          runnerId: runnerHost?.hostName ?? runnerRemoteHost ?? 'local',
          runId: async (request) => {
            const runs = await shadowLaneRunReads.list();
            const run = runs.find((candidate) => candidate.attemptIds.includes(request.attemptId));
            return run?.runId ?? null;
          },
          repository: async (request) => {
            const attempt = await attemptRepository.findAttemptById(request.attemptId);
            if (attempt === null) return null;
            const workOrder = await workOrderRepository.findWorkOrderById(attempt.workOrderId);
            return workOrder?.repository ?? null;
          },
        });
  // H9b1: inspect, reconcile, stop and collect act through the attempt's
  // recorded host. One adapter per host name is built and cached from the
  // installation's hosts with the same options as the single runner above;
  // legacy attempts (no recorded hostName) keep this single runner.
  // AG-5: the executor that runs `bin/agy-run` on a named agy lane-runner host,
  // for attempts recorded on that host (reconcile, stop, collect, edit-only commit).
  const agyExecutorForHost = (name: string) => {
    const resolved = executorForHostName(name);
    return resolved.ok ? resolved.executor : null;
  };
  const runnerForAttempt = new RunnerForAttemptAdapter({
    hosts: options?.installation?.hosts,
    legacyRunner: runner,
    ocmRunBin,
    executor: roleExecutors.orchestrator,
    agyExecutorForHost,
    runSubprocess: options?.runSubprocess,
    ...buildRunnerProfileFields(runnerProfile),
    resolveWorktreePath: attemptResolvers.resolveWorktreePath,
    resolveAttempt: attemptResolvers.resolveAttempt,
  });
  // AG-5: the agy runner of the installation's agy lane-runner host. Absent
  // host or executor: no agy runner, and an agy reservation is refused as
  // runner-not-available.
  const agyRunner = buildAgyRunner(agyHost, executorForHostName, installationModel, attemptResolvers);
  // AG-5: the selector implements both runner kinds for dispatch. The single
  // agy runner is handed to dispatch; a second agy host is never dispatched to
  // (its recorded attempts still resolve through runnerForAttempt per host).
  const runnerSelector = new RunnerSelectorAdapter({
    hosts: installationModel?.hosts,
    implementedRunnerKinds: agyRunner === undefined ? ['opencode'] : ['opencode', 'agy'],
  });
  // KF-15b: the usage read asks the opencode server that ran the session
  // (`ocm-run --usage`) over the route a review of the same attempt dials: the
  // installation host's alias, port and auth file, or the legacy environment
  // route. A route that cannot be built refuses, which the adapter reports as
  // `unavailable` without running anything.
  const opencodeUsage = new OpencodeApiUsageAdapter({
    ocmRunBin,
    routeForAttempt: buildOpencodeRouteForAttempt(reviewLocatorRef),
  });
  // Hand-written brief files arrive per request; no default prose is assumed.
  const briefAuthoring = new BriefAuthoringAdapter();
  // The reviewed GitHub CLI subprocess behind a host-side delegate; every
  // invocation first verifies the live HEAD of the attempt's own worktree so
  // a moved branch head is never pushed or merged on stale readiness.
  const forgeAction = new ForgeActionAdapter(
    {
      // The merge-pass path routes per-kind gh identities (D-DT8): the
      // premerge poster's config dir for post-status, the merger's for
      // merge-pr and update-branch. Config dir values are never logged.
      // Ambient token credentials are stripped so GH_CONFIG_DIR authenticates.
      runGh: (args, ghConfigDir, timeoutMs) =>
        runGhSubprocess(
          args,
          ghBinaryCandidates,
          ghConfigDir === undefined
            ? undefined
            : buildMergeGhChildEnv(ghConfigDir, (options?.env as NodeJS.ProcessEnv) ?? process.env),
          timeoutMs,
        ),
      verifyCurrentHeadSha: createVerifyCurrentHeadSha({
        attemptRepository,
        executorForHost,
        headRouteForExecutor,
        worktreeSshHost,
        readGitHeadOverSsh,
        readGitHeadLocally,
        readGitHead,
        runGitCommand,
      }),
    pullRequestRead: forgeRead,
    ...(forgeGithubSection !== undefined
      ? { repository: { owner: forgeGithubSection.owner, repo: forgeGithubSection.repo } }
      : {}),
    // Test-only: a supplied gh runner or head read replaces the production one (spread last, so it wins).
    ...forgeActionOverrides(options?.forgeActionDelegate),
    },
    forgeRead,
    {
      premergeGhConfigDir:
        (options?.env ?? process.env).FLEET_GH_CONFIG_PREMERGE?.trim() || undefined,
      mergeGhConfigDir:
        (options?.env ?? process.env).FLEET_GH_CONFIG_MERGE?.trim() || undefined,
    },
  );

  // DT6b: the merge-pass grant adapter over the coordination use cases — the
  // attempt-bound variant routes to the policy grant issuer and the attempt-less
  // variant to the merge grant issuer. Both delegates are optional so host
  // tests that only exercise forge adapters can omit the coordination stack; an
  // unbound delegate answers refused with 'not-configured'. Never log a grant
  // identifier or config value.
  const mergeGrant = new MergeGrantAdapter({
    ...(issuePolicyForgeGrantUseCase !== undefined
      ? { issuePolicyForgeGrant: issuePolicyForgeGrantUseCase }
      : {}),
    ...(issueMergeGrantUseCase !== undefined
      ? { issueMergeGrant: issueMergeGrantUseCase }
      : {}),
  });

  return {
    workOrderRepository,
    attemptRepository,
    executionJournal,
    executorForHost,
    workspace,
    runner,
    shadowRunner,
    runnerForAttempt,
    agyRunner,
    runnerSelector,
    attemptArtifact,
    opencodeUsage,
    briefAuthoring,
    forgeAction,
    mergeGrant,
  };
}

/**
 * Build the child environment for a merge-path gh invocation. GH_CONFIG_DIR
 * is set explicitly, and ambient token credentials (which gh would prefer over
 * hosts.yml in GH_CONFIG_DIR) are stripped so the configured identity is
 * always the one that authenticates the call.
 */
export function buildMergeGhChildEnv(
  ghConfigDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const child: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (
      value !== undefined &&
      key !== 'GH_TOKEN' &&
      key !== 'GITHUB_TOKEN' &&
      key !== 'GH_ENTERPRISE_TOKEN' &&
      key !== 'GITHUB_ENTERPRISE_TOKEN'
    ) {
      child[key] = value;
    }
  }
  child.GH_CONFIG_DIR = ghConfigDir;
  return child;
}

