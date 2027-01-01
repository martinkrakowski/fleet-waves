import { AsyncLocalStorage } from "node:async_hooks";
import { constants, promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { types } from "node:util";
import {
  AcceptanceAssessmentAdapter,
  AcceptanceEvidenceAdapter,
  ActionAuthorizationAdapter,
  AgySessionEventAdapter,
  AllowedSeatAdapter,
  AttemptArtifactAdapter,
  AttemptRepositoryAdapter,
  AttemptReviewLocator,
  BriefAuthoringAdapter,
  BriefKnowledgeAdapter,
  BriefReadRepositoryAdapter,
  DeclarationRepositoryAdapter,
  ExecutionJournalAdapter,
  ExecutionObservationAdapter,
  LanePlanRepositoryAdapter,
  LaneStreamTailAdapter,
  LaneUsageLogFileAdapter,
  MergeRecordRepositoryAdapter,
  ExecutionRunnerAdapter,
  InMemoryReaperFindingRepositoryAdapter,
  ReaperFindingRepositoryAdapter,
  ForgeActionAdapter,
  ForgeObservationRepositoryAdapter,
  OpencodeApiUsageAdapter,
  OpencodeSessionEventAdapter,
  ConductorHaltAdapter,
  ConductorDriverLeaseAdapter,
  ConductorPassTraceAdapter,
  KillallHaltMarkerAdapter,
  KillallStopAgentUnavailableAdapter,
  KillallTrainPauseAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LaneDiffCheckAdapter,
  LocalExecutor,
  OwnerDecisionAdapter,
  AttemptOwnerDecisionAdapter,
  OwnerItemsReadAdapter,
  ProjectProbeAdapter,
  ProjectProbeRecordAdapter,
  ProjectProfileReadAdapter,
  RunnerForAttemptAdapter,
  SeatCatalogAdapter,
  SeatHealthStoreAdapter,
  SeatObservationRepositoryAdapter,
  SeatTicketRepositoryAdapter,
  SpendLedgerFileAdapter,
  WorkOrderRepositoryAdapter,
  WorkspaceAdapter,
  ExecutorForHost,
  executorForInstallationHost,
  FileOrchestratorTickJournalAdapter,
  resolveExecutionRunnerHost,
  resolveInstallationForgeMode,
  resolveRoleExecutors,
  resolveRunnerCapabilityProfile,
  sha256HexDigest,
  usageRouteForAttempt,
  laneClonePathFromProfile,
  type AcceptanceAssessmentDelegate,
  type AcceptanceEvidenceDelegate,
  type CancelPreparedAttemptRequest,
  type ActionAuthorizationDelegate,
  type BriefKnowledgeDelegate,
  type ExecutionObservationDelegate,
  type ExecutionRunnerHost,
  type ForgeActionDelegate,
  type LaneStreamTailPort,
  type ChangeSignalPort,
  type OwnerDecisionDelegate,
  type AttemptOwnerDecisionDelegate,
  type AttemptRecord,
  type LaneSessionEventPort,
  type CommandExecutorPort,
  type OwnerItemsReadDelegate,
  type ConductorHaltPort,
  type RequestLaneRunStopPort,
  type StopAttemptRequest,
  AuthorityEventJournalAdapter,
  AUTHORITY_ACTOR_PATTERN,
  authorityEventForStop,
  inspectRecordListBytes,
  killallStopReportConfirmed,
  parseKillallHaltMarkerStateRecord,
  parseKillallTrainPauseStateRecord,
  readBoundedDenseArray,
  readKillallStopReportRecord,
  type AuthorityEventSinkPort,
  type ConductorHaltRecord,
  type KillallHaltMarkerPort,
  type KillallMarkerState,
  type KillallStopAgentPort,
  type KillallStopAgentResult,
  type KillallStopReportRecord,
  type KillallTrainPausePort,
  type KillallTrainPauseStoreRecord,
  worktreeHostNameOf,
} from "@fleet/work-execution";
import type {
  LaneRunJournalStateSummary,
  ReadBoardLaneRequest,
  ReadBoardLaneResult,
  ReadFeatureProgressDependencies,
  ReadFeatureProgressRequest,
  ReadFeatureProgressResult,
  ReadWorkBoardRequest,
  ReadWorkBoardResult,
} from "@fleet/work-execution";
import type { ListProjectProfilesPort } from "@fleet/operator-coordination";
import { isSameModelFamily, underlyingModelFamily } from "@fleet/evidence-and-acceptance";
import {
  requireValidInstallationModel,
  resolveLiveTailContent,
  resolveSeatsPolicy,
  type FleetInstallation,
  type FleetInstallationModel,
} from "@fleet/installation";
import {
  CancelPreparedAttemptUseCase,
  CollectAttemptArtifactsUseCase,
  DispatchAttemptUseCase,
  freeSeatBarResolver,
  seatBarResolver,
  ExecuteAuthorizedForgeActionUseCase,
  InspectAttemptUseCase,
  InspectWorkOrderUseCase,
  LaneRunBoardReads,
  ListLaneRunsUseCase,
  ListAttemptsUseCase,
  ListAttemptJournalUseCase,
  ListConductorPassesUseCase,
  ListReaperFindingsUseCase,
  ListUnregisteredProjectsUseCase,
  ListWorkOrdersUseCase,
  PrepareBriefPackageUseCase,
  PrepareFixAttemptUseCase,
  PreparePullRequestFeedbackFixUseCase,
  PreviewSeatSelectionUseCase,
  ReadBoardLaneUseCase,
  ReadFeatureProgressUseCase,
  ReadOrchestratorTicksUseCase,
  ReadOwnerTodoUseCase,
  ReadReaperSummaryUseCase,
  ReadWorkBoardUseCase,
  ReadSeatAssignmentsUseCase,
  ReadSeatCatalogUseCase,
  RecordSeatObservationUseCase,
  ProbeProjectUseCase,
  ReconcileAttemptUseCase,
  RegisterWorkOrderUseCase,
  RequestAttemptAcceptanceUseCase,
  RequestLaneRunStopUseCase,
  ReserveExecutionCapacityUseCase,
  StopAttemptUseCase,
  WatchLaneRunUseCase,
  resolveImplementerSeat,
  flagAuditGap,
  withStopAuthorityEvents,
  type ImplementerSeatResolution,
  type ReadBoardLaneDependencies,
  type ReadWorkBoardDependencies,
  type StopAuthorityEventContext,
} from "@fleet/work-execution/use-cases";
import { ProbeLimiter } from "./probe-limiter";
import { composeSessionEvents } from "../tail/session-events";
import { withPendingFixLimit } from "./pending-fix-guard";
import { composePullRequestFeedbackFix } from "./pr-feedback-fix";
import { withRunActiveRefusal, type GuardedCancelPreparedResult } from "./cancel-prepared-guard";
import { withRunOwnedStopRefusal, type GuardedStopAttemptResult } from "./stop-attempt-guard";
import { newUlid } from "./ulid";

/**
 * Reads the seat an attempt was actually implemented on. Absent on a
 * composition that never bound one; a boundary that needs the seat then
 * refuses rather than accepting a caller-supplied model.
 */
export type AttemptImplementerSeatResolver = (
  attemptId: string,
) => Promise<ImplementerSeatResolution>;

/** Why a completed halt could not confirm that every lane stopped. */
export type KillallUnconfirmedReason =
  | "unavailable"
  | "timeout"
  | "transport-error"
  | "report-unreadable"
  | "halted-at-mismatch"
  | "not-confirmed";

/** The completed halt answer carried by POST /v1/killall. */
export interface KillallHaltResult {
  readonly marker: KillallMarkerState;
  readonly train: KillallTrainPauseStoreRecord;
  readonly report: KillallStopReportRecord | null;
  readonly confirmed: boolean;
  readonly unconfirmedReason: KillallUnconfirmedReason | null;
  /** Present only when the authority event could not be recorded. */
  readonly auditGap?: true;
}

/** The halt boundary exposed by the API composition. */
export interface KillallHalt {
  /** `actor` is the verified caller; an unusable one records `web-api`. */
  halt(actor?: string): Promise<KillallHaltResult>;
}

export interface WorkComposition {
  /** The parsed installation the composition was configured with, if any. */
  readonly installation?: FleetInstallation;
  /**
   * The installation's selected lane-runner host (v2 mode); undefined for
   * a v1 or absent installation, which keeps the adapter in legacy mode.
   */
  readonly runnerHost?: ExecutionRunnerHost;
  registerWorkOrder: RegisterWorkOrderUseCase;
  inspectWorkOrder: InspectWorkOrderUseCase;
  inspectAttempt: InspectAttemptUseCase;
  /**
   * The executor of the host that recorded an attempt, for the read-only diff
   * facts read; null when that host is not configured. Absent on a composition
   * that never bound lane hosts.
   */
  attemptExecutorFor?: (attempt: AttemptRecord) => CommandExecutorPort | null;
  listAttempts: ListAttemptsUseCase;
  // GET /v1/work-orders: the read-only list over a read-only repository
  listWorkOrders: ListWorkOrdersUseCase;
  // GET /v1/runs: the read-only conductor schedule (A-R-1)
  listLaneRuns: ListLaneRunsUseCase;
  // GET /v1/runs*: the read-only board, detail and keyed journal reads (A-R)
  laneRunReads: LaneRunBoardReads;
  // GET /v1/runs/:id/watch: the bounded, redacted lane-output stream read
  watchLaneRun: Pick<WatchLaneRunUseCase, "watchLaneRun" | "execute">;
  // GET /v1/runs/passes: the recorded conductor pass traces (VZ6)
  listConductorPasses: ListConductorPassesUseCase;
  // GET /v1/reaper/findings: the bounded list of open findings and its summary
  listReaperFindings: ListReaperFindingsUseCase;
  readReaperSummary: ReadReaperSummaryUseCase;
  listAttemptJournal: ListAttemptJournalUseCase;
  // GET /v1/attempts/:id/tail: session events; without it only the journal is streamed
  laneSessionEvents?: LaneSessionEventPort;
  probeProject: ProbeProjectUseCase;
  /**
   * Throttles HTTP probe requests: one in-flight probe per project and a
   * small global cap. Owned by this composition root, not the route.
   */
  probeLimiter: ProbeLimiter;
  listUnregisteredProjects: ListUnregisteredProjectsUseCase;
  prepareBriefPackage: PrepareBriefPackageUseCase;
  reserveExecutionCapacity: ReserveExecutionCapacityUseCase;
  dispatchAttempt: DispatchAttemptUseCase;
  reconcileAttempt: ReconcileAttemptUseCase;
  stopAttempt: {
    stopAttempt(request: StopAttemptRequest): Promise<GuardedStopAttemptResult>;
    execute(input?: unknown): Promise<GuardedStopAttemptResult>;
  };
  // POST /v1/runs/halt: the durable conductor halt marker write (A-C)
  setConductorHalt: Pick<ConductorHaltPort, "set">;
  /** POST /v1/killall: the durable marker, train pause, stop agent and report. */
  killall: KillallHalt;
  /**
   * Throttles killall requests independently of the four shared run-control
   * slots, so a halt never waits behind another run-control action.
   */
  killallLimiter: ProbeLimiter;
  // POST /v1/runs/:id/stop: the keyed run-journal stop intent write (A-C)
  requestLaneRunStop: RequestLaneRunStopPort;
  /**
   * Throttles HTTP run-control actions (halt, stop): one in-flight action per
   * run id (or the shared halt key) and a small global cap. Owned by this
   * composition root, not the route.
   */
  runControlLimiter: ProbeLimiter;
  collectAttemptArtifacts: CollectAttemptArtifactsUseCase;
  prepareFixAttempt: Pick<PrepareFixAttemptUseCase, "execute">;
  requestAttemptAcceptance: RequestAttemptAcceptanceUseCase;
  /**
   * Throttles HTTP attempt actions (stop, reconcile, fix): one in-flight
   * action per attempt id and a small global cap. Owned by this composition
   * root, not the route.
   */
  attemptLimiter: ProbeLimiter;
  /**
   * Throttles HTTP cancel-prepared actions: one in-flight cancel per attempt
   * id and a small global cap. A cancel is a pure record write, so it is kept
   * apart from attemptLimiter (stop, reconcile, fix) and never waits behind a
   * probe. Owned by this composition root, not the route.
   */
  cancelPreparedLimiter: ProbeLimiter;
  cancelPreparedAttempt: {
    cancelPreparedAttempt(
      request: CancelPreparedAttemptRequest,
    ): Promise<GuardedCancelPreparedResult>;
  };
  executeAuthorizedForgeAction: ExecuteAuthorizedForgeActionUseCase;
  /** CO24c: the PR-feedback fix round, bound to the repository the forge path acts on. */
  preparePullRequestFeedbackFix: PreparePullRequestFeedbackFixUseCase;
  /** The attempt's recorded implementer seat; never an operator value. */
  readonly resolveAttemptImplementerSeat?: AttemptImplementerSeatResolver;
  // GET /v1/todo: the owner's to-do read model (TD4)
  readOwnerTodo: ReadOwnerTodoUseCase;
  // GET /v1/seats: the read-only seat catalogue, plan and rotation policy
  readSeatCatalog: Pick<ReadSeatCatalogUseCase, "execute">;
  // GET /v1/seats/next: the advisory seat preview; reads, never takes a ticket
  previewSeatSelection: Pick<PreviewSeatSelectionUseCase, "execute">;
  // POST /v1/seats/observations: the cooling-observation write (SR6); unwired without a durable state dir
  recordSeatObservation: Pick<RecordSeatObservationUseCase, "execute">;
  // GET /v1/work-orders/:id/seats: the read-only seat assignments; never raises attention
  readSeatAssignments: Pick<ReadSeatAssignmentsUseCase, "execute">;
  // GET /v1/orchestrator/ticks: the read-only tick journal view; absent without a durable journal
  readOrchestratorTicks: Pick<ReadOrchestratorTicksUseCase, "execute">;
  /** The lane-plan store the merge path writes; exposed for the change-feed wiring. */
  readonly lanePlanRepo: LanePlanRepositoryAdapter;
  /** The merge-record store the merge path writes; exposed for the change-feed wiring. */
  readonly mergeRecordRepo: MergeRecordRepositoryAdapter;
  /** The composed read-only board; no route reads it yet. */
  readonly readWorkBoard: ReadWorkBoardUseCase;
  /** GET /v1/board/lane: the read-only single-lane waits-for view. */
  readonly readBoardLane: ReadBoardLaneUseCase;
  /** GET /v1/progress: the read-only feature-progress view. */
  readonly readFeatureProgress: ReadFeatureProgressUseCase;
  /** The read-only lane-plan instance the board reads; exposed for later reads. */
  readonly lanePlanReadOnlyRepo: LanePlanRepositoryAdapter;
}

export interface WorkCompositionOptions {
  readonly stateDir?: string;
  /** Root directory holding the append-only lane watch streams. */
  readonly watchLogRootDir?: string;
  /** Emitter for post-save change signals; the API runtime wires the change feed. */
  readonly changeSignal?: ChangeSignalPort;
  readonly installation?: FleetInstallation;
  /** Live runner subprocess configuration; environment is the fallback. */
  readonly runnerAgent?: string;
  readonly runnerModel?: string;
  readonly runnerVariant?: string;
  readonly runnerRemotePort?: number;
  readonly ocmRunBin?: string;
  readonly runnerRemoteHost?: string;
  /** SSH host alias holding the worktree when it is not on this host. */
  readonly worktreeSshHost?: string;
  /**
   * The stop-agent port used by POST /v1/killall. The runtime supplies none
   * until the live stop agent exists; tests can inject a fake.
   */
  readonly killallStopAgent?: KillallStopAgentPort;
  /** Waits this long for the stop agent, then answers as a timeout. For tests. */
  readonly killallStopAgentTimeoutMs?: number;
}

export interface ResolvedWorkRunnerSettings {
  readonly worktreeSshHost?: string;
  readonly runnerAgent?: string;
  readonly runnerModel?: string;
  readonly runnerVariant?: string;
  readonly runnerRemotePort?: number;
  readonly ocmRunBin?: string;
  readonly runnerRemoteHost?: string;
}

/**
 * Resolves runner and worktree host configuration.
 * Resolution precedence: options.<x> ?? installation.<x> ?? <env read>.
 *
 * A v2 installation's own hosts section is the only routing source (plan
 * section 3, "Runtime reads the selected host, never the environment"): the
 * environment variables that redirect a legacy run (`OCM_REMOTE_PORT`,
 * `OCM_HOST`, `FLEET_WORKTREE_SSH_HOST`, `FLEET_RUNNER_*`) are ignored, the
 * `worktreeSshHost` override is dropped, and only the ocm-run binary path
 * (`FLEET_OCM_RUN_BIN`) stays environmental. The selected lane-runner host is
 * passed to the runner adapter separately through `resolveExecutionRunnerHost`.
 * A v1 or absent installation keeps today's behaviour byte-for-byte.
 */
export function resolveWorkRunnerSettings(
  options?: WorkCompositionOptions,
  installation?: FleetInstallation,
  env: Record<string, string | undefined> = process.env,
): ResolvedWorkRunnerSettings {
  const inst = options?.installation ?? installation;
  if (inst?.schemaVersion === 2) {
    return {
      ocmRunBin:
        options?.ocmRunBin ??
        inst?.runner?.ocmRunBin ??
        (env.FLEET_OCM_RUN_BIN?.trim() || undefined),
    };
  }
  const parsedPort = env.OCM_REMOTE_PORT ? Number(env.OCM_REMOTE_PORT) : Number.NaN;
  return {
    worktreeSshHost:
      options?.worktreeSshHost ??
      inst?.worktree?.sshHost ??
      (env.FLEET_WORKTREE_SSH_HOST?.trim() || undefined),
    runnerAgent:
      options?.runnerAgent ??
      inst?.runner?.agent ??
      (env.FLEET_RUNNER_AGENT?.trim() || undefined),
    runnerModel:
      options?.runnerModel ??
      inst?.runner?.model ??
      (env.FLEET_RUNNER_MODEL?.trim() || undefined),
    runnerVariant:
      options?.runnerVariant ??
      inst?.runner?.variant ??
      (env.FLEET_RUNNER_VARIANT?.trim() || undefined),
    runnerRemotePort:
      options?.runnerRemotePort ??
      inst?.runner?.remotePort ??
      (Number.isFinite(parsedPort) ? parsedPort : undefined),
    ocmRunBin:
      options?.ocmRunBin ??
      inst?.runner?.ocmRunBin ??
      (env.FLEET_OCM_RUN_BIN?.trim() || undefined),
    runnerRemoteHost:
      options?.runnerRemoteHost ??
      inst?.runner?.host ??
      (env.OCM_HOST?.trim() || undefined),
  };
}

/**
 * Delegates for the cross-context adapters; the API runtime binds the real
 * supplier use cases, standalone configuration leaves the adapters refusing
 * until `configureFleetApiRuntime` wires them.
 */
export interface WorkCrossContextDelegates {
  readonly acceptance?: AcceptanceAssessmentDelegate;
  readonly acceptanceEvidence?: AcceptanceEvidenceDelegate;
  readonly ownerDecision?: OwnerDecisionDelegate;
  readonly attemptOwnerDecision?: AttemptOwnerDecisionDelegate;
  readonly briefKnowledge?: BriefKnowledgeDelegate;
  readonly authorization?: ActionAuthorizationDelegate;
  readonly observation?: ExecutionObservationDelegate;
  readonly forge?: ForgeActionDelegate;
  /** Accepted-receipt id per head; a merge without a receipt is refused. */
  readonly acceptedReceiptByHead?: Readonly<Record<string, string>>;
  /**
   * Cross-context project-profile read and probe-record delegates: the API
   * runtime binds the operator-coordination inspect/record use cases. Without
   * them the probe and the work-order guard refuse.
   */
  readonly projectProfile?: {
    readonly inspect: (req: { projectId: string }) => Promise<unknown>;
    readonly record: (req: unknown) => Promise<unknown>;
    /** The board's active profile list; optional, the read-only list. */
    readonly list?: ListProjectProfilesPort['listProjectProfiles'];
  };
  /**
   * The supplier-side owner item and question reads the to-do read model
   * delegates to; the API runtime binds the operator use cases.
   */
  readonly ownerItemsRead?: OwnerItemsReadDelegate;
}

let current: WorkComposition | null = null;
let configured: WorkComposition | null = null;

/**
 * FC12B fix round 2: wraps a stop use case with the authority event emission
 * and flattens the audited outcome back to the plain port surface the routes
 * and the run-owned guard consume (the guard's entries call `execute`, which
 * here reaches the audited wrapper's `stopAttempt`, so both entrypoints audit
 * exactly once). The audited `auditGap` flag is not representable on that
 * surface: the stop's own record stays authoritative, and a same-key retry
 * re-emits the identical event id to the idempotent sink.
 */
function auditedStopAttemptUseCase(
  useCase: StopAttemptUseCase,
  sink: AuthorityEventSinkPort | null | undefined,
  context: StopAuthorityEventContext,
): Pick<StopAttemptUseCase, "execute" | "stopAttempt"> {
  const audited = withStopAuthorityEvents(useCase, sink, context);
  return {
    execute: async (input?: unknown) =>
      flagAuditGap(await audited.stopAttempt(input as StopAttemptRequest)),
    stopAttempt: async (request: StopAttemptRequest) =>
      flagAuditGap(await audited.stopAttempt(request)),
  };
}

/** The run-stop twin of {@link auditedStopAttemptUseCase}. */
function auditedRequestLaneRunStopUseCase(
  useCase: RequestLaneRunStopUseCase,
  sink: AuthorityEventSinkPort | null | undefined,
  context: StopAuthorityEventContext,
): RequestLaneRunStopPort {
  const audited = withStopAuthorityEvents(useCase, sink, context);
  return {
    requestLaneRunStop: async (request) =>
      flagAuditGap(await audited.requestLaneRunStop(request)),
  };
}

/** The actor the API's stop boundary records in the authority trail. */
const API_STOP_AUTHORITY_CONTEXT: StopAuthorityEventContext = {
  actor: "web-api",
  organizationId: null,
};

/** The fixed store failures the killall route may name. */
export type KillallStoreFailureReason =
  | "killall-marker-unavailable"
  | "killall-pause-unavailable";

/**
 * A named killall store failure. Its message is the fixed reason, never the
 * underlying filesystem or adapter message.
 */
export class KillallStoreError extends Error {
  constructor(readonly reason: KillallStoreFailureReason) {
    super(reason);
    this.name = "KillallStoreError";
  }
}

/** Writes the marker first and turns every storage failure into a named refusal. */
async function writeKillallHaltMarker(
  marker: KillallHaltMarkerPort,
): Promise<ConductorHaltRecord> {
  try {
    const result = await marker.set({ halted: true, nowIso: new Date().toISOString() });
    if (result.outcome === "refused") {
      throw new KillallStoreError("killall-marker-unavailable");
    }
    return result.record;
  } catch (error: unknown) {
    if (error instanceof KillallStoreError) {
      throw error;
    }
    throw new KillallStoreError("killall-marker-unavailable");
  }
}

/** Writes the train pause after the marker and names every storage failure. */
async function writeKillallTrainPause(
  trainPause: KillallTrainPausePort,
): Promise<KillallTrainPauseStoreRecord> {
  try {
    const result = await trainPause.set({ paused: true, nowIso: new Date().toISOString() });
    if (result.outcome === "refused") {
      throw new KillallStoreError("killall-pause-unavailable");
    }
    return result.record;
  } catch (error: unknown) {
    if (error instanceof KillallStoreError) {
      throw error;
    }
    throw new KillallStoreError("killall-pause-unavailable");
  }
}

const KILLALL_MARKER_FILE = "killall-halt.json";
const KILLALL_TRAIN_PAUSE_FILE = "killall-train-pause.json";
/** Both files hold one record of three short fields; anything longer is foreign. */
const KILLALL_RECORD_MAX_BYTES = 4096;

interface OpenKillallRecordFile {
  readonly device: bigint;
  readonly inode: bigint;
  readonly bytes: Buffer;
  close(): Promise<void>;
}

/** Opens one record file and reads it; null when it is absent, foreign or unreadable. */
async function openKillallRecordFile(path: string): Promise<OpenKillallRecordFile | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const opened = handle;
    const close = (): Promise<void> => opened.close().catch(() => undefined);
    const stat = await opened.stat({ bigint: true });
    const buffer = Buffer.alloc(KILLALL_RECORD_MAX_BYTES + 1);
    const { bytesRead } = await opened.read(buffer, 0, buffer.length, 0);
    if (!stat.isFile() || bytesRead > KILLALL_RECORD_MAX_BYTES) {
      await close();
      return null;
    }
    return {
      device: stat.dev,
      inode: stat.ino,
      bytes: buffer.subarray(0, bytesRead),
      close,
    };
  } catch {
    await handle?.close().catch(() => undefined);
    return null;
  }
}

/** One stored record, held open so that it stays recognisable across a long call. */
interface HeldKillallRecord {
  /** True only while the path still names the held file with the same bytes. */
  stillStored(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Holds the file that stores a record. The record carries nothing but a time,
 * so two writes in the same millisecond are equal in content. Every write
 * renames a new file over the path, though, and the inode of an open file is
 * never reused: the held file itself therefore identifies exactly one write.
 * Null when the file does not hold the expected record.
 */
async function holdKillallRecord<T>(
  path: string,
  parseRecord: (raw: unknown) => T | undefined,
  isExpected: (record: T) => boolean,
): Promise<HeldKillallRecord | null> {
  const held = await openKillallRecordFile(path);
  if (held === null) {
    return null;
  }
  const inspection = inspectRecordListBytes(held.bytes, parseRecord);
  const record = inspection.status === "ok" ? inspection.records.at(-1) : undefined;
  if (record === undefined || !isExpected(record)) {
    await held.close();
    return null;
  }
  return {
    stillStored: async () => {
      const current = await openKillallRecordFile(path);
      if (current === null) {
        return false;
      }
      await current.close();
      return (
        current.device === held.device &&
        current.inode === held.inode &&
        current.bytes.equals(held.bytes)
      );
    },
    release: () => held.close(),
  };
}

/**
 * Holds the halt marker and the train pause this request is about to report on.
 * Taken before the stop agent is asked; a halt or pause that was lifted or set
 * again since then is no longer the one the agent's report speaks about.
 */
async function holdKillallState(
  stateDir: string,
  marker: ConductorHaltRecord,
  train: KillallTrainPauseStoreRecord,
): Promise<HeldKillallRecord> {
  const heldMarker = await holdKillallRecord(
    join(stateDir, KILLALL_MARKER_FILE),
    parseKillallHaltMarkerStateRecord,
    (record) => record.halted && record.changedAtIso === marker.changedAtIso,
  );
  const heldTrain = await holdKillallRecord(
    join(stateDir, KILLALL_TRAIN_PAUSE_FILE),
    parseKillallTrainPauseStateRecord,
    (record) => record.paused && record.requestedAtIso === train.requestedAtIso,
  );
  return {
    stillStored: async () =>
      heldMarker !== null &&
      heldTrain !== null &&
      (await heldMarker.stillStored()) &&
      (await heldTrain.stillStored()),
    release: async () => {
      await heldMarker?.release();
      await heldTrain?.release();
    },
  };
}

/**
 * Records the stop authority event after the marker is set. A refused or
 * thrown audit write never stops the halt; it reports an audit gap instead.
 * The actor is the verified caller when it matches the authority actor shape;
 * every unusable one falls back to the fixed `web-api`.
 */
async function recordKillallAuthorityEvent(
  sink: AuthorityEventSinkPort,
  haltedAtIso: string,
  actor: string | undefined,
): Promise<boolean> {
  const eventActor =
    typeof actor === "string" && AUTHORITY_ACTOR_PATTERN.test(actor)
      ? actor
      : API_STOP_AUTHORITY_CONTEXT.actor;
  try {
    const mapped = authorityEventForStop({
      eventId: `stop-killall/${haltedAtIso}`,
      actor: eventActor,
      organizationId: API_STOP_AUTHORITY_CONTEXT.organizationId,
      atIso: haltedAtIso,
    });
    if (!mapped.ok) {
      return true;
    }
    const recorded = await sink.record(mapped.event);
    return recorded.outcome === "refused";
  } catch {
    return true;
  }
}

/** The command's own unconfirmed report when the stop agent did not answer. */
function unconfirmedKillallReport(haltedAtIso: string): KillallStopReportRecord {
  return {
    version: 1,
    haltedAtIso,
    marker: "halted",
    cleanSweeps: 0,
    lanes: [],
    train: { paused: true, acknowledged: false, unconfirmedReason: "sweep-unreachable" },
  };
}

export const KILLALL_REPORT_MAX_LANES = 512;
export const KILLALL_REPORT_MAX_SESSION_RESULTS = 512;
export const KILLALL_REPORT_MAX_SESSION_RESULTS_TOTAL = 4096;

/**
 * A lane identifier is an opaque plain name: a letter or a digit first, then
 * letters, digits, `.`, `_` and `-`, at most 256 characters, and never `..`.
 */
const KILLALL_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

function isPlainKillallIdentifier(value: unknown): boolean {
  if (typeof value !== "string" || !KILLALL_IDENTIFIER_PATTERN.test(value)) {
    return false;
  }
  return !value.includes("..");
}

/**
 * Bounds the stop report's collections before validation walks them. The
 * report comes from the stop agent as an in-process value, not as bounded
 * request bytes, so its lane and session arrays are capped by descriptor
 * reads: an oversized or malformed collection reads as an unreadable report.
 */
function killallReportCollectionsWithinLimits(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  try {
    const lanes = readBoundedDenseArray(
      Object.getOwnPropertyDescriptor(payload, "lanes")?.value,
      KILLALL_REPORT_MAX_LANES,
    );
    if (lanes === null) {
      return false;
    }
    let totalSessionResults = 0;
    for (const lane of lanes.array) {
      if (typeof lane !== "object" || lane === null) {
        return false;
      }
      if (
        !isPlainKillallIdentifier(Object.getOwnPropertyDescriptor(lane, "projectId")?.value) ||
        !isPlainKillallIdentifier(Object.getOwnPropertyDescriptor(lane, "laneId")?.value)
      ) {
        return false;
      }
      const sessionResults = readBoundedDenseArray(
        Object.getOwnPropertyDescriptor(lane, "sessionResults")?.value,
        KILLALL_REPORT_MAX_SESSION_RESULTS,
      );
      if (sessionResults === null) {
        return false;
      }
      totalSessionResults += sessionResults.length;
      if (totalSessionResults > KILLALL_REPORT_MAX_SESSION_RESULTS_TOTAL) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** How long the halt waits for the stop agent before answering as a timeout. */
const KILLALL_STOP_AGENT_TIMEOUT_MS = 60_000;

/**
 * Calls the stop agent against a deadline. A thrown call is a transport
 * error; after the deadline the answer is a timeout, and the abandoned
 * call's late answer is ignored and its late rejection caught here, so it
 * never becomes an unhandled rejection. Asking again is safe.
 */
async function callKillallStopAgent(
  stopAgent: KillallStopAgentPort,
  haltedAtIso: string,
  timeoutMs: number,
): Promise<KillallStopAgentResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<KillallStopAgentResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), timeoutMs);
  });
  let call: Promise<KillallStopAgentResult>;
  try {
    call = Promise.resolve(stopAgent.stop({ haltedAtIso })).then(
      (result): KillallStopAgentResult => result,
      (): KillallStopAgentResult => ({ ok: false, reason: "transport-error" }),
    );
  } catch {
    call = Promise.resolve({ ok: false, reason: "transport-error" });
  }
  try {
    return await Promise.race([call, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface KillallHaltDependencies {
  readonly stateDir: string;
  readonly stopAgent: KillallStopAgentPort;
  readonly auditSink: AuthorityEventSinkPort;
  readonly stopAgentTimeoutMs: number;
}

type KillallReportOutcome = Pick<
  KillallHaltResult,
  "marker" | "report" | "confirmed" | "unconfirmedReason"
>;

/**
 * Reads the agent's answer; only a confirming report asks whether the halt
 * still stands. Every answer carries the marker as it is stored after the
 * call, read through a read-only adapter so a damaged file is never moved.
 * Confirmation needs the marker `halted` as well.
 */
async function killallReportOutcome(
  agent: KillallStopAgentResult,
  haltedAtIso: string,
  readStoredMarker: () => Promise<KillallMarkerState>,
  haltStillStands: () => Promise<boolean>,
): Promise<KillallReportOutcome> {
  if (!agent.ok) {
    return {
      marker: await readStoredMarker(),
      report: unconfirmedKillallReport(haltedAtIso),
      confirmed: false,
      unconfirmedReason: agent.reason,
    };
  }
  const read = killallReportCollectionsWithinLimits(agent.payload)
    ? readKillallStopReportRecord(agent.payload)
    : { ok: false as const, error: "KillallStopReport collections exceed limits" };
  if (!read.ok) {
    return {
      marker: await readStoredMarker(),
      report: null,
      confirmed: false,
      unconfirmedReason: "report-unreadable",
    };
  }
  const report = read.record;
  if (report.haltedAtIso !== haltedAtIso) {
    return {
      marker: await readStoredMarker(),
      report,
      confirmed: false,
      unconfirmedReason: "halted-at-mismatch",
    };
  }
  if (!killallStopReportConfirmed(report, haltedAtIso)) {
    return {
      marker: await readStoredMarker(),
      report,
      confirmed: false,
      unconfirmedReason: "not-confirmed",
    };
  }
  if (!(await haltStillStands())) {
    return {
      marker: await readStoredMarker(),
      report,
      confirmed: false,
      unconfirmedReason: "not-confirmed",
    };
  }
  const marker = await readStoredMarker();
  // The marker read and the held-record check are separate reads. Check the
  // held identity again after the marker read: a lift and re-halt between the
  // two reads names another halt and cannot confirm this report.
  if (marker !== "halted" || !(await haltStillStands())) {
    return { marker, report, confirmed: false, unconfirmedReason: "not-confirmed" };
  }
  return { marker, report, confirmed: true, unconfirmedReason: null };
}

/**
 * The API killall flow: marker, train pause, stop agent, then the validated
 * report. The marker time names the halt to the stop agent and is the audit
 * event's idempotency key, so a repeated request keeps the first halt time.
 * The answer confirms only the very halt that was stored when the agent was
 * asked.
 */
function createKillallHalt(deps: KillallHaltDependencies): KillallHalt {
  const marker = new KillallHaltMarkerAdapter({
    stateDir: deps.stateDir,
    fileName: KILLALL_MARKER_FILE,
  });
  // Read-only: the state read never quarantines a damaged marker file.
  const markerRead = new KillallHaltMarkerAdapter({
    stateDir: deps.stateDir,
    fileName: KILLALL_MARKER_FILE,
    readOnly: true,
  });
  const trainPause = new KillallTrainPauseAdapter({
    stateDir: deps.stateDir,
    fileName: KILLALL_TRAIN_PAUSE_FILE,
  });
  const readStoredMarker = async (): Promise<KillallMarkerState> => {
    try {
      return (await markerRead.read()).state;
    } catch {
      return "unreadable";
    }
  };
  return {
    halt: async (actor?: string): Promise<KillallHaltResult> => {
      const markerRecord = await writeKillallHaltMarker(marker);
      const haltedAtIso = markerRecord.changedAtIso;
      const auditGap = await recordKillallAuthorityEvent(
        deps.auditSink,
        haltedAtIso,
        actor,
      );
      const train = await writeKillallTrainPause(trainPause);
      const held = await holdKillallState(deps.stateDir, markerRecord, train);
      try {
        const agent = await callKillallStopAgent(
          deps.stopAgent,
          haltedAtIso,
          deps.stopAgentTimeoutMs,
        );
        const outcome = await killallReportOutcome(
          agent,
          haltedAtIso,
          readStoredMarker,
          held.stillStored,
        );
        return {
          ...outcome,
          train,
          ...(auditGap ? { auditGap: true } : {}),
        };
      } finally {
        await held.release();
      }
    },
  };
}

/** The in-memory composition has no durable killall state and must refuse. */
function unavailableKillallHalt(): KillallHalt {
  return {
    halt: (_actor?: string) => Promise.reject(new Error("Not implemented: KillallHalt")),
  };
}

/**
 * One board pass's run-journal map. The board reads the journal once per
 * pass, so the map belongs to the pass that read it: two concurrent passes
 * that shared one map would overwrite it between the per-run awaits, and the
 * first pass would then read the second pass's run states (or none at all,
 * which marks its runs unavailable). The map therefore travels in the pass's
 * own async context.
 */
interface BoardPassScope {
  runStates: ReadonlyMap<string, LaneRunJournalStateSummary> | null;
}

/**
 * How long one board pass waits for its run-journal read. A store that never
 * answers must not hold the pass open: the read is given up and the runs
 * source reads as unavailable.
 */
export const BOARD_RUN_JOURNAL_READ_TIMEOUT_MS = 15_000;

/**
 * The read's own answer, or a rejection once it runs past the deadline. The
 * timer is always cleared, and the losing promise's later rejection is handled
 * by the race, so nothing is left dangling.
 *
 * The read is told whether the deadline has already passed (`isExpired`), so a
 * read that answers late can give up instead of doing more work for a pass
 * that has already failed closed.
 */
async function withJournalReadDeadline<T>(
  timeoutMs: number,
  read: (isExpired: () => boolean) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error("board run-journal read timed out"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([read(() => expired), deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * The board use case with its journal map scoped to one pass: every read runs
 * in its own async context, so concurrent reads never share a map and each
 * one projects the runs from the journal it read itself.
 */
class ScopedReadWorkBoardUseCase extends ReadWorkBoardUseCase {
  constructor(
    deps: ReadWorkBoardDependencies | undefined,
    private readonly scope: AsyncLocalStorage<BoardPassScope>,
  ) {
    super(deps);
  }

  override async readWorkBoard(request?: ReadWorkBoardRequest): Promise<ReadWorkBoardResult> {
    return this.scope.run({ runStates: null }, () => super.readWorkBoard(request));
  }
}

/**
 * The single-lane read with the same per-pass journal scope as the board: it
 * gathers the same facts in its own pass, so its run projections come from
 * the journal it read itself and never from a concurrent pass's map.
 */
class ScopedReadBoardLaneUseCase extends ReadBoardLaneUseCase {
  constructor(
    deps: ReadBoardLaneDependencies | undefined,
    private readonly scope: AsyncLocalStorage<BoardPassScope>,
  ) {
    super(deps);
  }

  override async readBoardLane(request?: ReadBoardLaneRequest): Promise<ReadBoardLaneResult> {
    return this.scope.run({ runStates: null }, () => super.readBoardLane(request));
  }
}

/**
 * The feature-progress read with the same per-pass journal scope as the board:
 * it shares the board's run-state resolver, so each read runs in its own pass.
 */
class ScopedReadFeatureProgressUseCase extends ReadFeatureProgressUseCase {
  constructor(
    deps: ReadFeatureProgressDependencies | undefined,
    private readonly scope: AsyncLocalStorage<BoardPassScope>,
  ) {
    super(deps);
  }

  override async readFeatureProgress(
    request: ReadFeatureProgressRequest,
  ): Promise<ReadFeatureProgressResult> {
    return this.scope.run({ runStates: null }, () => super.readFeatureProgress(request));
  }
}

function hostLaneLimitsOf(
  hosts: FleetInstallationModel["hosts"] | undefined,
): Readonly<Record<string, number | undefined>> | undefined {
  const limits: Record<string, number | undefined> = {};
  let count = 0;
  for (const [name, host] of Object.entries(hosts ?? {})) {
    if (host.runner === undefined) {
      continue;
    }
    limits[name] = host.runner.maxLanes;
    count += 1;
  }
  return count === 0 ? undefined : limits;
}

function unconfiguredWorkComposition(): WorkComposition {
  return {
    registerWorkOrder: new RegisterWorkOrderUseCase(),
    inspectWorkOrder: new InspectWorkOrderUseCase(),
    inspectAttempt: new InspectAttemptUseCase(),
    listAttempts: new ListAttemptsUseCase(),
    listWorkOrders: new ListWorkOrdersUseCase(),
    listLaneRuns: new ListLaneRunsUseCase(),
    laneRunReads: new LaneRunBoardReads(),
    watchLaneRun: new WatchLaneRunUseCase(),
    listConductorPasses: new ListConductorPassesUseCase(),
    listReaperFindings: new ListReaperFindingsUseCase(),
    readReaperSummary: new ReadReaperSummaryUseCase(),
    listAttemptJournal: new ListAttemptJournalUseCase(),
    probeProject: new ProbeProjectUseCase(),
    probeLimiter: new ProbeLimiter(),
    attemptLimiter: new ProbeLimiter(4),
    cancelPreparedLimiter: new ProbeLimiter(),
    cancelPreparedAttempt: new CancelPreparedAttemptUseCase(),
    listUnregisteredProjects: new ListUnregisteredProjectsUseCase(),
    prepareBriefPackage: new PrepareBriefPackageUseCase(),
    reserveExecutionCapacity: new ReserveExecutionCapacityUseCase(),
    dispatchAttempt: new DispatchAttemptUseCase(),
    reconcileAttempt: new ReconcileAttemptUseCase(),
    stopAttempt: auditedStopAttemptUseCase(new StopAttemptUseCase(), null, API_STOP_AUTHORITY_CONTEXT),
    // Unconfigured, the halt write throws Not implemented (501) and the stop
    // use case refuses every request with invalid-request: an API without a
    // runtime never reports a durable write.
    setConductorHalt: {
      set() {
        return Promise.reject(new Error("Not implemented: ConductorHaltPort"));
      },
    },
    killall: unavailableKillallHalt(),
    killallLimiter: new ProbeLimiter(1),
    requestLaneRunStop: new RequestLaneRunStopUseCase(),
    runControlLimiter: new ProbeLimiter(4),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase(),
    prepareFixAttempt: new PrepareFixAttemptUseCase(),
    requestAttemptAcceptance: new RequestAttemptAcceptanceUseCase(),
    executeAuthorizedForgeAction: new ExecuteAuthorizedForgeActionUseCase(),
    preparePullRequestFeedbackFix: new PreparePullRequestFeedbackFixUseCase(),
    // Unconfigured resolves no seat, and says so the same way the use cases
    // do: the HTTP boundary reports 501 instead of inventing a model.
    resolveAttemptImplementerSeat: async () => {
      throw new Error("Not implemented: AttemptImplementerSeatResolver");
    },
    readOwnerTodo: new ReadOwnerTodoUseCase(),
    readSeatCatalog: new ReadSeatCatalogUseCase(),
    previewSeatSelection: new PreviewSeatSelectionUseCase(),
    recordSeatObservation: {
      execute: async () => {
        throw new Error("Not implemented: RecordSeatObservationUseCase");
      },
    },
    readSeatAssignments: new ReadSeatAssignmentsUseCase(),
    readOrchestratorTicks: new ReadOrchestratorTicksUseCase({ journal: null, isProxy: types.isProxy }),
    lanePlanRepo: new LanePlanRepositoryAdapter(),
    mergeRecordRepo: new MergeRecordRepositoryAdapter(),
    readWorkBoard: new ReadWorkBoardUseCase(),
    readBoardLane: new ReadBoardLaneUseCase(),
    readFeatureProgress: new ReadFeatureProgressUseCase(),
    lanePlanReadOnlyRepo: new LanePlanRepositoryAdapter({ readOnly: true }),
  };
}

export function workComposition(): WorkComposition {
  if (configured) {
    return configured;
  }
  current ??= unconfiguredWorkComposition();
  return current;
}

function isWorkComposition(
  value: WorkComposition | WorkCompositionOptions,
): value is WorkComposition {
  return typeof value === "object" && "registerWorkOrder" in value;
}

export function configureWorkComposition(
  custom: WorkComposition | WorkCompositionOptions | null,
  crossContext?: WorkCrossContextDelegates,
): void {
  if (custom === null) {
    configured = null;
    current = null;
    return;
  }
  configured = isWorkComposition(custom)
    ? custom
    : createConfiguredWorkComposition(custom, crossContext);
  current = null;
}

export function createConfiguredWorkComposition(
  options?: WorkCompositionOptions,
  crossContext?: WorkCrossContextDelegates,
): WorkComposition {
  const stateDir = options?.stateDir;
  // A durable halt or stop write exists only when the runtime was given a
  // real state directory; in-memory state is disposable by definition.
  const hasDurableStateDir = typeof stateDir === "string" && stateDir.trim().length > 0;
  const configuredWatchRoot = options?.watchLogRootDir;
  const watchRoot =
    configuredWatchRoot !== undefined && configuredWatchRoot.trim().length > 0
      ? configuredWatchRoot
      : hasDurableStateDir
        ? join(stateDir as string, "watch-logs")
        : undefined;
  const streamTail: LaneStreamTailPort =
    watchRoot === undefined
      ? {
          tailLaneStream: async () => ({ outcome: "unavailable", reason: "unreadable" }),
        }
      : new LaneStreamTailAdapter({ rootDir: resolve(watchRoot) });

  const {
    worktreeSshHost,
    runnerRemotePort,
    ocmRunBin,
    runnerRemoteHost,
  } = resolveWorkRunnerSettings(options);

  // an invalid installation throws here, never runs
  const installationModel = options?.installation
    ? requireValidInstallationModel(options.installation)
    : undefined;
  const runnerProfile = resolveRunnerCapabilityProfile(installationModel?.hosts);
  const forgeMode = resolveInstallationForgeMode(options?.installation);
  const forgeSection =
    installationModel?.forge !== undefined && "mode" in installationModel.forge
      ? installationModel.forge
      : undefined;
  const installationRepository =
    forgeSection?.mode === "github"
      ? { owner: forgeSection.owner, repo: forgeSection.repo }
      : undefined;
  // The installation's selected lane-runner host (v2): its presence routes the
  // runner from the host entry and ignores the routing environment (plan
  // section 3). Undefined for v1 and absent installations keeps legacy mode.
  const runnerHost = resolveExecutionRunnerHost(options?.installation);
  // One executor per role: the installation's hosts (v2) or the v1 mapping
  // decides local versus ssh per host; the orchestrator runs where this root
  // runs. runnerRemoteHost/ocmRunBin stay runner settings, separate from the
  // worktree executor's host. For v2 the worktreeSshHost override is never
  // set (resolveWorkRunnerSettings drops it), so the hosts section decides.
  const roleExecutors = resolveRoleExecutors(options?.installation, {
    worktreeSshHost,
  });

  const workOrderRepo = new WorkOrderRepositoryAdapter({
    stateDir,
    ...(options?.changeSignal ? { changeSignal: options.changeSignal } : {}),
  });
  const attemptRepo = new AttemptRepositoryAdapter({
    stateDir,
    ...(options?.changeSignal ? { changeSignal: options.changeSignal } : {}),
  });
  const journal = new ExecutionJournalAdapter({
    stateDir,
    ...(options?.changeSignal ? { changeSignal: options.changeSignal } : {}),
  });
  // A-R: the run reads are read-only GETs, so the stores they touch are opened
  // read-only: a malformed file reads as unreadable and is never quarantined
  // or written by a GET. Mutating use cases keep the writable instances.
  const readOnlyWorkOrderRepo = new WorkOrderRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyAttemptRepo = new AttemptRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyExecutionJournal = new ExecutionJournalAdapter({ stateDir, readOnly: true });
  // WB5b: the stores a completed merge writes to (merge-records.json and the
  // pull-request link files), opened on the same state dir as the others.
  const lanePlanRepo = new LanePlanRepositoryAdapter({
    stateDir,
    ...(options?.changeSignal ? { changeSignal: options.changeSignal } : {}),
  });
  const mergeRecordRepo = new MergeRecordRepositoryAdapter({
    stateDir,
    ...(options?.changeSignal ? { changeSignal: options.changeSignal } : {}),
  });
  // EX-1c: the cancel-prepared guard reads lane runs and their journal; the
  // route only ever reads them, so both adapters are opened read-only.
  const laneRunRepo = new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const laneRunJournal = new LaneRunJournalAdapter({ stateDir, readOnly: true });
  // A-R-1: the schedule read is the only caller of the halt and driver-lease
  // `read()`; open both read-only so a malformed marker reads as unreadable
  // / null and is never quarantined (moved) by a GET.
  const conductorHalt = new ConductorHaltAdapter({ stateDir, readOnly: true });
  const conductorDriverLease = new ConductorDriverLeaseAdapter({ stateDir, readOnly: true });
  // VZ6: the pass list is a read-only GET; open the trace ring read-only so a
  // malformed ring is reported unreadable and never quarantined by a GET.
  const conductorPassTrace = new ConductorPassTraceAdapter({ stateDir, readOnly: true });
  // The seat GETs only read: the ticket and observation stores are opened
  // read-only so a malformed file is reported unreadable and never quarantined.
  const seatCatalog = new SeatCatalogAdapter(installationModel);
  const readOnlySeatTicketRepo = new SeatTicketRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlySeatObservationRepo = new SeatObservationRepositoryAdapter({
    stateDir,
    readOnly: true,
  });
  // The board reads only: fresh read-only instances of the stores the board
  // gathers, so a malformed file reads as unreadable and is never moved or
  // rewritten by a read. The writable lane-plan and merge-record instances
  // above keep their role; they save with the change signal like the
  // work-order store, because their files become watched.
  const readOnlyLanePlanRepo = new LanePlanRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyMergeRecordRepo = new MergeRecordRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyDeclarationRepo = new DeclarationRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyBriefReadRepo = new BriefReadRepositoryAdapter({ stateDir, readOnly: true });
  const readOnlyForgeObservationRepo = new ForgeObservationRepositoryAdapter({
    stateDir,
    readOnly: true,
  });
  const seatsPolicy = resolveSeatsPolicy(installationModel?.policy);
  const seatHosts = Object.entries(installationModel?.hosts ?? {}).flatMap(([name, host]) =>
    host.runner === undefined
      ? []
      : [
          {
            name,
            kind: host.runner.kind,
            ...(host.runner.maxLanes !== undefined ? { maxLanes: host.runner.maxLanes } : {}),
          },
        ],
  );
  // The hosts an opencode lane may run on: a seat whose credential key is
  // marked is skipped only when the mark holds on every one of them. A host
  // that runs another tool, or holds another role, is no lane host.
  const opencodeLaneHostNames = Object.entries(installationModel?.hosts ?? {})
    .filter(([, { roles, runner }]) => roles.includes("lane-runner") && runner?.kind === "opencode")
    .map(([name]) => name);
  const hostLaneLimits = hostLaneLimitsOf(installationModel?.hosts);
  const seatCostClasses = new Map(
    (installationModel?.seats ?? []).flatMap((seat) =>
      seat.costClass === undefined ? [] : [[seat.id, seat.costClass] as const],
    ),
  );
  const briefAuthoring = new BriefAuthoringAdapter();
  // H9b2: workspace and artifact reads for an attempt recorded on a named
  // host run through that recorded host's executor (the recorded host is the
  // truth); legacy records keep the worktree-role executor exactly as before.
  const executorForHost = new ExecutorForHost({
    hosts: options?.installation?.hosts,
    legacyExecutor: roleExecutors.worktree,
  });
  const workspace = new WorkspaceAdapter({
    laneRecords: attemptRepo,
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
  });
  const artifactPort = new AttemptArtifactAdapter({
    receivedCommits: {
      listAttemptsByWorktreePath: (folder) => attemptRepo.listAttemptsByWorktreePath(folder),
      clonePathOf: (attempt) =>
        laneClonePathFromProfile({ findWorkOrderById: (id) => workOrderRepo.findWorkOrderById(id), profileRead })(attempt),
    },
    executor: roleExecutors.worktree,
    executorForRecordedHost: (recorded) => executorForHost.executorForRecordedHost(recorded),
  });
  // The worktree locator is resolved from the recorded attempt so a request
  // arriving in a later process addresses the same directory as its dispatch.
  const runner = new ExecutionRunnerAdapter({
    ocmRunBin,
    remotePort: runnerRemotePort,
    remoteHost: runnerRemoteHost,
    // A v2 installation routes the runner from its selected lane-runner host;
    // the host's presence switches the adapter to v2 mode (no env fallbacks,
    // OCM_HOST/OCM_REMOTE_PORT/OPENCODE_AUTH_FILE set from the host alone).
    ...(runnerHost !== undefined ? { host: runnerHost } : {}),
    executor: roleExecutors.orchestrator,
    // The capability report comes from the installation's lane-runner entry
    // with the loader-derived source (D4); the transport trims the runner
    // environment on a single machine (D5).
    ...(runnerProfile !== undefined ? { capabilities: runnerProfile.capabilities } : {}),
    ...(runnerProfile !== undefined ? { runnerTransport: runnerProfile.transport } : {}),
    resolveWorktreePath: async (attemptId) =>
      (await attemptRepo.findAttemptById(attemptId))?.worktreePath ?? null,
    resolveAttempt: async (attemptId) =>
      await attemptRepo.findAttemptById(attemptId),
  });
  // H9b1: inspect, reconcile, stop and collect act through the attempt's
  // recorded host. One adapter per host name is built and cached from the
  // installation's hosts with the same options as the single runner above;
  // legacy attempts (no recorded hostName) keep this single runner.
  const runnerForAttempt = new RunnerForAttemptAdapter({
    hosts: options?.installation?.hosts,
    legacyRunner: runner,
    ocmRunBin,
    executor: roleExecutors.orchestrator,
    ...(runnerProfile !== undefined ? { capabilities: runnerProfile.capabilities } : {}),
    ...(runnerProfile !== undefined ? { runnerTransport: runnerProfile.transport } : {}),
    resolveWorktreePath: async (attemptId) =>
      (await attemptRepo.findAttemptById(attemptId))?.worktreePath ?? null,
    resolveAttempt: async (attemptId) =>
      await attemptRepo.findAttemptById(attemptId),
  });
  // SPEND-1C: a stopped or collected attempt's usage is read over the same
  // opencode route a review of that attempt dials; the route rule is the
  // shared helper the CLI uses too. The telemetry stores live on the same
  // state directory as every other store (in memory without one).
  const attemptReviewLocator = new AttemptReviewLocator({
    findAttempt: (id) => attemptRepo.findAttemptById(id),
    executorForHost,
    hosts: options?.installation?.hosts,
    legacyRoute: {
      ...(runnerRemotePort !== undefined ? { remotePort: runnerRemotePort } : {}),
      ...(runnerRemoteHost !== undefined ? { remoteHost: runnerRemoteHost } : {}),
    },
  });
  const opencodeUsage = new OpencodeApiUsageAdapter({
    ocmRunBin,
    routeForAttempt: (attempt) => usageRouteForAttempt(attemptReviewLocator, attempt),
  });
  const liveTailContent = resolveLiveTailContent(installationModel?.policy);
  const laneSessionEvents = composeSessionEvents({
    opencode: new OpencodeSessionEventAdapter({
      ocmRunBin,
      liveTailContent,
      routeForAttempt: (attempt) => usageRouteForAttempt(attemptReviewLocator, attempt),
    }),
    agy: new AgySessionEventAdapter({
      liveTailContent,
      executorForAttempt: (attempt) => {
        const resolved = executorForHost.executorForRecordedHost(attempt.runner ?? null);
        return resolved.ok ? resolved.executor : null;
      },
    }),
  });
  const laneUsageLog = new LaneUsageLogFileAdapter({ stateDir });
  const spendLedger = new SpendLedgerFileAdapter({ stateDir });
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
  const acceptancePort = new AcceptanceAssessmentAdapter(crossContext?.acceptance);
  const acceptanceEvidencePort = new AcceptanceEvidenceAdapter(crossContext?.acceptanceEvidence);
  const briefKnowledge = new BriefKnowledgeAdapter(crossContext?.briefKnowledge);
  const authorizationPort = new ActionAuthorizationAdapter(crossContext?.authorization);
  const observation = new ExecutionObservationAdapter(crossContext?.observation);
  const forgePort = new ForgeActionAdapter(crossContext?.forge);
  const ownerDecisionPort = new OwnerDecisionAdapter(crossContext?.ownerDecision);
  const attemptOwnerDecisionPort = new AttemptOwnerDecisionAdapter(
    crossContext?.attemptOwnerDecision,
  );
  // The probe and the work-order guard read profiles through the operator
  // context and record probe receipts there. The guard is on for every
  // installation kind; without a projectProfile delegate the adapters refuse.
  const profileRead = new ProjectProfileReadAdapter(crossContext?.projectProfile);
  const probeRecord = new ProjectProbeRecordAdapter(crossContext?.projectProfile);
  const highRiskReviewerSeatIds = installationModel?.chains?.["high-risk-reviewer"]?.map(
    (seat) => seat.seatId,
  );
  // POST /v1/seats/observations writes only through a durable state dir; the
  // disposable runtime keeps the write unwired and answers 501.
  const recordSeatObservation = hasDurableStateDir
    ? new RecordSeatObservationUseCase({
        observations: new SeatObservationRepositoryAdapter({ stateDir: stateDir as string }),
        attempts: readOnlyAttemptRepo,
        isProxy: types.isProxy,
        nowIso: () => new Date().toISOString(),
        mintObservationId: () => newUlid(),
        observationCooldownMinutes: seatsPolicy.observationCooldownMinutes,
        runRepo: laneRunRepo,
        runJournal: laneRunJournal,
        ...(highRiskReviewerSeatIds !== undefined ? { highRiskReviewerSeatIds } : {}),
      })
    : {
        execute: async () => {
          throw new Error("Not implemented: RecordSeatObservationUseCase");
        },
      };

  // The seats whose credential key is marked on every opencode lane host are
  // held back when the installation asks for it. The marks are advisory: they
  // are read, never written, and only a durable state directory holds the
  // store. Without one the fix path keeps every seat.
  const seatHealth = hasDurableStateDir
    ? {
        enabled: seatsPolicy.skipUnhealthySeatKeys,
        load: () => new SeatHealthStoreAdapter({ stateDir: stateDir as string }).load(),
        hosts: opencodeLaneHostNames,
      }
    : undefined;
  const guardedPrepareFixAttempt = withPendingFixLimit(
    new PrepareFixAttemptUseCase({
      attemptRepo,
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      freeSeatBar: seatBarResolver({
        freeSeatBar: freeSeatBarResolver({ workOrderRepo, profileRead, seatCatalog }),
        seatCatalog,
        attempts: attemptRepo,
        ...(seatHealth === undefined ? {} : { health: seatHealth }),
        nowIso: () => new Date().toISOString(),
      }),
    }),
    attemptRepo,
  );
  const executeAuthorizedForgeAction = new ExecuteAuthorizedForgeActionUseCase({
    attemptRepo,
    workOrderRepo,
    journal,
    authorizationPort,
    forgePort,
    acceptedReceiptByHead: crossContext?.acceptedReceiptByHead,
    acceptanceEvidencePort,
    // Forge actions re-check the attempt's one-way doors through the same
    // owner-decision resolution acceptance uses.
    ownerDecisionPort,
    attemptOwnerDecisionPort,
    lanePlanRepo,
    mergeRecordRepo,
    // WB5b2: a merge's unconfirmed pull-request number is verified through
    // the host's read-only pull-request read; absent, it stays unverified.
    ...(crossContext?.forge?.pullRequestRead !== undefined
      ? { forgeRead: crossContext.forge.pullRequestRead }
      : {}),
    // Forge mode `none` (D6) refuses every forge action.
    ...(forgeMode === "none" ? { forgeMode: "none" as const } : {}),
  });
  const preparePullRequestFeedbackFix = composePullRequestFeedbackFix({
    forgePort,
    runGh: crossContext?.forge?.runGh,
    forgeMode,
    installationRepository,
    prepareFixAttempt: guardedPrepareFixAttempt,
    executeForgeAction: executeAuthorizedForgeAction,
  });

  // The board's run projections read the journal once per board pass, never
  // per run (a real store holds thousands of runs and entries): `list` reads
  // the runs and then the whole journal with one `readRunStates` over the run
  // ids, and the resolver looks that map up. A run without an entry answers
  // null; a failed journal read rejects `list`, so the runs source reads as
  // not-read instead of reading as complete.
  // The run list and the journal read share one deadline: a store that never
  // answers marks the runs source unavailable instead of holding the whole
  // pass open. A run list that answers after the deadline does not start the
  // journal read: that pass has already failed closed.
  // The map belongs to the pass that read it, so it travels in that pass's own
  // async context: two concurrent passes would otherwise overwrite one map
  // between the per-run awaits, and the first pass would read the second's run
  // states (or none at all, which marks its runs unavailable).
  const boardPassScope = new AsyncLocalStorage<BoardPassScope>();
  const boardRunStore = {
    list: async () => {
      const { records, runStates } = await withJournalReadDeadline(
        BOARD_RUN_JOURNAL_READ_TIMEOUT_MS,
        async (isExpired) => {
          const listed = await laneRunRepo.list();
          // A run list that answers after the deadline leaves this pass already
          // failed closed: the journal read would serve a pass that has given
          // up, so it is not started.
          if (isExpired()) {
            throw new Error("board run-journal read timed out");
          }
          const states = await laneRunJournal.readRunStates(
            listed.map((record) => record.runId),
          );
          return { records: listed, runStates: states };
        },
      );
      const pass = boardPassScope.getStore();
      if (pass !== undefined) {
        pass.runStates = runStates;
      }
      return records;
    },
  };
  const boardRunStates = async (runId: string) =>
    boardPassScope.getStore()?.runStates?.get(runId) ?? null;

  // Both reaper reads share one findings adapter; the store has no read-only mode to ask for.
  const reaperFindings = hasDurableStateDir
    ? new ReaperFindingRepositoryAdapter({ stateDir: stateDir as string })
    : new InMemoryReaperFindingRepositoryAdapter();

  const boardReadDependencies = {
    plans: readOnlyLanePlanRepo,
    workOrders: readOnlyWorkOrderRepo,
    attempts: readOnlyAttemptRepo,
    executionJournal: readOnlyExecutionJournal,
    merges: readOnlyMergeRecordRepo,
    profiles: profileRead,
    runs: boardRunStore,
    runStates: boardRunStates,
    declarations: readOnlyDeclarationRepo,
    briefReads: readOnlyBriefReadRepo,
    ownerItems: new OwnerItemsReadAdapter(crossContext?.ownerItemsRead, () =>
      new Date().toISOString(),
    ),
    forgeObservations: () => readOnlyForgeObservationRepo.listObservations(),
  };

  // The killall marker, train pause and authority journal share the durable
  // state directory. Without one, the halt stays unimplemented rather than
  // writing a disposable in-memory halt.
  const killall = hasDurableStateDir
    ? createKillallHalt({
        stateDir: stateDir as string,
        stopAgent:
          options?.killallStopAgent ?? new KillallStopAgentUnavailableAdapter(),
        auditSink: new AuthorityEventJournalAdapter({ stateDir: stateDir as string }),
        stopAgentTimeoutMs:
          options?.killallStopAgentTimeoutMs ?? KILLALL_STOP_AGENT_TIMEOUT_MS,
      })
    : unavailableKillallHalt();

  return {
    installation: options?.installation,
    ...(runnerHost !== undefined ? { runnerHost } : {}),
    laneSessionEvents,
    lanePlanRepo,
    mergeRecordRepo,
    lanePlanReadOnlyRepo: readOnlyLanePlanRepo,
    readWorkBoard: new ScopedReadWorkBoardUseCase(boardReadDependencies, boardPassScope),
    readBoardLane: new ScopedReadBoardLaneUseCase(
      { ...boardReadDependencies, isProxy: types.isProxy },
      boardPassScope,
    ),
    readFeatureProgress: new ScopedReadFeatureProgressUseCase(
      { ...boardReadDependencies, isProxy: types.isProxy },
      boardPassScope,
    ),
    probeProject: new ProbeProjectUseCase({
      profileRead,
      probe: new ProjectProbeAdapter({
        orchestrator: new LocalExecutor(),
        // A homed host's clone is on the host holding its worktrees: probe it there.
        executorForHost: (name) => {
          const hosts =
            options?.installation?.schemaVersion === 2 ? options.installation.hosts : undefined;
          return executorForInstallationHost(hosts, worktreeHostNameOf(hosts, name) ?? name);
        },
      }),
      probeRecord,
      verificationProcedureNames:
        options?.installation?.schemaVersion === 2
          ? Object.keys(options?.installation?.verification?.procedures ?? {})
          : null,
    }),
    probeLimiter: new ProbeLimiter(),
    attemptLimiter: new ProbeLimiter(4),
    cancelPreparedLimiter: new ProbeLimiter(),
    cancelPreparedAttempt: withRunActiveRefusal(
      new CancelPreparedAttemptUseCase({ attemptRepo, journal }),
      laneRunRepo,
      laneRunJournal,
    ),
    listUnregisteredProjects: new ListUnregisteredProjectsUseCase({
      workOrderRepo,
      profileRead,
    }),
    registerWorkOrder: new RegisterWorkOrderUseCase({
      workOrderRepo,
      profileRead,
      unitSize: installationModel?.policy?.unitSize,
    }),
    inspectWorkOrder: new InspectWorkOrderUseCase({ workOrderRepo, attemptRepo, journal }),
    inspectAttempt: new InspectAttemptUseCase({ attemptRepo, runnerForAttempt }),
    attemptExecutorFor: (attempt) => {
      const resolved = executorForHost.executorForRecordedHost(attempt.runner ?? null);
      return resolved.ok ? resolved.executor : null;
    },
    listAttempts: new ListAttemptsUseCase({ attemptRepo, workOrderRepo, journal }),
    listWorkOrders: new ListWorkOrdersUseCase({
      workOrderRepo: readOnlyWorkOrderRepo,
      isProxy: types.isProxy,
    }),
    listLaneRuns: new ListLaneRunsUseCase({
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      halt: conductorHalt,
      driverLease: conductorDriverLease,
      attemptRepo: readOnlyAttemptRepo,
      executionJournal: readOnlyExecutionJournal,
      workOrderRepo: readOnlyWorkOrderRepo,
      passTrace: conductorPassTrace,
      ...(hostLaneLimits === undefined ? {} : { hostLaneLimits }),
    }),
    laneRunReads: new LaneRunBoardReads({
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      halt: conductorHalt,
      driverLease: conductorDriverLease,
      attemptRepo: readOnlyAttemptRepo,
      executionJournal: readOnlyExecutionJournal,
      workOrderRepo: readOnlyWorkOrderRepo,
      passTrace: conductorPassTrace,
      ...(hostLaneLimits === undefined ? {} : { hostLaneLimits }),
    }),
    watchLaneRun: new WatchLaneRunUseCase({ streamTail, isProxy: types.isProxy }),
    listConductorPasses: new ListConductorPassesUseCase({ passTrace: conductorPassTrace }),
    listReaperFindings: new ListReaperFindingsUseCase({
      findings: reaperFindings,
      isProxy: types.isProxy,
    }),
    readReaperSummary: new ReadReaperSummaryUseCase({
      findings: reaperFindings,
      journal: laneRunJournal,
      isProxy: types.isProxy,
    }),
    listAttemptJournal: new ListAttemptJournalUseCase({ attemptRepo, journal }),
    readOwnerTodo: new ReadOwnerTodoUseCase({
      ownerItemsRead: new OwnerItemsReadAdapter(
        crossContext?.ownerItemsRead,
        () => new Date().toISOString(),
      ),
    }),
    readSeatCatalog: new ReadSeatCatalogUseCase({ seatCatalog, seatsPolicy }),
    // No attentionPort: a corrupt ticket store never raises an item on a GET.
    previewSeatSelection: new PreviewSeatSelectionUseCase({
      seatCatalog,
      workOrderRepo: readOnlyWorkOrderRepo,
      attemptRepo: readOnlyAttemptRepo,
      seatTicketRepo: readOnlySeatTicketRepo,
      seatObservationRepo: readOnlySeatObservationRepo,
      executionJournal: readOnlyExecutionJournal,
      hosts: seatHosts,
      laneRunJournal,
      profileRead,
      seatsPolicy,
      seatCostClasses,
      sameModelFamily: (left, right) =>
        isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right)),
      nowIso: () => new Date().toISOString(),
    }),
    recordSeatObservation,
    // No attentionPort: a read never raises an item, even for a corrupt ticket store.
    readSeatAssignments: new ReadSeatAssignmentsUseCase({
      workOrderRepo: readOnlyWorkOrderRepo,
      attemptRepo: readOnlyAttemptRepo,
      seatCatalog,
      seatTicketRepo: readOnlySeatTicketRepo,
      seatObservationRepo: readOnlySeatObservationRepo,
      executionJournal: readOnlyExecutionJournal,
      laneRunJournal,
      profileRead,
      seatsPolicy,
      isProxy: types.isProxy,
      nowIso: () => new Date().toISOString(),
      ...(seatHosts !== undefined ? { hosts: seatHosts } : {}),
      ...(seatCostClasses !== undefined ? { seatCostClasses } : {}),
    }),
    readOrchestratorTicks: new ReadOrchestratorTicksUseCase({
      isProxy: types.isProxy,
      journal: hasDurableStateDir
        ? new FileOrchestratorTickJournalAdapter({ stateDir: stateDir as string })
        : null,
    }),
    prepareBriefPackage: new PrepareBriefPackageUseCase({
      briefAuthoring,
      artifactPort,
      briefKnowledge,
      computeDigest: sha256HexDigest,
      profileRead,
    }),
    reserveExecutionCapacity: new ReserveExecutionCapacityUseCase({ journal, attemptRepo }),
    dispatchAttempt: new DispatchAttemptUseCase({
      workOrderRepo,
      attemptRepo,
      journal,
      workspace,
      runner,
      observation,
      artifactPort,
      computeDigest: sha256HexDigest,
      allowedSeats,
      profileRead,
      runRepo: laneRunRepo,
      runJournal: laneRunJournal,
      // G1: a reservation held on a second lane-runner host dispatches
      // through that host's own runner when the installation names it;
      // an unknown host resolves to null and the dispatch refuses.
      runnerForHost: (hostName) => {
        const resolved = runnerForAttempt.runnerForHostName(hostName);
        return resolved.ok ? resolved.runner : null;
      },
      // SN2: the lane diff check for a clean strict-descendant head adoption
      // runs on the dispatching runner's recorded host.
      laneDiffCheckFor: (recorded) => {
        const resolved = executorForHost.executorForRecordedHost(recorded);
        return resolved.ok ? new LaneDiffCheckAdapter(resolved.executor) : null;
      },
    }),
    reconcileAttempt: new ReconcileAttemptUseCase({
      attemptRepo,
      journal,
      runner,
      runnerForAttempt,
      usage: opencodeUsage,
      spendLedger,
      isProxy: types.isProxy,
    }),
    stopAttempt: withRunOwnedStopRefusal(
      auditedStopAttemptUseCase(
        new StopAttemptUseCase({
          attemptRepo,
          journal,
          runner,
          runnerForAttempt,
          // SPEND-1C: the same four ports the CLI gives its stop, so a stop
          // through the API records usage and spend too. The adapter keeps
          // its default read limit: a read cut short would leave no ledger
          // row, and the attempt is already stopped here.
          usage: opencodeUsage,
          usageLog: laneUsageLog,
          spendLedger,
          isProxy: types.isProxy,
        }),
        // The durable state directory backs the audit journal; a disposable
        // API keeps an in-memory journal for its process lifetime.
        new AuthorityEventJournalAdapter(
          hasDurableStateDir ? { stateDir: stateDir as string } : {},
        ),
        API_STOP_AUTHORITY_CONTEXT,
      ),
      laneRunRepo,
    ),
    // A-C: the run-control writes go through the same durable state directory
    // as the conductor driver's own files, so a web stop or halt is exactly
    // the record the driver reads on its next pass. An API without a durable
    // stateDir stays refusing (disposable memory is never a durable halt).
    ...(hasDurableStateDir
      ? {
          setConductorHalt: new ConductorHaltAdapter({ stateDir: stateDir as string }),
          requestLaneRunStop: auditedRequestLaneRunStopUseCase(
            new RequestLaneRunStopUseCase({
              runRepo: laneRunRepo,
              runJournal: new LaneRunJournalAdapter({ stateDir: stateDir as string }),
            }),
            new AuthorityEventJournalAdapter({ stateDir: stateDir as string }),
            API_STOP_AUTHORITY_CONTEXT,
          ),
        }
      : {
          setConductorHalt: {
            set() {
              return Promise.reject(new Error("Not implemented: ConductorHaltPort"));
            },
          },
          requestLaneRunStop: auditedRequestLaneRunStopUseCase(
            new RequestLaneRunStopUseCase(),
            null,
            API_STOP_AUTHORITY_CONTEXT,
          ),
        }),
    killall,
    killallLimiter: new ProbeLimiter(1),
    runControlLimiter: new ProbeLimiter(4),
    collectAttemptArtifacts: new CollectAttemptArtifactsUseCase({
      attemptRepo,
      journal,
      artifactPort,
      briefKnowledge,
      runnerForAttempt,
      // SPEND-1C: the same four ports the CLI gives its collection, so a
      // collection through the API records usage and spend too.
      usage: opencodeUsage,
      usageLog: laneUsageLog,
      spendLedger,
      isProxy: types.isProxy,
    }),
    prepareFixAttempt: guardedPrepareFixAttempt,
    requestAttemptAcceptance: new RequestAttemptAcceptanceUseCase({
      attemptRepo,
      workOrderRepo,
      profileRead,
      acceptancePort,
      artifactPort,
      allowedSeats,
      computeDigest: sha256HexDigest,
    }),
    executeAuthorizedForgeAction,
    preparePullRequestFeedbackFix,
    // Independence is a fact about the lane, so any boundary that needs the
    // implementer seat reads it from the recorded attempt, never from the
    // request it is answering.
    resolveAttemptImplementerSeat: async (attemptId: string) => {
      const attempt = await attemptRepo.findAttemptById(attemptId);
      if (attempt === null) {
        return { outcome: "unknown", reason: `Attempt not found: '${attemptId}'` };
      }
      return resolveImplementerSeat(attempt, { artifactPort, computeDigest: sha256HexDigest });
    },
  };
}
