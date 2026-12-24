/**
 * `fleet-v2 conductor` (lanes K7-4, K7-7 and VZ2): the four record-only
 * subcommands `status`, `halt`, `stop` and `resume`, plus the read-only
 * `schedule`, with no driver and no dispatch, and the two driver-side
 * subcommands `start` and `run` (K7-7).
 * The record-only commands print one JSON document on stdout and map the use
 * case's outcome to an exit code (0 completed, 1
 * refused/rejected/blocked/unknown, 2 usage): the halt marker is set or
 * lifted, a stop is recorded as a keyed journal intent the driver obeys, a
 * resume is recorded for a parked run. Nothing there takes a run lease or
 * dispatches anything; stop and resume refuse with `driver-lease-live` and exit 1 while a live driver lease is
 * held (a lapsed or absent lease allows the call). The lease check and the
 * record are one atomic step under the lease store's lock, so a passing
 * `conductor run --live` cannot take the lease between them.
 *
 * `conductor start` reserves capacity, prepares the run's worktree at the
 * reserved path and places the brief there, then records the first attempt
 * and the run (owner decision K7-D7); it runs no model and dispatches
 * nothing, but it writes host state, so it is guarded by
 * `policy.conductor.enabled`. `conductor run --live` is the driver: it holds
 * the state directory's driver lease, loops over passes with back-off from
 * 30 seconds to 2 minutes, with a 10-second floor while a run waits in watching-ci or merging (D31), and
 * dispatches real lanes — it refuses unless
 * `policy.conductor.enabled` is on, needs the explicit `--live` flag and a
 * durable state directory, and may be run only with the owner's explicit
 * authority. `conductor run --dry-run` (K7-8) copies the state stores into a
 * scratch directory and drives them with recording fakes, printing what the
 * driver would do; it acts on nothing and never touches the real state. All
 * I/O here goes through the injected `CliIo`.
 */

import { constants as fsConstants, mkdtempSync, readFileSync, rmSync, type Dirent } from 'node:fs';
import {
  copyFile as fsCopyFile,
  lstat as fsLstat,
  mkdir as fsMkdir,
  open as fsOpen,
  readdir as fsReaddir,
  rm as fsRm,
  writeFile as fsWriteFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import {
  parseLaneRunKey,
  resolveLaneRunBaseBranch,
  DEFAULT_BASE_BRANCH,
  AttemptRepositoryAdapter,
  ConductorDriverLeaseAdapter,
  ConductorHaltAdapter,
  ExecutionJournalAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  WorkOrderRepositoryAdapter,
  isLeaseLapsed,
  type LaneRunJournalEntryRecord,
  type ConductorDriverLeaseRecord,
  type RunConductorPassResult,
  type ConductorRunReport,
  type ConductorAttentionItem,
  type AdvanceLaneRunResult,
  type ListLaneRunsResult,
  type ConductorScheduleRow,
  type ConductorPassTraceInput,
  type ConductorPassTiming,
  slowestPhaseOf,
  type ConductorPassTracePort,
  type RunTelemetryMarkPort,
  type WorkOrderRecord,
  type StartLaneRunResult,
  type ReapOrphanReservationsResult,
  CRASHED_START_NOTICE_MINUTES,
  crashedStartNoticeSummary,
  readSweepHaltStatus,
  startIncompleteReasonCode,
} from '@fleet/work-execution';

import {
  assessConfigHealth,
  configHealthMessages,
  loadInstallation,
  resolveConductorPolicy,
  type ResolvedConductorReaperPolicy,
} from '@fleet/installation';

import type { FleetCliRuntime } from './composition.js';
import {
  CONDUCTOR_HEARTBEAT_GAP_CAP_MS,
  heartbeatOrReRegisterConductorOrchestrator,
  pollDelayWhileRegistered,
  registerConductorOrchestrator,
  type RegisterConductorOrchestratorResult,
  retireConductorOrchestrator,
} from './conductor-orchestrator.js';
import { createShadowPullObserver, type ShadowPullObserver } from './shadow-pull-observer.js';
import { openChangeWakeReader, resolveWakeConfig, type ChangeWakeReader } from './conductor-wake.js';
import { premergeCommand } from './conductor-premerge-attest.js';
import { landCommand } from './conductor-land.js';
import {
  conductorSubcommandHelpText,
  conductorSubcommandUsageLines,
  findConductorSubcommand,
} from './conductor-subcommands.js';
import { ArchiveBundleGate, runArchiveBundle } from './conductor-archive-bundle.js';
import {
  WORKTREE_GC_DEADLINE_MS,
  WORKTREE_GC_CALL_TIMEOUT_MS,
  WORKTREE_GC_MANUAL_BATCH_MS,
  sweepInBatches,
  WORKTREE_GC_MAX_REMOVALS,
  WorktreeGcGate,
  decisionOfSummary,
  type WorktreeGcDecision,
  cleanUpMergedRuns,
  mergedRunIdsOf,
  passReachedTerminal,
  sweepWorktrees,
} from './conductor-worktree-gc.js';
import { fileWorktreeGcScheduleStore } from './conductor-worktree-gc-state.js';
import { RELEASE_HEARTBEAT_MS, RELEASE_LEASE_MS, startLeaseHeartbeat } from './conductor-lease-heartbeat.js';
import { buildLiveConductorDriver, buildDryRunConductorDriver, type ConductorDriver, type DryRunStores } from './conductor-wiring.js';
import { ConductorPassOutcomeStore, passOutcomeStoreOf, sanitizeOutcomeReasonCode, type ConductorPassOutcomeInput } from './conductor-pass-outcomes.js';
import { withFileLock } from './file-store.js';
import type { CliIo } from './index.js';
import type { RunnerTunnelPort } from './runner-tunnel.js';

export interface ConductorCliOptions {
  /** Clock override for tests; production uses the system clock. */
  readonly now?: () => string;
  /** The resolved state directory (`--state-dir` / `FLEET_STATE_DIR`); undefined = in-memory stores. */
  readonly stateDir?: string;
  /** Test seams; production uses real timers and process signals. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The signal that ends the polling loop (SIGINT/SIGTERM in production). */
  readonly stopSignal?: AbortSignal;
  /** Replaces the driver builder (tests only); production builds the live driver. */
  readonly buildDriver?: (
    runtime: FleetCliRuntime,
    mode: 'live' | 'dry-run',
    options: { readonly maxActiveRuns: number; readonly passConcurrency?: number },
  ) => ConductorDriver;
  /** Test seam for the dry-run's scratch copy (production uses fs.promises.copyFile). */
  readonly copyFile?: (source: string, destination: string) => Promise<void>;
  /**
   * Test seam for the dry-run's `journal/` copy, awaited after an entry is opened and inspected and
   * before it is read; a throw refuses the dry-run.
   */
  readonly beforeJournalEntryCopy?: (name: string) => Promise<void>;
  /**
   * Test seam for the driver's runner tunnel (KF-35); production uses the
   * runtime's `RunnerTunnelAdapter`.
   */
  readonly tunnel?: RunnerTunnelPort;
  /** An injected change-feed reader (tests); null means "no reader". */
  readonly wakeReader?: ChangeWakeReader | null;
  /** An injected shadow pull observer (tests); null means "no observer". */
  readonly shadowObserver?: Pick<ShadowPullObserver, 'observe'> | null;
  /**
   * PF4: re-reads the installation's trust state once per pass. `untrusted` (the file was refused as
   * writable by group or other, or failed another trust check) is surfaced as an attention line on
   * stdout every pass; anything else is silent. Production wires `installationTrustState`.
   */
  readonly checkInstallationTrust?: () => 'trusted' | 'untrusted' | 'unknown';
  /** The opener seam; production uses `openChangeWakeReader`. */
  readonly openWakeReader?: (config: { readonly baseUrl: string; readonly token: string }) => Promise<ChangeWakeReader | null>;
  /** GCW4: where the live worktree gc sweep listens for SIGINT and SIGTERM; tests only; production uses the process. */
  readonly signalSource?: Pick<NodeJS.Process, 'on' | 'removeListener'>;
  /** GCW4: the longest a signalled gc sweep waits for its in-flight call before releasing the lease; tests only; production uses the process default (20 s). */
  readonly signalGraceMs?: number;
  /** GCPARK1d: the lease a live `worktrees release` holds and how often it renews it; tests only (production: 15 min and 5 min). */
  readonly releaseLeaseMs?: number;
  readonly releaseHeartbeatMs?: number;
}

export const CONDUCTOR_HELP = `Usage: fleet-v2 conductor status [<runId>]
       fleet-v2 conductor status --stalled
       fleet-v2 conductor status --live
       fleet-v2 conductor schedule [--json] [--passes]
       fleet-v2 conductor halt [--lift]
       fleet-v2 conductor stop <runId> [--force] [--revision <n>]
       fleet-v2 conductor resume <runId> [--revision <n>]
       fleet-v2 conductor start --brief-request <file.json> --tier 1|2 [--run-id <id> --attempt-id <id>] [--max-active-runs <n>]
       fleet-v2 conductor start --abandon --run-id <id> --attempt-id <id>
       fleet-v2 conductor run --live|--dry-run [--once] [--max-active-runs <n>] [--pass-concurrency <n>]
       fleet-v2 conductor reap --worktrees|--sessions|--reservations [--dry-run] [--yes] [--force-unsealed]
       fleet-v2 conductor worktrees gc [--dry-run]
       fleet-v2 conductor worktrees bundle
       fleet-v2 conductor worktrees orphans [--apply]
       fleet-v2 conductor worktrees release [--dry-run] [--yes] [--grace-minutes N]
       fleet-v2 conductor premerge attest --run <runId> [--yes]
       fleet-v2 conductor land adopt --pr <n> --tier <0|1|2> --adopter <id> (--dry-run | --shadow)
       fleet-v2 conductor land compare --legacy-state-dir <path>
${conductorSubcommandUsageLines()}

${conductorSubcommandHelpText()}

conductor status --stalled lists the runs held longer than
policy.daemon.stallAfterMinutes (default 30), oldest first: a parked row is
run id, park class, age in minutes and work order, and a non-park row is run
id, state, age in minutes, work order and last advanced time, with no park
class; it is the view of the same stall rule that raises the conductor's
stall:<runId> attention items.

conductor status --live lists only the runs whose journal-projected state is
not terminal: it omits the terminal states stopped and merged and keeps every
other state. It takes no run id and does not combine with --stalled; the
default status (with or without a run id) is unchanged.

Read-only status of one lane run (or every run) with its projected state,
the halt marker and the driver lease; a kill-switch halt the driver checks
before any external action (halt --lift clears it); halt never stops a running
lane; a stop recorded as a keyed run-journal intent — stop is graceful by
default, --force stops the running lane now; a resume recorded for a parked
run. The driver obeys the records; nothing here dispatches, and the CLI
never takes a run lease. stop and resume refuse with reason
driver-lease-live (exit 1) while another process holds a live driver
lease; a lapsed or absent lease allows the call; the check and the record
are one atomic step under the lease store's lock. A resume of a run parked
fix-no-progress is refused unless the worktree inspection shows uncommitted
tracked work: then the resume escalates the park back to fixing for a
commit-pending fix round, at most once per run; a clean worktree keeps the
run parked (worktree-clean). conductor schedule is a
read-only view of the live runs grouped by base branch, in creation order
within each, with their held slots, package keys and the admission
count; --json prints the whole view. conductor reap --worktrees removes the clean
worktree of every finished lane run (terminal run, terminal work order,
every attempt cancelled or collected, no held reservation) on explicit
request: --dry-run lists the candidates and removes nothing, and without it
--yes is required; the branch fleet/<runId> is kept — no branch, run record
or evidence is removed. Since C2' the removal is gated on the attempt's
sealed artifact manifest: an uncollected or tampered worktree is refused.
--force-unsealed (with --worktrees only) removes an uncollected or tampered
worktree only through a scoped, one-way owner approval consumed from the
coordination store; every clean, unlocked and idle check still runs. conductor reap --sessions lists and, on request,
aborts sessions with no live attempt: worktrees whose every attempt is
finished (cancelled, collected or ended) and none holds a reservation, but
where the runner still reports a running session; --dry-run lists them and
aborts nothing, and without it --yes is required; it interrupts those
sessions and does not delete session records, worktrees, branches or runs.
conductor reap --reservations lists every held capacity reservation's
classification and, with --yes, releases only the reservations of finished
runs (every run that lists the attempt is merged or stopped and the attempt
is ended, collected or cancelled); --dry-run opens the stores read-only,
writes nothing and releases nothing, and without it --yes is required. A
reservation no run lists is reported only and never released here (see
conductor start --abandon). It deletes no worktrees, branches or runs.
Notices go to stderr; a release whose outcome is unknown may have completed.
--max-active-runs on conductor start is the
active-run cap the start's admission check uses. --pass-concurrency on
conductor run is how many live runs one pass advances concurrently
(default 1, the serial pass), capped at 4 and at --max-active-runs.

conductor worktrees orphans reports, per configured project clone, the registered
worktrees no run owns and (with --apply) removes the eligible ones: clean,
unlocked, on a branch, idle for at least 168 hours, named by no live run,
attempt or reservation, and with any unpublished HEAD archived under
refs/archive/* first; the branch is kept. Helper-prefixed and detached
worktrees are never touched; unregistered directories and plain files under a
worktree root are only counted. Without --apply nothing is written or
removed. One pass removes at most 20 worktrees within two minutes (run it
again for more); --apply takes the same worktree schedule lease as gc and
exits 1 if the lease is held or unusable, or any eligible worktree was
refused or could not be decided.

conductor run --live dispatches real lanes. Run it only with the owner's
explicit authority; it also needs policy.conductor.enabled and a state
directory. conductor run --dry-run copies the state stores into a scratch
directory and drives them with recording fakes, printing what the driver
would do; it reaches no host, needs neither --live nor
policy.conductor.enabled, and never writes the real state. conductor run
--live registers one orchestrator session (cliKind conductor, claim
start-lane-run) after a pass holds the driver lease and retires it on exit.
It does not claim a request and does not start a lane. Dry-run writes no
session. conductor start reserves capacity and prepares a worktree on a lane
host; it needs policy.conductor.enabled and a state directory, and dispatches
nothing.
start --abandon works while the conductor is disabled. The status document
also lists the reservations a crashed start left held, and conductor start
raises one attention item per crashed start.

Each subcommand prints one JSON document on stdout (conductor run prints one
JSON line per pass; conductor schedule without --json prints text lines and,
with --passes, the recorded passes).

Exit codes: 0 completed (a stop already recorded still exits 0), 1 refused,
not found or blocked, 2 usage error.`;

/** A positive safe integer or undefined: the revision the requester read. */
function revisionOf(value: string | undefined): number | 'invalid' | 'absent' {
  if (value === undefined) {
    return 'absent';
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return 'invalid';
  }
  return parsed;
}

interface ControlOptions {
  readonly force: boolean;
  readonly lift: boolean;
  readonly stalled: boolean;
  readonly live: boolean;
  readonly revision: number | undefined;
  readonly positionals: readonly string[];
}

/**
 * The group's private flag reader: one optional positional run id, `--force`,
 * `--lift`, `--live` and `--revision <n>`. An unknown flag, a repeated flag, a
 * bad revision or a second positional is a usage error.
 */
function readControlOptions(argv: readonly string[], io: CliIo): ControlOptions | null {
  const positionals: string[] = [];
  let force = false;
  let lift = false;
  let stalled = false;
  let live = false;
  let revision: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--force') {
      if (force) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      force = true;
      continue;
    }
    if (token === '--lift') {
      if (lift) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      lift = true;
      continue;
    }
    if (token === '--stalled') {
      if (stalled) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      stalled = true;
      continue;
    }
    if (token === '--live') {
      if (live) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      live = true;
      continue;
    }
    if (token === '--revision' || token.startsWith('--revision=')) {
      if (revision !== undefined) {
        io.stderr(`Repeated flag: --revision\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      const value = token === '--revision' ? argv[index + 1] : token.slice('--revision='.length);
      if (token === '--revision') {
        index += 1;
      }
      const parsed = revisionOf(value);
      if (parsed === 'absent' || parsed === 'invalid') {
        io.stderr(`--revision requires a positive integer\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      revision = parsed;
      continue;
    }
    if (token.startsWith('--')) {
      io.stderr(`Unknown conductor flag: ${token}\n${CONDUCTOR_HELP}\n`);
      return null;
    }
    positionals.push(token);
  }
  if (positionals.length > 1) {
    io.stderr(`conductor takes at most one run id\n${CONDUCTOR_HELP}\n`);
    return null;
  }
  return { force, lift, stalled, live, revision, positionals };
}

/** What each subcommand accepts; anything else is a usage error, never silently ignored. */
const SUBCOMMAND_SHAPE: Readonly<
  Record<string, { readonly force: boolean; readonly lift: boolean; readonly stalled: boolean; readonly live: boolean; readonly revision: boolean; readonly runId: 'none' | 'optional' | 'required'; readonly writes: boolean }>
> = {
  status: { force: false, lift: false, stalled: true, live: true, revision: false, runId: 'optional', writes: false },
  halt: { force: false, lift: true, stalled: false, live: false, revision: false, runId: 'none', writes: true },
  stop: { force: true, lift: false, stalled: false, live: false, revision: true, runId: 'required', writes: true },
  resume: { force: false, lift: false, stalled: false, live: false, revision: true, runId: 'required', writes: true },
};

/** The exit code of a control result, read from its outcome; text is never parsed. */
function exitFor(result: { readonly outcome: string }): number {
  if (result.outcome === 'refused' || result.outcome === 'not-found') {
    return 1;
  }
  return 0;
}

/** The driver lease store's file name (`ConductorDriverLeaseAdapter` default); its lock is `<stateDir>/<fileName>.lock`. */
const DRIVER_LEASE_FILE_NAME = 'conductor-driver-lease.json';

/**
 * True when a live driver lease is held: a lease record exists and is not
 * lapsed at `nowIso`. Read-only — the CLI never takes the lease. An
 * unreadable lease fails closed: the driver may hold it.
 */
async function liveDriverLeaseHeld(runtime: FleetCliRuntime, nowIso: string): Promise<boolean> {
  let lease: ConductorDriverLeaseRecord | null = null;
  try {
    lease = await runtime.conductor.driverLease.read();
  } catch {
    return true;
  }
  return lease !== null && !isLeaseLapsed(lease, nowIso);
}

/**
 * Record a control intent under the driver lease store's exclusive lock,
 * refusing when a live driver lease is held at `nowIso`. The check and the
 * record run under the same lock the driver's acquire/renew/release run
 * under, so `conductor run --live` cannot take the lease between them: a
 * stop or resume never lands while a live lease is held. An unreadable lease
 * or an un-lockable store fails closed.
 */
export async function recordUnderDriverLeaseGuard<T>(
  runtime: FleetCliRuntime,
  stateDir: string,
  nowIso: string,
  record: () => Promise<T>,
): Promise<{ readonly refused: true } | { readonly refused: false; readonly result: T }> {
  try {
    return await withFileLock(join(stateDir, `${DRIVER_LEASE_FILE_NAME}.lock`), async () => {
      if (await liveDriverLeaseHeld(runtime, nowIso)) {
        return { refused: true } as const;
      }
      return { refused: false, result: await record() };
    });
  } catch {
    return { refused: true } as const;
  }
}

// ---------------------------------------------------------------------------
// conductor start and conductor run (K7-7)
// ---------------------------------------------------------------------------

/** The run id shape `conductor start --run-id` accepts on a retry. */
const RUN_ID_PATTERN = /^run-[0-9A-HJKMNP-TV-Z]{26}$/;

/** The attempt id shape `conductor start --attempt-id` accepts on a retry. */
const ATTEMPT_ID_PATTERN = /^attempt-[0-9A-HJKMNP-TV-Z]{26}$/;

/** Back-off of plan §3.1: 30 s after a pass that progressed, else doubled up to 2 minutes, with a 10-second floor while a run waits in watching-ci or merging (D31). */
const MIN_POLL_MS = 30_000;
const MAX_POLL_MS = 120_000;

/** Back-off of §3.1: 30 s after a pass that progressed, else doubled up to 2 minutes; the sleep applies a 10-second floor while a run waits in watching-ci or merging (D31). */
export function nextPollDelayMs(previousMs: number | null, progressed: boolean): number {
  if (progressed || previousMs === null) {
    return MIN_POLL_MS;
  }
  return Math.min(previousMs * 2, MAX_POLL_MS);
}

/** D31: a run waiting on the forge (CI or merge train) is polled no slower than every 10 s. */
export const FORGE_WAIT_POLL_FLOOR_MS = 10_000;

/** The last step of an `advanced` run's report; `null` when there is no step. */
function lastStep(report: ConductorRunReport): AdvanceLaneRunResult | null {
  if (report.outcome !== 'advanced') {
    return null;
  }
  const steps = report.steps;
  return steps.length > 0 ? (steps[steps.length - 1] ?? null) : null;
}

/**
 * D31: true when any run in a completed pass ends its pass waiting on the forge —
 * in `watching-ci` (`ci-pending`/`ci-unknown`) or in `merging` (`merge-train`).
 * A refused pass never triggers it; `skipped` and `resume-refused` reports never do.
 */
export function runsWaitOnForge(result: RunConductorPassResult): boolean {
  if (result.outcome !== 'completed') {
    return false;
  }
  return result.runs.some((report) => {
    const step = lastStep(report);
    if (step === null) {
      return false;
    }
    if (step.outcome === 'waiting') {
      return step.reason === 'ci-pending' || step.reason === 'ci-unknown' || step.reason === 'merge-train';
    }
    return (
      (step.outcome === 'entered' || step.outcome === 'repaired') &&
      (step.state === 'watching-ci' || step.state === 'merging')
    );
  });
}

/** The sleep after a pass: the back-off, floored to 10 s while a run waits on the forge (D31). */
export function pollSleepMs(backoffMs: number, result: RunConductorPassResult): number {
  if (!runsWaitOnForge(result)) {
    return backoffMs;
  }
  return Math.min(backoffMs, FORGE_WAIT_POLL_FLOOR_MS);
}

/** KF-35: the one fixed failure message; the driver exits 1 and runs no pass. */
const RUNNER_TUNNEL_FAILED_MESSAGE =
  'conductor run --live: the runner tunnel could not be opened; no pass was driven';

/** KF-35: logged once when the owned tunnel child exits mid-run. */
const RUNNER_TUNNEL_EXITED_MESSAGE =
  'the runner tunnel child exited; later passes open their own forward';

/** Real-timer sleep the stop signal cuts short; the default of `options.sleep`. */
function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    // Whichever fires first cleans up the other, so a long poll loop never accumulates abort listeners.
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface StartFlags {
  readonly briefRequest?: string;
  readonly tier?: number;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly maxActiveRuns: number;
  readonly abandon: boolean;
  /** Present only to reject them as usage errors. */
  readonly dryRun: boolean;
  readonly live: boolean;
}

/** One positive integer flag value, or null when malformed. */
function positiveInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/**
 * `conductor start`'s private flag reader: `--brief-request <file>`,
 * `--tier <n>`, `--run-id`, `--attempt-id`, `--max-active-runs <n>`,
 * `--abandon`; `--dry-run` and `--live` are read only to be refused. An
 * unknown flag, a repeated flag, a second value or a positional is a usage
 * error.
 */
function readStartFlags(argv: readonly string[], io: CliIo): StartFlags | null {
  const flags: { briefRequest?: string; tier?: number; runId?: string; attemptId?: string; maxActiveRuns?: number } = {};
  let abandon = false;
  let dryRun = false;
  let live = false;
  const seen = new Set<string>();
  const readValue = (token: string, index: number): string | null => {
    if (token.includes('=')) {
      return token.slice(token.indexOf('=') + 1);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      // The cap's missing value reads exactly as the run command's (KF-25 review).
      io.stderr(
        token === '--max-active-runs'
          ? `--max-active-runs requires a positive integer up to ${MAX_ACTIVE_RUNS_LIMIT}\n${CONDUCTOR_HELP}\n`
          : `${token} requires a value\n${CONDUCTOR_HELP}\n`,
      );
      return null;
    }
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const flag =
      token === '--brief-request' || token.startsWith('--brief-request=')
        ? 'brief-request'
        : token === '--tier' || token.startsWith('--tier=')
          ? 'tier'
          : token === '--run-id' || token.startsWith('--run-id=')
            ? 'run-id'
            : token === '--attempt-id' || token.startsWith('--attempt-id=')
              ? 'attempt-id'
              : token === '--max-active-runs' || token.startsWith('--max-active-runs=')
                ? 'max-active-runs'
                : null;
    if (token === '--abandon') {
      if (abandon) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      abandon = true;
      continue;
    }
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--live') {
      live = true;
      continue;
    }
    if (flag === null) {
      io.stderr(`Unknown conductor start flag: ${token}\n${CONDUCTOR_HELP}\n`);
      return null;
    }
    if (seen.has(flag)) {
      io.stderr(`Repeated flag: --${flag}\n${CONDUCTOR_HELP}\n`);
      return null;
    }
    const value = readValue(token, index);
    if (value === null) {
      return null;
    }
    if (!token.includes('=')) {
      index += 1;
    }
    seen.add(flag);
    if (flag === 'brief-request') {
      flags.briefRequest = value;
      continue;
    }
    if (flag === 'tier') {
      const tier = positiveInt(value);
      if (tier === null || (tier !== 1 && tier !== 2)) {
        io.stderr(`--tier must be 1 or 2\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      flags.tier = tier;
      continue;
    }
    if (flag === 'run-id') {
      flags.runId = value;
      continue;
    }
    if (flag === 'max-active-runs') {
      const parsed = positiveInt(value);
      if (parsed === null || parsed > MAX_ACTIVE_RUNS_LIMIT) {
        io.stderr(`--max-active-runs requires a positive integer up to ${MAX_ACTIVE_RUNS_LIMIT}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      flags.maxActiveRuns = parsed;
      continue;
    }
    flags.attemptId = value;
  }
  return { maxActiveRuns: 1, ...flags, abandon, dryRun, live };
}

/** How the crashed-start scan went: the caller, not the helper, tells the operator. */
type CrashedStartScan = 'complete' | 'incomplete' | 'failed';

/**
 * AD-2: raise one stored attention item per crashed start the status view
 * reports that has been held for at least CRASHED_START_NOTICE_MINUTES, except
 * the attempt a retry continues (`skipAttemptId`). A younger candidate may be a
 * live start still preparing, so it raises nothing. The body is exactly the five
 * keys of `RecordAttentionItemBody`. Best-effort: a refusal or throw never fails
 * a start. It prints nothing; it returns how the scan went.
 */
async function raiseCrashedStartNotices(
  runtime: FleetCliRuntime,
  nowIso: string,
  skipAttemptId: string | undefined,
): Promise<CrashedStartScan> {
  let result: Awaited<ReturnType<FleetCliRuntime['conductor']['inspectLaneRuns']['inspectLaneRuns']>>;
  try {
    result = await runtime.conductor.inspectLaneRuns.inspectLaneRuns({ nowIso });
  } catch {
    return 'failed';
  }
  if (result.outcome !== 'listed') {
    return 'complete';
  }
  for (const crashed of result.crashedStarts) {
    if (crashed.attemptId === skipAttemptId || crashed.workOrderId === null) {
      continue;
    }
    if (crashed.heldMinutes === null || crashed.heldMinutes < CRASHED_START_NOTICE_MINUTES) {
      continue;
    }
    let workOrder: WorkOrderRecord | null;
    try {
      workOrder = await runtime.execution.workOrderRepository.findWorkOrderById(crashed.workOrderId);
    } catch {
      continue;
    }
    if (workOrder === null) {
      continue;
    }
    // AD-2: the notice reads the closed-code ledger. Only a recorded fact
    // names the step and reason code, so the old sentence stays when the
    // ledger is empty or unreadable.
    let summary = `A lane start crashed and left capacity slot ${crashed.slotIndex} held for attempt ${crashed.attemptId}.`;
    try {
      const ledger = await runtime.execution.executionJournal.listStartIncompleteForAttempt?.(crashed.attemptId);
      if (ledger !== undefined && ledger.outcome === 'listed' && ledger.facts.length > 0) {
        const fact = ledger.facts[ledger.facts.length - 1];
        summary = crashedStartNoticeSummary({ slotIndex: crashed.slotIndex, attemptId: crashed.attemptId, fact });
      }
    } catch {
      // keep the old summary
    }
    const body = {
      projectId: workOrder.projectId,
      kind: 'crashed-start',
      subject: { kind: 'attempt', ref: crashed.attemptId },
      workOrderId: crashed.workOrderId,
      summary,
    };
    try {
      await runtime.coordination.recordAttentionItem.recordAttentionItem(body, 'conductor');
    } catch {
      // A notice never fails a start.
    }
  }
  return result.crashedStartsIncomplete === true ? 'incomplete' : 'complete';
}

/** The operator's line for a scan that did not check every held reservation, or null when it did. */
function crashedStartScanWarning(command: string, scan: CrashedStartScan): string | null {
  if (scan === 'incomplete') {
    return `conductor ${command}: the crashed-start scan was incomplete; some held reservations were not checked\n`;
  }
  if (scan === 'failed') {
    return `conductor ${command}: the crashed-start scan failed; held reservations were not checked\n`;
  }
  return null;
}

/**
 * `conductor start` (K7-D7): reserve capacity, prepare the run's worktree at
 * the reserved path, place the brief, record the first attempt and the run.
 * It runs no model and dispatches nothing; it takes no `--live`. Guarded, in
 * order: `--dry-run`/`--live` refused, a durable state directory required,
 * `policy.conductor.enabled` required (not for `--abandon`, which only
 * releases what an earlier start made). The halt marker is not consulted.
 */
async function startCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = readStartFlags(argv, io);
  if (flags === null) {
    return 2;
  }
  if (flags.dryRun) {
    io.stderr(`conductor start --dry-run is not supported\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (flags.live) {
    io.stderr(`conductor start takes no --live; --live names conductor run\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  // An in-memory start would leave a reservation and a worktree no later
  // command can find, so a durable state directory is required even for
  // --abandon.
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor start needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const driver = buildDriverOf(runtime, options, flags.maxActiveRuns);
  if (flags.abandon) {
    if (!flags.runId || !flags.attemptId) {
      io.stderr(`conductor start --abandon needs both --run-id and --attempt-id\n${CONDUCTOR_HELP}\n`);
      return 2;
    }
    if (driver.start === null) {
      io.stderr(`conductor start --abandon has no start port in this driver\n${CONDUCTOR_HELP}\n`);
      return 2;
    }
    const nowIso = nowIsoOf(options);
    const result = await driver.start.abandonStart({
      runId: flags.runId,
      attemptId: flags.attemptId,
      nowIso,
    });
    io.stdout(`${JSON.stringify(result)}\n`);
    return exitFor(result);
  }
  if (!flags.abandon && driver.policy.enabled !== true) {
    // Checked before the brief file is read and before the start port is
    // called: a disabled conductor must not touch host state.
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'conductor-disabled' })}\n`);
    return 1;
  }
  if ((flags.runId === undefined) !== (flags.attemptId === undefined)) {
    io.stderr(`--run-id and --attempt-id are given together or not at all\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (flags.briefRequest === undefined) {
    io.stderr(`conductor start requires --brief-request <file>\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (flags.tier === undefined) {
    io.stderr(`conductor start requires --tier 1 or 2\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const brief = readBriefRequest(flags.briefRequest, io);
  if (brief === null) {
    return 2;
  }
  const runId = flags.runId ?? 'run-' + runtime.conductor.newUlid();
  const attemptId = flags.attemptId ?? 'attempt-' + runtime.conductor.newUlid();
  if (RUN_ID_PATTERN.test(runId) === false || ATTEMPT_ID_PATTERN.test(attemptId) === false) {
    io.stderr(`--run-id and --attempt-id must be 'run-<ULID>' and 'attempt-<ULID>'\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (driver.start === null) {
    io.stderr(`conductor start has no start port in this driver\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  // AD-2: surface crashed-start reservations as attention items. The flags
  // and the brief are validated above; the scan writes stored items, so it
  // must not run before a usage error. Best-effort; a retry with the same
  // attempt id continues the crashed start, so it raises nothing for it. The
  // `--abandon` path returned earlier and raises nothing.
  const scanWarning = crashedStartScanWarning('start', await raiseCrashedStartNotices(runtime, nowIsoOf(options), flags.attemptId));
  if (scanWarning !== null) {
    io.stderr(scanWarning);
  }
  const result = await driver.start.startLaneRun({
    runId,
    attemptId,
    tier: flags.tier as 1 | 2,
    runPolicyRevision: driver.runPolicyRevision,
    brief: brief as never,
    nowIso: nowIsoOf(options),
  });
  if (result.outcome === 'incomplete') {
    io.stdout(
      `${JSON.stringify({
        outcome: 'incomplete',
        runId: result.runId,
        attemptId: result.attemptId,
        step: result.step,
        reason: result.reason,
        retry: `conductor start --brief-request ${flags.briefRequest} --tier ${flags.tier} --run-id ${result.runId} --attempt-id ${result.attemptId}${flags.maxActiveRuns !== undefined && flags.maxActiveRuns !== 1 ? ` --max-active-runs ${flags.maxActiveRuns}` : ''}`,
      })}\n`,
    );
    await raiseStartIncompleteAttention(runtime, brief, result, nowIsoOf(options), io);
    return 1;
  }
  if (result.outcome === 'no-capacity') {
    const blocked = safeOwnDataValue(result, 'blockedBy').value;
    const sanitized = sanitizeAdmissionBlockersForOutput(blocked);
    const reason = admissionReasonCode(safeOwnDataValue(result, 'reason').value);
    io.stdout(
      `${JSON.stringify({
        outcome: 'no-capacity',
        ...(reason === undefined ? {} : { reason }),
        ...(sanitized === undefined ? {} : { blockedBy: sanitized }),
      })}\n`,
    );
    const line = formatAdmissionNoCapacityLog(blocked);
    if (line !== null) {
      io.stderr(`conductor start: ${line}\n`);
    }
    return 1;
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  // start's own outcome table: started completes; refused, no-capacity and
  // incomplete (handled above) exit 1.
  return result.outcome === 'started' ? 0 : 1;
}

/** The injected driver builder, or the live builder over the runtime's ports. */
function buildDriverOf(
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  maxActiveRuns: number,
): ConductorDriver {
  return options.buildDriver !== undefined
    ? options.buildDriver(runtime, 'live', { maxActiveRuns })
    : buildLiveConductorDriver(runtime, { maxActiveRuns, stateDir: options.stateDir });
}

/** The clock override, or the system clock. */
function nowIsoOf(options: ConductorCliOptions): string {
  return options.now !== undefined ? options.now() : new Date().toISOString();
}

/** The most reservations one scan reads; a longer list is treated as unreadable (fail closed). */
const RESERVATION_SCAN_LIMIT = 10_000;

type HeldReservationLookup =
  | { readonly kind: 'none' }
  | { readonly kind: 'held'; readonly slotIndex: number | null }
  | { readonly kind: 'unreadable' };

/** An own data property's value; a getter, an accessor or a missing key reads as absent, and no getter is ever run. */
function ownDataValue(source: object, key: string): { readonly present: boolean; readonly value?: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || !('value' in descriptor)) {
    return { present: false };
  }
  return { present: true, value: descriptor.value };
}

/** The blockers an admission refusal names (the shape `StartLaneRunResult` carries on `no-capacity`). */
type LaneRunAdmissionBlockers = NonNullable<Extract<StartLaneRunResult, { readonly outcome: 'no-capacity' }>['blockedBy']>;

/** `ownDataValue` that never throws: a Proxy is refused before any trap can run, and a throwing descriptor reads as absent. */
function safeOwnDataValue(source: object, key: string): { readonly present: boolean; readonly value?: unknown } {
  try {
    if (types.isProxy(source)) {
      return { present: false };
    }
    return ownDataValue(source, key);
  } catch {
    return { present: false };
  }
}

/** `Array.isArray` that never throws: a Proxy (revoked or not) is refused and is not an array. */
function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return !types.isProxy(value) && Array.isArray(value);
  } catch {
    return false;
  }
}

/** An array's length; `null` when reading it throws or it is not a non-negative finite integer. */
function safeArrayLength(value: readonly unknown[]): number | null {
  try {
    const length: unknown = value.length;
    return typeof length === 'number' && Number.isInteger(length) && length >= 0 ? length : null;
  } catch {
    return null;
  }
}

/** The longest raw string any blocker value is allowed to reach a regex or a scan (before any processing). */
const ADMISSION_BLOCKER_RAW_MAX_CHARS = 4096;
/** The longest displayed blocker or unreadable id, in characters. */
const ADMISSION_BLOCKER_ID_MAX_CHARS = 120;
/** The most blockers (and unreadable work orders) one log line names. */
const ADMISSION_BLOCKER_LOG_LIMIT = 5;
/** The most array entries one blocker list is read through. */
const ADMISSION_BLOCKER_ARRAY_SCAN_LIMIT = 10_000;

const REDACTED = '[REDACTED]';

/** Provider-shaped credential prefixes, anchored so ordinary words such as `task-queue` do not match. */
const CREDENTIAL_TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8,}|xox[baprs]-[A-Za-z0-9-]{4,})/;
/** Header, key block, URL userinfo and `name=value` assignment shapes. */
const CREDENTIAL_SHAPE_PATTERN =
  /bearer\s+\S{6,}|-----begin [a-z ]*private key-----|[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@|(?:token|secret|password|passwd|api[_-]?key)\s*[=:]\s*\S+/i;

/** True when `text` is shaped like a credential. Pure. */
function looksLikeCredential(text: string): boolean {
  return CREDENTIAL_TOKEN_PATTERN.test(text) || CREDENTIAL_SHAPE_PATTERN.test(text);
}

function isCsiFinal(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

/**
 * Removes terminal control: CSI (`ESC [` and C1 `0x9b`) and OSC (`ESC ]`, ended by BEL or ST) sequences,
 * any other escape pair, and every remaining C0, DEL and C1 control character. Line breaks go too, so the
 * result is a single line. Linear in the input, with no regex.
 */
function stripTerminalControl(text: string): string {
  let out = '';
  const chars = Array.from(text);
  let i = 0;
  while (i < chars.length) {
    const code = chars[i].codePointAt(0) ?? 0;
    if (code === 0x1b || code === 0x9b || code === 0x9d) {
      const next = code === 0x1b ? (chars[i + 1]?.codePointAt(0) ?? -1) : code === 0x9b ? 0x5b : 0x5d;
      i += code === 0x1b ? 2 : 1;
      if (next === 0x5b) {
        while (i < chars.length && !isCsiFinal(chars[i].codePointAt(0) ?? 0)) {
          i += 1;
        }
        i += 1;
      } else if (next === 0x5d) {
        while (i < chars.length) {
          const c = chars[i].codePointAt(0) ?? 0;
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && chars[i + 1] === '\\') {
            i += 2;
            break;
          }
          i += 1;
        }
      }
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += chars[i];
    i += 1;
  }
  return out;
}

/**
 * One blocker string made safe to emit: sliced to the raw cap before any processing, stripped of terminal
 * control, and replaced whole by `[REDACTED]` when it (before or after stripping) is credential-shaped.
 */
function sanitizeBlockerText(value: string): string {
  const raw = value.slice(0, ADMISSION_BLOCKER_RAW_MAX_CHARS);
  const stripped = stripTerminalControl(raw);
  return looksLikeCredential(raw) || looksLikeCredential(stripped) ? REDACTED : stripped;
}

function boundText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** The closed set of admission refusal reasons a `no-capacity` answer may carry on stdout. */
const ADMISSION_REASON_CODES = ['dependency-pending', 'path-overlap', 'base-red'] as const;
type AdmissionReasonCode = (typeof ADMISSION_REASON_CODES)[number];

function admissionReasonCode(value: unknown): AdmissionReasonCode | undefined {
  return ADMISSION_REASON_CODES.find((code) => code === value);
}

/** A work-order id token: bounded, no whitespace, slash or control character, and never credential-shaped. */
const ADMISSION_ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
/** The most pending dependency ids one stdout document names. */
const ADMISSION_PENDING_OUTPUT_LIMIT = 64;

function isAdmissionIdToken(value: unknown): value is string {
  return typeof value === 'string' && ADMISSION_ID_TOKEN.test(value) && !looksLikeCredential(value);
}

/** An overlap's owned path as a closed code, never the raw (untrusted) path text. */
function overlapPathCode(path: string): 'whole-work-order' | 'path-overlap' {
  return path === '(whole work order)' ? 'whole-work-order' : 'path-overlap';
}

interface PendingDependencies {
  /** Valid, deduplicated id tokens, in order, bounded. */
  readonly ids: readonly string[];
  /** The array's full length; larger than `validCount` when entries were invalid or duplicate. */
  readonly count: number;
  /** How many valid unique ids the array held, before `ids` was bounded. */
  readonly validCount: number;
}

/**
 * `pendingDependencies` read as a dense array of strings; `null` when absent, not an array, sparse, over the scan
 * limit or unreadable (never `[]` or partial garbage).
 */
function readPendingDependencies(source: object): PendingDependencies | null {
  const field = safeOwnDataValue(source, 'pendingDependencies');
  if (!field.present || !safeIsArray(field.value)) {
    return null;
  }
  const length = safeArrayLength(field.value);
  if (length === null || length > ADMISSION_BLOCKER_ARRAY_SCAN_LIMIT) {
    return null;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < length; index += 1) {
    const entry = safeOwnDataValue(field.value, String(index));
    if (!entry.present) {
      return null;
    }
    if (isAdmissionIdToken(entry.value) && !seen.has(entry.value)) {
      seen.add(entry.value);
      if (ids.length < ADMISSION_PENDING_OUTPUT_LIMIT) {
        ids.push(entry.value);
      }
    }
  }
  return { ids, count: length, validCount: seen.size };
}

interface BlockerStrings {
  /** The field's full array length (never capped by the scan limit); 0 when absent or unreadable. */
  readonly length: number;
  /** The raw string entries found in the first `ADMISSION_BLOCKER_ARRAY_SCAN_LIMIT` slots, in order. */
  readonly strings: readonly string[];
}

/** One untrusted list field of `blockedBy`: its full length and its string entries, read without a getter or a throw. */
function readBlockerStrings(source: object, key: string): BlockerStrings | null {
  const field = safeOwnDataValue(source, key);
  if (!field.present || !safeIsArray(field.value)) {
    return null;
  }
  const length = safeArrayLength(field.value);
  if (length === null) {
    return null;
  }
  const strings: string[] = [];
  const scan = Math.min(length, ADMISSION_BLOCKER_ARRAY_SCAN_LIMIT);
  for (let index = 0; index < scan; index += 1) {
    const entry = safeOwnDataValue(field.value, String(index));
    if (!entry.present) {
      // A hole or an accessor: the list is not a dense array, so the field is omitted, never partly read.
      return null;
    }
    if (typeof entry.value === 'string') {
      strings.push(entry.value);
    }
  }
  return { length, strings };
}

interface BlockerOverlapRead {
  readonly kind: 'run' | 'attempt';
  readonly id: string;
  readonly path: string;
}

/** The `overlaps` field: only well-formed entries, scanned up to the limit, each read by data property. */
function readBlockerOverlaps(source: object): readonly BlockerOverlapRead[] | null {
  const field = safeOwnDataValue(source, 'overlaps');
  if (!field.present || !safeIsArray(field.value)) {
    return null;
  }
  const length = safeArrayLength(field.value);
  if (length === null) {
    return null;
  }
  const overlaps: BlockerOverlapRead[] = [];
  const scan = Math.min(length, ADMISSION_BLOCKER_ARRAY_SCAN_LIMIT);
  for (let index = 0; index < scan; index += 1) {
    const entry = safeOwnDataValue(field.value, String(index));
    if (!entry.present) {
      // A hole or an accessor: the list is not a dense array, so the field is omitted, never partly read.
      return null;
    }
    if (typeof entry.value !== 'object' || entry.value === null || safeIsArray(entry.value)) {
      continue;
    }
    const kind = safeOwnDataValue(entry.value, 'kind');
    const id = safeOwnDataValue(entry.value, 'id');
    const path = safeOwnDataValue(entry.value, 'path');
    if ((kind.value === 'run' || kind.value === 'attempt') && isAdmissionIdToken(id.value) && typeof path.value === 'string') {
      overlaps.push({ kind: kind.value, id: id.value, path: path.value });
    }
  }
  return overlaps;
}

/** `blockedBy` as an object; `null` for a non-object, an array or a revoked Proxy (whose prototype read throws). */
function blockersObject(blockedBy: unknown): object | null {
  if (blockedBy === null || typeof blockedBy !== 'object' || types.isProxy(blockedBy) || safeIsArray(blockedBy)) {
    return null;
  }
  try {
    Object.getPrototypeOf(blockedBy);
  } catch {
    return null;
  }
  return blockedBy;
}

/**
 * The `blockedBy` of an admission refusal made safe for stdout JSON: every string sliced, stripped of terminal
 * control and credential-redacted (ordinary ids and paths are unchanged), lists read up to 10_000 entries,
 * malformed entries dropped. `undefined` for anything that is not an object. Never throws, never runs a getter.
 */
export function sanitizeAdmissionBlockersForOutput(
  blockedBy: unknown,
): (LaneRunAdmissionBlockers & { readonly pendingDependencyCount?: number }) | undefined {
  const source = blockersObject(blockedBy);
  if (source === null) {
    return undefined;
  }
  const clean = (key: string): readonly string[] | null =>
    readBlockerStrings(source, key)?.strings.map(sanitizeBlockerText) ?? null;
  const overlaps = readBlockerOverlaps(source);
  const unreadable = clean('unreadable');
  const pending = readPendingDependencies(source);
  return {
    runIds: clean('runIds') ?? [],
    attemptIds: clean('attemptIds') ?? [],
    ...(unreadable === null ? {} : { unreadable }),
    ...(pending === null || pending.count === 0
      ? {}
      : pending.ids.length > 0
        ? { pendingDependencies: pending.ids }
        : { pendingDependencyCount: pending.count }),
    ...(overlaps === null
      ? {}
      : {
          overlaps: overlaps.map((overlap) => ({
            kind: overlap.kind,
            id: sanitizeBlockerText(overlap.id),
            path: overlapPathCode(overlap.path),
          })),
        }),
  };
}

/** A pass result whose `waiting admission` steps carry sanitized `blockedBy` (or none), for stdout JSON. */
function withSanitizedAdmissionBlockers(result: RunConductorPassResult): RunConductorPassResult {
  if (result.outcome !== 'completed') {
    return result;
  }
  return {
    ...result,
    runs: result.runs.map((report) =>
      report.outcome !== 'advanced'
        ? report
        : {
            ...report,
            steps: report.steps.map((step) => {
              if (step.outcome !== 'waiting' || step.reason !== 'admission') {
                return step;
              }
              const blocked = safeOwnDataValue(step, 'blockedBy');
              if (!blocked.present) {
                // A fresh object, never the original: an own accessor on `blockedBy` reads as absent here
                // and must not reach JSON.stringify.
                return { outcome: 'waiting' as const, reason: 'admission' as const };
              }
              const sanitized = sanitizeAdmissionBlockersForOutput(blocked.value);
              return sanitized === undefined
                ? { outcome: 'waiting' as const, reason: 'admission' as const }
                : { outcome: 'waiting' as const, reason: 'admission' as const, blockedBy: sanitized };
            }),
          },
    ),
  };
}

/** One stderr line per advanced run whose last step waits on admission, naming its blockers. */
function logAdmissionWaits(io: CliIo, result: RunConductorPassResult): void {
  if (result.outcome !== 'completed') {
    return;
  }
  for (const report of result.runs) {
    if (report.outcome !== 'advanced') {
      continue;
    }
    const step = report.steps[report.steps.length - 1];
    if (step === undefined || step.outcome !== 'waiting' || step.reason !== 'admission') {
      continue;
    }
    const line = formatAdmissionNoCapacityLog(safeOwnDataValue(step, 'blockedBy').value);
    if (line !== null) {
      io.stderr(`conductor run: ${boundText(sanitizeBlockerText(report.runId), ADMISSION_BLOCKER_ID_MAX_CHARS)} ${line}\n`);
    }
  }
}

/**
 * The one stderr line for an admission refusal: how many runs and reservations block, the first five by id with
 * the first overlapping owned path of each, `+N more` from the full array lengths, and the unreadable work orders
 * on their own. Single line, bounded, credential-redacted, with terminal control stripped. `null` when nothing
 * names a blocker or the input is not an object. Never throws.
 */
export function formatAdmissionNoCapacityLog(blockedBy: unknown): string | null {
  try {
    const source = blockersObject(blockedBy);
    if (source === null) {
      return null;
    }
    const runs = readBlockerStrings(source, 'runIds');
    const attempts = readBlockerStrings(source, 'attemptIds');
    const unreadable = readBlockerStrings(source, 'unreadable');
    const pending = readPendingDependencies(source);
    const runCount = runs?.length ?? 0;
    const attemptCount = attempts?.length ?? 0;
    const unreadableCount = unreadable?.length ?? 0;
    const pendingCount = pending?.validCount ?? 0;
    if (runCount === 0 && attemptCount === 0 && unreadableCount === 0 && pendingCount === 0) {
      return null;
    }
    const overlaps = readBlockerOverlaps(source) ?? [];
    const candidates: Array<{ readonly kind: 'run' | 'attempt'; readonly id: string }> = [
      ...(runs?.strings ?? []).map((id) => ({ kind: 'run' as const, id })),
      ...(attempts?.strings ?? []).map((id) => ({ kind: 'attempt' as const, id })),
    ].slice(0, ADMISSION_BLOCKER_LOG_LIMIT);
    const shown = candidates.map((candidate) => {
      const id = boundText(sanitizeBlockerText(candidate.id), ADMISSION_BLOCKER_ID_MAX_CHARS);
      const overlap = overlaps.find((entry) => entry.kind === candidate.kind && entry.id === candidate.id);
      return overlap === undefined
        ? id
        : `${id} (${overlapPathCode(overlap.path)})`;
    });
    const total = runCount + attemptCount;
    let line = `blocked by ${runCount} run(s) and ${attemptCount} reservation(s)`;
    if (shown.length > 0) {
      line += `: ${shown.join(', ')}`;
    }
    if (total > ADMISSION_BLOCKER_LOG_LIMIT) {
      line += `, +${total - shown.length} more`;
    }
    if (unreadableCount > 0) {
      const ids = (unreadable?.strings ?? [])
        .slice(0, ADMISSION_BLOCKER_LOG_LIMIT)
        .map((id) => boundText(sanitizeBlockerText(id), ADMISSION_BLOCKER_ID_MAX_CHARS));
      line += `; unreadable work order: ${ids.join(', ')}`;
      if (unreadableCount > ADMISSION_BLOCKER_LOG_LIMIT) {
        line += `, +${unreadableCount - ids.length} more`;
      }
    }
    if (pending !== null && pendingCount > 0) {
      const shownIds = pending.ids.slice(0, ADMISSION_BLOCKER_LOG_LIMIT);
      line += `; pending dependencies: ${shownIds.join(', ')}${pending.validCount > shownIds.length ? `, +${pending.validCount - shownIds.length} more` : ''}`;
    }
    return line;
  } catch {
    return null;
  }
}

/**
 * Looks for a held reservation of `attemptId` in an untrusted list. `none` only
 * after a complete read of a plain array in which every entry was a plain
 * object read by data property; anything else is `unreadable`, which the
 * caller treats as "may be held" (fail closed).
 */
function findHeldReservation(reservations: unknown, attemptId: string): HeldReservationLookup {
  if (!Array.isArray(reservations) || reservations.length > RESERVATION_SCAN_LIMIT) {
    return { kind: 'unreadable' };
  }
  for (let index = 0; index < reservations.length; index += 1) {
    const entryProperty = ownDataValue(reservations, String(index));
    const entry = entryProperty.value;
    if (!entryProperty.present || typeof entry !== 'object' || entry === null) {
      return { kind: 'unreadable' };
    }
    const entryAttempt = ownDataValue(entry, 'attemptId');
    const entryHeld = ownDataValue(entry, 'held');
    if (!entryAttempt.present || !entryHeld.present) {
      return { kind: 'unreadable' };
    }
    if (entryAttempt.value === attemptId && entryHeld.value === true) {
      const slot = ownDataValue(entry, 'slotIndex');
      return { kind: 'held', slotIndex: slot.present && typeof slot.value === 'number' ? slot.value : null };
    }
  }
  return { kind: 'none' };
}

/**
 * AD-2 fallback: when the start use case returned `incomplete` without a
 * recorded ledger fact, raise a `crashed-start` attention item immediately
 * with the closed code. Best-effort: a refusal or throw only writes one stderr
 * line (the closed code, never the detail) and never changes the stdout result
 * or the exit code. When the ledger already holds the fact for this step and
 * code, or the reason is not a closed code, nothing is raised.
 */
async function raiseStartIncompleteAttention(
  runtime: FleetCliRuntime,
  brief: Record<string, unknown>,
  result: Extract<StartLaneRunResult, { outcome: 'incomplete' }>,
  nowIso: string,
  io: CliIo,
): Promise<void> {
  const code = startIncompleteReasonCode(result.reason);
  let factPresent = false;
  try {
    const ledger = await runtime.execution.executionJournal.listStartIncompleteForAttempt?.(result.attemptId);
    if (ledger !== undefined && ledger.outcome === 'listed') {
      factPresent = ledger.facts.some((fact) => fact.step === result.step && fact.reasonCode === code);
    }
  } catch {
    factPresent = false;
  }
  if (factPresent || code === null) {
    return;
  }
  let slotIndex: number | null = null;
  try {
    const reservations: unknown = await runtime.execution.executionJournal.listActiveReservations();
    const found = findHeldReservation(reservations, result.attemptId);
    if (found.kind === 'none') {
      // A successful, fully readable list with no held reservation for this
      // attempt: no slot is held, so "left a slot held" would mislead.
      return;
    }
    if (found.kind === 'held') {
      slotIndex = found.slotIndex;
    }
  } catch {
    slotIndex = null;
  }
  const summary = crashedStartNoticeSummary({
    slotIndex,
    attemptId: result.attemptId,
    fact: {
      runId: result.runId,
      attemptId: result.attemptId,
      step: result.step,
      reasonCode: code,
      recordedAtIso: nowIso,
    },
  });
  const body = {
    projectId: brief.projectId as string,
    kind: 'crashed-start',
    subject: { kind: 'attempt', ref: result.attemptId },
    workOrderId: brief.workOrderId as string,
    summary,
  };
  try {
    const raised = await runtime.coordination.recordAttentionItem.recordAttentionItem(body, 'conductor');
    if (raised.outcome === 'refused') {
      io.stderr(`start-incomplete-unrecorded step=${result.step} reason=${code}\n`);
    }
  } catch {
    io.stderr(`start-incomplete-unrecorded step=${result.step} reason=${code}\n`);
  }
}

/**
 * The options the `conductor run` driver builders take: `maxActiveRuns`
 * always, `passConcurrency` only when the flag was given (KF-34b), so a
 * default run's builder options stay exactly what they were before.
 */
function driverOptionsOf(flags: RunFlags): { readonly maxActiveRuns: number; readonly passConcurrency?: number } {
  return {
    maxActiveRuns: flags.maxActiveRuns,
    ...(flags.passConcurrency === undefined ? {} : { passConcurrency: flags.passConcurrency }),
  };
}

/** The `--brief-request` JSON payload: an object with no `worktreePath` and no `attemptId`. */
function readBriefRequest(filePath: string, io: CliIo): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    io.stderr(`--brief-request must be a readable JSON object file: ${filePath}\n${CONDUCTOR_HELP}\n`);
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    io.stderr(`--brief-request must be a readable JSON object file: ${filePath}\n${CONDUCTOR_HELP}\n`);
    return null;
  }
  const brief = parsed as Record<string, unknown>;
  if ('worktreePath' in brief || 'attemptId' in brief) {
    io.stderr(
      `--brief-request must not carry worktreePath or attemptId; the start use case sets both\n${CONDUCTOR_HELP}\n`,
    );
    return null;
  }
  return brief;
}

interface RunFlags {
  readonly live: boolean;
  readonly dryRun: boolean;
  readonly once: boolean;
  readonly maxActiveRuns: number;
  /** KF-34b: present only when `--pass-concurrency` was given; absent = 1. */
  readonly passConcurrency?: number;
}

/** `--max-active-runs` is a positive integer up to 64, default 1 (K7-D5). */
const MAX_ACTIVE_RUNS_LIMIT = 64;

/**
 * KF-34b: `--pass-concurrency` is a positive integer up to 4, default 1
 * (owner decision 2026-10-30: the first wide run stops at 4; KF-34d, lease
 * upkeep during long steps, is deferred). Raising this above 4 is a one-line
 * orchestrator change, Tier 2, whose proof in the PR names KF-34d merged and
 * a recorded run at 4.
 */
export const PASS_CONCURRENCY_LIMIT = 4;

/**
 * `conductor run`'s private flag reader: exactly one of `--live`/`--dry-run`,
 * `--once`, `--max-active-runs <n>`, `--pass-concurrency <n>`. An unknown
 * flag, a repeated flag or a positional is a usage error.
 */
function readRunFlags(argv: readonly string[], io: CliIo): RunFlags | null {
  let live = false;
  let dryRun = false;
  let once = false;
  let maxActiveRuns = 1;
  let passConcurrency: number | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const isMaxRuns = token === '--max-active-runs' || token.startsWith('--max-active-runs=');
    const isPassConcurrency = token === '--pass-concurrency' || token.startsWith('--pass-concurrency=');
    if (token === '--live') {
      if (live) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      live = true;
      continue;
    }
    if (token === '--dry-run') {
      if (dryRun) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      dryRun = true;
      continue;
    }
    if (token === '--once') {
      if (once) {
        io.stderr(`Repeated flag: ${token}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      once = true;
      continue;
    }
    if (isMaxRuns || isPassConcurrency) {
      const flag = isMaxRuns ? 'max-active-runs' : 'pass-concurrency';
      if (seen.has(flag)) {
        io.stderr(`Repeated flag: --${flag}\n${CONDUCTOR_HELP}\n`);
        return null;
      }
      seen.add(flag);
      const value = token.includes('=')
        ? token.slice(token.indexOf('=') + 1)
        : argv[index + 1];
      if (!token.includes('=')) {
        index += 1;
      }
      const parsed = positiveInt(value);
      if (parsed === null) {
        io.stderr(
          isMaxRuns
            ? `--max-active-runs requires a positive integer up to ${MAX_ACTIVE_RUNS_LIMIT}\n${CONDUCTOR_HELP}\n`
            : `--pass-concurrency requires a positive integer up to ${PASS_CONCURRENCY_LIMIT}\n${CONDUCTOR_HELP}\n`,
        );
        return null;
      }
      if (isMaxRuns) {
        if (parsed > MAX_ACTIVE_RUNS_LIMIT) {
          io.stderr(`--max-active-runs requires a positive integer up to ${MAX_ACTIVE_RUNS_LIMIT}\n${CONDUCTOR_HELP}\n`);
          return null;
        }
        maxActiveRuns = parsed;
      } else {
        if (parsed > PASS_CONCURRENCY_LIMIT) {
          io.stderr(`--pass-concurrency requires a positive integer up to ${PASS_CONCURRENCY_LIMIT}\n${CONDUCTOR_HELP}\n`);
          return null;
        }
        passConcurrency = parsed;
      }
      continue;
    }
    io.stderr(`Unknown conductor run flag: ${token}\n${CONDUCTOR_HELP}\n`);
    return null;
  }
  // KF-34b: more workers than the active-run cap would idle; a wider pass
  // waits for the cap to be raised.
  if (passConcurrency !== undefined && passConcurrency > maxActiveRuns) {
    io.stderr(
      `--pass-concurrency requires a positive integer up to --max-active-runs (${maxActiveRuns})\n${CONDUCTOR_HELP}\n`,
    );
    return null;
  }
  return { live, dryRun, once, maxActiveRuns, ...(passConcurrency === undefined ? {} : { passConcurrency }) };
}

/**
 * OT5: marks one advanced run for telemetry export. Telemetry is off the
 * lane's critical path: a throwing mark adapter never fails a pass, and a
 * lost mark only delays the next export.
 */
function markRunQuietly(mark: RunTelemetryMarkPort | undefined, runId: string): void {
  try {
    mark?.mark({ kind: 'run', runId });
  } catch {
    // a lost mark delays only the next export (plan §3.3)
  }
}

/**
 * OT5: stops the driver's background exporter within the 2 s stop race of plan
 * §3.5 (line 202). The timer is unref()'d and cleared when the exporter's own
 * stop settles first; synchronous throws and rejected stop promises are
 * absorbed, so the driver's exit is delayed by at most 2 s.
 */
async function stopTelemetryExporter(runtime: FleetCliRuntime): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => resolve(), 2_000);
    timer.unref();
  });
  try {
    await Promise.race([runtime.telemetry.stopExporter?.() ?? Promise.resolve(), timeout]);
  } catch {
    // absorbed: telemetry never changes an exit code
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** The interrupt marker `resolveWakeReader` returns when the stop signal ends the opener wait. */
const WAKE_OPENER_INTERRUPTED = 'wake-opener-interrupted';

/**
 * K9: build the change-feed wake reader for a live run. An injected reader
 * wins; otherwise the environment must configure both the API base URL and a
 * wake-token file, and the opener must succeed — a reader that cannot open
 * prints one line and leaves the driver polling. The opener wait races the
 * stop signal: an API that never answers must not hold the run hostage, so an
 * interrupt ends the wait (and the production opener's fetch); the caller stops
 * the tunnel and the `finally` stops the exporter and closes the reader.
 */
async function resolveWakeReader(
  io: CliIo,
  options: ConductorCliOptions,
  signal: AbortSignal,
): Promise<ChangeWakeReader | undefined | typeof WAKE_OPENER_INTERRUPTED> {
  if (options.wakeReader !== undefined) {
    return options.wakeReader ?? undefined;
  }
  const config = resolveWakeConfig(process.env);
  if (config === null) {
    return undefined;
  }
  const opener =
    options.openWakeReader ?? ((open: { readonly baseUrl: string; readonly token: string }) => openChangeWakeReader({ ...open, signal }));
  let onAbort: (() => void) | null = null;
  const interrupted = new Promise<typeof WAKE_OPENER_INTERRUPTED>((resolve) => {
    onAbort = () => resolve(WAKE_OPENER_INTERRUPTED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // The opener's promise is settled into a value before racing, so a later
    // rejection can never surface as an unhandled rejection after the race.
    const openerPromise = opener(config).then(
      (reader): ChangeWakeReader | null => reader,
      (): ChangeWakeReader | null => null,
    );
    const raced = await Promise.race([openerPromise.then((reader) => ({ reader })), interrupted]);
    if (raced === WAKE_OPENER_INTERRUPTED) {
      return WAKE_OPENER_INTERRUPTED;
    }
    if (raced.reader === null) {
      io.stderr('conductor run: the change feed is unavailable; polling\n');
      return undefined;
    }
    return raced.reader;
  } finally {
    if (onAbort !== null) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** The shadow pull observer of a live run, or null when it is off or cannot be composed. */
function openShadowObserver(
  options: ConductorCliOptions,
  stateDir: string,
): Pick<ShadowPullObserver, 'observe'> | null {
  if (options.shadowObserver !== undefined) return options.shadowObserver;
  try {
    return createShadowPullObserver({ stateDir, env: process.env });
  } catch {
    return null;
  }
}

/** One bounded shadow observation; each new problem code is reported once per process and nothing reaches the pass. */
async function observeShadowPull(
  io: CliIo,
  observer: Pick<ShadowPullObserver, 'observe'> | null,
  recordProblems: ReadonlySet<string>,
  seenCodes: Set<string>,
): Promise<void> {
  if (observer === null) return;
  try {
    for (const code of [...recordProblems, ...(await observer.observe())]) {
      if (seenCodes.has(code)) continue;
      seenCodes.add(code);
      io.stderr(`${JSON.stringify({ shadowPull: code })}\n`);
    }
  } catch {
    // the shadow never affects the pass
  }
}

/**
 * `conductor run --live`: the driver. One pass at a time under the state
 * directory's driver lease, polling with back-off from 30 seconds to 2 minutes,
 * with a 10-second floor while a run waits in watching-ci or merging (D31),
 * printing one line per pass and each grace attention item once,
 * releasing its leases on SIGINT or SIGTERM. It refuses unless
 * `policy.conductor.enabled` is on, needs `--live` and a durable state
 * directory, and dispatches real lanes: it runs only with the owner's
 * explicit authority.
 */
async function runCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = readRunFlags(argv, io);
  if (flags === null) {
    await recordUsageErrorOutcome(io, runtime, options, argv);
    return 2;
  }
  if (flags.live === flags.dryRun) {
    io.stderr(`conductor run takes exactly one of --live or --dry-run\n${CONDUCTOR_HELP}\n`);
    await recordUsageErrorOutcome(io, runtime, options, argv);
    return 2;
  }
  if (flags.dryRun) {
    return await dryRunCommand(io, runtime, options, flags);
  }
  // An in-memory driver would dispatch with no durable record.
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor run --live needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  // True once the current pass has its outcome, so a later throw in the same pass records no second one.
  let passOutcomeRecorded = false;
  try {
    const driver =
      options.buildDriver !== undefined
        ? options.buildDriver(runtime, 'live', driverOptionsOf(flags))
        : buildLiveConductorDriver(runtime, { ...driverOptionsOf(flags), stateDir: options.stateDir });
    if (driver.policy.enabled !== true) {
      io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'conductor-disabled' })}\n`);
      await recordPassOutcome(io, driver.passOutcomes, passOutcomeOf(runtime, () => nowIsoOf(options), 'failed', 'conductor-disabled'));
      return 1;
    }
    // KF-35: one runner tunnel for the driver's whole lifetime. Opened before
    // the first pass (also with --once, never with --dry-run) so every ocm-run
    // call of every pass finds the dial port listening and races no forward.
    // A failure exits 1 and drives no pass; an already-listening port is an
    // operator's tunnel and takes no ownership; an owned child that exits
    // mid-run is logged once and later passes fall back to their own forwards.
    // The SIGINT/SIGTERM handlers are bound before the tunnel starts, so an
    // interrupt during the startup wait stops the tunnel child too.
    const tunnel = options.tunnel ?? runtime.runnerTunnel;
    const controller = new AbortController();
    let wake: ChangeWakeReader | undefined;
    const signal = options.stopSignal ?? controller.signal;
    const onSignal = (): void => {
      controller.abort();
    };
    const bindOwnSignals = options.stopSignal === undefined;
    if (bindOwnSignals) {
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    }
    // GCPARK1d: a stop ends any parked-worktree release between runs and before its destructive steps; the loop
    // below does not end until a release already begun has settled, so its lease is never freed under it.
    const stopRelease = (): void => runtime.conductor.releaseParkedWorktrees?.requestStop?.();
    signal.addEventListener('abort', stopRelease, { once: true });
    // The startup wait races the stop signal: an interrupt before the tunnel
    // opens stops the (possibly already spawned) child instead of orphaning it.
    let onAbort: (() => void) | null = null;
    const interrupted = new Promise<'interrupted'>((resolve) => {
      onAbort = () => resolve('interrupted');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    // O9: the orchestrator session this process registers; null until a pass
    // holds the lease. Its id drives the heartbeat gap and the final retire.
    let registeredOrchestratorId: string | null = null;
    // Registration is attempted exactly once per process, whether it succeeds or not.
    let registrationAttempted = false;
    // The heartbeat re-registers a refused (retired or missing) session once per process.
    let reRegistrationUsed = false;
    // One stderr line per distinct non-renewed heartbeat code per process.
    const seenHeartbeatCodes = new Set<string>();
    // O9 fix: the heartbeat gap is anchored to the last beat, never to the pass
    // start. A between-pass sleep up to the 60 s cap plus a fresh 60 s in-pass
    // timer would let the first beat of the next pass arrive up to 120 s after
    // the previous beat, past the 90 s lease. Waiting only the remainder of the
    // gap keeps every beat within 60 s of the last. Null until the first beat or
    // registration, so that first in-pass wait is the full gap.
    let lastHeartbeatAtMs: number | null = null;
    const nextBeatDelayMs = (): number => {
      if (lastHeartbeatAtMs === null) {
        return CONDUCTOR_HEARTBEAT_GAP_CAP_MS;
      }
      return Math.max(0, CONDUCTOR_HEARTBEAT_GAP_CAP_MS - (Date.now() - lastHeartbeatAtMs));
    };
    // O9 fix: the heartbeat used both during a pass and before the sleep. It
    // no-ops until a session id is registered and never stops the loop.
    const beatNow = async (): Promise<void> => {
      if (registeredOrchestratorId === null) {
        return;
      }
      const heartbeat = await heartbeatOrReRegisterConductorOrchestrator(
        {
          sessionRepo: runtime.coordination.orchestratorSessionRepository,
          listProfiles: () => runtime.coordination.projectProfileRepository.listProfiles(),
          installation: runtime.installation,
          clock: { nowIso: () => nowIsoOf(options) },
          newOrchestratorId: () => runtime.conductor.newUlid(),
        },
        registeredOrchestratorId,
        !reRegistrationUsed,
      );
      lastHeartbeatAtMs = Date.now();
      if (heartbeat.reRegistration !== null) {
        // Self-heal is one-shot per process.
        reRegistrationUsed = true;
        registeredOrchestratorId = heartbeat.orchestratorId;
        io.stderr(
          `${JSON.stringify(
            heartbeat.reRegistration === 'registered'
              ? { orchestrator: 're-registered', orchestratorId: heartbeat.orchestratorId }
              : { orchestrator: heartbeat.reRegistration },
          )}\n`,
        );
        if (heartbeat.reRegistration === 'registered') {
          return;
        }
      }
      if (heartbeat.code !== 'renewed' && !seenHeartbeatCodes.has(heartbeat.code)) {
        seenHeartbeatCodes.add(heartbeat.code);
        io.stderr(`${JSON.stringify({ orchestrator: heartbeat.code })}\n`);
      }
    };
    try {
      const startPromise = tunnel.ensureTunnel({
        onEarlyExit: () => {
          io.stderr(`${RUNNER_TUNNEL_EXITED_MESSAGE}\n`);
        },
        // IH1b: a failed optional host is reported by its host key alone (never
        // the alias, the port or subprocess output) and the run continues.
        onOptionalFailed: (hostName) => {
          io.stderr(`conductor run --live: optional runner tunnel failed for host ${hostName}; skipping\n`);
        },
      });
      const raced = await Promise.race([startPromise.then((outcome) => ({ outcome })), interrupted]);
      if (raced === 'interrupted') {
        // Stop what the startup already spawned, let its bounded wait finish,
        // and stop again for whatever the tail of that wait may have opened.
        await tunnel.stop();
        await startPromise;
        await tunnel.stop();
        return 0;
      }
      if (raced.outcome === 'failed') {
        io.stderr(`${RUNNER_TUNNEL_FAILED_MESSAGE}\n`);
        await recordPassOutcome(io, driver.passOutcomes, passOutcomeOf(runtime, () => nowIsoOf(options), 'failed', 'runner-tunnel-failed'));
        return 1;
      }
      // OT5: start the background exporter once the tunnel is up; it drains
      // marks off the critical path. Never throws, but the isolation test proves
      // a throwing start cannot affect the run.
      try {
        runtime.telemetry.startExporter?.();
      } catch {
        // a lost exporter delays only the next export
      }
      // K9: open the change-feed wake reader (when configured) so a signal ends
      // the between-passes sleep; a reader that cannot open never prevents
      // polling, and the stop signal ends the opener wait itself (an API that
      // never answers cannot hold the run hostage).
      const opened = await resolveWakeReader(io, options, signal);
      if (opened === WAKE_OPENER_INTERRUPTED) {
        // Same contract as the tunnel startup race: an interrupt ends the opener
        // wait, and the owned tunnel is stopped here too — the poll loop never
        // starts, so its tunnel-release path would otherwise be skipped.
        await tunnel.stop();
        return 0;
      }
      wake = opened;
      const holderId = 'driver-' + runtime.conductor.newUlid();
      const seenAttention = new Set<string>();
      const worktreeGate = new WorktreeGcGate(
        undefined,
        undefined,
        undefined,
        options.stateDir === undefined ? undefined : fileWorktreeGcScheduleStore(options.stateDir),
      );
      const archiveGate = new ArchiveBundleGate();
      // O9: once a session is registered, cap the poll sleep to the heartbeat
      // gap so the 90 s lease never lapses across the sleep.
      const baseSleep = options.sleep ?? defaultSleep;
      const conductorSleep = async (delayMs: number, signal: AbortSignal): Promise<void> => {
        const delay = registeredOrchestratorId === null ? delayMs : pollDelayWhileRegistered(delayMs);
        await baseSleep(delay, signal);
      };
      // A new pass starts unrecorded: whatever throws after a pass has its outcome (post-record
      // handling, lease release, tunnel release) must not add a second outcome for it.
      const shadowObserver = openShadowObserver(options, options.stateDir);
      const seenShadowCodes = new Set<string>();
      const trackedDriver: ConductorDriver = {
        ...driver,
        pass: {
          runPass: async (request) => {
            passOutcomeRecorded = false;
            await observeShadowPull(io, shadowObserver, runtime.execution?.shadowPullProblems ?? new Set(), seenShadowCodes);
            return await driver.pass.runPass(request);
          },
          releaseLeases: (request) => driver.pass.releaseLeases(request),
        },
      };
      return await pollConductorPasses({
        driver: trackedDriver,
        holderId,
        nowIso: () => nowIsoOf(options),
        sleep: conductorSleep,
        stopSignal: signal,
        once: flags.once,
        wake,
        releaseTunnel: () => tunnel.release(),
        heartbeatDuringPass: beatNow,
        nextBeatDelayMs,
        eachPass: async (pass, result, nowIso, timing) => {
          const passId = 'pass-' + runtime.conductor.newUlid();
          io.stdout(`${JSON.stringify({ pass, ...withSanitizedAdmissionBlockers(result) })}\n`);
          logAdmissionWaits(io, result);
          if (result.outcome === 'refused') {
            passOutcomeRecorded = true;
            await recordPassOutcome(io, driver.passOutcomes, passOutcomeOf(runtime, () => nowIso, 'failed', sanitizeOutcomeReasonCode(result.reason), passId));
            return { stop: true, exitCode: 1 };
          }
          if (result.outcome === 'completed') {
            if (!registrationAttempted) {
              registrationAttempted = true;
              const registration = await registerConductorOrchestrator({
                sessionRepo: runtime.coordination.orchestratorSessionRepository,
                listProfiles: () => runtime.coordination.projectProfileRepository.listProfiles(),
                installation: runtime.installation,
                clock: { nowIso: () => nowIsoOf(options) },
                newOrchestratorId: () => runtime.conductor.newUlid(),
              });
              registeredOrchestratorId =
                registration.code === 'registered' ? registration.orchestratorId : null;
              if (registeredOrchestratorId !== null) {
                // Anchor the gap to the moment the session was created: the next
                // pass may follow a sleep up to the 60 s cap, and the lease is
                // only 90 s, so the first beat of that pass must not wait a full
                // fresh 60 s timer.
                lastHeartbeatAtMs = Date.now();
              }
              logRegistrationOutcome(io, registration);
            } else if (registeredOrchestratorId !== null) {
              await beatNow();
            }
          }
          await recordPassTrace(io, driver.passTrace, {
            passId,
            nowIso,
            holderId,
            halted: result.halted,
            progressed: result.progressed,
            runs: result.runs,
            attention: result.attention,
            ...(timing === null || timing === undefined ? {} : { timing }),
          });
          await recordPassOutcome(
            io,
            driver.passOutcomes,
            passOutcomeOf(runtime, () => nowIso, 'ok', result.halted ? 'halted' : 'completed', passId),
          );
          passOutcomeRecorded = true;
          if (timing !== null && timing !== undefined) {
            await driver.passMetrics?.record(timing);
          }
          // OT5: mark every advanced run after its pass has journalled its result
          // (only advanced passes journalled results; the exporter re-reads the
          // records, so the root is emitted whenever the run is already terminal).
          markAdvancedRunsQuietly(runtime.telemetry.mark, result.runs);
          reportNewAttention(io, seenAttention, result.attention);
          reportInstallationTrust(io, options);
          if (!flags.dryRun) {
            await maybeCleanUpMerged(io, runtime, options, driver.policy.reaper, worktreeGate, result);
          }
          // A `--once` process ends with its pass and could only end after the sweep: `conductor worktrees gc` on a timer does it.
          if (!flags.once) {
            await maybeSweepWorktrees(flags.dryRun ? 'dry-run' : 'live', io, runtime, options, driver.policy.reaper, worktreeGate, result);
          }
          maybeBundleArchive(flags.dryRun ? 'dry-run' : 'live', io, runtime, options, driver.policy.reaper, archiveGate);
          return { stop: false };
        },
      });
    } finally {
      if (onAbort !== null) {
        signal.removeEventListener('abort', onAbort);
      }
      signal.removeEventListener('abort', stopRelease);
      if (bindOwnSignals) {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
      // GCPARK1d: never leave while a release is mid-run: its worktree work ends on its own call deadlines.
      await runtime.conductor.releaseParkedWorktrees?.whenIdle?.();
      // OT5: stop the background exporter within the 2 s stop race (plan §3.5).
      await stopTelemetryExporter(runtime);
      // K9: close the change-feed reader after the poll loop; idempotent.
      wake?.close();
      // O9: retire the registered session on exit, including after a throw; the
      // pass exit code is never changed here.
      if (registeredOrchestratorId !== null) {
        const retirement = await retireConductorOrchestrator(
          runtime.coordination.orchestratorSessionRepository,
          { nowIso: () => nowIsoOf(options) },
          registeredOrchestratorId,
        );
        io.stderr(`${JSON.stringify({ orchestrator: retirement.code })}\n`);
      }
    }
  } catch (error: unknown) {
    if (!passOutcomeRecorded) {
      await recordPassOutcome(
        io,
        passOutcomeStoreOf(options.stateDir),
        passOutcomeOf(runtime, () => nowIsoOf(options), 'failed', 'run-threw'),
      );
    }
    throw error;
  }
}

/**
 * The final clean-up phase of the runs this pass saw merge; it runs after everything the pass has to record is saved.
 * A pass without a merge does nothing here. Needs the `merged-worktree` repair, the owner's leave to remove merged
 * worktrees. One stderr line; never throws.
 */
export async function maybeCleanUpMerged(
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  reaper: ResolvedConductorReaperPolicy,
  gate: WorktreeGcGate,
  result: Extract<RunConductorPassResult, { readonly outcome: 'completed' }>,
): Promise<void> {
  const runIds = mergedRunIdsOf(result.runs);
  if (runIds.length === 0 || !reaper.enabled || !reaper.repairs['merged-worktree']) {
    return;
  }
  const mergedCleanup = await cleanUpMergedRuns({
    runtime,
    gate,
    runIds,
    nowIso: () => nowIsoOf(options),
    checkHalt: () => readSweepHaltStatus(runtime.conductor.halt, runtime.conductor.killallHalt, types.isProxy),
  });
  io.stderr(`${JSON.stringify({ mergedCleanup })}\n`);
}

/**
 * H18: the driver's worktree garbage collection, started detached so a pass never waits on it. At most one sweep an hour
 * (ten minutes after a pass saw a run reach a terminal state), bounded to
 * `WORKTREE_GC_MAX_REMOVALS` removals and a deadline, never overlapping, and
 * never allowed to fail the pass: the outcome is one stderr line and a failed
 * or capped sweep is retried by the gate. Only a looping driver calls it: `run --once` starts no sweep.
 */
export async function maybeSweepWorktrees(
  mode: 'live' | 'dry-run',
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  reaper: ResolvedConductorReaperPolicy,
  gate: WorktreeGcGate,
  result: Extract<RunConductorPassResult, { readonly outcome: 'completed' }>,
): Promise<void> {
  const log = (record: WorktreeGcDecision): void => {
    io.stderr(`${JSON.stringify({ worktreeGc: record })}\n`);
  };
  // A dry-run driver mutates nothing: it never schedules a sweep (the operator
  // command `worktrees gc --dry-run` is the report-only path).
  if (mode !== 'live') {
    log({ decision: 'skipped', reason: 'dry-run' });
    return;
  }
  try {
    const terminal = passReachedTerminal(result.runs);
    const nowMs = Date.parse(nowIsoOf(options));
    const leaseMs = WORKTREE_GC_DEADLINE_MS + WORKTREE_GC_CALL_TIMEOUT_MS;
    const notDue = await gate.claim(nowMs, terminal, leaseMs);
    if (notDue !== null) {
      log({ decision: 'skipped', reason: notDue });
      return;
    }
    // Detached: the pass never waits for the sweep (4a).
    gate.start(
      nowMs,
      WORKTREE_GC_DEADLINE_MS,
      (deadlineAtMs, skipRunIds, hold, cursor, refusedHistory) =>
        sweepWorktrees({
          deadlineAtMs,
          hold,
          skipRunIds,
          cursor,
          refusedHistory,
          runtime,
          reaper,
          nowIso: nowIsoOf(options),
          dryRun: false,
          maxRemovals: WORKTREE_GC_MAX_REMOVALS,
          leaveParked: reaper.archive.lanes !== undefined,
          renew: () => gate.renew(Date.parse(nowIsoOf(options)), leaseMs),
          renewFor: (ms) => gate.renew(Date.parse(nowIsoOf(options)), ms),
          checkHalt: () => readSweepHaltStatus(runtime.conductor.halt, runtime.conductor.killallHalt, types.isProxy),
        }),
      (summary) => {
        // Every sweep ends in exactly one line: counts when it finished, `deadline` when it did not.
        log(decisionOfSummary(summary, reaper.enabled));
      },
    );
  } catch {
    log({ decision: 'failed' });
  }
}

/**
 * The nightly archive bundle, started detached like the worktree sweep: a
 * dry-run driver and an installation with no destination start nothing, a
 * failure is one stderr line, and the pass never waits for it.
 */
export function maybeBundleArchive(
  mode: 'live' | 'dry-run',
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  reaper: ResolvedConductorReaperPolicy,
  gate: ArchiveBundleGate,
): void {
  if (mode !== 'live' || reaper.archive.destination === null) {
    return;
  }
  try {
    const nowMs = Date.parse(nowIsoOf(options));
    if (!gate.due(nowMs)) {
      return;
    }
    gate.start(
      nowMs,
      (deadlineAtMs) =>
        runArchiveBundle({ runtime, archive: reaper.archive, nowIso: nowIsoOf(options), deadlineAtMs }),
      (result) => {
        // Quiet on success; one line when a project failed or the run did.
        const failed = result === null || result.outcome !== 'completed' || result.projects.some((p) => p.status === 'failed' || (p.status === 'skipped' && p.reason !== 'excluded'));
        if (failed) {
          io.stderr(`${JSON.stringify({ archiveBundle: result ?? 'failed' })}\n`);
        }
      },
    );
  } catch {
    io.stderr(`${JSON.stringify({ archiveBundle: 'failed' })}\n`);
  }
}

/** The outcome of one pass in the shared poll loop: stop, and the exit code to carry. */
interface PollPassOutcome {
  readonly stop: boolean;
  readonly exitCode?: number;
}

/**
 * F281c1: one pass outcome for `conductor run --live`. The id is a fresh pass id; the
 * reason is a fixed token, never an error message.
 */
function passOutcomeOf(
  runtime: FleetCliRuntime,
  atIso: () => string,
  outcome: ConductorPassOutcomeInput['outcome'],
  reasonCode: string,
  passId?: string,
): () => ConductorPassOutcomeInput {
  return () => ({ passId: passId ?? 'pass-' + runtime.conductor.newUlid(), atIso: atIso(), outcome, reasonCode });
}

/**
 * F281c1: a `--live` usage error is recorded only when the state directory is known and the
 * `--live` flag is the one the operator typed (a mistyped flag is not recorded; staleness shows it).
 */
async function recordUsageErrorOutcome(
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  argv: readonly string[],
): Promise<void> {
  if (options.stateDir === undefined || !argv.includes('--live') || argv.includes('--dry-run')) {
    return;
  }
  await recordPassOutcome(
    io,
    passOutcomeStoreOf(options.stateDir),
    passOutcomeOf(runtime, () => nowIsoOf(options), 'failed', 'usage-error'),
  );
}

/**
 * F281c1: append one pass outcome. Never throws and never changes the exit code or stdout;
 * a not-recorded answer or a throw prints exactly one stderr line. An absent store writes nothing.
 */
async function recordPassOutcome(
  io: CliIo,
  store: Pick<ConductorPassOutcomeStore, 'append'> | undefined,
  input: () => ConductorPassOutcomeInput,
): Promise<void> {
  if (store === undefined) {
    return;
  }
  try {
    const result = await store.append(input());
    if (result.outcome === 'not-recorded') {
      io.stderr(`conductor run: pass outcome not recorded (${result.reason})\n`);
    }
  } catch {
    io.stderr('conductor run: pass outcome not recorded (write-failed)\n');
  }
}

/**
 * VZ5b: append one completed pass trace from the live loop. A not-recorded
 * answer or a throw prints exactly one stderr line and never throws, so a
 * trace failure can never end the loop; an absent seam writes nothing.
 */
async function recordPassTrace(
  io: CliIo,
  passTrace: Pick<ConductorPassTracePort, 'append'> | undefined,
  input: ConductorPassTraceInput,
): Promise<void> {
  if (passTrace === undefined) {
    return;
  }
  try {
    const result = await passTrace.append(input);
    if (result.outcome === 'not-recorded') {
      io.stderr(`conductor run: pass trace not recorded (${result.reason})\n`);
    }
  } catch {
    io.stderr('conductor run: pass trace not recorded (write-failed)\n');
  }
}

/**
 * O9: one stderr line for a conductor registration outcome. `registered`
 * carries the new session id; every other code names the refusal.
 */
function logRegistrationOutcome(
  io: CliIo,
  registration: RegisterConductorOrchestratorResult,
): void {
  io.stderr(
    `${JSON.stringify(
      registration.code === 'registered'
        ? { orchestrator: registration.code, orchestratorId: registration.orchestratorId }
        : { orchestrator: registration.code },
    )}\n`,
  );
}

/**
 * OT5: mark every run whose pass advanced after that pass journalled its
 * result. The exporter re-reads the records, so the root is emitted whenever
 * the run is already terminal.
 */
function markAdvancedRunsQuietly(mark: RunTelemetryMarkPort | undefined, runs: readonly ConductorRunReport[]): void {
  for (const report of runs) {
    if (report.outcome === 'advanced') {
      markRunQuietly(mark, report.runId);
    }
  }
}

/**
 * K9: one stdout line per distinct attention item. An item already reported
 * earlier in the run is never printed again; `seenAttention` carries the
 * run's deduplication state.
 */
function reportNewAttention(
  io: CliIo,
  seenAttention: Set<string>,
  attention: readonly ConductorAttentionItem[],
): void {
  for (const item of attention) {
    const key = `${item.runId}:${item.kind}`;
    if (seenAttention.has(key)) {
      continue;
    }
    seenAttention.add(key);
    io.stdout(`${JSON.stringify({ attention: item.kind, runId: item.runId })}\n`);
  }
}

/** PF4: the attention line a pass prints while the installation file is refused as untrusted. */
export const INSTALLATION_UNTRUSTED_ATTENTION = 'installation-untrusted';

/**
 * PF4: reads the installation's trust state through the real loader. A refusal that carries the
 * `owner-key-installation-untrusted` code is `untrusted`; a loaded or absent file is `trusted`; any
 * other refusal or a throw is `unknown`, which stays silent because it is not a trust finding.
 */
export function installationTrustState(): 'trusted' | 'untrusted' | 'unknown' {
  try {
    const loaded = loadInstallation();
    if (loaded.status !== 'invalid') {
      return 'trusted';
    }
    return loaded.errors.some((error) => error.includes('owner-key-installation-untrusted')) ? 'untrusted' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** PF4: one attention line per pass, not one per run and not deduplicated: it stays until the file is fixed. */
function reportInstallationTrust(io: CliIo, options: ConductorCliOptions): void {
  let state: 'trusted' | 'untrusted' | 'unknown' = 'unknown';
  try {
    state = options.checkInstallationTrust === undefined ? 'unknown' : options.checkInstallationTrust();
  } catch {
    state = 'unknown';
  }
  if (state === 'untrusted') {
    io.stdout(`${JSON.stringify({ attention: INSTALLATION_UNTRUSTED_ATTENTION })}\n`);
  }
}

/**
 * The between-passes sleep of the poll loop. K9: a change signal ends the sleep
 * early, so the next pass runs at once; a stream that closes without a signal
 * keeps the back-off for the rest of this sleep.
 */
async function sleepBetweenPasses(options: {
  readonly delayMs: number;
  readonly signal: AbortSignal;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly wake: ChangeWakeReader | undefined;
}): Promise<void> {
  const { signal, wake } = options;
  let sleepSettled = false;
  const iteration = new AbortController();
  const onStop = (): void => iteration.abort();
  signal.addEventListener('abort', onStop, { once: true });
  if (signal.aborted) {
    iteration.abort();
  }
  try {
    const slept = options.sleep(options.delayMs, iteration.signal).then(() => {
      sleepSettled = true;
    });
    if (wake === undefined) {
      await slept;
      return;
    }
    const arrived = await Promise.race([
      slept.then(() => false),
      wake.waitForSignal(iteration.signal),
    ]);
    if (!arrived && !sleepSettled) {
      // The stream closed without a signal: keep the back-off.
      await slept;
    }
  } finally {
    signal.removeEventListener('abort', onStop);
    iteration.abort(); // ends a pending sleep timer and a pending waiter
  }
}

/**
 * O9 fix: run one pass while heartbeating the registered orchestrator session
 * in the background. A pass can outlive the 90-second session lease; the beat
 * fires at most once per 60 seconds, anchored to the last beat (not to the
 * pass start), so a live conductor never appears detached while it is still
 * running. Without a registered session (or before registration) the pass
 * runs unchanged. The beat loop ends when the pass settles or the stop signal
 * fires; the pass result is always the one returned, and the loop can never
 * end it early.
 */
export async function runPassWithHeartbeat(
  options: {
    readonly driver: ConductorDriver;
    readonly stopSignal?: AbortSignal;
    readonly heartbeatDuringPass?: () => Promise<void>;
    readonly nextBeatDelayMs?: () => number;
  },
  passRequest: { readonly holderId: string; readonly nowIso: string },
): Promise<RunConductorPassResult> {
  const heartbeat = options.heartbeatDuringPass;
  const passPromise = options.driver.pass.runPass(passRequest);
  if (heartbeat === undefined) {
    return await passPromise;
  }
  const iteration = new AbortController();
  const onStop = (): void => iteration.abort();
  const signal = options.stopSignal;
  if (signal !== undefined) {
    signal.addEventListener('abort', onStop, { once: true });
    if (signal.aborted) {
      iteration.abort();
    }
  }
  try {
    return await Promise.race([
      passPromise,
      (async () => {
        while (!iteration.signal.aborted) {
          // The beat interval uses the raw real-timer sleep, never the
          // poll-loop sleep: a test-recorded poll sleep must not see these
          // 60-second gaps, and the poll back-off owns that recording. The
          // wait is the remainder of the heartbeat gap since the last beat,
          // so a long between-pass sleep cannot push this pass's first beat
          // past the 90 s lease.
          await defaultSleep(options.nextBeatDelayMs?.() ?? CONDUCTOR_HEARTBEAT_GAP_CAP_MS, iteration.signal);
          if (iteration.signal.aborted) {
            break;
          }
          try {
            await heartbeat();
          } catch {
            // A thrown beat can never settle the race; the pass result owns it.
            break;
          }
        }
        return await passPromise;
      })(),
    ]);
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener('abort', onStop);
    }
    iteration.abort(); // ends a pending beat sleep; the pass promise always settles
  }
}

/**
 * The shared poll loop of `conductor run`: one pass at a time under the
 * driver lease, printing one line per pass through `eachPass`, polling with
 * back-off from 30 seconds to 2 minutes, with a 10-second floor while a run
 * waits in watching-ci or merging (D31), releasing its leases on SIGINT or
 * SIGTERM. `eachPass` returns whether the loop should stop and an exit code.
 */
async function pollConductorPasses(options: {
  readonly driver: ConductorDriver;
  readonly holderId: string;
  readonly nowIso: () => string;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly stopSignal?: AbortSignal;
  readonly once: boolean;
  /**
   * K9: the change-feed wake reader; when present its signal ends the
   * between-passes sleep early.
   */
  readonly wake?: ChangeWakeReader;
  /**
   * KF-35: releases the driver's runner tunnel after `releaseLeases`, leaving
   * the forward running: detached lanes still talk to the server through it.
   */
  readonly releaseTunnel?: () => Promise<void>;
  readonly eachPass: (
    pass: number,
    result: RunConductorPassResult,
    nowIso: string,
    /** PF3: the pass duration and phase breakdown; null when not measured (dry-run). */
    timing?: ConductorPassTiming | null,
  ) => Promise<PollPassOutcome>;
  /**
   * O9 fix: heartbeats the registered orchestrator session while a pass runs.
   * A pass can outlive the 90 s lease, so the live conductor renews during the
   * pass, not only after it completes; a no-op until an id is registered.
   */
  readonly heartbeatDuringPass?: () => Promise<void>;
  /**
   * O9 fix: how long to wait before the next in-pass beat, measured from the
   * last beat (or from registration). When absent the full 60 s gap is used.
   */
  readonly nextBeatDelayMs?: () => number;
}): Promise<number> {
  const controller = new AbortController();
  const signal = options.stopSignal ?? controller.signal;
  const onSignal = (): void => {
    controller.abort();
  };
  let signalHandlersBound = false;
  if (options.stopSignal === undefined) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    signalHandlersBound = true;
  }
  let exitCode = 0;
  let previousDelay: number | null = null;
  let loopFailed = false;
  const releaseAfterLoop = async (): Promise<void> => {
    try {
      const released = await options.driver.pass.releaseLeases({
        holderId: options.holderId,
        nowIso: options.nowIso(),
      });
      // The use case already reported the failure once on stderr. After a clean loop the process
      // must not exit 0 with a lease still held; after a failed loop the original error stands.
      if (released.releaseFailed && !loopFailed) {
        exitCode = 1;
      }
    } catch (releaseError) {
      // A release failure never replaces the pass's own error: it is one stderr line. After a
      // clean loop it still propagates, as before.
      if (!loopFailed) {
        throw releaseError;
      }
      const detail = releaseError instanceof Error ? releaseError.message.split('\n')[0]!.slice(0, 200) : 'unknown error';
      process.stderr.write(`conductor: lease release failed: ${detail}\n`);
    } finally {
      // The tunnel is released (never killed) after the leases it outlived, even
      // when releasing them throws: detached lanes keep using the forward.
      await options.releaseTunnel?.();
    }
  };
  try {
    for (let pass = 1; ; pass += 1) {
      const passNowIso = options.nowIso();
      const runOnePass = (): ReturnType<typeof runPassWithHeartbeat> =>
        runPassWithHeartbeat(options, { holderId: options.holderId, nowIso: passNowIso });
      const recorder = options.driver.passRecorder;
      const measured =
        recorder === undefined
          ? { result: await runOnePass(), timing: null }
          : await recorder.measure(runOnePass);
      const result = measured.result;
      const outcome = await options.eachPass(pass, result, passNowIso, measured.timing);
      if (outcome.exitCode !== undefined) {
        exitCode = outcome.exitCode;
      }
      if (outcome.stop) {
        break;
      }
      if (options.once) {
        break;
      }
      if (result.outcome !== 'refused') {
        previousDelay = nextPollDelayMs(previousDelay, result.progressed);
      }
      const delayMs = pollSleepMs(previousDelay ?? MIN_POLL_MS, result);
      await sleepBetweenPasses({
        delayMs,
        signal,
        sleep: options.sleep,
        wake: options.wake,
      });
      if (signal.aborted) {
        break;
      }
    }
  } catch (error) {
    loopFailed = true;
    throw error;
  } finally {
    await releaseAfterLoop();
    if (signalHandlersBound) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
  return exitCode;
}

/** The state files a dry-run copies into its scratch directory; a missing file is skipped. */
const DRY_RUN_STORE_FILES = [
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
  'lane-runs.json',
  // The pending tail is copied BEFORE the snapshot it extends: a reader that finds a compaction landed in
  // between sees a tail the snapshot already holds, never a snapshot missing the tail's entries.
  'run-journal.json.tail',
  'run-journal.json',
  'conductor-driver-lease.json',
  'conductor-halt.json',
] as const;

/** True when an error is a missing source file (skipped, never a failure). */
function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'ENOENT'
  );
}

/**
 * Copy the regular files of `<stateDir>/journal/` into `<scratch>/journal/`. A missing `journal/` is a
 * legacy state directory and copies nothing. Returns false (refuse) for a symlinked or non-directory
 * `journal/`, a symlink or non-regular entry inside it, or any read, create or copy error other than
 * ENOENT.
 *
 * The `Dirent` listing and the `lstat` are only a pre-filter. `journal/` is
 * opened with `O_NOFOLLOW|O_DIRECTORY` and each entry with `O_NOFOLLOW`,
 * `fstat` on the opened descriptor confirms the kind of the file actually
 * opened, and the scratch copy is written from that same descriptor, never by
 * path. The descriptor-bound directory identity is re-checked after the last
 * copy, so a path swapped for a symlink (or another directory) between the
 * inspection and a copy is refused instead of followed.
 */
async function copyDryRunJournalDirectory(
  stateDir: string,
  scratch: string,
  beforeEntryCopy: ((name: string) => Promise<void>) | undefined,
): Promise<boolean> {
  const source = join(stateDir, 'journal');
  let entries: Dirent[];
  try {
    const stat = await fsLstat(source);
    if (!stat.isDirectory()) {
      return false;
    }
    entries = await fsReaddir(source, { withFileTypes: true });
  } catch (error: unknown) {
    return isEnoent(error);
  }
  if (entries.some((entry) => !entry.isFile())) {
    return false;
  }
  let directory: FileHandle;
  try {
    // `O_NOFOLLOW` refuses a symlinked `journal/` (ELOOP) and `O_DIRECTORY` a
    // regular file there (ENOTDIR); only a missing `journal/` (ENOENT) is the
    // legacy state directory that copies nothing.
    directory = await fsOpen(
      source,
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (error: unknown) {
    return isEnoent(error);
  }
  try {
    const dirStat = await directory.stat();
    if (!dirStat.isDirectory()) {
      return false;
    }
    const directoryId = `${dirStat.dev}:${dirStat.ino}`;
    try {
      await fsMkdir(join(scratch, 'journal'));
    } catch {
      return false;
    }
    for (const entry of entries) {
      let file: FileHandle;
      try {
        // `O_NOFOLLOW` refuses an entry swapped for a symlink after the
        // listing (ELOOP) instead of following it.
        file = await fsOpen(join(source, entry.name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      } catch (error: unknown) {
        if (!isEnoent(error)) {
          return false;
        }
        continue;
      }
      try {
        // `fstat` reads the descriptor, not the path: the kind confirmed here
        // is the kind of the file the bytes are read from.
        const fileStat = await file.stat();
        if (!fileStat.isFile()) {
          return false;
        }
        await beforeEntryCopy?.(entry.name);
        await fsWriteFile(join(scratch, 'journal', entry.name), await file.readFile(), { flag: 'wx' });
      } catch {
        return false;
      } finally {
        await file.close().catch(() => undefined);
      }
    }
    // The listing and every entry open resolved `journal/` itself through a
    // path, so a directory swapped in during the loop is caught by comparing
    // the descriptor-bound identity of a fresh `O_NOFOLLOW|O_DIRECTORY` open.
    let recheck: FileHandle;
    try {
      recheck = await fsOpen(
        source,
        fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
      );
    } catch {
      return false;
    }
    try {
      const stat = await recheck.stat();
      if (!stat.isDirectory() || `${stat.dev}:${stat.ino}` !== directoryId) {
        return false;
      }
    } finally {
      await recheck.close().catch(() => undefined);
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  return true;
}

/** The scratch adapters of a dry-run: on `scratchDir`, or in-memory without one. */
export function storesForScratch(scratchDir: string | null): DryRunStores {
  const stateDir = scratchDir ?? undefined;
  // The scratch journal verifies the run-lease tokens it is given against the
  // scratch run store, exactly as the composed live stores do. One adapter
  // serves both roles, so the in-memory scratch shares a single map.
  const runRepo = new LaneRunRepositoryAdapter({ stateDir });
  const driverLease = new ConductorDriverLeaseAdapter({ stateDir });
  return {
    runRepo,
    runJournal: new LaneRunJournalAdapter({
      stateDir,
      verifyFence: (token, nowIso, runId) =>
        runId === null ? Promise.resolve('no-lease') : runRepo.verifyFence(runId, token, nowIso),
    }),
    attemptRepo: new AttemptRepositoryAdapter({ stateDir }),
    executionJournal: new ExecutionJournalAdapter({ stateDir }),
    workOrderRepo: new WorkOrderRepositoryAdapter({ stateDir }),
    driverLease,
    halt: new ConductorHaltAdapter({ stateDir }),
  };
}

/**
 * Every run-journal entry of the scratch stores, in deterministic order. One
 * grouped read of the journal serves every run: a per-run read would parse the
 * whole file once per run.
 */
export async function scratchJournalEntries(stores: DryRunStores): Promise<readonly LaneRunJournalEntryRecord[]> {
  const runs = await stores.runRepo.list();
  const grouped = await stores.runJournal.listForRuns(runs.map((record) => record.runId));
  const entries: LaneRunJournalEntryRecord[] = [];
  for (const group of grouped.values()) {
    for (const entry of group) {
      entries.push(entry);
    }
  }
  return entries.sort(
    (left, right) =>
      left.recordedAtIso.localeCompare(right.recordedAtIso) ||
      left.entryId.localeCompare(right.entryId),
  );
}

/**
 * Print the entries a pass appended: each intent as a `would <action>` line
 * with its result's outcome and reason code, and each conduct entry as an
 * `entered` line. The output never prints a path.
 */
function printDryRunAppendedLines(io: CliIo, appended: readonly LaneRunJournalEntryRecord[]): void {
  const resultsByKey = new Map<string, LaneRunJournalEntryRecord>();
  for (const entry of appended) {
    if (entry.kind === 'result' && entry.key !== null && !resultsByKey.has(entry.key)) {
      resultsByKey.set(entry.key, entry);
    }
  }
  for (const entry of appended) {
    if (entry.kind === 'intent' && entry.key !== null) {
      const parsed = parseLaneRunKey(entry.key);
      let step: string | null = null;
      if (parsed !== null && parsed.kind === 'step') {
        step = parsed.step;
      } else if (parsed !== null && parsed.kind === 'premerge') {
        step = 'premerge';
      } else if (parsed !== null && parsed.kind === 'merge-enqueue') {
        step = 'merge-enqueue';
      }
      const result = resultsByKey.get(entry.key);
      io.stdout(
        `${JSON.stringify({
          would: step,
          key: entry.key,
          result: result?.outcome ?? null,
          reasonCode: result?.reasonCode ?? null,
        })}\n`,
      );
    } else if (entry.kind === 'conduct') {
      io.stdout(`${JSON.stringify({ entered: entry.state, runId: entry.runId })}\n`);
    }
  }
}

/**
 * The pass line of a dry-run: `{ pass, ...result }`, with every completed
 * run's `baseBranch` resolved from its stored record (lane CB3). A record
 * that is missing or unparsable reads as `main`; a refused result prints
 * unchanged.
 */
async function dryRunPassLine(
  stores: DryRunStores,
  pass: number,
  result: RunConductorPassResult,
): Promise<Record<string, unknown>> {
  if (result.outcome !== 'completed') {
    return { pass, ...result };
  }
  let records: Awaited<ReturnType<typeof stores.runRepo.list>>;
  try {
    records = await stores.runRepo.list();
  } catch {
    // The base branch is display only: a failed read never hides the completed pass.
    return { pass, ...result };
  }
  const recordByRunId = new Map(records.map((record) => [record.runId, record]));
  const runs = result.runs.map((run) => {
    const record = recordByRunId.get(run.runId);
    return {
      ...run,
      baseBranch: record === undefined ? DEFAULT_BASE_BRANCH : resolveLaneRunBaseBranch(record),
    };
  });
  return { pass, ...result, runs };
}

/**
 * `conductor run --dry-run` (K7-8): copy the state stores into a fresh scratch
 * directory and drive them with recording fakes, printing what the driver
 * would do. It acts on nothing: no `policy.conductor.enabled` check, no
 * `--live`, and the real state files are never opened for writing. Without a
 * state directory it runs over empty in-memory stores. The scratch directory
 * is removed before returning, and the output never prints a path.
 */
async function dryRunCommand(
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
  flags: RunFlags,
): Promise<number> {
  let scratchDir: string | null = null;
  const cleanupScratchSync = (): void => {
    if (scratchDir === null) {
      return;
    }
    const dir = scratchDir;
    scratchDir = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A signal handler never throws: the exit below still happens.
    }
  };
  // Bound before the scratch directory exists, so a signal at any point after
  // creation (copy, journal scan, a pass, between passes) removes it and exits
  // non-zero instead of leaving it behind.
  // Node passes no argument to a signal-event listener, so the signal name is
  // bound per registration rather than read from the handler's argument.
  const onSignal = (signal: NodeJS.Signals): void => {
    cleanupScratchSync();
    detachSignals();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  const detachSignals = (): void => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    if (options.stateDir !== undefined) {
      // Synchronous, so no signal can land between the directory's creation and its being tracked.
      const scratch = mkdtempSync(join(tmpdir(), 'fleet-v2-conductor-dry-run-'));
      scratchDir = scratch;
      const copyFile = options.copyFile ?? fsCopyFile;
      for (const file of DRY_RUN_STORE_FILES) {
        const source = join(options.stateDir, file);
        try {
          await copyFile(source, join(scratch, file));
        } catch (error) {
          if (isEnoent(error)) {
            continue;
          }
          io.stderr(`conductor run --dry-run could not copy the state stores\n${CONDUCTOR_HELP}\n`);
          return 1;
        }
      }
      if (!(await copyDryRunJournalDirectory(options.stateDir, scratch, options.beforeJournalEntryCopy))) {
        io.stderr(`conductor run --dry-run could not copy the state stores\n${CONDUCTOR_HELP}\n`);
        return 1;
      }
    }
    const stores = storesForScratch(scratchDir);
    const driver = buildDryRunConductorDriver(stores, {
      maxActiveRuns: flags.maxActiveRuns,
      ...(flags.passConcurrency === undefined ? {} : { passConcurrency: flags.passConcurrency }),
      nowIso: () => nowIsoOf(options),
    });
    const holderId = 'driver-' + runtime.conductor.newUlid();
    let currentEntryIds = new Set<string>();
    const refreshEntryIds = async (): Promise<void> => {
      const entries = await scratchJournalEntries(stores);
      currentEntryIds = new Set(entries.map((entry) => entry.entryId));
    };
    await refreshEntryIds();
    return await pollConductorPasses({
      driver,
      holderId,
      nowIso: () => nowIsoOf(options),
      sleep: options.sleep ?? defaultSleep,
      stopSignal: options.stopSignal,
      once: flags.once,
      eachPass: async (pass, result) => {
        const after = await scratchJournalEntries(stores);
        const appended = after.filter((entry) => !currentEntryIds.has(entry.entryId));
        printDryRunAppendedLines(io, appended);
        currentEntryIds = new Set(after.map((entry) => entry.entryId));
        const passLine = await dryRunPassLine(stores, pass, result);
        io.stdout(`${JSON.stringify(passLine)}\n`);
        return {
          stop: result.outcome === 'refused',
          exitCode: result.outcome === 'refused' ? 1 : undefined,
        };
      },
    });
  } finally {
    detachSignals();
    if (scratchDir !== null) {
      await fsRm(scratchDir, { recursive: true, force: true });
    }
  }
}

interface ReapFlags {
  readonly worktrees: boolean;
  readonly sessions: boolean;
  readonly reservations: boolean;
  readonly dryRun: boolean;
  readonly yes: boolean;
  readonly forceUnsealed: boolean;
}

type ReapFlagName = '--worktrees' | '--sessions' | '--reservations' | '--dry-run' | '--yes' | '--force-unsealed';

const REAP_FLAG_NAMES: readonly string[] = ['--worktrees', '--sessions', '--reservations', '--dry-run', '--yes', '--force-unsealed'];

/** The usage error for one token that is not a repeatable-once reap flag, or null when it is one. */
function reapTokenError(token: string): string | null {
  if (REAP_FLAG_NAMES.includes(token)) {
    return null;
  }
  return token.startsWith('--')
    ? 'conductor reap: unknown or unsupported flag'
    : 'conductor reap takes no positional arguments';
}

/**
 * The usage error for a flag given a second time. `--force-unsealed` never
 * echoes the token (C2'): the message names the flag, not the argv value.
 */
function reapRepeatError(token: string): string {
  return token === '--force-unsealed'
    ? 'conductor reap: --force-unsealed given more than once'
    : `Repeated flag: ${token}`;
}

/** The cross-flag usage error once every token has been read, or null. */
function reapCombinationError(flags: ReapFlags): string | null {
  return flags.forceUnsealed && (flags.sessions || flags.reservations)
    ? 'conductor reap: --force-unsealed applies only to --worktrees'
    : null;
}

/**
 * `conductor reap`'s private flag reader: exactly one of `--worktrees`,
 * `--sessions` or `--reservations`, plus `--dry-run`, `--yes` and
 * `--force-unsealed` (valid only with `--worktrees`). An unknown flag, a repeated flag or
 * a positional is a usage error.
 */
function readReapFlags(argv: readonly string[], io: CliIo): ReapFlags | null {
  const seen = new Set<string>();
  for (const token of argv) {
    const tokenError = reapTokenError(token);
    const error = tokenError ?? (seen.has(token) ? reapRepeatError(token) : null);
    if (error !== null) {
      io.stderr(`${error}\n${CONDUCTOR_HELP}\n`);
      return null;
    }
    seen.add(token);
  }
  const has = (name: ReapFlagName): boolean => seen.has(name);
  const flags: ReapFlags = {
    worktrees: has('--worktrees'),
    sessions: has('--sessions'),
    reservations: has('--reservations'),
    dryRun: has('--dry-run'),
    yes: has('--yes'),
    forceUnsealed: has('--force-unsealed'),
  };
  const combinationError = reapCombinationError(flags);
  if (combinationError !== null) {
    io.stderr(`${combinationError}\n${CONDUCTOR_HELP}\n`);
    return null;
  }
  return flags;
}

const RESERVATION_REAP_PREFIX = 'conductor reap --reservations: ';

/**
 * The `--yes` refusal message for the requested reap mode: the same wording
 * per mode, with the reservations text stating what a release never touches.
 */
function reapYesRequiredMessage(flags: ReapFlags): string {
  if (flags.worktrees) {
    return `conductor reap --worktrees requires --yes unless --dry-run is given\n${CONDUCTOR_HELP}\n`;
  }
  if (flags.sessions) {
    return `conductor reap --sessions requires --yes unless --dry-run is given; it interrupts sessions with no live attempt and does not delete session records, worktrees, branches or runs\n${CONDUCTOR_HELP}\n`;
  }
  return `conductor reap --reservations requires --yes unless --dry-run is given; it releases only the reservations of finished runs, never a reservation no run lists, and does not delete worktrees, branches or runs\n${CONDUCTOR_HELP}\n`;
}

/**
 * The stderr notice for unclassified reservations, distinguishing an incomplete
 * sweep. The "nothing released" sentence is printed only when nothing was
 * released and no release is ambiguous.
 */
function unknownReservationsNotice(
  unknown: readonly { readonly reason: string }[],
  nothingReleased: boolean,
): string {
  if (nothingReleased && unknown.some((entry) => entry.reason === 'run-state-unknown')) {
    return `${RESERVATION_REAP_PREFIX}sweep incomplete: a run record is unreadable or the run count exceeds 10,000; nothing released\n`;
  }
  return `${RESERVATION_REAP_PREFIX}UNKNOWN: ${unknown.length} reservation(s) could not be classified and were not released\n`;
}

/** The stderr notices and the exit code of one `conductor reap --reservations` result (OG22b). */
function reservationReapVerdict(result: ReapOrphanReservationsResult): { readonly notices: string[]; readonly exitCode: number } {
  if (result.outcome !== 'reaped') {
    return { notices: [`${RESERVATION_REAP_PREFIX}the sweep was refused or a store is unreadable; nothing released\n`], exitCode: 1 };
  }
  const lists = [result.reportOnly, result.released, result.failed, result.journalFailed, result.unknown];
  if (!lists.every((list) => Array.isArray(list))) {
    throw new TypeError('malformed reap result');
  }
  const ambiguous = result.failed.filter((entry) => entry.reason === 'ambiguous').length;
  const notPerformed = result.failed.filter((entry) => entry.reason !== 'ambiguous' && entry.reason !== 'not-held').length;
  const notices: string[] = [];
  if (result.reportOnly.length > 0) {
    notices.push(`${RESERVATION_REAP_PREFIX}REPORT ONLY: ${result.reportOnly.length} held reservation(s) are listed by no run and were not released; see conductor start --abandon\n`);
  }
  if (result.unknown.length > 0) {
    // An ambiguous release may have completed, so "nothing released" is never claimed then.
    notices.push(unknownReservationsNotice(result.unknown, result.released.length === 0 && ambiguous === 0));
  }
  if (ambiguous > 0) {
    notices.push(`${RESERVATION_REAP_PREFIX}${ambiguous} release(s) have an unknown outcome and may have completed; run conductor reap --reservations --dry-run to check\n`);
  }
  if (notPerformed > 0) {
    notices.push(`${RESERVATION_REAP_PREFIX}${notPerformed} release(s) were not performed; see failed in the document\n`);
  }
  if (result.journalFailed.length > 0) {
    notices.push(`${RESERVATION_REAP_PREFIX}${result.journalFailed.length} release result(s) could not be journalled\n`);
  }
  const failedCount = result.unknown.length + ambiguous + notPerformed + result.journalFailed.length;
  return { notices, exitCode: failedCount > 0 ? 1 : 0 };
}

/** `conductor reap --reservations` (OG22b): one JSON document on stdout, notices on stderr. */
async function reapReservationsCommand(io: CliIo, runtime: FleetCliRuntime, dryRun: boolean, nowIso: string): Promise<number> {
  try {
    const useCase = dryRun ? runtime.conductor.reapOrphanReservationsDryRun : runtime.conductor.reapOrphanReservations;
    const result = await useCase.reapOrphanReservations({ dryRun, nowIso });
    const verdict = reservationReapVerdict(result);
    const document = `${JSON.stringify(result)}\n`;
    io.stdout(document);
    for (const notice of verdict.notices) {
      io.stderr(notice);
    }
    return verdict.exitCode;
  } catch {
    io.stderr(`${RESERVATION_REAP_PREFIX}the sweep failed before a result could be read; outcome unknown\n`);
    return 1;
  }
}

/**
 * `conductor reap` (EX-2b, EX-4, OG22b): exactly one of `--worktrees`,
 * `--sessions` or `--reservations` is required.
 *
 * `--worktrees` (EX-2b): on explicit request (with `--yes`, or `--dry-run`
 * to only list), remove the clean worktree of every finished lane run and
 * keep the branch `fleet/<runId>`. It needs a durable state directory; a dry
 * run removes nothing and calls no `removeLaneWorktree`. Exit 0 when nothing
 * was refused or unknown, otherwise 1.
 *
 * `--sessions` (EX-4): on explicit request (with `--yes`, or `--dry-run` to
 * only list), abort sessions that outlived their attempt: worktrees whose
 * every attempt is finished (cancelled, collected or ended) and none holds a
 * reservation, but where the runner still reports a running session. It needs
 * a durable state directory; a dry run aborts nothing and calls no
 * `abortWorktreeRun`. The message states it interrupts sessions with no live
 * attempt and does not delete session records, worktrees, branches or runs.
 * Exit 0 when nothing failed or was unknown, otherwise 1.
 *
 * `--reservations` (OG22b): on explicit request (with `--yes`, or `--dry-run`
 * to only list), release the held capacity reservations of finished runs; a
 * reservation no run lists is reported only and never released. A dry run
 * reads through read-only stores and releases nothing. Exit 0 when nothing
 * failed or was unknown, otherwise 1.
 */
async function reapCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = readReapFlags(argv, io);
  if (flags === null) {
    return 2;
  }
  const modeCount = [flags.worktrees, flags.sessions, flags.reservations].filter(Boolean).length;
  if (modeCount === 0) {
    io.stderr(`conductor reap requires --worktrees, --sessions or --reservations\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (modeCount > 1) {
    io.stderr(`conductor reap takes only one of --worktrees, --sessions or --reservations\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (!flags.dryRun && !flags.yes) {
    io.stderr(reapYesRequiredMessage(flags));
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor reap needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  if (flags.reservations) {
    return await reapReservationsCommand(io, runtime, flags.dryRun, nowIsoOf(options));
  }
  if (flags.sessions) {
    const result = await runtime.conductor.reapOrphanSessions.reapOrphanSessions({
      dryRun: flags.dryRun,
    });
    io.stdout(`${JSON.stringify(result)}\n`);
    // Failures and unknowns both mean the operator must look; nothing failed or unknown exits 0.
    return result.failed.length > 0 || result.unknown.length > 0 ? 1 : 0;
  }
  const result = await runtime.conductor.reapLaneWorktrees.reapLaneWorktrees({
    dryRun: flags.dryRun,
    forceUnsealed: flags.forceUnsealed,
    nowIso: nowIsoOf(options),
  });
  io.stdout(`${JSON.stringify(result)}\n`);
  // A refused or unknown top-level outcome is a failure too (C2').
  if (result.outcome !== 'reaped') {
    return 1;
  }
  // Refusals and unknowns both land in `refused`; a failed post-removal
  // journal append lands in `journalFailed`. Nothing refused, unknown or
  // un-journalled exits 0.
  return result.refused.length > 0 || result.journalFailed.length > 0 ? 1 : 0;
}

/**
 * `conductor worktrees gc [--dry-run]` and `bundle` (H18): one worktree sweep, the same one
 * a looping driver schedules hourly; where the driver runs `run --once`, a timer has to run this command. It removes the clean worktree of every terminal
 * run (branches kept) and runs the reaper's idle-worktree pass when
 * `policy.conductor.reaper.enabled` is on. A dry run removes and repairs
 * nothing. Prints one JSON summary of counts. Exit 0 unless the sweep refused,
 * could not read a store or hit an unknown; 2 on a usage error. A live sweep
 * releases its lease on SIGTERM and SIGINT and exits 143 or 130.
 */
async function worktreesCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const usage = `conductor worktrees takes exactly: gc [--dry-run] | bundle | orphans [--apply] | release [--dry-run] [--yes] [--grace-minutes N]\n${CONDUCTOR_HELP}\n`;
  const [action, ...rest] = argv;
  if (action === 'release') {
    return worktreesReleaseCommand(rest, usage, io, runtime, options);
  }
  if (action === 'orphans') {
    return worktreesOrphansCommand(rest, usage, io, runtime, options);
  }
  if (action === 'bundle' && rest.length === 0) {
    // The nightly archive bundle, on demand: the same run the driver schedules.
    const archive = resolveConductorPolicy(runtime.installation?.policy).reaper.archive;
    if (archive.destination === null) {
      io.stderr('conductor worktrees bundle: policy.conductor.reaper.archive.destination is not configured\n');
      return 1;
    }
    const result = await runArchiveBundle({ runtime, archive, nowIso: nowIsoOf(options) });
    io.stdout(`${JSON.stringify(result)}\n`);
    return result.outcome === 'completed' &&
      result.projects.every((p) => p.status !== 'failed' && (p.status !== 'skipped' || p.reason === 'excluded') && !(p.status === 'written' && p.pruneFailed > 0))
      ? 0
      : 1;
  }
  if (action !== 'gc' || rest.some((arg) => arg !== '--dry-run') || rest.length > 1) {
    io.stderr(usage);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor worktrees gc needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const dryRun = rest.length === 1;
  // GC1: a live manual sweep takes the same lease as the driver's, so the two never run together.
  const manualGate = dryRun ? null : new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(options.stateDir));
  if (manualGate !== null) {
    const blocked = await manualGate.claim(Date.parse(nowIsoOf(options)), false, WORKTREE_GC_MANUAL_BATCH_MS + WORKTREE_GC_CALL_TIMEOUT_MS, true);
    if (blocked !== null) {
      io.stderr('conductor worktrees gc: the worktree schedule is held or unusable (' + blocked + '); try again later\n');
      return 1;
    }
  }
  const reaper = resolveConductorPolicy(runtime.installation?.policy).reaper;
  if (manualGate === null) {
    const dry = await sweepWorktrees({ runtime, reaper, nowIso: nowIsoOf(options), dryRun });
    return printWorktreeSummary(dry, io);
  }
  // GCW4: a signal releases the lease (once) before the process ends; the handler only sets a flag.
  const gate = manualGate;
  let releasing: Promise<void> | null = null;
  // GCPARK1d: the lease is freed only once a parked-worktree release in this process has settled.
  const releaseOnce = (): Promise<void> =>
    (releasing ??= (runtime.conductor.releaseParkedWorktrees?.whenIdle?.() ?? Promise.resolve())
      .then(() => gate.release())
      .catch(() => undefined));
  let stopRequested: NodeJS.Signals | null = null;
  let resolveInterrupted: (signal: NodeJS.Signals) => void = () => undefined;
  const interrupted = new Promise<NodeJS.Signals>((resolve) => {
    resolveInterrupted = resolve;
  });
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopRequested !== null) {
      return;
    }
    stopRequested = signal;
    runtime.conductor.releaseParkedWorktrees?.requestStop?.();
    resolveInterrupted(signal);
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  const source = options.signalSource ?? process;
  source.on('SIGINT', onSigint);
  source.on('SIGTERM', onSigterm);
  try {
    const sweepPromise = sweepInBatches({
      runtime,
      reaper,
      nowIso: () => nowIsoOf(options),
      gate,
      shouldStop: () => stopRequested !== null,
    });
    const settled = sweepPromise.then(
      () => undefined,
      () => undefined,
    );
    const first = await Promise.race([sweepPromise.then((value) => ({ value })), interrupted.then((signal) => ({ signal }))]);
    if ('signal' in first) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, options.signalGraceMs ?? 20_000);
        }),
      ]);
      clearTimeout(timer);
      await releaseOnce();
      io.stderr(`conductor worktrees gc: interrupted by ${first.signal}; the lease was released\n`);
      return first.signal === 'SIGINT' ? 130 : 143;
    }
    return printWorktreeSummary(first.value, io);
  } finally {
    source.removeListener('SIGINT', onSigint);
    source.removeListener('SIGTERM', onSigterm);
    await releaseOnce();
  }
}

function printWorktreeSummary(summary: Awaited<ReturnType<typeof sweepWorktrees>>, io: CliIo): number {
  io.stdout(`${JSON.stringify(summary)}\n`);
  return summary.runWorktrees.outcome === 'reaped' &&
    summary.runWorktrees.refused === 0 &&
    summary.runWorktrees.journalFailed === 0 &&
    (summary.idleWorktrees === null || summary.idleWorktrees.unknown === 0) &&
    (summary.parkedRelease === undefined ||
      summary.parkedRelease === null ||
      (summary.parkedRelease.outcome === 'completed' && summary.parkedRelease.journalFailed === 0))
    ? 0
    : 1;
}

/**
 * A live `worktrees release` holds a 15-minute lease and renews it every 5 minutes while the use case runs (see
 * `startLeaseHeartbeat`), so a run of any length keeps the schedule and a crashed command frees it within 15 minutes.
 * It releases at most one run per command and examines at most 16 parked runs, none after the first 5 minutes of
 * the command, so skipped or refused runs cannot hold the lease while no run has started.
 */
const WORKTREE_RELEASE_MAX_RUNS = 1;
const WORKTREE_RELEASE_START_WINDOW_MS = 5 * 60_000;
const WORKTREE_RELEASE_MAX_EXAMINED = 16;

/**
 * GCPARK1d: `conductor worktrees release [--dry-run] [--yes] [--grace-minutes N]`. Releases the worktrees
 * of runs parked longer than the grace (default 30 minutes, or the policy's `laneParkedMinutes` with a lane archive): the head is archived and pushed to the run's
 * own branch, uncommitted edits are saved as an exactly-verified patch, then the worktree is removed and a
 * fact is journalled so a resume can recreate it. Without `--yes` it behaves as `--dry-run` and removes
 * nothing. A live run needs a durable state directory and claims the same worktree-schedule lease as
 * `worktrees gc`, so the two never run together; the lease (55 minutes) covers the one run a command releases.
 * SIGINT or SIGTERM asks the use case to stop (no new run, and a run before its destructive steps ends untouched),
 * and the lease is released only after the use case has settled, never while it is still running (exit 130 or 143).
 * Prints one JSON document; a `journal-failed` refusal (the
 * tree is gone and the branch pushed, but no fact was written) also prints the branch and patch path to
 * stderr. Exit 0 when nothing was refused, 1 otherwise, 2 on a usage error.
 */
async function worktreesReleaseCommand(
  rest: readonly string[],
  usage: string,
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  let dryRunFlag = false;
  let yes = false;
  let graceMinutes: number | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--dry-run') {
      dryRunFlag = true;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg === '--grace-minutes' && graceMinutes === undefined) {
      const value = rest[index + 1];
      if (value === undefined || !/^[0-9]{1,5}$/.test(value)) {
        io.stderr(usage);
        return 2;
      }
      graceMinutes = Number(value);
      index += 1;
    } else {
      io.stderr(usage);
      return 2;
    }
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor worktrees release needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const dryRun = dryRunFlag || !yes;
  const leaseMs = options.releaseLeaseMs ?? RELEASE_LEASE_MS;
  const gate = dryRun ? null : new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(options.stateDir));
  if (gate !== null) {
    const blocked = await gate.claim(Date.parse(nowIsoOf(options)), false, leaseMs, true);
    if (blocked !== null) {
      io.stderr('conductor worktrees release: the worktree schedule is held or unusable (' + blocked + '); try again later\n');
      return 1;
    }
  }
  // A signal asks the use case to stop; the handler only sets a flag. The lease is released only after the use
  // case has settled, so the schedule never shows the lease free while a release is still pushing or removing.
  const useCase = runtime.conductor.releaseParkedWorktrees;
  graceMinutes ??= resolveConductorPolicy(runtime.installation?.policy).reaper.archive.lanes?.parkedMinutes;
  let releasing: Promise<void> | null = null;
  const releaseOnce = (): Promise<void> =>
    (releasing ??= useCase
      .whenIdle()
      .then(() => gate?.release())
      .catch(() => undefined));
  let resolveInterrupted: (signal: NodeJS.Signals) => void = () => undefined;
  const interrupted = new Promise<NodeJS.Signals>((resolve) => {
    resolveInterrupted = resolve;
  });
  let signalled = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!signalled) {
      signalled = true;
      useCase.requestStop();
      resolveInterrupted(signal);
    }
  };
  const onSigint = (): void => onSignal('SIGINT');
  const onSigterm = (): void => onSignal('SIGTERM');
  const source = options.signalSource ?? process;
  if (gate !== null) {
    source.on('SIGINT', onSigint);
    source.on('SIGTERM', onSigterm);
  }
  // The lease is kept alive while the use case runs; a failed renewal stops new work and leaves the run's own re-reads
  // (head, status) as its safety.
  const heartbeat =
    gate === null
      ? null
      : startLeaseHeartbeat({
          renew: (ms) => gate.renew(Date.parse(nowIsoOf(options)), ms),
          leaseMs,
          everyMs: options.releaseHeartbeatMs ?? RELEASE_HEARTBEAT_MS,
          onLost: () => {
            useCase.requestStop();
            io.stderr('conductor worktrees release: the schedule lease could not be renewed; no new run starts\n');
          },
        });
  let result: Awaited<ReturnType<typeof useCase.releaseParkedWorktrees>>;
  try {
    const sweep = useCase.releaseParkedWorktrees({
      dryRun,
      nowIso: nowIsoOf(options),
      ...(dryRun
        ? {}
        : {
            maxReleases: WORKTREE_RELEASE_MAX_RUNS,
            maxExamined: WORKTREE_RELEASE_MAX_EXAMINED,
            deadlineAtMs: Date.now() + WORKTREE_RELEASE_START_WINDOW_MS,
          }),
      ...(graceMinutes === undefined ? {} : { graceMinutes }),
    });
    const first = await Promise.race([sweep.then((value) => ({ value })), interrupted.then((signal) => ({ signal }))]);
    if ('signal' in first) {
      io.stderr(
        `conductor worktrees release: interrupted by ${first.signal}; no new run starts, and the lease is held until the run in flight ends\n`,
      );
      await sweep;
      heartbeat?.stop();
      await releaseOnce();
      io.stderr('conductor worktrees release: the run in flight has ended; the lease was released\n');
      return first.signal === 'SIGINT' ? 130 : 143;
    }
    result = first.value;
  } finally {
    source.removeListener('SIGINT', onSigint);
    source.removeListener('SIGTERM', onSigterm);
    // The use case has settled (or the sweep threw) before the heartbeat ends and the lease is freed.
    await useCase.whenIdle();
    heartbeat?.stop();
    await releaseOnce();
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  if (result.outcome !== 'completed') {
    return 1;
  }
  for (const refusal of result.refused) {
    if (refusal.reason === 'journal-failed') {
      io.stderr(
        `conductor worktrees release: ${refusal.runId} was removed and pushed but its release fact was not journalled; ` +
          `branch ${refusal.branchName ?? 'unknown'}, saved patch ${refusal.patchPath ?? 'none'}\n`,
      );
    }
  }
  if (result.stoppedAtDeadline === true || result.cappedAtExamined === true) {
    io.stderr('conductor worktrees release: stopped before every parked run was looked at; run it again\n');
  }
  return result.refused.length > 0 ? 1 : 0;
}

/** The longest one dry-run survey of orphan worktrees runs before it reports `capped`. */
const WORKTREE_ORPHANS_DRY_RUN_MS = 600_000;

/**
 * GCU3: `conductor worktrees orphans [--apply]`. A dry run (the default)
 * classifies every registered worktree and removes and writes nothing; --apply
 * claims the same worktree-schedule lease as `gc`, renews it before each
 * removal and releases it in `finally`. Prints one JSON document of counts and
 * paths. Exit 0 when every eligible worktree was handled, 1 for a refused or
 * unknown worktree, an incomplete pass or a held lease, 2 on a usage error.
 */
async function worktreesOrphansCommand(
  rest: readonly string[],
  usage: string,
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (rest.length > 1 || rest.some((arg) => arg !== '--apply')) {
    io.stderr(usage);
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor worktrees orphans needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const apply = rest.length === 1;
  const gate = apply
    ? new WorktreeGcGate(undefined, undefined, undefined, fileWorktreeGcScheduleStore(options.stateDir))
    : null;
  // Longest worst case after a renew: three store reads, an archive call and a removal (90 s) stay well inside it.
  const leaseMs = 240_000;
  if (gate !== null) {
    const blocked = await gate.claim(Date.parse(nowIsoOf(options)), false, leaseMs, true);
    if (blocked !== null) {
      io.stderr('conductor worktrees orphans: the worktree schedule is held or unusable (' + blocked + '); try again later\n');
      return 1;
    }
  }
  let result: Awaited<ReturnType<typeof runtime.conductor.reapOrphanWorktrees.reapOrphanWorktrees>>;
  let pendingRemoval = false;
  try {
    result = await runtime.conductor.reapOrphanWorktrees.reapOrphanWorktrees({
      dryRun: !apply,
      deadlineAtMs: Date.now() + (apply ? WORKTREE_GC_MANUAL_BATCH_MS : WORKTREE_ORPHANS_DRY_RUN_MS),
      nowIso: nowIsoOf(options),
      ...(gate === null
        ? {}
        : { renew: async () => gate.renew(Date.parse(nowIsoOf(options)), leaseMs) }),
    });
    pendingRemoval = result.outcome === 'unknown' && result.reason === 'removal-timeout';
  } finally {
    // An unanswered removal may still be running: its lease is left to expire (it outlasts the longest
    // removal), never released under it.
    if (!pendingRemoval) {
      await gate?.release();
    }
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  if (result.outcome !== 'completed') {
    return 1;
  }
  return result.counts.unknown === 0 && result.counts.refused === 0 ? 0 : 1;
}

/**
 * The text rows of a listed schedule: one line per row, space-separated,
 * with no padding. Exported for the tests; the CLI prints them with a
 * trailing newline each.
 */
export function scheduleText(result: Extract<ListLaneRunsResult, { readonly outcome: 'listed' }>): string[] {
  const schedule = result.schedule;
  let driver: string;
  if (schedule.driverLeaseLapsed === null) {
    driver = 'none';
  } else if (schedule.driverLeaseLapsed) {
    driver = 'lapsed';
  } else {
    driver = 'live';
  }
  const cap = schedule.caps === null ? 'cap not recorded' : `cap ${schedule.caps.maxActiveRuns}`;
  const lines: string[] = [
    `halt ${schedule.halt} · driver ${driver} · admission ${schedule.admission.active} active + ${schedule.admission.inFlight} in flight / ${cap}`,
  ];
  if (schedule.rows.length === 0) {
    lines.push('no live runs');
    return lines;
  }
  const rowByRunId = new Map(schedule.rows.map((row) => [row.runId, row]));
  for (const queue of schedule.queues) {
    lines.push(`queue ${queue.baseBranch}`);
    for (const runId of queue.runIds) {
      const row = rowByRunId.get(runId);
      if (row !== undefined) {
        lines.push(scheduleRowText(row));
      }
    }
  }
  return lines;
}

/** One schedule row as text: `<runId> <baseBranch> <state> r<round> <placement> <slot> <packages>` plus the optional suffixes. */
function scheduleRowText(row: ConductorScheduleRow): string {
  const slot = row.slot === null ? '-' : `${row.slot.hostName}#${row.slot.slotIndex}`;
  let packages: string;
  if (row.workOrderUnreadable) {
    packages = 'work order unreadable';
  } else if (row.packageKeys === null || row.packageKeys.length === 0) {
    packages = '-';
  } else {
    packages = row.packageKeys.join(',');
  }
  let text = `${row.runId} ${row.baseBranch} ${row.state} r${row.round} ${row.placement} ${slot} ${packages}`;
  if (row.pendingStep !== null) {
    text += ` pending ${row.pendingStep.step}`;
  }
  if (row.park !== null) {
    text += ` parked ${row.park.reason}`;
  }
  if (row.admissionWait !== null) {
    text += ` admission wait (${row.admissionWait})`;
  }
  if (row.overlapsWith.length > 0) {
    text += ` overlaps ${row.overlapsWith.join(',')}`;
  }
  return text;
}

/**
 * The text-mode `--passes` block: `passes <total> recorded` (or `passes
 * unreadable`), then one line per pass — never per-run lines, which lane 7
 * renders and `--json` carries.
 */
async function printSchedulePasses(io: CliIo, runtime: FleetCliRuntime): Promise<number> {
  const passesResult = await runtime.conductor.listConductorPasses.listConductorPasses({});
  if (passesResult.outcome === 'rejected') {
    io.stdout(`${JSON.stringify(passesResult)}\n`);
    return 1;
  }
  if (passesResult.store === 'unreadable') {
    io.stdout('passes unreadable\n');
    return 0;
  }
  io.stdout(`passes ${passesResult.total} recorded\n`);
  for (const pass of passesResult.passes) {
    io.stdout(
      `pass ${pass.passId} ${pass.nowIso} runs ${pass.runs.length} progressed ${pass.progressed} halted ${pass.halted} cap ${pass.maxActiveRuns}${pass.timing === undefined ? '' : ` duration ${Math.round(pass.timing.durationMs / 100) / 10}s`}\n`,
    );
  }
  return 0;
}

/**
 * `conductor schedule` (VZ2, VZ5b): the read-only schedule view. It accepts
 * `--json` and `--passes` (each at most once) and needs no durable state
 * directory — in-memory stores read empty, as `status` does. A `rejected`
 * result prints its JSON on stdout and exits 1; `--json` prints the whole
 * listed view and exits 0; text mode prints `scheduleText` lines and exits 0.
 */
async function scheduleCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  let json = false;
  let passes = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--json') {
      if (json) {
        io.stderr(`Repeated flag: --json\n${CONDUCTOR_HELP}\n`);
        return 2;
      }
      json = true;
      continue;
    }
    if (token === '--passes') {
      if (passes) {
        io.stderr(`Repeated flag: --passes\n${CONDUCTOR_HELP}\n`);
        return 2;
      }
      passes = true;
      continue;
    }
    io.stderr(`conductor schedule takes only --json and --passes\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const result = await runtime.conductor.listLaneRuns.listLaneRuns({
    nowIso: nowIsoOf(options),
  });
  if (result.outcome === 'rejected') {
    io.stdout(`${JSON.stringify(result)}\n`);
    return 1;
  }
  if (json) {
    const printed = passes
      ? {
          ...result,
          passes: await runtime.conductor.listConductorPasses.listConductorPasses({}),
        }
      : result;
    io.stdout(`${JSON.stringify(printed)}\n`);
    return 0;
  }
  for (const line of scheduleText(result)) {
    io.stdout(`${line}\n`);
  }
  if (passes) {
    return await printSchedulePasses(io, runtime);
  }
  return 0;
}

/** True when the conductor help text was requested by subcommand or flag. */
function conductorHelpRequested(subcommand: string, argv: readonly string[]): boolean {
  return subcommand === 'help' || subcommand === '--help' || subcommand === '-h' || argv[1] === '--help' || argv[1] === '-h';
}

/**
 * The exit code of a usage error for a record-only control subcommand, or
 * null when the shape accepts what the caller supplied. Checks misplaced
 * flags, unwanted run ids and the durable state directory a writing
 * subcommand needs.
 */
function controlUsageExit(
  subcommand: string,
  shape: (typeof SUBCOMMAND_SHAPE)[string] | undefined,
  parsed: ControlOptions,
  stateDir: string | undefined,
  io: CliIo,
): number | null {
  if (shape === undefined) {
    return null;
  }
  const misplaced =
    (parsed.force && !shape.force ? '--force' : null) ??
    (parsed.lift && !shape.lift ? '--lift' : null) ??
    (parsed.stalled && !shape.stalled ? '--stalled' : null) ??
    (parsed.live && !shape.live ? '--live' : null) ??
    (parsed.revision !== undefined && !shape.revision ? '--revision' : null);
  if (misplaced !== null) {
    io.stderr(`conductor ${subcommand} does not take ${misplaced}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  // `--live` is the whole-run live-only listing: it names no run and reads
  // with no stall filter.
  if (parsed.live && parsed.stalled) {
    io.stderr(`conductor ${subcommand} --live does not combine with --stalled\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (parsed.live && parsed.positionals.length > 0) {
    io.stderr(`conductor ${subcommand} --live takes no run id\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (parsed.stalled && parsed.positionals.length > 0) {
    io.stderr(`conductor ${subcommand} --stalled takes no run id\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (shape.runId === 'none' && parsed.positionals.length > 0) {
    io.stderr(`conductor ${subcommand} takes no run id\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  // A halt, stop or resume is a record the driver obeys later: in-memory stores would report success for a
  // record that vanishes when this process exits (a halt that is no kill switch).
  if (shape.writes && stateDir === undefined) {
    io.stderr(`conductor ${subcommand} needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  return null;
}

/** `conductor status --stalled`: the runs held past the stall threshold — a parked row is the run id, park class, age and work order; a non-park row is the run id, journal state, age, work order and last advanced time, with no park class — oldest first, as one JSON document. */
async function conductorStalledExit(
  conductor: FleetCliRuntime['conductor'],
  io: CliIo,
  nowIso: string,
): Promise<number> {
  const result = await conductor.listStalledRuns.listStalledRuns({ nowIso });
  io.stdout(`${JSON.stringify(result)}\n`);
  return exitFor(result);
}

/** PF3: the newest recorded pass that carries a timing, as fixed-shape numbers and a phase token; null when none. */
async function lastPassSummary(
  conductor: FleetCliRuntime['conductor'],
): Promise<{
  readonly passId: string;
  readonly nowIso: string;
  readonly durationSeconds: number;
  readonly slowestPhase: string | null;
  readonly slowestPhaseSeconds: number | null;
  readonly slowestPhaseRemoteCalls: number | null;
} | null> {
  try {
    const listed = await conductor.listConductorPasses.listConductorPasses({});
    if (listed.outcome !== 'listed') {
      return null;
    }
    const pass = listed.passes.find((candidate) => candidate.timing !== undefined);
    if (pass?.timing === undefined) {
      return null;
    }
    const slowest = slowestPhaseOf(pass.timing);
    return {
      passId: pass.passId,
      nowIso: pass.nowIso,
      durationSeconds: Math.round(pass.timing.durationMs / 100) / 10,
      slowestPhase: slowest === null ? null : slowest.phase,
      slowestPhaseSeconds: slowest === null ? null : Math.round(slowest.ms / 100) / 10,
      slowestPhaseRemoteCalls: slowest === null ? null : slowest.remoteCalls,
    };
  } catch {
    return null;
  }
}

/** PF4: the configuration warnings and errors one status document carries. */
export interface ConfigHealthReport {
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

/** PF4: the health of a v2 installation's seat chains and reaper; null for a v1 or absent installation (nothing to judge). */
export function configHealthReportOf(installation: unknown): ConfigHealthReport | null {
  try {
    if (typeof installation !== 'object' || installation === null) return null;
    if (Object.getOwnPropertyDescriptor(installation, 'schemaVersion')?.value !== 2) return null;
    return configHealthMessages(assessConfigHealth(installation));
  } catch {
    return null;
  }
}

/** `conductor status`: one JSON document describing lane runs (`--live` omits terminal runs). */
async function conductorStatusExit(
  conductor: FleetCliRuntime['conductor'],
  io: CliIo,
  nowIso: string,
  runId: string | undefined,
  live: boolean,
  health: ConfigHealthReport | null,
): Promise<number> {
  const inspected = await conductor.inspectLaneRuns.inspectLaneRuns({
    nowIso,
    ...(runId !== undefined ? { runId } : {}),
    ...(live ? { live: true } : {}),
  });
  // PF3: the last timed pass (duration, slowest phase and its remote calls), only when one is recorded.
  const lastPass = await lastPassSummary(conductor);
  const withPass = lastPass === null || inspected.outcome !== 'listed' ? inspected : { ...inspected, lastPass };
  // PF4: configuration problems ride in the status document itself as `configHealth` (ids and codes only,
  // present only when there is a warning or an error) and are repeated on stderr, one line each. They never
  // change the exit code: status is a read-only view.
  const hasHealth = health !== null && (health.warnings.length > 0 || health.errors.length > 0);
  const result = hasHealth && withPass.outcome === 'listed' ? { ...withPass, configHealth: health } : withPass;
  if (hasHealth) {
    for (const message of health.errors) io.stderr(`error: ${message}\n`);
    for (const message of health.warnings) io.stderr(`warning: ${message}\n`);
  }
  // The status document carries `crashedStarts` only; an incomplete scan is told on stderr, not as an extra field.
  if (result.outcome === 'listed' && result.crashedStartsIncomplete === true) {
    io.stdout(`${JSON.stringify(result, (key: string, value: unknown) => (key === 'crashedStartsIncomplete' ? undefined : value))}\n`);
    io.stderr(crashedStartScanWarning('status', 'incomplete') ?? '');
    return exitFor(result);
  }
  io.stdout(`${JSON.stringify(result)}\n`);
  return exitFor(result);
}

/** `conductor halt`: records the halt intent, or its lift with `--lift`. */
async function conductorHaltExit(
  conductor: FleetCliRuntime['conductor'],
  io: CliIo,
  nowIso: string,
  lift: boolean,
): Promise<number> {
  const result = await conductor.halt.set({ halted: !lift, nowIso });
  const printed =
    result.outcome === 'refused'
      ? result
      : {
          outcome: 'recorded',
          halted: result.record.halted,
          changed: result.outcome === 'changed',
          changedAtIso: result.record.changedAtIso,
          // A lift reports the runs still parked `halted`; the driver's next pass moves them.
          ...(lift ? { haltedParkedRuns: await countHaltedParkedRuns(conductor, nowIso) } : {}),
        };
  io.stdout(`${JSON.stringify(printed)}\n`);
  return result.outcome === 'refused' ? 1 : 0;
}

/** Read-only count of the live runs parked `halted`; `null` when the listing is not available. */
async function countHaltedParkedRuns(
  conductor: FleetCliRuntime['conductor'],
  nowIso: string,
): Promise<number | null> {
  try {
    const inspected = await conductor.inspectLaneRuns.inspectLaneRuns({ nowIso, live: true });
    if (inspected.outcome !== 'listed' || !Array.isArray(inspected.runs)) {
      return null;
    }
    return inspected.runs.filter((run) => run.state === 'parked' && run.parked?.reason === 'halted').length;
  } catch {
    return null;
  }
}

/**
 * Shared atomic lease-check and record flow for run control subcommands (`stop`
 * and `resume`), refusing while a live driver lease is held.
 */
async function guardedRunControlExit<T extends { readonly outcome: string }>(
  subcommand: 'stop' | 'resume',
  io: CliIo,
  runtime: FleetCliRuntime,
  nowIso: string,
  parsed: ControlOptions,
  stateDir: string | undefined,
  record: (runId: string) => Promise<T>,
): Promise<number> {
  const runId = parsed.positionals[0];
  if (runId === undefined) {
    io.stderr(`conductor ${subcommand} requires a run id\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  // `controlUsageExit` already demanded a durable state directory above; the
  // guard re-checks so the lease lock path is never built from `undefined`.
  if (stateDir === undefined) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'driver-lease-live' })}\n`);
    return 1;
  }
  const guarded = await recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async () => record(runId));
  if (guarded.refused) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'driver-lease-live' })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify(guarded.result)}\n`);
  return exitFor(guarded.result);
}

/** `conductor stop`: records a stop intent for a run, refusing while a live driver lease is held. */
async function conductorStopExit(
  conductor: FleetCliRuntime['conductor'],
  io: CliIo,
  runtime: FleetCliRuntime,
  nowIso: string,
  parsed: ControlOptions,
  stateDir: string | undefined,
): Promise<number> {
  return await guardedRunControlExit('stop', io, runtime, nowIso, parsed, stateDir, async (runId) => {
    const audited = await conductor.requestLaneRunStop.requestLaneRunStop({
      runId,
      mode: parsed.force ? 'force' : 'graceful',
      via: 'cli',
      entryId: conductor.newUlid(),
      nowIso,
      ...(parsed.revision !== undefined ? { expectedRevision: parsed.revision } : {}),
    });
    // FC12B: the stop is journaled either way; `auditGap` says only that the
    // authority event did not reach the sink, which the operator can repair
    // by retrying the same stop (the same key re-emits to the idempotent sink).
    if (audited.auditGap) {
      io.stderr('warning: the stop authority event was not recorded; retry the same stop to record it\n');
    }
    return audited.result;
  });
}

/** `conductor resume`: records a resume request for a run, refusing while a live driver lease is held. */
async function conductorResumeExit(
  conductor: FleetCliRuntime['conductor'],
  io: CliIo,
  runtime: FleetCliRuntime,
  nowIso: string,
  parsed: ControlOptions,
  stateDir: string | undefined,
): Promise<number> {
  return await guardedRunControlExit('resume', io, runtime, nowIso, parsed, stateDir, async (runId) =>
    conductor.resumeLaneRun.requestResume({
      runId,
      via: 'cli',
      entryId: conductor.newUlid(),
      nowIso,
      ...(parsed.revision !== undefined ? { expectedRevision: parsed.revision } : {}),
    }),
  );
}

/** `fleet-v2 conductor <subcommand>` dispatch. */
export async function conductorCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const subcommand = argv[0] ?? '';
  // Schedule validates its own arguments (--json and --passes), so it must be
  // reached before the generic help shortcut below; otherwise
  // `schedule --help` would print the conductor help instead of being rejected.
  if (subcommand === 'schedule') {
    return await scheduleCommand(argv.slice(1), io, runtime, options);
  }
  // Premerge validates its own arguments, so `premerge --help` must reach it
  // and be refused as a usage error rather than answered by the generic help.
  if (subcommand === 'premerge') {
    return await premergeCommand(argv.slice(1), io, runtime, options);
  }
  // Land validates its own arguments, so `land --help` is a usage error.
  if (subcommand === 'land') {
    return await landCommand(argv.slice(1), io, runtime, options);
  }
  // Table-driven subcommands validate their own arguments (see conductor-subcommands.ts).
  const tableEntry = findConductorSubcommand(subcommand, argv.slice(1));
  if (tableEntry !== undefined) {
    return await tableEntry.run(argv.slice(1), io, runtime, options);
  }
  if (conductorHelpRequested(subcommand, argv)) {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  // The two driver-side subcommands read their own flags (K7-7); the four
  // record-only ones share the control reader below.
  if (subcommand === 'start') {
    return await startCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand === 'run') {
    return await runCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand === 'reap') {
    return await reapCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand === 'worktrees') {
    return await worktreesCommand(argv.slice(1), io, runtime, options);
  }
  const parsed = readControlOptions(argv.slice(1), io);
  if (parsed === null) {
    return 2;
  }
  const shape = SUBCOMMAND_SHAPE[subcommand];
  const usageExit = controlUsageExit(subcommand, shape, parsed, options.stateDir, io);
  if (usageExit !== null) {
    return usageExit;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const conductor = runtime.conductor;
  switch (subcommand) {
    case 'status':
      if (parsed.stalled) {
        return await conductorStalledExit(conductor, io, nowIso);
      }
      return await conductorStatusExit(conductor, io, nowIso, parsed.positionals[0], parsed.live, configHealthReportOf(runtime.installation));
    case 'halt':
      return await conductorHaltExit(conductor, io, nowIso, parsed.lift);
    case 'stop':
      return await conductorStopExit(conductor, io, runtime, nowIso, parsed, options.stateDir);
    case 'resume':
      return await conductorResumeExit(conductor, io, runtime, nowIso, parsed, options.stateDir);
    default:
      io.stderr(`Unknown conductor subcommand: ${subcommand === '' ? '(none)' : subcommand}\n${CONDUCTOR_HELP}\n`);
      return 2;
  }
}
