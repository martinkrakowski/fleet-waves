/**
 * `fleet-v2 sentinel invariants [--json]`: one bounded, read-only pass of the invariant checks INV1..INV9.
 * It composes read-only stores and the snapshot adapter, never takes the conductor driver lock, and runs
 * under a 60 s overall deadline. Exit codes: 0 when all nine are `ok`, 1 when any is `fail` or `unknown`
 * (or the pass was refused), 2 on a usage error.
 *
 * Output discipline: stdout and stderr carry check ids, verdicts, counts, fixed reason codes and ISO times
 * only. A usage error prints a fixed line and the help text and never echoes the rejected argument. The
 * command never throws.
 *
 * Probe configuration lives in the operator environment, never in the command line: FLEET_SENTINEL_DRIVER_UNIT,
 * FLEET_SENTINEL_WORKTREE_CLONE, FLEET_SENTINEL_WORKTREE_LIMIT, FLEET_SENTINEL_WORKTREE_FS (optional),
 * FLEET_SENTINEL_GATE_HOST (optional; `local` or an ssh destination) and FLEET_REVIEW_API_BASE_URL for the
 * provider credit read. A probe without its configuration is `unknown`, never `ok`.
 */
import { types } from 'node:util';
import {
  AttemptRepositoryAdapter,
  ConductorDriverLeaseAdapter,
  ConductorHaltAdapter,
  InvariantJournalAdapter,
  InvariantSnapshotAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  LocalExecutor,
  RunInvariantChecksUseCase,
  SshExecutor,
  readInvariantCredit,
  readInvariantRunFacts,
  readInvariantSeatStats,
  type InvariantProbeReader,
  type InvariantThresholds,
  type RunInvariantChecksRequest,
  type RunInvariantChecksResult,
} from '@fleet/work-execution';

import { loadInstallation, resolveSentinelPolicy, type LoadResult } from '@fleet/installation';

import type { CliIo } from './index.js';

export const SENTINEL_HELP = `Usage: fleet-v2 sentinel invariants [--json] (state: --state-dir <dir> or FLEET_STATE_DIR)
  sentinel invariants [--json]   run the nine invariant checks once, read-only
Exit codes: 0 all checks ok, 1 any check failed or unknown (or the pass was refused), 2 usage error.`;

/** The overall deadline of one pass, in milliseconds. */
export const SENTINEL_DEADLINE_MS = 60_000;

const MAX_ARGV = 16;
const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];
const CREDIT_BODY_MAX_BYTES = 64 * 1024;
const SAFE_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_EVIDENCE = /^[A-Za-z0-9=:._\- /]{0,200}$/;

export interface SentinelCliOptions {
  readonly stateDir?: string;
  readonly now?: () => string;
  /** The environment the probes are configured from; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Replaces the composed pass (tests only). */
  readonly run?: (request: RunInvariantChecksRequest) => Promise<RunInvariantChecksResult>;
  /** The credit transport (tests only); production reads the key proxy named by FLEET_REVIEW_API_BASE_URL. */
  /** Replaces the installation loader (tests only). */
  readonly loadInstallation?: () => LoadResult;
  readonly creditTransport?: (timeoutMs: number) => Promise<unknown>;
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

/** True when argv asks for help: `help`, `--help`, `-h`, or `invariants --help|-h` and nothing else. Never throws. */
export function sentinelHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) return false;
    const first: unknown = argv[0];
    if (typeof first !== 'string') return false;
    if (HELP_TOKENS.includes(first)) return true;
    return first === 'invariants' && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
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

/** The provider credit in dollars through the key proxy; the key is added by the proxy, never read here. */
function proxyCreditTransport(baseUrl: string): (timeoutMs: number) => Promise<unknown> {
  return async (timeoutMs) => {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/credits`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > CREDIT_BODY_MAX_BYTES) return undefined;
    const text = await response.text();
    if (text.length > CREDIT_BODY_MAX_BYTES) return undefined;
    const data = (JSON.parse(text) as { data?: { total_credits?: unknown; total_usage?: unknown } }).data;
    const total = data?.total_credits;
    const used = data?.total_usage;
    return typeof total === 'number' && typeof used === 'number' ? total - used : undefined;
  };
}

/** Composes the real pass over read-only stores. Never takes the driver lease. */
export function composeSentinelRun(
  options: SentinelCliOptions,
): (request: RunInvariantChecksRequest) => Promise<RunInvariantChecksResult> {
  const env = options.env ?? process.env;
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
  const halt = stateDir === undefined ? undefined : new ConductorHaltAdapter({ stateDir, readOnly: true });
  const lease = stateDir === undefined ? undefined : new ConductorDriverLeaseAdapter({ stateDir, readOnly: true });
  const nowMs = (): number => Date.now();
  const unavailable = { unavailable: true } as const;

  const runFacts = async (ms: number) =>
    runRepo === undefined || runJournal === undefined
      ? unavailable
      : readInvariantRunFacts({ runRepo, runJournal, ...(gateName === undefined ? {} : { gateHost: gateName }) }, ms);

  const readers: Record<string, InvariantProbeReader> = {
    gatingRuns: async (ms) => {
      const facts = await runFacts(ms);
      return 'unavailable' in facts ? unavailable : facts.gatingRuns;
    },
    driverLease: async (ms) => {
      if (lease === undefined) return unavailable;
      const facts = await runFacts(ms);
      if ('unavailable' in facts) return unavailable;
      const record = await lease.read();
      const present = record !== null;
      const lapsed = present && Date.parse(record.leaseUntilIso) <= nowMs();
      return { present, lapsed, activeRuns: facts.activeRuns };
    },
    haltMarker: async () => {
      if (halt === undefined) return unavailable;
      const state = await halt.read();
      return { state: state.state };
    },
    // A store that cannot be parsed counts as one corrupt record; a readable one counts none.
    journalIntegrity: async (ms) => {
      if (runRepo === undefined || runJournal === undefined || attemptRepo === undefined) return unavailable;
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
      return { corruptCount: 0 };
    },
    creditBalance: (ms) => readInvariantCredit(options.creditTransport ?? (envValue(env, 'FLEET_REVIEW_API_BASE_URL') === undefined ? undefined : proxyCreditTransport(envValue(env, 'FLEET_REVIEW_API_BASE_URL') as string)), ms),
    seatStats: async (ms) => (attemptRepo === undefined ? unavailable : readInvariantSeatStats(attemptRepo, nowMs(), 60, ms)),
  };

  const unit = envValue(env, 'FLEET_SENTINEL_DRIVER_UNIT');
  const fsPath = envValue(env, 'FLEET_SENTINEL_WORKTREE_FS') ?? clone;
  const restartWindow = sentinelThresholds(options).driverRestartWindow?.windowMinutes;
  const snapshotPort = new InvariantSnapshotAdapter({
    executor,
    ...(restartWindow === undefined ? {} : { restartWindowMinutes: restartWindow }),
    ...(gateName === undefined || gateExecutor === undefined ? {} : { hostExecutors: { [gateName]: gateExecutor } }),
    driverUnitName: unit as string,
    worktreeClonePath: clone as string,
    worktreeLimit: limit,
    worktreeFilesystemPath: fsPath as string,
    readers,
  });
  const useCase = new RunInvariantChecksUseCase({
    snapshotPort,
    journalPort: new InvariantJournalAdapter(stateDir === undefined ? {} : { stateDir }),
    isProxy: types.isProxy,
  });
  return (request) => useCase.runInvariantChecks(request);
}

/** The configured thresholds: the installation's `policy.sentinel.invariants`, or its documented defaults. */
export function sentinelThresholds(options: SentinelCliOptions): Partial<InvariantThresholds> {
  let policy: unknown;
  try {
    const loaded = (options.loadInstallation ?? (() => loadInstallation()))();
    policy = loaded.status === 'invalid' ? undefined : (loaded.installation as { policy?: unknown }).policy;
  } catch {
    policy = undefined;
  }
  const p = resolveSentinelPolicy(policy).invariants;
  return {
    gatingStallMinutes: p.gatingStallMinutes,
    gatingStallMinCount: p.gatingStallMinCount,
    worktreeMargin: p.worktreeMargin,
    minFreeDiskGiB: p.minFreeDiskGiB,
    creditMinUsd: p.creditMinUsd,
    seatErrorRateMax: p.seatErrorRateMax,
    driverRestartWindow: { windowMinutes: p.driverRestartWindow, maxRestarts: 3 },
  };
}

function formatText(result: RunInvariantChecksResult): string {
  if (result.outcome === 'refused') {
    const lines = [`refused ${safeText(result.reason, SAFE_CODE, 'unknown')}`];
    for (const r of result.results ?? []) {
      lines.push(`${r.id} ${r.verdict} ${r.evidence.map((e) => safeText(e, SAFE_EVIDENCE, '?')).join(' ')}`.trimEnd());
    }
    return `${lines.join('\n')}\n`;
  }
  return `${result.results
    .map((r) => `${r.id} ${r.verdict} ${r.evidence.map((e) => safeText(e, SAFE_EVIDENCE, '?')).join(' ')}`.trimEnd())
    .join('\n')}\n`;
}

function formatJson(result: RunInvariantChecksResult, observedAt: string): string {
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
  })}\n`;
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
    if (argv[0] !== 'invariants') return usage(io);
    const rest = argv.slice(1);
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--json')) return usage(io);
    const json = rest.length === 1;

    const nowIso = (options.now ?? (() => new Date().toISOString()))();
    const run = options.run ?? composeSentinelRun(options);
    const result = await run({ nowIso, deadlineMs: SENTINEL_DEADLINE_MS, thresholds: sentinelThresholds(options) });
    io.stdout(json ? formatJson(result, nowIso) : formatText(result));
    return result.exitCode === 0 ? 0 : 1;
  } catch {
    io.stderr('sentinel invariants could not complete\n');
    return 1;
  }
}
