/**
 * Daemon composition (lane DT10b): builds the stores, the merge pass, the tick
 * and status use cases and the deadline-guarded forge probe behind
 * `fleet-v2 daemon tick|status|pause|resume`, and the read-only preflight behind
 * `daemon takeover-check`. Called by the CLI composition root; it performs no I/O at construction and runs no `git` subprocess (every
 * forge read and the probe go through the injected `gh` runner, an argument
 * array without a shell).
 */
import { newUlid } from '../ulid.js';
import { promises as fs } from 'node:fs';
import { types } from 'node:util';

import {
  DaemonEventProjectionAdapter,
  DaemonLeaseAdapter,
  DaemonPauseAdapter,
  DaemonStatusFileAdapter,
  InspectDaemonStatusUseCase,
  MergeNotificationAdapter,
  MergePolicyAdapter,
  MergeVerificationAdapter,
  ChainAttentionAdapter,
  ChainRepositoryAdapter,
  ConductorDriverLeaseAdapter,
  DriverTakeoverPreflightUseCase,
  LegacyDriverProbeAdapter,
  LocalExecutor,
  RefreshChainsUseCase,
  RunDaemonTickUseCase,
  SettleMergeQueueUseCase,
  TrainHealthAttentionAdapter,
  TrainHealthStateReadAdapter,
  WatchTrainHealthUseCase,
  RunMergePassUseCase,
  DecideShadowMergeUseCase,
  KillallHaltMarkerAdapter,
  haltForWorkWithoutModel,
  KillallTrainPauseAdapter,
  computeCallBudget,
  isZonedIsoDateTime,
  mergeQueueRepositoryDigest,
  type CommandExecutorPort,
  type DaemonRepositoryRef,
  type GhForgeMergeReadAdapter,
  type GhInvocationResult,
  type InspectDaemonStatusPort,
  type MergePolicyAnswer,
  type MergePolicyPort,
  type MergePolicySource,
  type MergeForgeActionPort,
  type DecideShadowMergePort,
  MergeQueueRepositoryAdapter,
  SpdSayHostAudibleAlertAdapter,
  type HostAudibleAlertPort,
  type WatchTrainHealthPort,
  type SetDaemonPausePort,
  type SetDaemonPauseRequest,
  type SetDaemonPauseResult,
} from '@fleet/work-execution';
import {
  loadInstallation,
  resolveMergePolicy,
  type FleetInstallationModel,
  type LoadResult,
} from '@fleet/installation';
import {
  OrchestratorRequestRepositoryAdapter,
  type OrchestratorRequestState,
} from '@fleet/operator-coordination';

import { ReplanDigestJob, type ProposeReplanDryRunPort } from '../daemon/replan-digest-job.js';
import type { FleetCliRuntime, FleetCliRuntimeOptions } from '../composition.js';

/** The states of a request that has not ended, counted by the takeover preflight. */
const PENDING_ORCHESTRATOR_REQUEST_STATES: readonly OrchestratorRequestState[] = [
  'queued',
  'claimed',
  'cancel-requested',
  'deferred',
];

export interface CreateDriverTakeoverPreflightInput {
  readonly stateDir: string;
  readonly processPattern: string;
  readonly lockPath: string;
  readonly nowIso: () => string;
  /** Runs the probe's read commands; this host's executor when absent. */
  readonly executor?: CommandExecutorPort;
}

/**
 * The read-only driver takeover preflight: both stores are opened with
 * `readOnly: true`, so nothing is created, locked or quarantined, and the
 * legacy probe runs only its bounded read commands.
 *
 * A lease file that is absent means "no lease" only inside a state directory
 * that is there: a missing directory fails the lease read, which makes the
 * verdict `unknown`.
 */
export function createDriverTakeoverPreflight(
  input: CreateDriverTakeoverPreflightInput,
): Pick<DriverTakeoverPreflightUseCase, 'execute'> {
  const { stateDir, processPattern, lockPath, nowIso } = input;
  const leaseStore = new ConductorDriverLeaseAdapter({ stateDir, readOnly: true });
  const requests = new OrchestratorRequestRepositoryAdapter({ stateDir, readOnly: true });
  return new DriverTakeoverPreflightUseCase({
    lease: {
      read: async () => {
        if (!(await fs.stat(stateDir)).isDirectory()) {
          throw new Error('state-dir-unavailable');
        }
        return await leaseStore.read();
      },
    },
    legacyProbe: new LegacyDriverProbeAdapter({
      executor: input.executor ?? new LocalExecutor(),
      processPattern,
      lockPath,
    }),
    countPendingRequests: async () => {
      const result = await requests.list({ states: PENDING_ORCHESTRATOR_REQUEST_STATES });
      if (result.outcome !== 'ok' || result.truncated) {
        throw new Error('pending-requests-unavailable');
      }
      return result.requests.length;
    },
    nowIso,
  });
}

/** The `gh api rate_limit` probe's normal timeout (plan §3.1); the tick deadline can only shorten it. */
export const FORGE_PROBE_TIMEOUT_MS = 10_000;
/** A larger probe answer is not parsed: it counts as an unreachable forge. */
const MAX_PROBE_STDOUT_BYTES = 65_536;

export interface ComposeDaemonInput {
  readonly stateDir: string | undefined;
  readonly options: FleetCliRuntimeOptions | undefined;
  readonly installationModel: FleetInstallationModel | undefined;
  readonly forgeMode: string | undefined;
  readonly mergeForgeRead: GhForgeMergeReadAdapter;
  readonly mergeQueueRepository: MergeQueueRepositoryAdapter;
  /** The forge's branch-head read for the shadow chain refresh; only the read is taken from it. */
  readonly chainBranchRead: Pick<MergeForgeActionPort, 'readMergeBranchHead'>;
  readonly evidence: Pick<FleetCliRuntime['evidence'], 'inspectAcceptanceEvidence' | 'requestVerification'>;
  readonly conductor: Pick<FleetCliRuntime['conductor'], 'laneRunJournal' | 'halt'>;
  readonly runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** The coordination attention store delegates for chain-refresh attention items (CO8/CO8a). */
  readonly chainAttention: {
    readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
    readonly clearAttentionItem: (
      request: unknown,
      via: 'cli' | 'web' | 'machine',
      actor: string,
    ) => Promise<unknown>;
  };
  /** The coordination attention store delegates for train-health watchdog items (CO-WD5a). */
  readonly trainHealthAttention: {
    readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
    readonly clearAttentionItem: (
      request: unknown,
      via: 'cli' | 'web' | 'machine',
      actor: string,
    ) => Promise<unknown>;
    readonly listAttentionItems: (request: { readonly projectId?: string; readonly state: 'open' }) => Promise<unknown>;
  };
  /** Optional audible alert port; omitted by default so nothing is armed unless explicitly configured. */
  readonly trainHealthAlert?: Pick<HostAudibleAlertPort, 'speak'>;
  /** The optional replan dry-run seam; absent makes the digest job skip cleanly. */
  readonly proposeReplan?: ProposeReplanDryRunPort;
}

export interface ComposedDaemon {
  /** True when the stores persist under a state directory. */
  readonly durable: boolean;
  readonly mergePolicy: MergePolicyPort;
  readonly pause: DaemonPauseAdapter;
  readonly status: DaemonStatusFileAdapter;
  /** The status store opened read-only: `daemon status` never quarantines or mutates disk. */
  readonly statusReadOnly: DaemonStatusFileAdapter;
  /** KA3-1: the killall halt marker, read-only when durable; the daemon never mutates it. */
  readonly killallHalt: KillallHaltMarkerAdapter;
  /** KA3-1: the killall train pause, read-only when durable; the daemon never mutates it. */
  readonly killallTrainPause: KillallTrainPauseAdapter;
  readonly lease: DaemonLeaseAdapter;
  readonly events: DaemonEventProjectionAdapter;
  readonly runMergePass: RunMergePassUseCase;
  /** S1U2: the shadow merge decider behind `merge decide`; no queue writes, no live action. */
  readonly decideShadowMerge: DecideShadowMergePort;
  readonly runDaemonTick: RunDaemonTickUseCase;
  readonly inspectDaemonStatus: InspectDaemonStatusPort;
  readonly setDaemonPause: SetDaemonPausePort;
  /** CO-WD5a: one bounded train-health watchdog pass; no schedule, no I/O at construction. */
  readonly watchTrainHealth: WatchTrainHealthPort;
  /** CO-WD9a: the resolved audible-alert mode; `off` unless the host opts in. */
  readonly audibleAlertMode: 'off' | 'spd-say' | 'invalid';
  readonly probeForge: (input: { readonly nowIso: string; readonly deadlineIso: string }) => Promise<boolean>;
  readonly now: () => string;
  readonly newUlid: () => string;
}

/**
 * The installation load → the merge-policy seam. An invalid file never has its
 * path or errors forwarded: the policy is simply unknown (`installation-invalid`).
 */
export function mergePolicySourceFromLoad(load: LoadResult): MergePolicySource {
  if (load.status === 'invalid') {
    return { outcome: 'invalid', reason: 'installation-invalid' };
  }
  return resolveMergePolicy(load.model.policy ?? {});
}

/** The known policy answer → one daemon repository ref per configured repository. */
export function toDaemonRepositoryRefs(
  answer: Extract<MergePolicyAnswer, { outcome: 'known' }>,
): readonly DaemonRepositoryRef[] {
  return answer.repositories.map((entry) => ({
    owner: entry.owner,
    repo: entry.repo,
    repoDigest: mergeQueueRepositoryDigest(entry),
    projectId: entry.projectId,
    policy: {
      policyRevision: answer.policyRevision,
      shadow: entry.shadow,
      unattended: entry.unattended,
      requiredContexts: [...entry.requiredContexts],
      updateBranch: entry.updateBranch,
      macosProcedure: entry.macosProcedure,
      maxAttempts: entry.maxAttempts,
      checksGraceMinutes: {
        gate: entry.checksGraceMinutes,
        premerge: entry.checksGraceMinutes,
      },
      // EV1b: forward the poster only when present; a null/absent value keeps the
      // policy object byte-identical to pre-EV1b behaviour.
      ...(entry.premergePosterLogin != null ? { premergePosterLogin: entry.premergePosterLogin } : {}),
      // F223B-B2: forward only shadow or live; absent and off keep the object byte-identical.
      ...(entry.landAdoption === 'shadow' || entry.landAdoption === 'live'
        ? { landAdoption: entry.landAdoption }
        : {}),
      veto: {
        mode: entry.veto.mode,
        holdConfidence: entry.veto.holdConfidence,
      },
    },
  }));
}

function refusedPause(reasonCode: 'invalid-request' | 'invalid-clock' | 'pause-write-failed'): SetDaemonPauseResult {
  return { outcome: 'refused', exitCode: 1, reasonCode };
}

/**
 * The chain-refresh mode at composition time, mirroring the merge-policy seam the
 * adapter reads (CO8a): an invalid written mode (`live` or unknown) resolves to
 * `invalid`; `off` is `off` (no chain-refresh job); `shadow` (written or absent)
 * is `shadow`; an unreadable or invalid source answers `shadow` (nothing runs
 * anyway). Never `live`.
 */
function resolveChainRefreshMode(source: MergePolicySource): 'shadow' | 'off' | 'invalid' {
  return source.outcome === 'resolved' ? source.daemon.chainRefresh : 'shadow';
}

/**
 * Reads one own property by descriptor from an environment-like object.
 * Never reads a prototype property, never invokes a getter (`'value' in desc`
 * excludes accessor descriptors) and never throws. The lookup is a single
 * own-descriptor read: constant cost, one key, no traversal.
 */
function ownEnvValue(env: object, key: string): { readonly present: boolean; readonly accessor: boolean; readonly value: unknown } {
  const desc = Object.getOwnPropertyDescriptor(env, key);
  if (desc === undefined) {
    return { present: false, accessor: false, value: undefined };
  }
  if (!('value' in desc)) {
    return { present: true, accessor: true, value: undefined };
  }
  return { present: true, accessor: false, value: desc.value };
}

/**
 * The audible-alert mode from the environment: `spd-say` only on the exact
 * own string value `'spd-say'`; `off` when the key is absent, `undefined` or
 * `''`; `invalid` for everything else (including accessor descriptors).
 *
 * Hostile-input safe and never throws: inside `try/catch` it rejects any
 * non-object source up front and reads a single own data-property descriptor
 * `'FLEET_AUDIBLE_ALERT'` — never an inherited property, never a getter, never
 * a `Proxy` `get` trap. Cost is constant: linear in a capped 1-key lookup.
 */
export function resolveAudibleAlertMode(env: unknown): 'off' | 'spd-say' | 'invalid' {
  try {
    if (typeof env !== 'object' || env === null || Array.isArray(env)) {
      return 'invalid';
    }
    const entry = ownEnvValue(env, 'FLEET_AUDIBLE_ALERT');
    if (entry.accessor) {
      return 'invalid';
    }
    if (!entry.present || entry.value === undefined || entry.value === '') {
      return 'off';
    }
    if (entry.value === 'spd-say') {
      return 'spd-say';
    }
    return 'invalid';
  } catch {
    return 'invalid';
  }
}

/** The same source the merge-policy adapter reads, but synchronously and never thrown. */
function readMergePolicySource(options: FleetCliRuntimeOptions | undefined, installationModel: FleetInstallationModel | undefined): MergePolicySource {
  try {
    if (options?.loadInstallationForMergePolicy !== undefined) {
      return mergePolicySourceFromLoad(options.loadInstallationForMergePolicy());
    }
    if (options?.installation !== undefined) {
      return resolveMergePolicy(installationModel?.policy ?? {});
    }
    return mergePolicySourceFromLoad(loadInstallation({ env: options?.env ?? process.env }));
  } catch {
    return { outcome: 'invalid', reason: 'installation-invalid' };
  }
}

export function composeDaemon(input: ComposeDaemonInput): ComposedDaemon {
  const { stateDir, options, installationModel } = input;
  const durable = stateDir !== undefined && stateDir.trim().length > 0;

  const mergePolicySource = readMergePolicySource(options, installationModel);
  const chainRefreshMode = resolveChainRefreshMode(mergePolicySource);

  const mergePolicy = new MergePolicyAdapter({
    readInstallation: async (): Promise<MergePolicySource> => {
      if (options?.loadInstallationForMergePolicy !== undefined) {
        return mergePolicySourceFromLoad(options.loadInstallationForMergePolicy());
      }
      if (options?.installation !== undefined) {
        return resolveMergePolicy(installationModel?.policy ?? {});
      }
      return mergePolicySourceFromLoad(loadInstallation({ env: options?.env ?? process.env }));
    },
  });

  const pause = new DaemonPauseAdapter({ stateDir });
  const status = new DaemonStatusFileAdapter({ stateDir });
  const statusReadOnly = durable ? new DaemonStatusFileAdapter({ stateDir, readOnly: true }) : status;
  // DT13: the replan-digest job is registered only when a replan dry-run seam is
  // wired in; without one (CR8-lite not yet merged) no such job runs, so a tick
  // with no repository stays a no-op and existing job counts are unchanged.
  const replanDigest = input.proposeReplan !== undefined
    ? new ReplanDigestJob({
        status: statusReadOnly,
        proposeReplan: input.proposeReplan,
      })
    : undefined;
  // KA3-1: the killall marker stores are read-only whenever they are durable,
  // mirroring `statusReadOnly`: the daemon reads the markers, never writes or
  // quarantines them; without a durable state directory they stay in-memory.
  const killallHalt = durable ? new KillallHaltMarkerAdapter({ stateDir, readOnly: true }) : new KillallHaltMarkerAdapter();
  const killallTrainPause = durable
    ? new KillallTrainPauseAdapter({ stateDir, readOnly: true })
    : new KillallTrainPauseAdapter();
  const lease = new DaemonLeaseAdapter({ stateDir });
  const events = new DaemonEventProjectionAdapter({ stateDir });
  const verification = new MergeVerificationAdapter({
    inspector: input.evidence.inspectAcceptanceEvidence,
    requester: input.evidence.requestVerification,
  });
  const notifier = new MergeNotificationAdapter();
  const now = options?.daemonNow ?? (() => new Date().toISOString());
  // Settlement is opt-in through the resolved installation; an invalid or
  // unreadable source leaves it off and builds no use case.
  const settleMergeQueue =
    mergePolicySource.outcome === 'resolved' && mergePolicySource.daemon.settleMergeQueue === 'live'
      ? new SettleMergeQueueUseCase({
          queue: input.mergeQueueRepository,
          forge: input.mergeForgeRead,
          nowIso: now,
          isProxy: types.isProxy,
        })
      : undefined;

  // The daemon calls no model, so a halt of new model work only does not stop it.
  const conductorHalt = haltForWorkWithoutModel(input.conductor.halt);
  const runMergePass = new RunMergePassUseCase({
    queue: input.mergeQueueRepository,
    queueWriter: input.mergeQueueRepository,
    notifier,
    forgeRead: input.mergeForgeRead,
    verification,
    journal: input.conductor.laneRunJournal,
    halt: conductorHalt,
    killallHalt,
    killallTrainPause,
    isProxy: types.isProxy,
    newUlid: () => newUlid(),
    nowIso: now,
  });
  // S1U2: the same collaborators as the pass, minus the queue writer and the
  // notifier. The queue is passed read-only (the decider's `Pick` type admits
  // only `listMergeEntries`) so the decision honours the real queue head.
  const decideShadowMerge = new DecideShadowMergeUseCase({
    queue: input.mergeQueueRepository,
    forgeRead: input.mergeForgeRead,
    verification,
    journal: input.conductor.laneRunJournal,
    halt: conductorHalt,
    isProxy: types.isProxy,
    newUlid: () => newUlid(),
    nowIso: now,
  });
  // CO8/CO8a: the chain-refresh job runs in shadow mode only (an invalid written
  // mode resolves to `invalid`, never `live`; `off` registers no job). The forge facade exposes the
  // branch-head read and refuses every action, so no code path here can merge,
  // push or write to the forge; chain-refresh.sh stays the only merger.
  const shadowForge: MergeForgeActionPort = {
    readMergeBranchHead: (request) => input.chainBranchRead.readMergeBranchHead(request),
    performMergeForgeAction: async () => ({ outcome: 'refused', reason: 'shadow-mode', refusalKind: 'other' }),
    isConfigured: () => true,
  };
  const chainAttention = new ChainAttentionAdapter({
    recordAttentionItem: input.chainAttention.recordAttentionItem,
    clearAttentionItem: (request, via, actor) =>
      input.chainAttention.clearAttentionItem(request, via as 'cli' | 'web' | 'machine', actor),
  });
  const chainRefresh =
    chainRefreshMode === 'shadow'
      ? new RefreshChainsUseCase({
          chains: durable ? new ChainRepositoryAdapter({ stateDir }) : new ChainRepositoryAdapter(),
          forge: shadowForge,
          attention: chainAttention,
          halt: conductorHalt,
          isProxy: types.isProxy,
          now,
          mode: 'shadow',
        })
      : undefined;
  const runDaemonTick = new RunDaemonTickUseCase({
    pause,
    halt: conductorHalt,
    killallHalt,
    killallTrainPause,
    status,
    lease,
    events,
    queue: input.mergeQueueRepository,
    forge: input.mergeForgeRead,
    journal: input.conductor.laneRunJournal,
    mergePass: runMergePass,
    isProxy: types.isProxy,
    ...(chainRefreshMode === 'invalid'
      ? { chainRefreshMode: 'invalid' as const, chainAttention }
      : { chainRefresh }),
    ...(replanDigest !== undefined ? { replanDigest } : {}),
    ...(settleMergeQueue !== undefined ? { settleMergeQueue } : {}),
    now,
    ...(options?.daemonSleep !== undefined ? { sleep: options.daemonSleep } : {}),
    newUlid: () => newUlid(),
  });
  const inspectDaemonStatus = new InspectDaemonStatusUseCase({ status: statusReadOnly, policy: mergePolicy });

  const setDaemonPause: SetDaemonPausePort = {
    async setPause(request: SetDaemonPauseRequest): Promise<SetDaemonPauseResult> {
      let paused: unknown;
      let nowIso: unknown;
      try {
        if (typeof request !== 'object' || request === null || Array.isArray(request)) {
          return refusedPause('invalid-request');
        }
        paused = request.paused;
        nowIso = request.nowIso;
      } catch {
        return refusedPause('invalid-request');
      }
      if (typeof paused !== 'boolean') {
        return refusedPause('invalid-request');
      }
      if (typeof nowIso !== 'string' || !isZonedIsoDateTime(nowIso)) {
        return refusedPause('invalid-clock');
      }
      try {
        const written = await pause.write(paused, nowIso);
        return written.ok
          ? { outcome: 'recorded', exitCode: 0, record: written.record }
          : refusedPause('pause-write-failed');
      } catch {
        return refusedPause('pause-write-failed');
      }
    },
  };

  /** The forge probe (`gh api rate_limit`): true only for a bounded JSON object answer; never throws. */
  const probeForge = async (probe: { readonly nowIso: string; readonly deadlineIso: string }): Promise<boolean> => {
    try {
      if (input.forgeMode !== 'github') {
        return false;
      }
      const budget = computeCallBudget({
        nowIso: probe.nowIso,
        deadlineIso: probe.deadlineIso,
        normalTimeoutMs: FORGE_PROBE_TIMEOUT_MS,
      });
      if (!budget.allowed) {
        return false;
      }
      const result: unknown = await input.runGh(['api', 'rate_limit'], budget.timeoutMs);
      if (typeof result !== 'object' || result === null) {
        return false;
      }
      const { exitCode, stdout } = result as { exitCode?: unknown; stdout?: unknown };
      if (exitCode !== 0 || typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > MAX_PROBE_STDOUT_BYTES) {
        return false;
      }
      const parsed: unknown = JSON.parse(stdout);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  };

  // CO-WD5a: the train-health watchdog reads only through read-only handles,
  // so a corrupt status or queue file is never quarantined by a watch pass.
  // When durable the merge queue is re-opened read-only instead of using the
  // writable repository, whose `listMergeEntries` would quarantine a corrupt
  // queue file on run 1 and let run 2 read ENOENT as an empty queue.
  const queueReadOnly = durable ? new MergeQueueRepositoryAdapter({ stateDir, readOnly: true }) : input.mergeQueueRepository;
  const trainHealthState = new TrainHealthStateReadAdapter({
    status: statusReadOnly,
    queue: queueReadOnly,
    forge: input.mergeForgeRead,
    now,
  });
  const trainHealthAttention = new TrainHealthAttentionAdapter({
    recordAttentionItem: input.trainHealthAttention.recordAttentionItem,
    clearAttentionItem: (request, via, actor) =>
      input.trainHealthAttention.clearAttentionItem(request, via as 'cli' | 'web' | 'machine', actor),
    listAttentionItems: input.trainHealthAttention.listAttentionItems,
  });
  // CO-WD9a: the audible alert is opt-in only. An injected port (tests or an
  // explicit composition input) wins; otherwise the host environment decides
  // via `FLEET_AUDIBLE_ALERT` (default off). Nothing is spawned or probed
  // here: the adapter is only constructed, its `speak` runs later in the pass.
  const injectedAlert = input.trainHealthAlert ?? options?.daemonAudibleAlert;
  const env = options?.env ?? process.env;
  const audibleAlertMode = injectedAlert !== undefined ? 'spd-say' : resolveAudibleAlertMode(env);
  const audibleAlert: Pick<HostAudibleAlertPort, 'speak'> | undefined =
    injectedAlert ?? (audibleAlertMode === 'spd-say' ? new SpdSayHostAudibleAlertAdapter() : undefined);
  const watchTrainHealth = new WatchTrainHealthUseCase({
    state: trainHealthState,
    attention: trainHealthAttention,
    now,
    ...(audibleAlert !== undefined ? { alert: audibleAlert } : {}),
  });

  return {
    durable,
    mergePolicy,
    pause,
    status,
    statusReadOnly,
    killallHalt,
    killallTrainPause,
    lease,
    events,
    runMergePass,
    decideShadowMerge,
    runDaemonTick,
    inspectDaemonStatus,
    setDaemonPause,
    watchTrainHealth,
    audibleAlertMode,
    probeForge,
    now,
    newUlid: () => newUlid(),
  };
}
