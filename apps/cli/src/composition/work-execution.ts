/**
 * Work-execution composition (SPLIT-2): builds the execution object and the
 * consumer-side adapters from the shared root inputs; called by the CLI
 * composition root.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { types } from 'node:util';
import { join } from 'node:path';

import { effectiveDispatchMode, MAX_RUNNER_REGISTRY_BYTES, parseRunnerRegistry, type RunnerRegistryEntry } from '@fleet/onboarding';

import { withFileLock, writeJsonAtomically } from '../file-store.js';
import { createPullStartClient } from '../shadow-pull-client.js';
import { newUlid } from '../ulid.js';
import { autoMergeSettingsFromLoad } from '../auto-merge-settings.js';
import { buildWorktreeRecreate } from './worktree-recreate.js';

import {
  WorktreeRecreateAdapter,
  AcceptanceAssessmentAdapter,
  AcceptanceEvidenceAdapter,
  ActionAuthorizationAdapter,
  AllowedSeatAdapter,
  AutoMergeAttemptUseCase,
  AutoMergeOwnerRoutingAdapter,
  BriefKnowledgeAdapter,
  CancelPreparedAttemptUseCase,
  CollectAttemptArtifactsUseCase,
  CommitEditOnlyAttemptUseCase,
  CommitSeatSelectionUseCase,
  ConductorHaltAdapter,
  CutoverJournalAdapter,
  DispatchAttemptUseCase,
  budgetRestingResolver,
  freeSeatBarResolver,
  seatBarResolver,
  turnedOffSeatsOf,
  ExecuteAuthorizedForgeActionUseCase,
  ExplainAttemptUseCase,
  EnqueueMergeUseCase,
  ExecutionObservationAdapter,
  GatePredicateAdapter,
  GateReceiptReuseAdapter,
  HeldWorkOrderRepositoryAdapter,
  DropHeldWorkOrderUseCase,
  ListHeldWorkOrdersUseCase,
  ProcessTreeTerminationAdapter,
  WorktreeExistenceAdapter,
  BriefReadRepositoryAdapter,
  DeclarationRepositoryAdapter,
  DeclareLaneActivityUseCase,
  DEFAULT_BOARD_POLICY,
  ImportLanePlanUseCase,
  ImportTrainStateUseCase,
  LinkPullRequestUseCase,
  OwnerItemsWriteAdapter,
  RecordBriefReadUseCase,
  SyncPlanDecisionsUseCase,
  InspectAttemptUseCase,
  InspectWorkOrderUseCase,
  KillallHaltMarkerAdapter,
  KillallTrainPauseAdapter,
  AttemptDiffFactsAdapter,
  cloneForAttemptFromProfiles,
  LaneDiffCheckAdapter,
  LanePlanRepositoryAdapter,
  MergeRecordRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LaneUsageLogFileAdapter,
  LandAdoptionFileRepositoryAdapter,
  LegacyTrainStateReadAdapter,
  ListMergeQueueUseCase,
  ListUnregisteredProjectsUseCase,
  LocalExecutor,
  MergeGrantAdapter,
  MergeQueueRepositoryAdapter,
  AuthorityEventJournalAdapter,
  PolicyMergeGrantAdapter,
  PrepareBriefPackageUseCase,
  PrepareFixAttemptUseCase,
  PreviewSeatSelectionUseCase,
  ProbeProjectUseCase,
  ProjectProbeAdapter,
  ProjectProfileReadAdapter,
  ReadSeatCatalogUseCase,
  ReconcileAttemptUseCase,
  RegisterWorkOrderUseCase,
  RequestAttemptAcceptanceUseCase,
  ReserveExecutionCapacityUseCase,
  SeatCatalogAdapter,
  SeatHealthStoreAdapter,
  SeatObservationRepositoryAdapter,
  SeatTicketRepositoryAdapter,
  ShadowLedgerFileAdapter,
  PullRunnerAdapter,
  pullStartJobId,
  PullStartLedgerFileAdapter,
  ShadowPullRunnerAdapter,
  SpendBudgetAdapter,
  SpendLedgerFileAdapter,
  StopAttemptUseCase,
  consumptionId,
  forgeActionScope,
  observationEventKind,
  readGateDeclaredEnvironmentDigest,
  readGateToolchainVersions,
  sha256HexDigest,
  flagAuditGap,
  gatherSeatSelectionFacts,
  type GatherSeatSelectionRequest,
  type PreviewSeatSelectionDependencies,
  withStopAuthorityEvents,
  type AttemptArtifactAdapter,
  type AttemptRecord,
  AttemptRepositoryAdapter,
  type AutoMergeSettingsPort,
  type BriefAuthoringAdapter,
  type CiSuiteResultsAdapter,
  ExecutionJournalAdapter,
  type ExecutionRunnerAdapter,
  type ExecutionRunnerHost,
  type ExecutionRunnerPort,
  type PullStartClientPort,
  type ExecutorForHost,
  type ExecutorForRecordedHostResult,
  type ForgeActionAdapter,
  ForgeObservation,
  ForgeObservationRepositoryAdapter,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  MERGE_RECORD_SCHEMA_VERSION,
  PLAN_PROJECT_ID_PATTERN,
  type ForgeObservationCiState,
  type ForgeObservationPullRequestRecord,
  type ForgeObservationRepositoryPort,
  type ForgeObservationSaveOutcome,
  type ForgeReadAdapter,
  type ForgeReadPort,
  type LanePlanRecord,
  type LanePlanRepositoryPort,
  type ListPullRequestsResult,
  type MergeRecordRecord,
  type MergeRecordRepositoryPort,
  type MergeRecordSaveOutcome,
  type OpenDecisionItemResult,
  type OwnerItemsWritePort,
  type ProjectProfileView,
  type PullRequestLinkRecord,
  type ReadPullRequestResult,
  type ResolvePlanDecisionResult,
  type UsagePort,
  type ProjectProfileReadPort,
  type ProjectProbeRecordAdapter,
  type RunnerForAttemptAdapter,
  type RunnerSelectorAdapter,
  WorkOrderRepositoryAdapter,
  type WorkspaceAdapter,
  type resolveInstallationForgeMode,
  type resolveRunnerCapabilityProfile,
  worktreeHostNameOf,
} from '@fleet/work-execution';
import { assessmentIdForAttempt } from '@fleet/evidence-and-acceptance';
import {
  isSameModelFamily,
  underlyingModelFamily,
  type AttemptDiffFactsPort,
  type AttemptOwnerDecisionAdapter,
  type OwnerDecisionAdapter,
} from '@fleet/evidence-and-acceptance';
import {
  type CoordinationRequestRepositoryAdapter,
  type IssuePolicyForgeGrantUseCase,
} from '@fleet/operator-coordination';
import {
  type FleetInstallationModel,
  type LoadResult,
  resolveConductorPolicy,
  resolveSeatsPolicy,
} from '@fleet/installation';

import type { FleetCliRuntime, FleetCliRuntimeOptions } from '../composition.js';
import type { readJsonRecord } from '../composition.js';
import { canonicalLanePlanSidecarJson, readAcceptanceForAttempt } from '@fleet/work-execution';

/** Grant-to-attempt binding persisted for cross-process forge execution. */
interface AuthorizationCoordinates {
  readonly attemptId: string;
  readonly expectedHeadSha: string;
}

/**
 * The bound on recording one start for the shadow pull, after the real start has answered. The run store alone takes
 * a few hundred milliseconds to read on a busy installation, more than the adapter's default allows.
 */
const SHADOW_PULL_RECORD_TIMEOUT_MS = 1_500;

export interface PullRunnerWiring {
  /** `FLEET_SHADOW_PULL_RUNNERS`: the owner-placed runner registry; unset or blank keeps every start on ssh. */
  readonly registryPath: string | undefined;
  readonly stateDir: string | undefined;
  readonly hostName: string | undefined;
  readonly inner: ExecutionRunnerPort;
  readonly listRuns: () => Promise<
    readonly { readonly runId: string; readonly workOrderId: string; readonly attemptIds: readonly string[] }[]
  >;
  readonly findWorkOrder: (workOrderId: string) => Promise<{ readonly repository: string } | null>;
  /** The client of pull starts, or null when it is not configured. */
  readonly pullClient: () => PullStartClientPort | null;
  /** Told, as a fixed code, that a start was not recorded for the shadow or went over ssh instead of the runner. */
  readonly onProblem?: (code: string) => void;
}

/** The registry's entry for a host, or undefined when there is none or the file cannot be read as a registry. */
function shadowPullRunnerOf(registryPath: string, hostName: string): RunnerRegistryEntry | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(registryPath, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(descriptor).isFile()) return undefined;
    // One byte more than allowed is asked for, so a file that is too long is seen without reading the rest of it.
    const buffer = Buffer.alloc(MAX_RUNNER_REGISTRY_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) read = readSync(descriptor, buffer, length, buffer.length - length, null);
    if (length > MAX_RUNNER_REGISTRY_BYTES) return undefined;
    const parsed = parseRunnerRegistry(JSON.parse(buffer.toString('utf8', 0, length)));
    return parsed.ok ? parsed.registry.runners.find((entry) => entry.host === hostName) : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** `inner` with every start sent to the runner `pick` names at that moment; everything else stays with `inner`. */
function startingThrough(inner: ExecutionRunnerPort, pick: () => ExecutionRunnerPort): ExecutionRunnerPort {
  return {
    startSession: (request) => pick().startSession(request),
    describeCapabilities: () => inner.describeCapabilities(),
    inspectSession: (...args) => inner.inspectSession(...args),
    stopSession: (...args) => inner.stopSession(...args),
    describeRunner: inner.describeRunner?.bind(inner),
    inspectWorktreeRun: inner.inspectWorktreeRun?.bind(inner),
    abortWorktreeRun: inner.abortWorktreeRun?.bind(inner),
    listSessions: inner.listSessions?.bind(inner),
  };
}

/**
 * The dispatch runner of one host. The host's registry entry says how its lanes start, and it is read again at every
 * start, so changing the value back and forth needs no restart: `ssh` is the inner runner alone, `shadow` records each
 * started session for the shadow pull after the real start has answered, `pull` starts the lane through the runner. A
 * host without an entry when this is composed keeps the very same runner object, and an entry that cannot be read is ssh.
 */
export function composePullRunnerForHost(wiring: PullRunnerWiring): ExecutionRunnerPort {
  const { registryPath, stateDir, hostName, inner, onProblem } = wiring;
  if (registryPath === undefined || registryPath.trim() === '') return inner;
  if (stateDir === undefined || stateDir.trim() === '' || hostName === undefined) return inner;
  if (shadowPullRunnerOf(registryPath, hostName) === undefined) return inner;
  // One read of the run store per start, shared by the two values below: it is most of the time the record takes.
  const runs = new WeakMap<object, ReturnType<PullRunnerWiring['listRuns']>>();
  const runOf = async (request: { readonly attemptId: string }) => {
    const listed = runs.get(request) ?? wiring.listRuns();
    runs.set(request, listed);
    return (await listed).find((run) => run.attemptIds.includes(request.attemptId));
  };
  const repository = async (request: { readonly attemptId: string }) => {
    const run = await runOf(request);
    return run === undefined ? null : (await wiring.findWorkOrder(run.workOrderId))?.repository;
  };
  const problem = onProblem === undefined ? {} : { onNotRecorded: onProblem, onFallback: onProblem };
  return startingThrough(inner, () => {
    const entry = shadowPullRunnerOf(registryPath, hostName);
    if (entry === undefined) {
      onProblem?.('pull-registry-unreadable');
      return inner;
    }
    const { runnerId } = entry;
    switch (effectiveDispatchMode(entry)) {
      case 'shadow':
        return new ShadowPullRunnerAdapter({
          mode: 'shadow',
          inner,
          ledger: new ShadowLedgerFileAdapter({ stateDir }),
          runnerId,
          runId: async (request) => (await runOf(request))?.runId,
          repository,
          lockTimeoutMs: SHADOW_PULL_RECORD_TIMEOUT_MS,
          ...problem,
        });
      case 'pull': {
        const client = wiring.pullClient();
        if (client === null) {
          onProblem?.('pull-client-unavailable');
          return inner;
        }
        return new PullRunnerAdapter({ inner, client, ledger: new PullStartLedgerFileAdapter({ stateDir }), runnerId, repository, ...problem });
      }
      default:
        return inner;
    }
  });
}

/** Cancels the pull start of an attempt's current dispatch; does nothing when no pull client is configured. */
export function composeCancelPendingStart(
  env: Readonly<Record<string, string | undefined>>,
  createClient: typeof createPullStartClient = createPullStartClient,
): (attempt: AttemptRecord) => Promise<void> {
  return async (attempt) => {
    if (attempt.dispatchRevision === undefined) return;
    await createClient(env)?.cancelStart(pullStartJobId(attempt.id, attempt.dispatchRevision));
  };
}

export interface ComposeExecutionInput {
  readonly stateDir?: string;
  /** CDR1c: the conductor's in-memory lane-run stores, passed only when `stateDir` is omitted or blank. */
  readonly laneRunRepository?: Pick<LaneRunRepositoryAdapter, 'list'>;
  readonly laneRunJournal?: Pick<LaneRunJournalAdapter, 'listForRun'>;
  readonly options?: FleetCliRuntimeOptions;
  /** The gate settle already read and validated once by the runtime; the raw option is never read here. */
  readonly gateSettleMs?: number;
  readonly installationModel?: FleetInstallationModel;
  readonly runnerHost?: ExecutionRunnerHost;
  readonly runnerProfile: ReturnType<typeof resolveRunnerCapabilityProfile>;
  readonly forgeMode: ReturnType<typeof resolveInstallationForgeMode>;
  readonly autoMergeLoad: () => LoadResult;
  readonly evidence: FleetCliRuntime['evidence'];
  readonly knowledge: FleetCliRuntime['knowledge'];
  readonly coordination: FleetCliRuntime['coordination'];
  readonly coordinationRequestRepository: CoordinationRequestRepositoryAdapter;
  readonly ownerDecision: OwnerDecisionAdapter;
  readonly attemptOwnerDecision: AttemptOwnerDecisionAdapter;
  readonly attemptLookup: { inspectAttempt?: InspectAttemptUseCase; attemptDiffFacts?: AttemptDiffFactsPort };
  readonly forgeRead: ForgeReadAdapter;
  readonly issuePolicyForgeGrantUseCase: IssuePolicyForgeGrantUseCase;
  /** The merge-pass grant adapter (DT6b), constructed by the host composition. */
  readonly mergeGrant: MergeGrantAdapter;
  readonly profileRead: ProjectProfileReadPort;
  readonly probeRecord: ProjectProbeRecordAdapter;
  readonly executorForHostName: (name: string) => ExecutorForRecordedHostResult;
  readonly workOrderRepository: WorkOrderRepositoryAdapter;
  readonly attemptRepository: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly ciSuites: CiSuiteResultsAdapter;
  readonly executorForHost: ExecutorForHost;
  readonly workspace: WorkspaceAdapter;
  readonly runner: ExecutionRunnerAdapter;
  readonly runnerForAttempt: RunnerForAttemptAdapter;
  readonly agyRunner?: ExecutionRunnerPort;
  readonly runnerSelector: RunnerSelectorAdapter;
  readonly attemptArtifact: AttemptArtifactAdapter;
  readonly opencodeUsage: UsagePort;
  readonly briefAuthoring: BriefAuthoringAdapter;
  readonly forgeAction: ForgeActionAdapter;
  readonly editOnlyModeOf: (
    attempt: AttemptRecord,
    hosts: FleetInstallationModel['hosts'] | undefined,
  ) => 'edit-only' | 'not-edit-only' | 'unknown';
  /** Whether a seat of this tool may run shell commands on the host it is dispatched on. */
  readonly runnerCommandModeOf: (seatTool: 'opencode' | 'agy') => 'edit-only' | 'commands-allowed';
  readonly readJsonRecord: typeof readJsonRecord;
}

/** The durable stores the seat preview reads, opened so that it can never write one. */
function readOnlySeatStores(stateDir: string | undefined) {
  return {
    workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir, readOnly: true }),
    attemptRepo: new AttemptRepositoryAdapter({ stateDir, readOnly: true }),
    seatTicketRepo: new SeatTicketRepositoryAdapter({ stateDir, readOnly: true }),
    seatObservationRepo: new SeatObservationRepositoryAdapter({ stateDir, readOnly: true }),
    executionJournal: new ExecutionJournalAdapter({ stateDir, readOnly: true }),
  };
}

/**
 * The delegate the profile reads share: the coordination root's own listing,
 * which never quarantines an unreadable store.
 */
function profileReadDelegate(coordination: FleetCliRuntime['coordination']) {
  return {
    inspect: async ({ projectId }: { projectId: string }) => {
      const listed = await coordination.listProjectProfilesReadOnly.listProjectProfiles({});
      if (listed.outcome !== 'listed') return listed;
      const profile = listed.profiles.find((entry) => entry.projectId === projectId);
      return profile === undefined ? { outcome: 'not-found' } : { outcome: 'found', profile };
    },
  };
}

/** Project profiles through the instance that never quarantines an unreadable store. */
function readOnlyProfileRead(coordination: FleetCliRuntime['coordination']) {
  return new ProjectProfileReadAdapter(profileReadDelegate(coordination));
}

/**
 * The profile read the forge observation uses: the same delegate, plus the
 * active listing, so a repository that names no project still finds its one.
 */
function forgeProfileRead(coordination: FleetCliRuntime['coordination']) {
  return new ProjectProfileReadAdapter({
    ...profileReadDelegate(coordination),
    list: async () => coordination.listProjectProfilesReadOnly.listProjectProfiles({ status: 'active' }),
  });
}

/** The installation's lane-runner hosts, as the seat preview's busy check reads them. */
function seatRunnerHostsOf(model: FleetInstallationModel | undefined) {
  return Object.entries(model?.hosts ?? {}).flatMap(([name, { runner }]) => {
    if (runner === undefined) return [];
    const { kind, maxLanes } = runner;
    return [{ name, kind, ...(maxLanes !== undefined ? { maxLanes } : {}) }];
  });
}

/** The hosts an opencode lane may run on. */
function opencodeLaneHostNamesOf(model: FleetInstallationModel | undefined): string[] {
  return Object.entries(model?.hosts ?? {})
    .filter(([, { roles, runner }]) => roles.includes('lane-runner') && runner?.kind === 'opencode')
    .map(([name]) => name);
}

/** The owner's cost class per seat id; a seat without one is left out. */
function seatCostClassesOf(model: FleetInstallationModel | undefined) {
  const classes = (model?.seats ?? []).flatMap(({ id, costClass }) =>
    costClass === undefined ? [] : [[id, costClass] as const],
  );
  return new Map(classes);
}

// ---------------------------------------------------------------------------
// The forge observation recorder behind `forge sync`.
// ---------------------------------------------------------------------------

/** What one project's observation recorded. */
export interface RecordedForgeObservation {
  readonly projectId: string;
  readonly repository: string;
  readonly pullRequests: number;
  readonly mergeRecords: number;
  readonly decisionItems: number;
}

/** The one observation request the forge sync command makes. */
export interface RecordForgeObservationRequest {
  /** The one project to observe; absent when the repository names it. */
  readonly projectId?: string;
  /** The `owner/repo` to read; absent reads the project's own repository. */
  readonly repository?: string;
  /** The one pull request to read; absent reads every pull request of the repository. */
  readonly pullRequestNumber?: number;
}

export type RecordForgeObservationResult =
  | { readonly outcome: 'recorded'; readonly observations: readonly RecordedForgeObservation[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

export interface RecordForgeObservationDependencies {
  /** The read-only forge read: the pull request listing and the single read. */
  readonly forgeRead: ForgeReadPort;
  /** The observation store; one record per (project, repository). */
  readonly observations: ForgeObservationRepositoryPort;
  /** The merge-record store; a merged pull request is recorded once. */
  readonly mergeRecords: MergeRecordRepositoryPort;
  /** The lane-plan store; it names the lane a pull request belongs to. */
  readonly lanePlans: LanePlanRepositoryPort;
  /** The owner-item writer; a closed pull request opens one owner decision. */
  readonly ownerItems: OwnerItemsWritePort;
  /** The project profiles; they name each project's repository. */
  readonly profiles: ProjectProfileReadPort;
  /** The trusted Proxy detector; the observation record is decoded through it. */
  readonly isProxy: (value: unknown) => boolean;
  /** The clock; one instant per observation, read before the forge is read. */
  readonly nowIso: () => string;
}

/** The earliest instant a listing may name: every open pull request, and every one that ever ended. */
const FORGE_OBSERVATION_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/** `owner/repo`, in a forge's own name characters only. */
const FORGE_OBSERVATION_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;

/** The owner decision one closed pull request opens; the key stays the same on every later sync. */
function forgeObservationDecisionId(number: number): string {
  return `pr-closed-${number}`;
}

/** One project, its repository and the pull request the operator named, if any. */
interface ForgeObservationTarget {
  readonly projectId: string;
  readonly repository: string;
  readonly pullRequestNumber: number | undefined;
}

type ForgeObservationTargets =
  | { readonly outcome: 'resolved'; readonly targets: readonly ForgeObservationTarget[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

type ForgeObservationRead =
  | { readonly outcome: 'read'; readonly pullRequests: readonly ForgeObservationPullRequestRecord[] }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

type ForgeObservationCount =
  | { readonly outcome: 'counted'; readonly count: number }
  | { readonly outcome: 'unavailable'; readonly reason: string }
  | { readonly outcome: 'refused'; readonly reason: string };

/**
 * One pull request as the observation records it. A listing carries the title
 * and the CI state; a single read carries neither, so both stay absent.
 */
function forgeObservationEntryOf(
  pullRequest: {
    readonly number: number;
    readonly state: string;
    readonly headSha: string;
    readonly headRef: string;
    readonly baseRef: string;
    readonly mergedAtIso: string | null;
    readonly closedAtIso: string | null;
  },
  title: string | null,
  ciState: ForgeObservationCiState,
): ForgeObservationPullRequestRecord | null {
  if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) {
    return null;
  }
  if (pullRequest.state !== 'open' && pullRequest.state !== 'merged' && pullRequest.state !== 'closed') {
    return null;
  }
  // A merged pull request carries its merge instant; no other state carries one.
  if ((pullRequest.state === 'merged') !== (pullRequest.mergedAtIso !== null)) {
    return null;
  }
  return {
    number: pullRequest.number,
    state: pullRequest.state,
    headSha: pullRequest.headSha,
    headRef: pullRequest.headRef,
    baseRef: pullRequest.baseRef,
    title,
    mergedAtIso: pullRequest.mergedAtIso,
    closedAtIso: pullRequest.closedAtIso,
    ciState,
  };
}

/**
 * Records one forge observation per project the request names: the forge is
 * read once, the observation is stored, and the merge records and owner
 * decisions the sighting implies are written beside it.
 *
 * Every failure is a typed result. A forge that cannot be read, a store that
 * cannot be read and a request that names nothing are never reported as a
 * recorded observation.
 */
export class RecordForgeObservationUseCase {
  constructor(private readonly deps: RecordForgeObservationDependencies) {}

  async recordForgeObservation(request: RecordForgeObservationRequest): Promise<RecordForgeObservationResult> {
    const targets = await this.resolveTargets(request);
    if (targets.outcome !== 'resolved') {
      return targets;
    }
    const observations: RecordedForgeObservation[] = [];
    for (const target of targets.targets) {
      const recorded = await this.recordOne(target);
      if (recorded.outcome !== 'recorded') {
        return recorded;
      }
      observations.push(recorded.observation);
    }
    return { outcome: 'recorded', observations };
  }

  /** The projects the request names, each with the repository to read. */
  private async resolveTargets(request: RecordForgeObservationRequest): Promise<ForgeObservationTargets> {
    if (request.projectId !== undefined) {
      if (!PLAN_PROJECT_ID_PATTERN.test(request.projectId)) {
        return { outcome: 'refused', reason: 'invalid-project' };
      }
      const profile = await this.readProfile(request.projectId);
      if (profile.outcome !== 'found') {
        return profile;
      }
      const repository = request.repository ?? profile.view.repository;
      if (!FORGE_OBSERVATION_REPOSITORY_PATTERN.test(repository)) {
        return { outcome: 'refused', reason: 'invalid-repository' };
      }
      return {
        outcome: 'resolved',
        targets: [
          {
            projectId: request.projectId,
            repository,
            pullRequestNumber: request.pullRequestNumber,
          },
        ],
      };
    }
    const profiles = await this.listActiveProfiles();
    if (profiles.outcome !== 'listed') {
      return profiles;
    }
    if (request.repository !== undefined) {
      const match = profiles.views.find((view) => view.repository === request.repository);
      if (match === undefined) {
        return { outcome: 'refused', reason: 'project-not-found' };
      }
      return {
        outcome: 'resolved',
        targets: [
          {
            projectId: match.projectId,
            repository: request.repository,
            pullRequestNumber: request.pullRequestNumber,
          },
        ],
      };
    }
    const targets: ForgeObservationTarget[] = [];
    for (const view of profiles.views) {
      if (!FORGE_OBSERVATION_REPOSITORY_PATTERN.test(view.repository)) {
        return { outcome: 'refused', reason: 'invalid-repository' };
      }
      targets.push({ projectId: view.projectId, repository: view.repository, pullRequestNumber: undefined });
    }
    return { outcome: 'resolved', targets };
  }

  /** One project's profile; an unreadable profile is unavailable, an absent one is refused. */
  private async readProfile(
    projectId: string,
  ): Promise<
    | { readonly outcome: 'found'; readonly view: ProjectProfileView }
    | { readonly outcome: 'unavailable'; readonly reason: string }
    | { readonly outcome: 'refused'; readonly reason: string }
  > {
    let view: ProjectProfileView | null;
    try {
      view = await this.deps.profiles.readProjectProfile(projectId);
    } catch {
      return { outcome: 'unavailable', reason: 'profile-unreadable' };
    }
    if (view === null) {
      return { outcome: 'refused', reason: 'project-not-found' };
    }
    return { outcome: 'found', view };
  }

  /** Every active profile; a listing that is not configured is unavailable. */
  private async listActiveProfiles(): Promise<
    | { readonly outcome: 'listed'; readonly views: readonly ProjectProfileView[] }
    | { readonly outcome: 'unavailable'; readonly reason: string }
  > {
    const list = this.deps.profiles.listActiveProfiles;
    if (list === undefined) {
      return { outcome: 'unavailable', reason: 'profiles-not-configured' };
    }
    try {
      const views = await list.call(this.deps.profiles);
      return { outcome: 'listed', views };
    } catch {
      return { outcome: 'unavailable', reason: 'profile-unreadable' };
    }
  }

  /** One project's observation: the read, the stored record and its consequences. */
  private async recordOne(target: ForgeObservationTarget): Promise<
    | { readonly outcome: 'recorded'; readonly observation: RecordedForgeObservation }
    | { readonly outcome: 'unavailable'; readonly reason: string }
    | { readonly outcome: 'refused'; readonly reason: string }
  > {
    // The instant is taken before the forge read: a slow reply that carries a
    // stale state must keep its earlier read time and lose the store's
    // compare-and-set to a later sync that already recorded the merge.
    const readAtIso = this.deps.nowIso();
    const read = await this.readPullRequests(target);
    if (read.outcome !== 'read') {
      return read;
    }
    const created = ForgeObservation.create(
      {
        schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
        projectId: target.projectId,
        repository: target.repository,
        readAtIso,
        outcome: 'read',
        pullRequests: read.pullRequests,
      },
      this.deps.isProxy,
    );
    if (!created.success) {
      return { outcome: 'unavailable', reason: 'forge-read-unusable' };
    }
    let saved: ForgeObservationSaveOutcome;
    try {
      saved = await this.deps.observations.saveObservation({ observation: created.value });
    } catch {
      return { outcome: 'unavailable', reason: 'observation-store-unreadable' };
    }
    if (saved.outcome === 'refused') {
      return { outcome: 'refused', reason: 'observation-store-refused' };
    }
    if (saved.outcome === 'conflict') {
      return { outcome: 'refused', reason: 'observation-conflict' };
    }
    const mergeRecords = await this.writeMergeRecords(target, read.pullRequests, readAtIso);
    if (mergeRecords.outcome !== 'counted') {
      return mergeRecords;
    }
    const decisionItems = await this.writeOwnerDecisions(target, read.pullRequests);
    if (decisionItems.outcome !== 'counted') {
      return decisionItems;
    }
    return {
      outcome: 'recorded',
      observation: {
        projectId: target.projectId,
        repository: target.repository,
        pullRequests: read.pullRequests.length,
        mergeRecords: mergeRecords.count,
        decisionItems: decisionItems.count,
      },
    };
  }

  /** The pull requests the observation records: the named one, or the repository's listing. */
  private async readPullRequests(target: ForgeObservationTarget): Promise<ForgeObservationRead> {
    const segments = target.repository.split('/');
    if (segments.length !== 2) {
      return { outcome: 'refused', reason: 'invalid-repository' };
    }
    const repository = { owner: segments[0] as string, repo: segments[1] as string };
    if (target.pullRequestNumber !== undefined) {
      return this.readOnePullRequest(repository, target.pullRequestNumber);
    }
    const list = this.deps.forgeRead.listPullRequests;
    if (list === undefined) {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    let listed: ListPullRequestsResult;
    try {
      listed = await list.call(this.deps.forgeRead, {
        mergedSince: FORGE_OBSERVATION_EPOCH_ISO,
        repository,
      });
    } catch {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    if (listed.outcome === 'unavailable') {
      return { outcome: 'unavailable', reason: listed.reason };
    }
    const pullRequests: ForgeObservationPullRequestRecord[] = [];
    for (const pullRequest of listed.pullRequests) {
      const entry = forgeObservationEntryOf(pullRequest, pullRequest.title, pullRequest.ciState);
      if (entry === null) {
        return { outcome: 'unavailable', reason: 'forge-read-unusable' };
      }
      pullRequests.push(entry);
    }
    return { outcome: 'read', pullRequests };
  }

  /** One pull request by number; a single read carries neither title nor CI state. */
  private async readOnePullRequest(
    repository: { readonly owner: string; readonly repo: string },
    number: number,
  ): Promise<ForgeObservationRead> {
    let result: ReadPullRequestResult;
    try {
      result = await this.deps.forgeRead.readPullRequest({ ref: { kind: 'number', number }, repository });
    } catch {
      return { outcome: 'unavailable', reason: 'forge-read-unavailable' };
    }
    if (result.outcome === 'unavailable') {
      return { outcome: 'unavailable', reason: result.reason };
    }
    if (result.outcome === 'not-found') {
      return { outcome: 'refused', reason: 'pull-request-not-found' };
    }
    const entry = forgeObservationEntryOf(result.pullRequest, null, 'unknown');
    if (entry === null) {
      return { outcome: 'unavailable', reason: 'forge-read-unusable' };
    }
    return { outcome: 'read', pullRequests: [entry] };
  }

  /** One merge record per merged pull request; the store keeps the first sighting. */
  private async writeMergeRecords(
    target: ForgeObservationTarget,
    pullRequests: readonly ForgeObservationPullRequestRecord[],
    readAtIso: string,
  ): Promise<ForgeObservationCount> {
    let count = 0;
    for (const pullRequest of pullRequests) {
      if (pullRequest.state !== 'merged' || pullRequest.mergedAtIso === null) {
        continue;
      }
      const record: MergeRecordRecord = {
        schemaVersion: MERGE_RECORD_SCHEMA_VERSION,
        repository: target.repository,
        number: pullRequest.number,
        headSha: pullRequest.headSha,
        mergedAtIso: pullRequest.mergedAtIso,
        firstSeenAtIso: readAtIso,
        source: 'forge-observation',
        merger: 'unknown',
      };
      let saved: MergeRecordSaveOutcome;
      try {
        saved = await this.deps.mergeRecords.saveMergeRecord(record);
      } catch {
        return { outcome: 'unavailable', reason: 'merge-record-store-unreadable' };
      }
      if (saved.outcome === 'refused') {
        return { outcome: 'refused', reason: 'merge-record-store-refused' };
      }
      if (saved.outcome === 'integrity-conflict') {
        return { outcome: 'refused', reason: 'merge-record-integrity-conflict' };
      }
      if (saved.outcome === 'created') {
        count += 1;
      }
    }
    return { outcome: 'counted', count };
  }

  /**
   * One owner decision per pull request that was closed without a merge, and
   * the settlement of that decision once the pull request merges.
   */
  private async writeOwnerDecisions(
    target: ForgeObservationTarget,
    pullRequests: readonly ForgeObservationPullRequestRecord[],
  ): Promise<ForgeObservationCount> {
    let count = 0;
    for (const pullRequest of pullRequests) {
      if (pullRequest.state === 'merged') {
        const settled = await this.settleClosedDecision(target, pullRequest.number);
        if (settled.outcome !== 'counted') {
          return settled;
        }
        continue;
      }
      if (pullRequest.state !== 'closed') {
        continue;
      }
      const opened = await this.openClosedDecision(target, pullRequest.number);
      if (opened.outcome !== 'counted') {
        return opened;
      }
      count += opened.count;
    }
    return { outcome: 'counted', count };
  }

  /** The lane a pull request belongs to, when the plan links one. */
  private async linkOf(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<
    | { readonly outcome: 'found'; readonly link: PullRequestLinkRecord }
    | { readonly outcome: 'absent' }
    | { readonly outcome: 'unavailable'; readonly reason: string }
  > {
    let link: PullRequestLinkRecord | null;
    try {
      link = await this.deps.lanePlans.findPullRequestLink(target.repository, number);
    } catch {
      return { outcome: 'unavailable', reason: 'lane-plan-store-unreadable' };
    }
    return link === null ? { outcome: 'absent' } : { outcome: 'found', link };
  }

  /** The owner decision one closed pull request opens; a repeat opens no second one. */
  private async openClosedDecision(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<ForgeObservationCount> {
    const found = await this.linkOf(target, number);
    if (found.outcome === 'unavailable') {
      return found;
    }
    if (found.outcome === 'absent' || found.link.planId === null) {
      return { outcome: 'counted', count: 0 };
    }
    const planId = found.link.planId;
    let opened: OpenDecisionItemResult;
    try {
      opened = await this.deps.ownerItems.openDecisionItem({
        projectId: target.projectId,
        planId,
        decisionId: forgeObservationDecisionId(number),
        subject: `pull request ${number} was closed without a merge`,
        blocks: [{ kind: 'lane', ref: `${planId}/${found.link.laneId}` }],
      });
    } catch {
      return { outcome: 'unavailable', reason: 'owner-item-store-unreadable' };
    }
    if (opened.outcome === 'refused') {
      return { outcome: 'refused', reason: 'owner-item-store-refused' };
    }
    return { outcome: 'counted', count: opened.outcome === 'opened' ? 1 : 0 };
  }

  /** The owner decision a merged pull request settles. */
  private async settleClosedDecision(
    target: ForgeObservationTarget,
    number: number,
  ): Promise<ForgeObservationCount> {
    const found = await this.linkOf(target, number);
    if (found.outcome === 'unavailable') {
      return found;
    }
    if (found.outcome === 'absent' || found.link.planId === null) {
      return { outcome: 'counted', count: 0 };
    }
    const planId = found.link.planId;
    let plan: LanePlanRecord | null;
    try {
      plan = await this.deps.lanePlans.findLanePlan(target.projectId, planId);
    } catch {
      return { outcome: 'unavailable', reason: 'lane-plan-store-unreadable' };
    }
    if (plan === null) {
      return { outcome: 'counted', count: 0 };
    }
    let resolved: ResolvePlanDecisionResult;
    try {
      resolved = await this.deps.ownerItems.resolvePlanDecision({
        projectId: target.projectId,
        planId,
        decisionId: forgeObservationDecisionId(number),
        outcome: 'decided',
        planRevision: plan.revision,
      });
    } catch {
      return { outcome: 'unavailable', reason: 'owner-item-store-unreadable' };
    }
    if (resolved.outcome === 'refused') {
      return { outcome: 'refused', reason: 'owner-item-store-refused' };
    }
    return { outcome: 'counted', count: 0 };
  }
}

export function composeExecution(input: ComposeExecutionInput) {
  const {
    stateDir,
    options,
    gateSettleMs,
    installationModel,
    runnerHost,
    runnerProfile,
    forgeMode,
    autoMergeLoad,
    evidence,
    knowledge,
    coordination,
    coordinationRequestRepository,
    ownerDecision,
    attemptOwnerDecision,
    attemptLookup,
    forgeRead,
    issuePolicyForgeGrantUseCase,
    mergeGrant,
    profileRead,
    probeRecord,
    executorForHostName,
    workOrderRepository,
    attemptRepository,
    executionJournal,
    ciSuites,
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
    editOnlyModeOf,
    runnerCommandModeOf,
    readJsonRecord,
  } = input;

  // One shared read of the input is enough for both destructure blocks; the
  // authority event sink is built here so every stop use case below emits
  // through the same journal (FC12B fix round 2).
  const authorityEventSink = new AuthorityEventJournalAdapter(
    stateDir === undefined ? {} : { stateDir },
  );
  const stopAuthorityContext = { actor: 'cli', organizationId: null } as const;

  // Live registry of acceptance receipts per candidate head: the acceptance
  // delegate records entries and the merge gate consumes them, so a merge is
  // only ever authorized for a head whose acceptance receipt exists. With a
  // stateDir the registry is backed by `<stateDir>/accepted-receipts.json`:
  // every read reloads the file first, so a separate CLI process running
  // `forge execute --kind merge-pr` sees receipts recorded by an earlier
  // `attempt accept` / `evidence assess` process.
  const acceptedReceiptsPath =
    stateDir === undefined ? undefined : join(stateDir, 'accepted-receipts.json');
  const acceptedReceiptByHead: Record<string, string> = {};
  const acceptedReceiptByHeadView: Record<string, string> =
    acceptedReceiptsPath === undefined
      ? acceptedReceiptByHead
      : new Proxy(acceptedReceiptByHead, {
          get(target, prop) {
            if (typeof prop === 'string') {
              Object.assign(target, readJsonRecord<string>(acceptedReceiptsPath));
              return target[prop];
            }
            return undefined;
          },
        });

  // One mapping of a non-passing assessment (full or receipts-only) to the
  // work-execution `rejected` answer: `blocked` keeps its blocker kinds,
  // `stale` and `rejected` leave the action without a pass and say which.
  const rejectedAcceptanceOf = (
    result: Extract<
      Awaited<ReturnType<typeof evidence.assessHeadAcceptance.assessHeadReceipts>>,
      { outcome: 'blocked' | 'stale' | 'rejected' }
    >,
  ) => {
    if (result.outcome === 'blocked') {
      return {
        outcome: 'rejected' as const,
        reason: `Acceptance blocked: ${result.blockers.join('; ')}`,
        blockerDetails: result.blockerDetails.map((blocker) => ({
          kind: blocker.kind,
          text: blocker.text,
        })),
        ...(result.blockerCode === undefined ? {} : { blockerCode: result.blockerCode }),
      };
    }
    return {
      outcome: 'rejected' as const,
      blockerCode: result.outcome === 'stale' ? 'stale' : 'assessment-refused',
      reason: result.reason,
      blockerDetails: [{ kind: result.outcome === 'stale' ? ('stale' as const) : ('other' as const), text: result.reason }],
    };
  };

  const acceptanceAssessment = new AcceptanceAssessmentAdapter({
    assess: async (request) => {
      const assessmentId = assessmentIdForAttempt(request.attemptId);
      // Always delegate to the use case: it re-checks the attempt's one-way
      // doors before its idempotent accepted path, so a stored acceptance
      // whose owner decision has been withdrawn still blocks here.
      const result = await evidence.assessHeadAcceptance.assessHeadAcceptance({
        assessmentId,
        candidateHeadSha: request.candidateHeadSha,
        policyRevision: request.policyRevision,
      });
      if (result.outcome === 'accepted') {
        acceptedReceiptByHead[result.candidateHeadSha] = result.receiptId;
        if (acceptedReceiptsPath !== undefined) {
          await withFileLock(`${acceptedReceiptsPath}.lock`, async () => {
            const current = readJsonRecord<string>(acceptedReceiptsPath);
            current[result.candidateHeadSha] = result.receiptId;
            await writeJsonAtomically(acceptedReceiptsPath, current);
          });
        }
        return {
          outcome: 'accepted',
          receiptId: result.receiptId,
          assessedHeadSha: result.candidateHeadSha,
        };
      }
      return rejectedAcceptanceOf(result);
    },
    // The receipts-only head assessment for the conductor's pre-PR steps. It
    // never stores acceptance: no `acceptedReceiptByHead` entry, no
    // `accepted-receipts.json` write. Every merge decision keeps `assess`.
    assessReceipts: async (request) => {
      const assessmentId = assessmentIdForAttempt(request.attemptId);
      const result = await evidence.assessHeadAcceptance.assessHeadReceipts({
        assessmentId,
        candidateHeadSha: request.candidateHeadSha,
        policyRevision: request.policyRevision,
        ...(request.deferredChecks === undefined ? {} : { deferredChecks: request.deferredChecks }),
      });
      if (result.outcome === 'receipts-passed') {
        return {
          outcome: 'passed',
          receiptsId: result.receiptsId,
          assessedHeadSha: result.candidateHeadSha,
        };
      }
      return rejectedAcceptanceOf(result);
    },
  });

  const acceptanceEvidence = new AcceptanceEvidenceAdapter({
    readAcceptance: (request) => readAcceptanceForAttempt(evidence.inspectAcceptanceEvidence, request),
  });

  const briefKnowledge = new BriefKnowledgeAdapter({
    propose: async (request) => {
      const result = await knowledge.proposeBriefContext.proposeBriefContext({
        projectId: request.projectId,
        laneId: request.laneId,
        taskSummary: request.taskSummary,
      });
      return result.outcome === 'proposed'
        ? {
            outcome: 'proposed',
            proposals: result.proposals.map((proposal) => ({
              proposalId: proposal.proposalId,
              knowledgeEntryId: proposal.knowledgeEntryId,
              version: proposal.version,
              proposedBecause: proposal.proposedBecause,
            })),
          }
        : { outcome: 'unavailable', reason: result.reason };
    },
    recordSelection: async (request) => {
      const result = await knowledge.recordContextSelection.recordContextSelection({
        attemptId: request.attemptId,
        selections: request.selections.map((selection) => ({
          proposalId: selection.proposalId,
          knowledgeEntryId: selection.knowledgeEntryId,
          version: selection.version,
          accepted: selection.accepted,
          decisionBecause: selection.decisionBecause,
        })),
      });
      return result.outcome === 'recorded'
        ? { outcome: 'recorded' }
        : { outcome: 'refused', reason: result.reason };
    },
    forwardNotes: async (request) => {
      // The consumer-side contract carries no project identity; the work order
      // owns it, so the delegation resolves it before capturing notes.
      const workOrder = await workOrderRepository.findWorkOrderById(request.workOrderId);
      if (workOrder === null) {
        return { outcome: 'refused', reason: `Work order not found: ${request.workOrderId}` };
      }
      const result = await knowledge.captureCompletedAttemptNotes.captureCompletedAttemptNotes({
        projectId: workOrder.projectId,
        attemptId: request.attemptId,
        workOrderId: request.workOrderId,
        headCommitSha: request.headCommit,
        notesMarkdown: request.notes,
      });
      return result.outcome === 'captured'
        ? { outcome: 'forwarded' }
        : { outcome: 'refused', reason: result.reason };
    },
  });

  // Grant-to-attempt coordinates recorded when the authorization delegate
  // resolves a grant. With a stateDir they are mirrored to
  // `<stateDir>/authorization-coordinates.json`, so a separate CLI process
  // running `forge execute` after an earlier `coordination resolve-auth`
  // process finds the grant's bound attempt and expected head.
  const authorizationCoordinatesPath =
    stateDir === undefined ? undefined : join(stateDir, 'authorization-coordinates.json');
  const resolveCoordinates = new Map<string, AuthorizationCoordinates>();

  const actionAuthorization = new ActionAuthorizationAdapter({
    resolveGrant: async (request) => {
      const result = await coordination.resolveActionAuthorization.resolveActionAuthorization({
        projectId: request.projectId,
        actionScope: forgeActionScope(request.actionKind),
        expectedHeadSha: request.expectedHeadSha,
        // CO24e: the grant records the attempt it is resolved for, durably.
        attemptId: request.attemptId,
      });
      if (result.outcome === 'authorized') {
        resolveCoordinates.set(result.grantId, {
          attemptId: request.attemptId,
          expectedHeadSha: request.expectedHeadSha,
        });
        if (authorizationCoordinatesPath !== undefined) {
          await withFileLock(`${authorizationCoordinatesPath}.lock`, async () => {
            const current =
              readJsonRecord<AuthorizationCoordinates>(authorizationCoordinatesPath);
            current[result.grantId] = {
              attemptId: request.attemptId,
              expectedHeadSha: request.expectedHeadSha,
            };
            await writeJsonAtomically(authorizationCoordinatesPath, current);
          });
        }
        return { outcome: 'granted', authorizationGrantId: result.grantId };
      }
      return { outcome: 'blocked', reason: result.reason };
    },
    consumeGrant: async (request) => {
      // The consumer-side consumption request carries only grant and action
      // identities; the head and the bound attempt are resolved from the
      // recorded grant so the coordination context can durably bind them.
      const grant = await coordinationRequestRepository.findRequestByGrantId(
        request.authorizationGrantId,
      );
      if (grant === null) {
        return { outcome: 'refused', reason: `Authorization grant not recorded: ${request.authorizationGrantId}` };
      }
      if (grant.expectedHeadSha === null) {
        return {
          outcome: 'refused',
          reason: `Authorization grant ${request.authorizationGrantId} records no expected head`,
        };
      }
      if (grant.actionScope !== forgeActionScope(request.actionKind)) {
        return {
          outcome: 'refused',
          reason: `Authorization grant ${request.authorizationGrantId} was recorded for scope ${grant.actionScope}, not ${forgeActionScope(request.actionKind)}`,
        };
      }
      if (grant.expectedHeadSha !== request.expectedHeadSha) {
        return {
          outcome: 'refused',
          reason: `Authorization grant ${request.authorizationGrantId} was recorded for head ${grant.expectedHeadSha}, not ${request.expectedHeadSha}`,
        };
      }
      // Coordinates recorded at resolve time bind the grant to its attempt;
      // a fresh process reloads them from disk.
      if (
        !resolveCoordinates.has(request.authorizationGrantId) &&
        authorizationCoordinatesPath !== undefined
      ) {
        for (const [grantId, coordinates] of Object.entries(
          readJsonRecord<AuthorizationCoordinates>(authorizationCoordinatesPath),
        )) {
          if (
            typeof coordinates.attemptId === 'string' &&
            typeof coordinates.expectedHeadSha === 'string'
          ) {
            resolveCoordinates.set(grantId, {
              attemptId: coordinates.attemptId,
              expectedHeadSha: coordinates.expectedHeadSha,
            });
          }
        }
      }
      const coordinates = resolveCoordinates.get(request.authorizationGrantId);
      // The grant record names its attempt (CO24e: written at issue, at request
      // time or at the first resolve); the resolve-time coordinates are the
      // fallback. A legacy grant carries neither: the request's own attempt is
      // then the only candidate (CO24d), validated at the head below. No
      // attempt is ever picked by head alone.
      const resolvedAttemptId = grant.grantAttemptId ?? grant.policyGrant?.attemptId ?? coordinates?.attemptId;
      if (resolvedAttemptId !== undefined) {
        if (request.attemptId !== undefined && request.attemptId !== resolvedAttemptId) {
          return { outcome: 'refused', reason: 'grant-attempt-mismatch' };
        }
      } else if (typeof request.attemptId !== 'string') {
        return { outcome: 'refused', reason: 'grant-attempt-unresolved' };
      }
      const boundAttemptId = resolvedAttemptId ?? request.attemptId;
      const attempt =
        typeof boundAttemptId === 'string'
          ? await attemptRepository.findAttemptById(boundAttemptId)
          : null;
      // U6: a status carried across a verified base merge is posted at the
      // pull request head, while the attempt stays at the reviewed head it
      // names. The grant above is still bound to the posted head.
      const collectedHeadSha =
        request.actionKind === 'post-status'
          ? (request.carriedFromHeadSha ?? request.expectedHeadSha)
          : request.expectedHeadSha;
      if (attempt === null || attempt.artifacts?.headCommit !== collectedHeadSha) {
        return {
          outcome: 'refused',
          reason:
            `No collected attempt matches the head recorded for grant ${request.authorizationGrantId}`,
        };
      }
      const result = await coordination.recordAuthorizationConsumption.recordAuthorizationConsumption({
        consumptionId: consumptionId(request.actionId),
        grantId: request.authorizationGrantId,
        actionId: request.actionId,
        actionScope: forgeActionScope(request.actionKind),
        attemptId: attempt.id,
        expectedHeadSha: grant.expectedHeadSha,
      });
      return result.outcome === 'consumed'
        ? { outcome: 'consumed', actionId: request.actionId }
        : { outcome: 'refused', reason: result.reason };
    },
    // GR1b: the standing shadow import grant's head-free resolve, answered
    // by the coordination use case behind the composition root. `grantId` is
    // a non-secret handle; no secret-shaped value is ever echoed.
    authorizeShadowImport: async (request) => {
      const result = await coordination.resolveActionAuthorization.resolveActionAuthorization({
        projectId: request.projectId,
        actionScope: 'merge:import-shadow',
        expectedHeadSha: '',
        authorizationGrantId: request.grantId,
        repository: request.repository,
      });
      if (result.outcome === 'authorized') {
        return { outcome: 'authorized', grantId: result.grantId };
      }
      return { outcome: result.outcome, reason: result.reason };
    },
    // AR3a: the relaunch-apply grant's head-free resolve, answered by the
    // coordination use case behind the composition root. Head-free: the
    // request carries the empty head and the plan digest it is bound to.
    // `grantId` is a non-secret handle; no secret-shaped value is ever echoed.
    authorizeRelaunchApply: async (request) => {
      const result = await coordination.resolveActionAuthorization.resolveActionAuthorization({
        projectId: 'relaunch',
        actionScope: 'relaunch:apply',
        expectedHeadSha: '',
        authorizationGrantId: request.grantId,
        proposalDigest: request.planDigest,
      });
      if (result.outcome === 'authorized') {
        return { outcome: 'authorized', grantId: result.grantId };
      }
      return { outcome: result.outcome, reason: result.reason };
    },
  });

  const executionObservation = new ExecutionObservationAdapter({
    publish: async (request) => {
      const result = await coordination.publishProjectObservation.publishProjectObservation({
        observationId: request.entry.id,
        projectId: request.projectId,
        eventKind: observationEventKind(request.entry.action, request.entry.status),
        sourceAttemptId: request.entry.attemptId,
        payloadSummary: JSON.stringify(request.entry),
      });
      return result.outcome === 'published'
        ? { outcome: 'published' }
        : { outcome: 'delivery-gap', reason: result.reason };
    },
  });

  // Free-seat policy (plan F3/F5): the adapter reads the installation's seat
  // catalogue and policy as a structural subset. A seat mapped from a v1 file
  // carries no cost class, so it stays out of the catalogue: with the flag
  // off it cannot be proven non-free and is refused as not in the catalogue.
  // An absent installation keeps the flag on (every seat allowed).
  const allowedSeats = new AllowedSeatAdapter({
    seats: (installationModel?.seats ?? []).flatMap((seat) =>
      seat.costClass === undefined
        ? []
        : [
            {
              id: seat.id,
              tool: seat.tool,
              model: seat.model,
              ...(seat.variant !== undefined ? { variant: seat.variant } : {}),
              costClass: seat.costClass,
            },
          ],
    ),
    policy: installationModel?.policy,
  });

  // CL2: one spend ledger instance records a row per collected attempt.
  const spendLedger = new SpendLedgerFileAdapter(stateDir === undefined ? {} : { stateDir });
  // The provider caps over that ledger; with none configured every provider is allowed.
  const spendBudget = new SpendBudgetAdapter({
    ledger: spendLedger,
    budgets: installationModel?.policy?.providerBudgets ?? [],
  });

  // P0-5B: the lane usage telemetry log behind the read-only cost report.
  const laneUsageLog = new LaneUsageLogFileAdapter(stateDir === undefined ? {} : { stateDir });

  // GP-wire: the frozen gate for auto-merge and the conductor. It runs the predicates on the attempt's recorded
  // host through the same recorded-host executor as artifact reads, journals each predicate, and checks the
  // frozen brief's digest with the same SHA-256 prepare uses. `attempt accept` keeps its own instance.
  const composedAttemptGate = new RequestAttemptAcceptanceUseCase({
    attemptRepo: attemptRepository,
    workOrderRepo: workOrderRepository,
    profileRead,
    acceptancePort: acceptanceAssessment,
    artifactPort: attemptArtifact,
    allowedSeats,
    gatePredicates: new GatePredicateAdapter({
      executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
      // ASYNC-GATE: the conductor's gate step runs its commands as detached host jobs (it asks with
      // `allowPending`); `attempt accept` and auto-merge never do, so they stay synchronous.
      detachedGateJobs: true,
      ...(options?.detachedGateJobOptions !== undefined
        ? { detachedGateJobOptions: options.detachedGateJobOptions }
        : {}),
      ...(gateSettleMs !== undefined ? { gateSettleMs } : {}),
      // GATESEQ: an ordered gate list as one host-side sequence, off unless `policy.conductor.gateSequence` is true.
      gateSequence: resolveConductorPolicy(installationModel?.policy).gateSequence,
      receiptReuse: {
        port: new GateReceiptReuseAdapter({ stateDir }),
        toolchainVersions: readGateToolchainVersions,
        declaredEnvironmentDigest: readGateDeclaredEnvironmentDigest,
      },
    }),
    journal: executionJournal,
    computeDigest: sha256HexDigest,
    // GATEPHASE: two-phase conducted gate, off unless the operator host sets `FLEET_GATE_PHASES=1`.
    gatePhases: process.env['FLEET_GATE_PHASES'] === '1',
    // Bound whatever `policy.conductor.slowSuites` reads now: a run that started in CI mode finishes in it.
    ciSuites,
    // GD2: the CLI evidence archive — failed gate output tails are archived
    // and the journal carries only their evidence references.
    evidenceArchive: evidence.evidenceArchive,
  });
  const attemptGate = options?.attemptGate ?? composedAttemptGate;
  // PK-1: stop, the dispatch conflict stops and collect kill the attempt's
  // process tree on its recorded host (a legacy record is refused by the adapter).
  const processTreeTermination = new ProcessTreeTerminationAdapter({ executorForHost });
  // PF2: the conductor pass's phantom-run guard asks the recorded host whether a run's worktree exists.
  const worktreeExistence = new WorktreeExistenceAdapter({
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
  });

  const mergeQueueRepository = new MergeQueueRepositoryAdapter({ stateDir });
  // KA3-1: the enqueue guard's halt and pause reads. Durable state gets
  // read-only handles (a CLI enqueue never quarantines or rewrites the
  // markers); without a durable state directory they stay in-memory.
  const enqueueDurable = stateDir !== undefined && stateDir.trim().length > 0;
  const conductorHalt = enqueueDurable
    ? new ConductorHaltAdapter({ stateDir, readOnly: true })
    : new ConductorHaltAdapter();
  const killallHalt = enqueueDurable
    ? new KillallHaltMarkerAdapter({ stateDir, readOnly: true })
    : new KillallHaltMarkerAdapter();
  const killallTrainPause = enqueueDurable
    ? new KillallTrainPauseAdapter({ stateDir, readOnly: true })
    : new KillallTrainPauseAdapter();
  // The live-adoption guard reads one record per accepted spelling of the
  // command's repository; it never writes or quarantines an adoption file.
  // Without a durable state directory the store stays in-memory.
  const landAdoptions = enqueueDurable
    ? new LandAdoptionFileRepositoryAdapter({ stateDir, readOnly: true, isProxy: types.isProxy })
    : new LandAdoptionFileRepositoryAdapter({ isProxy: types.isProxy });
  const enqueueMerge = new EnqueueMergeUseCase({
    queue: mergeQueueRepository,
    halt: conductorHalt,
    killallHalt,
    killallTrainPause,
    isProxy: types.isProxy,
    adoptions: {
      store: landAdoptions,
      // The full SHA-256 of one `owner/repo` spelling, as `landRepositoryDigest` in conductor-land-ports.ts.
      repositoryDigest: (spelling) => createHash('sha256').update(spelling).digest('hex'),
    },
  });
  const listMergeQueue = new ListMergeQueueUseCase({ queue: mergeQueueRepository });
  const legacyTrainState = new LegacyTrainStateReadAdapter();
  // GR1b: the shadow-intake journal is built here, inside composeExecution,
  // where `stateDir` is available — the composition root calls composeExecution
  // before it builds the shared cutover journal. It is a separate journal file
  // (never cutover-journal.json, whose 10,000-entry cap is shared with
  // cutover and relaunch); in-memory without a durable state directory.
  const shadowIntakeJournal =
    stateDir !== undefined && stateDir.trim().length > 0
      ? new CutoverJournalAdapter({ stateDir, fileName: 'shadow-intake-journal.json' })
      : new CutoverJournalAdapter();
  // SW2a2: the shadow-park journal — a third CutoverJournalAdapter instance in
  // shadowPark mode, storing to its own `shadow-park-journal.json` (schemaVersion
  // 3); in-memory without a durable state directory. `cutover-journal.json` and
  // `shadow-intake-journal.json` stay untouched at schemaVersion 2.
  const shadowParkJournal =
    stateDir !== undefined && stateDir.trim().length > 0
      ? new CutoverJournalAdapter({ stateDir, fileName: 'shadow-park-journal.json', shadowPark: true })
      : new CutoverJournalAdapter({ shadowPark: true });
  const importTrainState = new ImportTrainStateUseCase({
    legacyState: legacyTrainState,
    queue: mergeQueueRepository,
    mintUlid: () => newUlid(),
    nowIso: () => new Date().toISOString(),
    authorization: actionAuthorization,
    journal: shadowIntakeJournal,
    computeDigest: sha256HexDigest,
  });

  // WB4a: the lane-plan store — one adapter is both stores (in-memory when
  // stateDir is omitted, lane-plans.json otherwise). Its change signal
  // defaults to a no-op, exactly as the work-order adapter's does.
  const lanePlanRepository = new LanePlanRepositoryAdapter({ stateDir });
  // WB7a: the lane-activity stores and the use cases that write them. The
  // owner-item writer delegates in-process to the coordination root's use
  // cases, so a plan import can open and resolve decision items.
  const declarationRepository = new DeclarationRepositoryAdapter({ stateDir });
  const briefReadRepository = new BriefReadRepositoryAdapter({ stateDir });
  const ownerItemsWrite = new OwnerItemsWriteAdapter({
    recordOwnerItem: (body, actor) => coordination.recordOwnerItem.recordOwnerItem(body, actor),
    resolveOwnerItem: (req, actor) => coordination.resolveOwnerItem.resolveOwnerItem(req, actor),
  });
  const linkPullRequest = new LinkPullRequestUseCase({
    lanePlanRepo: lanePlanRepository,
    nowIso: () => new Date().toISOString(),
  });
  const declareLaneActivity = new DeclareLaneActivityUseCase({
    declarations: declarationRepository,
    nowIso: () => new Date().toISOString(),
    ttlMinutes: DEFAULT_BOARD_POLICY.declarationTtlMinutes,
    isProxy: types.isProxy,
  });
  const recordBriefRead = new RecordBriefReadUseCase({
    briefReads: briefReadRepository,
    nowIso: () => new Date().toISOString(),
  });
  const syncPlanDecisions = new SyncPlanDecisionsUseCase({
    plans: lanePlanRepository,
    ownerItems: ownerItemsWrite,
    nowIso: () => new Date().toISOString(),
  });
  // WB5b: a completed merge saves its record (merge-records.json) beside the
  // other work-execution stores; without it `merge-pr` refuses.
  const mergeRecordRepository = new MergeRecordRepositoryAdapter({ stateDir });
  // The forge observation recorder behind `forge sync`: the forge read is
  // bound in forge mode `github` only, as for every other forge-read
  // consumer, so an installation without a forge has no recorder at all and
  // the command answers that it is not configured.
  const recordForgeObservation =
    forgeMode === 'github'
      ? new RecordForgeObservationUseCase({
          forgeRead,
          observations: new ForgeObservationRepositoryAdapter({ stateDir }),
          mergeRecords: mergeRecordRepository,
          lanePlans: lanePlanRepository,
          ownerItems: ownerItemsWrite,
          profiles: forgeProfileRead(coordination),
          isProxy: types.isProxy,
          nowIso: () => new Date().toISOString(),
        })
      : undefined;
  // Fix prepare and dispatch only read the lane runs and their journal (a normalized collect refusal
  // excuses an ended sibling), so both stores are opened read-only.
  // Without a durable stateDir the conductor's in-memory stores are the only place a refusal is recorded,
  // so they are shared; a durable stateDir always gets its own read-only adapters.
  const inMemory = stateDir === undefined || stateDir.trim().length === 0;
  const laneRunRepo: Pick<LaneRunRepositoryAdapter, 'list'> =
    (inMemory ? input.laneRunRepository : undefined) ?? new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const laneRunJournal: Pick<LaneRunJournalAdapter, 'listForRun'> =
    (inMemory ? input.laneRunJournal : undefined) ?? new LaneRunJournalAdapter({ stateDir, readOnly: true });
  // PT1ca: an overlap-refused registration is kept in held-work-orders.json
  // (in memory without a stateDir) and listed by `work-order held`.
  const heldWorkOrderRepository = new HeldWorkOrderRepositoryAdapter({ stateDir });
  const listHeldWorkOrders = new ListHeldWorkOrdersUseCase({ heldRepo: heldWorkOrderRepository });
  const dropHeldWorkOrder = new DropHeldWorkOrderUseCase({
    heldRepo: heldWorkOrderRepository,
    // Read-only, so an unreadable work order file is refused and never moved aside by this command.
    workOrderRepo: inMemory ? workOrderRepository : new WorkOrderRepositoryAdapter({ stateDir, readOnly: true }),
  });

  // SR5a: the seat commit for `brief prepare --firstPassSeat auto`. The
  // ticket store and the observation store persist beside the other
  // work-execution stores (in memory without a state directory); the
  // catalogue is the installation's structural read.
  const seatTicketRepository = new SeatTicketRepositoryAdapter({ stateDir });
  const commitSeatObservationRepository = new SeatObservationRepositoryAdapter({ stateDir });
  // CB17: free seats see public repositories only; one resolver serves every implementer seat path.
  const seatCatalogForFreeSeats = new SeatCatalogAdapter(installationModel);
  // The free-seat bar, plus the seats turned off and (when the installation asks) the seats resting.
  const conductedSeats = resolveSeatsPolicy(installationModel?.policy);
  // Seats whose key is marked on every opencode lane host are skipped only when the installation asks for it.
  const seatHealth =
    stateDir === undefined || inMemory
      ? undefined
      : {
          enabled: conductedSeats.skipUnhealthySeatKeys,
          load: () => new SeatHealthStoreAdapter({ stateDir }).load(),
          hosts: opencodeLaneHostNamesOf(installationModel),
        };
  const freeSeatBar = seatBarResolver({
    freeSeatBar: freeSeatBarResolver({
      workOrderRepo: workOrderRepository,
      profileRead,
      seatCatalog: seatCatalogForFreeSeats,
    }),
    seatCatalog: seatCatalogForFreeSeats,
    attempts: attemptRepository,
    restMinutes: conductedSeats.restRefusedSeats === true ? conductedSeats.cooldownMinutes : 0,
    ...(seatHealth === undefined ? {} : { health: seatHealth }),
    nowIso: () => new Date().toISOString(),
  });
  const budgetResting = budgetRestingResolver({
    seatCatalog: seatCatalogForFreeSeats,
    attempts: attemptRepository,
    nowIso: () => new Date().toISOString(),
  });
  const turnedOffSeats = (role: 'implementer' | 'fix' | 'reviewer', nowIso: string) =>
    turnedOffSeatsOf(seatCatalogForFreeSeats, role, nowIso);
  const commitSeatSelection = new CommitSeatSelectionUseCase({
    spendBudget,
    profileRead,
    seatTicketRepo: seatTicketRepository,
    seatObservationRepo: commitSeatObservationRepository,
    seatCatalog: seatCatalogForFreeSeats,
    workOrderRepo: workOrderRepository,
    attemptRepo: attemptRepository,
    // The review and pre-merge selection needs the installation's model-family
    // comparator; without it those paths would always answer exhausted with
    // same-model-family-required even when eligible seats exist.
    sameModelFamily: (left, right) =>
      isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right)),
    seatsPolicy: resolveSeatsPolicy(installationModel?.policy),
    nowIso: () => new Date().toISOString(),
    // The corrupt-ticket-store attention item goes through the coordination
    // root's recorder; a failed raise never changes the refusal.
    recordAttentionItem: (body, actor) =>
      coordination.recordAttentionItem.recordAttentionItem(
        {
          projectId: body.projectId,
          kind: body.kind,
          subject: { kind: 'seat-ticket-store', ref: body.key },
          workOrderId: null,
          summary: body.subject,
        },
        actor,
      ),
  });

  const readSeatCatalog = new ReadSeatCatalogUseCase({ seatCatalog: seatCatalogForFreeSeats, seatsPolicy: conductedSeats });
  // Durable stores are read through read-only handles; in memory the live stores are the only record.
  const seatStores = inMemory
    ? {
        workOrderRepo: workOrderRepository,
        attemptRepo: attemptRepository,
        seatTicketRepo: seatTicketRepository,
        seatObservationRepo: commitSeatObservationRepository,
        executionJournal,
        profileRead,
      }
    : { ...readOnlySeatStores(stateDir), profileRead: readOnlyProfileRead(coordination) };
  const readSeatAttempt = (attemptId: string) => seatStores.attemptRepo.findAttemptById(attemptId);
  const readSeatWorkOrder = (workOrderId: string) => seatStores.workOrderRepo.findWorkOrderById(workOrderId);
  const seatPreviewDeps: PreviewSeatSelectionDependencies = {
    ...seatStores,
    seatCatalog: seatCatalogForFreeSeats,
    hosts: seatRunnerHostsOf(installationModel),
    laneRunJournal,
    seatsPolicy: conductedSeats,
    seatCostClasses: seatCostClassesOf(installationModel),
    sameModelFamily: (left, right) =>
      isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right)),
    nowIso: () => new Date().toISOString(),
  };
  const previewSeatSelection = new PreviewSeatSelectionUseCase(seatPreviewDeps);
  // The preview's own fact gathering, which says which attempt the preview reads its seat plan from.
  const gatherSeatFacts = (request: GatherSeatSelectionRequest) => gatherSeatSelectionFacts(seatPreviewDeps, request);

  const shadowPullEnv = options?.env ?? process.env;
  const shadowPullProblems = new Set<string>();
  const pullStartClientOf = options?.createPullStartClient ?? createPullStartClient;
  const wrapShadowRunner = (inner: ExecutionRunnerPort, hostName: string | undefined): ExecutionRunnerPort =>
    composePullRunnerForHost({
      registryPath: shadowPullEnv.FLEET_SHADOW_PULL_RUNNERS,
      stateDir,
      hostName,
      inner,
      listRuns: () => laneRunRepo.list(),
      findWorkOrder: (workOrderId) => workOrderRepository.findWorkOrderById(workOrderId),
      pullClient: () => pullStartClientOf(shadowPullEnv),
      onProblem: (code) => void shadowPullProblems.add(code),
    });

  const execution = {
    shadowPullProblems,
    /** C4: the command executor of a named lane-runner host; the runner preflight's CLI check runs through it. */
    executorForHostName,
    freeSeatBar,
    budgetResting,
    turnedOffSeats,
    seatCatalog: seatCatalogForFreeSeats,
    readSeatCatalog,
    previewSeatSelection,
    gatherSeatFacts,
    readSeatAttempt,
    readSeatWorkOrder,
    lanePlanRepository,
    declarationRepository,
    briefReadRepository,
    laneUsageLog,
    spendLedger,
    linkPullRequest,
    declareLaneActivity,
    recordBriefRead,
    syncPlanDecisions,
    heldWorkOrderRepository,
    listHeldWorkOrders,
    dropHeldWorkOrder,
    workOrderRepository,
    attemptRepository,
    worktreeExistence,
    commitSeatSelection,
    executionJournal,
    mergeRecordRepository,
    /** The forge observation recorder behind `forge sync`; absent without a forge. */
    ...(recordForgeObservation !== undefined ? { recordForgeObservation } : {}),
    workspace,
    savedEdits: new WorktreeRecreateAdapter({
      executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
    }),
    runner,
    runnerForAttempt,
    ...(runnerHost !== undefined ? { runnerHost } : {}),
    // The runner entry's lane budget (D4/D6 plan item 4); undefined without a
    // declared lane-runner entry, in which case the request default applies.
    runnerMaxLanes: runnerProfile?.maxLanes,
    // AR3c1: the single process-tree termination adapter, reused by relaunch live apply.
    processTreeTermination,
    attemptArtifact,
    opencodeUsage,
    briefAuthoring,
    acceptanceAssessment,
    acceptanceEvidence,
    actionAuthorization,
    briefKnowledge,
    executionObservation,
    forgeAction,
    // DT6b: the merge-pass grant adapter sits beside forgeAction on the
    // runtime type; the attempt-less variant grants a CLI-enqueued entry.
    mergeGrant,
    forgeRead,
    probeProject: new ProbeProjectUseCase({
      profileRead,
      probe: new ProjectProbeAdapter({
        orchestrator: new LocalExecutor(),
        // A homed host's clone is on the host holding its worktrees: probe it there.
        executorForHost: (name) =>
          executorForHostName(
            worktreeHostNameOf(
              options?.installation?.schemaVersion === 2 ? options.installation.hosts : undefined,
              name,
            ) ?? name,
          ),
      }),
      probeRecord,
      verificationProcedureNames:
        options?.installation?.schemaVersion === 2
          ? Object.keys(options?.installation?.verification?.procedures ?? {})
          : null,
    }),
    listUnregisteredProjects: new ListUnregisteredProjectsUseCase({
      workOrderRepo: workOrderRepository,
      profileRead,
    }),
    registerWorkOrder: new RegisterWorkOrderUseCase({
      workOrderRepo: workOrderRepository,
      profileRead,
      lanePlanRepo: lanePlanRepository,
      heldWorkOrderRepo: heldWorkOrderRepository,
      runRepo: laneRunRepo,
      attemptRepo: attemptRepository,
      executionJournal,
      computeDigest: sha256HexDigest,
      unitSize: installationModel?.policy?.unitSize,
      isProxy: types.isProxy,
    }),
    importLanePlan: new ImportLanePlanUseCase({
      lanePlanRepo: lanePlanRepository,
      computeDigest: (sidecar) =>
        createHash('sha256').update(canonicalLanePlanSidecarJson(sidecar)).digest('hex'),
      nowIso: () => new Date().toISOString(),
    }),
    inspectWorkOrder: new InspectWorkOrderUseCase({
      workOrderRepo: workOrderRepository,
      attemptRepo: attemptRepository,
      journal: executionJournal,
    }),
    inspectAttempt: new InspectAttemptUseCase({
      attemptRepo: attemptRepository,
      runnerForAttempt,
    }),
    explainAttempt: new ExplainAttemptUseCase({
      attemptRepo: attemptRepository,
      journal: executionJournal,
      acceptanceEvidence,
    }),
    prepareBriefPackage: new PrepareBriefPackageUseCase({
      briefAuthoring,
      artifactPort: attemptArtifact,
      briefKnowledge,
      computeDigest: sha256HexDigest,
      profileRead,
      // SR5a: `firstPassSeat auto` commits the first-pass seat and its ticket
      // through the installation's seat policy before the brief is placed.
      commitSeatSelection,
      runnerCommandModeOf,
    }),
    reserveExecutionCapacity: new ReserveExecutionCapacityUseCase({
      journal: executionJournal,
      attemptRepo: attemptRepository,
    }),
    dispatchAttempt: new DispatchAttemptUseCase({
      workOrderRepo: workOrderRepository,
      attemptRepo: attemptRepository,
      journal: executionJournal,
      workspace,
      runner: wrapShadowRunner(runner, runnerHost?.hostName),
      runnerSelector,
      ...(agyRunner !== undefined ? { agyRunner } : {}),
      // G1: a reservation held on a second lane-runner host dispatches
      // through that host's own runner when the installation names it;
      // an unknown host resolves to null and the dispatch refuses.
      runnerForHost: (hostName) => {
        const resolved = runnerForAttempt.runnerForHostName(hostName);
        return resolved.ok ? wrapShadowRunner(resolved.runner, hostName) : null;
      },
      observation: executionObservation,
      artifactPort: attemptArtifact,
      computeDigest: sha256HexDigest,
      allowedSeats,
      spendBudget,
      profileRead,
      processTreeTermination,
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      // SN2: the lane diff check for a clean strict-descendant head adoption
      // runs on the dispatching runner's recorded host.
      laneDiffCheckFor: (recorded) => {
        const resolved = executorForHost.executorForRecordedHost(recorded);
        return resolved.ok ? new LaneDiffCheckAdapter(resolved.executor) : null;
      },
    }),
    commitEditOnlyAttempt: new CommitEditOnlyAttemptUseCase({
      attemptRepo: attemptRepository,
      journal: executionJournal,
      workspace,
      artifactPort: attemptArtifact,
      laneDiffCheckFor: (attempt) => {
        const resolved = executorForHost.executorForRecordedHost(attempt.runner ?? null);
        return resolved.ok ? new LaneDiffCheckAdapter(resolved.executor) : null;
      },
      editOnlyModeOf: (attempt) => editOnlyModeOf(attempt, installationModel?.hosts),
      computeDigest: sha256HexDigest,
    }),
    reconcileAttempt: new ReconcileAttemptUseCase({
      attemptRepo: attemptRepository,
      journal: executionJournal,
      runner,
      runnerForAttempt,
      usage: opencodeUsage,
      spendLedger,
      isProxy: types.isProxy,
    }),
    // FC12B fix round 2: the stop use case is wrapped with the authority
    // event emission; the audited wrapper's outcome is flattened back to the
    // plain port surface the driver and the command table consume. A gap
    // (the sink refused or was absent) is not representable on that surface:
    // the stop's own journal record stays authoritative, and a same-key
    // retry re-emits the identical event id to the idempotent sink.
    stopAttempt: (() => {
      const audited = withStopAuthorityEvents(
        new StopAttemptUseCase({
          attemptRepo: attemptRepository,
          journal: executionJournal,
          runner,
          runnerForAttempt,
          processTreeTermination,
          usage: opencodeUsage,
          usageLog: laneUsageLog,
          spendLedger,
          isProxy: types.isProxy,
          cancelPendingStart: composeCancelPendingStart(shadowPullEnv, pullStartClientOf),
        }),
        authorityEventSink,
        stopAuthorityContext,
      );
      return {
        stopAttempt: async (
          request: Parameters<typeof audited.stopAttempt>[0],
        ) =>
          // A missed audit write is surfaced on the result itself, never dropped.
          flagAuditGap(await audited.stopAttempt(request)),
      };
    })(),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({
      attemptRepo: attemptRepository,
      journal: executionJournal,
      artifactPort: attemptArtifact,
      briefKnowledge,
      runnerForAttempt,
      usage: opencodeUsage,
      processTreeTermination,
      spendLedger,
      usageLog: laneUsageLog,
      isProxy: types.isProxy,
    }),
    prepareFixAttempt: new PrepareFixAttemptUseCase({
      freeSeatBar,
      budgetResting,
      attemptRepo: attemptRepository,
      // The first fix attempt takes a rotation ticket only when the fix role rotates.
      ...(conductedSeats.rotate.includes('fix')
        ? { commitSeatSelection, workOrderRepo: workOrderRepository }
        : {}),
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      // GCPARK1c: recreate a released parked worktree before a fix round is saved on it.
      worktreeRecreate: buildWorktreeRecreate({
        executionJournal,
        attemptRepo: attemptRepository,
        workOrderRepo: workOrderRepository,
        profileRead,
        executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
      }),
    }),
    cancelPreparedAttempt: new CancelPreparedAttemptUseCase({
      attemptRepo: attemptRepository,
      journal: executionJournal,
    }),
    mergeQueueRepository,
    enqueueMerge,
    listMergeQueue,
    importTrainState,
    legacyTrainState,
    // SW2a2: the shadow-park journal (`shadow-park-journal.json`, schemaVersion 3).
    shadowParkJournal,
    requestAttemptAcceptance: new RequestAttemptAcceptanceUseCase({
      attemptRepo: attemptRepository,
      workOrderRepo: workOrderRepository,
      profileRead,
      acceptancePort: acceptanceAssessment,
      artifactPort: attemptArtifact,
      allowedSeats,
      computeDigest: sha256HexDigest,
    }),
    attemptGate: composedAttemptGate,
    executeAuthorizedForgeAction: new ExecuteAuthorizedForgeActionUseCase({
      attemptRepo: attemptRepository,
      workOrderRepo: workOrderRepository,
      journal: executionJournal,
      authorizationPort: actionAuthorization,
      forgePort: forgeAction,
      acceptedReceiptByHead: acceptedReceiptByHeadView,
      acceptanceEvidencePort: acceptanceEvidence,
      // Forge actions re-check the attempt's one-way doors through the same
      // owner-decision resolution acceptance uses.
      ownerDecisionPort: ownerDecision,
      attemptOwnerDecisionPort: attemptOwnerDecision,
      lanePlanRepo: lanePlanRepository,
      mergeRecordRepo: mergeRecordRepository,
      // WB5b2: the merge verifies a pull-request number no typed journal
      // entry confirms through the installation's read-only forge read.
      forgeRead,
      // Forge mode `none` (D6) refuses every forge action.
      ...(forgeMode === 'none' ? { forgeMode: 'none' as const } : {}),
    }),
    // Assigned after the object closes (AM5-3): it depends on the use cases
    // above, so it cannot be part of the literal.
    autoMergeAttempt: undefined as unknown as AutoMergeAttemptUseCase,
    attemptDiffFacts: undefined as unknown as AttemptDiffFactsPort,
  };

  // AM5-3: compose the auto-merge attempt use case over the consumer adapters
  // and the coordination use cases. The settings are re-read from a fresh
  // installation on every call (A7); a throwing loader is an unreadable answer.
  const autoMergeSettingsPort: AutoMergeSettingsPort = {
    async readAutoMergeSettings() {
      try {
        return autoMergeSettingsFromLoad(autoMergeLoad());
      } catch {
        return { outcome: 'unreadable', reason: 'settings port threw' };
      }
    },
  };
  // The one read-only diff-facts read, on the host that recorded the attempt;
  // shared with the evidence context's assessment through the attempt lookup.
  const attemptDiffFacts = new AttemptDiffFactsAdapter({
    inspectAttempt: execution.inspectAttempt,
    // The commits are read from the repository clone the attempt's worktree
    // belongs to (the worktree itself may be gone by assessment time).
    cloneFor: (attempt) => cloneForAttemptFromProfiles(coordination.listProjectProfilesReadOnly, attempt),
    executorFor: (attempt) => {
      const resolved = executorForHost.executorForRecordedHost(attempt.runner ?? null);
      return resolved.ok ? resolved.executor : null;
    },
  });
  attemptLookup.attemptDiffFacts = attemptDiffFacts;
  execution.attemptDiffFacts = attemptDiffFacts;
  execution.autoMergeAttempt = new AutoMergeAttemptUseCase({
    attemptDiffFacts,
    settings: autoMergeSettingsPort,
    attemptRepo: attemptRepository,
    workOrderRepo: workOrderRepository,
    journal: executionJournal,
    attemptOwnerDecisionPort: attemptOwnerDecision,
    evaluateAttemptGate: attemptGate,
    acceptancePort: acceptanceAssessment,
    routing: new AutoMergeOwnerRoutingAdapter({
      askOwnerQuestion: coordination.askOwnerQuestion,
      recordAttentionItem: coordination.recordAttentionItem,
      newQuestionId: () => 'question-' + newUlid(),
    }),
    policyMergeGrant: new PolicyMergeGrantAdapter({
      issuePolicyForgeGrant: issuePolicyForgeGrantUseCase,
    }),
    executeForgeAction: execution.executeAuthorizedForgeAction,
    nowIso: () => new Date().toISOString(),
  });

  attemptLookup.inspectAttempt = execution.inspectAttempt;

  return { execution };
}
