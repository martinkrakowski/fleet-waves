/**
 * `fleet-v2 sentinel invariants [--json]`: one bounded, read-only pass of the invariant checks of `INVARIANT_IDS`.
 * It composes read-only stores and the snapshot adapter, never takes the conductor driver lock, and runs
 * under a 60 s overall deadline. Exit codes: 0 when every check is `ok`, 1 when any is `fail` or `unknown`
 * (or the pass was refused), 2 on a usage error.
 *
 * Output discipline: stdout and stderr carry check ids, verdicts, counts, fixed reason codes and ISO times
 * only. A usage error prints a fixed line and the help text and never echoes the rejected argument. The
 * command never throws.
 *
 * Probe configuration lives in the operator environment, never in the command line: FLEET_SENTINEL_DRIVER_UNIT,
 * FLEET_SENTINEL_WORKTREE_CLONE, FLEET_SENTINEL_WORKTREE_LIMIT, FLEET_SENTINEL_WORKTREE_FS (optional),
 * FLEET_SENTINEL_GATE_HOST (optional; `local` or an ssh destination) and FLEET_REVIEW_API_BASE_URL for the
 * provider credit read. FLEET_SENTINEL_STALL_MINUTES (optional, integer 1..10080, default 60) sets INV14's idle
 * window; a set-but-invalid value makes every check `unknown`. FLEET_SENTINEL_JOBS_FILE is the absolute path of the
 * operator's list of scheduled jobs (INV23). A probe without its configuration is `unknown`, never `ok`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { types } from 'node:util';
import { resolveApiReviewSettings } from '@fleet/evidence-and-acceptance';
import { AttentionItemRepositoryAdapter, ClearAttentionItemUseCase, RecordAttentionItemUseCase, type AttentionItemClearVia } from '@fleet/operator-coordination';
import {
  AdvisoryStoreAdapter,
  AttemptRepositoryAdapter,
  ConductorDriverLeaseAdapter,
  ConductorHaltAdapter,
  ConductorPassTraceAdapter,
  DiagnoseInvariantFailureUseCase,
  DoctorAttentionAdapter,
  DoctorNtfyAdapter,
  FileLockTimeoutError,
  FindingsLogJsonlAdapter,
  InvariantJournalAdapter,
  InvariantSnapshotAdapter,
  HeldWorkOrderRepositoryAdapter,
  isZonedIsoDateTime,
  presentDoctorFindings,
  isUnknownInvariantId,
  DEFAULT_INVARIANT_THRESHOLDS,
  unhaltedWaitStartMs,
  type ConductorHaltHistoryRead,
  type ConductorHaltState,
  LANE_RUN_TERMINAL_STATES,
  WorkOrderRepositoryAdapter,
  LaneRunJournalAdapter,
  type LaneRunJournalEntryRecord,
  LaneRunRepositoryAdapter,
  LocalExecutor,
  LunaDoctorDiagnosisAdapter,
  RunInvariantChecksUseCase,
  SshExecutor,
  TelemetryDispositionAdapter,
  createFetchDoctorGenerate,
  dispositionCounts,
  readInvariantCredit,
  readInvariantRunFacts,
  readInvariantActiveRunWorktrees,
  WorktreeExistenceAdapter,
  ExecutorForHost,
  type WorktreeExistencePort,
  latestGateJobKey,
  gateJobKeyHash,
  formatGateHostCensusExcerpt,
  parseGateHostCensus,
  ExecutionJournalAdapter,
  readInvariantSeatStats,
  readRunJournalFenceUsage,
  summarizeReviewerSilence,
  slowestPhaseOf,
  withBlindFailures,
  withFileLock,
  raiseScheduledJobItems,
  readScheduledJobs,
  type CommandExecutorPort,
  type DiagnoseInvariantFailureRequest,
  type DiagnoseInvariantFailureResult,
  type BlindCheck,
  type AdvisoryCondition,
  type ForgeReadPort,
  type InvariantProbeReader,
  type InvariantThresholds,
  type ReviewerAttemptObservation,
  type ReviewerObservationOutcome,
  type ReviewerSilenceSummary,
  type WorkOrderRecord,
  type RunInvariantChecksRequest,
  type RunInvariantChecksResult,
  classifyBaseCi,
  deadWaitOf,
  DEFAULT_BASE_BRANCH,
  ForgeReadAdapter,
  WORK_ORDER_STATES,
} from '@fleet/work-execution';

import { assessConfigHealth, loadInstallation, resolveConductorPolicy, resolveMergePolicy, resolveSentinelPolicy, resolveTelemetryPolicy, type ConfigHealth, type LoadResult, type PolicySection } from '@fleet/installation';

import { runGhSubprocess } from './composition/subprocess.js';
import { CliUsageError } from './commands/payload.js';
import { resolveGateJobsOptions } from './gate-jobs-root.js';
import { creditTransportFrom } from './credit-proxy.js';
import { GH_BINARY_CANDIDATES } from './gh-binary.js';
import { denseList, ownData, readGateRepeatFailures } from './sentinel-gate-failures.js';
import { START_REFUSED_KIND } from './start-refusal-notice.js';
import { ADVISORIES_HELP_LINES, advisoriesCommand, advisoriesHelpRequested, advisoryCommand } from './sentinel-advisories.js';
import type { CliIo } from './index.js';

export const SENTINEL_HELP = `Usage: fleet-v2 sentinel invariants [--json] [--doctor] (state: --state-dir <dir> or FLEET_STATE_DIR)
  sentinel invariants [--json]            run the invariant checks once, read-only
  sentinel invariants --doctor [--json]   also ask the Lane Doctor about failed checks (suggest only: it records a finding and an attention item and changes nothing)
                                          and records one attention item for each finding about a scheduled job (INV23)
  sentinel findings [--json]              list the doctor findings of the last 24 hours (newest 200), claim rows that were answered hidden; runs no check
${ADVISORIES_HELP_LINES.join('\n')}
Exit codes: 0 all checks ok, 1 any check failed or unknown (or the pass was refused), 2 usage error. The doctor never changes the exit code.`;

/** The overall deadline of one pass, in milliseconds. */
export const SENTINEL_DEADLINE_MS = 60_000;

/** The deadline of the optional doctor pass that follows, in milliseconds. */
export const SENTINEL_DOCTOR_DEADLINE_MS = 120_000;

/** How long a doctor pass waits for another pass's lock, in milliseconds. */
const DOCTOR_LOCK_WAIT_MS = 2000;

/** The Lane Doctor's project id when none is configured. */
const DEFAULT_DOCTOR_PROJECT_ID = 'fleet-v2';

const MAX_ARGV = 16;
const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];
const SAFE_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_ISO = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,16}(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

/** The look-back and the row cap of `sentinel findings`. */
const FINDINGS_WINDOW_MS = 24 * 60 * 60_000;
const FINDINGS_MAX_ITEMS = 200;
const SAFE_EVIDENCE = /^[A-Za-z0-9=:._\- /@]{0,200}$/;

/** The state and times of one stored advisory, without its ids or other text. */
function advisoryAgeRow(
  record: Pick<AdvisoryCondition, 'state' | 'openedAtIso' | 'actingAtIso'>,
): Pick<AdvisoryCondition, 'state' | 'openedAtIso' | 'actingAtIso'> {
  return { state: record.state, openedAtIso: record.openedAtIso, actingAtIso: record.actingAtIso };
}

export interface SentinelCliOptions {
  readonly stateDir?: string;
  readonly now?: () => string;
  /** The environment the probes are configured from; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Replaces the composed pass (tests only). */
  readonly run?: (request: RunInvariantChecksRequest) => Promise<RunInvariantChecksResult>;
  /** Replaces the composed doctor pass (tests only). */
  readonly doctor?: (request: DiagnoseInvariantFailureRequest) => Promise<DiagnoseInvariantFailureResult>;
  /** The credit transport (tests only); production reads the key proxy named by FLEET_REVIEW_API_BASE_URL. */
  /** Replaces the installation loader (tests only). */
  readonly loadInstallation?: () => LoadResult;
  readonly creditTransport?: (timeoutMs: number) => Promise<unknown>;
  /** INV10's existence probe (tests only); production resolves each recorded host through the installation. */
  readonly worktreeExistence?: WorktreeExistencePort;
  /** The gate-host census transport (tests only); production reads FLEET_SENTINEL_GATE_HOST. */
  readonly gateHostExecutor?: CommandExecutorPort;
  /** INV17's forge read (tests only); production reads the installation's GitHub forge through the reviewed gh binary. */
  readonly forgeRead?: Pick<ForgeReadPort, 'readBaseBranchCiState'>;
}

function isValidArgv(argv: unknown): argv is readonly string[] {
  try {
    if (!Array.isArray(argv) || argv.length > MAX_ARGV) return false;
    for (let index = 0; index < argv.length; index += 1) {
      if (!Object.hasOwn(argv, index) || typeof argv[index] !== 'string') return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** True when argv asks for help: `help`, `--help`, `-h`, `invariants --help|-h`, or the advisory help forms. Never throws. */
export function sentinelHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first)) return true;
    if (first === 'invariants' && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h')) return true;
    return advisoriesHelpRequested(argv);
  } catch {
    return false;
  }
}

function usage(io: CliIo): number {
  io.stderr(`Invalid sentinel arguments\n${SENTINEL_HELP}\n`);
  return 2;
}

function safeText(value: unknown, pattern: RegExp, fallback: string): string {
  return typeof value === 'string' && pattern.test(value) ? value : fallback;
}

function envValue(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * The environment of the driver-unit probes: the executor's usual host variables plus XDG_RUNTIME_DIR
 * (a directory path, not a credential), which a `systemctl --user` call needs to reach the user manager.
 */
export function driverUnitEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_RUNTIME_DIR']) {
    const value = env[key] ?? process.env[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

/** The host gate-slot settings, in the names and with the defaults `bin/gate-slot` reads. */
const GATE_SLOT_DEFAULT_COUNT = 8;
const GATE_SLOT_DEFAULT_LOCK_DIR = '/tmp';

/** The shape the snapshot adapter accepts for the lock directory: absolute, plain characters, no `..`. */
const GATE_SLOT_LOCK_DIR_PATTERN = /^\/[A-Za-z0-9_@%+=:,./-]{0,255}$/;

/**
 * The host-wide gate-slot count and lock directory the sentinel reads, taken from the variables
 * `bin/gate-slot` itself reads (`FLEET_V2_GATE_SLOTS`, default 8, and `FLEET_V2_GATE_LOCK_DIR`, default
 * `/tmp`; an empty value is the default). `null` when either value is one `bin/gate-slot` would refuse or
 * the adapter cannot use (a count that is not a positive integer without a leading zero, or over 64; a
 * directory that is not an absolute plain path without `..`): the gating reading is then unknown, never ok.
 */
export function gateSlotSettings(
  env: Readonly<Record<string, string | undefined>>,
): { readonly gateSlotCount: number; readonly gateSlotLockDir: string } | null {
  const slots = envValue(env, 'FLEET_V2_GATE_SLOTS');
  let gateSlotCount = GATE_SLOT_DEFAULT_COUNT;
  if (slots !== undefined) {
    if (!/^[1-9][0-9]*$/.test(slots)) return null;
    gateSlotCount = Number(slots);
  }
  if (gateSlotCount > 64) return null;
  const gateSlotLockDir = envValue(env, 'FLEET_V2_GATE_LOCK_DIR') ?? GATE_SLOT_DEFAULT_LOCK_DIR;
  if (!GATE_SLOT_LOCK_DIR_PATTERN.test(gateSlotLockDir) || gateSlotLockDir.includes('..')) return null;
  return { gateSlotCount, gateSlotLockDir };
}

const BACKLOG_MAX_RECORDS = 4096;
/** Per run, never for the whole journal. */
const BACKLOG_MAX_JOURNAL_ENTRIES = 100_000;

interface RunStores {
  readonly runRepo: Pick<LaneRunRepositoryAdapter, 'list'>;
  readonly runJournal: Pick<LaneRunJournalAdapter, 'listForRun' | 'listForRuns'>;
}

/** The listed runs and their journals, read once and shared by the readers of one pass; `null` when unreadable. */
interface RunSnapshot {
  readonly listing: RunListing;
  readonly journals: ReadonlyMap<string, readonly unknown[]>;
}

async function loadRunSnapshot(stores: RunStores): Promise<RunSnapshot | null> {
  const listing = listRuns(await stores.runRepo.list());
  if (listing === null) return null;
  const journals = await readRunJournals(stores.runJournal, listing.runIds);
  return journals === null ? null : { listing, journals };
}

/** The per-run lists `loadRunSnapshot` needs, taken from one read of the whole journal. */
function perRunLists(readAll: () => ReturnType<LaneRunJournalAdapter['listAll']>): RunStores['runJournal'] {
  return {
    listForRun: async (runId) => (await readAll()).filter((entry) => entry.runId === runId),
    listForRuns: async (runIds) => {
      const grouped = new Map<string, LaneRunJournalEntryRecord[]>(runIds.map((runId) => [runId, []]));
      for (const entry of await readAll()) {
        if (entry.runId !== null) grouped.get(entry.runId)?.push(entry);
      }
      return grouped;
    },
  };
}

interface ActiveRunsBacklogDeps {
  readonly loadRuns: () => Promise<RunSnapshot | null>;
  readonly readJournalEntries: () => Promise<unknown>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryAdapter, 'listWorkOrdersByProject'>;
  readonly heldOrderRepo: Pick<HeldWorkOrderRepositoryAdapter, 'listHeldWorkOrders'>;
}

interface ActiveRunsBacklog {
  activeRuns: number;
  lastActiveRunAtIso: string | null;
  parked: number;
  held: number;
  queued: number;
}

interface RunListing {
  readonly runIds: string[];
  readonly runInfo: { runId: string; parked: boolean; tier: number; attemptIds: readonly string[] | null }[];
  readonly orderIdsWithRun: Set<string>;
}

/** A run's attempt ids, or `null` when the list is unreadable: only the reading that needs it is then unavailable. */
function attemptIdList(value: unknown): readonly string[] | null {
  const ids = denseList(value, BACKLOG_MAX_RECORDS);
  return ids !== null && ids.every((id): id is string => typeof id === 'string' && id !== '') ? ids : null;
}

function listRuns(value: unknown): RunListing | null {
  const runs = denseList(value, BACKLOG_MAX_RECORDS);
  if (runs === null) return null;
  const listing: RunListing = { runIds: [], runInfo: [], orderIdsWithRun: new Set<string>() };
  for (const run of runs) {
    const runId = ownData(run, 'runId');
    const workOrderId = ownData(run, 'workOrderId');
    const tier = ownData(run, 'tier');
    if (typeof runId !== 'string' || runId === '' || typeof workOrderId !== 'string' || !Number.isInteger(tier)) return null;
    const parked = ownData(run, 'parked');
    listing.runIds.push(runId);
    listing.runInfo.push({
      runId,
      parked: parked !== null && parked !== undefined,
      tier: tier as number,
      attemptIds: attemptIdList(ownData(run, 'attemptIds')),
    });
    listing.orderIdsWithRun.add(workOrderId);
  }
  return listing;
}

async function readRunJournals(
  runJournal: RunStores['runJournal'],
  runIds: readonly string[],
): Promise<ReadonlyMap<string, readonly unknown[]> | null> {
  if (runIds.length === 0) {
    // listForRuns([]) answers without touching the store; this read makes a corrupt journal reject.
    await runJournal.listForRun('');
  }
  if (typeof runJournal.listForRuns === 'function') {
    const read: unknown = await runJournal.listForRuns(runIds);
    if (!(read instanceof Map) || !runIds.every((id) => read.has(id))) return null;
    return read as ReadonlyMap<string, readonly unknown[]>;
  }
  const map = new Map<string, readonly unknown[]>();
  for (const runId of runIds) {
    const entries = denseList(await runJournal.listForRun(runId), BACKLOG_MAX_JOURNAL_ENTRIES);
    if (entries === null) return null;
    map.set(runId, entries);
  }
  return map;
}

/** A run's state is its last `conduct` entry; a run with none is `ready`. `null` when an entry is malformed. */
function journaledRunState(entries: readonly unknown[]): string | null {
  let state = 'ready';
  for (const entry of entries) {
    const kind = ownData(entry, 'kind');
    if (typeof kind !== 'string' || kind === '' || !isZonedIsoDateTime(ownData(entry, 'recordedAtIso'))) return null;
    if (kind !== 'conduct') continue;
    const entryState = ownData(entry, 'state');
    if (typeof entryState !== 'string') return null;
    state = entryState;
  }
  return state;
}

function countRuns(
  runInfo: RunListing['runInfo'],
  journals: ReadonlyMap<string, readonly unknown[]>,
): { activeRuns: number; parked: number; queued: number } | null {
  const terminal: readonly string[] = LANE_RUN_TERMINAL_STATES;
  const counts = { activeRuns: 0, parked: 0, queued: 0 };
  for (const run of runInfo) {
    const entries = denseList(journals.get(run.runId), BACKLOG_MAX_JOURNAL_ENTRIES);
    if (entries === null) return null;
    const state = journaledRunState(entries);
    if (state === null) return null;
    if (terminal.includes(state)) continue;
    if (run.parked || state === 'parked') counts.parked += 1;
    else if (state === 'ready') counts.queued += 1;
    else counts.activeRuns += 1;
  }
  return counts;
}

const PENDING_RUNS_MAX_ITEMS = 256;
const PREMERGE_HOLD_STATES: readonly string[] = ['awaiting-premerge', 'merging'];

export interface PendingRuns {
  readonly premergePending: readonly { readonly sinceIso: string }[];
  readonly parked: readonly { readonly parkedSinceIso: string }[];
}

/** A run's latest `conduct` entry: where it sits, its state and its time (null when the time is not a valid ISO string). */
function lastConductEntry(
  entries: readonly unknown[],
): { readonly index: number; readonly state: string; readonly recordedAtIso: string | null } | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (ownData(entries[index], 'kind') !== 'conduct') continue;
    const state = ownData(entries[index], 'state');
    if (typeof state !== 'string') return null;
    const at = ownData(entries[index], 'recordedAtIso');
    return { index, state, recordedAtIso: isZonedIsoDateTime(at) ? at : null };
  }
  return null;
}

/**
 * A `premerge-success` after the last conduct entry that is neither parked nor merging: a run that posted success,
 * parked for an owner merge and resumed into merging reuses that success rather than journalling another.
 */
function premergeSucceededSinceHold(entries: readonly unknown[]): boolean {
  let anchor = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (ownData(entries[index], 'kind') !== 'conduct') continue;
    const state = ownData(entries[index], 'state');
    if (state !== 'parked' && state !== 'merging') {
      anchor = index;
      break;
    }
  }
  for (let at = anchor + 1; at < entries.length; at += 1) {
    if (ownData(entries[at], 'kind') === 'result' && ownData(entries[at], 'reasonCode') === 'premerge-success') return true;
  }
  return false;
}

function oldestFirst<T>(rows: readonly T[], at: (row: T) => string): readonly T[] {
  return [...rows].sort((a, b) => Date.parse(at(a)) - Date.parse(at(b))).slice(0, PENDING_RUNS_MAX_ITEMS);
}

/**
 * INV15 and INV16's readings, from the read-only run and journal stores. A Tier 2 run is pending when its latest
 * conduct state is awaiting-premerge or merging with no premerge-success result journalled after that entry, and
 * its wait starts at that entry. A parked run is one journalled as parked or flagged parked; it needs a valid
 * conduct time, and without one the reading is null (unavailable), never a guessed time. Own data only.
 */
export async function readPendingRuns(stores: RunStores): Promise<PendingRuns | null> {
  return pendingRunsFrom(await loadRunSnapshot(stores));
}

function pendingRunsFrom(snapshot: RunSnapshot | null): PendingRuns | null {
  if (snapshot === null) return null;
  const { listing, journals } = snapshot;
  const terminal: readonly string[] = LANE_RUN_TERMINAL_STATES;
  const premergePending: { sinceIso: string }[] = [];
  const parked: { parkedSinceIso: string }[] = [];
  for (const run of listing.runInfo) {
    const entries = denseList(journals.get(run.runId), BACKLOG_MAX_JOURNAL_ENTRIES);
    if (entries === null) return null;
    const state = journaledRunState(entries);
    if (state === null) return null;
    if (terminal.includes(state)) continue;
    const last = lastConductEntry(entries);
    if (run.parked || state === 'parked') {
      if (last === null || last.recordedAtIso === null) return null;
      parked.push({ parkedSinceIso: last.recordedAtIso });
      continue;
    }
    if (run.tier !== 2 || !PREMERGE_HOLD_STATES.includes(state)) continue;
    if (last === null || last.recordedAtIso === null || premergeSucceededSinceHold(entries)) continue;
    premergePending.push({ sinceIso: last.recordedAtIso });
  }
  return {
    premergePending: oldestFirst(premergePending, (row) => row.sinceIso),
    parked: oldestFirst(parked, (row) => row.parkedSinceIso),
  };
}

const BACKLOG_MAX_JOURNAL_BYTES = 256 * 1024 * 1024;

/** Refuses a run journal that is not a plain file (a link included) or is too large; an absent one is empty. */
export async function requirePlainJournal(stateDir: string): Promise<void> {
  const info = await lstat(join(stateDir, 'run-journal.json')).catch((error: unknown) => {
    if (ownData(error, 'code') === 'ENOENT') return null;
    throw error;
  });
  if (info !== null && !info.isFile()) throw new Error('run journal file is not a plain file');
  if (info !== null && info.size > BACKLOG_MAX_JOURNAL_BYTES) throw new Error('run journal too large');
}

/**
 * The newest `recordedAtIso` over every journal entry, whether or not its run is listed. The caller sets that
 * time and nothing orders it, so no entry is skipped; only the file's size is bounded, never its number of entries.
 */
function latestJournalIso(entries: unknown): { iso: string | null } | null {
  if (!Array.isArray(entries) || types.isProxy(entries)) return null;
  let lastMs = Number.NEGATIVE_INFINITY;
  let lastIso: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const at = ownData(ownData(entries, String(index)), 'recordedAtIso');
    if (!isZonedIsoDateTime(at)) return null;
    const atMs = Date.parse(at);
    if (atMs > lastMs) {
      lastMs = atMs;
      lastIso = at;
    }
  }
  return { iso: lastIso };
}

async function countHeld(heldOrderRepo: ActiveRunsBacklogDeps['heldOrderRepo']): Promise<number | null> {
  const listed = await heldOrderRepo.listHeldWorkOrders();
  if (ownData(listed, 'outcome') !== 'ok') return null;
  const records = denseList(ownData(listed, 'records'), BACKLOG_MAX_RECORDS);
  if (records === null) return null;
  const heldIds = new Set<string>();
  for (const record of records) {
    const id = ownData(record, 'workOrderId');
    if (typeof id !== 'string') return null;
    heldIds.add(id);
  }
  return heldIds.size;
}

async function countQueuedOrders(
  workOrderRepo: ActiveRunsBacklogDeps['workOrderRepo'],
  orderIdsWithRun: ReadonlySet<string>,
): Promise<number | null> {
  const orders = denseList(await workOrderRepo.listWorkOrdersByProject(), BACKLOG_MAX_RECORDS);
  if (orders === null) return null;
  let queued = 0;
  for (const order of orders) {
    const id = ownData(order, 'id');
    const state = ownData(order, 'state');
    if (typeof id !== 'string' || typeof state !== 'string') return null;
    if (state === 'merged' || state === 'stopped' || orderIdsWithRun.has(id)) continue;
    queued += 1;
  }
  return queued;
}

/**
 * INV14's reading: active runs (live, not parked, not waiting to start), the newest journaled timestamp of the
 * whole journal (not only the listed runs'), and the backlog (parked runs, held work orders, queued
 * units: a `ready` run, or a live work order with no run).
 * Own data properties only; `null` when any store or record cannot be read.
 */
export async function readActiveRunsBacklog(deps: ActiveRunsBacklogDeps): Promise<ActiveRunsBacklog | null> {
  const snapshot = await deps.loadRuns();
  if (snapshot === null) return null;
  const { listing, journals } = snapshot;
  const runCounts = countRuns(listing.runInfo, journals);
  if (runCounts === null) return null;
  const latest = latestJournalIso(await deps.readJournalEntries());
  if (latest === null) return null;
  const held = await countHeld(deps.heldOrderRepo);
  if (held === null) return null;
  const orders = await countQueuedOrders(deps.workOrderRepo, listing.orderIdsWithRun);
  if (orders === null) return null;
  return {
    activeRuns: runCounts.activeRuns,
    lastActiveRunAtIso: latest.iso,
    parked: runCounts.parked,
    held,
    queued: runCounts.queued + orders,
  };
}

const UNAVAILABLE_PROBE = { unavailable: true } as const;

const STRANDED_WORK_ORDERS_MAX_ROWS = 64;
/** The most record comparisons one reading spends on dead waits; it keeps the event loop free for the pass deadline. */
const DEAD_WAIT_MAX_COMPARISONS = 2_000_000;

export type StrandedWorkOrderCode = 'dead-prerequisite' | 'never-started' | 'start-refused' | 'wait-unknown';

/** One approved work order that nothing will start: its id, the reason, and when its wait began. */
export interface StrandedWorkOrderRow {
  readonly workOrderId: string;
  readonly code: StrandedWorkOrderCode;
  readonly sinceIso: string;
}

export interface StrandedWorkOrdersDeps {
  /** The pass's own run listing, already loaded and shared with the other readers of the pass. */
  readonly loadRuns: () => Promise<{ readonly listing: { readonly orderIdsWithRun: ReadonlySet<string> } } | null>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryAdapter, 'listWorkOrdersByProject'>;
  readonly heldOrderRepo: Pick<HeldWorkOrderRepositoryAdapter, 'listHeldWorkOrders'>;
  /** The open attention items: a start refused for its brief is recorded there, at its work order. */
  readonly attentionRepo: Pick<AttentionItemRepositoryAdapter, 'list'>;
  /** The conductor's halt marker, its credit block and the changes of the marker beside it. */
  readonly halt: Pick<ConductorHaltAdapter, 'readForStart' | 'lastCreditBlockIso'> &
    Partial<Pick<ConductorHaltAdapter, 'readHistory'>>;
  /** INV24's limit in minutes for a never-started order. */
  readonly strandedOrderMinutes: number;
  readonly nowIso: string;
}

/**
 * An optional own field of a record: `undefined` when the property is absent, `null` when it is present but
 * not readable own data. An accessor is never run and never read as a value, so a field behind one is
 * unknown, not absent: reading it as absent would hide the successor a plan reference or a superseded id
 * names, and report a dead wait instead of an unreadable record.
 */
function optionalOwnData(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null || types.isProxy(record)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) return undefined;
  return 'value' in descriptor ? descriptor.value : null;
}

/** An optional own string field: absent is `undefined`, a present non-string is `null` (unreadable). */
function optionalOwnString(record: unknown, key: string): string | undefined | null {
  const value = optionalOwnData(record, key);
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

/** A plain copy of an optional own plan reference, `undefined` when absent, `null` when malformed. */
function readablePlanRef(record: unknown): WorkOrderRecord['planRef'] | null {
  const planRef = optionalOwnData(record, 'planRef');
  if (planRef === undefined) return undefined;
  if (typeof planRef !== 'object' || planRef === null || types.isProxy(planRef)) return null;
  const projectId = ownData(planRef, 'projectId');
  const planId = ownData(planRef, 'planId');
  const laneId = ownData(planRef, 'laneId');
  if (typeof projectId !== 'string' || typeof planId !== 'string' || typeof laneId !== 'string') return null;
  return { projectId, planId, laneId };
}

/**
 * A plain copy of one work order record, made from own data properties only, or null when a field the
 * dead-wait reading compares or parses is not readable own data of the right type: id, state, project,
 * task, lane, prerequisite list, creation or update time, plan reference or superseded order. The copy
 * carries only checked values set explicitly, so no getter of the original runs later, and an optional
 * field behind an accessor is unreadable, never absent.
 */
function readableOrder(record: unknown): WorkOrderRecord | null {
  const id = ownData(record, 'id');
  const state = ownData(record, 'state');
  const updatedAtIso = ownData(record, 'updatedAtIso');
  const prerequisites = denseList(ownData(record, 'prerequisiteWorkOrderIds'), BACKLOG_MAX_RECORDS);
  if (typeof id !== 'string' || id === '' || typeof state !== 'string' || !isZonedIsoDateTime(updatedAtIso)) return null;
  const knownState = WORK_ORDER_STATES.find((value) => value === state);
  if (knownState === undefined) return null;
  if (prerequisites === null || !prerequisites.every((entry) => typeof entry === 'string')) return null;
  const projectId = ownData(record, 'projectId');
  const taskId = ownData(record, 'taskId');
  const laneId = ownData(record, 'laneId');
  const createdAtIso = ownData(record, 'createdAtIso');
  if (typeof projectId !== 'string' || typeof taskId !== 'string' || typeof laneId !== 'string') return null;
  if (!isZonedIsoDateTime(createdAtIso)) return null;
  const planRef = readablePlanRef(record);
  if (planRef === null) return null;
  const supersedesWorkOrderId = optionalOwnString(record, 'supersedesWorkOrderId');
  if (supersedesWorkOrderId === null) return null;
  const copy = {
    id,
    projectId,
    taskId,
    laneId,
    state: knownState,
    prerequisiteWorkOrderIds: prerequisites,
    createdAtIso,
    updatedAtIso,
    ...(planRef === undefined ? {} : { planRef }),
    ...(supersedesWorkOrderId === undefined ? {} : { supersedesWorkOrderId }),
  };
  return copy as unknown as WorkOrderRecord;
}

/** The readable work orders by id, or null when one record is not readable (never a partial list). */
function ordersById(records: readonly unknown[]): Map<string, WorkOrderRecord> | null {
  const byId = new Map<string, WorkOrderRecord>();
  for (const record of records) {
    const order = readableOrder(record);
    if (order === null) return null;
    byId.set(order.id, order);
  }
  return byId;
}

/** The work order ids the held-order store lists, or null when its answer is not a readable `ok` list. */
async function heldOrderIds(heldOrderRepo: StrandedWorkOrdersDeps['heldOrderRepo']): Promise<Set<string> | null> {
  const listed = await heldOrderRepo.listHeldWorkOrders();
  if (ownData(listed, 'outcome') !== 'ok') return null;
  const records = denseList(ownData(listed, 'records'), BACKLOG_MAX_RECORDS);
  if (records === null) return null;
  const ids = new Set<string>();
  for (const record of records) {
    const id = ownData(record, 'workOrderId');
    if (typeof id !== 'string') return null;
    ids.add(id);
  }
  return ids;
}

/** The work orders with an open notice of a refused start, each with the time of its last refusal; null when one is not readable. */
async function refusedStarts(attentionRepo: StrandedWorkOrdersDeps['attentionRepo']): Promise<Map<string, string> | null> {
  const listed = denseList(await attentionRepo.list({ state: 'open', kind: START_REFUSED_KIND }), BACKLOG_MAX_RECORDS);
  if (listed === null) return null;
  const refused = new Map<string, string>();
  for (const entry of listed) {
    const item = ownData(entry, 'item');
    const id = ownData(item, 'workOrderId');
    const raisedAtIso = ownData(item, 'lastRaisedAtIso');
    if (typeof id !== 'string' || !isZonedIsoDateTime(raisedAtIso)) return null;
    refused.set(id, raisedAtIso);
  }
  return refused;
}

/** The later of two readable times; the first one when they are the same instant. */
function laterIso(left: string, right: string): string {
  return Date.parse(right) > Date.parse(left) ? right : left;
}

/**
 * The start of the current window in which the conductor could start orders: the last change of its halt marker
 * or the last pass a credit block stopped, whichever is later. While it is halted that is now, so a wait that
 * carries its own time (a dead prerequisite or a refused start) never counts the time before the last halt; a
 * never-started order counts the time it waited without a halt instead.
 */
function activeWindow(
  state: Exclude<ConductorHaltState, { readonly state: 'unreadable' }>,
  blockedAtIso: string | null,
  nowIso: string,
): { readonly startIso: string | null } {
  if (state.state === 'halted') return { startIso: nowIso };
  const changedAtIso = state.record?.changedAtIso ?? null;
  if (changedAtIso === null || blockedAtIso === null) return { startIso: changedAtIso ?? blockedAtIso };
  return { startIso: laterIso(changedAtIso, blockedAtIso) };
}

/**
 * The changes of the halt marker, read beside it. An adapter without that method and a state directory without
 * that file are the same answer: no changes are known. A file that is there but cannot be read is null, and the
 * whole reading is unknown, never a shorter wait.
 */
async function readHaltHistory(halt: StrandedWorkOrdersDeps['halt']): Promise<ConductorHaltHistoryRead> {
  if (halt.readHistory === undefined) return { outcome: 'absent' };
  return await halt.readHistory();
}

/** When the order's wait began: the latest of its own update, its known prerequisites' and the active window's start. */
function waitStartIso(order: WorkOrderRecord, byId: ReadonlyMap<string, WorkOrderRecord>, windowStartIso: string | null): string {
  let latest = windowStartIso === null ? order.updatedAtIso : laterIso(order.updatedAtIso, windowStartIso);
  for (const prerequisiteId of order.prerequisiteWorkOrderIds) {
    const prerequisite = byId.get(prerequisiteId);
    if (prerequisite !== undefined) latest = laterIso(latest, prerequisite.updatedAtIso);
  }
  return latest;
}

/** Orders that can succeed one another, directly or through others of the group. */
interface SuccessionGroup {
  readonly orders: WorkOrderRecord[];
  stopped: number;
}

/**
 * The succession group of every order, by order id. One order can succeed another only by naming it as superseded
 * or by sharing its project, task and lane, so an order outside a prerequisite's group never decides its wait.
 */
function successionGroups(byId: ReadonlyMap<string, WorkOrderRecord>): ReadonlyMap<string, SuccessionGroup> {
  const groups = new Map<string, SuccessionGroup>();
  for (const order of byId.values()) groups.set(order.id, { orders: [order], stopped: order.state === 'stopped' ? 1 : 0 });
  const join = (leftId: string, rightId: string): void => {
    const left = groups.get(leftId);
    const right = groups.get(rightId);
    if (left === undefined || right === undefined || left === right) return;
    // The smaller group moves, so one order moves at most log2(n) times.
    const [kept, moved] = left.orders.length >= right.orders.length ? [left, right] : [right, left];
    for (const order of moved.orders) {
      kept.orders.push(order);
      groups.set(order.id, kept);
    }
    kept.stopped += moved.stopped;
  };
  const firstOfLineage = new Map<string, string>();
  for (const order of byId.values()) {
    const lineage = JSON.stringify([order.projectId, order.taskId, order.laneId]);
    const first = firstOfLineage.get(lineage);
    if (first === undefined) firstOfLineage.set(lineage, order.id);
    else join(first, order.id);
    if (order.supersedesWorkOrderId !== undefined) join(order.supersedesWorkOrderId, order.id);
  }
  return groups;
}

/**
 * The waiting orders whose wait `deadWaitOf` calls dead. It is asked about one prerequisite at a time, with that
 * prerequisite's succession group only, and its answer is kept for every order outside the group: such an order is
 * never a successor, so the answer does not depend on it. Null when the comparisons would pass the limit.
 */
function deadWaitIds(waiting: readonly WorkOrderRecord[], byId: ReadonlyMap<string, WorkOrderRecord>): ReadonlySet<string> | null {
  const groups = successionGroups(byId);
  const answers = new Map<string, boolean>();
  let comparisons = 0;
  const isDead = (order: WorkOrderRecord, prerequisiteId: string): boolean | null => {
    const group = groups.get(prerequisiteId);
    const reusable = group === undefined || groups.get(order.id) !== group;
    const answer = reusable ? answers.get(prerequisiteId) : undefined;
    if (answer !== undefined) return answer;
    // One pass over the group to find the prerequisite, and at most one more for each stopped order in it.
    comparisons += group === undefined ? 1 : group.orders.length * (1 + group.stopped);
    if (comparisons > DEAD_WAIT_MAX_COMPARISONS) return null;
    const { dead } = deadWaitOf({ ...order, prerequisiteWorkOrderIds: [prerequisiteId] }, group?.orders ?? []);
    if (reusable) answers.set(prerequisiteId, dead);
    return dead;
  };
  const deadIds = new Set<string>();
  for (const order of waiting) {
    for (const prerequisiteId of order.prerequisiteWorkOrderIds) {
      const dead = isDead(order, prerequisiteId);
      if (dead === null) return null;
      if (!dead) continue;
      deadIds.add(order.id);
      break;
    }
  }
  return deadIds;
}

/** True when every prerequisite is known and merged; an order without prerequisites has nothing left to wait for. */
function everyPrerequisiteMerged(order: WorkOrderRecord, byId: ReadonlyMap<string, WorkOrderRecord>): boolean {
  for (const prerequisiteId of order.prerequisiteWorkOrderIds) {
    const prerequisite = byId.get(prerequisiteId);
    if (prerequisite === undefined || prerequisite.state !== 'merged') return false;
  }
  return true;
}

/** Why one run-less approved order is stranded, or null when something may still start it. */
function strandedOrderCode(
  order: WorkOrderRecord,
  deadIds: ReadonlySet<string>,
  byId: ReadonlyMap<string, WorkOrderRecord>,
  heldIds: ReadonlySet<string>,
  refused: ReadonlyMap<string, string>,
): StrandedWorkOrderCode | null {
  // A dead wait wins over every other reason: its prerequisite can never end.
  if (deadIds.has(order.id)) return 'dead-prerequisite';
  if (refused.has(order.id)) return 'start-refused';
  // A held order waits for an overlap or a slot, which can still free.
  if (heldIds.has(order.id)) return null;
  return everyPrerequisiteMerged(order, byId) ? 'never-started' : null;
}

/** Oldest wait first, then by id in code unit order. */
function compareStrandedRows(left: StrandedWorkOrderRow, right: StrandedWorkOrderRow): number {
  const byTime = Date.parse(left.sinceIso) - Date.parse(right.sinceIso);
  if (byTime !== 0) return byTime;
  if (left.workOrderId < right.workOrderId) return -1;
  if (left.workOrderId > right.workOrderId) return 1;
  return 0;
}

/**
 * The approved work orders that no run names and that nothing will start: those whose wait is dead, those whose
 * start was refused for their brief, and those whose prerequisites all merged while no held record waits. Rows
 * carry an id, a code and the time the wait started: for a refused start the refusal, for a dead wait the latest
 * update among the order and its known prerequisites (never before the conductor's last halt or credit block
 * ended), and for a never-started order the time the accumulated wait without a halt began, so the time it waited
 * before a halt still counts. Oldest first, at most 64 of them. Read-only; null, never an empty list, when a store
 * or a record (the halt marker and the changes beside it included) cannot be read, when the dead waits would take too
 * many comparisons. A never-started order whose wait is not known is a `wait-unknown` row: it is older than the recorded
 * changes of the marker, and the recorded part of its wait does not reach the limit.
 */
export async function readStrandedWorkOrders(deps: StrandedWorkOrdersDeps): Promise<readonly StrandedWorkOrderRow[] | null> {
  const snapshot = await deps.loadRuns();
  if (snapshot === null) return null;
  const listedOrders = denseList(await deps.workOrderRepo.listWorkOrdersByProject(), BACKLOG_MAX_RECORDS);
  if (listedOrders === null) return null;
  const byId = ordersById(listedOrders);
  if (byId === null) return null;
  const heldIds = await heldOrderIds(deps.heldOrderRepo);
  if (heldIds === null) return null;
  const refused = await refusedStarts(deps.attentionRepo);
  if (refused === null) return null;
  // A change of the marker between these two reads leaves a history that does not end with the marker: this pass then
  // knows only the time since the marker changed.
  const history = await readHaltHistory(deps.halt);
  if (history.outcome === 'unreadable') return null;
  const state = await deps.halt.readForStart(deps.nowIso);
  if (state.state === 'unreadable') return null;
  const blockedAtIso = await deps.halt.lastCreditBlockIso();
  const window = activeWindow(state, blockedAtIso, deps.nowIso);
  const waiting = [...byId.values()].filter((order) => order.state === 'approved' && !snapshot.listing.orderIdsWithRun.has(order.id));
  const deadIds = deadWaitIds(waiting, byId);
  if (deadIds === null) return null;
  const nowMs = Date.parse(deps.nowIso);
  const limitMs = deps.strandedOrderMinutes * 60_000;
  const rows: StrandedWorkOrderRow[] = [];
  for (const order of waiting) {
    const code = strandedOrderCode(order, deadIds, byId, heldIds, refused);
    if (code === null) continue;
    const refusedAtIso = code === 'start-refused' ? refused.get(order.id) : undefined;
    if (refusedAtIso !== undefined) {
      rows.push({ workOrderId: order.id, code, sinceIso: refusedAtIso });
      continue;
    }
    if (code === 'dead-prerequisite') {
      rows.push({ workOrderId: order.id, code, sinceIso: waitStartIso(order, byId, window.startIso) });
      continue;
    }
    // A never-started order: the wait is the time it waited without a halt, not the time since the last change.
    const approvedIso = waitStartIso(order, byId, null);
    const sinceMs = unhaltedWaitStartMs({
      startMs: Date.parse(approvedIso),
      nowMs,
      limitMs,
      currentState: state,
      history: history.outcome === 'read' ? history.records : null,
      creditBlockAtMs: blockedAtIso === null ? null : Date.parse(blockedAtIso),
    });
    if (sinceMs === null) {
      rows.push({ workOrderId: order.id, code: 'wait-unknown', sinceIso: approvedIso });
      continue;
    }
    rows.push({ workOrderId: order.id, code, sinceIso: new Date(sinceMs).toISOString() });
  }
  // Oldest first. Waits that are not known come after the others, and before the cap only the waits under the limit
  // make room for them: they never push out a row that decides the check, and are never pushed out by one that does not.
  rows.sort(compareStrandedRows);
  const unknown = rows.filter((row) => row.code === 'wait-unknown');
  if (unknown.length === 0) return rows.slice(0, STRANDED_WORK_ORDERS_MAX_ROWS);
  const decides = (row: StrandedWorkOrderRow): boolean => {
    const waitedMs = nowMs - Date.parse(row.sinceIso);
    return row.code !== 'never-started' || waitedMs >= limitMs || waitedMs < 0;
  };
  const known = rows.filter((row) => row.code !== 'wait-unknown');
  return [...known.filter(decides), ...unknown, ...known.filter((row) => !decides(row))].slice(0, STRANDED_WORK_ORDERS_MAX_ROWS);
}

/** The reviewer-silence window: a silent seat taken out of the chain stops counting six hours later. */
const REVIEWER_SILENCE_WINDOW_MS = 6 * 60 * 60 * 1000;
/** The most attempts the reading walks; a store with more is unknown, never a shorter list. */
const REVIEWER_SILENCE_MAX_ATTEMPTS = 20_000;
/**
 * A review result's journal key: `<run>/r<n>/(brief-check|code-review)/<seatIndex>@<head short sha>[.../retry<k>]`.
 * A `pre-merge` result is left out on purpose: its index counts in the high-risk reviewer chain, which the
 * frozen seat plan does not hold, so reading it against the plan's review seats would name another reviewer.
 */
const REVIEWER_SILENCE_KEY = /^[^/]+\/r\d+\/(?:brief-check|code-review)\/(\d+)@([0-9a-f]{12})(?:\/retry\d+)?$/;

export interface ReviewerSilenceDeps {
  /** The pass's own run listing and per-run journals, already loaded and shared with the other readers of the pass. */
  readonly loadRuns: () => Promise<{
    readonly listing: { readonly runInfo: readonly { readonly runId: string; readonly attemptIds: readonly string[] | null }[] };
    readonly journals: ReadonlyMap<string, readonly unknown[]>;
  } | null>;
  /** The read-only attempt store, answered once per reading. */
  readonly listAllAttempts: () => Promise<unknown>;
  readonly nowMs: () => number;
}

/** One attempt as the reading needs it: its head and its frozen review seat ids, `null` when the plan is unreadable. */
interface ReviewerSilenceAttempt {
  readonly headCommit: string | null;
  readonly reviewSeatIds: readonly string[] | null;
  /** When the plan was last replaced, `null` when it never was, `NaN` when that time is unreadable. */
  readonly planReplacedAtMs: number | null;
}

/**
 * When an operator last replaced the attempt's seat plan. A review recorded up to then was asked under a plan
 * the attempt no longer holds, so its index may not be read against the present one.
 */
function planReplacedAtMsOf(row: unknown): number | null {
  const refresh = ownData(row, 'seatPlanRefresh');
  if (refresh === undefined || refresh === null) return null;
  const atIso = ownData(refresh, 'refreshedAtIso');
  return isZonedIsoDateTime(atIso) ? Date.parse(atIso) : Number.NaN;
}

/** Whether the attempt's present plan is the one a review recorded at `atMs` was asked under. */
function planHeldAt(attempt: ReviewerSilenceAttempt, atMs: number): boolean {
  return attempt.planReplacedAtMs === null || atMs > attempt.planReplacedAtMs;
}

/** The frozen plan's review seat ids, `null` when the plan or one of its seat ids is unreadable. */
function reviewSeatIdsOf(seatPlan: unknown): readonly string[] | null {
  const review = ownData(seatPlan, 'review');
  if (!Array.isArray(review)) return null;
  const ids: string[] = [];
  for (const seat of review) {
    const id = ownData(seat, 'id');
    if (typeof id !== 'string' || id.trim() === '') return null;
    ids.push(id);
  }
  return ids;
}

/** The attempts by id, or null when the store's answer is not a readable list within the attempt bound. */
function reviewerSilenceAttempts(records: unknown): Map<string, ReviewerSilenceAttempt> | null {
  const rows = denseList(records, REVIEWER_SILENCE_MAX_ATTEMPTS);
  if (rows === null) return null;
  const byId = new Map<string, ReviewerSilenceAttempt>();
  for (const row of rows) {
    const id = ownData(row, 'id');
    if (typeof id !== 'string' || id === '') return null;
    const head = ownData(ownData(row, 'artifacts'), 'headCommit');
    byId.set(id, {
      headCommit: typeof head === 'string' ? head : null,
      reviewSeatIds: reviewSeatIdsOf(ownData(row, 'seatPlan')),
      planReplacedAtMs: planReplacedAtMsOf(row),
    });
  }
  return byId;
}

/** A journal result's observation outcome, from its typed reason token and detail only. */
function reviewerOutcomeOf(reasonCode: unknown, detail: unknown): ReviewerObservationOutcome {
  if (reasonCode === 'review-passed' || reasonCode === 'review-failed') return 'answered';
  if (reasonCode === 'seat-busy') return detail === 'review-base-mismatch' ? 'review-base-mismatch' : 'seat-busy';
  if (reasonCode === 'review-no-receipt') return detail === 'seat-none' ? 'review-no-receipt/seat-none' : 'other';
  if (reasonCode === 'review-unknown') return detail === null || detail === '' ? 'review-unknown-empty' : 'other';
  return 'other';
}

/** One review result in the silence window, before its reviewer seat is resolved. */
interface ReviewerSilenceReview {
  readonly runId: string;
  readonly seatIndex: number;
  readonly head: string;
  readonly atIso: string;
  readonly reasonCode: unknown;
  readonly detail: unknown;
}

/** The result of reading one journal entry as a possible review result. */
type ReviewerSilenceReviewRead =
  | { readonly status: 'review'; readonly review: ReviewerSilenceReview }
  | { readonly status: 'ignored' }
  | { readonly status: 'invalid' };

/** One journal entry as a review result, or as an entry that is not one. */
function reviewerSilenceReviewOf(
  entry: unknown,
  runId: string,
  nowMs: number,
): ReviewerSilenceReviewRead {
  if (ownData(entry, 'kind') !== 'result') return { status: 'ignored' };
  const key = ownData(entry, 'key');
  if (typeof key !== 'string') return { status: 'ignored' };
  const match = REVIEWER_SILENCE_KEY.exec(key);
  if (match === null) return { status: 'ignored' };
  const atIso = ownData(entry, 'recordedAtIso');
  if (!isZonedIsoDateTime(atIso)) return { status: 'invalid' };
  const atMs = Date.parse(atIso);
  if (atMs < nowMs - REVIEWER_SILENCE_WINDOW_MS || atMs > nowMs) return { status: 'ignored' };
  const entryRunId = ownData(entry, 'runId');
  if (typeof entryRunId !== 'string' || entryRunId === '' || entryRunId !== runId) return { status: 'invalid' };
  return {
    status: 'review',
    review: {
      runId: entryRunId,
      seatIndex: Number(match[1]),
      head: match[2],
      atIso,
      reasonCode: ownData(entry, 'reasonCode'),
      detail: ownData(entry, 'detail'),
    },
  };
}

/** The review results in the window, without reading the attempt store yet. */
function reviewerSilenceReviews(
  journals: ReadonlyMap<string, readonly unknown[]>,
  nowMs: number,
): readonly ReviewerSilenceReview[] | null {
  const reviews: ReviewerSilenceReview[] = [];
  for (const [runId, entries] of journals) {
    const list = denseList(entries, BACKLOG_MAX_JOURNAL_ENTRIES);
    if (list === null) return null;
    for (const entry of list) {
      const read = reviewerSilenceReviewOf(entry, runId, nowMs);
      if (read.status === 'invalid') return null;
      if (read.status === 'review') reviews.push(read.review);
    }
  }
  return reviews;
}

function sameSeatIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * The reviewer seat id of one review entry. The frozen plan of the attempt that holds the reviewed commit
 * decides; when no attempt of the run holds it, the plan every attempt of the run agrees on decides. `null`
 * when the seat cannot be resolved: no attempt, an unreadable plan, a plan replaced since the review,
 * disagreeing plans, an index out of range or an invalid id — never a guessed seat.
 */
function reviewerSeatOf(
  review: Pick<ReviewerSilenceReview, 'seatIndex' | 'head' | 'atIso'>,
  attemptIds: readonly string[] | null,
  attempts: ReadonlyMap<string, ReviewerSilenceAttempt>,
): string | null {
  if (attemptIds === null) return null;
  const { seatIndex, head } = review;
  const atMs = Date.parse(review.atIso);
  const all: ReviewerSilenceAttempt[] = [];
  const holding: ReviewerSilenceAttempt[] = [];
  for (const id of attemptIds) {
    const attempt = attempts.get(id);
    if (attempt === undefined) return null;
    all.push(attempt);
    if (attempt.headCommit !== null && attempt.headCommit.startsWith(head)) holding.push(attempt);
  }
  if (holding.length > 0) {
    let seat: string | null = null;
    for (const attempt of holding) {
      const ids = planHeldAt(attempt, atMs) ? attempt.reviewSeatIds : null;
      if (ids === null || seatIndex >= ids.length) return null;
      if (seat === null) seat = ids[seatIndex];
      else if (seat !== ids[seatIndex]) return null;
    }
    return seat;
  }
  let shared: readonly string[] | null = null;
  for (const attempt of all) {
    const ids = planHeldAt(attempt, atMs) ? attempt.reviewSeatIds : null;
    if (ids === null) return null;
    if (shared === null) shared = ids;
    else if (!sameSeatIds(shared, ids)) return null;
  }
  return shared !== null && seatIndex < shared.length ? shared[seatIndex] : null;
}

/**
 * The reviewer-silence reading: the brief-check and code-review results of the last six hours, each resolved to its reviewer seat
 * through the run's frozen seat plans, summarized by seat. A store or record that cannot be read, or a review
 * entry whose seat cannot be resolved, makes the whole reading null (unavailable), never a shorter list; no
 * review entry in the window at all is an empty list. Read-only.
 */
export async function readReviewerSilence(deps: ReviewerSilenceDeps): Promise<readonly ReviewerSilenceSummary[] | null> {
  try {
    const snapshot = await deps.loadRuns();
    if (snapshot === null) return null;
    const reviews = reviewerSilenceReviews(snapshot.journals, deps.nowMs());
    if (reviews === null) return null;
    // With no review result in the window, the attempt store is not needed and its state cannot change the reading.
    if (reviews.length === 0) return [];
    const attempts = reviewerSilenceAttempts(await deps.listAllAttempts());
    if (attempts === null) return null;
    const runsById = new Map(snapshot.listing.runInfo.map((run) => [run.runId, run]));
    const rows: ReviewerAttemptObservation[] = [];
    for (const review of reviews) {
      const run = runsById.get(review.runId);
      if (run === undefined) return null;
      const seat = reviewerSeatOf(review, run.attemptIds, attempts);
      if (seat === null) return null;
      rows.push({
        seat,
        runId: review.runId,
        atIso: review.atIso,
        outcome: reviewerOutcomeOf(review.reasonCode, review.detail),
      });
    }
    return summarizeReviewerSilence(rows);
  } catch {
    return null;
  }
}

/** The `reviewerSilence` probe reader: the reading, or the fixed unavailable marker. */
export function reviewerSilenceReader(deps: ReviewerSilenceDeps): InvariantProbeReader {
  return async () => (await readReviewerSilence(deps)) ?? { unavailable: true };
}

/**
 * INV17's reading: the default branch's head state under the installation's required checks, read through the
 * forge's read-only CI query. Any gap (no GitHub forge, no required checks, a refused or unknown answer, a timeout
 * or a missing method) is unavailable, never a pass. The token never reaches a command line: the gh binary is spawned
 * from its fixed absolute path with the inherited environment.
 */
async function defaultBranchCiReading(options: SentinelCliOptions, timeoutMs: number): Promise<unknown> {
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    // A missing (`absent`) or invalid installation is an unconfigured forge: unavailable, never inspected.
    if (loaded.status !== 'loaded') return UNAVAILABLE_PROBE;
    const installation = loaded.installation as { forge?: unknown; policy?: unknown };
    const mode = ownData(installation.forge, 'mode');
    const owner = ownData(installation.forge, 'owner');
    const repo = ownData(installation.forge, 'repo');
    // A v1 forge section carries only owner and repo (no mode); the installation normaliser reads it as github.
    if ((mode !== undefined && mode !== 'github') || typeof owner !== 'string' || typeof repo !== 'string') return UNAVAILABLE_PROBE;
    const policy = resolveMergePolicy(installation.policy as PolicySection | undefined);
    if (policy.outcome !== 'resolved') return UNAVAILABLE_PROBE;
    const repository = policy.repositories.find((entry) => entry.repositoryKey === `${owner}/${repo}`);
    // resolveMergePolicy defaults an unwritten requiredContexts; only checks written in the installation count.
    const writtenEntry = ownData(ownData(ownData(installation.policy, 'merge'), 'repos'), `${owner}/${repo}`);
    if (typeof writtenEntry !== 'object' || writtenEntry === null || ownData(writtenEntry, 'requiredContexts') === undefined) return UNAVAILABLE_PROBE;
    const requiredChecks = repository?.requiredContexts ?? [];
    if (requiredChecks.length === 0) return UNAVAILABLE_PROBE;
    const forgeRead =
      options.forgeRead ??
      new ForgeReadAdapter({ owner, repo, runGh: (args, ghTimeoutMs) => runGhSubprocess(args, GH_BINARY_CANDIDATES, undefined, ghTimeoutMs) });
    if (typeof forgeRead.readBaseBranchCiState !== 'function') return UNAVAILABLE_PROBE;
    const baseBranch = DEFAULT_BASE_BRANCH;
    const answer = await forgeRead.readBaseBranchCiState({ baseBranch, requiredChecks, repository: { owner, repo }, timeoutMs });
    const classified = classifyBaseCi(answer, types.isProxy, baseBranch);
    if (classified.state === 'unknown' || classified.headSha === null) return UNAVAILABLE_PROBE;
    return { baseBranch, headSha: classified.headSha, state: classified.state };
  } catch {
    return UNAVAILABLE_PROBE;
  }
}

/** Composes the real pass over read-only stores. Never takes the driver lease. */
export function composeSentinelRun(
  options: SentinelCliOptions,
): (request: RunInvariantChecksRequest) => Promise<RunInvariantChecksResult> {
  const env = options.env ?? process.env;
  const gateJobs = resolveGateJobsOptions(env);
  const stateDir = options.stateDir;
  const executor = new LocalExecutor();
  const gateHost = envValue(env, 'FLEET_SENTINEL_GATE_HOST');
  const gateName = gateHost === undefined ? undefined : gateHost === 'local' ? 'local' : gateHost.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
  const gateExecutor = gateHost === undefined ? undefined : gateHost === 'local' ? executor : new SshExecutor({ host: gateHost });
  const clone = envValue(env, 'FLEET_SENTINEL_WORKTREE_CLONE');
  const limit = Number(envValue(env, 'FLEET_SENTINEL_WORKTREE_LIMIT'));

  const runRepo = stateDir === undefined ? undefined : new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const runJournal = stateDir === undefined ? undefined : new LaneRunJournalAdapter({ stateDir, readOnly: true });
  const attemptRepo = stateDir === undefined ? undefined : new AttemptRepositoryAdapter({ stateDir, readOnly: true });
  const actionJournal = stateDir === undefined ? undefined : new ExecutionJournalAdapter({ stateDir, readOnly: true });
  const halt = stateDir === undefined ? undefined : new ConductorHaltAdapter({ stateDir, readOnly: true });
  const lease = stateDir === undefined ? undefined : new ConductorDriverLeaseAdapter({ stateDir, readOnly: true });
  const advisoryStore =
    stateDir === undefined || stateDir.trim() === ''
      ? undefined
      : new AdvisoryStoreAdapter({ stateDir, readOnly: true, requireDirectory: true });
  const nowMs = (): number => Date.now();
  const passNowMs = (): number => (options.now === undefined ? Date.now() : Date.parse(options.now()));
  const unavailable = { unavailable: true } as const;
  const existence = composeWorktreeExistence(options, executor);

  const runFacts = async (ms: number) =>
    runRepo === undefined || runJournal === undefined
      ? unavailable
      : readInvariantRunFacts({ runRepo, runJournal, ...(gateName === undefined ? {} : { gateHost: gateName }) }, ms);

  const readers: Record<string, InvariantProbeReader> = {
    gatingRuns: async (ms) => {
      const facts = await runFacts(ms);
      if ('unavailable' in facts) return unavailable;
      if (facts.gatingRuns.length === 0) return facts.gatingRuns;
      if (actionJournal === undefined) return unavailable;
      // Each run's gate jobs are named from the hash of its latest gate key; a run that cannot be keyed stays unidentified.
      const keyed: unknown[] = [];
      const hashByAttempt = new Map<string, string | null | undefined>();
      for (const { attemptId, ...run } of facts.gatingRuns) {
        if (attemptId === undefined) {
          keyed.push(run);
          continue;
        }
        if (!hashByAttempt.has(attemptId)) {
          try {
            const key = latestGateJobKey(await actionJournal.listJournalEntriesForAttempt(attemptId), attemptId);
            hashByAttempt.set(attemptId, key === 'malformed' ? undefined : key === null ? null : gateJobKeyHash(key));
          } catch {
            hashByAttempt.set(attemptId, undefined);
          }
        }
        const hash = hashByAttempt.get(attemptId);
        keyed.push(hash === undefined ? run : { ...run, gateKeyHash: hash });
      }
      return keyed;
    },
    driverLease: async (ms) => {
      if (lease === undefined) return unavailable;
      const facts = await runFacts(ms);
      if ('unavailable' in facts) return unavailable;
      const record = await lease.read();
      const present = record !== null;
      const lapsed = present && Date.parse(record.leaseUntilIso) <= nowMs();
      return { present, lapsed, activeRuns: facts.activeRuns, ...(present ? { leaseUntilIso: record.leaseUntilIso } : {}) };
    },
    haltMarker: async () => {
      if (halt === undefined) return unavailable;
      const state = await halt.read();
      return { state: state.state };
    },
    // A store that cannot be parsed counts as one corrupt record; a readable one counts none.
    journalIntegrity: async (ms) => {
      if (stateDir === undefined || runRepo === undefined || runJournal === undefined || attemptRepo === undefined) return unavailable;
      const [facts, attempts] = await Promise.allSettled([runFacts(ms), attemptRepo.listAllAttempts()]);
      // The run and journal stores answering `unavailable` means integrity could not be assessed: unknown.
      if (facts.status === 'rejected' || 'unavailable' in facts.value) return unavailable;
      if (attempts.status === 'rejected') return { corruptCount: 1 };
      // A readable store must also answer a dense list of records that carry an id; anything else is unknown.
      const rows: unknown = attempts.value;
      if (!Array.isArray(rows)) return unavailable;
      for (let i = 0; i < rows.length; i += 1) {
        const row: unknown = Object.getOwnPropertyDescriptor(rows, i)?.value;
        if (typeof row !== 'object' || row === null || typeof Object.getOwnPropertyDescriptor(row, 'id')?.value !== 'string') {
          return unavailable;
        }
      }
      return { corruptCount: 0, fenceMarks: await readRunJournalFenceUsage(stateDir) };
    },
    // INV10: the active runs' recorded worktrees, probed in one batch per host. The probe reaches the hosts
    // through the installation's own host resolution; without an installation the reading is unavailable.
    activeRunWorktrees: async (ms) => {
      if (runRepo === undefined || runJournal === undefined || attemptRepo === undefined || existence === undefined) {
        return unavailable;
      }
      return readInvariantActiveRunWorktrees(
        // The pass's own clock decides how old an open intent is; the wall clock is only the fallback of callers without a pass.
        { runRepo, runJournal, attemptRepo, worktreeExistence: existence, nowMs: passNowMs },
        ms,
      );
    },
    // What the records call a lane repository; the probe counts those that the clone still keeps a base commit for.
    ownLanePaths: async () =>
      attemptRepo === undefined
        ? []
        : (await attemptRepo.listAllAttempts()).filter((attempt) => attempt.laneFolder?.form === 'own').map(({ worktreePath }) => worktreePath),
    creditBalance: (ms) => readInvariantCredit(options.creditTransport ?? creditTransportFrom(env), ms),
    seatStats: async (ms) => (attemptRepo === undefined ? unavailable : readInvariantSeatStats(attemptRepo, nowMs(), 60, ms)),
    // INV11: the timed passes of the conductor-passes ring, oldest first; an unreadable ring is unknown, never a pass.
    passTimings: async () => {
      if (stateDir === undefined) return unavailable;
      const listed = await new ConductorPassTraceAdapter({ stateDir, readOnly: true }).list();
      if (listed.outcome !== 'listed') return unavailable;
      const rows: { durationMs: number | null; slowestPhase: string | null; slowestPhaseCalls: number }[] = [];
      for (const trace of listed.traces) {
        if (trace.timing === undefined) {
          rows.push({ durationMs: null, slowestPhase: null, slowestPhaseCalls: 0 });
          continue;
        }
        const slowest = slowestPhaseOf(trace.timing);
        rows.push({
          durationMs: trace.timing.durationMs,
          slowestPhase: slowest === null ? null : slowest.phase,
          slowestPhaseCalls: slowest === null ? 0 : slowest.remoteCalls,
        });
      }
      return rows;
    },
    advisoryAge: async () => {
      if (advisoryStore === undefined) return unavailable;
      try {
        const loaded = await advisoryStore.load();
        if (loaded.outcome !== 'loaded') return unavailable;
        return [
          ...loaded.records.filter((record) => record.invariantId !== 'INV22').map(advisoryAgeRow),
          ...(loaded.unknownCheckRecords ?? []).map(advisoryAgeRow),
        ];
      } catch {
        return unavailable;
      }
    },
  };

  // INV12 and INV13 read the installation file itself; a missing or invalid file is unknown, never a pass.
  const configHealth = (): ConfigHealth | undefined => {
    try {
      const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
      return loaded.status === 'loaded' ? assessConfigHealth(loaded.model) : undefined;
    } catch {
      return undefined;
    }
  };
  readers.seatChains = async () => {
    const health = configHealth();
    return health === undefined
      ? unavailable
      : health.chains.map((chain) => ({
          role: chain.role,
          steps: chain.steps,
          usable: chain.usable,
          inactive: chain.usable > 0 ? Math.max(0, chain.steps - chain.usable - chain.unavailable.length) : 0,
          unavailable: chain.unavailable.map((entry) => ({ seatId: entry.seatId, reason: entry.reason })),
        }));
  };
  readers.worktreeGc = async () => {
    const health = configHealth();
    return health === undefined ? unavailable : { state: health.reaper };
  };
  // INV14: counts only, from the read-only run, journal, work order and held-order stores. Any store that cannot
  // be read, or a record that is malformed, makes the reading unavailable, never an empty backlog.
  // One read of the run and journal stores per pass, shared by INV14, INV15 and INV16 (reset for each request).
  let runsRead: Promise<RunSnapshot | null> | undefined;
  let journalRead: ReturnType<LaneRunJournalAdapter['listAll']> | undefined;
  const readJournal = (journal: LaneRunJournalAdapter): ReturnType<LaneRunJournalAdapter['listAll']> => (journalRead ??= journal.listAll());
  const loadRuns = (): Promise<RunSnapshot | null> => {
    if (runRepo === undefined || runJournal === undefined) return Promise.resolve(null);
    runsRead ??= loadRunSnapshot({ runRepo, runJournal: perRunLists(() => readJournal(runJournal)) });
    return runsRead;
  };
  const workOrderRepo = stateDir === undefined ? undefined : new WorkOrderRepositoryAdapter({ stateDir, readOnly: true });
  const heldOrderRepo = stateDir === undefined ? undefined : new HeldWorkOrderRepositoryAdapter({ stateDir });
  readers.activeRunsBacklog = async () => {
    if (stateDir === undefined || runRepo === undefined || runJournal === undefined || workOrderRepo === undefined || heldOrderRepo === undefined) {
      return unavailable;
    }
    try {
      await requirePlainJournal(stateDir);
      const readJournalEntries = (): Promise<unknown> => readJournal(runJournal);
      return (await readActiveRunsBacklog({ loadRuns, readJournalEntries, workOrderRepo, heldOrderRepo })) ?? unavailable;
    } catch {
      return unavailable;
    }
  };
  // The approved work orders nothing will start, from the pass's shared run listing, the work order and held-order stores and the halt marker.
  const attentionRepo = stateDir === undefined ? undefined : new AttentionItemRepositoryAdapter({ stateDir, readOnly: true });
  const strandedOrderMinutes = sentinelThresholds(options).strandedOrderMinutes ?? DEFAULT_INVARIANT_THRESHOLDS.strandedOrderMinutes;
  readers.strandedWorkOrders = async () => {
    if (attentionRepo === undefined || runRepo === undefined || runJournal === undefined || workOrderRepo === undefined || heldOrderRepo === undefined || halt === undefined) {
      return unavailable;
    }
    try {
      const nowIso = new Date(passNowMs()).toISOString();
      return (await readStrandedWorkOrders({ loadRuns, workOrderRepo, heldOrderRepo, attentionRepo, halt, strandedOrderMinutes, nowIso })) ?? unavailable;
    } catch {
      return unavailable;
    }
  };
  // The failing files of recent failed gate checks, from the pass's shared run listing, the attempts and the action journal.
  readers.gateRepeatFailures = async (ms) => {
    const deadlineAtMs = performance.now() + ms;
    if (runRepo === undefined || runJournal === undefined || attemptRepo === undefined || actionJournal === undefined) {
      return unavailable;
    }
    try {
      const snapshot = await loadRuns();
      if (snapshot === null) return unavailable;
      const runs = snapshot.listing.runInfo.map(({ runId, attemptIds }) => ({ runId, attemptIds, entries: snapshot.journals.get(runId) }));
      return (await readGateRepeatFailures({ runs, attemptStore: attemptRepo, actionJournal, nowMs: passNowMs(), deadlineAtMs })) ?? unavailable;
    } catch {
      return unavailable;
    }
  };
  // INV15 and INV16: the pending pre-merge and parked runs, timestamps only. Any unreadable store or record is unknown.
  readers.premergePendingRuns = async () => {
    if (runRepo === undefined || runJournal === undefined) return unavailable;
    try {
      return pendingRunsFrom(await loadRuns())?.premergePending ?? unavailable;
    } catch {
      return unavailable;
    }
  };
  readers.parkedRuns = async () => {
    if (runRepo === undefined || runJournal === undefined) return unavailable;
    try {
      return pendingRunsFrom(await loadRuns())?.parked ?? unavailable;
    } catch {
      return unavailable;
    }
  };
  // The reviewer-silence probe: the review results of the last six hours against the runs' frozen seat plans.
  // No invariant reads it yet; the wiring lands before the check that will.
  readers.reviewerSilence =
    attemptRepo === undefined
      ? async () => unavailable
      : reviewerSilenceReader({ loadRuns, listAllAttempts: () => attemptRepo.listAllAttempts(), nowMs: passNowMs });
  readers.defaultBranchCi = (ms) => defaultBranchCiReading(options, ms);
  // INV19: the installation says whether telemetry is exported; the disposition store says whether it is.
  readers.telemetryExport = async () => {
    try {
      const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
      if (loaded.status === 'invalid' || stateDir === undefined) return unavailable;
      const { enabled } = resolveTelemetryPolicy((loaded.installation as { policy?: unknown }).policy);
      if (!enabled) return { configured: false, pending: 0, lastExportAtIso: null };
      const read = await new TelemetryDispositionAdapter({ stateDir, readOnly: true }).read();
      if (read.outcome !== 'read') return unavailable;
      return {
        configured: true,
        pending: dispositionCounts(read.record).pending,
        lastExportAtIso: read.record.lastExportAtIso,
      };
    } catch {
      return unavailable;
    }
  };
  readers.scheduledJobs = (ms) =>
    readScheduledJobs(
      {
        listPath: envValue(env, 'FLEET_SENTINEL_JOBS_FILE'),
        stateDir,
        local: executor,
        remote: (host) => new SshExecutor({ host }),
        localEnv: driverUnitEnv(env),
        nowIso: options.now ?? (() => new Date().toISOString()),
      },
      ms,
    );
  // INV1 needs the host's gate-slot settings; values `bin/gate-slot` would refuse leave only INV1 unknown.
  const slotSettings = gateSlotSettings(env);
  if (slotSettings === null) readers.gatingRuns = async () => unavailable;

  const unit = envValue(env, 'FLEET_SENTINEL_DRIVER_UNIT');
  const fsPath = envValue(env, 'FLEET_SENTINEL_WORKTREE_FS') ?? clone;
  const restartWindow = sentinelThresholds(options).driverRestartWindow?.windowMinutes;
  const snapshotPort = new InvariantSnapshotAdapter({
    executor,
    ...(gateJobs === undefined ? {} : { gateJobs }),
    ...(restartWindow === undefined ? {} : { restartWindowMinutes: restartWindow }),
    ...(gateName === undefined || gateExecutor === undefined ? {} : { hostExecutors: { [gateName]: gateExecutor } }),
    driverUnitName: unit as string,
    worktreeClonePath: clone as string,
    worktreeLimit: limit,
    worktreeFilesystemPath: fsPath as string,
    // The clone and filesystem paths are on the gate/lane host when one is configured.
    ...(gateName === undefined ? {} : { worktreeHostName: gateName }),
    driverUnitEnv: driverUnitEnv(env),
    ...(slotSettings ?? {}),
    readers,
  });
  const useCase = new RunInvariantChecksUseCase({
    snapshotPort,
    journalPort: new InvariantJournalAdapter(stateDir === undefined ? {} : { stateDir }),
    isProxy: types.isProxy,
  });
  return (request) => {
    runsRead = undefined;
    journalRead = undefined;
    return useCase.runInvariantChecks(request);
  };
}

/**
 * INV10's existence probe: each recorded host is resolved through the installation's own hosts, exactly as the
 * conductor resolves it. Without a valid installation there is no host to ask, so the reading is unavailable.
 */
function composeWorktreeExistence(options: SentinelCliOptions, legacyExecutor: LocalExecutor): WorktreeExistencePort | undefined {
  if (options.worktreeExistence !== undefined) return options.worktreeExistence;
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    if (loaded.status === 'invalid') return undefined;
    const hosts = (loaded.installation as { hosts?: ConstructorParameters<typeof ExecutorForHost>[0]['hosts'] }).hosts;
    if (hosts === undefined) return undefined;
    const resolver = new ExecutorForHost({ hosts, legacyExecutor });
    return new WorktreeExistenceAdapter({ executorForRecordedHost: (recorded) => resolver.executorForRecordedHost(recorded) });
  } catch {
    return undefined;
  }
}

/** INV10 judges a run with no recorded worktree by the conductor's own grace window, so the two never disagree. */
function conductorPhantomGraceMinutes(options: SentinelCliOptions): number {
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    const policy = loaded.status === 'invalid' ? undefined : (loaded.installation as { policy?: unknown }).policy;
    return resolveConductorPolicy(policy as Parameters<typeof resolveConductorPolicy>[0]).phantomRunGraceMinutes;
  } catch {
    return resolveConductorPolicy(undefined).phantomRunGraceMinutes;
  }
}

function resolvedInvariantsPolicy(options: SentinelCliOptions): ReturnType<typeof resolveSentinelPolicy>['invariants'] {
  let policy: unknown;
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    policy = loaded.status === 'invalid' ? undefined : (loaded.installation as { policy?: unknown }).policy;
  } catch {
    policy = undefined;
  }
  return resolveSentinelPolicy(policy).invariants;
}

/** Consecutive unknown runs before a check is reported blind: `policy.sentinel.invariants.blindAfterRuns`, default 6. */
export function sentinelBlindAfterRuns(options: SentinelCliOptions): number {
  return resolvedInvariantsPolicy(options).blindAfterRuns;
}

/** Minutes the doctor stays quiet about a check whose evidence digest is unchanged: `policy.sentinel.invariants.doctorUnchangedDebounceMinutes`, default 360. */
export function sentinelDoctorUnchangedDebounceMinutes(options: SentinelCliOptions): number {
  return resolvedInvariantsPolicy(options).doctorUnchangedDebounceMinutes;
}

/** The configured thresholds: the installation's `policy.sentinel.invariants`, or its documented defaults. */
export function sentinelThresholds(options: SentinelCliOptions): Partial<InvariantThresholds> {
  const p = resolvedInvariantsPolicy(options);
  const stall = (options.env ?? process.env).FLEET_SENTINEL_STALL_MINUTES;
  // A set-but-empty or invalid value becomes 0, which `readThresholds` refuses (every check `unknown`), never silently
  // the default. NaN would not do: the request and snapshot copies reject a non-finite number before the thresholds are read.
  const stallMinutes =
    stall === undefined ? undefined : /^[0-9]{1,5}$/.test(stall) && Number(stall) >= 1 && Number(stall) <= 10_080 ? Number(stall) : 0;
  return {
    ...(stallMinutes === undefined ? {} : { activeRunsStallMinutes: stallMinutes }),
    gatingStallMinutes: p.gatingStallMinutes,
    gatingStallMinCount: p.gatingStallMinCount,
    worktreeMargin: p.worktreeMargin,
    minFreeDiskGiB: p.minFreeDiskGiB,
    creditMinUsd: p.creditMinUsd,
    seatErrorRateMax: p.seatErrorRateMax,
    driverRestartWindow: { windowMinutes: p.driverRestartWindow, maxRestarts: 3 },
    driverLeaseLapseMinutes: p.driverLeaseLapseMinutes,
    seatMinSample: p.seatMinSample,
    missingJobGraceMinutes: p.missingJobGraceMinutes,
    phantomRunGraceMinutes: conductorPhantomGraceMinutes(options),
    slowPassP50Seconds: p.slowPassP50Seconds,
    slowPassMaxSeconds: p.slowPassMaxSeconds,
    slowPassWindow: p.slowPassWindow,
  };
}

function sentinelAttention(stateDir: string): DoctorAttentionAdapter {
  const itemRepo = new AttentionItemRepositoryAdapter({ stateDir });
  const clock = { nowIso: () => new Date().toISOString() };
  const clearAttention = new ClearAttentionItemUseCase({ itemRepo, clock });
  const recordAttention = new RecordAttentionItemUseCase({
    itemRepo,
    clock,
    ids: { newItemId: () => `att-${Date.now().toString(36)}${randomBytes(4).toString('hex')}` },
  });
  return new DoctorAttentionAdapter({
    recordAttentionItem: (body, actor) => recordAttention.recordAttentionItem(body, actor),
    clearAttentionItem: (request, via, actor) => clearAttention.clearAttentionItem(request, via as AttentionItemClearVia, actor),
  });
}

/**
 * Composes the suggest-only Lane Doctor pass from the operator environment, or returns a fixed reason
 * code when it is not configured. The diagnosis seat is reached through the host key proxy named by
 * FLEET_REVIEW_API_BASE_URL and FLEET_REVIEW_API_SCHEMA (the key is added by the proxy, never read here);
 * FLEET_DOCTOR_MODEL names the seat and FLEET_DOCTOR_IMPLEMENTER_MODELS (comma separated) lists models it
 * may never be (required: without it the step is skipped). FLEET_DOCTOR_NTFY_ENDPOINT and FLEET_DOCTOR_NTFY_TOKEN_FILE (both or neither) enable the
 * notice. FLEET_DOCTOR_PROJECT_ID names the attention item's project. Nothing here changes run state.
 */
export function composeSentinelDoctor(
  options: SentinelCliOptions,
):
  | { readonly ok: true; readonly run: (request: DiagnoseInvariantFailureRequest) => Promise<DiagnoseInvariantFailureResult> }
  | { readonly ok: false; readonly reason: string } {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir;
  if (stateDir === undefined) return { ok: false, reason: 'state-dir-missing' };
  const model = envValue(env, 'FLEET_DOCTOR_MODEL');
  if (model === undefined) return { ok: false, reason: 'doctor-model-missing' };
  const api = resolveApiReviewSettings(env);
  if (api.problemCode !== undefined) return { ok: false, reason: 'review-api-misconfigured' };
  if (api.apiBaseURL === undefined || api.apiSchemaEnforcement === undefined) return { ok: false, reason: 'review-api-missing' };
  const ntfyEndpoint = envValue(env, 'FLEET_DOCTOR_NTFY_ENDPOINT');
  const ntfyTokenFile = envValue(env, 'FLEET_DOCTOR_NTFY_TOKEN_FILE');
  if ((ntfyEndpoint === undefined) !== (ntfyTokenFile === undefined)) return { ok: false, reason: 'ntfy-half-configured' };
  const implementerModels = (envValue(env, 'FLEET_DOCTOR_IMPLEMENTER_MODELS') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // Fail closed: with no list there is nothing to prove the seat is not an implementer.
  if (implementerModels.length === 0) return { ok: false, reason: 'implementer-models-missing' };
  const nowIso = options.now ?? (() => new Date().toISOString());
  const useCase = new DiagnoseInvariantFailureUseCase({
    diagnosis: new LunaDoctorDiagnosisAdapter({
      generate: createFetchDoctorGenerate({ baseURL: api.apiBaseURL, model, schemaEnforcement: api.apiSchemaEnforcement }),
      model,
      implementerModels,
      nowMs: () => Date.parse(nowIso()),
    }),
    attention: sentinelAttention(stateDir),
    findingsLog: new FindingsLogJsonlAdapter({ stateDir, retainMinutes: Math.max(doctorDebounce(options).debounceMinutes ?? 30, sentinelDoctorUnchangedDebounceMinutes(options)) }),
    // The pass holds the doctor's lock, which is also the store's lock: it must not be taken twice.
    advisoryStore: new AdvisoryStoreAdapter({ stateDir, lockHeld: true }),
    now: nowIso,
    isProxy: types.isProxy,
    ...(ntfyEndpoint === undefined || ntfyTokenFile === undefined
      ? {}
      : { notifier: new DoctorNtfyAdapter({ endpoint: ntfyEndpoint, tokenFile: ntfyTokenFile }) }),
  });
  // Two passes must not read the findings, both find nothing recent and both call the model: the
  // whole pass runs under one lock, so the second reads the first's finding and is debounced. A lock
  // held past the wait is reported as busy; one left by a killed run names its holder and needs the
  // operator to remove it once that process is gone.
  const lockPath = join(stateDir, 'sentinel', 'doctor.lock');
  return {
    ok: true,
    run: async (request) => {
      try {
        await mkdir(join(stateDir, 'sentinel'), { recursive: true, mode: 0o700 });
        return await withFileLock(lockPath, () => useCase.diagnoseInvariantFailures(request), { timeoutMs: DOCTOR_LOCK_WAIT_MS });
      } catch (error) {
        if (error instanceof FileLockTimeoutError) {
          return { outcome: 'refused', exitCode: 1, reasonCode: 'doctor-busy' };
        }
        throw error;
      }
    },
  };
}

function doctorProjectId(options: SentinelCliOptions): string {
  const configured = envValue(options.env ?? process.env, 'FLEET_DOCTOR_PROJECT_ID');
  return configured !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(configured) ? configured : DEFAULT_DOCTOR_PROJECT_ID;
}

function doctorDebounce(options: SentinelCliOptions): { readonly debounceMinutes?: number } {
  const raw = envValue(options.env ?? process.env, 'FLEET_DOCTOR_DEBOUNCE_MINUTES');
  if (raw === undefined || !/^[0-9]{1,5}$/.test(raw)) return {};
  return { debounceMinutes: Number(raw) };
}

/** The doctor's counts and fixed codes as one summary object; ids, codes and counts only. */
type DoctorSummary =
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'ran'; readonly outcome: string; readonly counts: Readonly<Record<string, number | boolean>> };

function summarizeDoctor(result: DiagnoseInvariantFailureResult): DoctorSummary {
  if (result.outcome === 'refused') return { status: 'refused', reason: safeText(result.reasonCode, SAFE_CODE, 'unknown') };
  const { outcome, exitCode, ...counts } = result;
  void exitCode;
  return { status: 'ran', outcome, counts };
}

function doctorText(summary: DoctorSummary | undefined): string {
  if (summary === undefined) return '';
  if (summary.status !== 'ran') return `doctor ${summary.status} ${summary.reason}\n`;
  const counts = Object.entries(summary.counts).map(([key, value]) => `${key}=${String(value)}`);
  return `doctor ${summary.outcome} ${counts.join(' ')}\n`;
}

const UNKNOWN_CENSUS = 'census=unknown';
const GATE_HOST_CENSUS_DELIMITER = '\n---LOADAVG---\n';
const GATE_HOST_CENSUS_ARGV = ['sh', '-c', "ps -eo etimes=,args= && printf '\\n---LOADAVG---\\n' && cat /proc/loadavg"] as const;

function gateHostExecutorFrom(gateHost: string | undefined): CommandExecutorPort | undefined {
  if (gateHost === undefined) return undefined;
  return gateHost === 'local' ? new LocalExecutor() : new SshExecutor({ host: gateHost });
}

/**
 * The gate-host census line for a failing INV1 or INV11: one bounded read-only command on the configured gate host.
 * `census=unknown` on missing configuration, a failed, timed-out or unparseable run. Never throws.
 */
async function gateHostCensusExcerpt(options: SentinelCliOptions): Promise<string> {
  try {
    const executor = options.gateHostExecutor ?? gateHostExecutorFrom(envValue(options.env ?? process.env, 'FLEET_SENTINEL_GATE_HOST'));
    if (executor === undefined) return UNKNOWN_CENSUS;
    const result = await executor.run(GATE_HOST_CENSUS_ARGV, { timeoutMs: 10_000, maxBufferBytes: 512 * 1024 });
    if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined || result.errorCode !== undefined) return UNKNOWN_CENSUS;
    const stdout: unknown = result.stdout;
    if (typeof stdout !== 'string') return UNKNOWN_CENSUS;
    const at = stdout.indexOf(GATE_HOST_CENSUS_DELIMITER);
    if (at < 0) return UNKNOWN_CENSUS;
    const parsed = parseGateHostCensus({ psText: stdout.slice(0, at), loadAvgText: stdout.slice(at + GATE_HOST_CENSUS_DELIMITER.length) }, types.isProxy);
    return parsed.ok ? formatGateHostCensusExcerpt(parsed.census) : UNKNOWN_CENSUS;
  } catch {
    return UNKNOWN_CENSUS;
  }
}

/** For each failing check, the ids of the other failing checks in the same pass; unknown checks never count. */
function coFailureExcerpts(results: RunInvariantChecksResult['results']): Readonly<Record<string, readonly string[]>> {
  const failingIds = (results ?? []).filter((r) => r.verdict === 'fail').map((r) => r.id);
  const excerpts: Record<string, readonly string[]> = {};
  for (const id of failingIds) {
    const others = failingIds.filter((other) => other !== id);
    if (others.length > 0) excerpts[id] = [`cofail=${others.join(',')}`];
  }
  return excerpts;
}

/**
 * The diagnosis reads only the failed and unknown checks, so send those, failures first. The request
 * validator bounds results by the invariant count, so every failing or unknown check is carried.
 */
function doctorableResults(results: RunInvariantChecksResult['results']): NonNullable<RunInvariantChecksResult['results']> {
  const all = results ?? [];
  return [...all.filter((r) => r.verdict === 'fail'), ...all.filter((r) => r.verdict === 'unknown')];
}

const ACTIVE_ADVISORY_STATES: ReadonlySet<string> = new Set(['open', 'acknowledged', 'acting']);

/** The checks of this project whose advisory has not recovered yet; null when the store cannot be read. */
async function activeAdvisoryChecks(stateDir: string | undefined, projectId: string): Promise<ReadonlySet<string> | null> {
  if (stateDir === undefined || stateDir.trim() === '') return new Set();
  try {
    const loaded = await new AdvisoryStoreAdapter({ stateDir, readOnly: true }).load();
    if (loaded.outcome !== 'loaded') return null;
    return new Set(
      loaded.records
        .filter((record) => record.projectId === projectId && ACTIVE_ADVISORY_STATES.has(record.state))
        .map((record) => record.invariantId),
    );
  } catch {
    return null;
  }
}

/**
 * True when INV24 is unknown only because a wait is not known while the conductor is halted. The probe works and the
 * halt is reported by its own check, so this is no blindness. Every other unknown of INV24 still is, also in a halt.
 */
function waitUnknownInHalt(results: RunInvariantChecksResult['results']): boolean {
  const evidence = (results ?? []).find((r) => r.id === 'INV24' && r.verdict === 'unknown')?.evidence ?? [];
  return evidence[0] === 'refusal:wait-unknown' && evidence.includes('conductor=halted');
}

async function runDoctor(
  options: SentinelCliOptions,
  results: RunInvariantChecksResult['results'],
  nowIso: string,
  blind: readonly BlindCheck[] = [],
  verdictHistory: NonNullable<Extract<RunInvariantChecksResult, { outcome: 'ok' }>['verdictHistory']> = {},
): Promise<DoctorSummary> {
  try {
    // A check blind for N runs in a row is a failure of kind `probe-unavailable` for the doctor (suggest-only).
    // A failing INV23 raises its own item per finding (`raiseJobItems`), which a diagnosis would only repeat.
    // One that is unknown although every reachable host answered only has hosts the list marks as unreachable: no fault to diagnose.
    const diagnosable = (results ?? []).filter(
      (r) =>
        (r.id !== 'INV23' || (r.verdict !== 'fail' && !r.evidence.includes('hostsUnread=0'))) &&
        !(r.id === 'INV21' && r.verdict === 'unknown'),
    );
    const doctorResults = withBlindFailures(diagnosable, blind.filter((entry) => !(entry.id === 'INV24' && waitUnknownInHalt(results))));
    const failed = doctorResults.some((r) => r.verdict === 'fail');
    // An active advisory recovers only through later passes, so its check is sent also when it is `ok`. An
    // unreadable store never skips the pass: the doctor reports it.
    const active = await activeAdvisoryChecks(options.stateDir, doctorProjectId(options));
    if (!failed && active !== null && active.size === 0) return { status: 'skipped', reason: 'no-failed-check' };
    let run = options.doctor;
    if (run === undefined) {
      const composed = composeSentinelDoctor(options);
      if (!composed.ok) return { status: 'skipped', reason: composed.reason };
      run = composed.run;
    }
    const excerptsByInvariant: Record<string, readonly string[]> = { ...coFailureExcerpts(doctorResults) };
    const censusChecks = doctorResults.filter((r) => (r.id === 'INV1' || r.id === 'INV11') && r.verdict === 'fail');
    if (censusChecks.length > 0) {
      const census = await gateHostCensusExcerpt(options);
      for (const check of censusChecks) excerptsByInvariant[check.id] = [...(excerptsByInvariant[check.id] ?? []), census];
    }
    const asked = doctorableResults(doctorResults);
    // From the unfiltered results: an INV23 that is well again is left out above, and its advisory must still end.
    const recovering = (results ?? []).filter(
      (r) => r.verdict !== 'fail' && (active === null ? r.verdict === 'ok' : active.has(r.id)) && !asked.some((sentResult) => sentResult.id === r.id),
    );
    const sent = [...asked, ...recovering];
    const sentIds = new Set<string>(sent.map((r) => r.id));
    const sentExcerpts = Object.fromEntries(Object.entries(excerptsByInvariant).filter(([id]) => sentIds.has(id)));
    const sentHistory = Object.fromEntries(Object.entries(verdictHistory).filter(([id]) => sentIds.has(id)));
    const request: DiagnoseInvariantFailureRequest = {
      projectId: doctorProjectId(options),
      results: sent,
      ...(Object.keys(sentExcerpts).length === 0 ? {} : { excerptsByInvariant: sentExcerpts }),
      deadlineIso: new Date(Date.parse(nowIso) + SENTINEL_DOCTOR_DEADLINE_MS).toISOString(),
      ...doctorDebounce(options),
      unchangedDebounceMinutes: sentinelDoctorUnchangedDebounceMinutes(options),
      ...(Object.keys(sentHistory).length === 0 ? {} : { verdictHistoryByInvariant: sentHistory }),
    };
    return summarizeDoctor(await run(request));
  } catch {
    return { status: 'refused', reason: 'doctor-failed' };
  }
}

interface JobItems {
  readonly raised: number;
  readonly failed: number;
}

function jobItemsText(items: JobItems | undefined): string {
  return items === undefined ? '' : `job-items raised=${items.raised} failed=${items.failed}\n`;
}

/** One attention item for each INV23 finding that has none yet; undefined when INV23 did not fail. */
async function raiseJobItems(options: SentinelCliOptions, results: RunInvariantChecksResult['results'], nowIso: string): Promise<JobItems | undefined> {
  const { stateDir } = options;
  if (stateDir === undefined || !(results ?? []).some((r) => r.id === 'INV23' && r.verdict === 'fail')) return undefined;
  try {
    const attention = sentinelAttention(stateDir);
    const projectId = doctorProjectId(options);
    return await raiseScheduledJobItems(stateDir, nowIso, async (finding) => {
      const answer = await attention.recordAttention({
        projectId,
        kind: `scheduled-job-${createHash('sha256').update(finding).digest('hex').slice(0, 12)}`,
        subject: { kind: 'project', ref: projectId },
        workOrderId: null,
        summary: `Scheduled job: ${finding}. The list of scheduled jobs says what it does and who may change it.`,
      });
      return answer.outcome !== 'refused';
    });
  } catch {
    return { raised: 0, failed: 1 };
  }
}

function blindOf(result: RunInvariantChecksResult): readonly BlindCheck[] {
  return result.outcome === 'ok' ? (result.blind ?? []) : [];
}

function formatText(result: RunInvariantChecksResult): string {
  if (result.outcome === 'refused') {
    const lines = [`refused ${safeText(result.reason, SAFE_CODE, 'unknown')}`];
    for (const r of result.results ?? []) {
      lines.push(`${r.id} ${r.verdict} ${r.evidence.map((e) => safeText(e, SAFE_EVIDENCE, '?')).join(' ')}`.trimEnd());
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = result.results.map((r) =>
    `${r.id} ${r.verdict} ${r.evidence.map((e) => safeText(e, SAFE_EVIDENCE, '?')).join(' ')}`.trimEnd(),
  );
  for (const entry of blindOf(result)) lines.push(`sentinel-blind ${entry.id} consecutive-unknown=${entry.consecutive}`);
  return `${lines.join('\n')}\n`;
}

function formatJson(result: RunInvariantChecksResult, observedAt: string, doctor?: DoctorSummary, jobItems?: JobItems): string {
  const results = (result.results ?? []).map((r) => ({
    id: r.id,
    verdict: r.verdict,
    evidence: r.evidence.map((e) => safeText(e, SAFE_EVIDENCE, '?')),
    observedAt: r.observedAt,
  }));
  return `${JSON.stringify({
    outcome: result.outcome,
    exitCode: result.exitCode,
    ...(result.outcome === 'refused' ? { reason: safeText(result.reason, SAFE_CODE, 'unknown') } : {}),
    results,
    observedAt,
    ...(blindOf(result).length === 0 ? {} : { blind: blindOf(result).map((b) => ({ id: b.id, consecutive: b.consecutive })) }),
    ...(doctor === undefined ? {} : { doctor }),
    ...(jobItems === undefined ? {} : { jobItems }),
  })}\n`;
}

/** `sentinel findings [--json]`: the doctor findings of the last day, newest first; no check runs and no row text is printed. */
async function findingsCommand(rest: readonly string[], io: CliIo, options: SentinelCliOptions): Promise<number> {
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--json')) return usage(io);
  const json = rest.length === 1;
  const stateDir = options.stateDir;
  if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
    io.stdout('findings refused state-dir-missing\n');
    return 1;
  }
  const nowIso = (options.now ?? (() => new Date().toISOString()))();
  const sinceMs = Date.parse(nowIso) - FINDINGS_WINDOW_MS;
  if (Number.isNaN(sinceMs)) {
    io.stdout('findings unreadable invalid-clock\n');
    return 1;
  }
  const listed = await new FindingsLogJsonlAdapter({ stateDir }).listRecentFindings({ sinceIso: new Date(sinceMs).toISOString() });
  if (listed.outcome !== 'listed') {
    io.stdout(`findings unreadable ${safeText(listed.reasonCode, SAFE_CODE, 'unknown')}\n`);
    return 1;
  }
  // One time-ordered list: rows of unknown checks are matched with their claims like any other.
  const presented = presentDoctorFindings([...listed.findings, ...(listed.unknownCheckFindings ?? [])], nowIso);
  if (presented.outcome !== 'presented') {
    io.stdout('findings unreadable rows-unclassifiable\n');
    return 1;
  }
  const unknownChecks = presented.items.filter((item) => isUnknownInvariantId(item.invariantId)).length;
  const items = presented.items.slice(0, FINDINGS_MAX_ITEMS).map((item) => ({
    kind: item.kind,
    invariantId: safeText(item.invariantId, SAFE_TOKEN, '?'),
    recordedAtIso: safeText(item.recordedAtIso, SAFE_ISO, '?'),
    ...(item.kind === 'finding'
      ? {
          category: safeText(item.category, SAFE_CODE, '?'),
          action: safeText(item.action, SAFE_TOKEN, '?'),
          confidence: typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? item.confidence : null,
          escalated: item.escalated === true,
          reasonCode: item.reasonCode === null ? null : safeText(item.reasonCode, SAFE_CODE, '?'),
        }
      : {}),
  }));
  if (json) {
    io.stdout(`${JSON.stringify({ outcome: 'listed', exitCode: 0, findings: items, hiddenClaims: presented.hiddenClaims, ...(unknownChecks === 0 ? {} : { unknownChecks }) })}\n`);
    return 0;
  }
  const lines = items.map((item) => {
    if (item.kind === 'not-completed') return `finding ${item.recordedAtIso} ${item.invariantId} diagnosis did not complete`;
    if (item.kind === 'in-progress') return `finding ${item.recordedAtIso} ${item.invariantId} diagnosis in progress`;
    const row = item as typeof item & { category: string; action: string; confidence: number | null; escalated: boolean };
    return `finding ${row.recordedAtIso} ${row.invariantId} ${row.category} ${row.action} confidence=${String(row.confidence)} escalated=${String(row.escalated)}`;
  });
  const unknownText = unknownChecks === 0 ? '' : ` unknown-checks=${unknownChecks}`;
  lines.push(`findings shown=${items.length} hidden-claims=${presented.hiddenClaims}${unknownText}`);
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

export async function sentinelCommand(
  argv: readonly string[],
  io: CliIo,
  options: SentinelCliOptions = {},
): Promise<number> {
  try {
    if (!isValidArgv(argv) || argv.length === 0) return usage(io);
    if (sentinelHelpRequested(argv)) {
      io.stdout(`${SENTINEL_HELP}\n`);
      return 0;
    }
    if (argv[0] === 'findings') return await findingsCommand(argv.slice(1), io, options);
    if (argv[0] === 'advisories') return await advisoriesCommand(argv.slice(1), io, options, usage);
    if (argv[0] === 'advisory') return await advisoryCommand(argv.slice(1), io, options, usage);
    if (argv[0] !== 'invariants') return usage(io);
    const rest = argv.slice(1);
    if (rest.length > 2 || rest.some((arg) => arg !== '--json' && arg !== '--doctor') || new Set(rest).size !== rest.length) {
      return usage(io);
    }
    const json = rest.includes('--json');
    const withDoctor = rest.includes('--doctor');

    const nowIso = (options.now ?? (() => new Date().toISOString()))();
    const run = options.run ?? composeSentinelRun(options);
    const result = await run({ nowIso, deadlineMs: SENTINEL_DEADLINE_MS, thresholds: sentinelThresholds(options), blindAfterRuns: sentinelBlindAfterRuns(options) });
    const doctor = withDoctor && result.outcome === 'ok' ? await runDoctor(options, result.results, nowIso, blindOf(result), result.outcome === 'ok' ? result.verdictHistory : undefined) : undefined;
    const jobItems = withDoctor && result.outcome === 'ok' ? await raiseJobItems(options, result.results, nowIso) : undefined;
    io.stdout(json ? formatJson(result, nowIso, doctor, jobItems) : formatText(result) + doctorText(doctor) + jobItemsText(jobItems));
    return result.exitCode === 0 ? 0 : 1;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.message}\n`);
      return 2;
    }
    io.stderr('sentinel invariants could not complete\n');
    return 1;
  }
}
