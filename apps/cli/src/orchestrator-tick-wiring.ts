/**
 * Composes one read-only shadow orchestrator tick from a resolved conductor
 * policy and the CLI runtime's already-built ports. Every filesystem,
 * subprocess and HTTP dependency stays behind an adapter; this file holds no
 * credentials, reads no environment variable and never builds an action port.
 */

import { types } from 'node:util';

import type {
  FleetInstallation,
  HostSection,
  ResolvedConductorOrchestratorTickPolicy,
  SeatSection,
} from '@fleet/installation';
import {
  AgyOrchestratorModelAdapter,
  createOpencodeAgentListReader,
  createOrchestratorScratchWorktree,
  FileOrchestratorTickJournalAdapter,
  leaseScratchDirectory,
  LocalExecutor,
  OpencodeOrchestratorModelAdapter,
  OrchestratorSnapshotSourceAdapter,
  redactOrchestratorText,
  RunOrchestratorTickUseCase,
  type CommandExecutorPort,
  type ConductorHaltPort,
  type ConductorPassTracePort,
  type ExecutorForRecordedHostResult,
  type OpencodeOrchestratorHost,
  type OrchestratorModelPort,
  type OrchestratorProposalJsonDecoder,
  type OrchestratorScratchWorktree,
  type OrchestratorSnapshotHost,
  type OrchestratorSnapshotInput,
  type OrchestratorSnapshotSourceAdapterOptions,
  type ReleaseStorePort,
  type RunOrchestratorTickDependencies,
  type WorkOrderRepositoryPort,
} from '@fleet/work-execution';

const SEAT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MINUTE_MS = 60_000;
const MAX_PORT = 65_535;
const OPENCODE_AGENT = 'orchestrator-tick';
/**
 * The smallest budget an agy seat may get. agy runs in whole minutes, so a
 * run needs a full minute, the abort ends the remote run with 30 seconds of
 * the budget in reserve, and the brief is written into the scratch worktree
 * before the run starts. Two minutes is the smallest budget from which the
 * run can still start: a smaller one times out before the model is asked
 * anything, so the seat would never answer a tick.
 */
const AGY_SEAT_MIN_BUDGET_MS = 120_000;

export type OrchestratorTickDropReason =
  | 'seat-id-invalid'
  | 'seat-missing'
  | 'seat-tool-unsupported'
  | 'scratch-missing'
  | 'executor-unavailable'
  | 'worktree-root-missing'
  | 'worktrees-on-another-host'
  | 'port-missing'
  | 'scratch-prepare-failed'
  | 'model-refused';

export type OrchestratorTickNote =
  | {
      readonly kind: 'seat-dropped';
      readonly seatId: string;
      readonly reason: OrchestratorTickDropReason;
    }
  | { readonly kind: 'chain-empty' };

/** The read ports the snapshot source takes under the same name from the runtime. */
const SHARED_SOURCE_PORTS = [
  'runRepo',
  'runJournal',
  'executionJournal',
  'attemptRepo',
  'forgeRead',
  'lanePlans',
  'findingsLog',
] as const;

type SharedSourcePorts = Pick<
  OrchestratorSnapshotSourceAdapterOptions,
  (typeof SHARED_SOURCE_PORTS)[number]
>;

/**
 * The ports and identity helpers an orchestrator tick needs, all supplied by the caller. A read port
 * the runtime does not have is left out, and the snapshot then names that source as missing.
 */
export interface OrchestratorTickRuntime extends SharedSourcePorts {
  readonly installation?: FleetInstallation;
  /** Absent means the journal is in-memory and reported as absent. */
  readonly stateDir?: string;
  readonly newUlid: () => string;
  readonly nowIso: () => string;
  readonly sha256: (bytes: Uint8Array) => string;
  readonly executorForHostName: (name: string) => ExecutorForRecordedHostResult;
  readonly halt?: Pick<ConductorHaltPort, 'read'>;
  readonly releaseStore?: Pick<ReleaseStorePort, 'peekAnyOpenOperation'>;
  readonly releaseRoot?: string;
  readonly passTrace?: Pick<ConductorPassTracePort, 'list'>;
  readonly workOrders?: Pick<WorkOrderRepositoryPort, 'listWorkOrdersByProject'>;
  /** Required: without the list a snapshot would report no capacity instead of an unknown one. */
  readonly hosts: readonly OrchestratorSnapshotHost[];
  readonly baseBranch?: string;
}

export interface OrchestratorTickOptions {
  /** The resolved `policy.conductor.orchestratorTick`. */
  readonly policy: ResolvedConductorOrchestratorTickPolicy;
  /** The public repository URL the scratch clone's origin must name. */
  readonly expectedRepository?: string;
  /** Defaults to `JSON.parse`. */
  readonly decodeJson?: OrchestratorProposalJsonDecoder;
  /** Defaults to the global `fetch`, used by the opencode agent-list reader. */
  readonly agentListFetchImpl?: typeof fetch;
  /** Defaults to a fresh `LocalExecutor` for `ocm-run`. */
  readonly ocmExecutor?: CommandExecutorPort;
}

export interface OrchestratorTickSeat {
  readonly seatId: string;
  readonly tool: 'opencode' | 'agy';
  readonly model: string;
  readonly hostName: string;
  readonly worktreeRoot: string;
  readonly scratchDir: string;
  readonly scratch: OrchestratorScratchWorktree;
  readonly executor: CommandExecutorPort;
  readonly modelExecutor: CommandExecutorPort;
  /** The budget of this seat: its share of the deadline, never below what its tool needs to start a model. */
  readonly modelTimeoutMs: number;
  readonly adapter: OrchestratorModelPort;
}

export interface OrchestratorTickWiring {
  /** Null when the chain yields no usable seat. */
  readonly useCase: RunOrchestratorTickUseCase | null;
  readonly dependencies: RunOrchestratorTickDependencies | null;
  readonly source: OrchestratorSnapshotSourceAdapter;
  readonly sourceOptions: OrchestratorSnapshotSourceAdapterOptions;
  readonly journal: 'present' | 'absent';
  readonly notes: readonly OrchestratorTickNote[];
  readonly seats: readonly OrchestratorTickSeat[];
  /** The deadline of the whole tick: the policy's timeout, raised to hold every seat's own budget. */
  readonly tickDeadlineMs: number;
  /** The bound of one model call: the largest seat budget, so no seat is narrowed below what its tool needs. */
  readonly modelTimeoutMs: number;
}

interface Candidate {
  readonly seat: SeatSection;
  readonly tool: 'opencode' | 'agy';
  readonly hostName: string;
  readonly cloneDir: string;
  readonly worktreeRoot: string;
  readonly hostSpec: HostSection;
  readonly executor: CommandExecutorPort;
}

interface PreparedSeat extends Candidate {
  readonly scratch: OrchestratorScratchWorktree;
}

function droppedNote(seatId: string, reason: OrchestratorTickDropReason): OrchestratorTickNote {
  return { kind: 'seat-dropped', seatId, reason };
}

/** Whether this host keeps the worktrees of its lanes on another host. */
function keepsWorktreesElsewhere(host: HostSection): boolean {
  return host.runner?.kind === 'agy' && host.runner.worktreeHost !== undefined;
}

function opencodePortOf(spec: HostSection): number | null {
  const runner = spec.runner;
  if (
    runner?.kind !== 'opencode' ||
    !Number.isInteger(runner.port) ||
    runner.port < 1 ||
    runner.port > MAX_PORT
  ) {
    return null;
  }
  return runner.port;
}

function candidateFor(
  runtime: OrchestratorTickRuntime,
  policy: ResolvedConductorOrchestratorTickPolicy,
  seatId: string,
): { readonly candidate: Candidate | null; readonly note: OrchestratorTickNote | null } {
  if (!SEAT_ID_PATTERN.test(seatId)) {
    return { candidate: null, note: droppedNote(seatId, 'seat-id-invalid') };
  }
  const seat = runtime.installation?.seats?.find((entry) => entry.id === seatId);
  if (seat === undefined) return { candidate: null, note: droppedNote(seatId, 'seat-missing') };
  if (seat.tool !== 'opencode' && seat.tool !== 'agy') {
    return { candidate: null, note: droppedNote(seatId, 'seat-tool-unsupported') };
  }
  const tool = seat.tool;
  const scratch = policy.scratch[tool];
  if (scratch === undefined || scratch.host.trim() === '' || scratch.cloneDir.trim() === '') {
    return { candidate: null, note: droppedNote(seatId, 'scratch-missing') };
  }
  const hostSpec = runtime.installation?.hosts?.[scratch.host];
  const worktreeRoot = hostSpec?.worktreeRoot?.trim();
  if (hostSpec?.runner === undefined || worktreeRoot === undefined || worktreeRoot === '') {
    return { candidate: null, note: droppedNote(seatId, 'worktree-root-missing') };
  }
  // The model runs on the host the policy names and on no other. A host that keeps its worktrees
  // elsewhere cannot see the scratch folder, so its seat is unusable here. It never moves to the other host.
  if (keepsWorktreesElsewhere(hostSpec)) {
    return { candidate: null, note: droppedNote(seatId, 'worktrees-on-another-host') };
  }
  const resolved = runtime.executorForHostName(scratch.host);
  if (!resolved.ok) return { candidate: null, note: droppedNote(seatId, 'executor-unavailable') };
  if (tool === 'opencode' && opencodePortOf(hostSpec) === null) {
    return { candidate: null, note: droppedNote(seatId, 'port-missing') };
  }
  return {
    candidate: {
      seat,
      tool,
      hostName: scratch.host,
      cloneDir: scratch.cloneDir,
      worktreeRoot,
      hostSpec,
      executor: resolved.executor,
    },
    note: null,
  };
}

/** The scratch lease key the model adapters use, so preparation never races a model lease. */
function scratchLeaseScopeOf(candidate: Candidate): string {
  if (candidate.tool === 'agy') return 'agy';
  const transport = candidate.hostSpec.transport === 'ssh' ? 'ssh' : 'local';
  if (transport !== 'ssh') return 'opencode:local';
  return `opencode:${candidate.hostSpec.sshAlias?.trim() ?? ''}`;
}

/** Resolves every chain seat once and prepares its scratch worktree once per tick. */
async function prepareCandidates(
  runtime: OrchestratorTickRuntime,
  policy: ResolvedConductorOrchestratorTickPolicy,
  expectedRepository: string | undefined,
): Promise<{ readonly seats: PreparedSeat[]; readonly notes: OrchestratorTickNote[] }> {
  const seats: PreparedSeat[] = [];
  const notes: OrchestratorTickNote[] = [];
  for (const seatId of policy.chain) {
    const resolved = candidateFor(runtime, policy, seatId);
    if (resolved.candidate === null) {
      notes.push(resolved.note ?? droppedNote(seatId, 'seat-missing'));
      continue;
    }
    const candidate = resolved.candidate;
    const scratch = createOrchestratorScratchWorktree({
      cloneDir: candidate.cloneDir,
      worktreeRoot: candidate.worktreeRoot,
      seatId,
      ...(expectedRepository !== undefined ? { expectedRepository } : {}),
      executor: candidate.executor,
    });
    const lease = leaseScratchDirectory(scratchLeaseScopeOf(candidate), scratch.scratchDir);
    if (lease === null) {
      notes.push(droppedNote(seatId, 'scratch-prepare-failed'));
      continue;
    }
    let prepared;
    try {
      prepared = await scratch.prepare();
    } finally {
      lease.finish();
    }
    if (!prepared.ok) {
      notes.push(droppedNote(seatId, 'scratch-prepare-failed'));
      continue;
    }
    seats.push({ ...candidate, scratch });
  }
  return { seats, notes };
}

function modelAdapterFor(
  seat: PreparedSeat,
  options: OrchestratorTickOptions,
  modelTimeoutMs: number,
  ocmExecutor: CommandExecutorPort,
): OrchestratorModelPort {
  const transport = seat.hostSpec.transport === 'ssh' ? 'ssh' : 'local';
  if (seat.tool === 'agy') {
    return new AgyOrchestratorModelAdapter({
      seatId: seat.seat.id,
      model: seat.seat.model,
      scratchDir: seat.scratch.scratchDir,
      executor: seat.executor,
      writeBrief: seat.scratch.writeBrief,
      timeoutMs: modelTimeoutMs,
      transport,
    });
  }
  const port = opencodePortOf(seat.hostSpec);
  if (port === null) throw new Error('opencode port missing');
  const host: OpencodeOrchestratorHost = {
    transport,
    remotePort: port,
    ...(transport === 'ssh' && seat.hostSpec.sshAlias !== undefined
      ? { sshAlias: seat.hostSpec.sshAlias }
      : {}),
    ...(seat.hostSpec.runner?.authFile !== undefined
      ? { authFile: seat.hostSpec.runner.authFile }
      : {}),
    hostName: seat.hostName,
  };
  // The agent-list reader asks the loopback forward (`<remotePort> + 1` on an ssh
  // host) before `ocm-run` opens a tunnel: the dispatch keeps that forward open.
  // When it is missing this seat is unavailable and the next seat is asked; this
  // file never opens a tunnel.
  const readAgents = createOpencodeAgentListReader({
    host,
    ...(options.agentListFetchImpl !== undefined ? { fetchImpl: options.agentListFetchImpl } : {}),
  });
  return new OpencodeOrchestratorModelAdapter({
    seatId: seat.seat.id,
    model: seat.seat.model,
    agent: OPENCODE_AGENT,
    scratchDir: seat.scratch.scratchDir,
    host,
    executor: ocmExecutor,
    writeSnapshot: seat.scratch.writeSnapshot,
    timeoutMs: modelTimeoutMs,
    readAgents,
  });
}

function sharedSourcePortsOf(runtime: OrchestratorTickRuntime): SharedSourcePorts {
  return Object.fromEntries(
    SHARED_SOURCE_PORTS.filter((name) => runtime[name] !== undefined).map((name) => [name, runtime[name]]),
  );
}

function sourceOptionsOf(
  runtime: OrchestratorTickRuntime,
  policy: ResolvedConductorOrchestratorTickPolicy,
  tickJournal: FileOrchestratorTickJournalAdapter,
): OrchestratorSnapshotSourceAdapterOptions {
  return {
    ...sharedSourcePortsOf(runtime),
    tickJournal,
    ...(runtime.halt !== undefined ? { halt: runtime.halt } : {}),
    ...(runtime.releaseStore !== undefined ? { releaseStore: runtime.releaseStore } : {}),
    ...(runtime.releaseRoot !== undefined ? { releaseRoot: runtime.releaseRoot } : {}),
    ...(runtime.passTrace !== undefined ? { passTrace: runtime.passTrace } : {}),
    ...(runtime.workOrders !== undefined ? { workOrderRepo: runtime.workOrders } : {}),
    hosts: runtime.hosts,
    ...(policy.operatorDir !== null && policy.operatorDir.length > 0
      ? { operatorDir: policy.operatorDir }
      : {}),
    sha256: runtime.sha256,
    retentionDays: policy.keepDays,
    baseBranch: runtime.baseBranch ?? 'main',
    nowIso: runtime.nowIso,
  };
}

interface BuiltSeat {
  readonly candidate: PreparedSeat;
  readonly budgetMs: number;
  readonly adapter: OrchestratorModelPort;
}

function seatOfBuilt(
  built: BuiltSeat,
  ocmExecutor: CommandExecutorPort,
): OrchestratorTickSeat {
  const candidate = built.candidate;
  return {
    seatId: candidate.seat.id,
    tool: candidate.tool,
    model: candidate.seat.model,
    hostName: candidate.hostName,
    worktreeRoot: candidate.worktreeRoot,
    scratchDir: candidate.scratch.scratchDir,
    scratch: candidate.scratch,
    executor: candidate.executor,
    modelExecutor: candidate.tool === 'agy' ? candidate.executor : ocmExecutor,
    modelTimeoutMs: built.budgetMs,
    adapter: built.adapter,
  };
}

/**
 * The budget of one seat: its share of the tick's deadline, never less than
 * the time its own tool needs to start a model. An agy seat that got less
 * than its floor would time out before the model runs, so it gets the floor
 * and the tick's deadline is raised to hold it.
 */
function seatBudgetMs(tool: 'opencode' | 'agy', shareMs: number): number {
  if (tool === 'agy') return Math.max(shareMs, AGY_SEAT_MIN_BUDGET_MS);
  return shareMs;
}

/**
 * Builds the model adapters and shares the deadline only among seats whose
 * adapter could be constructed, so a refused seat never narrows the budget of
 * the usable ones. Every seat keeps at least the budget its tool needs, and
 * the returned total is what the tick's deadline must hold for every seat to
 * reach its model, however long the seats before it take.
 */
function buildUsableSeats(
  prepared: readonly PreparedSeat[],
  options: OrchestratorTickOptions,
  policyDeadlineMs: number,
  ocmExecutor: CommandExecutorPort,
  notes: OrchestratorTickNote[],
): {
  readonly seats: readonly OrchestratorTickSeat[];
  readonly modelTimeoutMs: number;
  readonly requiredMs: number;
} {
  let remaining = prepared;
  while (remaining.length > 0) {
    const shareMs = Math.floor(policyDeadlineMs / remaining.length);
    const built: BuiltSeat[] = [];
    for (const candidate of remaining) {
      const budgetMs = seatBudgetMs(candidate.tool, shareMs);
      try {
        built.push({
          candidate,
          budgetMs,
          adapter: modelAdapterFor(candidate, options, budgetMs, ocmExecutor),
        });
      } catch {
        notes.push(droppedNote(candidate.seat.id, 'model-refused'));
      }
    }
    if (built.length === remaining.length) {
      const budgets = built.map((entry) => entry.budgetMs);
      return {
        seats: built.map((entry) => seatOfBuilt(entry, ocmExecutor)),
        modelTimeoutMs: budgets.reduce((largest, budget) => Math.max(largest, budget), 0),
        requiredMs: budgets.reduce((sum, budget) => sum + budget, 0),
      };
    }
    remaining = built.map((entry) => entry.candidate);
  }
  return { seats: [], modelTimeoutMs: 0, requiredMs: 0 };
}

/** Composes the shadow tick, or `undefined` when the effective mode is off. */
export async function buildOrchestratorTick(
  runtime: OrchestratorTickRuntime,
  options: OrchestratorTickOptions,
): Promise<OrchestratorTickWiring | undefined> {
  const policy = options.policy;
  if (policy.effectiveMode === 'off') return undefined;
  const policyDeadlineMs = policy.timeoutMinutes * MINUTE_MS;
  const stateDir = runtime.stateDir?.trim();
  const durable = stateDir !== undefined && stateDir.length > 0;
  const journal = new FileOrchestratorTickJournalAdapter({
    ...(durable ? { stateDir } : {}),
    isProxy: types.isProxy,
  });
  const sourceOptions = sourceOptionsOf(runtime, policy, journal);
  const source = new OrchestratorSnapshotSourceAdapter(sourceOptions);
  const { seats: prepared, notes } = await prepareCandidates(
    runtime,
    policy,
    options.expectedRepository,
  );
  const ocmExecutor = options.ocmExecutor ?? new LocalExecutor();
  const { seats, modelTimeoutMs, requiredMs } = buildUsableSeats(
    prepared,
    options,
    policyDeadlineMs,
    ocmExecutor,
    notes,
  );
  // The deadline of the tick holds every seat's budget: a seat whose tool needs
  // more than its share of the policy's timeout still reaches its model, and
  // the seats after it keep their own time. On the policy's timeout alone a
  // seat would time out before the model starts, and the tick would answer
  // nothing at all.
  const tickDeadlineMs = Math.max(policyDeadlineMs, requiredMs);
  const finalNotes: readonly OrchestratorTickNote[] =
    seats.length === 0 ? [...notes, { kind: 'chain-empty' } as const] : notes;
  const dependencies: RunOrchestratorTickDependencies | null =
    seats.length === 0
      ? null
      : {
          models: seats.map((seat) => seat.adapter),
          journal,
          nowIso: runtime.nowIso,
          newUlid: runtime.newUlid,
          sha256: (text) => runtime.sha256(new TextEncoder().encode(text)),
          caps: policy.caps,
          modelTimeoutMs,
          tickDeadlineMs,
          redact: redactOrchestratorText,
          decodeJson: options.decodeJson ?? ((payload: string): unknown => JSON.parse(payload) as unknown),
          isProxy: types.isProxy,
        };
  return {
    useCase: dependencies === null ? null : new RunOrchestratorTickUseCase(dependencies),
    dependencies,
    source,
    sourceOptions,
    journal: durable ? 'present' : 'absent',
    notes: finalNotes,
    seats,
    tickDeadlineMs,
    modelTimeoutMs,
  };
}

/** Reads the snapshot source once for one tick. */
export async function readTickInput(
  tick: OrchestratorTickWiring | undefined,
): Promise<OrchestratorSnapshotInput | undefined> {
  if (tick === undefined) return undefined;
  return tick.source.read();
}
