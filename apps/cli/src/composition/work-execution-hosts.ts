/**
 * Work-execution host composition (SPLIT-2): builds the execution stores,
 * recorded-host executors, runners and the forge delegate from the shared
 * root inputs; called by the CLI composition root.
 */
import { existsSync } from 'node:fs';

import { isValidBriefPackageDigest, isValidBriefProjectId } from '@fleet/evidence-and-acceptance';
import {
  AgyEditTransferAdapter,
  AgyGuardAdapter,
  AgyRunnerAdapter,
  AgyRunUsageAdapter,
  AgyWorktreeRunnerAdapter,
  newAgyCopyState,
  AttemptArtifactAdapter,
  AttemptRepositoryAdapter,
  AttemptReviewLocator,
  BriefAuthoringAdapter,
  ExecutionJournalAdapter,
  ExecutionRunnerAdapter,
  ExecutorForHost,
  LocalExecutor,
  ForgeActionAdapter,
  MergeGrantAdapter,
  OpencodeApiUsageAdapter,
  RunnerForAttemptAdapter,
  RunnerSelectorAdapter,
  WorkOrderRepositoryAdapter,
  WorkspaceAdapter,
  hardenedGitArgv,
  isSafeSshHost,
  resolveRunnerCapabilityProfile,
  runnerHasHostName,
  usageRouteForAttempt,
  laneClonePathFromProfile,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type CommandExecutorPort,
  type ExecutionRunnerHost,
  type ExecutorForRecordedHostResult,
  type ForgeActionDelegate,
  type ForgeActionRequest,
  type ForgeReadAdapter,
  type GhInvocationResult,
  type LaneClonePathOf,
  type resolveRoleExecutors,
  type UsageRoute,
  type UsageRouteRefusal,
  forgeActionPushesBranch,
  isSafeAbsolutePath,
  type ExecutionRunnerPort,
  type ProjectProfileReadPort,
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
import {
  assertLaneWorktreeOfClone,
  fetchCommitArgs,
  laneCloneFromProfile,
  type LaneCloneResolver,
} from './lane-push-source.js';
import { withAgyLaneJobs } from './agy-lane-jobs.js';

/** The host-side bare relay an agy attempt's branch is verified and pushed from. */
export interface RelayPushTarget {
  readonly barePath: string;
  readonly relayHost: AttemptRunnerRecord;
}

/** Resolves the recorded bare relay of an attempt; `null` when none is recorded. */
export type RelayTargetResolver = (
  attempt: AttemptRecord,
) => Promise<RelayPushTarget | null> | RelayPushTarget | null;

/**
 * The relay recorded in an attempt's branch handoff: the relay bare clone on
 * the handoff's lane host. An attempt without a handoff has no relay.
 */
export function relayTargetFromHandoff(attempt: AttemptRecord): RelayPushTarget | null {
  const handoff = attempt.handoff;
  if (handoff === undefined || handoff === null) {
    return null;
  }
  return { barePath: handoff.bareClonePath, relayHost: handoff.laneHost };
}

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
  /** Where an agy attempt's bare relay is recorded; absent refuses every agy forge head check. */
  readonly resolveRelayTarget?: RelayTargetResolver;
  /** Where a project's clones are recorded; absent refuses every push that reads from a lane's host. */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
}

/**
 * `brief:` + a project id of at most 200 characters + `:` + a 64-hex digest.
 * A longer id is refused before any slice of the body or any repository read.
 * The length is read once.
 */
export const MAX_BRIEF_ATTEMPT_ID_LENGTH = 'brief:'.length + 200 + 1 + 64;

const BRIEF_ATTEMPT_PREFIX = 'brief:';
const BRIEF_DIGEST_LENGTH = 64;

interface BriefAttemptStore {
  findAttemptById(attemptId: string): Promise<AttemptRecord | null>;
  listAllAttempts(): Promise<readonly AttemptRecord[]>;
}

interface BriefWorkOrderStore {
  listWorkOrdersByProject(projectId: string): Promise<readonly { readonly id: string }[]>;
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
 * pick one arbitrarily. The whole store is scanned whatever its size. The
 * project's work orders are listed at most once, on the first attempt with this
 * digest. A repository failure is NOT "no attempt": a throw
 * while listing attempts or work orders, or a list whose shape the locator
 * cannot read, propagates as the locator's failure, never as a null that
 * would read as "No attempt is recorded for ...". Only a successfully read
 * store with zero (or several) matches returns null.
 */
/**
 * Read the attempt list and its length once, refusing a list whose shape the
 * locator cannot read. The length is captured exactly once, so the scan never
 * re-reads it.
 */
async function readAttemptList(
  attemptRepository: BriefAttemptStore,
): Promise<{ readonly attempts: readonly unknown[]; readonly count: number }> {
  const listed = await attemptRepository.listAllAttempts();
  if (!Array.isArray(listed)) {
    throw new Error('The attempt repository returned a list that cannot be read');
  }
  const count = listed.length;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('The attempt repository returned a list whose length cannot be read');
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

async function findUniqueBriefAttempt(
  projectId: string,
  digest: string,
  attemptRepository: BriefAttemptStore,
  workOrderRepository: BriefWorkOrderStore,
): Promise<AttemptRecord | null> {
  const { attempts: listed, count } = await readAttemptList(attemptRepository);
  let match: AttemptRecord | null = null;
  let projectWorkOrderIds: ReadonlySet<string> | undefined;
  for (let index = 0; index < count; index += 1) {
    const attempt = listed[index];
    const workOrderId = hasBriefDigestAndWorkOrderId(attempt, digest);
    if (workOrderId === null) {
      continue;
    }
    projectWorkOrderIds ??= new Set(
      (await workOrderRepository.listWorkOrdersByProject(projectId)).map((order) => order.id),
    );
    if (!projectWorkOrderIds.has(workOrderId)) {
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
 * The guard options of an agy host: an `AgyGuardAdapter` over the LOCAL
 * executor (its argv is itself the ssh invocation, so it never goes through
 * the agy host's own ssh executor), plus the declared settle seconds. A host
 * that declares no guard contributes nothing.
 */
export function buildAgyGuardOptions(
  runner: NonNullable<FleetInstallationModel['hosts'][string]>['runner'] | undefined,
  localExecutor: CommandExecutorPort,
): { guard: AgyGuardAdapter; settleSeconds?: number } | undefined {
  if (runner === undefined || runner.kind !== 'agy' || runner.guard === undefined) {
    return undefined;
  }
  return {
    guard: new AgyGuardAdapter({
      executor: localExecutor,
      sshAlias: runner.guard.sshAlias,
      command: runner.guard.command,
    }),
    ...(runner.guard.settleSeconds !== undefined
      ? { settleSeconds: runner.guard.settleSeconds }
      : {}),
  };
}

/** Where the edit transfer keeps its temporary files on the host holding the worktree. */
const AGY_TRANSFER_HOME_TEMP_DIR = '/tmp';

/** Puts the runner a homed agy host needs around its agy runner; null refuses the host. */
type WrapAgyRunner = (hostName: string, inner: AgyRunnerAdapter) => ExecutionRunnerPort | null;

/**
 * For an agy host that names a `worktreeHost`: its agy runner works on a copy
 * of the worktree the named host holds. Every other host keeps the agy runner
 * itself. A homed host whose named host does not resolve, or that declares no
 * usable worktree root, gets no runner. What is known of the copies is shared
 * by every runner this one function wraps.
 */
function buildAgyWrap(
  hosts: FleetInstallationModel['hosts'] | undefined,
  executorForHost: ExecutorForHost,
  agyExecutorForHost: (name: string) => CommandExecutorPort | null,
  resolvers: ReturnType<typeof buildAttemptResolvers>,
): WrapAgyRunner {
  const copies = newAgyCopyState();
  return (name, inner) => {
    const spec = hosts?.[name];
    if (spec?.runner?.kind !== 'agy' || spec.runner.worktreeHost === undefined) {
      return inner;
    }
    const home = executorForHost.executorForRecordedHost({
      kind: 'agy',
      remotePort: null,
      host: spec.transport === 'ssh' ? (spec.sshAlias ?? null) : null,
      hostName: name,
      agent: null,
      model: null,
      variant: null,
    });
    const agy = agyExecutorForHost(name);
    const agyRoot = spec.worktreeRoot;
    if (!home.ok || agy === null || agyRoot === undefined || !isSafeAbsolutePath(agyRoot)) {
      return null;
    }
    return new AgyWorktreeRunnerAdapter({
      inner,
      transfer: new AgyEditTransferAdapter({
        home: home.executor,
        agy,
        homeTempDir: AGY_TRANSFER_HOME_TEMP_DIR,
        agyRoot,
      }),
      agyRoot,
      copies,
      ...resolvers,
    });
  };
}

/**
 * Whether a seat of this tool may run shell commands: the declared agyMode of the one agy host agy seats are dispatched
 * on. No such host reads edit-only. Not the same question as `editOnlyModeOf` (who commits): a `full` host with a
 * `worktreeHost` runs commands.
 */
export function runnerCommandModeOf(
  seatTool: 'opencode' | 'agy',
  agyHost: ComposeExecutionHostsInput['agyHost'],
): 'edit-only' | 'commands-allowed' {
  return seatTool === 'agy' && agyHost?.mode !== 'full' ? 'edit-only' : 'commands-allowed';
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
  wrapAgyRunner: WrapAgyRunner,
): ExecutionRunnerPort | undefined {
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
  const guardOptions = buildAgyGuardOptions(
    installationModel?.hosts[agyHost.name]?.runner,
    new LocalExecutor(),
  );
  const inner = new AgyRunnerAdapter({
    executor: agyExecutor.executor,
    ...(guardOptions ?? {}),
    hostName: agyHost.name,
    ...(agyHost.sshAlias !== undefined ? { sshAlias: agyHost.sshAlias } : {}),
    mode: agyHost.mode,
    ...(agyProfile !== undefined
      ? { capabilities: agyProfile.capabilities, transport: agyProfile.transport }
      : {}),
    resolveWorktreePath: resolvers.resolveWorktreePath,
    resolveAttempt: resolvers.resolveAttempt,
  });
  return wrapAgyRunner(agyHost.name, inner) ?? undefined;
}

/**
 * KF-15b: the usage read asks the opencode server that ran the session
 * (`ocm-run --usage`) over the route a review of the same attempt dials. The
 * route rule itself lives in the shared helper; only the missing locator is
 * decided here.
 */
function buildOpencodeRouteForAttempt(
  reviewLocatorRef: ComposeExecutionHostsInput['reviewLocatorRef'],
): (attempt: AttemptRecord) => UsageRoute | UsageRouteRefusal {
  return (attempt) => {
    const locator = reviewLocatorRef.locator;
    if (locator === undefined) {
      return { ok: false, reason: 'no review locator composed' };
    }
    return usageRouteForAttempt(locator, attempt);
  };
}

/** The ports and configuration the head verification reads through. */
export interface VerifyHeadDeps {
  readonly worktreeSshHost: string | undefined;
  readonly readGitHeadOverSsh: typeof readGitHeadOverSsh;
  readonly readGitHeadLocally: typeof readGitHeadLocally;
  readonly readGitHead: typeof readGitHead;
  readonly runGitCommand: (args: readonly string[]) => Promise<string>;
  readonly resolveRelayTarget?: RelayTargetResolver;
  /** Finds the clone a push reads from; without it nothing is pushed from a lane's host. */
  readonly resolveLaneClone?: LaneCloneResolver;
}

/**
 * The host a push reads the commit from: an ssh alias, `null` for this
 * machine, or `undefined` when the branch needs no push from here. `gh pr
 * create` (and `push-to-pr`) needs the branch on origin, so a worktree on
 * another host always is pushed, a recorded local one with the push-origin
 * flag, and a legacy record when its worktree is not on this machine.
 */
function pushSourceHost(
  recordedRoute: RecordedHeadRoute | null,
  attempt: AttemptRecord,
  worktreeSshHost: string | undefined,
): string | null | undefined {
  if (recordedRoute === null) {
    return worktreeSshHost !== undefined && !existsSync(attempt.worktreePath) ? worktreeSshHost : undefined;
  }
  if (recordedRoute.route === 'ssh') {
    return recordedRoute.alias;
  }
  return process.env.FLEET_FORGE_PUSH_ORIGIN === '1' ? null : undefined;
}

/** The names a project's clone may be recorded under for the worktree's host; none for a legacy record. */
function worktreeHostNames(
  recorded: AttemptRunnerRecord | null,
  resolution: Extract<ExecutorForRecordedHostResult, { ok: true }>,
  hosts: Readonly<Record<string, unknown>> | undefined,
): string[] {
  if (resolution.hostSpec === undefined) {
    return [];
  }
  // A record with only an alias resolved to a host whose name is its key in the installation.
  const resolvedName = Object.entries(hosts ?? {}).find(([, spec]) => spec === resolution.hostSpec)?.[0];
  return [recorded?.hostName?.trim(), resolution.worktreeHostName, resolvedName].filter(
    (name): name is string => name !== undefined && name !== '',
  );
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

/** Where the recorded commit is fetched from, and the executor of the host that holds it. */
interface LanePushSource {
  /** Set when the clone is on another host. */
  readonly sshHost: string | null;
  readonly executor: CommandExecutorPort;
  readonly hostNames: readonly string[];
}

/**
 * Fetch the verified commit from the project's clone on the worktree's host
 * and push it to origin. The lane folder only has to be a worktree of that
 * clone; nothing is fetched from it. An unsafe ssh host refuses before any
 * command runs.
 */
async function pushRecordedCommit(
  input: {
    readonly attempt: AttemptRecord;
    readonly source: LanePushSource;
    readonly head: string;
    readonly branchName: string;
    readonly pushArgs: readonly string[];
  } & Pick<VerifyHeadDeps, 'runGitCommand' | 'resolveLaneClone'>,
): Promise<void> {
  const { attempt, source, head, branchName, pushArgs, runGitCommand, resolveLaneClone } = input;
  if (source.sshHost !== null && !isSafeSshHost(source.sshHost)) {
    throw new Error(`Refusing to fetch from unsafe SSH host: '${source.sshHost}'`);
  }
  const { worktreePath } = attempt;
  assertUsableWorktreePath(worktreePath);
  const clonePath = (await resolveLaneClone?.(attempt, source.hostNames)) ?? null;
  if (clonePath === null) {
    throw new Error(`Refusing to push ${attempt.id}: no clone is recorded for its project on its host`);
  }
  await assertLaneWorktreeOfClone(source.executor, clonePath, worktreePath);
  const from = source.sshHost === null ? clonePath : `${source.sshHost}:${clonePath}`;
  await runGitCommand(fetchCommitArgs(from, head, branchName));
  await runGitCommand(pushArgs);
}

const HEX_40_PATTERN = /^[0-9a-f]{40}$/;
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/;
const RELAY_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

/** A branch name that is one valid, option-safe git branch ref; the name is never echoed. */
export function assertSafeBranchName(branchName: unknown): asserts branchName is string {
  if (
    typeof branchName !== 'string' ||
    branchName.length === 0 ||
    branchName.length > 200 ||
    branchName === 'HEAD' ||
    branchName.startsWith('-') ||
    branchName.startsWith('/') ||
    branchName.endsWith('/') ||
    branchName.endsWith('.') ||
    branchName.endsWith('.lock') ||
    branchName.includes('..') ||
    branchName.includes('//') ||
    !BRANCH_NAME_PATTERN.test(branchName) ||
    branchName
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
  ) {
    throw new Error('Refusing forge head check: unsafe branch name');
  }
}

/** An absolute, normalised relay path in a narrow alphabet; the path is never echoed. */
export function assertUsableRelayPath(barePath: unknown): asserts barePath is string {
  if (
    typeof barePath !== 'string' ||
    barePath.length < 2 ||
    barePath.length > 512 ||
    !barePath.startsWith('/') ||
    barePath.endsWith('/') ||
    barePath.includes('\0')
  ) {
    throw new Error('Refusing forge head check: unusable relay path');
  }
  try {
    assertUsableWorktreePath(barePath);
  } catch {
    throw new Error('Refusing forge head check: unusable relay path');
  }
  const segments = barePath.slice(1).split('/');
  const usable = segments.every(
    (segment) =>
      RELAY_PATH_SEGMENT_PATTERN.test(segment) &&
      segment !== '.' &&
      segment !== '..' &&
      !segment.startsWith('-'),
  );
  if (!usable) {
    throw new Error('Refusing forge head check: unusable relay path');
  }
}

/**
 * Read `refs/heads/<branch>` on a bare relay repository. A bare repository has
 * no checked-out HEAD to read, so the branch ref itself is verified; command
 * output is never echoed into a refusal.
 */
export async function readRelayBranchHead(
  executor: CommandExecutorPort,
  barePath: string,
  branchName: string,
): Promise<string> {
  assertSafeBranchName(branchName);
  assertUsableRelayPath(barePath);
  const result = await executor.run(
    hardenedGitArgv(barePath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}^{commit}`]),
    { timeoutMs: 60_000 },
  );
  if (result.errorCode !== undefined || result.signal !== null || result.exitCode !== 0) {
    throw new Error(`Relay branch refs/heads/${branchName} could not be read`);
  }
  const sha = result.stdout.trim();
  if (!HEX_40_PATTERN.test(sha)) {
    throw new Error(`Relay branch refs/heads/${branchName} did not resolve to a 40-hex commit`);
  }
  return sha;
}

/**
 * Fetch the verified head from the bare relay (over its ssh alias, or from the
 * local path) and push it to origin. A relay push never depends on
 * FLEET_FORGE_PUSH_ORIGIN, and nothing runs before every input is validated.
 */
export async function fetchAndPushBranchFromRelay(input: {
  readonly relayRoute: RecordedHeadRoute;
  readonly barePath: string;
  readonly branchName: string;
  readonly headSha: string;
  readonly pushArgs: readonly string[];
  readonly runGitCommand: (args: readonly string[]) => Promise<string>;
}): Promise<void> {
  const { relayRoute, barePath, branchName, headSha, pushArgs, runGitCommand } = input;
  assertSafeBranchName(branchName);
  assertUsableRelayPath(barePath);
  if (typeof headSha !== 'string' || !HEX_40_PATTERN.test(headSha)) {
    throw new Error('Refusing to push a relay head that is not a 40-hex commit');
  }
  let source = barePath;
  if (relayRoute.route === 'ssh') {
    if (!isSafeSshHost(relayRoute.alias)) {
      throw new Error(`Refusing to fetch from unsafe SSH host: '${relayRoute.alias}'`);
    }
    source = `${relayRoute.alias}:${barePath}`;
  }
  await runGitCommand(['fetch', '--force', '--', source, `${headSha}:refs/heads/${branchName}`]);
  await runGitCommand(pushArgs);
}

/**
 * An agy attempt's branch lives on the host-side bare relay, never in the
 * sealed container clone: the head is verified there and, for the pushing
 * kinds, fetched from there and pushed to origin. Any missing piece throws;
 * it never falls back to the container clone.
 */
async function verifyAndPushAgyRelayHead(
  attempt: AttemptRecord,
  branchName: string,
  request: ForgeActionRequest,
  deps: Pick<VerifyHeadDeps, 'resolveRelayTarget' | 'runGitCommand'> & {
    readonly executorForHost: ExecutorForHost;
    readonly headRouteForExecutor: typeof headRouteForExecutor;
  },
): Promise<string> {
  assertSafeBranchName(branchName);
  const relayTarget =
    deps.resolveRelayTarget === undefined ? null : await deps.resolveRelayTarget(attempt);
  if (relayTarget === null || relayTarget === undefined || typeof relayTarget !== 'object') {
    throw new Error(`Cannot verify or push agy attempt ${attempt.id}: no bare relay target is recorded`);
  }
  assertUsableRelayPath(relayTarget.barePath);
  if (!runnerHasHostName(relayTarget.relayHost)) {
    throw new Error(`Refusing relay operation for ${attempt.id}: relay host has no recorded hostName`);
  }
  const relayResolution = deps.executorForHost.executorForRecordedHost(relayTarget.relayHost);
  if (!relayResolution.ok) {
    throw new Error(relayResolution.reason);
  }
  if (relayResolution.hostSpec === undefined) {
    throw new Error(
      `Refusing relay operation for ${attempt.id}: relay host must be a confirmed installation host`,
    );
  }
  const relayRoute = deps.headRouteForExecutor(relayResolution.executor);
  const head = await readRelayBranchHead(relayResolution.executor, relayTarget.barePath, branchName);
  if (!forgeActionPushesBranch(request.kind) || head !== request.expectedHeadSha) {
    return head;
  }
  const branchRef = `${head}:refs/heads/${branchName}`;
  const pushArgs =
    request.kind === 'push-to-pr' ? ['push', 'origin', branchRef] : ['push', '-f', 'origin', branchRef];
  await fetchAndPushBranchFromRelay({
    relayRoute,
    barePath: relayTarget.barePath,
    branchName,
    headSha: head,
    pushArgs,
    runGitCommand: deps.runGitCommand,
  });
  return head;
}

/**
 * The reviewed GitHub CLI subprocess verifies the live HEAD of the attempt's
 * own worktree before anything is pushed or merged, so a moved branch head is
 * never pushed or merged on stale readiness. An agy record is read from its
 * relay instead, unless another host holds its worktree.
 */
export function createVerifyCurrentHeadSha(deps: {
  readonly attemptRepository: BriefAttemptStore;
  readonly executorForHost: ExecutorForHost;
  readonly headRouteForExecutor: typeof headRouteForExecutor;
  /** Whether another host holds this record's worktree; absent means none does. */
  readonly isWorktreeHeldElsewhere?: (recorded: AttemptRunnerRecord) => boolean;
  /** The installation's hosts by name. */
  readonly installationHosts?: Readonly<Record<string, unknown>>;
} & VerifyHeadDeps): (branchName: string, request: ForgeActionRequest) => Promise<string> {
  return async (branchName, request) => {
    const attempt = await deps.attemptRepository.findAttemptById(request.attemptId);
    if (attempt === null) {
      throw new Error(`No attempt is recorded for ${request.attemptId}`);
    }
    if (attempt.runner?.kind === 'agy' && deps.isWorktreeHeldElsewhere?.(attempt.runner) !== true) {
      return verifyAndPushAgyRelayHead(attempt, branchName, request, deps);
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
    if (head !== request.expectedHeadSha) {
      return head;
    }
    const sshHost = pushSourceHost(recordedRoute, attempt, deps.worktreeSshHost);
    if (sshHost !== undefined) {
      await pushRecordedCommit({
        attempt,
        source: {
          sshHost,
          executor: recordedResolution.executor,
          hostNames: worktreeHostNames(recorded, recordedResolution, deps.installationHosts),
        },
        head,
        branchName,
        pushArgs,
        runGitCommand: deps.runGitCommand,
        resolveLaneClone: deps.resolveLaneClone,
      });
    }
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
  const resolveRelayTarget = input.resolveRelayTarget ?? relayTargetFromHandoff;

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
  const clonePathOf: LaneClonePathOf =
    input.profileRead === undefined
      ? async () => null
      : laneClonePathFromProfile({
          findWorkOrderById: (id) => workOrderRepository.findWorkOrderById(id),
          profileRead: input.profileRead,
        });
  reviewLocatorRef.locator = new AttemptReviewLocator({
    clonePathOf,
    findAttempt: (attemptId) => findAttemptForReview(attemptId, attemptRepository, workOrderRepository),
    executorForHost,
    hosts: options?.installation?.hosts,
    legacyRoute: {
      ...(runnerRemotePort !== undefined ? { remotePort: runnerRemotePort } : {}),
      ...(runnerRemoteHost !== undefined ? { remoteHost: runnerRemoteHost } : {}),
    },
    // Base run of the changed tests, off unless the operator host sets `FLEET_TEST_PROOF=1`.
    ...((options?.env ?? process.env).FLEET_TEST_PROOF === '1' ? { baseTests: true } : {}),
  });
  // C2': the artifact adapter is built before the workspace adapter so the
  // removal's fail-closed manifest gate reads through the same executors.
  const attemptArtifact = new AttemptArtifactAdapter({
    receivedCommits: { listAttemptsByWorktreePath: (folder) => attemptRepository.listAttemptsByWorktreePath(folder), clonePathOf },
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
  });
  const workspace = new WorkspaceAdapter({
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
    checkArtifactManifest: (request) => attemptArtifact.checkArtifactManifestForRemoval(request),
    laneRecords: attemptRepository,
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
  // The lanes of a guarded agy host run as jobs when the operator host asks for it; else this is the wrap itself.
  const wrapAgyRunner = withAgyLaneJobs(
    buildAgyWrap(installationModel?.hosts, executorForHost, agyExecutorForHost, attemptResolvers),
    {
      hosts: installationModel?.hosts,
      stateDir,
      env: options?.env ?? process.env,
      resolveAttempt: attemptResolvers.resolveAttempt,
    },
  );
  const runnerForAttempt = new RunnerForAttemptAdapter({
    hosts: options?.installation?.hosts,
    legacyRunner: runner,
    ocmRunBin,
    executor: roleExecutors.orchestrator,
    agyExecutorForHost,
    wrapAgyRunner,
    // Only a homed host's runner here takes its host's guard.
    agyGuardForHost: (name) => {
      const runnerSection = installationModel?.hosts[name]?.runner;
      return runnerSection?.kind === 'agy' && runnerSection.worktreeHost !== undefined
        ? buildAgyGuardOptions(runnerSection, new LocalExecutor())
        : undefined;
    },
    runSubprocess: options?.runSubprocess,
    ...buildRunnerProfileFields(runnerProfile),
    resolveWorktreePath: attemptResolvers.resolveWorktreePath,
    resolveAttempt: attemptResolvers.resolveAttempt,
  });
  // AG-5: the agy runner of the installation's agy lane-runner host. Absent
  // host or executor: no agy runner, and an agy reservation is refused as
  // runner-not-available.
  const agyRunner = buildAgyRunner(
    agyHost,
    executorForHostName,
    installationModel,
    attemptResolvers,
    wrapAgyRunner,
  );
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
  // An agy attempt is answered from the measurement on its own record instead.
  const opencodeUsage = new AgyRunUsageAdapter(
    new OpencodeApiUsageAdapter({
      ocmRunBin,
      routeForAttempt: buildOpencodeRouteForAttempt(reviewLocatorRef),
    }),
  );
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
        isWorktreeHeldElsewhere: (recorded) => {
          const resolved = executorForHost.executorForRecordedHost(recorded);
          if (resolved.ok) return resolved.worktreeHostName !== undefined;
          // A host that names a worktreeHost never reads a relay: the head check refuses with the reason.
          const runner = options?.installation?.hosts?.[recorded.hostName?.trim() ?? '']?.runner;
          return runner?.kind === 'agy' && runner.worktreeHost !== undefined;
        },
        attemptRepository,
        executorForHost,
        headRouteForExecutor,
        worktreeSshHost,
        readGitHeadOverSsh,
        readGitHeadLocally,
        readGitHead,
        runGitCommand,
        resolveRelayTarget,
        installationHosts: options?.installation?.hosts,
        ...(input.profileRead === undefined
          ? {}
          : {
              resolveLaneClone: laneCloneFromProfile({
                findWorkOrderById: (id) => workOrderRepository.findWorkOrderById(id),
                profileRead: input.profileRead,
              }),
            }),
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

