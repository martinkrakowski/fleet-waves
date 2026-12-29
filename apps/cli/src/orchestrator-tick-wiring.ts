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

export type OrchestratorTickDropReason =
  | 'seat-id-invalid'
  | 'seat-missing'
  | 'seat-tool-unsupported'
  | 'scratch-missing'
  | 'executor-unavailable'
  | 'worktree-root-missing'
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

/** The ports and identity helpers an orchestrator tick needs, all supplied by the caller. */
export interface OrchestratorTickRuntime {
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
  readonly hosts?: readonly OrchestratorSnapshotHost[];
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
  readonly tickDeadlineMs: number;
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

/** An agy host with a `worktreeHost` uses that host's root, as the lane-runner candidates do. */
function worktreeRootOf(installation: FleetInstallation | undefined, hostName: string): string | null {
  const host = installation?.hosts?.[hostName];
  if (host === undefined) return null;
  const homeName = host.runner?.kind === 'agy' ? host.runner.worktreeHost : undefined;
  const home = homeName === undefined ? host : installation?.hosts?.[homeName];
  if (home?.runner === undefined) return null;
  const root = home.worktreeRoot?.trim();
  return root === undefined || root === '' ? null : root;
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
  const hostName = scratch.host;
  const resolved = runtime.executorForHostName(hostName);
  if (!resolved.ok) return { candidate: null, note: droppedNote(seatId, 'executor-unavailable') };
  const hostSpec = runtime.installation?.hosts?.[hostName];
  const worktreeRoot = worktreeRootOf(runtime.installation, hostName);
  if (hostSpec === undefined || worktreeRoot === null) {
    return { candidate: null, note: droppedNote(seatId, 'worktree-root-missing') };
  }
  if (tool === 'opencode' && opencodePortOf(hostSpec) === null) {
    return { candidate: null, note: droppedNote(seatId, 'port-missing') };
  }
  return {
    candidate: {
      seat,
      tool,
      hostName,
      cloneDir: scratch.cloneDir,
      worktreeRoot,
      hostSpec,
      executor: resolved.executor,
    },
    note: null,
  };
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
    const prepared = await scratch.prepare();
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

function sourceOptionsOf(
  runtime: OrchestratorTickRuntime,
  policy: ResolvedConductorOrchestratorTickPolicy,
): OrchestratorSnapshotSourceAdapterOptions {
  return {
    ...(runtime.halt !== undefined ? { halt: runtime.halt } : {}),
    ...(runtime.releaseStore !== undefined ? { releaseStore: runtime.releaseStore } : {}),
    ...(runtime.releaseRoot !== undefined ? { releaseRoot: runtime.releaseRoot } : {}),
    ...(runtime.passTrace !== undefined ? { passTrace: runtime.passTrace } : {}),
    ...(runtime.workOrders !== undefined ? { workOrderRepo: runtime.workOrders } : {}),
    hosts: runtime.hosts ?? [],
    ...(policy.operatorDir !== null && policy.operatorDir.length > 0
      ? { operatorDir: policy.operatorDir }
      : {}),
    sha256: runtime.sha256,
    retentionDays: policy.keepDays,
    baseBranch: runtime.baseBranch ?? 'main',
    nowIso: runtime.nowIso,
  };
}

/** Composes the shadow tick, or `undefined` when the effective mode is off. */
export async function buildOrchestratorTick(
  runtime: OrchestratorTickRuntime,
  options: OrchestratorTickOptions,
): Promise<OrchestratorTickWiring | undefined> {
  const policy = options.policy;
  if (policy.effectiveMode === 'off') return undefined;
  const tickDeadlineMs = policy.timeoutMinutes * MINUTE_MS;
  const sourceOptions = sourceOptionsOf(runtime, policy);
  const source = new OrchestratorSnapshotSourceAdapter(sourceOptions);
  const stateDir = runtime.stateDir?.trim();
  const durable = stateDir !== undefined && stateDir.length > 0;
  const journal = new FileOrchestratorTickJournalAdapter({
    ...(durable ? { stateDir } : {}),
    isProxy: types.isProxy,
  });
  const { seats: prepared, notes } = await prepareCandidates(
    runtime,
    policy,
    options.expectedRepository,
  );
  const modelTimeoutMs = prepared.length === 0 ? 0 : Math.floor(tickDeadlineMs / prepared.length);
  const ocmExecutor = options.ocmExecutor ?? new LocalExecutor();
  const seats: OrchestratorTickSeat[] = [];
  for (const candidate of prepared) {
    try {
      seats.push({
        seatId: candidate.seat.id,
        tool: candidate.tool,
        model: candidate.seat.model,
        hostName: candidate.hostName,
        worktreeRoot: candidate.worktreeRoot,
        scratchDir: candidate.scratch.scratchDir,
        scratch: candidate.scratch,
        executor: candidate.executor,
        modelExecutor: candidate.tool === 'agy' ? candidate.executor : ocmExecutor,
        modelTimeoutMs,
        adapter: modelAdapterFor(candidate, options, modelTimeoutMs, ocmExecutor),
      });
    } catch {
      notes.push(droppedNote(candidate.seat.id, 'model-refused'));
    }
  }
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
