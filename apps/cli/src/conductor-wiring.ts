/**
 * The conductor's live wiring (lane K7-7): the shared lane-runner candidate
 * reader moved out of `index.ts` and the driver object `conductor run` and
 * `conductor start` act through. `buildLiveConductorDriver` builds objects
 * only — calling `pass.runPass` or `start.startLaneRun` is what acts on lane
 * hosts — so tests can build it freely and never see a dispatch.
 */

import {
  conductorRevision,
  resolveConductorPolicy,
  resolveSeatsPolicy,
  type FleetInstallation,
  type ResolvedConductorPolicy,
} from '@fleet/installation';
import {
  AdvanceLaneRunUseCase,
  CancelPreparedAttemptUseCase,
  ConductorPassTraceAdapter,
  PassMetrics,
  PassPhaseRecorder,
  instrumentPort,
  LaneRunAdmissionAdapter,
  createAdmissionSerializer,
  PrepareFixAttemptUseCase,
  ResumeLaneRunUseCase,
  RegisterWorkOrderUseCase,
  ExpireApprovedWorkOrdersUseCase,
  RunConductorPassUseCase,
  SeatHealthStoreAdapter,
  seatCredentialKeyOf,
  StartLaneRunUseCase,
  createHeldReleaseRecorder,
  sha256HexDigest,
  GitMirrorReceiptCarryEvidenceAdapter,
  mergeQueueRepositoryDigest,
  type AdvanceLaneRunDependencies,
  type AttemptRepositoryAdapter,
  type ConductorDriverLeaseAdapter,
  type ConductorHaltAdapter,
  type ConductorPassTracePort,
  type ExecutionJournalAdapter,
  LaneRunJournalAdapter,
  PreflightRunnerPairsUseCase,
  RunnerPreflightAdapter,
  isPlatformRepository,
  isSeatInactive,
  RUN_JOURNAL_LOCK_WAIT_MS,
  type LaneRunRepositoryAdapter,
  type KillallHaltMarkerPort,
  type LegacyTrainStateReadPort,
  type ReserveExecutionCapacityCandidateHost,
  type RunConductorPassPort,
  type SeatHealthStorePort,
  type StartLaneRunDependencies,
  type StartLaneRunPort,
  type WorkOrderRepositoryAdapter,
  parkCausesOf,
  proxyCreditTransport,
  readInvariantCredit,
  creditFloorUnusableCount,
  createWaitingStartOpenPrCheck,
} from '@fleet/work-execution';

import { isSameModelFamily, underlyingModelFamily, EvidenceArchiveAdapter } from '@fleet/evidence-and-acceptance';

import { baseBranchCiQuestion } from './base-branch-ci.js';
import { createDryRunFakes } from './conductor-dry-run.js';
import { createWaitingStartStep } from './conductor-waiting-starts.js';
import { creditFloorHaltScope } from './conductor-halt-new-work.js';
import { seatHealthStepOf } from './conductor-seat-health.js';
import { isSafeCreditProxyUrl } from './credit-proxy.js';
import { ConductorPassOutcomeStore, passOutcomeStoreOf } from './conductor-pass-outcomes.js';
import { types } from 'node:util';
import { newUlid } from './ulid.js';
import type { FleetCliRuntime } from './composition.js';
import { detachedReviewWiringOf } from './composition/conductor.js';

const CREDIT_FLOOR_MAX_USD = 10_000;

type ConductorCreditFloor = NonNullable<
  ConstructorParameters<typeof RunConductorPassUseCase>[0]['creditFloor']
>;
type CreditFloorOption = Pick<ConductorCreditFloor, 'minUsd' | 'readCredit' | 'configError'> & {
  /** The warning level above the floor; not a number when the configured value is not a plain amount. */
  readonly warnUsd?: number;
};

/** The configured dollar floor, or null when the value is not a plain amount above 0 and at most 10,000. */
export function parseCreditFloorUsd(raw: string): number | null {
  const minUsd = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  return minUsd > 0 && minUsd <= CREDIT_FLOOR_MAX_USD ? minUsd : null;
}

/**
 * The optional pass credit floor of the operator environment. An absent or empty floor leaves the check
 * off; an invalid floor, or a missing or unsafe proxy URL, is a configuration error and fails closed.
 * The returned option never exposes the proxy URL. An invalid warning level leaves the floor as it is.
 */
export function buildCreditFloorOption(
  settings: Readonly<Record<string, string | undefined>> = process.env,
): CreditFloorOption | undefined {
  const raw = settings['FLEET_CREDIT_FLOOR_USD'];
  if (raw === undefined || raw === '') {
    return undefined;
  }
  const minUsd = parseCreditFloorUsd(raw);
  const baseUrl = settings['FLEET_REVIEW_API_BASE_URL']?.trim() ?? '';
  if (minUsd === null || !isSafeCreditProxyUrl(baseUrl)) {
    return { minUsd: minUsd ?? Number.NaN, readCredit: async () => ({ unavailable: true }), configError: true };
  }
  const transport = proxyCreditTransport(baseUrl);
  const rawWarn = settings['FLEET_CREDIT_WARN_USD'] ?? '';
  return {
    minUsd,
    readCredit: (timeoutMs) => readInvariantCredit(transport, timeoutMs),
    ...(rawWarn === '' ? {} : { warnUsd: parseCreditFloorUsd(rawWarn) ?? Number.NaN }),
  };
}

const CREDIT_NOTICE_UNRESOLVED = 'a credit-floor notice was not resolved';

/**
 * Resolve every open notice the credit floor raised for its attention project. An unknown project, an unreadable
 * list and a refused resolve all throw, so the caller tries again. With no warning level configured it also
 * resolves the notices an earlier level left behind.
 */
async function resolveCreditFloorItems(
  runtime: FleetCliRuntime,
  attentionProjectId: (() => Promise<string | null>) | undefined,
  warningConfigured: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const projectId = (await attentionProjectId?.().catch(() => null)) ?? null;
  if (projectId === null) {
    throw new Error(CREDIT_NOTICE_UNRESOLVED);
  }
  await resolveCreditItems(
    runtime,
    projectId,
    (kind) => kind.startsWith('credit-floor-') || (!warningConfigured && kind.startsWith('credit-warning-')),
    signal,
  );
}

/**
 * Resolve the open notices of one project whose kind matches; a refused resolve throws. Each is resolved only at
 * the revision listed, and nothing is resolved from a list that came after the caller stopped waiting, so a late
 * call never closes a notice raised since.
 */
async function resolveCreditItems(
  runtime: FleetCliRuntime,
  projectId: string,
  matches: (kind: string) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const { listAttentionItems, clearAttentionItem } = runtime.coordination;
  const { items } = await listAttentionItems.listAttentionItems({ state: 'open', projectId });
  if (signal?.aborted === true) {
    throw new Error(CREDIT_NOTICE_UNRESOLVED);
  }
  for (const { item, revision } of items) {
    if (item.projectId === projectId && matches(item.kind)) {
      const result = await clearAttentionItem.clearAttentionItem(
        {
          action: 'resolve',
          projectId: item.projectId,
          kind: item.kind,
          subject: item.subject,
          reason: 'resolved',
          expectedRevision: revision,
        },
        'machine',
        'fleet-v2-conductor',
      );
      if (result.outcome === 'refused') {
        throw new Error(CREDIT_NOTICE_UNRESOLVED);
      }
    }
  }
}

/** The warning part of the credit floor, over the stored attention items. */
function creditWarningOf(runtime: FleetCliRuntime, warnUsd: number): NonNullable<ConductorCreditFloor['warning']> {
  return {
    warnUsd,
    hasOpenNotice: async (projectId, kind) => {
      const { items } = await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open', projectId });
      return items.some(({ item }) => item.projectId === projectId && item.kind === kind);
    },
    closeNotices: (projectId, kinds, signal) =>
      resolveCreditItems(runtime, projectId, (kind) => (kinds as readonly string[]).includes(kind), signal),
  };
}

/**
 * The lane-runner hosts of a v2 installation, as the reserve's candidates
 * (H9a2). Only hosts carrying the lane-runner role with a runner block are
 * offered; `maxLanes` defaults to 1 inside the use case when absent. A v1 or
 * absent installation yields `undefined` and keeps the legacy request path.
 * An agy host that names a `worktreeHost` takes its worktree root and review
 * route from that host; everything else is its own.
 */
export function laneRunnerCandidateHosts(
  installation?: FleetInstallation,
): ReserveExecutionCapacityCandidateHost[] | undefined {
  if (installation?.schemaVersion !== 2 || installation.hosts === undefined) {
    return undefined;
  }
  const candidates: ReserveExecutionCapacityCandidateHost[] = [];
  for (const name of Object.keys(installation.hosts)) {
    const host = installation.hosts[name];
    if (!host.roles?.includes('lane-runner') || host.runner === undefined) continue;
    const worktreeHostName = host.runner.kind === 'agy' ? host.runner.worktreeHost : undefined;
    const home = worktreeHostName === undefined ? host : installation.hosts[worktreeHostName];
    if (home?.runner === undefined) continue;
    // KF-14b: a remote review route needs `runner.authFile` over ssh (a
    // deliberate rule of `AttemptReviewLocator.routeFor`); an ssh host
    // without one is marked so the start refuses it before any run.
    const transport = host.transport === 'ssh' ? 'ssh' : 'local';
    const authFile = home.runner.authFile?.trim() ?? '';
    const reviewRoute = home.transport === 'ssh' && authFile === '' ? 'no-auth-file' : 'available';
    candidates.push({
      name,
      kind: host.runner.kind,
      transport,
      sshAlias:
        transport === 'ssh' && host.sshAlias !== undefined && host.sshAlias.trim() !== ''
          ? host.sshAlias
          : null,
      port: typeof host.runner.port === 'number' ? host.runner.port : null,
      maxLanes: host.runner.maxLanes,
      worktreeRoot: home.worktreeRoot,
      reviewRoute,
      // AB-TP3B: rank and availability pass through only when present, so an
      // unranked installation keeps the exact candidate shape it had before.
      ...(host.runner.kind === 'opencode' && host.runner.projects !== undefined
        ? { projects: host.runner.projects }
        : {}),
      ...(host.runner.rank !== undefined ? { rank: host.runner.rank } : {}),
      ...(host.runner.availability !== undefined
        ? { availability: host.runner.availability }
        : {}),
    });
  }
  return candidates;
}

/** The hosts a seat should start on last, asked by the start use case. */
type AvoidHostsFor = NonNullable<StartLaneRunDependencies['avoidHostsFor']>;

/**
 * The marked seat keys of the store, or null when the store cannot be read.
 * A store that throws is a store that cannot be read: no key is marked.
 */
async function markedSeatKeys(store: SeatHealthStorePort): Promise<ReadonlySet<string> | null> {
  try {
    const loaded = await store.load();
    if (loaded.outcome !== 'ok') {
      return null;
    }
    return new Set(loaded.state.marks.map((mark) => mark.key));
  } catch {
    return null;
  }
}

/**
 * The hosts a seat should start on last: the lane-runner hosts whose credential
 * key for that seat is marked in the seat-health store. Composed only behind
 * `policy.seats.skipUnhealthySeatKeys` and a state directory; without either
 * the start asks nothing and the choice is as before. The marks are read on
 * every question, so a mark written after the driver was built is seen; a
 * store that cannot be read answers with no host to avoid, because a mark is
 * advice and never stops a start. The seat-health step of the pass raises the
 * operator's notice about such a store. The dry-run driver starts nothing and
 * asks nothing.
 */
export function avoidHostsWiringOf(
  runtime: FleetCliRuntime,
  stateDir: string | undefined,
): { readonly avoidHostsFor?: AvoidHostsFor } {
  const dir = stateDir?.trim() ?? '';
  if (dir === '' || !resolveSeatsPolicy(runtime.installation?.policy).skipUnhealthySeatKeys) {
    return {};
  }
  const hosts = (laneRunnerCandidateHosts(runtime.installation) ?? []).map((host) => host.name);
  const store = new SeatHealthStoreAdapter({ stateDir: dir });
  return {
    avoidHostsFor: async (seat) => {
      const marked = await markedSeatKeys(store);
      if (marked === null) {
        return [];
      }
      return hosts.filter((host) => {
        const key = seatCredentialKeyOf({ model: seat.model, tool: seat.tool }, host);
        return key !== null && marked.has(key);
      });
    },
  };
}

/**
 * Whether an implementer or fix chain holds a turned-on step for a seat that runs on the agy lane host. An
 * installation that declares no chain for either role says nothing, so it answers true.
 */
export function agyLaneSeatActive(installation: FleetInstallation | undefined, nowIso: string): boolean {
  const steps = [...(installation?.chains?.implementer ?? []), ...(installation?.chains?.fix ?? [])];
  if (steps.length === 0) return true;
  return steps.some((step) => {
    const seat = installation?.seats?.find((candidate) => candidate.id === step.seatId);
    return seat?.tool === 'agy' && !isSeatInactive(step, nowIso) && !isSeatInactive(seat, nowIso);
  });
}

/**
 * F4w: the number of distinct reviewer-chain seats turned on now — neither the
 * step nor the seat inactive, as `isSeatInactive` reads it. No reviewer chain
 * or no active seat gives 0, which the review queue cap reads as off. The
 * caller reads the count at each first start that reaches the cap.
 */
export function activeReviewerSeatCountOf(installation: FleetInstallation | undefined, nowIso: string): number {
  const steps = installation?.chains?.reviewer ?? [];
  const active = new Set<string>();
  for (const step of steps) {
    if (isSeatInactive(step, nowIso)) continue;
    const seat = installation?.seats?.find((candidate) => candidate.id === step.seatId);
    if (seat !== undefined && !isSeatInactive(seat, nowIso)) {
      active.add(step.seatId);
    }
  }
  return active.size;
}

/**
 * IH1b: whether a host may still be offered to the reserve given the runner
 * tunnel's up-set. Only a tunnel-managed `ssh` `opencode` host can ever be
 * excluded by it: a `local` or `agy` host needs no tunnel and is always up.
 * An absent `upHosts` (a port mock without the method) or a `null` answer
 * (the tunnel has not started, e.g. `conductor start`) reads as unrestricted;
 * a throwing call or a non-`Set` answer fails closed, excluding the host.
 */
export function isTunnelHostUp(
  hostName: string,
  tunnelManagedHosts: ReadonlySet<string>,
  upHosts?: () => ReadonlySet<string> | null,
): boolean {
  if (!tunnelManagedHosts.has(hostName)) {
    return true;
  }
  if (typeof upHosts !== 'function') {
    return true;
  }
  let up: ReadonlySet<string> | null;
  try {
    up = upHosts();
  } catch {
    return false;
  }
  if (up === null) {
    return true;
  }
  if (!(up instanceof Set)) {
    return false;
  }
  return up.has(hostName);
}

/**
 * VZ5b: the live driver's pass-trace write side. It equals the use-case
 * default (20_000) and is recorded on each completed pass trace; the dry-run
 * driver never sets a passTrace, so a dry-run writes nothing structurally.
 */
export const LIVE_DISPATCH_STAGGER_MS = 20_000;

/** The conductor driver the CLI loops over: one pass port, the start port, the resolved policy. */
export interface ConductorDriver {
  readonly pass: RunConductorPassPort;
  /** null in the dry-run driver (K7-8): a dry-run starts nothing. */
  readonly start: StartLaneRunPort | null;
  readonly policy: ResolvedConductorPolicy;
  readonly runPolicyRevision: string; // 'policy:conductor@' + conductorRevision(policy)
  /** VZ5b: appends completed pass traces; absent in the dry-run driver. */
  readonly passTrace?: Pick<ConductorPassTracePort, 'append'>;
  /** PF3: measures each pass and its phases; absent in the dry-run driver. */
  readonly passRecorder?: PassPhaseRecorder;
  /** PF3: writes the pass metrics file; absent in the dry-run driver. */
  readonly passMetrics?: PassMetrics;
  /** F281c1: records every pass outcome, ok or failed; absent in the dry-run driver. */
  readonly passOutcomes?: Pick<ConductorPassOutcomeStore, 'append'>;
}

/**
 * The parts every conductor driver shares: the pass use case over the stores
 * and the advance, the start port (null in the dry-run), the resolved policy
 * and its revision. One builder so the live and dry-run drivers never
 * duplicate the pass wiring.
 */
function buildConductorDriver(parts: {
  readonly driverLease: ConductorDriverLeaseAdapter;
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly halt: ConductorHaltAdapter;
  /** LCY4: the killall halt marker the pass reads at start and each admission; absent reads as not halted. */
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'>;
  readonly resume: ResumeLaneRunUseCase;
  readonly advance: AdvanceLaneRunUseCase;
  readonly start: StartLaneRunPort | null;
  readonly policy: ResolvedConductorPolicy;
  readonly runPolicyRevision: string;
  /** Session-start spacing in ms; the dry-run passes 0 because it starts no session. */
  readonly dispatchStaggerMs?: number;
  /** KF-34b: how many live runs one pass advances concurrently; absent = 1. */
  readonly passConcurrency?: number;
  /** PT1a: the stall attention wiring; absent in the dry-run driver, which raises nothing. */
  readonly stall?: Pick<
    ConstructorParameters<typeof RunConductorPassUseCase>[0],
    'stallAttention' | 'workOrderRepo' | 'stallAfterMinutes' | 'orphanPullRequests'
  >;
  /** PF2: the phantom-run guard wiring; absent in the dry-run driver, which probes no host. */
  readonly phantomGuard?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['phantomGuard'];
  /** ORR1: the orphan capacity reservation reaper run on each completed pass; absent in the dry-run driver, which releases nothing. */
  readonly orphanReservations?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['orphanReservations'];
  /** ORR1: how long a pass waits for the reaper; absent uses the use case default. */
  readonly orphanReservationsDeadlineMs?: number;
  /** HLD1b3: the held work-order release run on each non-halted pass; absent in the dry-run driver, which releases nothing. */
  readonly releaseHeldWorkOrders?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['releaseHeldWorkOrders'];
  /** The waiting start step run on each completed pass; absent in the dry-run driver. */
  readonly startWaitingUnits?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['startWaitingUnits'];
  /** C2: the approved work-order expiry run on each non-halted pass; absent in the dry-run driver. */
  readonly expireApprovedWorkOrders?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['expireApprovedWorkOrders'];
  /** C4: the per-(host, runner) preflight run at the start of each non-halted pass; absent in the dry-run driver. */
  readonly preflightRunnerPairs?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['preflightRunnerPairs'];
  /** SPEND-1B: the optional real-credit floor; absent in the dry-run driver. */
  readonly creditFloor?: ConstructorParameters<typeof RunConductorPassUseCase>[0]['creditFloor'];
}): ConductorDriver {
  const pass = new RunConductorPassUseCase({
    driverLease: parts.driverLease,
    runRepo: parts.runRepo,
    runJournal: parts.runJournal,
    halt: parts.halt,
    ...(parts.killallHalt === undefined ? {} : { killallHalt: parts.killallHalt }),
    isProxy: types.isProxy,
    // CB51: a failed driver lease release is one line on stderr; it never changes the pass's error.
    onDriverLeaseReleaseFailure: (error) => {
      const detail = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 200) : 'unknown error';
      process.stderr.write(`conductor: driver lease release failed: ${detail}\n`);
    },
    resume: parts.resume,
    advance: parts.advance,
    ...(parts.dispatchStaggerMs === undefined ? {} : { dispatchStaggerMs: parts.dispatchStaggerMs }),
    ...(parts.passConcurrency === undefined ? {} : { passConcurrency: parts.passConcurrency }),
    ...(parts.stall === undefined ? {} : parts.stall),
    ...(parts.phantomGuard === undefined ? {} : { phantomGuard: parts.phantomGuard }),
    ...(parts.orphanReservations === undefined ? {} : { orphanReservations: parts.orphanReservations }),
    ...(parts.orphanReservationsDeadlineMs === undefined
      ? {}
      : { orphanReservationsDeadlineMs: parts.orphanReservationsDeadlineMs }),
    ...(parts.releaseHeldWorkOrders === undefined ? {} : { releaseHeldWorkOrders: parts.releaseHeldWorkOrders }),
    ...(parts.startWaitingUnits === undefined ? {} : { startWaitingUnits: parts.startWaitingUnits }),
    ...(parts.expireApprovedWorkOrders === undefined ? {} : { expireApprovedWorkOrders: parts.expireApprovedWorkOrders }),
    ...(parts.preflightRunnerPairs === undefined ? {} : { preflightRunnerPairs: parts.preflightRunnerPairs }),
    ...(parts.creditFloor === undefined ? {} : { creditFloor: parts.creditFloor }),
    // B2: one automatic resume per run for an old eligible park, live driver only (the
    // dry-run driver wires no stall port and resumes nothing).
    ...(parts.stall?.stallAfterMinutes === undefined
      ? {}
      : { autoEscalate: { resume: parts.resume, newUlid, afterMinutes: parts.stall.stallAfterMinutes } }),
  });
  return {
    pass,
    start: parts.start,
    policy: parts.policy,
    runPolicyRevision: parts.runPolicyRevision,
  };
}

/**
 * The live driver over the runtime's real ports. Builds objects only; calling
 * `pass.runPass` acts on lane hosts.
 */
/**
 * The gate the live conductor evaluates after collect (KF-12): the composed,
 * predicate-backed instance (`execution.attemptGate`, GP-wire), never the
 * `attempt accept` instance, which has no predicates and answers `unknown`
 * ('Gate predicates are not wired') for every attempt, parking each run.
 */
export function conductorGateOf(runtime: FleetCliRuntime): FleetCliRuntime['execution']['attemptGate'] {
  return runtime.execution.attemptGate;
}

/**
 * The forge repository the merge queue keys its entries by (KS7b): the installation's
 * GitHub owner and repo, v1 or v2. Absent for forge mode `none` or no forge section, so the
 * `merge-enqueue` step stays `not-wired` rather than guessing a repository.
 */
function forgeRepositoryOf(
  installation: FleetCliRuntime['installation'],
): { readonly owner: string; readonly repo: string } | undefined {
  const forge = installation?.forge;
  if (forge === undefined) {
    return undefined;
  }
  if ('mode' in forge) {
    return forge.mode === 'github' ? { owner: forge.owner, repo: forge.repo } : undefined;
  }
  return { owner: forge.owner, repo: forge.repo };
}

/**
 * U6: the receipt-carry evidence wiring: the read-only bare-mirror adapter under
 * the installation's state directory and the repository digest naming the
 * mirror. Empty (no carry; the hold keeps waiting) without a state directory or
 * a forge repository.
 */
function carryWiringOf(
  runtime: FleetCliRuntime,
  stateDir: string | undefined,
): {
  readonly receiptCarryEvidence?: GitMirrorReceiptCarryEvidenceAdapter;
  readonly repositoryDigest?: string;
} {
  const repository = forgeRepositoryOf(runtime.installation);
  if (stateDir === undefined || repository === undefined) {
    return {};
  }
  return {
    receiptCarryEvidence: new GitMirrorReceiptCarryEvidenceAdapter({ stateDir }),
    repositoryDigest: mergeQueueRepositoryDigest(repository),
  };
}

/**
 * One `seat-role-inactive` attention item per role whose every chain seat is turned off, keyed by project,
 * role and kind so a repeat pass refreshes it. Advisory: a failed raise never fails the pass.
 */
export async function raiseRolesWithoutSeat(deps: {
  readonly turnedOffSeats: FleetCliRuntime['execution']['turnedOffSeats'];
  readonly recordAttentionItem: (body: unknown, actor: string) => Promise<unknown>;
  readonly attentionProjectId: () => Promise<string | null>;
  readonly nowIso: string;
}): Promise<void> {
  for (const role of ['implementer', 'fix', 'reviewer'] as const) {
    const { chain, off, reasons } = deps.turnedOffSeats(role, deps.nowIso);
    if (chain.length === 0 || !chain.every((id) => off.includes(id))) {
      continue;
    }
    try {
      const projectId = await deps.attentionProjectId();
      if (projectId === null) {
        return;
      }
      await deps.recordAttentionItem(
        {
          projectId,
          kind: 'seat-role-inactive',
          subject: { kind: 'project', ref: projectId },
          workOrderId: null,
          summary:
            `No active seat for the ${role} role; new lanes wait until one is turned on.` +
            (reasons === undefined ? '' : ` Reasons: ${[...new Set(reasons)].join(', ').slice(0, 500)}`),
        },
        'fleet-v2-conductor',
      );
    } catch {
      // The start refusal stands without the notice.
    }
  }
}

/**
 * Merge train candidates: off unless the operator host sets `FLEET_TRAIN_TITLE_CODE=1`. The train's queue file is
 * read from `FLEET_TRAIN_STATE`, the variable the train itself uses; unset, only the runs are looked at.
 */
function mergeTrainPartnerWiringOf(
  legacyTrainState: Pick<LegacyTrainStateReadPort, 'readLegacyTrainState'>,
): { readonly mergeTrainPartner?: { readonly readQueueLines: () => Promise<readonly string[]> } } {
  if (process.env['FLEET_TRAIN_TITLE_CODE'] !== '1') {
    return {};
  }
  const stateDir = process.env['FLEET_TRAIN_STATE']?.trim() ?? '';
  return {
    mergeTrainPartner: {
      readQueueLines: async () => {
        if (!stateDir.startsWith('/')) {
          return [];
        }
        const { queue } = await legacyTrainState.readLegacyTrainState({ stateDir });
        return queue.status === 'read' ? queue.lines : [];
      },
    },
  };
}

/**
 * `policy.conductor.slowSuites` as the live conductor uses it. `ci` needs the two-phase gate, and it cannot work with
 * merge train candidates: a candidate's first CI run reports no `gate`, which is the result this mode waits for. Either
 * way the conductor refuses to start instead of waiting on every run.
 */
export function slowSuitesInCiOf(policy: { readonly slowSuites: 'local' | 'ci' }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (policy.slowSuites !== 'ci') {
    return false;
  }
  if (env['FLEET_GATE_PHASES'] !== '1') {
    throw new Error("policy.conductor.slowSuites 'ci' needs FLEET_GATE_PHASES=1");
  }
  if (env['FLEET_TRAIN_TITLE_CODE'] === '1') {
    throw new Error("policy.conductor.slowSuites 'ci' cannot be used with FLEET_TRAIN_TITLE_CODE=1");
  }
  return true;
}

export function buildLiveConductorDriver(
  runtime: FleetCliRuntime,
  options: {
    readonly maxActiveRuns: number;
    readonly passConcurrency?: number;
    readonly stateDir?: string;
    /** The checks a moved head must have passed beside a red quality check; absent → such a head only waits. */
    readonly readCiRule?: AdvanceLaneRunDependencies['readCiRule'];
  },
): ConductorDriver {
  const policy = resolveConductorPolicy(runtime.installation?.policy);
  const execution = runtime.execution;
  const conductor = runtime.conductor;
  // Orders already noticed as long-waiting, kept across passes of this driver. It is in memory only: after a
  // restart the keyed item is raised again, and an item the operator had cleared is reopened once.
  const waitNoticed = new Set<string>();
  // One admission object serves both directions (K7-5b): `admit` for a later
  // attempt of a run and `reserveFirst` for `conductor start`. A v1
  // installation has no candidate hosts, so `reserveFirst` refuses `no-host`:
  // the conductor needs a v2 installation's lane-runner hosts, because the
  // reserve is the single authority for worktree paths (owner decision K7-D7).
  const candidateHosts = laneRunnerCandidateHosts(runtime.installation);
  // IH1b: the hosts the runner tunnel set actually manages — the `ssh`
  // `opencode` lane-runner hosts. Only these are ever excluded by the
  // tunnel's up-set; a `local` or `agy` candidate needs no forward.
  const tunnelManagedHosts = new Set(
    (candidateHosts ?? [])
      .filter((host) => host.transport === 'ssh' && host.kind === 'opencode')
      .map((host) => host.name),
  );
  // Everything the live driver pass uses to append (the pass, advance and start) waits 60 s for the journal
  // lock: its appends queue behind each other on a large journal. Every consumer outside the pass, the orphan
  // reaper and the daemon included, keeps the 10 s default so an abandoned append cannot land after its caller's budget. In memory there is one shared store.
  const passRunJournal =
    options.stateDir === undefined || options.stateDir.trim().length === 0
      ? conductor.laneRunJournal
      : new LaneRunJournalAdapter({
          stateDir: options.stateDir,
          lockTimeoutMs: RUN_JOURNAL_LOCK_WAIT_MS,
          verifyFence: (token, nowIso, runId) =>
            runId === null ? Promise.resolve('no-lease') : conductor.laneRunRepository.verifyFence(runId, token, nowIso),
        });
  const admissionSerializer = createAdmissionSerializer(options.stateDir === undefined ? {} : { stateDir: options.stateDir });
  // C4: the zero-slot preflight of every (host, runner) pair; a failing pair is quarantined (that pair only).
  const tunnelUp = (hostName: string): boolean =>
    isTunnelHostUp(hostName, tunnelManagedHosts, runtime.runnerTunnel.upHosts?.bind(runtime.runnerTunnel));
  const attentionProjectId = async (): Promise<string | null> => {
    const profiles = (await runtime.coordination.projectProfileRepository.listProfiles()).filter(
      (profile) => profile.status === 'active',
    );
    const platform = profiles.find((profile) => isPlatformRepository(profile.repository));
    return (platform ?? profiles[0])?.projectId ?? null;
  };
  const preflightPairs = new PreflightRunnerPairsUseCase({
    preflight: new RunnerPreflightAdapter({
      hosts: () => candidateHosts ?? [],
      endpointUp: tunnelUp,
      agySeatActive: () => agyLaneSeatActive(runtime.installation, new Date().toISOString()),
      executionJournal: execution.executionJournal,
      executorForHost: (hostName) => {
        const resolved = execution.executorForHostName(hostName);
        return resolved.ok ? resolved.executor : null;
      },
    }),
    executionJournal: execution.executionJournal,
    recordAttentionItem: conductor.recordAttentionItem,
    attentionProjectId,
  });
  const admission = new LaneRunAdmissionAdapter({
    reserve: execution.reserveExecutionCapacity,
    runRepo: conductor.laneRunRepository,
    runJournal: passRunJournal,
    workOrderRepo: execution.workOrderRepository,
    attemptRepo: execution.attemptRepository,
    executionJournal: execution.executionJournal,
    maxActiveRuns: options.maxActiveRuns,
    profileRead: conductor.profileRead,
    candidateHosts,
    // IH1b: a tunnel-managed `ssh` `opencode` host whose forward is down is
    // excluded at reservation only; every other host kind is never excluded.
    isHostUp: (hostName) =>
      isTunnelHostUp(
        hostName,
        tunnelManagedHosts,
        runtime.runnerTunnel.upHosts?.bind(runtime.runnerTunnel),
      ),
    isPairQuarantined: (pair, nowIso) => preflightPairs.isQuarantinedForAdmission(pair, nowIso),
    // F4w: the review queue cap counts the active reviewer seats at each first start that reaches the cap.
    // With the setting off, no seat count is passed and nothing changes. `reviewQueueDepthOverride` stays unset.
    ...(policy.reviewQueueCap
      ? { reviewSeatCount: () => activeReviewerSeatCountOf(runtime.installation, new Date().toISOString()) }
      : {}),
    // B3: one admission at a time per state directory, so parallel starts do not race check, reserve and re-check.
    admissionSerializer,
    newReservationId: () => 'res-' + conductor.newUlid(),
  });
  // One cancel use case serves the advance's G4e cancel and start's abandon.
  const cancelPreparedAttempt = new CancelPreparedAttemptUseCase({
    attemptRepo: execution.attemptRepository,
    journal: execution.executionJournal,
  });
  // PF3: each port below runs its calls in a named phase of the pass timing.
  const passRecorder = new PassPhaseRecorder();
  const advance = new AdvanceLaneRunUseCase({
    ...(execution.readLateStart === undefined ? {} : { readLateStart: execution.readLateStart }),
    parkCauses: (entries, runId, round) => parkCausesOf(entries, runId, round, types.isProxy),
    runRepo: conductor.laneRunRepository,
    runJournal: passRunJournal,
    attemptRepo: execution.attemptRepository,
    executionJournal: execution.executionJournal,
    artifactPort: execution.attemptArtifact,
    computeDigest: sha256HexDigest,
    reconcileAttempt: instrumentPort(execution.reconcileAttempt, passRecorder, { '*': 'remote-probe' }),
    admission,
    isProxy: types.isProxy,
    newUlid: conductor.newUlid,
    stopGraceMinutes: policy.stopGraceMinutes,
    fixNoProgressCapMinutes: policy.fixNoProgressCapMinutes,
    reviewSeatUnavailableWindowMinutes: policy.reviewSeatUnavailableWindowMinutes,
    codeReviewBesideBriefCheck: policy.codeReviewBesideBriefCheck,
    convergingReviews: policy.convergingReviews,
    perLaneCostCeiling: runtime.installation?.policy?.perLaneCostCeiling,
    dispatchAttempt: execution.dispatchAttempt,
    cancelPreparedAttempt,
    worktreeRecovery: instrumentPort(execution.workspace, passRecorder, { '*': 'remote-probe' }),
    savedEdits: instrumentPort(execution.savedEdits, passRecorder, { '*': 'remote-probe' }),
    // GD1: the same workspace port reads a fix attempt's worktree clean state.
    worktreeInspect: instrumentPort(execution.workspace, passRecorder, { '*': 'remote-probe' }),
    publishedHead: instrumentPort(execution.workspace, passRecorder, { '*': 'remote-probe' }),
    laneRepository: instrumentPort(execution.laneRepository, passRecorder, { '*': 'remote-probe' }),
    installationSchemaVersion: runtime.installation?.schemaVersion,
    stopAttempt: execution.stopAttempt,
    collectAttemptArtifacts: instrumentPort(execution.collectAttemptArtifacts, passRecorder, { '*': 'collect' }),
    commitEditOnlyAttempt: execution.commitEditOnlyAttempt,
    evaluateAttemptGate: instrumentPort(conductorGateOf(runtime), passRecorder, { '*': 'gate-poll' }),
    // GATEPHASE: two-phase conducted gate, off unless the operator host sets `FLEET_GATE_PHASES=1`.
    gatePhases: process.env['FLEET_GATE_PHASES'] === '1',
    ...mergeTrainPartnerWiringOf(execution.legacyTrainState),
    slowSuitesInCi: slowSuitesInCiOf(policy),
    runnerForAttempt: execution.runnerForAttempt,
    reviewRequest: conductor.reviewRequest,
    reviewAssessment: conductor.reviewAssessment,
    gateReceipts: conductor.gateReceipts,
    gateFailingFile: conductor.gateFailingFile,
    // The collect step sizes the head's review diff and parks one no required reviewer role can take.
    attemptDiffFacts: execution.attemptDiffFacts,
    reviewEmbedLimits: conductor.reviewEmbedLimits,
    sameModelFamily: (left, right) =>
      isSameModelFamily(underlyingModelFamily(left), underlyingModelFamily(right)),
    workOrderRepo: execution.workOrderRepository,
    lanePlanRepo: execution.lanePlanRepository,
    // The fix round re-resolves the project's shellTestRunner gate opt-in from the stored profile.
    profileRead: conductor.profileRead,
    workOrderRelease: execution.workOrderRepository,
    prepareFixAttempt: execution.prepareFixAttempt,
    freeSeatBar: execution.freeSeatBar,
    budgetResting: execution.budgetResting,
    turnedOffSeats: execution.turnedOffSeats,
    prepareBrief: execution.prepareBriefPackage,
    // K6-8: the conductor's acceptance, PR, push, merge and park ports.
    acceptanceAssessment: execution.acceptanceAssessment,
    ciState: instrumentPort(conductor.ciState, passRecorder, { '*': 'pr-ops' }),
    // CB41: the CI failure class and quality issues, and the CI-fix round budget (policy.conductor.ciFixRounds).
    ...(conductor.ciFailureDetails === undefined
      ? {}
      : { ciFailureDetails: instrumentPort(conductor.ciFailureDetails, passRecorder, { '*': 'pr-ops' }) }),
    attestAllowOldQualityFindings: policy.attestAllowOldQualityFindings,
    ...(options.readCiRule === undefined ? {} : { readCiRule: options.readCiRule }),
    ciFixRounds: policy.ciFixRounds,
    testsOnlyFixRound: policy.testsOnlyFixRound === true,
    // The brief of a CI-fix round names the merged tree its checks ran on; off unless the operator host sets
    // `FLEET_CI_FIX_MERGED_TREE=1`.
    ...(process.env['FLEET_CI_FIX_MERGED_TREE'] === '1'
      ? { pullRequestMerge: instrumentPort(execution.workspace, passRecorder, { '*': 'remote-probe' }) }
      : {}),
    // An accepted unit that conflicts with `main` only in generated lists is replayed and checked again; off unless
    // the operator host sets `FLEET_LIST_CONFLICT_UPDATE=1`.
    ...(process.env['FLEET_LIST_CONFLICT_UPDATE'] === '1'
      ? { listConflictUpdate: instrumentPort(execution.workspace, passRecorder, { '*': 'remote-probe' }) }
      : {}),
    // The single rerun of a run's failed CI jobs (policy.conductor.ciRerunFailedOnce); off unless the setting is on.
    ciRerunFailedOnce: policy.ciRerunFailedOnce,
    maxSeatParks: policy.maxSeatParks,
    maxDiffLines: policy.maxDiffLines,
    maxDiffFiles: policy.maxDiffFiles,
    ...detachedReviewWiringOf(runtime.installation, options.stateDir),
    forgeRead: instrumentPort(execution.forgeRead, passRecorder, { '*': 'pr-ops' }),
    // CT-2b: the same adapter answers whether a merged PR head contains the lane head.
    forgeAncestry: instrumentPort(execution.forgeRead, passRecorder, { '*': 'pr-ops' }),
    conductorForgeGrant: conductor.conductorForgeGrant,
    executeForgeAction: instrumentPort(execution.executeAuthorizedForgeAction, passRecorder, { '*': 'pr-ops' }),
    enqueueMerge: instrumentPort(execution.enqueueMerge, passRecorder, { '*': 'pr-ops' }),
    mergeQueue: execution.mergeQueueRepository,
    forgeRepository: forgeRepositoryOf(runtime.installation),
    parkNotice: conductor.parkNotice,
    autoMergeEnabled: conductor.autoMergeEnabled,
    // CO21: policy.conductor.premergeMode; absent or malformed resolves to 'human-gate'.
    premergeMode: policy.premergeMode,
    // GD2: the runtime's evidence archive — the fix handover reads failed
    // gate output tails from it.
    evidenceArchive: runtime.evidence.evidenceArchive,
    // U6: the read-only mirror evidence that lets a Tier 2 premerge release
    // carry across a clean base merge. Both need the installation's state
    // directory and forge repository; absent either, the hold keeps waiting.
    ...carryWiringOf(runtime, options.stateDir),
  });
  const baseBranchCi = baseBranchCiQuestion(runtime.installation, execution.forgeRead);
  const start = new StartLaneRunUseCase({
    workOrderRepo: execution.workOrderRepository,
    profileRead: conductor.profileRead,
    ...(baseBranchCi === undefined ? {} : { baseBranchCi }),
    // A start during a credit block would only hold a slot: it is refused as under a halt.
    halt: { read: () => conductor.halt.readForStart(new Date().toISOString()) },
    capacity: admission,
    executionJournal: execution.executionJournal,
    workspace: execution.workspace,
    prepareBrief: execution.prepareBriefPackage,
    attemptRepo: execution.attemptRepository,
    runRepo: conductor.laneRunRepository,
    runJournal: passRunJournal,
    newEntryId: conductor.newUlid,
    reviewFixRounds: policy.reviewFixRounds,
    cancelPreparedAttempt,
    computeDigest: sha256HexDigest,
    isProxy: types.isProxy,
    freeSeatBar: execution.freeSeatBar,
    budgetResting: execution.budgetResting,
    turnedOffSeats: execution.turnedOffSeats,
    seatCatalog: execution.seatCatalog,
    // Tier 1 starts rotate the first-pass seat when `policy.seats.rotate` names it; Tier 2 never does.
    firstPassRotation: {
      enabled: resolveSeatsPolicy(runtime.installation?.policy).rotate.includes('first-pass'),
      commit: execution.commitSeatSelection,
    },
    // Salvage resume is off unless policy.conductor.salvageResume is true.
    salvageResume: { enabled: policy.salvageResume },
    laneRepository: policy.laneRepository,
    laneRepositoryPort: execution.laneRepository,
    // The hosts a seat should start on last, from the seat-health marks; behind
    // the switch and a state directory, the start asks nothing without them.
    ...avoidHostsWiringOf(runtime, options.stateDir),
  });
  const passTrace = new ConductorPassTraceAdapter({
    stateDir: options.stateDir,
    limits: {
      maxActiveRuns: options.maxActiveRuns,
      passConcurrency: options.passConcurrency ?? 1,
      dispatchStaggerMs: LIVE_DISPATCH_STAGGER_MS,
    },
  });
  // HLD1b3: a dedicated register use case (with forge reads and the release journal) for the held release.
  const heldRelease = new RegisterWorkOrderUseCase({
    workOrderRepo: execution.workOrderRepository,
    profileRead: conductor.profileRead,
    lanePlanRepo: execution.lanePlanRepository,
    heldWorkOrderRepo: execution.heldWorkOrderRepository,
    forgeRead: execution.forgeRead,
    runRepo: conductor.laneRunRepository,
    runJournal: passRunJournal,
    attemptRepo: execution.attemptRepository,
    executionJournal: execution.executionJournal,
    computeDigest: sha256HexDigest,
    isProxy: types.isProxy,
    unitSize: runtime.installation?.policy?.unitSize,
    recordHeldRelease: createHeldReleaseRecorder(execution.executionJournal),
  });
  const creditFloor = buildCreditFloorOption();
  // The waiting start step, built once per driver. It starts nothing (`enabled: false`); record cleanup still runs.
  const startWaitingUnits =
    options.stateDir === undefined || options.stateDir.trim().length === 0
      ? undefined
      : createWaitingStartStep({
          stateDir: options.stateDir,
          enabled: false,
          maxPerPass: 3,
          runs: conductor.laneRunRepository,
          start,
          workOrders: execution.workOrderRepository,
          openPrOverlap: createWaitingStartOpenPrCheck(execution.forgeRead),
          runPolicyRevision: 'policy:conductor@' + conductorRevision(policy),
          isProxy: types.isProxy,
          recordAttentionItem: (body, actor) => conductor.recordAttentionItem(body, actor),
          attentionProjectId,
        });
  // The seat-health step, composed once per driver behind policy.seats.skipUnhealthySeatKeys and a state directory.
  const seatHealthStep = seatHealthStepOf(runtime, {
    stateDir: options.stateDir,
    recordAttentionItem: (body, actor) => conductor.recordAttentionItem(body, actor),
    attentionProjectId,
  });
  return {
    ...buildConductorDriver({
      driverLease: conductor.driverLease,
      runRepo: conductor.laneRunRepository,
      runJournal: passRunJournal,
      halt: conductor.halt,
      killallHalt: conductor.killallHalt,
      resume: conductor.resumeLaneRun.withResumePaths(admission),
      advance,
      start,
      policy,
      runPolicyRevision: 'policy:conductor@' + conductorRevision(policy),
      dispatchStaggerMs: LIVE_DISPATCH_STAGGER_MS,
      ...(options.passConcurrency === undefined ? {} : { passConcurrency: options.passConcurrency }),
      stall: {
        stallAttention: conductor.stallAttention,
        workOrderRepo: execution.workOrderRepository,
        stallAfterMinutes: conductor.stallAfterMinutes,
        ...(conductor.orphanPullRequests === undefined ? {} : { orphanPullRequests: conductor.orphanPullRequests }),
      },
      // PF2: one batched existence probe per pass over each active run's recorded worktree host.
      phantomGuard: {
        attemptRepo: execution.attemptRepository,
        worktreeExistence: execution.worktreeExistence,
        graceMinutes: policy.phantomRunGraceMinutes,
      },
      // ORR1: the live reaper (never the dry-run one) releases reservations no attempt backs.
      orphanReservations: conductor.reapOrphanReservations,
      // HLD1b3: held work orders whose blocker has ended are released once per pass.
      releaseHeldWorkOrders: (nowIso) => heldRelease.releaseHeldWorkOrders(nowIso),
      ...(startWaitingUnits === undefined ? {} : { startWaitingUnits }),
      // C4: the per-pair preflight runs once at the start of each non-halted pass.
      // Once per pass, before the preflight: a role with no active seat raises its one attention item, and, behind
      // policy.seats.skipUnhealthySeatKeys, the seat marks are refreshed and at most one marked key probed. Both
      // steps never change the pass result. Seat-health work that outruns its limit stays tracked by the pass.
      preflightRunnerPairs: async (nowIso, track) => {
        await raiseRolesWithoutSeat({
          turnedOffSeats: execution.turnedOffSeats,
          recordAttentionItem: conductor.recordAttentionItem,
          attentionProjectId,
          nowIso,
        });
        if (seatHealthStep !== undefined) {
          await seatHealthStep(nowIso, track);
        }
        return preflightPairs.preflightRunnerPairs(nowIso);
      },
      // SPEND-1B: the live pass checks the real credit floor before admitting any run.
      ...(creditFloor === undefined
        ? {}
        : {
            creditFloor: {
              minUsd: creditFloor.minUsd,
              readCredit: creditFloor.readCredit,
              ...(creditFloor.configError === undefined ? {} : { configError: creditFloor.configError }),
              ...(creditFloor.warnUsd === undefined ? {} : { warning: creditWarningOf(runtime, creditFloor.warnUsd) }),
              ...creditFloorHaltScope(),
              unusableReadings: creditFloorUnusableCount(options.stateDir),
              setHalt: conductor.halt,
              recordAttentionItem: (body, actor) => conductor.recordAttentionItem(body, actor),
              // A method, not an arrow: the project is the one this object names when the pass asks.
              resolveAttentionItems(signal) {
                return resolveCreditFloorItems(runtime, this.attentionProjectId, creditFloor.warnUsd !== undefined, signal);
              },
              attentionProjectId,
            },
          }),
      // C2: approved work orders with no run after the TTL are released once per pass.
      expireApprovedWorkOrders: async (nowIso) => {
        // The TTL never counts halted time: it runs from the last halt change at the earliest.
        const halt = await conductor.halt.read();
        const haltChangedAtIso = halt.state === 'clear' ? halt.record?.changedAtIso : undefined;
        // Nor time an unreadable credit balance blocked: from the last blocked pass, or from now when that is not known.
        const blockedAtIso =
          creditFloor === undefined ? null : await conductor.halt.lastCreditBlockIso().catch(() => nowIso);
        const windowStartIso =
          blockedAtIso !== null && (haltChangedAtIso === undefined || Date.parse(blockedAtIso) > Date.parse(haltChangedAtIso))
            ? blockedAtIso
            : haltChangedAtIso;
        return new ExpireApprovedWorkOrdersUseCase({
          workOrderRepo: execution.workOrderRepository,
          runRepo: conductor.laneRunRepository,
          runJournal: passRunJournal,
          attemptRepo: execution.attemptRepository,
          executionJournal: execution.executionJournal,
          recordAttentionItem: conductor.recordAttentionItem,
          ttlMinutes: policy.workOrders.approvedTtlMinutes,
          maxActiveRuns: options.maxActiveRuns,
          waitAttentionHours: policy.waitAttentionHours,
          waitNoticed,
          exclusive: async (work) => {
            const serialized = await admissionSerializer(work);
            return serialized.outcome === 'ran' ? { outcome: 'ran', value: serialized.value } : { outcome: 'busy' };
          },
        }).expireApprovedWorkOrders(nowIso, windowStartIso);
      },
    }),
    passTrace,
    passRecorder,
    passMetrics: new PassMetrics(options.stateDir),
    passOutcomes: passOutcomeStoreOf(options.stateDir),
  };
}

/** The scratch stores the dry-run driver composes over (K7-8). */
export interface DryRunStores {
  readonly runRepo: LaneRunRepositoryAdapter;
  readonly runJournal: LaneRunJournalAdapter;
  readonly attemptRepo: AttemptRepositoryAdapter;
  readonly executionJournal: ExecutionJournalAdapter;
  readonly workOrderRepo: WorkOrderRepositoryAdapter;
  readonly driverLease: ConductorDriverLeaseAdapter;
  readonly halt: ConductorHaltAdapter;
}

/**
 * The dry-run driver over the scratch stores and recording fakes (K7-8): no
 * executor, no runner, no forge adapter, and no `start` port — a dry-run
 * starts nothing. `policy` resolves as an absent block (the dry-run itself
 * performs no `policy.conductor.enabled` check).
 */
export function buildDryRunConductorDriver(
  stores: DryRunStores,
  options: { readonly maxActiveRuns: number; readonly passConcurrency?: number; readonly nowIso: () => string },
): ConductorDriver {
  const policy = resolveConductorPolicy(undefined);
  const fakes = createDryRunFakes(
    { attemptRepo: stores.attemptRepo, executionJournal: stores.executionJournal },
    options.nowIso,
  );
  const cancelPreparedAttempt = new CancelPreparedAttemptUseCase({
    attemptRepo: stores.attemptRepo,
    journal: stores.executionJournal,
  });
  const resume = new ResumeLaneRunUseCase({
    runRepo: stores.runRepo,
    runJournal: stores.runJournal,
    newUlid,
    forgeRead: fakes.forgeRead,
    attemptRepo: stores.attemptRepo,
  });
  const advance = new AdvanceLaneRunUseCase({
    parkCauses: (entries, runId, round) => parkCausesOf(entries, runId, round, types.isProxy),
    runRepo: stores.runRepo,
    runJournal: stores.runJournal,
    attemptRepo: stores.attemptRepo,
    executionJournal: stores.executionJournal,
    artifactPort: fakes.artifactPort,
    computeDigest: sha256HexDigest,
    reconcileAttempt: fakes.reconcileAttempt,
    admission: fakes.admission,
    isProxy: types.isProxy,
    newUlid,
    stopGraceMinutes: policy.stopGraceMinutes,
    reviewSeatUnavailableWindowMinutes: policy.reviewSeatUnavailableWindowMinutes,
    dispatchAttempt: fakes.dispatchAttempt,
    cancelPreparedAttempt,
    stopAttempt: fakes.stopAttempt,
    collectAttemptArtifacts: fakes.collectAttemptArtifacts,
    commitEditOnlyAttempt: fakes.commitEditOnlyAttempt,
    publishedHead: fakes.publishedHead,
    evaluateAttemptGate: fakes.evaluateAttemptGate,
    runnerForAttempt: fakes.runnerForAttempt,
    reviewRequest: fakes.reviewRequest,
    reviewAssessment: fakes.reviewAssessment,
    sameModelFamily: () => false,
    workOrderRepo: stores.workOrderRepo,
    workOrderRelease: stores.workOrderRepo,
    prepareFixAttempt: new PrepareFixAttemptUseCase({ attemptRepo: stores.attemptRepo }),
    prepareBrief: fakes.prepareBrief,
    // K6-8: the dry-run's recording fakes for the conductor's acting ports.
    acceptanceAssessment: fakes.acceptanceAssessment,
    ciState: fakes.ciState,
    forgeRead: fakes.forgeRead,
    conductorForgeGrant: fakes.conductorForgeGrant,
    executeForgeAction: fakes.executeForgeAction,
    enqueueMerge: fakes.enqueueMerge,
    mergeQueue: fakes.mergeQueue,
    forgeRepository: fakes.forgeRepository,
    parkNotice: fakes.parkNotice,
    autoMergeEnabled: true,
    // The fakes' pre-merge scenario decides whether a dry run waits or merges:
    premergeMode: 'auto-attest',
    // GD2: a real (disposable) archive so the dry run reads failed gate tails.
    evidenceArchive: new EvidenceArchiveAdapter(),
  });
  return buildConductorDriver({
    driverLease: stores.driverLease,
    runRepo: stores.runRepo,
    runJournal: stores.runJournal,
    halt: stores.halt,
    resume,
    advance,
    start: null,
    policy,
    runPolicyRevision: 'policy:conductor@' + conductorRevision(policy),
    // A dry-run starts no session, so it never waits for a session-start turn.
    dispatchStaggerMs: 0,
    ...(options.passConcurrency === undefined ? {} : { passConcurrency: options.passConcurrency }),
  });
}
