/**
 * Conductor composition (SPLIT-2): builds the conductor object from the shared
 * root inputs; called by the CLI composition root.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';
import { newUlid } from '../ulid.js';
import { autoMergeSettingsFromLoad } from '../auto-merge-settings.js';
import { buildWorktreeRecreate } from './worktree-recreate.js';
import { buildWorktreeRelease } from './worktree-release.js';

import {
  ActionAuthorizationAdapter,
  AttemptRepositoryAdapter,
  AttemptArtifactAdapter,
  ConductorForgeGrantAdapter,
  LaneRunParkNoticeAdapter,
  CiFailureDetailsAdapter,
  CiStateAdapter,
  ConductorDriverLeaseAdapter,
  ConductorHaltAdapter,
  ConductorPassTraceAdapter,
  ExecutionJournalAdapter,
  GateFailingFileAdapter,
  GateReceiptAdapter,
  InspectLaneRunsUseCase,
  KillallHaltMarkerAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LaneStreamTailAdapter,
  ListConductorPassesUseCase,
  LabelLaneRunParkUseCase,
  ListLaneRunsUseCase,
  ListStalledRunsUseCase,
  StallAttentionAdapter,
  ReapLaneWorktreesUseCase,
  type GraceReapConfig,
  ReapOrphanWorktreesUseCase,
  ReapOrphanReservationsUseCase,
  ReapOrphanSessionsUseCase,
  ReapZombiesUseCase,
  ArchiveBundleAdapter,
  ArchiveBundleJournalAdapter,
  BundleArchiveRefsUseCase,
  GateJobSweeper,
  type CommandExecutorPort,
  ReaperFindingRepositoryAdapter,
  InMemoryReaperFindingRepositoryAdapter,
  AuthorityEventJournalAdapter,
  RequestLaneRunStopUseCase,
  ResumeLaneRunUseCase,
  ReviewAssessmentAdapter,
  ReviewRequestAdapter,
  WorkspaceAdapter,
  WorkOrderRepositoryAdapter,
  WatchLaneRunUseCase,
  parseWatchLaneRunRequest,
  sha256HexDigest,
  isCalendarDateTime,
  snapshotPlainDataRecord,
  unsealedWorktreeRemovalActionId,
  unsealedWorktreeRemovalScope,
  consumptionId,
  type AuthorizeUnsealedWorktreeRemovalRequest,
  type AuthorizeUnsealedWorktreeRemovalResult,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type ExecutionRunnerPort,
  type LaneRunRecord,
  type LaneStreamTailPort,
  type LaneStreamTailRequest,
  type LaneStreamTailResult,
  type WatchLaneRunPort,
  type ForgeReadAdapter,
  type MergeRecordRepositoryAdapter,
  type ProjectProfileReadPort,
  type ProjectProfileView,
  type ReconcileAttemptUseCase,
  type RunnerForAttemptPort,
  withStopAuthorityEvents,
  parkCausesOf,
} from '@fleet/work-execution';
import type { CoordinationRequestRepositoryAdapter } from '@fleet/operator-coordination';

import {
  DEFAULT_MERGE_DAEMON_POLICY,
  conductorRevision,
  deriveInstallationModel,
  resolveConductorPolicy,
  resolveMergePolicy,
} from '@fleet/installation';
import {
  assessmentIdForAttempt,
  reviewEmbedLimitsOf,
  type ReviewApiRouteOptions,
  reviewerChainSeatIds,
  selectReviewerSeat,
} from '@fleet/evidence-and-acceptance';

import type { FleetCliRuntime } from '../composition.js';
import type { FleetInstallation, LoadResult } from '@fleet/installation';
import type {
  AskOwnerQuestionRequest,
  IssuePolicyForgeGrantUseCase,
} from '@fleet/operator-coordination';

export interface ComposeConductorInput {
  readonly stateDir?: string;
  /** CDR1c: the lane-run stores the composition shares; built here from `stateDir` when omitted. */
  readonly laneRunRepository?: LaneRunRepositoryAdapter;
  readonly laneRunJournal?: LaneRunJournalAdapter;
  readonly evidence: FleetCliRuntime['evidence'];
  readonly profileRead: ProjectProfileReadPort;
  /** The attention and owner-question use cases the park notices delegate to (K6-3). */
  readonly coordination: Pick<
    FleetCliRuntime['coordination'],
    | 'recordAttentionItem'
    | 'clearAttentionItem'
    | 'listAttentionItems'
    | 'listProjectProfiles'
    | 'askOwnerQuestion'
    | 'syncOneWayOwnerQuestions'
    | 'listOwnerQuestions'
    | 'resolveActionAuthorization'
    | 'recordAuthorizationConsumption'
  >;
  /** C2': the artifact adapter whose fail-closed manifest check backs the reap. */
  readonly attemptArtifact: AttemptArtifactAdapter;
  /** C2': the coordination requests the `--force-unsealed` approval binds to. */
  readonly coordinationRequestRepository: CoordinationRequestRepositoryAdapter;
  /** The policy grant issuer behind the conductor's own push grants (K6-2). */
  readonly issuePolicyForgeGrantUseCase: IssuePolicyForgeGrantUseCase;
  /** A fresh installation loader for the auto-merge setting read (AM5-3). */
  readonly autoMergeLoad: () => LoadResult;
  /** The parsed installation the conductor revision is resolved from. */
  readonly installation?: FleetInstallation;
  /** CB41: why a failed CI failed, read over the same reviewed gh subprocess as the other forge reads. */
  readonly ciFailureDetails: CiFailureDetailsAdapter;
  /** The execution stores the worktree reap reads (EX-2b). */
  readonly workOrderRepository: WorkOrderRepositoryAdapter;
  readonly attemptRepository: AttemptRepositoryAdapter;
  /** R4a: the read-only forge read the settled open-pr park's resume re-checks. */
  readonly forgeRead: ForgeReadAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly workspace: WorkspaceAdapter;
  /** H9b1: resolves the runner addressed by an attempt's recorded host (EX-4). */
  readonly runnerForAttempt: RunnerForAttemptPort;
  /** The conductor's own run-reconciliation use case (KW4b'). */
  readonly reconcileAttempt: ReconcileAttemptUseCase;
  /** The merge-record store behind the reaper's merged-worktree evidence. */
  readonly mergeRecordRepository: MergeRecordRepositoryAdapter;
  /** The direct runner port, for the reaper's worktree holds and checks. */
  readonly runner: ExecutionRunnerPort;
  /** Resolves the executor of a project clone's recorded host (the nightly archive bundle). */
  readonly executorForRecordedHost: ConstructorParameters<typeof ArchiveBundleAdapter>[0]['executorForRecordedHost'];
  /** The review transport's api configuration, so an opted-in opencode seat is classed as the router will run it. */
  readonly reviewApiRoute?: ReviewApiRouteOptions;
  /** The grace-period reap of clean, terminal, never-published runs (default 72 h, bundles beside the pool); see `resolveGraceReapConfig`. */
  readonly graceReap?: GraceReapConfig;
}

/**
 * The grace-reap settings from the operator host's environment: `FLEET_GC_GRACE_HOURS` (a positive number;
 * unset is 72; set but empty or invalid turns the rule off) and `FLEET_GC_BUNDLE_DIR` (an absolute directory;
 * absent means `<pool root>/../worktree-bundles`). Never read from the runner environment.
 */
/** The extra cleanup roots the installation policy lists; the bundle directory may never touch them. */
function extraRootPaths(installation: FleetInstallation | undefined): readonly string[] {
  try {
    const roots = installation?.policy?.conductor?.reaper?.worktrees?.extraRoots ?? [];
    return roots.map((root) => root.path).filter((entry) => typeof entry === 'string');
  } catch {
    return [];
  }
}

export function resolveGraceReapConfig(
  env: Record<string, string | undefined>,
  installation?: FleetInstallation,
): GraceReapConfig | undefined {
  const rawHours = env.FLEET_GC_GRACE_HOURS?.trim();
  let graceMs: number | undefined;
  // Only a truly unset variable takes the default: a set but empty or blank value is invalid and disables the rule.
  if (env.FLEET_GC_GRACE_HOURS !== undefined) {
    const hours = rawHours === '' ? Number.NaN : Number(rawHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
      return undefined;
    }
    graceMs = Math.round(hours * 3_600_000);
  }
  const rawDir = env.FLEET_GC_BUNDLE_DIR?.trim();
  // A set but empty or relative directory is invalid too: the rule is off, never a guessed directory.
  if (env.FLEET_GC_BUNDLE_DIR !== undefined && (rawDir === undefined || !/^\/[^\0]*$/.test(rawDir))) {
    return undefined;
  }
  const protectedRoots = extraRootPaths(installation);
  return {
    ...(graceMs !== undefined ? { graceMs } : {}),
    ...(rawDir !== undefined ? { bundleDir: rawDir } : {}),
    ...(protectedRoots.length > 0 ? { protectedRoots } : {}),
  };
}

/** Session ids accepted in the reviewed runner's detached-log name. */
const WATCH_SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]+$/;

/** One regular file below one bounded root that the stream-tail adapter may read. */
interface WatchStreamFile {
  readonly rootDir: string;
  readonly fileName: string;
}

/** The run selected for a read-only output stream, or the reason it cannot be read. */
type WatchRunResolution =
  | { readonly kind: 'run'; readonly run: LaneRunRecord }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' };

/** The attempt selected by a lane run for its read-only output stream. */
type WatchAttemptResolution =
  | { readonly kind: 'attempt'; readonly attempt: AttemptRecord }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' };

const WATCH_NOT_FOUND: LaneStreamTailResult = Object.freeze({ outcome: 'not-found' });
const WATCH_UNAVAILABLE: LaneStreamTailResult = Object.freeze({
  outcome: 'unavailable',
  reason: 'unreadable',
});

/** Reads the run record that owns a watch stream. */
async function resolveWatchRun(
  runId: string,
  laneRunRepository: NonNullable<ComposeConductorInput['laneRunRepository']>,
): Promise<WatchRunResolution> {
  try {
    const run = await laneRunRepository.get(runId);
    return run === null ? { kind: 'not-found' } : { kind: 'run', run };
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * Finds the latest recorded attempt of a run that has a runner session. A
 * prepared attempt without a session is skipped, so a fix round does not hide
 * the output of the dispatch it is replacing.
 */
async function resolveWatchAttempt(
  run: LaneRunRecord,
  attemptRepository: ComposeConductorInput['attemptRepository'],
): Promise<WatchAttemptResolution> {
  for (let index = run.attemptIds.length - 1; index >= 0; index -= 1) {
    const attemptId = run.attemptIds[index];
    if (attemptId === undefined) {
      continue;
    }
    let attempt: AttemptRecord | null;
    try {
      attempt = await attemptRepository.findAttemptById(attemptId);
    } catch {
      return { kind: 'unavailable' };
    }
    if (attempt !== null && attempt.sessionId !== null) {
      return { kind: 'attempt', attempt };
    }
  }
  return { kind: 'not-found' };
}

/** The detached runner log beside a local lane worktree. */
function localDetachedWatchFile(
  sessionId: string,
  worktreePath: string,
): WatchStreamFile | null {
  if (
    !isAbsolute(worktreePath) ||
    worktreePath.includes('\0') ||
    worktreePath.split(/[\\/]+/).includes('..')
  ) {
    return null;
  }
  return {
    rootDir: join(worktreePath, '.lane'),
    fileName: `ocm-run.${sessionId}.log`,
  };
}

/**
 * The detached runner log in the orchestrator's temporary directory. The
 * reviewed runner creates it there when the lane worktree is not a local
 * directory. Only one regular file owned by this user is accepted.
 */
async function temporaryDetachedWatchFile(
  sessionId: string,
): Promise<WatchStreamFile | null> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return null;
  }
  const rootDir = tmpdir();
  let names: readonly string[];
  try {
    names = await fs.readdir(rootDir);
  } catch {
    return null;
  }
  const prefix = `ocm-run.${sessionId}.`;
  const matches = names.filter((name) => name.startsWith(prefix));
  if (matches.length !== 1) {
    return null;
  }
  const fileName = matches[0];
  if (fileName === undefined) {
    return null;
  }
  try {
    const stat = await fs.lstat(join(rootDir, fileName));
    if (!stat.isFile() || stat.uid !== uid) {
      return null;
    }
  } catch {
    return null;
  }
  return { rootDir, fileName };
}

/** Reads one selected stream file through the reviewed bounded tail adapter. */
async function tailWatchFile(
  file: WatchStreamFile,
  request: LaneStreamTailRequest,
): Promise<LaneStreamTailResult> {
  try {
    return await new LaneStreamTailAdapter({
      rootDir: file.rootDir,
      fileForRunId: () => file.fileName,
    }).tailLaneStream(request);
  } catch {
    return WATCH_UNAVAILABLE;
  }
}

/**
 * The production stream source for a dispatched run.
 *
 * A central watch log is preferred when its writer exists. Otherwise the
 * reader follows the log the reviewed runner actually produces: the detached
 * `ocm-run` log beside a local worktree, or the same log in the temporary
 * directory when the worktree belongs to another host. No log is created and
 * no run state is written.
 */
function composeWatchStreamTail(
  watchRootDir: string,
  laneRunRepository: NonNullable<ComposeConductorInput['laneRunRepository']>,
  attemptRepository: ComposeConductorInput['attemptRepository'],
): LaneStreamTailPort {
  return {
    async tailLaneStream(request): Promise<LaneStreamTailResult> {
      const runResolution = await resolveWatchRun(request.runId, laneRunRepository);
      if (runResolution.kind === 'not-found') {
        return WATCH_NOT_FOUND;
      }
      if (runResolution.kind === 'unavailable') {
        return WATCH_UNAVAILABLE;
      }

      const central = await tailWatchFile(
        { rootDir: watchRootDir, fileName: `${request.runId}.log` },
        request,
      );
      if (central.outcome !== 'not-found') {
        return central;
      }

      const resolved = await resolveWatchAttempt(runResolution.run, attemptRepository);
      if (resolved.kind === 'not-found') {
        return WATCH_NOT_FOUND;
      }
      if (resolved.kind === 'unavailable') {
        return WATCH_UNAVAILABLE;
      }

      const sessionId = resolved.attempt.sessionId;
      if (sessionId === null || !WATCH_SESSION_ID_PATTERN.test(sessionId)) {
        return WATCH_UNAVAILABLE;
      }
      if (resolved.attempt.runner?.kind === 'agy') {
        return WATCH_UNAVAILABLE;
      }

      const local = localDetachedWatchFile(sessionId, resolved.attempt.worktreePath);
      const temporary = await temporaryDetachedWatchFile(sessionId);
      const sources =
        resolved.attempt.runner?.host !== null && resolved.attempt.runner?.host !== undefined
          ? [temporary, local]
          : [local, temporary];
      for (const source of sources) {
        if (source === null) {
          continue;
        }
        const result = await tailWatchFile(source, request);
        if (result.outcome !== 'not-found') {
          return result;
        }
      }
      return WATCH_NOT_FOUND;
    },
  };
}

export function composeConductor(input: ComposeConductorInput) {
  const {
    stateDir,
    evidence,
    profileRead,
    coordination,
    attemptArtifact,
    coordinationRequestRepository,
    issuePolicyForgeGrantUseCase,
    autoMergeLoad,
    installation,
    ciFailureDetails,
    workOrderRepository,
    attemptRepository,
    forgeRead,
    executionJournal,
    workspace,
    runnerForAttempt,
    reconcileAttempt,
    mergeRecordRepository,
    runner,
    executorForRecordedHost,
  } = input;

  // K7: the conductor's stores and its record-only controls. Nothing here
  // dispatches.
  const laneRunRepository = input.laneRunRepository ?? new LaneRunRepositoryAdapter({ stateDir });
  // FT2: the lease adapter is built first so the journal can verify the fence
  // token each fenced append presents against the current driver lease.
  const conductorDriverLease = new ConductorDriverLeaseAdapter({ stateDir });
  const laneRunJournal =
    input.laneRunJournal ??
    new LaneRunJournalAdapter({
      stateDir,
      // Journal writes carry the run's own lease token, so they verify against
      // the run's lease, not the driver lease.
      verifyFence: (token, nowIso, runId) =>
        runId === null ? Promise.resolve('no-lease') : laneRunRepository.verifyFence(runId, token, nowIso),
    });
  const conductorHalt = new ConductorHaltAdapter({ stateDir });
  // AW5a: the read-only lane-run stream tail. A durable state directory can
  // hold the central watch log; the stream source otherwise follows the
  // detached runner log that dispatch actually produces. Without a durable
  // directory the port validates the request and reports the stream as
  // unavailable, never as an empty successful read.
  const watchRootDir =
    stateDir !== undefined && stateDir.trim().length > 0 ? join(stateDir, 'watch-logs') : undefined;
  const watchLaneRun: WatchLaneRunPort =
    watchRootDir !== undefined
      ? new WatchLaneRunUseCase({
          streamTail: composeWatchStreamTail(
            watchRootDir,
            laneRunRepository,
            attemptRepository,
          ),
          isProxy: types.isProxy,
        })
      : {
          watchLaneRun: async (request) => {
            try {
              const parsed = parseWatchLaneRunRequest(request, types.isProxy);
              if (!parsed.ok) {
                return { outcome: 'refused', exitCode: 1, reasonCode: parsed.reason };
              }
              return { outcome: 'unavailable', exitCode: 1, reason: 'unreadable' };
            } catch {
              return { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' };
            }
          },
        };
  // LCY4: the killall halt marker the conductor pass reads at pass start and
  // every action admission; read-only whenever the state directory is durable,
  // mirroring the daemon's marker stores (the pass never writes or removes a
  // marker); without a durable state directory it stays in-memory.
  const killallHalt =
    stateDir === undefined
      ? new KillallHaltMarkerAdapter()
      : new KillallHaltMarkerAdapter({ stateDir, readOnly: true });
  // The pass-trace ring: the live driver appends to it (with limits) and the
  // read side here has no limits — listing and the schedule's cap read it.
  const conductorPassTraces = new ConductorPassTraceAdapter({ stateDir });
  const conductorNewUlid = () => newUlid();
  // The auto-merge setting is read once at composition; a toggle takes a
  // restart (K6-8). An unreadable setting fails closed.
  let autoMergeEnabled = false;
  try {
    const settings = autoMergeSettingsFromLoad(autoMergeLoad());
    autoMergeEnabled = settings.outcome === 'read' && settings.enabled;
  } catch {
    autoMergeEnabled = false;
  }
  // The review request adapter, shared by the review step and the status view's
  // read-only findings projection (GB2). Hoisted above the conductor literal so
  // today the inspect use case can read the parked head's latest receipt.
  // D1C fix round 2: the adapter's opencode fallback keys off the api reviewer
  // seat's model (the api-route guard) and the opencode reviewer seat's model
  // (the fallback seat), so the composed delegates carry both, derived from the
  // installation's reviewer chains through the review transport router's
  // model-specific seat selection (chain order, duplicates dropped). Whenever
  // the reviewer chains contain one or more distinct api reviewer models, each
  // api model routes its fallback to the opencode reviewer seat; without any
  // api reviewer seat neither value is set and the fallback stays off — the
  // fail-closed default, not a silent degradation.
  const derivedInstallation =
    installation !== undefined ? deriveInstallationModel(installation).model : undefined;
  const installationSeats = derivedInstallation?.seats ?? installation?.seats ?? [];
  const installationChains = derivedInstallation?.chains ?? installation?.chains;
  const reviewerChainSeatIdList = reviewerChainSeatIds(installationChains);
  const reviewerSeats = reviewerChainSeatIdList
    .map((id) => installationSeats.find((seat) => seat.id === id))
    .filter((seat): seat is NonNullable<typeof seat> => seat !== undefined);
  const apiReviewerModels: string[] = [];
  for (const seat of reviewerSeats) {
    if (seat.tool !== 'api' || apiReviewerModels.includes(seat.model)) {
      continue;
    }
    const selected = selectReviewerSeat(installationSeats, installationChains, seat.model);
    if (selected.ok && selected.seat.tool === 'api') {
      apiReviewerModels.push(selected.seat.model);
    }
  }
  const isSelectableOpencodeSeat = (
    seat: (typeof reviewerSeats)[number],
    apiModel: string,
  ): boolean => {
    if (seat.tool !== 'opencode' || seat.model === apiModel) {
      return false;
    }
    const selected = selectReviewerSeat(installationSeats, installationChains, seat.model);
    return selected.ok && selected.seat.tool === 'opencode';
  };
  const opencodeFallbackModelFor = (apiModel: string): string | undefined => {
    const chainList = [installationChains?.reviewer, installationChains?.['high-risk-reviewer']];
    for (const chain of chainList) {
      if (chain === undefined) {
        continue;
      }
      const chainSeats = chain
        .map((step) => installationSeats.find((seat) => seat.id === step.seatId))
        .filter((seat): seat is NonNullable<typeof seat> => seat !== undefined);
      if (!chainSeats.some((seat) => seat.tool === 'api' && seat.model === apiModel)) {
        continue;
      }
      const sameChainFallback = chainSeats.find((seat) => isSelectableOpencodeSeat(seat, apiModel));
      if (sameChainFallback !== undefined) {
        return sameChainFallback.model;
      }
    }
    return reviewerSeats.find((seat) => isSelectableOpencodeSeat(seat, apiModel))?.model;
  };
  const baseReviewRequestDelegates = {
    requestIndependentReview: (
      request: Parameters<typeof evidence.requestIndependentReview.requestIndependentReview>[0],
    ) => evidence.requestIndependentReview.requestIndependentReview(request),
    inspectAcceptanceEvidence: (
      request: Parameters<typeof evidence.inspectAcceptanceEvidence.inspectAcceptanceEvidence>[0],
    ) => evidence.inspectAcceptanceEvidence.inspectAcceptanceEvidence(request),
    // KF-33b2: the review step's out-of-scope dispositions through the
    // evidence context's existing disposition use case, one id per call.
    recordFindingDisposition: (
      request: Parameters<typeof evidence.recordFindingDisposition.recordFindingDisposition>[0],
    ) => evidence.recordFindingDisposition.recordFindingDisposition(request),
    // CRI C7: the citation re-review's supersession fact (never a disposition).
    recordReviewSupersession: (
      request: Parameters<typeof evidence.recordReviewSupersession.recordReviewSupersession>[0],
    ) => evidence.recordReviewSupersession.recordReviewSupersession(request),
    // RV4: screen and archive a busy-transport diagnostic under the review
    // request id; an archive miss never changes the review outcome.
    archiveEvidence: (request: Parameters<typeof evidence.evidenceArchive.archiveEvidence>[0]) =>
      evidence.evidenceArchive.archiveEvidence(request),
    // BL04: the attempt repository read a brief-check's briefText binding
    // checks the recorded frozen-brief digest against.
    findAttemptById: (attemptId: string) => attemptRepository.findAttemptById(attemptId),
  };
  const primaryApiReviewerModel = apiReviewerModels[0];
  const opencodeFallbackReviewerModel =
    primaryApiReviewerModel === undefined
      ? undefined
      : opencodeFallbackModelFor(primaryApiReviewerModel);
  const reviewRequest = new ReviewRequestAdapter({
    ...baseReviewRequestDelegates,
    // D1C fix round 2: the composed fallback route — only a request whose
    // primary reviewer is an api seat's model retries once against the
    // opencode reviewer seat's model; without an api reviewer seat neither
    // is set and no fallback runs.
    ...(primaryApiReviewerModel !== undefined ? { primaryApiReviewerModel } : {}),
    ...(opencodeFallbackReviewerModel !== undefined ? { opencodeFallbackReviewerModel } : {}),
  });
  if (apiReviewerModels.length > 1) {
    const reviewRequestByApiModel = new Map<string, ReviewRequestAdapter>();
    for (const apiModel of apiReviewerModels) {
      const fallback = opencodeFallbackModelFor(apiModel);
      reviewRequestByApiModel.set(
        apiModel,
        new ReviewRequestAdapter({
          ...baseReviewRequestDelegates,
          primaryApiReviewerModel: apiModel,
          ...(fallback !== undefined ? { opencodeFallbackReviewerModel: fallback } : {}),
        }),
      );
    }
    const defaultRequestReview = reviewRequest.requestReview.bind(reviewRequest);
    reviewRequest.requestReview = (request) => {
      let requestedModel: unknown;
      try {
        if (typeof request === 'object' && request !== null) {
          requestedModel = Object.getOwnPropertyDescriptor(request, 'reviewerModel')?.value;
        }
      } catch {
        requestedModel = undefined;
      }
      if (typeof requestedModel === 'string') {
        const selected = selectReviewerSeat(
          installationSeats,
          installationChains,
          requestedModel,
        );
        if (selected.ok && selected.seat.tool === 'api') {
          const perModelAdapter = reviewRequestByApiModel.get(selected.seat.model);
          if (perModelAdapter !== undefined) {
            return perModelAdapter.requestReview(request);
          }
        }
      }
      return defaultRequestReview(request);
    };
  }

  // C2': the scoped one-way owner approval behind the reap's
  // `--force-unsealed`, built from the coordination stack.
  const unsealedRemovalAuthorization = new ActionAuthorizationAdapter({
    authorizeUnsealedWorktreeRemoval: unsealedWorktreeRemovalAuthorizer({
      coordination,
      coordinationRequestRepository,
    }),
  });

  // PT1a: `policy.daemon.stallAfterMinutes`, read once at composition like the
  // auto-merge setting; an unreadable merge policy falls back to the default.
  const mergePolicy = resolveMergePolicy(installation?.policy);
  const stallAfterMinutes =
    mergePolicy.outcome === 'resolved'
      ? mergePolicy.daemon.stallAfterMinutes
      : DEFAULT_MERGE_DAEMON_POLICY.stallAfterMinutes;

  // KW4b': the zombie reaper's findings store (file-backed with a state dir,
  // in-memory otherwise) and its attention/merge-evidence delegates.
  const reaperFindingRepository =
    stateDir !== undefined
      ? new ReaperFindingRepositoryAdapter({ stateDir })
      : new InMemoryReaperFindingRepositoryAdapter();

  // The coordination attention store keeps worktree subjects as `wt-<12 hex>`
  // and host subjects as `host-<12 hex>` (project kind); the reaper's subject
  // digests are normalized to that shape on record and clear.
  const normalizeReaperSubject = (subject: unknown): unknown => {
    if (subject === null || typeof subject !== 'object' || Array.isArray(subject)) {
      return subject;
    }
    const record = subject as { readonly kind?: unknown; readonly ref?: unknown };
    if (record.kind === 'worktree' && typeof record.ref === 'string') {
      return { kind: 'worktree', ref: record.ref.startsWith('wt-') ? record.ref : 'wt-' + record.ref };
    }
    if (record.kind === 'host' && typeof record.ref === 'string') {
      return { kind: 'project', ref: record.ref.startsWith('host-') ? record.ref : 'host-' + record.ref };
    }
    return subject;
  };
  const reaperAttention = {
    listAttentionItems: (request: { readonly projectId?: string }) =>
      coordination.listAttentionItems.listAttentionItems(request),
    recordAttentionItem: async (body: unknown, actor: string) => {
      const candidate = (body ?? {}) as Record<string, unknown>;
      const result = await coordination.recordAttentionItem.recordAttentionItem(
        { ...candidate, subject: normalizeReaperSubject(candidate['subject']) },
        actor,
      );
      return { outcome: result.outcome };
    },
    clearAttentionItem: (request: unknown, via: string, actor: string) => {
      const candidate = (request ?? {}) as Record<string, unknown>;
      return coordination.clearAttentionItem.clearAttentionItem(
        { ...candidate, subject: normalizeReaperSubject(candidate['subject']) },
        via as 'cli' | 'web' | 'machine',
        actor,
      );
    },
  };

  // The merge-record read the merged-worktree evidence uses: a record whose
  // repository is the lane-run branch (`fleet/<runId>`) answers `merged-pr`
  // without a forge read; anything else falls through to the forge.
  const reaperMergeRecordRead = {
    findByProjectAndBranch: async (_projectId: string, branch: string) => {
      const records = await mergeRecordRepository.listMergeRecords();
      for (const record of records) {
        if (record.repository === branch) {
          return record;
        }
      }
      return null;
    },
  };

  const conductor = {
    stallAfterMinutes,
    laneRunRepository,
    laneRunJournal,
    driverLease: conductorDriverLease,
    halt: conductorHalt,
    killallHalt,
    // FC12B fix round 2: the CLI's real stop requests emit their authority
    // audit event through the state-dir journal sink; the audited wrapper's
    // `auditGap` flag is surfaced by the stop command's own boundary.
    requestLaneRunStop: withStopAuthorityEvents(
      new RequestLaneRunStopUseCase({
        runRepo: laneRunRepository,
        runJournal: laneRunJournal,
      }),
      new AuthorityEventJournalAdapter(
        stateDir === undefined ? {} : { stateDir },
      ),
      { actor: 'cli', organizationId: null },
    ),
    inspectLaneRuns: new InspectLaneRunsUseCase({
      parkCauses: (entries, runId, round) => parkCausesOf(entries, runId, round, types.isProxy),
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      halt: conductorHalt,
      driverLease: conductorDriverLease,
      attemptRepo: attemptRepository,
      reviewReceipts: reviewRequest,
      executionJournal,
      workOrderRepo: workOrderRepository,
    }),
    watchLaneRun,
    // PT1a (SN3): `conductor status --stalled`, over the same stores and threshold as the pass.
    listStalledRuns: new ListStalledRunsUseCase({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      stallAfterMinutes,
    }),
    // C2: the approved work-order expiry raises its keyed attention item through the same store.
    recordAttentionItem: (body: unknown, actor: string) => coordination.recordAttentionItem.recordAttentionItem(body, actor),
    // PT1a (SN2): the pass raises, refreshes and clears one `stall:<runId>` item per stalled run.
    stallAttention: new StallAttentionAdapter({
      recordAttentionItem: (body, actor) => coordination.recordAttentionItem.recordAttentionItem(body, actor),
      clearAttentionItem: (request, via, actor) =>
        coordination.clearAttentionItem.clearAttentionItem(
          request as Parameters<typeof coordination.clearAttentionItem.clearAttentionItem>[0],
          via as 'cli' | 'web' | 'machine',
          actor,
        ),
      listAttentionItems: (request) => coordination.listAttentionItems.listAttentionItems(request),
    }),
    // PT1a: the failing gate file a verification receipt recorded, read to class a gate park.
    gateFailingFile: new GateFailingFileAdapter({
      inspector: {
        inspectAcceptanceEvidence: (request) =>
          evidence.inspectAcceptanceEvidence.inspectAcceptanceEvidence(request),
      },
    }),
    listLaneRuns: new ListLaneRunsUseCase({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      halt: conductorHalt,
      driverLease: conductorDriverLease,
      attemptRepo: attemptRepository,
      executionJournal,
      workOrderRepo: workOrderRepository,
      passTrace: conductorPassTraces,
    }),
    listConductorPasses: new ListConductorPassesUseCase({ passTrace: conductorPassTraces }),
    labelLaneRunPark: new LabelLaneRunParkUseCase({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      newUlid: conductorNewUlid,
    }),
    resumeLaneRun: new ResumeLaneRunUseCase({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      newUlid: conductorNewUlid,
      forgeRead,
      attemptRepo: attemptRepository,
      worktreeInspect: workspace,
      isProxy: types.isProxy,
      // GCPARK1c: recreate a released parked worktree before the resume conducts on it.
      worktreeRecreate: buildWorktreeRecreate({
        executionJournal,
        attemptRepo: attemptRepository,
        workOrderRepo: workOrderRepository,
        profileRead,
        executorForRecordedHost,
      }),
    }),
    // EX-2b: the operator-opt-in worktree reap, built beside the lane-run
    // stores it scans and the execution stores it journals to. C2': the
    // removal is gated on the sealed artifact manifest, and `--force-unsealed`
    // consumes a scoped one-way owner approval through the coordination stack.
    reapLaneWorktrees: new ReapLaneWorktreesUseCase({
      workOrderRepo: workOrderRepository,
      attemptRepo: attemptRepository,
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      executionJournal,
      profileRead,
      workspace,
      attemptArtifact,
      actionAuthorization: unsealedRemovalAuthorization,
      runnerForAttempt,
      computeDigest: sha256HexDigest,
      forgeRead,
      ...(input.graceReap !== undefined ? { graceReap: input.graceReap } : {}),
    }),
    // GCPARK1d: the operator-opt-in release of parked worktrees (conductor worktrees release --yes).
    releaseParkedWorktrees: buildWorktreeRelease({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      attemptRepo: attemptRepository,
      workOrderRepo: workOrderRepository,
      executionJournal,
      profileRead,
      workspace,
      executorForRecordedHost,
    }),
    // GCU3: the operator-opt-in orphan-worktree sweep (conductor worktrees orphans).
    reapOrphanWorktrees: new ReapOrphanWorktreesUseCase({
      runRepo: laneRunRepository,
            attemptRepo: attemptRepository,
      workOrderRepo: workOrderRepository,
      executionJournal,
      // The sweep lists every active profile's clones; the shared read adapter only inspects one.
      profileRead: {
        readProjectProfile: (projectId) => profileRead.readProjectProfile(projectId),
        listActiveProfiles: async () => {
          const listed = await coordination.listProjectProfiles.listProjectProfiles({ status: 'active' });
          if (listed.outcome !== 'listed') {
            throw new Error('project profiles could not be listed');
          }
          return listed.profiles as unknown as readonly ProjectProfileView[];
        },
      },
      workspace,
      // The recorded-host resolver confirms the alias and runner port against the installation.
      recordedHostFor: (hostName) => recordedHostRecord(installation, hostName),
    }),
    // EX-4: the operator-opt-in orphan-session reap, built beside the worktree
    // reap from the execution stores it scans and the per-host runner resolver.
    reapOrphanSessions: new ReapOrphanSessionsUseCase({
      attemptRepo: attemptRepository,
      executionJournal,
      runnerForAttempt,
    }),
    // OG22b: the adapters are passed whole; the use case calls the fenced
    // release as a method of the journal adapter.
    reapOrphanReservations: new ReapOrphanReservationsUseCase({
      executionJournal,
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      attemptRepo: attemptRepository,
      newUlid: conductorNewUlid,
    }),
    // OG22b: a dry run reads through read-only stores, so an unreadable state
    // file is a read error and is never quarantined by a listing.
    reapOrphanReservationsDryRun: new ReapOrphanReservationsUseCase({
      executionJournal: new ExecutionJournalAdapter({ stateDir, readOnly: true }),
      runRepo: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
      runJournal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
      attemptRepo: new AttemptRepositoryAdapter({ stateDir, readOnly: true }),
      newUlid: conductorNewUlid,
    }),
    // KW4b': the zombie reaper pass. The merged-worktree removal is opt-in
    // behind `policy.conductor.reaper.repairs['merged-worktree']` (D-R6).
    reapZombies: new ReapZombiesUseCase({
      attemptRepo: attemptRepository,
      executionJournal,
      runJournal: laneRunJournal,
      runRepo: laneRunRepository,
      halt: conductorHalt,
      isProxy: types.isProxy,
      reconcile: reconcileAttempt,
      mergeRecordRepo: reaperMergeRecordRead,
      runner,
      runnerForAttempt,
      attention: reaperAttention,
      reaperFindings: reaperFindingRepository,
      newId: conductorNewUlid,
      workspace,
      profiles: {
        listProjectProfiles: (request: { readonly status?: 'active' | 'retired' }) =>
          coordination.listProjectProfiles.listProjectProfiles(request),
      },
      forgeRead,
      // The reaper's subjects are 12-hex digests (D1); the full sha256 is
      // truncated to that shape.
      computeDigest: (text) => sha256HexDigest(text).slice(0, 12),
    }),
    // The nightly off-disk copy of each project's refs/archive/*: a failure is
    // journalled and raises one attention item; it never blocks a pass.
    bundleArchiveRefs: new BundleArchiveRefsUseCase({
      bundles: new ArchiveBundleAdapter({ executorForRecordedHost }),
      journal: new ArchiveBundleJournalAdapter({ stateDir }),
      attention: reaperAttention,
      // A run token in each bundle's file name, so two runs of one day never share a file.
      newNonce: () => randomBytes(5).toString('hex'),
    }),
    // The detached gate-job directory sweep: finished directories past the retention that no live run names.
    sweepGateJobs: new GateJobSweeper({
      runRepo: laneRunRepository,
      runJournal: laneRunJournal,
      executionJournal,
      hostExecutors: () => gateHostExecutors(installation, executorForRecordedHost),
    }),
    reaperFindingRepository,
    newUlid: conductorNewUlid,
    profileRead,
    // Delegates are bound as arrow functions: the use cases read `this.deps`,
    // so an unbound method call would fail every request.
    reviewRequest,
    reviewAssessment: new ReviewAssessmentAdapter({
      openEvidenceAssessment: (request) =>
        evidence.openEvidenceAssessment.openEvidenceAssessment(request),
    }),
    // The conducted gate's verification receipts (KF-13): one per acceptance
    // check at the collected head, into the assessment the gate opens first.
    gateReceipts: new GateReceiptAdapter({
      recordVerificationReceipt: (request) =>
        evidence.recordVerificationReceipt.recordVerificationReceipt(request),
      assessmentIdOf: assessmentIdForAttempt,
    }),
    ciFailureDetails,
    ciState: new CiStateAdapter({
      inspectHeadCiState: (request) => evidence.inspectHeadCiState.inspectHeadCiState(request),
    }),
    // The conductor's own push grant issuer (K6-2): a `policy:conductor@<rev>`
    // grant through the root's policy grant use case; the merge itself is
    // never a conductor grant.
    conductorForgeGrant: new ConductorForgeGrantAdapter({
      issue: (request) => issuePolicyForgeGrantUseCase.issuePolicyForgeGrant(request),
      conductorRevision: () => conductorRevision(resolveConductorPolicy(installation?.policy)),
    }),
    // Park notices (K6-3): attention items and keyed owner questions through
    // the coordination use cases; no find-by-key use case is composed, so the
    // question read stays unbound.
    parkNotice: new LaneRunParkNoticeAdapter({
      recordAttentionItem: (body, actor) => coordination.recordAttentionItem.recordAttentionItem(body, actor),
      clearAttentionItem: (request, via, actor) =>
        coordination.clearAttentionItem.clearAttentionItem(
          request as Parameters<typeof coordination.clearAttentionItem.clearAttentionItem>[0],
          via as 'cli' | 'web' | 'machine',
          actor,
        ),
      askOwnerQuestion: (request) =>
        coordination.askOwnerQuestion.askOwnerQuestion(request as AskOwnerQuestionRequest),
    }),
    autoMergeEnabled,
    // What each required reviewer role's seats can embed in a review prompt; the collect step parks a head no
    // required role can take. Roles that cannot be classified are left out (not checked).
    reviewEmbedLimits: reviewEmbedLimitsOf(installationSeats, installationChains, input.reviewApiRoute),
  };

  return { conductor };
}

/** The coordination surface the `--force-unsealed` approval is built from. */
export interface UnsealedRemovalAuthorizerDeps {
  readonly coordination: Pick<
    FleetCliRuntime['coordination'],
    | 'syncOneWayOwnerQuestions'
    | 'listOwnerQuestions'
    | 'resolveActionAuthorization'
    | 'recordAuthorizationConsumption'
  >;
  readonly coordinationRequestRepository: CoordinationRequestRepositoryAdapter;
}

/** The scoped values one candidate question/consumer pairing is evaluated against. */
interface UnsealedRemovalScope {
  readonly projectId: string;
  readonly actionId: string;
  readonly actionScope: string;
  readonly attemptId: string;
  readonly expectedHeadSha: string;
  readonly nowIso: string;
}

/** The non-null request record `findRequestById` can return. */
type CoordinationRequestSnapshot = Exclude<
  Awaited<ReturnType<CoordinationRequestRepositoryAdapter['findRequestById']>>,
  null
>;

/**
 * True when the single stored receipt names exactly this action id and
 * attempt: the crash-recovery shape. The stored receipt alone is never
 * authority; it only selects the verified replay path.
 */
function isCrashRecoveryConsumption(
  coordReq: CoordinationRequestSnapshot,
  scope: UnsealedRemovalScope,
): boolean {
  const consumption = coordReq.consumptions[0];
  return (
    coordReq.consumptions.length === 1 &&
    consumption !== undefined &&
    consumption.actionId === scope.actionId &&
    consumption.attemptId === scope.attemptId &&
    coordReq.grantId !== null
  );
}

/**
 * C2': the scoped one-way owner approval behind the reap's
 * `--force-unsealed`. The delegate matches an answered one-way owner question
 * to a coordination request bound to the exact project, action scope
 * (attempt + worktree-path digest) and head, then consumes its grant exactly
 * once; a prior consumption of the same action id and attempt is the crash
 * recovery, not a second authorization. Nothing here logs a request, grant or
 * filesystem path.
 */
export function unsealedWorktreeRemovalAuthorizer(
  deps: UnsealedRemovalAuthorizerDeps,
): (
  request: AuthorizeUnsealedWorktreeRemovalRequest,
) => Promise<AuthorizeUnsealedWorktreeRemovalResult> {
  const { coordination, coordinationRequestRepository } = deps;
  return async (rawRequest) => {
    const request = readAuthorizerRequest(rawRequest);
    if (request === null) {
      return { outcome: 'blocked', reason: 'invalid-request' };
    }
    const scope = readUnsealedRemovalScope(request);
    try {
      return await authorizeUnsealedRemovalWithScope(
        coordination,
        scope,
        coordinationRequestRepository,
      );
    } catch {
      return { outcome: 'unknown', reason: 'owner-question-sync-failed' };
    }
  };
}

/** The scoped values one candidate question/consumer pairing is evaluated against. */
function readUnsealedRemovalScope(
  request: AuthorizeUnsealedWorktreeRemovalRequest,
): UnsealedRemovalScope {
  const { projectId, runId, attemptId, worktreePath, expectedHeadSha, nowIso } = request;
  return {
    projectId,
    actionId: unsealedWorktreeRemovalActionId(runId, attemptId),
    actionScope: unsealedWorktreeRemovalScope(attemptId, sha256HexDigest(worktreePath)),
    attemptId,
    expectedHeadSha,
    nowIso,
  };
}

/**
 * The owner-approval scan for one removal request: sync the one-way owner
 * questions, select the candidates bound to this exact scope, and authorize
 * the first candidate that yields a verified approval.
 */
async function authorizeUnsealedRemovalWithScope(
  coordination: UnsealedRemovalAuthorizerDeps['coordination'],
  scope: UnsealedRemovalScope,
  coordinationRequestRepository: CoordinationRequestRepositoryAdapter,
): Promise<AuthorizeUnsealedWorktreeRemovalResult> {
  const synced = await syncOwnerQuestions(coordination);
  if (!synced.ok) {
    return { outcome: 'unknown', reason: synced.reason };
  }
  const result = await authorizeSelectedQuestions(
    coordination,
    scope,
    selectOwnerQuestions(synced.questions, scope, coordinationRequestRepository),
  );
  if (result === null) {
    return { outcome: 'blocked', reason: 'no-scoped-owner-approval' };
  }
  return result;
}

/** The synced question list, or the `unknown` reason it could not be read. */
type SyncedOwnerQuestions =
  | { readonly ok: true; readonly questions: readonly unknown[] }
  | {
      readonly ok: false;
      readonly reason: 'owner-question-sync-failed' | 'owner-question-list-too-large';
    };

/**
 * Sync the one-way owner questions and return the listed questions; `ok:
 * false` when the listing is not a bounded array (the caller answers
 * `unknown` with the same reason).
 */
async function syncOwnerQuestions(
  coordination: UnsealedRemovalAuthorizerDeps['coordination'],
): Promise<SyncedOwnerQuestions> {
  await coordination.syncOneWayOwnerQuestions.syncOneWayOwnerQuestions();
  const listed = await coordination.listOwnerQuestions.listOwnerQuestions();
  const questions: unknown = isRecordObject(listed) ? listed['questions'] : undefined;
  if (!Array.isArray(questions)) {
    return { ok: false, reason: 'owner-question-sync-failed' };
  }
  if (questions.length > MAX_OWNER_QUESTIONS_SCAN) {
    return { ok: false, reason: 'owner-question-list-too-large' };
  }
  return { ok: true, questions };
}

/** One matched question/request pairing the removal is authorized against. */
interface SelectedOwnerQuestion {
  readonly question: { readonly questionId: string; readonly linkedRequestId: string };
  readonly coordReq: CoordinationRequestSnapshot;
}

/**
 * The answered one-way owner questions whose linked coordination request is
 * bound to this exact removal scope (project, action scope, head, no policy
 * grant). A sparse array's hole is skipped, never read as a question.
 *
 * Yields lazily, in question order: each lookup happens only when the
 * consumer asks for the next candidate, so a rejection from a later
 * question's `findRequestById` can never abort the scan before an earlier
 * qualifying match is used (the pre-refactor short-circuit behaviour).
 */
async function* selectOwnerQuestions(
  questions: readonly unknown[],
  scope: UnsealedRemovalScope,
  coordinationRequestRepository: CoordinationRequestRepositoryAdapter,
): AsyncGenerator<SelectedOwnerQuestion> {
  for (let index = 0; index < questions.length; index += 1) {
    if (!Object.hasOwn(questions, index)) {
      continue;
    }
    const question = readApprovedOneWayQuestion(questions[index]);
    if (question === null) {
      continue;
    }
    const coordReq = await coordinationRequestRepository.findRequestById(question.linkedRequestId);
    if (
      coordReq === null ||
      coordReq.projectId !== scope.projectId ||
      coordReq.actionScope !== scope.actionScope ||
      coordReq.expectedHeadSha !== scope.expectedHeadSha ||
      coordReq.policyGrant !== undefined
    ) {
      continue;
    }
    yield { question, coordReq };
  }
}

/**
 * Authorize the candidate questions in order, pulling each next candidate
 * only after the previous one failed to authorize: a crash-recovery-shaped
 * request recovers only through the verified consume replay, everything else
 * goes through the fresh resolve-and-consume. Returns the first approved
 * result, or null when no candidate yields one.
 */
async function authorizeSelectedQuestions(
  coordination: UnsealedRemovalAuthorizerDeps['coordination'],
  scope: UnsealedRemovalScope,
  candidates: AsyncGenerator<SelectedOwnerQuestion>,
): Promise<AuthorizeUnsealedWorktreeRemovalResult | null> {
  for await (const candidate of candidates) {
    const authorized = isCrashRecoveryConsumption(candidate.coordReq, scope)
      ? await tryCrashRecovery(coordination, scope, candidate)
      : await freshConsume(coordination, scope, candidate);
    if (authorized !== null) {
      return authorized;
    }
  }
  return null;
}

/**
 * Crash recovery: a grant already consumed by exactly this action id and
 * attempt recovers only through the verified consume replay. KEY0c3: the
 * stored `consumptions[0]` receipt alone is never authority —
 * `recordAuthorizationConsumption` re-verifies the signed answer, so a
 * missing or mismatching signed answer never returns `approved`.
 *
 * Returns the approved result on a verified replay, or null when the replay
 * is refused (the caller never falls back to a fresh authorization for the
 * same question).
 */
async function tryCrashRecovery(
  coordination: UnsealedRemovalAuthorizerDeps['coordination'],
  scope: UnsealedRemovalScope,
  candidate: SelectedOwnerQuestion,
): Promise<AuthorizeUnsealedWorktreeRemovalResult | null> {
  const { question, coordReq } = candidate;
  const consumption = coordReq.consumptions[0];
  if (
    coordReq.consumptions.length !== 1 ||
    consumption === undefined ||
    consumption.actionId !== scope.actionId ||
    consumption.attemptId !== scope.attemptId ||
    coordReq.grantId === null
  ) {
    return null;
  }
  const consumed = await coordination.recordAuthorizationConsumption.recordAuthorizationConsumption(
    {
      consumptionId: consumption.consumptionId,
      grantId: coordReq.grantId,
      actionId: scope.actionId,
      actionScope: scope.actionScope,
      attemptId: scope.attemptId,
      expectedHeadSha: scope.expectedHeadSha,
      nowIso: scope.nowIso,
    },
  );
  if (consumed.outcome !== 'consumed') {
    return null;
  }
  return {
    outcome: 'approved',
    approvalReference: `${question.questionId}:${coordReq.id}:${coordReq.grantId}`,
  };
}

/**
 * Fresh authorization: resolve the owner grant for this exact attempt and
 * consume it exactly once. Returns the approved result, or null when the
 * resolve does not match this request (the caller moves on to the next
 * question); a resolve that matches but is refused to consume is blocked.
 */
async function freshConsume(
  coordination: UnsealedRemovalAuthorizerDeps['coordination'],
  scope: UnsealedRemovalScope,
  candidate: SelectedOwnerQuestion,
): Promise<AuthorizeUnsealedWorktreeRemovalResult | null> {
  const { question, coordReq } = candidate;
  const resolved = await coordination.resolveActionAuthorization.resolveActionAuthorization({
    projectId: scope.projectId,
    actionScope: scope.actionScope,
    expectedHeadSha: scope.expectedHeadSha,
    // CO24g: the approval is bound to the one attempt it names; a resolve
    // without the attempt can no longer authorize an unbound owner grant.
    attemptId: scope.attemptId,
  });
  if (resolved.outcome !== 'authorized' || resolved.requestId !== coordReq.id) {
    return null;
  }
  const consumed = await coordination.recordAuthorizationConsumption.recordAuthorizationConsumption(
    {
      consumptionId: consumptionId(scope.actionId),
      grantId: resolved.grantId,
      actionId: scope.actionId,
      actionScope: scope.actionScope,
      attemptId: scope.attemptId,
      expectedHeadSha: scope.expectedHeadSha,
      nowIso: scope.nowIso,
    },
  );
  if (consumed.outcome !== 'consumed') {
    return { outcome: 'blocked', reason: 'consumption-refused' };
  }
  return {
    outcome: 'approved',
    approvalReference: `${question.questionId}:${coordReq.id}:${resolved.grantId}`,
  };
}

/** The largest owner-question list one approval scan reads; more is unknown. */
const MAX_OWNER_QUESTIONS_SCAN = 4_096;

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return snapshotPlainDataRecordOrNull(value) !== null;
}

/** A descriptor-safe snapshot of a plain object; null for anything else, never a throw. */
function snapshotPlainDataRecordOrNull(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/**
 * The validated approval request: every field present, of the right type and
 * within bounds, or null (the caller answers `blocked` without any store call).
 */
function readAuthorizerRequest(
  request: unknown,
): AuthorizeUnsealedWorktreeRemovalRequest | null {
  const snap = snapshotPlainDataRecordOrNull(request);
  if (snap === null) {
    return null;
  }
  const { projectId, runId, attemptId, worktreePath, expectedHeadSha, nowIso } = snap;
  if (
    typeof projectId !== 'string' ||
    typeof runId !== 'string' ||
    typeof attemptId !== 'string' ||
    typeof worktreePath !== 'string' ||
    worktreePath.length > 4096 ||
    typeof expectedHeadSha !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expectedHeadSha) ||
    typeof nowIso !== 'string' ||
    nowIso.length > 64 ||
    !isCalendarDateTime(nowIso)
  ) {
    return null;
  }
  return { projectId, runId, attemptId, worktreePath, expectedHeadSha, nowIso };
}

/**
 * The ids of an answered, one-way, accepted, signed-decision owner question
 * that is linked to a coordination request; null for any other question or a
 * malformed record.
 */
function readApprovedOneWayQuestion(
  value: unknown,
): { readonly questionId: string; readonly linkedRequestId: string } | null {
  const question = snapshotPlainDataRecordOrNull(value);
  if (question === null) {
    return null;
  }
  const answer = snapshotPlainDataRecordOrNull(question['answer']);
  const { questionId, linkedRequestId } = question;
  if (
    question['doorKind'] !== 'one-way' ||
    question['state'] !== 'answered' ||
    typeof questionId !== 'string' ||
    typeof linkedRequestId !== 'string' ||
    answer === null ||
    answer['shape'] !== 'accept' ||
    answer['answeredVia'] !== 'signed-decision'
  ) {
    return null;
  }
  return { questionId, linkedRequestId };
}

/**
 * The routing block a recorded host name resolves to: the ssh alias and runner port the installation confirms
 * (a local host records no alias; an agy host records no port). Shared by the orphan sweep and the gate-job sweep,
 * so a host the recorded-host confirmation accepts for one is accepted for the other.
 */
export function recordedHostRecord(installation: FleetInstallation | undefined, hostName: string): AttemptRunnerRecord {
  const spec = installation !== undefined && installation.schemaVersion === 2 ? installation.hosts?.[hostName] : undefined;
  const alias = spec?.transport === 'ssh' ? (spec.sshAlias?.trim() ?? '') : '';
  const kind = spec?.runner?.kind ?? 'opencode';
  return {
    kind,
    remotePort: kind === 'agy' ? null : (spec?.runner?.port ?? null),
    host: alias === '' ? null : alias,
    hostName,
    agent: null,
    model: null,
    variant: null,
  };
}

/**
 * The executors of the installation's lane-runner hosts, the hosts a gate job can run on. A host that does not
 * resolve is left out (the sweep then simply has no listing from it); the live set is global, so a host that
 * lists nothing never removes anything.
 */
export function gateHostExecutors(
  installation: FleetInstallation | undefined,
  resolve: ComposeConductorInput['executorForRecordedHost'],
): readonly CommandExecutorPort[] {
  const out: CommandExecutorPort[] = [];
  for (const [name, spec] of Object.entries(installation?.hosts ?? {})) {
    if (spec.roles !== undefined && !spec.roles.includes('lane-runner')) continue;
    if (spec.runner?.kind === 'agy') continue;
    const resolved = resolve(recordedHostRecord(installation, name));
    if (resolved.ok && !out.includes(resolved.executor)) out.push(resolved.executor);
  }
  return out;
}
