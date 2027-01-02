// Adapter for plan S2: evaluates the frozen acceptance spec on the attempt's
// recorded worktree host. Predicates are data from the frozen manifest; model
// reports are never an input. Results carry no command output: output is read
// only by the coverage reader, and details carry exit codes, counts, durations
// and diff-check findings (path, line, rule) — never a matched value.
/**
 * GatePredicateAdapter implements GatePredicatePort over an injected
 * CommandExecutorPort (resolved for the attempt's recorded host). The commit
 * since the base at the candidate head with a clean tree runs first, then the
 * lane diff check; a command never runs after either did not pass (those
 * commands are reported skipped). The fixed argv commands then run
 * concurrently (KS3), bounded by the host's in-process slot budget (the
 * declared gate-slot count), the static checks first and the other commands only
 * once every static one passed. With one slot, or none declared, the run is the
 * sequential gate of old: the first non-pass stops it and later commands are
 * reported skipped, never executed. Results come back in declared order, each as that
 * predicate really ended: one predicate's failure or timeout never cancels,
 * relabels or hides another's. The verdict is decided from the first non-pass
 * in declared order by the use case, so K4-2's typed verdict is unchanged.
 * With a receipt reuse wiring (KS2), a command whose full key equals a
 * recorded passing receipt is not run again. Nothing here throws for runtime
 * input; a predicate that could not run is `unknown`, never a pass.
 */

import type {
  GatePredicatePort,
  GatePredicateResult,
  GatePredicateKind,
  GatePredicateVerdict,
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GateRelayTarget,
} from '../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunErrorCode,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { ExecutorForRecordedHostResult } from './ExecutorForHost.helper.js';

/** The trusted host-wide gate slot a host may declare (KF-30b). */
export interface GateSlotConfiguration {
  /** Absolute path of the host-installed `gate-slot` wrapper. */
  readonly path: string;
  /** The host-wide slot budget; equal to the hand-run gate's `FLEET_V2_GATE_SLOTS`. */
  readonly slots: number;
  /** The absolute folder meant for the task caches of the worktrees; absent means none. */
  readonly cacheRoot?: string;
}
import {
  EXPECTED_ARTIFACT_MAX_CHARS,
  EXPECTED_ARTIFACTS_MAX_ENTRIES,
  RESERVED_PATH_LIST_ENTRIES,
} from '../../domain/worktree-path.js';
import { hardenedGitArgv, LaneDiffCheckAdapter } from './LaneDiffCheckAdapter.adapter.js';
import { inCurrentPhase, inGatePollSource } from './PassPhaseRecorder.adapter.js';
import type {
  LaneDiffCheckPort,
  LaneDiffCheckResult,
} from '../../application/ports/out/LaneDiffCheckPort.out-port.js';
import { sshHostOf } from './HostdExecutor.adapter.js';
import { GateSlotBudget, readGateSlotCapacity } from './GateSlotBudget.helper.js';
import { turboCacheCount } from './TurboCacheCount.helper.js';
import { readFailingFiles } from './GateFailingFile.helper.js';
import type { FailingFiles } from './GateFailingFile.helper.js';
import { gateEntries, mergedTestResult, restoresBuildOutput } from './GateTestGroups.helper.js';
import type { GateEntry } from './GateTestGroups.helper.js';
import {
  CACHE_PROBE_MAX_BYTES,
  CACHE_PROBE_TIMEOUT_MS,
  GATE_TASK_CACHE_PROBE_SCRIPT,
  cacheFolderName,
  cacheRootRefusal,
  gateTaskCachePrefix,
  isCleanCacheRoot,
  parseCacheProbeFacts,
  withTaskCacheDetail,
  type CacheRootFacts,
  type GateTaskCacheDecision,
} from './GateTaskCache.helper.js';
import type { RunnerForAttemptHostSpec } from './ConfirmRecordedHost.js';
import { acquireRelayGateLock } from './RelayGateLock.helper.js';
import {
  DECLARED_VALUE_MAX_BYTES as BATCH_DECLARED_VALUE_MAX_BYTES,
  HOST_ROUND_TAGS,
  HOST_ROUND_TIMEOUT_MS,
  TURBO_JSON_MAX_BYTES as BATCH_TURBO_JSON_MAX_BYTES,
  VERSION_PROBE_MAX_BYTES as BATCH_VERSION_PROBE_MAX_BYTES,
  WORKTREE_ROUND_TAGS,
  WORKTREE_ROUND_TIMEOUT_MS,
  WorktreeProbeCache,
  digestOf,
  hostRoundArgv,
  runProbeRound,
  singleRecord,
  worktreeRoundArgv,
} from './WorktreeProbeBatch.helper.js';
import type { ProbeRecord } from './WorktreeProbeBatch.helper.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';
import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, readPlainRecord, snapshotPlainData } from '@fleet/shared';
import type { PlainRecordSchema } from '@fleet/shared';
import { encodeDiffCheckPath } from '../../domain/lane-diff-check.js';
import { GATE_RECEIPT_TOOLCHAIN_NAMES, buildGateReceiptKey } from '../../domain/gate-receipt-key.js';
import type { GateReceiptKey, GateReceiptToolchainVersions } from '../../domain/gate-receipt-key.js';
import type { GateReceiptReusePort } from '../../application/ports/out/GateReceiptReusePort.out-port.js';
import {
  applyCoverage,
  isCheckCoverage,
  readCheckCoverage,
} from '@fleet/evidence-and-acceptance';
import type {
  CheckCoverage,
  EvidenceResultValue,
} from '@fleet/evidence-and-acceptance';
import { MAX_GATE_ARGV_ENTRIES, MAX_GATE_ARG_CHARACTERS, MAX_GATE_COMMANDS, gateCommandPredicateName, isShellTestRunnerArgv } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { GateCommand } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import { gateCommandsKeepOrder } from '../../domain/gate-phases.js';
import {
  invokesPackageScript,
  isBaseScopedGateCommand,
  gateArgvEquals,
} from '../../domain/ci-gate-parity.js';
import {
  judgeNamedTestRun,
  namedTestFiles,
  namedTestRun,
  packageFolderOfDeletedFile,
} from './NamedTestRun.helper.js';
import type { DeletedTestPath, NamedTestFile } from './NamedTestRun.helper.js';
import type { AttemptRunnerRecord } from '../../domain/execution-records.js';
import { DetachedGateJobs, gateJobKeyHash, type BatchJobStatusResult, type DetachedPollRequest, type DetachedPollResult } from './DetachedGateJobs.helper.js';
import type { DetachedGateJobsOptions } from './DetachedGateJobs.helper.js';
import { SEQUENCE_DEADLINE_SLACK_SECONDS, sequenceSupervisorRef } from './GateSequence.helper.js';
import { CLONE_GIT_CONFIG_PINS, RECORDED_OBJECTS_GIT_ENV_VARS, ownRepositoryIsReadable } from './GitClonePinning.helper.js';
import { hostVerbsOf } from './HostVerbs.helper.js';
import { PACKAGE_REFUSALS, readPackageLinks, removeLinkedPackages } from './LinkedPackages.helper.js';
import type { HostRead, PackageRefusal } from './LinkedPackages.helper.js';
import type { GateJobRecord } from '../../application/ports/out/GatePredicatePort.out-port.js';

/** One deleted path and whether the package.json of its matching folder could be read. */
interface DeletedPathRead extends DeletedTestPath {
  /** True when the path matched a named file but its package.json could not be read. */
  readonly packageUnreadable: boolean;
}

/**
 * The operator-configured roots a relay gate may use. These values come from
 * installation configuration, never from the gate request. The adapter refuses
 * a relay target outside them and checks the relay host's path components for
 * links before any write or removal.
 */
export interface GateRelayTrustedRoots {
  readonly bareRoots: readonly string[];
  readonly worktreeRoots: readonly string[];
}

export interface GatePredicateAdapterOptions {
  /** The composition root passes ExecutorForHost.executorForRecordedHost. */
  readonly executorForRecordedHost: (runner: AttemptRunnerRecord | null) => ExecutorForRecordedHostResult;
  /** Default: (executor) => new LaneDiffCheckAdapter(executor). */
  readonly laneDiffCheckFor?: (executor: CommandExecutorPort) => LaneDiffCheckPort;
  /** Per-command wall-clock budget; default 30 minutes. */
  readonly commandTimeoutMs?: number;
  /** Whether exit 255 is the transport's failure; default `executor is an ssh or host agent executor`. */
  readonly isRemote?: (executor: CommandExecutorPort) => boolean;
  /** Millisecond clock for durations; default Date.now. */
  readonly nowMs?: () => number;
  /**
   * Further cap on concurrent predicates per host, never above the host's
   * declared gate-slot count. Default: the declared slot count (one when the
   * host declares none).
   */
  readonly maxConcurrentPredicates?: number;
  /** Cap on the output one command may produce (stdout + stderr); default 16 MiB. */
  readonly maxOutputBytes?: number;
  /** KS2 receipt reuse; absent means every command runs, exactly as before. */
  readonly receiptReuse?: GateReceiptReuseWiring;
  /** Operator-configured roots that authorize relay gate paths; absent refuses every relay. */
  readonly trustedRelayRoots?: GateRelayTrustedRoots;
  /**
   * ASYNC-GATE: a request carrying a `jobKey` runs its commands (and the
   * dependency install) as detached host jobs and answers `pending` while
   * they run. Off (default): every request runs synchronously, as before.
   */
  readonly detachedGateJobs?: boolean;
  /** Host state root and ptrace-scope file for the detached jobs; tests only. */
  readonly detachedGateJobOptions?: DetachedGateJobsOptions;
  /**
   * GATESETTLE: how long a freshly started detached command is waited for at most; its job is read a few times
   * meanwhile. A finished answer is used in the same call as soon as a read gives it, so short commands do not
   * cost a conductor pass each.
   * Default 10000. A value that is not a finite number >= 0 means 0 (settle off); clamped to at most 30000.
   */
  readonly gateSettleMs?: number;
  /**
   * The budget of ONE `evaluateGatePredicates` call (not of a conductor pass) that bounds the settle sleeps and
   * reads. Default 180000. A non-finite value or one below 1000 falls back to the default.
   */
  readonly gatePassBudgetMs?: number;
  /**
   * GATESEQ: hand an ordered command list to the host as one sequence, so the commands follow each other without a
   * call in between. Default false. A sequence that was already started is read whatever this says.
   */
  readonly gateSequence?: boolean;
  /** The sleep of the settle; default a `setTimeout` promise. Tests inject a fake clock. */
  readonly gateSleep?: (ms: number) => Promise<void>;
  /**
   * The folders a cache root may not be, inside it or around it. An absent
   * option, or a null answer, means the folders are unknown.
   */
  readonly taskCacheKeepOut?: () => Promise<readonly string[] | null>;
}

/**
 * What the receipt key needs beyond the spec: the toolchain versions and the
 * declared environment digest of the host, read through its executor. Each
 * returns an unvalidated value; an unreadable one (or a throw) is a miss.
 */
export interface GateReceiptReuseWiring {
  readonly port: GateReceiptReusePort;
  readonly toolchainVersions: (executor: CommandExecutorPort, worktreePath: string) => Promise<unknown>;
  readonly declaredEnvironmentDigest: (executor: CommandExecutorPort, worktreePath: string) => Promise<unknown>;
}

/**
 * The key of the machine a request runs on. The ssh alias names the machine for both a v2 record and a legacy
 * one, so it wins; the host name is the key only for a host with no alias (a local one). A record whose
 * worktrees another host holds is keyed by that host, as that host's own records are.
 */
function hostKeyFor(
  request: EvaluateGatePredicatesRequest,
  resolved: Extract<ExecutorForRecordedHostResult, { readonly ok: true }>,
): string {
  const named = resolved.worktreeHostName;
  const hostName = named ?? request.runner?.hostName;
  const alias = named === undefined ? request.runner?.host : resolved.hostSpec?.sshAlias;
  return typeof alias === 'string' && alias.length > 0
    ? 'alias:' + alias
    : typeof hostName === 'string' && hostName.length > 0
      ? 'name:' + hostName
      : 'legacy';
}

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Longest result detail the adapter returns; longer text is cut. */
const MAX_DETAIL_LENGTH = 300;
const WITHHELD_DETAIL = 'detail withheld: secret-shaped text';
const WITHHELD_LONG_DETAIL = 'coverage reason withheld: too long';
const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
/** The fixed last stderr line `bin/gate-slot` prints when no slot freed up (KF-30a). */
const GATE_SLOT_WAIT_LIMIT_LINE = 'gate-slot: no slot within the wait limit';
const GATE_SLOT_EXIT_CODE = 75;
/** Exit codes the OS or cgroup produces when it kills a command (SIGKILL/SIGTERM). */
const RESOURCE_EXHAUSTED_EXIT_CODES: ReadonlySet<number> = new Set([137, 143]);
/** The slot wait may use at most a third of the command budget, capped at 600 s. */
const GATE_SLOT_MAX_WAIT_SECONDS = 600;
const GATE_SLOT_WAIT_DIVISOR_MS = 3000;
/** How often a detached command that hit the slot wait limit is started again in the same gate generation. */
const GATE_SLOT_RETRY_MAX = 3;
const GATE_SLOT_RETRIES_EXHAUSTED_DETAIL = 'gate slot wait retries exhausted';
/** How `bin/gate-sandbox` starts the line before the fixed one when it could not start the command. */
const GATE_SANDBOX_LINE_PREFIX = 'gate-sandbox:';
const GATE_VIEW_UNAVAILABLE_DETAIL = 'gate view unavailable';
const MAX_SANDBOX_REASON_LENGTH = 120;
/** The last line of `bin/gate-sandbox` when the worktree's `.git` folder changed during the check: no result. */
const GIT_FOLDER_CHANGED_LINE = 'gate-sandbox: no result, look at the .git folder before the next check';
const GIT_FOLDER_CHANGED_DETAIL = 'the .git folder of the worktree changed';
const GIT_TIMEOUT_MS = 60 * 1000;
/**
 * Unit GATE1: CI's `e2e` job bounds `yarn build` plus both e2e steps to 15
 * minutes in total. The conducted gate keeps that combined budget across the
 * `yarn build` and `yarn test:e2e` commands of the CI-parity set: the e2e
 * command runs within what the build left of the 15 minutes and fails closed
 * when the build consumed the budget.
 */
const E2E_JOB_BUDGET_MS = 15 * 60 * 1000;
/** Vitest workers a conducted gate's test command may start; intentionally lowered to 3 to avoid worker oversubscription on the runner host. */
const GATE_TEST_WORKERS = 3;
/**
 * Vitest workers per turbo task on a large host. With two tasks at once that is twelve workers for one
 * command, which stays inside the memory one gate slot allows; three tasks at once did not.
 */
const LARGE_HOST_GATE_TEST_WORKERS = 6;
/** A host that declares at least this many gate slots is large; a smaller or undeclared one keeps the low cap. */
const LARGE_HOST_MIN_GATE_SLOTS = 4;
/** Vitest test and hook timeout of a conducted gate's test command; concurrent gates make real-git and subprocess tests slow past the 5000 ms default. */
const GATE_TEST_TIMEOUT_MS = 30_000;
/** The `FLEET_V2_TEST_TIMEOUT_MS=30000` text CI declares for a test command, built from `GATE_TEST_TIMEOUT_MS`. */
const GATE_TEST_TIMEOUT_ENTRY = 'FLEET_V2_TEST_TIMEOUT_MS=' + String(GATE_TEST_TIMEOUT_MS);
/** Concurrent turbo tasks of a conducted gate's test command (turbo's default is 10). */
const GATE_TURBO_CONCURRENCY = 2;
function isLargeHost(gateSlot: GateSlotConfiguration | undefined): boolean {
  return gateSlot !== undefined && readGateSlotCapacity(gateSlot.slots) >= LARGE_HOST_MIN_GATE_SLOTS;
}

/** The environment CI declares for `turbo test` (gate.yml `OCM_IT_REQUIRE`). */
function ciTestEnvPrefix(gateSlot: GateSlotConfiguration | undefined): readonly string[] {
  return [
    '/usr/bin/env',
    'OCM_IT_REQUIRE=1',
    // Bound the test fan-out of a conducted gate: vitest workers per run
    // (read by the root vitest config) and turbo's concurrent tasks.
    'FLEET_V2_TEST_WORKERS=' + String(isLargeHost(gateSlot) ? LARGE_HOST_GATE_TEST_WORKERS : GATE_TEST_WORKERS),
    GATE_TEST_TIMEOUT_ENTRY,
    'TURBO_CONCURRENCY=' + String(GATE_TURBO_CONCURRENCY),
  ];
}
/** The environment CI declares for the e2e conductor scenarios (`CI`, `FLEET_E2E_SSH`). */
const CI_E2E_ENV_PREFIX: readonly string[] = [
  '/usr/bin/env',
  'CI=true',
  'FLEET_E2E_SSH=1',
  // The scenarios mostly wait, so one worker for each of the ten long files.
  'FLEET_V2_TEST_WORKERS=10',
];
/**
 * How many shell test files run at once (read by `scripts/test-bin.sh`; CI spreads the files over four
 * machines instead). It changes only how long the command takes, not what it checks, so it is no part
 * of `ciEnvPrefix` and a passing receipt stays reusable.
 */
const GATE_SHELL_TEST_ENV_PREFIX: readonly string[] = ['/usr/bin/env', 'FLEET_TEST_BIN_JOBS=6'];
/**
 * Unit GATE1: the e2e fixture starts sshd and needs `nc` (as CI's e2e job
 * installs them). When either is missing on the worktree host the command
 * fails closed with this fixed detail — never silently skipped.
 */
const E2E_PREREQUISITES_PROBE_ARGV: readonly string[] = [
  'sh',
  '-c',
  'command -v sshd >/dev/null 2>&1 && command -v nc >/dev/null 2>&1',
];
const E2E_PREREQUISITES_MISSING_DETAIL = 'e2e prerequisites missing: sshd and nc must be installed';
const E2E_BUDGET_CONSUMED_DETAIL =
  'e2e budget consumed: yarn build used the 15-minute combined yarn build + test:e2e budget before test:e2e started';

/**
 * The environment prefix CI declares for one gate command: `OCM_IT_REQUIRE=1`
 * for the full test suite, `CI=true` and `FLEET_E2E_SSH=1` for `test:e2e`,
 * CI's test timeout for a command that names a test file, and none otherwise.
 * A command that names a test file gets only the timeout: no worker count, no
 * `OCM_IT_REQUIRE` and no value for turbo. The prefix travels in the argv
 * through `/usr/bin/env`, so both the local and the ssh transport carry it
 * without widening either executor's environment allow-list and without
 * leaking any credential.
 */
function ciEnvPrefix(command: GateCommand, gateSlot: GateSlotConfiguration | undefined): readonly string[] {
  if (invokesPackageScript(command.argv, 'test:e2e')) {
    return CI_E2E_ENV_PREFIX;
  }
  if (invokesPackageScript(command.argv, 'test')) {
    return ciTestEnvPrefix(gateSlot);
  }
  // A command that names a test file runs under CI's test timeout: the full
  // suite already gets it through `ciTestEnvPrefix`, and a single-file command
  // gets it here. Nothing else: no worker count, no `OCM_IT_REQUIRE`, no
  // value for turbo.
  if (namedTestFiles(command.argv).length > 0) {
    return ['/usr/bin/env', GATE_TEST_TIMEOUT_ENTRY];
  }
  return [];
}

/**
 * The arguments a base-scoped gate script (duplication, matcherless expect) is run with: the
 * request's base commit, so only the lane's own changes are judged. Empty for every other
 * command, and for a base that is not a full object name (the script then refuses with a
 * usage error, which fails the gate closed).
 */
function baseScopedArgs(command: GateCommand, baseCommit: string): readonly string[] {
  return isBaseScopedGateCommand(command.argv) && /^[0-9a-f]{40,64}$/.test(baseCommit)
    ? ['--base', baseCommit]
    : [];
}

/** The owned and expected lists of one request, copied once when the request is validated. */
export interface OptionalPathLists {
  readonly ownedPaths: readonly string[] | undefined;
  readonly expectedArtifacts: readonly string[] | undefined;
}

/** A list omitted from the request and an empty list are different identities: an empty owned list refuses every path. */
function pathListKey(list: readonly string[] | undefined): string {
  return list === undefined
    ? 'omitted'
    : 'list:' + list.map((entry) => String(entry.length) + ':' + entry).join(',');
}

/** H52: the identity a cached commit/diff pass is valid for. */
export function predicateCacheKey(request: EvaluateGatePredicatesRequest, lists: OptionalPathLists): string {
  return createHash('sha256')
    .update(
      [
        String((request as { jobKey?: unknown }).jobKey ?? ''),
        String(request.runner?.host ?? ''),
        String(request.runner?.hostName ?? ''),
        request.worktreePath,
        request.candidateHeadSha,
        request.baseCommit,
        (request.allowedPathPrefixes ?? []).map((prefix) => String(prefix.length) + ':' + prefix).join(','),
        pathListKey(lists.ownedPaths),
        pathListKey(lists.expectedArtifacts),
      ].join('\u0000'),
    )
    .digest('hex');
}

/** Per-gate-run state of the CI-parity time budgets: what `yarn build` spent. */
interface CiGateRunState {
  buildDurationMs: number;
  /** Present only for a request that opted into detached jobs. */
  detached?: DetachedGateContext;
}

/** Per-evaluation state of the detached jobs of one gate run. */
interface DetachedGateContext {
  readonly jobs: DetachedGateJobs;
  readonly keyHash: string;
  readonly host: string;
  /** Identifies THIS gate run in each job's meta: an existing directory of the same run is re-attached, a foreign one refused. */
  readonly runId: string;
  readonly known: ReadonlyMap<string, GateJobRecord>;
  /** GATESEQ: the journalled record of this run's host-side sequence, when one was started. */
  readonly sequence?: GateJobRecord;
  /** Journals a job record before its job is started; a rejection means the job is not started. */
  readonly recordJob?: (job: GateJobRecord) => Promise<void>;
  /** Jobs reported running by this call; a non-empty list or `queued` makes the answer `pending`. */
  readonly running: GateJobRecord[];
  queued: boolean;
  /** Jobs read or started by this call that have not ended; bounded by the host's slot budget. */
  active: number;
  readonly capacity: number;
  /**
   * At most ONE batched status read per evaluation, shared by every detached decision of this call (the
   * pass is a fresh process, so the memo does not outlive it). Created lazily on the first read and
   * awaited, never re-run.
   */
  batchStatuses?: Promise<BatchJobStatusResult>;
  /**
   * The per-job `poll` answer of each known job, read at most once per evaluation (one pass, one fresh
   * process): a second caller of the same pass gets the first answer. Nothing is kept across passes.
   */
  readonly polledThisPass: Map<string, DetachedPollResult>;
  /** The call's deadline (the call's start plus the pass budget); the settle never sleeps or reads past it. */
  readonly passDeadlineMs: number;
  /** Settle chains (start, sleep, read) begun by this call; capped at `MAX_SETTLE_STARTS_PER_PASS`. */
  settleStarts: number;
}

/** GATESEQ: how long a supervisor that shows no process yet still counts as starting. */
const SEQUENCE_START_GRACE_MS = 10_000;

/**
 * GATESEQ: the record of one command of a sequence. Only the supervisor's record is journalled before the start; each
 * command's key is derived from its key, so one durable write covers the whole list and no command's key can be lost.
 * The supervisor's own key is never sent to the host.
 */
function sequenceCommandRecord(sequence: GateJobRecord, jobRef: string): GateJobRecord {
  return { ...sequence, jobRef, key: createHmac('sha256', sequence.key).update('gate-sequence:' + jobRef).digest('hex') };
}

/** A detached job still running (or waiting for a start slot): the caller reports `pending`. */
const JOB_PENDING = Symbol('gate-job-pending');
/** How long past a journalled deadline an unreachable host is waited for before the job counts as lost. */
const UNREACHABLE_GRACE_MS = 5 * 60 * 1000;
/** GATESETTLE: the most start-settle-read chains one call runs. */
const MAX_SETTLE_STARTS_PER_PASS = 8;
/** GATESETTLE: time kept before the call's deadline for the settle read, and the cap on that read. */
const SETTLE_READ_RESERVE_MS = 5000;
/** GATESETTLE: a settle sleep shorter than this is not worth taking. */
const MIN_SETTLE_SLEEP_MS = 500;
/**
 * GATESETTLE: the sleeps between the reads of one settle; the last one repeats in a longer window. Each read is one
 * command on the host, so a command that has not ended soon is asked about less often.
 */
const SETTLE_SLEEP_STEPS_MS: readonly number[] = [1000, 1000, 2000, 2000, 4000];
const DEFAULT_GATE_SETTLE_MS = 10000;
const MAX_GATE_SETTLE_MS = 30000;
const DEFAULT_GATE_PASS_BUDGET_MS = 180000;

/** `work`'s answer, or null when it takes longer than `ms`; a rejection after that is never left unhandled. */
async function withinMs<T>(work: Promise<T>, ms: number): Promise<T | null> {
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Yarn's marker that the worktree's dependencies are installed (node-modules linker). */
const YARN_STATE_FILE = join('node_modules', '.yarn-state.yml');
const YARN_INSTALL_ARGV: readonly string[] = ['yarn', 'install', '--immutable'];

/**
 * Reads one own data property of untrusted runtime input without ever
 * invoking it: a getter (own accessor property) or a missing property is a
 * refusal (`present: false`), never a read. A `Proxy` whose traps throw is
 * caught and refused; one that lies consistently in every trap is an
 * accepted residual.
 */
function ownDataProperty(
  container: object,
  key: string,
): { readonly present: boolean; readonly value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
      return { present: false, value: undefined };
    }
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false, value: undefined };
  }
}

/** The own data property's value when it is a string; undefined otherwise (a getter or a missing property is never read). */
function stringField(container: object, key: string): string | undefined {
  const field = ownDataProperty(container, key);
  return field.present && typeof field.value === 'string' ? field.value : undefined;
}

const LONE_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FORBIDDEN_RUNNER_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const RELAY_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_RELAY_PATH_LENGTH = 512;

/** A plain object with no Proxy: only Object.prototype or a null prototype is accepted. */
function isPlainDataObject(value: unknown): value is object {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    types.isProxy(value)
  ) {
    return false;
  }
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/** Whether an object owns one of the prototype-polluting names, enumerable or not. */
function hasForbiddenOwnKey(value: object): boolean {
  try {
    return Reflect.ownKeys(value).some(
      (key) => typeof key === "string" && FORBIDDEN_RUNNER_KEYS.has(key),
    );
  } catch {
    return true;
  }
}

/** Whether any own property is an accessor. Descriptors are read; accessors are never invoked. */
function hasOwnAccessor(value: object): boolean {
  try {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

interface SafeRunnerSnapshot {
  readonly record: AttemptRunnerRecord | null;
  readonly kind: AttemptRunnerRecord["kind"] | undefined;
  readonly hasHost: boolean;
}

/**
 * One runner record read from untrusted input. Only own data properties are
 * accepted, every field is snapshotted to a primitive, and no accessor or
 * Proxy trap is ever invoked.
 */
function readRunnerSnapshot(value: unknown): SafeRunnerSnapshot | null {
  if (
    !isPlainDataObject(value) ||
    hasForbiddenOwnKey(value) ||
    hasOwnAccessor(value)
  ) {
    return null;
  }
  const kindField = ownDataProperty(value, "kind");
  const kind = kindField.present ? kindField.value : undefined;
  if (kind !== undefined && kind !== "opencode" && kind !== "agy") {
    return null;
  }
  const hostField = ownDataProperty(value, "host");
  const host = hostField.present ? hostField.value : null;
  if (
    host !== null &&
    (typeof host !== "string" || LONE_SURROGATE_PATTERN.test(host))
  ) {
    return null;
  }
  const hostNameField = ownDataProperty(value, "hostName");
  const hostName = hostNameField.present ? hostNameField.value : null;
  if (
    hostName !== null &&
    hostName !== undefined &&
    (typeof hostName !== "string" ||
      hostName.length === 0 ||
      LONE_SURROGATE_PATTERN.test(hostName))
  ) {
    return null;
  }
  const remotePortField = ownDataProperty(value, "remotePort");
  const remotePort = remotePortField.present ? remotePortField.value : null;
  if (
    remotePort !== null &&
    (typeof remotePort !== "number" || !Number.isSafeInteger(remotePort))
  ) {
    return null;
  }
  const textFields: Record<string, string | null> = {};
  for (const key of ["agent", "model", "variant"] as const) {
    const field = ownDataProperty(value, key);
    const text = field.present ? field.value : null;
    if (
      text !== null &&
      (typeof text !== "string" || LONE_SURROGATE_PATTERN.test(text))
    ) {
      return null;
    }
    textFields[key] = text;
  }
  const useFreeSeatsField = ownDataProperty(value, "useFreeSeats");
  const useFreeSeats = useFreeSeatsField.present
    ? useFreeSeatsField.value
    : undefined;
  if (useFreeSeats !== undefined && typeof useFreeSeats !== "boolean") {
    return null;
  }
  const normalizedHostName = hostName === undefined ? null : hostName;
  const record: AttemptRunnerRecord = {
    kind: kind ?? "opencode",
    remotePort,
    host,
    hostName: normalizedHostName,
    agent: textFields.agent ?? null,
    model: textFields.model ?? null,
    variant: textFields.variant ?? null,
    ...(useFreeSeats === undefined ? {} : { useFreeSeats }),
  };
  return {
    record,
    kind,
    hasHost:
      (typeof host === "string" && host.length > 0) ||
      (typeof normalizedHostName === "string" && normalizedHostName.length > 0),
  };
}

/** The request's runner, read safely. A missing or null runner keeps the legacy host. */
function readRunnerKindSafe(request: object): SafeRunnerSnapshot | null {
  let ownsRunner: boolean;
  try {
    ownsRunner = Object.hasOwn(request, "runner");
  } catch {
    return null;
  }
  if (!ownsRunner) {
    return { record: null, kind: undefined, hasHost: false };
  }
  const field = ownDataProperty(request, "runner");
  if (!field.present) {
    return null;
  }
  if (field.value === null || field.value === undefined) {
    return { record: null, kind: undefined, hasHost: false };
  }
  return readRunnerSnapshot(field.value);
}

type RelayField =
  | { readonly state: "absent" }
  | { readonly state: "malformed" }
  | { readonly state: "present"; readonly value: unknown };

/** The request's relay field. An own accessor is malformed, never absent. */
function readRelayField(request: object): RelayField {
  let ownsRelay: boolean;
  try {
    ownsRelay = Object.hasOwn(request, "relay");
  } catch {
    return { state: "malformed" };
  }
  if (!ownsRelay) {
    return { state: "absent" };
  }
  const field = ownDataProperty(request, "relay");
  if (!field.present) {
    return { state: "malformed" };
  }
  if (field.value === undefined) {
    return { state: "absent" };
  }
  return { state: "present", value: field.value };
}

/** One relay target, read without invoking an accessor or a Proxy trap. */
function readRelayTarget(value: unknown): GateRelayTarget | null {
  if (
    !isPlainDataObject(value) ||
    hasForbiddenOwnKey(value) ||
    hasOwnAccessor(value)
  ) {
    return null;
  }
  const barePathField = ownDataProperty(value, "barePath");
  const worktreeRootField = ownDataProperty(value, "worktreeRoot");
  const runnerField = ownDataProperty(value, "runner");
  if (
    !barePathField.present ||
    !worktreeRootField.present ||
    !runnerField.present ||
    typeof barePathField.value !== "string" ||
    typeof worktreeRootField.value !== "string"
  ) {
    return null;
  }
  const barePath = barePathField.value;
  const worktreeRoot = worktreeRootField.value;
  if (
    !isSafeRelayPath(barePath) ||
    !isSafeRelayPath(worktreeRoot) ||
    barePath === worktreeRoot ||
    barePath.startsWith(worktreeRoot + "/") ||
    worktreeRoot.startsWith(barePath + "/")
  ) {
    return null;
  }
  const runner = readRunnerSnapshot(runnerField.value);
  if (
    runner === null ||
    runner.kind !== "opencode" ||
    !runner.hasHost ||
    runner.record === null
  ) {
    return null;
  }
  return { runner: runner.record, barePath, worktreeRoot };
}

/** An absolute relay path whose every segment is a plain, non-parent directory name. */
function isSafeRelayPath(value: string): boolean {
  if (
    value.length < 2 ||
    value.length > MAX_RELAY_PATH_LENGTH ||
    !value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("//") ||
    value.includes("\0")
  ) {
    return false;
  }
  return value
    .slice(1)
    .split("/")
    .every(
      (segment) =>
        RELAY_PATH_SEGMENT_PATTERN.test(segment) &&
        segment !== "." &&
        segment !== "..",
    );
}

function isPathWithinRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

/** Whether the operator's configured roots authorize both relay paths. */
function relayTargetIsTrusted(
  relay: GateRelayTarget,
  roots: GateRelayTrustedRoots | undefined,
): boolean {
  if (roots === undefined) {
    return false;
  }
  const bareRoot = roots.bareRoots.some(
    (root) => isSafeRelayPath(root) && isPathWithinRoot(relay.barePath, root),
  );
  const worktreeRoot = roots.worktreeRoots.some(
    (root) =>
      isSafeRelayPath(root) && isPathWithinRoot(relay.worktreeRoot, root),
  );
  return bareRoot && worktreeRoot;
}

/** Every absolute prefix of a safe relay path, from the first component to the path itself. */
function relayPathPrefixes(path: string): readonly string[] {
  const segments = path.slice(1).split("/");
  return segments.map(
    (_, index) => "/" + segments.slice(0, index + 1).join("/"),
  );
}

/** Whether Git's worktree listing registers the exact path as detached. */
function porcelainHasDetachedWorktree(output: string, path: string): boolean {
  return output.split(/\n{2,}/).some((stanza) => {
    const lines = stanza.split("\n");
    return lines.includes("worktree " + path) && lines.includes("detached");
  });
}

/** The most allowed path prefixes a gate request may carry. */
const MAX_ALLOWED_PATH_PREFIXES = 1024;

/**
 * A dense array of untrusted runtime input: a real array whose every index is
 * an own data property. A hole (skipped by `every`, `map` and friends), an
 * index getter and a non-array (an array-like is not a real array) are all
 * refused, so nothing later can reach the executor as `undefined`.
 */
function isDenseDataArray(value: unknown, maxLength: number): value is readonly unknown[] {
  if (!Array.isArray(value)) {
    return false;
  }
  // Cost bound: the length is checked BEFORE any index is walked, so an
  // oversized (even sparse or enormous-length) array is refused in O(1); a
  // passing array costs at most `maxLength` own-descriptor reads.
  if (value.length > maxLength) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!ownDataProperty(value, String(index)).present) {
      return false;
    }
  }
  return true;
}

/**
 * An untrusted `CommandRunResult` that is a record with only usable own data
 * fields: a `null` or safe-integer-number exit code, string stdout/stderr,
 * string-or-null signal, and a string-or-absent error. A getter on any field
 * (own accessor property) is refused without ever being invoked, a missing
 * field is a refusal, and a wrong primitive is a refusal — never a pass.
 */
function isUsableRun(run: unknown): run is CommandRunResult {
  if (run === null || typeof run !== 'object') {
    return false;
  }
  const exitCode = ownDataProperty(run, 'exitCode');
  if (
    !exitCode.present ||
    (exitCode.value !== null &&
      (typeof exitCode.value !== 'number' || !Number.isSafeInteger(exitCode.value)))
  ) {
    return false;
  }
  for (const key of ['stdout', 'stderr'] as const) {
    const field = ownDataProperty(run, key);
    if (!field.present || typeof field.value !== 'string') {
      return false;
    }
  }
  const signal = ownDataProperty(run, 'signal');
  if (!signal.present || (signal.value !== null && typeof signal.value !== 'string')) {
    return false;
  }
  const error = ownDataProperty(run, 'error');
  if (error.present && error.value !== undefined && typeof error.value !== 'string') {
    return false;
  }
  // TP5A1: the optional typed error code is accepted only absent, `undefined`
  // or one of the known codes. An accessor (a getter the adapter must never
  // invoke) is read through its own descriptor and refused without invoking
  // it, as are a non-string or an unknown string.
  try {
    const descriptor = Object.getOwnPropertyDescriptor(run, 'errorCode');
    if (descriptor !== undefined) {
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        return false;
      }
      if (descriptor.value !== undefined && !COMMAND_RUN_ERROR_CODES.has(descriptor.value as CommandRunErrorCode)) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

/** What a usable run that succeeded printed, or null. */
function succeededOutput(run: unknown): string | null {
  return isUsableRun(run) && run.error === undefined && run.exitCode === 0 ? run.stdout : null;
}

/** The typed error codes a `CommandRunResult.errorCode` may carry. */
const COMMAND_RUN_ERROR_CODES: ReadonlySet<CommandRunErrorCode> = new Set(['timeout', 'max-buffer', 'spawn-error']);

/** A run that never reported a completed exit is not a verdict. Untrusted runtime input: an unusable shape reads as failed. */
function gitFailed(run: unknown): boolean {
  return !isUsableRun(run) || run.error !== undefined || run.exitCode === null;
}

/** The job role of attempt `attempt` of command `index`: `c<index>` first, then `c<attempt * 100 + index>`. */
function retryRole(index: number, attempt: number): string {
  return 'c' + String(attempt * 100 + index);
}

/** The last stderr line after stripping one trailing newline, trimmed. */
function lastStderrLine(stderr: string): string {
  const stripped = stderr.replace(/\r?\n$/, '');
  const lines = stripped.split(/\r?\n/);
  return (lines[lines.length - 1] ?? '').trim();
}

/** Why a command behind the gate slot never started; `reason` is cleaned, bounded and may be empty. */
type SlotWait = { readonly kind: 'slot-wait' } | { readonly kind: 'sandbox-unavailable'; readonly reason: string };

/** Reads the end of an exit 75's stderr. `null` when its last line is not the fixed slot line. */
function readSlotWait(stderr: string, worktreePath: string): SlotWait | null {
  if (lastStderrLine(stderr) !== GATE_SLOT_WAIT_LIMIT_LINE) return null;
  const before = lineBeforeLast(stderr);
  if (!before.startsWith(GATE_SANDBOX_LINE_PREFIX)) return { kind: 'slot-wait' };
  return { kind: 'sandbox-unavailable', reason: sandboxReason(before.slice(GATE_SANDBOX_LINE_PREFIX.length), worktreePath) };
}

function lineBeforeLast(stderr: string): string {
  const end = stderr.replace(/\r?\n$/, '').lastIndexOf('\n');
  return end < 1 ? '' : stderr.slice(stderr.lastIndexOf('\n', end - 1) + 1, end).trim();
}

/** Why a check behind the gate slot has no result because its `.git` folder changed; null for every other run. */
function gitFolderChange(run: CommandRunResult, gateSlot: GateSlotConfiguration | undefined, worktreePath: string): string | null {
  if (
    gateSlot === undefined || run.error !== undefined || run.exitCode !== GATE_SLOT_EXIT_CODE ||
    lastStderrLine(run.stderr) !== GIT_FOLDER_CHANGED_LINE
  ) {
    return null;
  }
  const before = lineBeforeLast(run.stderr);
  const reason = before.startsWith(GATE_SANDBOX_LINE_PREFIX) ? sandboxReason(before.slice(GATE_SANDBOX_LINE_PREFIX.length), worktreePath) : '';
  return reason === '' ? GIT_FOLDER_CHANGED_DETAIL : reason;
}

function gitFolderChangedResult(name: string, detail: string, durationMs: number): GatePredicateResult {
  return { name, kind: 'command', verdict: 'unknown', exitCode: GATE_SLOT_EXIT_CODE, durationMs, detail, cause: 'git-folder-changed' };
}

/** The wrapper's reason as it may be shown; empty when nothing is left or it has a secret shape. */
function sandboxReason(text: string, worktreePath: string): string {
  // Dropped, not replaced by a space, so that they cannot split a secret into harmless halves.
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(ANSI_PATTERN, '').replace(/[\x00-\x08\x0e-\x1f\x7f]/g, '');
  const reason = sanitiseRunnerError(plain, worktreePath);
  return reason === WITHHELD_DETAIL ? '' : reason.slice(0, MAX_SANDBOX_REASON_LENGTH).trim();
}

function slotWaitDetail(wait: SlotWait, detached: boolean): string {
  if (wait.kind === 'sandbox-unavailable') {
    return wait.reason === '' ? GATE_VIEW_UNAVAILABLE_DETAIL : GATE_VIEW_UNAVAILABLE_DETAIL + ': ' + wait.reason;
  }
  return detached ? GATE_SLOT_RETRIES_EXHAUSTED_DETAIL : 'gate slot wait limit reached';
}

function skipped(
  name: string,
  kind: GatePredicateKind,
  reason: 'commit' | 'diff-check' | 'earlier-command',
): GatePredicateResult {
  return {
    name,
    kind,
    verdict: 'skipped',
    exitCode: null,
    durationMs: 0,
    detail: `skipped (${reason})`,
  };
}

/**
 * Whether a command's result stops the commands after it. A command that does
 * not apply to the change decides nothing: the gate goes on with the next one.
 */
function blocksLaterCommands(result: GatePredicateResult): boolean {
  return result.verdict !== 'pass' && result.verdict !== 'not-applicable';
}

function failingFileFields({ files, unplaced }: FailingFiles): {
  failingFiles: readonly string[];
  failingFile: string | null;
  failingFilesTruncated?: true;
} {
  return {
    failingFiles: files,
    failingFile: files[0] ?? null,
    ...(unplaced ? { failingFilesTruncated: true as const } : {}),
  };
}

function commandName(command: GateCommand, index: number): string {
  return gateCommandPredicateName(command.argv, index);
}

/**
 * Raw command verdict before coverage is applied; exit 255 is only a transport
 * failure when remote. Untrusted runtime input: the run's fields are read
 * through their own data properties (a getter is refused, never invoked), and
 * a wrong shape — a non-number or missing exit code, a non-string stream, a
 * getter on any field — is `unknown`, never a pass.
 */
function rawVerdict(run: CommandRunResult, isRemote: boolean): EvidenceResultValue {
  if (!isUsableRun(run)) {
    return 'unknown';
  }
  if (run.error !== undefined || run.exitCode === null) {
    return 'unknown';
  }
  if (run.exitCode === 255 && isRemote) {
    return 'unknown';
  }
  if (run.exitCode === 0) {
    return 'pass';
  }
  return 'fail';
}

function mapVerdict(value: EvidenceResultValue): GatePredicateVerdict {
  if (value === 'pass') {
    return 'pass';
  }
  if (value === 'fail') {
    return 'fail';
  }
  return 'unknown';
}

/**
 * A command the OS or cgroup killed with SIGKILL (exit 137) or SIGTERM
 * (exit 143) never reported its own verdict: it is `unknown` with
 * `cause: 'resource-exhausted'`, so the run retries under the congestion
 * backoff instead of recording a hard failure.
 */
function resourceExhaustedResult(name: string, exitCode: number, durationMs: number): GatePredicateResult {
  return {
    name,
    kind: 'command',
    verdict: 'unknown',
    exitCode,
    durationMs,
    detail:
      exitCode === 137
        ? 'resource exhausted (exit 137, SIGKILL)'
        : 'resource exhausted (exit 143, SIGTERM)',
    cause: 'resource-exhausted',
  };
}

/**
 * A command whose worktree never got its dependencies (`node_modules/.yarn-state.yml`
 * absent after one bounded `yarn install --immutable`, or a missing-module
 * failure while the state file is absent) never reported its own verdict: it
 * is `unknown` with `cause: 'environment-not-installed'`, so one transient
 * miss retries instead of recording a hard failure. It carries no failing
 * file. `outputTail`, when present, is the bounded secret-screened install
 * tail (4 KiB) or, on the missing-module path, the command's own tail.
 */
function environmentNotInstalledResult(
  name: string,
  exitCode: number | null,
  durationMs: number,
  outputTail?: string,
  refusal?: string,
): GatePredicateResult {
  return {
    name,
    kind: 'command',
    verdict: 'unknown',
    exitCode,
    durationMs,
    detail: 'dependencies not installed in the worktree' + (refusal === undefined ? '' : ': ' + refusal),
    cause: 'environment-not-installed',
    ...(outputTail === undefined ? {} : { outputTail }),
  };
}

/**
 * TP5A1: a `lint:arch` command whose executor classified the run as a typed
 * timeout (`errorCode: 'timeout'`) is the architecture budget expiring, not a
 * finding. The classification comes only from the typed signal (free-text
 * error output is never matched). It is `unknown` with a fixed detail and no
 * cause: the run retries once and then parks, and never starts a fix round.
 */
function lintArchTimeoutResult(name: string, run: CommandRunResult, durationMs: number): GatePredicateResult {
  const outputTail = boundedRedactedOutputTail(run.stdout, run.stderr);
  return {
    name,
    kind: 'command',
    verdict: 'unknown',
    exitCode: run.exitCode,
    durationMs,
    detail: 'lint:arch timed out before it finished',
    ...(outputTail === undefined ? {} : { outputTail }),
  };
}

/**
 * TP5A1: a failing `typecheck` whose worktree host probe confirms the
 * generated Next.js types (`apps/web/.next/types`) are absent is a
 * generated-artifact gap, never the source's own error. Host-side state only:
 * command output is never matched for `TS6053` or `.next/types`.
 */
function missingGeneratedTypesResult(
  name: string,
  run: CommandRunResult,
  command: GateCommand,
  durationMs: number,
): GatePredicateResult {
  const outputTail = boundedRedactedOutputTail(run.stdout, run.stderr);
  return {
    name,
    kind: 'command',
    verdict: 'fail',
    exitCode: run.exitCode,
    durationMs,
    detail: detailForCommand(run, command, undefined),
    cause: 'missing-generated-types',
    ...(outputTail === undefined ? {} : { outputTail }),
  };
}

/**
 * Package-runner tokens that may be followed by a package script name
 * (`yarn lint:arch`, `npm run lint:arch`, ...). A script name anywhere else in
 * an argv — an argument to `node ./scripts/check.js`, say — does not make the
 * command that script. The bare subcommand token `run` alone is not a runner:
 * only a `run` directly after one of these tokens may introduce the script.
 */
const PACKAGE_RUNNER_TOKENS = new Set(['yarn', 'npm', 'pnpm', 'bun', 'npx', 'turbo', 'corepack']);

/**
 * Whether one gate command's argv invokes the named package script at the script position. The runner token is
 * argv[0] only (or argv[1] when argv[0] is `corepack` fronting another runner), never a later element, so an
 * argument of another command (`node ./scripts/check.js yarn lint:arch`) is not the script. The script follows
 * the runner directly, optionally through `run`, with any trailing script arguments allowed.
 */
function invokesScript(command: GateCommand, script: string): boolean {
  const argv = command.argv;
  let runnerIndex = 0;
  if (argv[0] === 'corepack' && PACKAGE_RUNNER_TOKENS.has(argv[1] as string)) {
    runnerIndex = 1;
  }
  if (!PACKAGE_RUNNER_TOKENS.has(argv[runnerIndex] as string)) {
    return false;
  }
  const scriptIndex = argv[runnerIndex + 1] === 'run' ? runnerIndex + 2 : runnerIndex + 1;
  return argv[scriptIndex] === script;
}

/** Whether one gate command's argv invokes `lint:arch` at the package-script position. */
function isLintArchCommand(command: GateCommand): boolean {
  return invokesScript(command, 'lint:arch');
}

/** Whether one gate command's argv invokes `typecheck` at the package-script position. */
function isTypecheckCommand(command: GateCommand): boolean {
  return invokesScript(command, 'typecheck');
}

/** The package scripts that check sources without running tests. */
const STATIC_GATE_SCRIPTS: readonly string[] = ['build', 'typecheck', 'lint', 'lint:arch', 'sync:check', 'check:turbo-env'];

/** Whether one gate command is a static check: a concurrent gate runs these before any other command. */
function isStaticGateCommand(command: GateCommand): boolean {
  return (
    STATIC_GATE_SCRIPTS.some((script) => invokesPackageScript(command.argv, script)) ||
    (command.argv[0] === 'node' && command.argv[1] === 'scripts/check-turbo-env.mjs')
  );
}

/** The folder that holds the worktree, or null when the path names none. */
function parentFolderOf(worktreePath: string): string | null {
  const trimmed = worktreePath.endsWith('/') ? worktreePath.slice(0, -1) : worktreePath;
  const index = trimmed.lastIndexOf('/');
  if (index < 0) return null;
  if (index === 0) return '/';
  return trimmed.slice(0, index);
}

/**
 * The fixed command argv for running one argv inside the worktree through the
 * trusted wrapper, optionally prefixed with the host's gate-slot throttle.
 */
/**
 * The wrapper for the one shell shape a gate may run, `sh tests/<name>.test.sh`. The realpath checks run in the same
 * step as the exec, on the host that runs the command: the script's directory must resolve inside the worktree's own
 * `tests` directory (no symlinked `tests` or subdirectory), and the script must be a regular file, not a symlink.
 */
const SHELL_TEST_GUARD_SCRIPT =
  'cd -- "$1" || exit 126; s=$2; shift 2; root=$(pwd -P) || exit 126; ' +
  'd=$(cd -- "${s%/*}" 2>/dev/null && pwd -P) || exit 126; ' +
  'case $d in "$root"/tests|"$root"/tests/*) ;; *) exit 126;; esac; ' +
  '[ -f "$s" ] && [ ! -L "$s" ] || exit 126; exec "$@"';

function worktreeCommandArgv(
  worktreePath: string,
  gateSlot: GateSlotConfiguration | undefined,
  taskCachePrefix: readonly string[],
  commandArgv: readonly string[],
  waitSeconds: number,
  shellTestScript?: string,
): string[] {
  return [
    'sh',
    '-c',
    shellTestScript === undefined ? 'cd -- "$1" && shift && exec "$@"' : SHELL_TEST_GUARD_SCRIPT,
    shellTestScript === undefined ? 'fleet-gate' : 'fleet-gate-test',
    worktreePath,
    ...(shellTestScript === undefined ? [] : [shellTestScript]),
    ...(gateSlot === undefined
      ? []
      : [
          '/usr/bin/env',
          'FLEET_V2_GATE_SLOTS=' + String(readGateSlotCapacity(gateSlot.slots)),
          'FLEET_V2_GATE_WAIT_MAX_SECONDS=' + String(waitSeconds),
          gateSlot.path,
        ]),
    ...taskCachePrefix,
    ...commandArgv,
  ];
}

/**
 * The fixed cause code of a detached gate job that never reported an exit code,
 * read only from the typed `errorCode` and the helper's own fixed `error` strings.
 * Any other run answers `null`; no free text is ever copied.
 */
export function fixedNoExitCause(run: CommandRunResult): string | null {
  if (run.error === 'gate job result is not authenticated') {
    return 'job-unauthenticated';
  }
  if (run.errorCode === 'max-buffer' || run.error === 'gate job output exceeded its cap') {
    return 'job-output-overrun';
  }
  if (run.error === 'gate job record is gone from the host') {
    return 'job-lost';
  }
  if (run.errorCode === 'timeout' || run.error === 'gate job exceeded its deadline') {
    return 'job-timeout';
  }
  if (run.error === 'gate job ended without an exit code') {
    return 'job-died-no-exit';
  }
  return null;
}

/** The most of a runner error that is rewritten, far above the detail bound. */
const MAX_SCANNED_ERROR_LENGTH = 2000;
/** A name and its `=` or `:`; the value follows. */
const NAMED_VALUE = /(?<![\w.-])([\w.-]+)["']? ?[=:] ?/g;
const PRIVATE_NAME = /key|token|secret|pass|pwd|auth|credential|cookie|session/i;
/** One value, quoted or not, with the scheme word that may stand before it. */
const VALUE_TEXT = /(?:(?:bearer|basic|digest|token) )?(?:"(?:\\.|[^"\\])*"?|'[^']*'?|`[^`]*`?|\S*)/iy;
const USER_AT_HOST = /(?<![^\s'"()<>,;=[\]{}/@])[^\s'"()<>,;=[\]{}/@]+@[^\s'"()<>,;=:[\]{}/@]+/g;
const WINDOWS_PATH = /(?:(?<![A-Za-z0-9])[A-Za-z]:\\|\\\\)[^\s'"]*/g;
/** A stretch that may be a path: everything up to a space, quote or closing mark. */
const PATH_CANDIDATE = /[^\s'",;:)\]]+/g;
const LONG_RUN = /[A-Za-z0-9+/_=-]{20,}/g;

/** The text with the value behind every private-sounding name replaced. A cookie takes the rest of the line. */
function withoutNamedValues(text: string): string {
  let out = '';
  let kept = 0;
  for (const match of text.matchAll(NAMED_VALUE)) {
    const name = match[1]!;
    const start = match.index + match[0].length;
    if (start < kept || !PRIVATE_NAME.test(name)) continue;
    VALUE_TEXT.lastIndex = start;
    const value = VALUE_TEXT.exec(text)?.[0] ?? '';
    out += text.slice(kept, start) + '<withheld>';
    kept = /cookie/i.test(name) ? text.length : start + value.length;
  }
  return out + text.slice(kept);
}

/** `<path>` for an absolute path or one of several segments, keeping any opening marks before it. */
function hiddenPath(candidate: string): string {
  const opening = /^[([{<]*/.exec(candidate)![0];
  const rest = candidate.slice(opening.length);
  return rest.includes('/') && !/^\/+$/.test(rest) ? opening + '<path>' : candidate;
}

function withoutWorktreePath(text: string, worktreePath: string): string {
  const root = worktreePath.replace(/(?<!\/)\/+$/, '');
  if (root === '' || root === '/') return text;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The root counts only where a path can begin, never in the middle of a longer one.
  const before = `(?<![^\\s'"\`([{<=:])`;
  return text.replace(new RegExp(before + escaped + `(?:/[^\\s'",;:)\\]]*)?(?=$|[\\s/:,;'")\\]])`, 'g'), '<worktree>');
}

/**
 * A runner's error text as it may be shown: one line of printable ASCII, bounded, without private values, hosts or
 * paths, and withheld whole when it has a known secret shape. Empty for anything that is not text.
 */
export function sanitiseRunnerError(error: unknown, worktreePath: string): string {
  if (typeof error !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const line = error.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  // Seen whole before anything is rewritten, and once more with the characters that are dropped later removed.
  const joined = line.replace(/[^\x20-\x7e]|[`@]/g, '');
  if ([line, joined].some((text) => boundedDetail(text) === WITHHELD_DETAIL)) return WITHHELD_DETAIL;
  const printable = line.replace(/[^\x20-\x7e]+/g, ' ').replace(/ +/g, ' ').trim();
  const located = withoutWorktreePath(printable.slice(0, MAX_SCANNED_ERROR_LENGTH), worktreePath);
  const shown = withoutNamedValues(located)
    .replace(USER_AT_HOST, '<user-host>')
    .replace(WINDOWS_PATH, '<path>')
    .replace(PATH_CANDIDATE, hiddenPath)
    .replace(/[`@]/g, '')
    .replace(LONG_RUN, (run) => (/[A-Za-z]/.test(run) && /\d/.test(run) ? '<redacted>' : run));
  return boundedDetail(shown);
}

function exitDetail(run: CommandRunResult, worktreePath: string): string {
  if (run.exitCode !== null) return 'exit ' + String(run.exitCode);
  const cause = fixedNoExitCause(run);
  if (cause !== null) return 'no exit code (' + cause + ')';
  const error = sanitiseRunnerError(run.error, worktreePath);
  return error === '' ? 'no exit code' : 'no exit code: ' + error;
}

/** The cache count appended to the detail of a command whose output turbo summarised. */
function cacheDetailSuffix(run: CommandRunResult): string {
  if (run.exitCode === null) {
    return '';
  }
  const count = turboCacheCount(run.stdout);
  return count === undefined ? '' : ', ' + count.cached + ' of ' + count.total + ' tasks from the cache';
}

function detailForCommand(
  run: CommandRunResult,
  command: GateCommand,
  coverage: CheckCoverage | undefined,
  worktreePath = '',
): string {
  const cache = cacheDetailSuffix(run);
  const exit = exitDetail(run, worktreePath);
  if (command.coverage === undefined) {
    return exit + cache;
  }
  if (coverage !== undefined && coverage.ran) {
    return (
      exit +
      ', coverage ' +
      coverage.units +
      ' ' +
      coverage.unitKind +
      ' (at least ' +
      command.coverage.minUnits +
      ')' +
      cache
    );
  }
  const reason = coverage !== undefined ? coverage.reason : 'coverage reader returned a malformed value';
  return exit + ', coverage not read (' + reason + ')' + cache;
}

/** A detail that is cut to the bound and withheld whole when it looks like a secret. Never throws. */
function boundedDetail(detail: unknown): string {
  if (typeof detail !== 'string') {
    return '';
  }
  if (containsSecretShape(detail) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(detail))) {
    return WITHHELD_DETAIL;
  }
  return detail.length > MAX_DETAIL_LENGTH ? detail.slice(0, MAX_DETAIL_LENGTH) : detail;
}

/** The coverage with a withheld or cut reason when a reader's reason text is secret-shaped or long. */
export function boundedCoverage(coverage: CheckCoverage): CheckCoverage {
  if (coverage.ran) {
    return coverage;
  }
  // A long reason is withheld whole, never cut: its prefix would still be echoed.
  const reason =
    typeof coverage.reason === 'string' && coverage.reason.length > MAX_DETAIL_LENGTH
      ? WITHHELD_LONG_DETAIL
      : boundedDetail(coverage.reason);
  return reason === coverage.reason ? coverage : { ran: false, reason };
}

function withBoundedDetail(result: GatePredicateResult): GatePredicateResult {
  const detail = boundedDetail(result.detail);
  const coverage = result.coverage === undefined ? undefined : boundedCoverage(result.coverage);
  if (detail === result.detail && coverage === result.coverage) {
    return result;
  }
  return { ...result, detail, ...(coverage === undefined ? {} : { coverage }) };
}

/**
 * GD2: cost bounds for the failed output tail — the tail scans at most the
 * last 32 KiB / 200 lines of the combined streams (after stripping ANSI
 * sequences), so a command that floods its output costs the same as one that
 * printed a screenful.
 */
const MAX_OUTPUT_TAIL_BYTES = 32 * 1024;
/** A failed `yarn install --immutable` keeps a shorter tail than a command: the last 4 KiB. */
const MAX_INSTALL_OUTPUT_TAIL_BYTES = 4 * 1024;
const MAX_OUTPUT_TAIL_LINES = 200;
const OUTPUT_TAIL_WITHHELD = '[output withheld: secret-shaped text]';
const OUTPUT_TAIL_REDACTED_LINE = '[redacted: secret-shaped line]';
/** CSI and OSC ANSI escape sequences. */
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);

function isSecretShapedLine(line: string): boolean {
  return containsSecretShape(line) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(line));
}

/**
 * GD2: the bounded, secret-redacted tail of a failed command's combined
 * stdout and stderr, or undefined when both streams are empty,
 * whitespace-only or not strings. Pure and never throwing: the combined
 * streams are stripped of ANSI sequences, cut to the last 200 lines and
 * 32 KiB, then each line matching a secret shape is replaced with a
 * `[redacted: …]` marker; if the redacted tail still matches a secret shape
 * the whole tail is withheld with one fixed marker.
 *
 * Fix round 2: the scan bound is on the COMBINED text. Each stream is first
 * cut to its last `maxBytes + 1` characters only so the exact last-window of
 * the raw combined text can be located without reading more; the combined
 * window itself is then cut to at most `maxBytes` (+ the one join newline of
 * slack) BEFORE any strip, scan or split, and the 200-line limit is applied
 * by scanning newline positions inside that window rather than splitting it
 * whole. Every step therefore costs O(maxBytes) total regardless of how much
 * a failing command printed.
 *
 * `maxBytes` defaults to the command tail (32 KiB). A failed install passes
 * the 4 KiB cap and goes through this same ANSI-strip, partial-first-line
 * drop, 200-line cap, per-line secret redaction, and withhold fallback.
 */
/** The last `max` UTF-8 bytes of `text`, cut on a code-point boundary. */
function lastUtf8Bytes(text: string, max: number): string {
  if (text.length * 3 <= max || Buffer.byteLength(text, 'utf8') <= max) {
    return text;
  }
  let bytes = 0;
  let start = text.length;
  while (start > 0) {
    const low = text.charCodeAt(start - 1);
    const pair = low >= 0xdc00 && low <= 0xdfff && start >= 2;
    const width = pair ? 2 : 1;
    const unit = text.slice(start - width, start);
    const size = Buffer.byteLength(unit, 'utf8');
    if (bytes + size > max) {
      break;
    }
    bytes += size;
    start -= width;
  }
  return text.slice(start);
}

export function boundedRedactedOutputTail(
  stdout: unknown,
  stderr: unknown,
  maxBytes: number = MAX_OUTPUT_TAIL_BYTES,
): string | undefined {
  // Retain at most the last maxBytes + 1 of each stream: more than the largest
  // window any later step can need is never retained. O(1) slice per stream.
  const bounded = (stream: unknown): string | undefined => {
    if (typeof stream !== 'string') {
      return undefined;
    }
    return stream.length > maxBytes + 1 ? stream.slice(stream.length - (maxBytes + 1)) : stream;
  };
  const boundedStdout = bounded(stdout);
  const boundedStderr = bounded(stderr);
  if (boundedStdout === undefined && boundedStderr === undefined) {
    return undefined;
  }
  const a = boundedStdout ?? '';
  const b = boundedStderr ?? '';
  const joinNewline = boundedStdout !== undefined && boundedStderr !== undefined ? '\n' : '';
  const rawCombinedLength = a.length + joinNewline.length + b.length;
  // Cut the raw combined text to its last maxBytes characters (the join
  // newline counts towards the bound) without ever materialising the whole
  // join: ANSI stripping only removes characters, so the processed tail can
  // never exceed this window.
  let rawWindow: string;
  if (rawCombinedLength <= maxBytes) {
    rawWindow = a + joinNewline + b;
  } else if (b.length >= maxBytes) {
    rawWindow = b.slice(b.length - maxBytes);
  } else {
    const headKeep = maxBytes - joinNewline.length - b.length;
    rawWindow = a.slice(a.length - headKeep) + joinNewline + b;
  }
  // Any cut of the raw window may have split a line (and so a token): that
  // first line is partial, its prefix lost, so it is dropped rather than
  // scanned (a token whose prefix was cut would otherwise slip past the scan).
  const windowCut = rawCombinedLength > maxBytes;
  const ansiFree = rawWindow.replace(ANSI_PATTERN, '');
  let stripped = lastUtf8Bytes(ansiFree, maxBytes);
  const partialFirstLine = windowCut || stripped.length !== ansiFree.length;
  if (partialFirstLine) {
    stripped = dropFirstLine(stripped);
  }
  if (stripped.trim() === '') {
    return undefined;
  }
  // Line bound: element `k` of the full split starts after the k-th newline,
  // so keeping the last MAX_OUTPUT_TAIL_LINES elements means cutting after
  // the MAX_OUTPUT_TAIL_LINES-th newline from the end. The backward scan is
  // O(window) with no allocation, and only that ≤ MAX_OUTPUT_TAIL_LINES + 1
  // element tail is ever split.
  let lineCut = -1;
  let remainingNewlines = MAX_OUTPUT_TAIL_LINES;
  let searchEnd = stripped.length;
  while (remainingNewlines > 0) {
    const at = stripped.lastIndexOf('\n', searchEnd - 1);
    if (at === -1) {
      break;
    }
    remainingNewlines -= 1;
    searchEnd = at;
    if (remainingNewlines === 0) {
      lineCut = at;
    }
  }
  const lineWindow = lineCut === -1 ? stripped : stripped.slice(lineCut + 1);
  let tail = lineWindow
    .split(/\r?\n/)
    .slice(-MAX_OUTPUT_TAIL_LINES)
    .join('\n');
  // A trailing newline is not command output: drop the empty last lines.
  tail = tail.replace(/(?:\n[\t ]*)+$/, '');
  let redacted = redactTailLines(tail.split(/\r?\n/)).join('\n');
  if (isSecretShapedLine(redacted)) {
    return OUTPUT_TAIL_WITHHELD;
  }
  // The byte bound holds AFTER redaction: a marker can be longer than the
  // line it replaces. Re-cut the redacted text (already safe to cut) and drop
  // the first, possibly partial, line of the cut.
  if (Buffer.byteLength(redacted, 'utf8') > maxBytes) {
    redacted = dropFirstLine(lastUtf8Bytes(redacted, maxBytes));
  }
  return redacted;
}

/**
 * The install's bounded tail, or undefined when there is no run, the streams
 * are empty, or reading them throws (a getter on stdout or stderr). Never throws.
 */
function boundedInstallOutputTail(run: unknown): string | undefined {
  try {
    if (run === null || typeof run !== 'object') {
      return undefined;
    }
    return boundedRedactedOutputTail(
      (run as { readonly stdout?: unknown }).stdout,
      (run as { readonly stderr?: unknown }).stderr,
      MAX_INSTALL_OUTPUT_TAIL_BYTES,
    );
  } catch {
    return undefined;
  }
}

/** The text after its first newline; empty when it has none. */
function dropFirstLine(text: string): string {
  const at = text.indexOf('\n');
  return at === -1 ? '' : text.slice(at + 1);
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*-----/;
const PEM_END = /-----END [A-Z0-9 ]*-----/;
const BASE64_RUN = /[A-Za-z0-9+/=]{40,}/g;

/**
 * A defensive rule for key material: a long base64-alphabet run with a digit,
 * an upper-case and a lower-case letter, and not directly followed by `.` (a file name or extension). A
 * path (`src/a/b.ts`) ends at its extension dot or lacks a digit or a case
 * mix, so error locations stay readable; plain hex never qualifies.
 */
function hasBase64Blob(line: string): boolean {
  for (const match of line.matchAll(BASE64_RUN)) {
    const run = match[0];
    if (line[match.index + run.length] === '.') {
      continue;
    }
    if (/[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run)) {
      return true;
    }
  }
  return false;
}

/** Redacts secret-shaped lines and whole PEM blocks (BEGIN through END, or to the end when END is missing). */
function redactTailLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inPem = false;
  for (const line of lines) {
    if (inPem) {
      out.push(OUTPUT_TAIL_REDACTED_LINE);
      if (PEM_END.test(line)) {
        inPem = false;
      }
      continue;
    }
    if (PEM_BEGIN.test(line)) {
      out.push(OUTPUT_TAIL_REDACTED_LINE);
      inPem = !PEM_END.test(line);
      continue;
    }
    out.push(isSecretShapedLine(line) || hasBase64Blob(line) ? OUTPUT_TAIL_REDACTED_LINE : line);
  }
  return out;
}

/** A predicate that could not run: unknown, never a pass. */
function unknownResult(
  name: string,
  kind: GatePredicateKind,
  detail: string,
  durationMs: number,
): GatePredicateResult {
  return { name, kind, verdict: 'unknown', exitCode: null, durationMs, detail };
}

/**
 * Request validation over untrusted runtime input: every property is read
 * through its own data property descriptor, so a getter is refused without
 * ever being invoked, a missing property is a refusal, and an array must be
 * dense (a hole is a refusal, never skipped) — the same rule for the
 * `spec.commands` array, each command's `argv` array and the allowed path
 * prefixes. Never throws: a hostile value can only end in `false`.
 */
/** One journalled job record of untrusted input: own data properties only, bounded strings; anything else is dropped. */
function readKnownJob(entry: unknown): GateJobRecord | null {
  if (entry === null || typeof entry !== 'object') {
    return null;
  }
  const jobRef = stringField(entry, 'jobRef');
  const host = stringField(entry, 'host');
  const startedAtIso = stringField(entry, 'startedAtIso');
  const deadlineIso = stringField(entry, 'deadlineIso');
  const key = stringField(entry, 'key');
  if (
    key === undefined || !/^[0-9a-f]{64}$/.test(key) ||
    jobRef === undefined || !/^[0-9a-f]{24}-(c\d{1,3}|install)$/.test(jobRef) ||
    host === undefined || host.length === 0 || host.length > 256 ||
    startedAtIso === undefined || Number.isNaN(Date.parse(startedAtIso)) ||
    deadlineIso === undefined || Number.isNaN(Date.parse(deadlineIso))
  ) {
    return null;
  }
  return { jobRef, host, startedAtIso, deadlineIso, key };
}

/** The request's job key, or undefined when it carries no usable one. */
function readJobKey(request: object): string | undefined {
  const key = ownDataProperty(request, 'jobKey');
  if (!key.present || typeof key.value !== 'string' || key.value.length === 0 || key.value.length > 512) {
    return undefined;
  }
  return key.value;
}

/** The request's journalled job records by ref; unusable entries are dropped. */
function readKnownJobs(request: object): Map<string, GateJobRecord> {
  const known = new Map<string, GateJobRecord>();
  const field = ownDataProperty(request, 'knownJobs');
  if (field.present && isDenseDataArray(field.value, 64)) {
    for (const entry of field.value) {
      const record = readKnownJob(entry);
      if (record !== null) {
        known.set(record.jobRef, record);
      }
    }
  }
  return known;
}

/** Whether a job of this gate key is journalled. */
function hasJournalledJob(request: object): boolean {
  const jobKey = readJobKey(request);
  if (jobKey === undefined) {
    return false;
  }
  const prefix = gateJobKeyHash(jobKey) + '-';
  return [...readKnownJobs(request).keys()].some((jobRef) => jobRef.startsWith(prefix));
}

/** The answer for a key this evaluation could not lock. */
function refusedByRelayLock(
  state: 'held' | 'stale' | 'unreadable',
  jobKey: string | undefined,
): EvaluateGatePredicatesResult {
  if (state === 'stale') {
    return { outcome: 'unavailable', reason: 'relay gate lock stale' };
  }
  if (state === 'unreadable') {
    return { outcome: 'unavailable', reason: 'relay gate lock is not readable' };
  }
  if (jobKey === undefined) {
    return { outcome: 'unavailable', reason: 'relay gate is being evaluated by another process' };
  }
  return { outcome: 'pending', jobs: [] };
}

function usableRequestLists(request: unknown): OptionalPathLists | null {
  if (request === null || typeof request !== 'object') {
    return null;
  }
  // A Proxy can hide a key from the own-key probe, so refuse it before any property is read.
  if (types.isProxy(request)) {
    return null;
  }
  const worktreePath = stringField(request, 'worktreePath');
  if (worktreePath === undefined || worktreePath.length === 0 || !isAbsolute(worktreePath)) {
    return null;
  }
  const allowedPathPrefixes = ownDataProperty(request, 'allowedPathPrefixes');
  if (!allowedPathPrefixes.present || !isDenseDataArray(allowedPathPrefixes.value, MAX_ALLOWED_PATH_PREFIXES)) {
    return null;
  }
  const specField = ownDataProperty(request, 'spec');
  if (!specField.present || specField.value === null || typeof specField.value !== 'object') {
    return null;
  }
  const commandsField = ownDataProperty(specField.value as object, 'commands');
  if (!commandsField.present || !isDenseDataArray(commandsField.value, MAX_GATE_COMMANDS)) {
    return null;
  }
  const commands = commandsField.value;
  if (commands.length < 1 || commands.length > MAX_GATE_COMMANDS) {
    return null;
  }
  const ownedPaths = readOptionalPathList(request, 'ownedPaths', { maxArrayLength: MAX_ALLOWED_PATH_PREFIXES });
  const expectedArtifacts = readOptionalPathList(request, 'expectedArtifacts', {
    maxArrayLength: EXPECTED_ARTIFACTS_MAX_ENTRIES,
    maxStringLength: EXPECTED_ARTIFACT_MAX_CHARS,
  });
  if (ownedPaths === null || expectedArtifacts === null) {
    return null;
  }
  return commands.every((command: unknown) => isUsableCommand(command)) ? { ownedPaths, expectedArtifacts } : null;
}

/** One command of an untrusted spec: an object with a dense, bounded, string argv (no hole, no getter, no array-like). */
function isUsableCommand(command: unknown): boolean {
  if (command === null || typeof command !== 'object') {
    return false;
  }
  const argvField = ownDataProperty(command, 'argv');
  if (!argvField.present || !isDenseDataArray(argvField.value, MAX_GATE_ARGV_ENTRIES)) {
    return false;
  }
  const argv = argvField.value;
  if (argv.length < 1 || argv.length > MAX_GATE_ARGV_ENTRIES) {
    return false;
  }
  return argv.every(
    (entry: unknown) =>
      typeof entry === 'string' && entry.length <= MAX_GATE_ARG_CHARACTERS && !entry.includes('\0'),
  );
}

/**
 * One optional path list of an untrusted request, read once through
 * `snapshotPlainData`. An absent or `undefined` list is omitted. A getter or
 * setter, a Proxy, a non-array, an array over the cap or with a hole, and any
 * entry that is not a non-blank string outside the prototype-polluting names
 * are `null` (malformed). A reflection that throws is `null` too.
 */
function readOptionalPathList(
  request: object,
  key: string,
  limits: { readonly maxArrayLength: number; readonly maxStringLength?: number },
): readonly string[] | undefined | null {
  let owned: boolean;
  try {
    owned = Object.hasOwn(request, key);
  } catch {
    return null;
  }
  if (!owned) {
    return undefined;
  }
  // An own key the shared reader will not read (a getter or setter) is malformed, never omitted.
  const field = ownDataProperty(request, key);
  if (!field.present) {
    return null;
  }
  if (field.value === undefined) {
    return undefined;
  }
  const snap = snapshotPlainData(field.value, types.isProxy, limits);
  if (!snap.ok || !Array.isArray(snap.value)) {
    return null;
  }
  const entries: readonly unknown[] = snap.value;
  const usable = entries.every(
    (entry: unknown) =>
      typeof entry === 'string' && entry.trim() !== '' && !RESERVED_PATH_LIST_ENTRIES.includes(entry),
  );
  return usable ? (entries as string[]) : null;
}

/** The receipt key inputs read once per request: unvalidated, the key builder refuses what is unreadable. */
interface ReceiptContext {
  readonly treeHash: unknown;
  readonly toolchainVersions: unknown;
  readonly declaredEnvironmentDigest: unknown;
}

/**
 * The per-gate-run outcome of the worktree environment check: ready, or not
 * ready with the failed install's exit code and duration (null/0 when the
 * install itself never completed).
 */
type EnvironmentReadiness =
  | { readonly ready: true }
  | { readonly ready: false; readonly pending: true }
  | {
      readonly ready: false;
      readonly exitCode: number | null;
      readonly durationMs: number;
      /** Bounded secret-screened install tail; omitted when the install produced none, or when it exited 0. */
      readonly outputTail?: string;
      /** The wrapper's reason when the `.git` folder changed during the install. */
      readonly gitFolderChange?: string;
      /** Why another try cannot repair the packages. */
      readonly refusal?: string;
    };

/**
 * Packages that no further try can repair, reported like a missing tool (exit 127): when a second gate finds the same,
 * the run stops for a person and no fix round is spent.
 */
function unrepairable(refusal: PackageRefusal, durationMs: number): EnvironmentReadiness {
  const reason = PACKAGE_REFUSALS[refusal];
  return { ready: false, exitCode: 127, durationMs, refusal: reason, outputTail: reason };
}

export class GatePredicateAdapter implements GatePredicatePort {
  private readonly executorForRecordedHost: (
    runner: AttemptRunnerRecord | null,
  ) => ExecutorForRecordedHostResult;
  private readonly laneDiffCheckFor: (executor: CommandExecutorPort) => LaneDiffCheckPort;
  private readonly commandTimeoutMs: number;
  private readonly isRemote: (executor: CommandExecutorPort) => boolean;
  private readonly nowMs: () => number;
  private readonly maxConcurrentPredicates: number | undefined;
  private readonly maxOutputBytes: number;
  private readonly receiptReuse: GateReceiptReuseWiring | undefined;
  /** The operator-authorized roots; a relay outside them is refused. */
  private readonly trustedRelayRoots: GateRelayTrustedRoots | undefined;
  private readonly detachedGateJobs: boolean;
  private readonly detachedGateJobOptions: DetachedGateJobsOptions;
  private readonly gateSettleMs: number;
  private readonly gatePassBudgetMs: number;
  private readonly gateSequence: boolean;
  private readonly gateSleep: (ms: number) => Promise<void>;
  /** The folders a cache root may not be, inside it or around it. */
  private readonly taskCacheKeepOut: (() => Promise<readonly string[] | null>) | undefined;
  /** One budget per host, shared by every lane gated through this adapter. */
  private readonly budgets = new Map<string, GateSlotBudget>();
  /** PF1: in-memory, bounded caches of the batched receipt-input probes (never on disk, failures never stored). */
  private readonly probeCache = new WorktreeProbeCache();
  /** Passing runs in flight by receipt key, so an identical predicate on another lane waits instead of running twice. */
  private readonly inFlight = new Map<string, Promise<GatePredicateResult>>();

  constructor(options: GatePredicateAdapterOptions) {
    this.executorForRecordedHost = options.executorForRecordedHost;
    this.laneDiffCheckFor =
      options.laneDiffCheckFor ?? ((executor) => new LaneDiffCheckAdapter(executor));
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.isRemote = options.isRemote ?? ((executor) => sshHostOf(executor) !== undefined);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxConcurrentPredicates =
      options.maxConcurrentPredicates === undefined
        ? undefined
        : readGateSlotCapacity(options.maxConcurrentPredicates);
    this.maxOutputBytes =
      typeof options.maxOutputBytes === 'number' &&
      Number.isSafeInteger(options.maxOutputBytes) &&
      options.maxOutputBytes > 0
        ? Math.min(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES)
        : DEFAULT_MAX_OUTPUT_BYTES;
    this.receiptReuse = options.receiptReuse;
    this.trustedRelayRoots = options.trustedRelayRoots;
    this.detachedGateJobs = options.detachedGateJobs === true;
    this.detachedGateJobOptions = options.detachedGateJobOptions ?? {};
    this.gateSequence = options.gateSequence === true;
    const settle = options.gateSettleMs === undefined ? DEFAULT_GATE_SETTLE_MS : options.gateSettleMs;
    this.gateSettleMs =
      typeof settle === 'number' && Number.isFinite(settle) && settle >= 0
        ? Math.min(settle, MAX_GATE_SETTLE_MS)
        : 0;
    const budgetMs = options.gatePassBudgetMs;
    this.gatePassBudgetMs =
      typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs >= 1000
        ? budgetMs
        : DEFAULT_GATE_PASS_BUDGET_MS;
    this.gateSleep =
      typeof options.gateSleep === 'function'
        ? options.gateSleep
        : (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    this.taskCacheKeepOut =
      typeof options.taskCacheKeepOut === 'function' ? options.taskCacheKeepOut : undefined;
  }

  async evaluateGatePredicates(
    request: EvaluateGatePredicatesRequest,
  ): Promise<EvaluateGatePredicatesResult> {
    try {
      return await this.evaluateGuarded(request);
    } catch {
      return { outcome: 'unavailable', reason: 'gate predicate evaluation did not complete' };
    }
  }

  /** The budget of the request's host: the declared gate-slot count (one when none), cut by the adapter's own cap. */
  private budgetFor(id: string, gateSlot: GateSlotConfiguration | undefined): GateSlotBudget {
    const declared = gateSlot === undefined ? 1 : readGateSlotCapacity(gateSlot.slots);
    const capacity =
      this.maxConcurrentPredicates === undefined ? declared : Math.min(declared, this.maxConcurrentPredicates);
    const existing = this.budgets.get(id);
    if (existing !== undefined) {
      existing.reconcile(capacity);
      return existing;
    }
    const created = new GateSlotBudget(capacity);
    this.budgets.set(id, created);
    return created;
  }

  /** H52: passing commit and diff results by (worktree, head, base, path policy); reused only mid-gate, never for a verdict. */
  private readonly predicateCache = new Map<string, { commit: GatePredicateResult; diff: GatePredicateResult }>();

  /** The invalid-commit result of a relay gate: no host command is needed to decide it. */
  private invalidRelayCommitResults(
    request: EvaluateGatePredicatesRequest,
  ): EvaluateGatePredicatesResult {
    const commit: GatePredicateResult = {
      name: "commit",
      kind: "commit",
      verdict: "fail",
      exitCode: null,
      durationMs: 0,
      detail: "invalid base or candidate commit",
    };
    const diff = skipped("diff-check", "diff-check", "commit");
    const commands = request.spec.commands.map((command, index) =>
      skipped(commandName(command, index), "command", "commit"),
    );
    return { outcome: "evaluated", results: [commit, diff, ...commands] };
  }

  /** The request without its relay field, aimed at the relay's detached worktree. */
  private effectiveRelayRequest(
    request: EvaluateGatePredicatesRequest,
    relay: GateRelayTarget,
    worktreePath: string,
  ): EvaluateGatePredicatesRequest {
    return {
      attemptId: request.attemptId,
      worktreePath,
      laneFolder: 'worktree',
      runner: relay.runner,
      baseCommit: request.baseCommit,
      candidateHeadSha: request.candidateHeadSha,
      allowedPathPrefixes: request.allowedPathPrefixes,
      ...(request.ownedPaths !== undefined
        ? { ownedPaths: request.ownedPaths }
        : {}),
      ...(request.expectedArtifacts !== undefined
        ? { expectedArtifacts: request.expectedArtifacts }
        : {}),
      spec: request.spec,
      ...(request.jobKey !== undefined ? { jobKey: request.jobKey } : {}),
      ...(request.knownJobs !== undefined
        ? { knownJobs: request.knownJobs }
        : {}),
      ...(request.recordJob !== undefined
        ? { recordJob: request.recordJob }
        : {}),
    };
  }

  /** Whether every component of the relay paths is a real path component, not a link. */
  private async relayPathsHaveNoLinks(
    executor: CommandExecutorPort,
    relay: GateRelayTarget,
  ): Promise<boolean> {
    for (const path of [relay.barePath, relay.worktreeRoot]) {
      for (const prefix of relayPathPrefixes(path)) {
        const probe = await executor.run(["test", "-L", prefix], {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        if (gitFailed(probe) || probe.exitCode === null || probe.exitCode > 1) {
          return false;
        }
        if (probe.exitCode === 0) {
          return false;
        }
      }
    }
    const root = await executor.run(["test", "-d", relay.worktreeRoot], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    return !gitFailed(root) && root.exitCode === 0;
  }

  /** Whether an exact path belongs to the relay's private detached-worktree namespace. */
  private isOwnedRelayWorktreePath(
    relay: GateRelayTarget,
    path: string,
  ): boolean {
    const prefix = relay.worktreeRoot + "/pf-gate-";
    if (!path.startsWith(prefix)) {
      return false;
    }
    const suffix = path.slice(prefix.length);
    return /^[0-9a-f]{24}$/.test(suffix);
  }

  /**
   * Removes a worktree this evaluation created. A failed Git removal leaves
   * the path untouched: no rm fallback may remove a directory whose ownership
   * was not established.
   */
  private async reapDetachedWorktree(
    executor: CommandExecutorPort,
    relay: GateRelayTarget,
    worktreePath: string,
  ): Promise<boolean> {
    if (!this.isOwnedRelayWorktreePath(relay, worktreePath)) {
      return false;
    }
    for (const prefix of relayPathPrefixes(worktreePath)) {
      const probe = await executor.run(["test", "-L", prefix], {
        timeoutMs: GIT_TIMEOUT_MS,
      });
      if (
        gitFailed(probe) ||
        probe.exitCode === null ||
        probe.exitCode > 1 ||
        probe.exitCode === 0
      ) {
        return false;
      }
    }
    try {
      const removed = await executor.run(
        hardenedGitArgv(relay.barePath, [
          "worktree",
          "remove",
          "--force",
          worktreePath,
        ]),
        { timeoutMs: GIT_TIMEOUT_MS },
      );
      return !gitFailed(removed) && removed.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Evaluate an agy gate on the relay host, using one owned detached worktree. */
  private async evaluateRelay(
    request: EvaluateGatePredicatesRequest,
    relay: GateRelayTarget,
  ): Promise<EvaluateGatePredicatesResult> {
    if (
      !COMMIT_PATTERN.test(request.baseCommit) ||
      !COMMIT_PATTERN.test(request.candidateHeadSha)
    ) {
      return this.invalidRelayCommitResults(request);
    }
    if (!relayTargetIsTrusted(relay, this.trustedRelayRoots)) {
      return { outcome: "unavailable", reason: "relay target is not trusted" };
    }
    const resolved = this.executorForRecordedHost(relay.runner);
    if (!resolved.ok) {
      return { outcome: "unavailable", reason: boundedDetail(resolved.reason) };
    }
    const executor = resolved.executor;
    if (!(await this.relayPathsHaveNoLinks(executor, relay))) {
      return { outcome: "unavailable", reason: "relay target is not trusted" };
    }

    const keySuffix = createHash("sha256")
      .update(
        request.attemptId +
          "\0" +
          request.candidateHeadSha +
          "\0" +
          String((request as { jobKey?: unknown }).jobKey ?? ""),
      )
      .digest("hex")
      .slice(0, 24);
    const detachedWorktreePath = `${relay.worktreeRoot}/pf-gate-${keySuffix}`;
    const effectiveRequest = this.effectiveRelayRequest(
      request,
      relay,
      detachedWorktreePath,
    );

    const commitPresent = await executor.run(
      hardenedGitArgv(relay.barePath, [
        "cat-file",
        "-e",
        `${request.candidateHeadSha}^{commit}`,
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (gitFailed(commitPresent) || commitPresent.exitCode !== 0) {
      return {
        outcome: "unavailable",
        reason: "relayed commit is not present in the bare relay",
      };
    }

    const jobKey = readJobKey(request);
    const lock = await acquireRelayGateLock(executor, {
      relayHost: relay.runner.host ?? relay.runner.hostName ?? "",
      worktreePath: detachedWorktreePath,
      nowMs: this.nowMs,
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (lock.state !== "owned") {
      return refusedByRelayLock(lock.state, jobKey);
    }
    try {
      const refusal = await this.claimRelayWorktree(
        executor,
        relay,
        request,
        detachedWorktreePath,
      );
      if (refusal !== null) {
        return refusal;
      }
      return await this.evaluateInRelayWorktree(
        effectiveRequest,
        resolved,
        relay,
        detachedWorktreePath,
      );
    } finally {
      await lock.release();
    }
  }

  /** Adopts or creates the key's worktree; a refusal leaves the path untouched. */
  private async claimRelayWorktree(
    executor: CommandExecutorPort,
    relay: GateRelayTarget,
    request: EvaluateGatePredicatesRequest,
    detachedWorktreePath: string,
  ): Promise<EvaluateGatePredicatesResult | null> {
    const probe = await executor.run(["test", "-e", detachedWorktreePath], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (
      gitFailed(probe) ||
      probe.exitCode === null ||
      (probe.exitCode !== 0 && probe.exitCode !== 1)
    ) {
      return {
        outcome: "unavailable",
        reason: "relay worktree probe did not complete",
      };
    }
    if (probe.exitCode === 1) {
      return await this.addRelayWorktree(
        executor,
        relay,
        request.candidateHeadSha,
        detachedWorktreePath,
      );
    }
    if (
      !(await this.isAdoptableRelayWorktree(
        executor,
        relay,
        request,
        detachedWorktreePath,
      ))
    ) {
      return {
        outcome: "unavailable",
        reason: "relay gate worktree path conflict",
      };
    }
    return null;
  }

  /**
   * Registered, detached and at the candidate. With no journalled job of this
   * gate the tree must also be clean, which proves the checkout is complete; a
   * running job may change the tree, so it is not read then.
   */
  private async isAdoptableRelayWorktree(
    executor: CommandExecutorPort,
    relay: GateRelayTarget,
    request: EvaluateGatePredicatesRequest,
    detachedWorktreePath: string,
  ): Promise<boolean> {
    const listed = await executor.run(
      hardenedGitArgv(relay.barePath, ["worktree", "list", "--porcelain"]),
      { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: 1024 * 1024 },
    );
    if (
      gitFailed(listed) ||
      listed.exitCode !== 0 ||
      !porcelainHasDetachedWorktree(listed.stdout, detachedWorktreePath)
    ) {
      return false;
    }
    const head = await executor.run(
      hardenedGitArgv(detachedWorktreePath, [
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD",
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (
      gitFailed(head) ||
      head.exitCode !== 0 ||
      head.stdout.trim() !== request.candidateHeadSha
    ) {
      return false;
    }
    const branch = await executor.run(
      hardenedGitArgv(detachedWorktreePath, [
        "symbolic-ref",
        "--quiet",
        "HEAD",
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (gitFailed(branch) || branch.exitCode !== 1) {
      return false;
    }
    if (hasJournalledJob(request)) {
      return true;
    }
    const status = await executor.run(
      hardenedGitArgv(detachedWorktreePath, [
        "status",
        "--porcelain",
        "--untracked-files=all",
      ]),
      { timeoutMs: GIT_TIMEOUT_MS, maxBufferBytes: 1024 * 1024 },
    );
    return !gitFailed(status) && status.exitCode === 0 && status.stdout === "";
  }

  private async addRelayWorktree(
    executor: CommandExecutorPort,
    relay: GateRelayTarget,
    candidateHeadSha: string,
    detachedWorktreePath: string,
  ): Promise<EvaluateGatePredicatesResult | null> {
    const added = await executor.run(
      hardenedGitArgv(relay.barePath, [
        "worktree",
        "add",
        "--detach",
        detachedWorktreePath,
        candidateHeadSha,
      ]),
      { timeoutMs: GIT_TIMEOUT_MS },
    );
    if (gitFailed(added) || added.exitCode !== 0) {
      // A failed add never establishes ownership of the destination. It is
      // left untouched, including when another process won the path race.
      return {
        outcome: "unavailable",
        reason: "could not create relay gate worktree",
      };
    }
    return null;
  }

  /** Runs the gate in the claimed worktree and reaps it unless jobs still use it. */
  private async evaluateInRelayWorktree(
    effectiveRequest: EvaluateGatePredicatesRequest,
    resolved: Extract<ExecutorForRecordedHostResult, { readonly ok: true }>,
    relay: GateRelayTarget,
    detachedWorktreePath: string,
  ): Promise<EvaluateGatePredicatesResult> {
    let result: EvaluateGatePredicatesResult | undefined;
    let keepForPending = false;
    let removalFailed = false;
    try {
      result = await this.evaluateGuarded(effectiveRequest, resolved);
      keepForPending = result.outcome === "pending";
    } finally {
      if (!keepForPending) {
        removalFailed = !(await this.reapDetachedWorktree(
          resolved.executor,
          relay,
          detachedWorktreePath,
        ));
      }
    }
    if (result === undefined) {
      return {
        outcome: "unavailable",
        reason: "gate predicate evaluation did not complete",
      };
    }
    if (removalFailed) {
      return {
        outcome: "unavailable",
        reason: "could not remove relay gate worktree",
      };
    }
    return result;
  }

  private async evaluateGuarded(
    untrustedRequest: unknown,
    preResolved?: Extract<ExecutorForRecordedHostResult, { readonly ok: true }>,
  ): Promise<EvaluateGatePredicatesResult> {
    const lists = usableRequestLists(untrustedRequest);
    if (lists === null) {
      return { outcome: 'unavailable', reason: 'gate predicate request is malformed' };
    }
    // Validation confirmed the shapes the adapter reads; the cast carries no
    // trust beyond that (a `Proxy` lying consistently in every trap is an
    // accepted residual).
    const request = untrustedRequest as EvaluateGatePredicatesRequest;
    const requestRunner = readRunnerKindSafe(request);
    if (requestRunner === null) {
      return { outcome: 'unavailable', reason: 'gate predicate request is malformed' };
    }
    const relayField = readRelayField(request);
    if (relayField.state === 'malformed') {
      return { outcome: 'unavailable', reason: 'gate predicate request is malformed' };
    }
    if (relayField.state === 'present') {
      const relay = readRelayTarget(relayField.value);
      if (relay === null) {
        return { outcome: 'unavailable', reason: 'gate predicate request is malformed' };
      }
      return await this.evaluateRelay(request, relay);
    }
    const resolved =
      preResolved ?? this.executorForRecordedHost(requestRunner.record);
    if (!resolved.ok) {
      return { outcome: 'unavailable', reason: boundedDetail(resolved.reason) };
    }
    // An agy record is evaluated directly only when another host holds its worktree.
    if (requestRunner.kind === 'agy' && resolved.worktreeHostName === undefined) {
      return { outcome: 'unavailable', reason: 'agy gate requires a relay target' };
    }
    const executor = resolved.executor;
    // KF-30b: the host's declared gate-slot throttle. Absent means the
    // command runs exactly as before, without any prefix.
    const gateSlot: GateSlotConfiguration | undefined =
      resolved.hostSpec?.runner?.gateSlot === undefined
        ? undefined
        : {
            path: resolved.hostSpec.runner.gateSlot.path,
            slots: resolved.hostSpec.runner.gateSlot.slots,
            ...(resolved.hostSpec.runner.gateSlot.cacheRoot === undefined
              ? {}
              : { cacheRoot: resolved.hostSpec.runner.gateSlot.cacheRoot }),
          };
    const hostKey = hostKeyFor(request, resolved);
    const budget = this.budgetFor(hostKey, gateSlot);

    // H51: a gate whose every command job is already journalled and still running decides nothing this
    // call, so poll the jobs and answer pending without re-running the commit and diff predicates (the
    // diff check is hundreds of ssh round trips and was repeated on every conductor pass). Once no job
    // is running, the full evaluation below runs the predicates once, as before.
    const early = this.detachedContextFor(executor, request, budget);
    // GATESEQ: a live sequence decides nothing yet; one status read answers for all of its commands.
    if (early !== undefined && (await this.sequenceStillRuns(early))) {
      return { outcome: 'pending', jobs: [...early.running] };
    }
    // H52: an ordered (sequential) command set starts its jobs one at a time, so "all started" is
    // rarely true mid-gate. In that mode a still-running journalled job blocks every later command, so
    // the poll alone decides pending; the predicates run once no job runs.
    const sequentialSet = budget.capacity === 1 || gateCommandsKeepOrder(request.spec.commands);
    let allStarted = false;
    if (early !== undefined && request.spec.commands.length > 0) {
      allStarted = true;
      let anyStarted = false;
      // A concurrent gate starts no other command before the static ones end, so a static phase whose
      // jobs are all started (and no other job) blocks every later command, as a sequential set does.
      let staticPhaseStarted = false;
      let testStarted = false;
      let staticUnstarted = false;
      for (const { index, isStatic } of this.entriesFor(request, gateSlot, early)) {
        if (early.known.has(early.keyHash + '-c' + String(index))) {
          anyStarted = true;
          staticPhaseStarted ||= isStatic;
          testStarted ||= !isStatic;
        } else {
          allStarted = false;
          staticUnstarted ||= isStatic;
        }
      }
      if (allStarted || (sequentialSet && anyStarted) || (staticPhaseStarted && !staticUnstarted && !testStarted)) {
        await this.holdWhileKnownJobsRun(early, true);
        if (early.running.length > 0) {
          return { outcome: 'pending', jobs: [...early.running] };
        }
      }
    }

    // Commit and diff check run first, one at a time, inside the budget; they gate every command.
    // H52: while commands are still unstarted this call cannot produce a verdict (a job it starts is
    // pending), so a result for the exact same worktree, head, base and path policy may be reused,
    // after one cheap HEAD read confirms the key. The call that could decide (every command started)
    // never reuses, and neither does a failing or unknown result: those are always re-run.
    const mayReuse = early !== undefined && request.spec.commands.length > 0 && !allStarted;
    const cacheKey = predicateCacheKey(request, lists);
    let commit: GatePredicateResult | undefined;
    let diff: GatePredicateResult | undefined;
    let reused = false;
    const cached = mayReuse ? this.predicateCache.get(cacheKey) : undefined;
    if (cached !== undefined) {
      const headRun = await budget.run(() => this.runGit(executor, request.worktreePath, ['rev-parse', 'HEAD']));
      if (
        headRun.ok &&
        !gitFailed(headRun.value) &&
        headRun.value.exitCode === 0 &&
        headRun.value.stdout.trim() === request.candidateHeadSha
      ) {
        commit = cached.commit;
        diff = cached.diff;
        reused = true;
      } else {
        this.predicateCache.delete(cacheKey);
      }
    }
    if (commit === undefined || diff === undefined) {
      const commitRun = await budget.run(() => this.commitPredicate(executor, request));
      commit = commitRun.ok
        ? commitRun.value
        : unknownResult('commit', 'commit', 'commit predicate did not complete', 0);
      if (commit.verdict === 'pass') {
        const diffRun = await budget.run(() => this.diffPredicate(executor, request, lists));
        diff = diffRun.ok
          ? diffRun.value
          : unknownResult('diff-check', 'diff-check', 'diff check did not complete', 0);
      } else {
        diff = skipped('diff-check', 'diff-check', 'commit');
      }
      if (commit.verdict === 'pass' && diff.verdict === 'pass') {
        if (this.predicateCache.size >= 64) {
          this.predicateCache.clear();
        }
        this.predicateCache.set(cacheKey, { commit, diff });
      } else {
        this.predicateCache.delete(cacheKey);
      }
    }

    const gateReason: 'commit' | 'diff-check' | null =
      commit.verdict !== 'pass' ? 'commit' : diff.verdict !== 'pass' ? 'diff-check' : null;
    let receiptContext: Promise<ReceiptContext | null> | null = null;
    const contextOnce = (): Promise<ReceiptContext | null> => {
      receiptContext ??= this.readReceiptContext(executor, request, budget, hostKey);
      return receiptContext;
    };
    // The task cache of this evaluation, memoized like the receipt context:
    // it is decided once, after the early pending answers and before the first
    // command starts, and the sequence and the single commands use it alike.
    let taskCacheDecision: Promise<GateTaskCacheDecision> | null = null;
    const taskCacheOnce = (): Promise<GateTaskCacheDecision> => {
      taskCacheDecision ??= this.decideTaskCache(executor, request, resolved.hostSpec, gateSlot);
      return taskCacheDecision;
    };
    // Per-gate-run environment readiness, memoized: the worktree's dependency
    // state is probed once and at most one bounded install runs, even when
    // several command predicates start concurrently under the slot budget.
    const detached = early ?? this.detachedContextFor(executor, request, budget);
    const environmentReady = this.environmentInstaller(executor, request.worktreePath, gateSlot, budget, detached);
    // Every command starts at once; the budget decides how many really run. Each
    // predicateForCommand call settles on its own and never throws, so one
    // command's failure or timeout cannot cancel or relabel another's result.
    // ASYNC-GATE: while a journalled job still runs, a commit or diff predicate that does not pass (a transient
    // ssh failure, files a running build left behind) decides nothing; the gate stays pending until its jobs end.
    if (detached !== undefined && detached.known.size > 0 && (commit.verdict !== 'pass' || diff.verdict !== 'pass')) {
      await this.holdWhileKnownJobsRun(detached, false);
    }
    const commandResults = await this.runCommands(
      executor,
      request,
      gateReason,
      gateSlot,
      budget,
      contextOnce,
      environmentReady,
      detached === undefined ? { buildDurationMs: 0 } : { buildDurationMs: 0, detached },
      taskCacheOnce,
    );

    // ASYNC-GATE: a detached job still running (or waiting for a start slot)
    // decides nothing yet; the caller journals the jobs and asks again later.
    if (detached !== undefined && (detached.running.length > 0 || detached.queued)) {
      return { outcome: 'pending', jobs: [...detached.running] };
    }

    if (gateReason !== null && detached !== undefined) {
      await this.readKnownFolderChanges(detached, request, gateSlot, commandResults);
    }

    // H52: a call that decides never rests on a reused predicate (a receipt hit or a job read as done can
    // end the gate while commands looked unstarted): commit and diff run fresh and replace the cached ones.
    let finalCommit = commit;
    let finalDiff = diff;
    if (reused) {
      const freshCommit = await budget.run(() => this.commitPredicate(executor, request));
      finalCommit = freshCommit.ok
        ? freshCommit.value
        : unknownResult('commit', 'commit', 'commit predicate did not complete', 0);
      if (finalCommit.verdict === 'pass') {
        const freshDiff = await budget.run(() => this.diffPredicate(executor, request, lists));
        finalDiff = freshDiff.ok
          ? freshDiff.value
          : unknownResult('diff-check', 'diff-check', 'diff check did not complete', 0);
      } else {
        finalDiff = skipped('diff-check', 'diff-check', 'commit');
      }
      this.predicateCache.delete(cacheKey);
    }

    return {
      outcome: 'evaluated',
      results: [finalCommit, finalDiff, ...commandResults].map(withBoundedDetail),
    };
  }

  /**
   * Marks every journalled job that is still running (or unreachable inside its deadline plus grace) as
   * pending. The pass reads every job's status in ONE batched call; only a batch-detected RUNNING job
   * within its deadline is held without a per-job poll. Any other state — finished, timed out, died, past
   * deadline, missing from the batch, or a failed batch — falls through to the per-job `poll`, which
   * alone verifies the MAC, kills and marks a timeout and reads the tails.
   */
  private async holdWhileKnownJobsRun(detached: DetachedGateContext, skipFinished: boolean): Promise<void> {
    const batch = await this.batchStatusesFor(detached);
    for (const known of detached.known.values()) {
      const status = batch.ok ? batch.statuses.get(known.jobRef) : undefined;
      // GATESEQ: the ended supervisor, and a command it never started, are nothing to wait for.
      if (detached.sequence !== undefined && (known === detached.sequence || (batch.ok && status === undefined))) {
        continue;
      }
      if (
        batch.ok &&
        status !== undefined &&
        status.state === 'RUNNING' &&
        this.nowMs() <= status.deadlineSec * 1000
      ) {
        detached.running.push(known);
        continue;
      }
      // The first hold of a pass (before any command is evaluated) has nothing to learn from a job the
      // batch reports FINISHED: it cannot be waiting. The second hold keeps polling it, so a transport
      // failure after the batch read still leaves the gate pending.
      if (skipFinished && batch.ok && status?.state === 'FINISHED') {
        continue;
      }
      const polled = await this.pollKnownOnce(detached, known);
      const waiting =
        polled.state === 'running' ||
        (polled.state === 'unreachable' && this.nowMs() <= Date.parse(known.deadlineIso) + UNREACHABLE_GRACE_MS);
      if (waiting) {
        detached.running.push(known);
      }
    }
  }

  /**
   * GATESEQ: whether this run's supervisor still runs; then it, and the command it is at, are reported running. A
   * supervisor that ended for any reason (all passed, one failed, killed, host rebooted), or that never started, is
   * not running: the commands are then read one by one and any that never ran is started on its own, in order. An
   * unreadable host is waited for until the deadline plus a grace. No answer here is ever a result.
   */
  private async sequenceStillRuns(detached: DetachedGateContext): Promise<boolean> {
    const sequence = detached.sequence;
    if (sequence === undefined) {
      return false;
    }
    const batch = await this.batchStatusesFor(detached);
    const status = batch.ok ? batch.statuses.get(sequence.jobRef) : undefined;
    let runs: boolean;
    if (batch.ok && status === undefined) {
      runs = false;
    } else if (status?.state === 'DIED') {
      runs = this.nowMs() < status.startSec * 1000 + SEQUENCE_START_GRACE_MS;
    } else if (status?.state === 'RUNNING' && this.nowMs() <= status.deadlineSec * 1000) {
      runs = true;
    } else {
      const polled = await this.pollKnownOnce(detached, sequence);
      runs =
        polled.state === 'running' ||
        (polled.state === 'unreachable' && this.nowMs() <= Date.parse(sequence.deadlineIso) + UNREACHABLE_GRACE_MS);
    }
    if (runs) {
      detached.running.push(sequence);
      for (const known of detached.known.values()) {
        if (known !== sequence && batch.ok && batch.statuses.get(known.jobRef)?.state === 'RUNNING') {
          detached.running.push(known);
        }
      }
    }
    return runs;
  }

  /** One per-job `read` poll of a journalled job, answered from the pass's memo when this pass already polled it. Never throws. */
  private async pollKnownOnce(detached: DetachedGateContext, known: GateJobRecord): Promise<DetachedPollResult> {
    const earlier = detached.polledThisPass.get(known.jobRef);
    if (earlier !== undefined) {
      return earlier;
    }
    const polled = await detached.jobs.poll({
      jobRef: known.jobRef,
      key: known.key,
      mode: 'read',
      timeoutMs: this.commandTimeoutMs,
      argv: [],
      maxOutputBytes: this.maxOutputBytes,
    });
    detached.polledThisPass.set(known.jobRef, polled);
    return polled;
  }

  /**
   * The pass's shared batched status read: at most one `readStatuses` run per evaluation, whatever the
   * number of journalled jobs or concurrent command predicates. Never throws.
   */
  private batchStatusesFor(detached: DetachedGateContext): Promise<BatchJobStatusResult> {
    if (detached.batchStatuses === undefined) {
      detached.batchStatuses = inGatePollSource('batched-status', () => detached.jobs.readStatuses([detached.keyHash]));
    }
    return detached.batchStatuses;
  }

  /** The detached-job context of one evaluation, or undefined when the request or the adapter did not opt in. */
  private detachedContextFor(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    budget: GateSlotBudget,
  ): DetachedGateContext | undefined {
    if (!this.detachedGateJobs) {
      return undefined;
    }
    const jobKey = readJobKey(request);
    if (jobKey === undefined) {
      return undefined;
    }
    const known = readKnownJobs(request);
    const recordJobField = ownDataProperty(request, 'recordJob');
    const recordJob =
      recordJobField.present && typeof recordJobField.value === 'function'
        ? (recordJobField.value as (job: GateJobRecord) => Promise<void>)
        : undefined;
    const keyHash = gateJobKeyHash(jobKey);
    const sequence = known.get(sequenceSupervisorRef(keyHash));
    if (sequence !== undefined) {
      for (let index = 0; index < request.spec.commands.length; index += 1) {
        const jobRef = keyHash + '-c' + String(index);
        known.set(jobRef, sequenceCommandRecord(sequence, jobRef));
      }
    }
    const runner = request.runner;
    const host =
      typeof runner?.host === 'string' && runner.host.length > 0
        ? runner.host
        : typeof runner?.hostName === 'string' && runner.hostName.length > 0
          ? runner.hostName
          : 'local';
    return {
      jobs: new DetachedGateJobs(executor, this.detachedGateJobOptions),
      keyHash,
      runId: createHash('sha256').update('gate-run:' + jobKey).digest('hex'),
      host,
      known,
      ...(sequence === undefined ? {} : { sequence }),
      ...(recordJob === undefined ? {} : { recordJob }),
      running: [],
      queued: false,
      active: 0,
      capacity: budget.capacity,
      polledThisPass: new Map(),
      passDeadlineMs: this.nowMs() + this.gatePassBudgetMs,
      settleStarts: 0,
    };
  }

  /** A changed `.git` folder can fail the commit predicate too, and then no command is read: read (never start) the ended jobs. */
  private async readKnownFolderChanges(
    detached: DetachedGateContext,
    request: EvaluateGatePredicatesRequest,
    gateSlot: GateSlotConfiguration | undefined,
    results: GatePredicateResult[],
  ): Promise<void> {
    for (const { index, declared } of this.entriesFor(request, gateSlot, detached)) {
      const known = detached.known.get(detached.keyHash + '-' + retryRole(index, this.currentAttempt(detached, index)));
      const polled = known === undefined ? null : await this.pollKnownOnce(detached, known);
      const change = polled?.state === 'done' && isUsableRun(polled.run) ? gitFolderChange(polled.run, gateSlot, request.worktreePath) : null;
      if (polled?.state === 'done' && change !== null) {
        results[declared] = gitFolderChangedResult(results[declared]!.name, change, polled.elapsedMs ?? 0);
      }
    }
  }

  /**
   * GATESETTLE: after a start answered `running`, sleep and read the job in turn (`SETTLE_SLEEP_STEPS_MS`) until a
   * read answers `done` (the poll has verified the MAC) or the window ends. Any other answer or a throw means "not
   * finished yet"; at the end of the window, or when a read outlasts the reserve, null lets the start's `running`
   * answer stand. The window is clamped to the call's remaining budget minus the reserve, and the time the reads
   * take counts in it; each read is raced against a real timer of at most the reserve. An unfinished settle stops
   * every further settle of this call. Calls `jobs.poll` directly: it never touches `polledThisPass`, which
   * holds known jobs only.
   */
  private async settleRead(
    detached: DetachedGateContext,
    request: DetachedPollRequest,
  ): Promise<DetachedPollResult | null> {
    if (this.gateSettleMs === 0 || detached.settleStarts >= MAX_SETTLE_STARTS_PER_PASS) {
      return null;
    }
    const startedMs = this.nowMs();
    const windowMs = Math.min(this.gateSettleMs, detached.passDeadlineMs - startedMs - SETTLE_READ_RESERVE_MS);
    if (!(windowMs >= MIN_SETTLE_SLEEP_MS)) {
      return null;
    }
    detached.settleStarts += 1;
    const stop = (): null => {
      detached.settleStarts = MAX_SETTLE_STARTS_PER_PASS;
      return null;
    };
    let sleptMs = 0;
    for (let turn = 0; ; turn += 1) {
      // The sleeps are summed as well, so a clock that stands still or steps back cannot lengthen the window.
      const leftMs = windowMs - Math.max(sleptMs, this.nowMs() - startedMs);
      if (!(leftMs >= MIN_SETTLE_SLEEP_MS)) {
        return stop();
      }
      const stepMs = SETTLE_SLEEP_STEPS_MS[Math.min(turn, SETTLE_SLEEP_STEPS_MS.length - 1)]!;
      // A rest too short for a sleep of its own is added to this one.
      const sleepMs = leftMs - stepMs < MIN_SETTLE_SLEEP_MS ? leftMs : stepMs;
      sleptMs += sleepMs;
      // The sleep itself is raced against the time left, so a sleep that never resolves cannot hang the call.
      let slept: true | null;
      try {
        slept = await withinMs(
          this.gateSleep(sleepMs).then(() => true as const),
          detached.passDeadlineMs - this.nowMs(),
        );
      } catch {
        return null;
      }
      if (slept === null || this.nowMs() >= detached.passDeadlineMs) {
        return stop();
      }
      let answer: DetachedPollResult | null;
      try {
        answer = await withinMs(
          detached.jobs.poll({ ...request, mode: 'read' }),
          Math.min(SETTLE_READ_RESERVE_MS, detached.passDeadlineMs - this.nowMs()),
        );
      } catch {
        continue;
      }
      // A read that completes after the deadline is never accepted.
      if (answer === null || this.nowMs() > detached.passDeadlineMs) {
        return stop();
      }
      if (answer.state === 'done') {
        return answer;
      }
    }
  }

  /**
   * One command run, either synchronously through the executor or (ASYNC-GATE)
   * as a detached host job that is started once and polled thereafter.
   * `JOB_PENDING` means the job still runs, or waits for a start slot; the
   * job is recorded in the context and the caller decides nothing yet.
   */
  private async runMaybeDetached(
    executor: CommandExecutorPort,
    detached: DetachedGateContext | undefined,
    role: string,
    worktreePath: string,
    argv: readonly string[],
    options: { readonly timeoutMs: number; readonly maxBufferBytes: number },
  ): Promise<{ readonly run: CommandRunResult; readonly elapsedMs: number | null } | typeof JOB_PENDING> {
    if (detached === undefined) {
      return {
        run: await executor.run(argv, { cwd: worktreePath, ...options }),
        elapsedMs: null,
      };
    }
    const jobRef = detached.keyHash + '-' + role;
    const known = detached.known.get(jobRef);
    if (known === undefined && detached.active >= detached.capacity) {
      // The host's slot budget bounds how many of this gate's jobs run at once.
      detached.queued = true;
      return JOB_PENDING;
    }
    // ASYNC-GATE: one batched status read serves every journalled job of this pass. A batch-detected
    // RUNNING job within its deadline is held without a per-job poll (and reserves one start slot);
    // any other state — finished, timed out, died, past deadline, missing from the batch, or a failed
    // batch — falls through to the per-job `poll`, which alone verifies the MAC, kills and marks a
    // timeout and reads the tails.
    if (known !== undefined) {
      const batch = await this.batchStatusesFor(detached);
      const status = batch.ok ? batch.statuses.get(jobRef) : undefined;
      if (batch.ok && status?.state === 'RUNNING' && this.nowMs() <= status.deadlineSec * 1000) {
        detached.active += 1;
        detached.running.push(known);
        return JOB_PENDING;
      }
    }
    // GATESEQ: once the supervisor is gone, a command of its list is asked for with an idempotent start: a directory of
    // this run is only read, and a command that never ran is started now, under the key its record already has.
    const inSequence = known !== undefined && detached.sequence !== undefined && /^c\d{1,2}$/.test(role);
    const key = known?.key ?? randomBytes(32).toString('hex');
    // The record (with its key) is journalled BEFORE the job starts: if that fails the job is never started,
    // so no finished result can exist whose key was lost, and the next call starts it afresh.
    let prepared: GateJobRecord | undefined;
    if (known === undefined && detached.recordJob !== undefined) {
      const preparedMs = this.nowMs();
      prepared = {
        jobRef,
        host: detached.host,
        startedAtIso: new Date(preparedMs).toISOString(),
        deadlineIso: new Date(preparedMs + options.timeoutMs).toISOString(),
        key,
      };
      try {
        await detached.recordJob(prepared);
      } catch {
        detached.queued = true;
        return JOB_PENDING;
      }
    }
    detached.active += 1;
    const startRequest: DetachedPollRequest = {
      jobRef,
      key,
      mode: 'start',
      runId: detached.runId,
      timeoutMs: options.timeoutMs,
      argv,
      maxOutputBytes: options.maxBufferBytes,
      ...(known === undefined ? { verbStart: { worktree: worktreePath, command: role } } : {}),
    };
    let polled = known !== undefined && !inSequence
      ? await this.pollKnownOnce(detached, known)
      : await detached.jobs.poll(startRequest);
    // GATESETTLE: only a job started by this call settles (a known job outside a sequence never does), and never the install.
    // The settle holds this gate-slot budget turn for at most `gateSettleMs` plus the bounded read; a long
    // command costs at most one settle wait, at its start.
    if (polled.state === 'running' && (known === undefined || inSequence) && role !== 'install') {
      const settled = await this.settleRead(detached, startRequest);
      if (settled !== null && settled.state === 'done') {
        polled = settled;
      }
    }
    if (polled.state === 'running') {
      detached.running.push(
        known ?? prepared ?? {
          jobRef,
          host: detached.host,
          startedAtIso: new Date(polled.startedAtMs).toISOString(),
          deadlineIso: new Date(polled.deadlineMs).toISOString(),
          key,
        },
      );
      return JOB_PENDING;
    }
    detached.active -= 1;
    if (polled.state === 'done') {
      return { run: polled.run, elapsedMs: polled.elapsedMs };
    }
    // Transport failure. The remote start may have happened with its answer lost, so a failed first poll is
    // never a result: the job is reported pending under a synthesized record (deadline from now), and the next
    // call reads it (the start is idempotent). If nothing was started, that read finds no record: lost, unknown.
    if (known === undefined) {
      const startedMs = this.nowMs();
      detached.active += 1;
      detached.running.push(prepared ?? {
        jobRef,
        host: detached.host,
        startedAtIso: new Date(startedMs).toISOString(),
        deadlineIso: new Date(startedMs + options.timeoutMs).toISOString(),
        key,
      });
      return JOB_PENDING;
    }
    // A known job on an unreachable host is waited for until its deadline plus a grace, then it counts as lost.
    if (this.nowMs() <= Date.parse(known.deadlineIso) + UNREACHABLE_GRACE_MS) {
      detached.active += 1;
      detached.running.push(known);
      return JOB_PENDING;
    }
    return {
      run: { exitCode: null, signal: null, stdout: '', stderr: '', error: 'gate job host unreachable past its deadline', errorCode: 'spawn-error' },
      elapsedMs: null,
    };
  }

  /** The jobs of a gate's commands: on a large host, this platform's full test command as groups side by side. */
  private entriesFor(
    request: EvaluateGatePredicatesRequest,
    gateSlot: GateSlotConfiguration | undefined,
    detached: DetachedGateContext | undefined,
  ): readonly GateEntry[] {
    const maySplit = detached !== undefined && request.platformRepository === true && isLargeHost(gateSlot);
    return gateEntries(request.spec.commands, isStaticGateCommand, maySplit, (index) =>
      detached?.known.has(detached.keyHash + '-c' + String(index)) === true,
    );
  }

  /** The commands' results in declared order: sequential with one slot (first non-pass skips the rest); otherwise concurrent, static commands first. */
  private async runCommands(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    gateReason: 'commit' | 'diff-check' | null,
    gateSlot: GateSlotConfiguration | undefined,
    budget: GateSlotBudget,
    contextOnce: () => Promise<ReceiptContext | null>,
    environmentReady: () => Promise<EnvironmentReadiness>,
    ciRunState: CiGateRunState,
    taskCacheOnce: () => Promise<GateTaskCacheDecision>,
  ): Promise<GatePredicateResult[]> {
    const commands = request.spec.commands;
    // Unit GATE1: the ordered CI-parity command set runs sequentially in its
    // declared order whatever the slot budget is — `yarn build` completes
    // before typecheck, lint, lint:arch, sync:check, test, test:bin and
    // test:e2e start, because those commands race on the shared generated
    // outputs (`dist/**`, `.next/**`, `.output/**`, `.nitro/**`) that CI runs
    // as ordered steps. In the second phase only the suites that just
    // read them run at the same time, after `yarn test`.
    const sequential = budget.capacity === 1 || gateCommandsKeepOrder(commands);
    const runOne = async (
      command: GateCommand,
      index: number,
    ): Promise<GatePredicateResult> => {
      const result = await this.predicateForCommand(
        executor,
        request,
        command,
        index,
        gateSlot,
        budget,
        contextOnce,
        environmentReady,
        ciRunState,
        taskCacheOnce,
      );
      // The combined 15-minute `yarn build` + `test:e2e` budget needs what the
      // build actually spent in this gate run. Putting stored output back is no build: its time, mostly the
      // wait for a slot, must not shorten the e2e suite.
      if (invokesPackageScript(command.argv, 'build') && !restoresBuildOutput(command)) {
        ciRunState.buildDurationMs = result.durationMs;
      }
      return result;
    };
    if (!sequential) {
      if (gateReason !== null) {
        return commands.map((command, index) => skipped(commandName(command, index), 'command', gateReason));
      }
      // Static commands start at once, then the rest once every static one passed; the budget decides how
      // many really run. Each predicateForCommand call settles on its own and never throws, so one
      // command's failure or timeout cannot cancel or relabel another's result within its phase.
      const entries = this.entriesFor(request, gateSlot, ciRunState.detached);
      const results = new Map<number, GatePredicateResult>();
      // One result per declared command: the parts of a split command become one.
      const declaredResults = (): GatePredicateResult[] =>
        commands.map((command, declared) => {
          const own = entries.filter((entry) => entry.declared === declared).map(({ index }) => results.get(index)!);
          return own.length === 1 ? own[0]! : mergedTestResult(commandName(command, declared), own);
        });
      const runAll = async (selected: readonly GateEntry[]): Promise<void> => {
        await Promise.all(
          selected.map(async ({ command, index }) => {
            results.set(index, await runOne(command, index));
          }),
        );
      };
      const staticEntries = entries.filter((entry) => entry.isStatic);
      const testEntries = entries.filter((entry) => !entry.isStatic);
      await runAll(staticEntries);
      if (staticEntries.every(({ index }) => !blocksLaterCommands(results.get(index)!))) {
        await runAll(testEntries);
        return declaredResults();
      }
      // A job journalled by an earlier call is already started: it is still read (never started anew), so a
      // gate with a running job stays pending.
      const detached = ciRunState.detached;
      const started = testEntries.filter(({ index }) => detached?.known.has(detached.keyHash + '-c' + String(index)));
      for (const { command, index } of testEntries) {
        results.set(index, skipped(commandName(command, index), 'command', 'earlier-command'));
      }
      await runAll(started);
      return declaredResults();
    }
    if (
      gateReason === null &&
      ciRunState.detached !== undefined &&
      (await this.startSequence(executor, request, gateSlot, budget, contextOnce, environmentReady, ciRunState.detached, taskCacheOnce))
    ) {
      return commands.map((command, index) => unknownResult(commandName(command, index), 'command', 'gate job still running', 0));
    }
    // One slot, or the ordered CI-parity set: the sequential gate of old. The
    // first non-pass stops the run and every later command is reported skipped
    // and never executed. A command that does not apply to the change decides
    // nothing, so the run goes on with the next command.
    const results: GatePredicateResult[] = [];
    for (const [index, command] of commands.entries()) {
      const blocked = gateReason !== null || results.some((result) => blocksLaterCommands(result));
      results.push(
        blocked
          ? skipped(commandName(command, index), 'command', gateReason ?? 'earlier-command')
          : await runOne(command, index),
      );
    }
    return results;
  }

  /**
   * GATESEQ: hands the ordered commands that need a run to the host as one sequence. True when it was handed over (or
   * its record could not be journalled) and the gate is pending; false when the commands go one by one, as without a
   * sequence: switched off, a job of this run already exists, fewer than two commands need a run, the environment is
   * not ready, or the host starts jobs through its agent. A command with a reusable receipt is left out, and the list
   * ends before the e2e command, whose limit depends on the measured build time. A refused or lost start needs no
   * handling here: the next call finds no supervisor and runs the commands one by one.
   */
  private async startSequence(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    gateSlot: GateSlotConfiguration | undefined,
    budget: GateSlotBudget,
    contextOnce: () => Promise<ReceiptContext | null>,
    environmentReady: () => Promise<EnvironmentReadiness>,
    detached: DetachedGateContext,
    taskCacheOnce: () => Promise<GateTaskCacheDecision>,
  ): Promise<boolean> {
    if (
      !this.gateSequence ||
      detached.recordJob === undefined ||
      [...detached.known.keys()].some((jobRef) => !jobRef.endsWith('-install')) ||
      hostVerbsOf(executor)?.mode === 'on'
    ) {
      return false;
    }
    const wanted: { readonly command: GateCommand; readonly index: number }[] = [];
    for (const [index, command] of request.spec.commands.entries()) {
      if (invokesPackageScript(command.argv, 'test:e2e')) {
        break;
      }
      const key = await this.reusableReceiptKey(command, commandName(command, index), contextOnce);
      if (this.receiptReuse === undefined || key === null || (await this.findReceipt(this.receiptReuse, key, command)) === null) {
        wanted.push({ command, index });
      }
    }
    if (wanted.length < 2) {
      return false;
    }
    const environment = await environmentReady();
    if ('pending' in environment || !environment.ready) {
      return false;
    }
    // The sequence and the single commands use the same decision of this
    // evaluation, so the probe runs at most once.
    const taskCache = await taskCacheOnce();
    const timeoutSeconds = Math.ceil(this.commandTimeoutMs / 1000);
    const nowMs = this.nowMs();
    const sequence: GateJobRecord = {
      jobRef: sequenceSupervisorRef(detached.keyHash),
      host: detached.host,
      startedAtIso: new Date(nowMs).toISOString(),
      deadlineIso: new Date(nowMs + (wanted.length * timeoutSeconds + SEQUENCE_DEADLINE_SLACK_SECONDS) * 1000).toISOString(),
      key: randomBytes(32).toString('hex'),
    };
    try {
      await detached.recordJob(sequence);
    } catch {
      detached.queued = true;
      return true;
    }
    const commands = wanted.map(({ command, index }) => {
      const { jobRef, key } = sequenceCommandRecord(sequence, detached.keyHash + '-c' + String(index));
      return { ref: jobRef, timeoutSeconds, argv: this.hostArgv(request.worktreePath, command, gateSlot, request.baseCommit, taskCache), key };
    });
    await budget.run(() =>
      detached.jobs.startSequence({
        keyHash: detached.keyHash,
        runId: detached.runId,
        headSha: request.candidateHeadSha,
        worktree: request.worktreePath,
        commands,
      }),
    );
    detached.running.push(sequence);
    return true;
  }

  /** The tree hash, toolchain versions and declared environment digest, or null when reuse is not wired. Never throws. */
  private async readReceiptContext(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    budget: GateSlotBudget,
    hostKey: string,
  ): Promise<ReceiptContext | null> {
    const wiring = this.receiptReuse;
    if (wiring === undefined) {
      return null;
    }
    const read = await budget.run(async () => {
      // In-gate-poll source timing for receipt-reads, wrapping the callback body.
      return inGatePollSource('receipt-reads', async () => {
        if (
          wiring.toolchainVersions === readGateToolchainVersions &&
          wiring.declaredEnvironmentDigest === readGateDeclaredEnvironmentDigest
        ) {
          // PF1: the stock readers are served by one batched round per worktree and one per host on a cache miss.
          return readGateReceiptInputsBatched(
            executor,
            request.worktreePath,
            request.candidateHeadSha,
            hostKey,
            this.probeCache,
            this.nowMs,
          );
        }
        const tree = await this.runGit(executor, request.worktreePath, [
          'rev-parse',
          '--verify',
          '--quiet',
          request.candidateHeadSha + '^{tree}',
        ]);
        const treeHash = gitFailed(tree) || tree.exitCode !== 0 ? undefined : tree.stdout.trim();
        const toolchainVersions = await wiring.toolchainVersions(executor, request.worktreePath);
        const declaredEnvironmentDigest = await wiring.declaredEnvironmentDigest(executor, request.worktreePath);
        return { treeHash, toolchainVersions, declaredEnvironmentDigest };
      });
    });
    return read.ok ? read.value : null;
  }

  /** One command's outcome: a reused receipt, a run, or `unknown`. Never throws. */
  private async predicateForCommand(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    command: GateCommand,
    index: number,
    gateSlot: GateSlotConfiguration | undefined,
    budget: GateSlotBudget,
    contextOnce: () => Promise<ReceiptContext | null>,
    environmentReady: () => Promise<EnvironmentReadiness>,
    ciRunState: CiGateRunState,
    taskCacheOnce: () => Promise<GateTaskCacheDecision>,
  ): Promise<GatePredicateResult> {
    const name = commandName(command, index);
    const started = this.nowMs();
    try {
      const execute = async (): Promise<GatePredicateResult> => {
        // Receipt reuse and another lane's in-flight pass both missed. The
        // environment check (already memoized for this gate run) runs here,
        // so a cached passing receipt never installs. When the worktree cannot
        // be made ready, the command does not run.
        const environment = await environmentReady();
        if ('pending' in environment) {
          return {
            name,
            kind: 'command',
            verdict: 'unknown',
            exitCode: null,
            durationMs: this.nowMs() - started,
            detail: 'gate job still running',
          };
        }
        if (!environment.ready && environment.gitFolderChange !== undefined) {
          return gitFolderChangedResult(name, environment.gitFolderChange, environment.durationMs);
        }
        if (!environment.ready) {
          return environmentNotInstalledResult(
            name,
            environment.exitCode,
            environment.durationMs,
            environment.outputTail,
            environment.refusal,
          );
        }
        // The task cache of this evaluation is decided once, before the first
        // command starts: the probe never runs while a gate slot is held.
        const taskCache = await taskCacheOnce();
        const run = await budget.run(() =>
          this.runCommand(executor, request.worktreePath, command, index, gateSlot, ciRunState, request.baseCommit, request.candidateHeadSha, request.platformRepository === true, taskCache),
        );
        return run.ok
          ? withTaskCacheDetail(run.value, command.argv, taskCache)
          : unknownResult(name, 'command', 'command did not complete', this.nowMs() - started);
      };
      const wiring = this.receiptReuse;
      const key = await this.reusableReceiptKey(command, name, contextOnce);
      if (wiring === undefined || key === null) {
        return await execute();
      }
      const found = await this.findReceipt(wiring, key, command);
      if (found !== null) {
        return { ...found, name, kind: 'command' };
      }
      const flightId = JSON.stringify(key);
      const flying = this.inFlight.get(flightId);
      if (flying !== undefined) {
        const shared = await flying;
        if (shared.verdict === 'pass') {
          return { ...shared, name, kind: 'command', durationMs: 0, detail: 'reused receipt: ' + shared.detail };
        }
        // The other run did not pass (a timeout may be transient): run this one's own.
        return await execute();
      }
      const flight = (async (): Promise<GatePredicateResult> => {
        const result = await execute();
        if (result.verdict === 'pass') {
          await this.recordReceipt(wiring, key, command, result);
        }
        return result;
      })();
      this.inFlight.set(flightId, flight);
      try {
        return await flight;
      } finally {
        if (this.inFlight.get(flightId) === flight) {
          this.inFlight.delete(flightId);
        }
      }
    } catch {
      return unknownResult(name, 'command', 'command did not complete', this.nowMs() - started);
    }
  }

  /** The receipt key of a command whose receipt may be reused; null when reuse is not wired or the command must run. */
  private async reusableReceiptKey(
    command: GateCommand,
    name: string,
    contextOnce: () => Promise<ReceiptContext | null>,
  ): Promise<GateReceiptKey | null> {
    // Unit GATE1: a command with CI-declared environment or the e2e
    // prerequisite and budget checks always runs; a reused receipt would
    // return before `runCommand` applies them.
    // A command that names a test file always runs too: its own output decides
    // whether a test ran, and a reused pass from another run would hide a file
    // that matches no test.
    const mustRun =
      restoresBuildOutput(command) ||
      ciEnvPrefix(command, undefined).length > 0 ||
      isBaseScopedGateCommand(command.argv) ||
      namedTestFiles(command.argv).length > 0;
    return this.receiptReuse === undefined || mustRun ? null : this.receiptKeyFor(command, name, contextOnce);
  }

  /** The command's receipt key, or null when any component is unreadable (a miss: the command just runs). */
  private async receiptKeyFor(
    command: GateCommand,
    name: string,
    contextOnce: () => Promise<ReceiptContext | null>,
  ): Promise<GateReceiptKey | null> {
    try {
      const context = await contextOnce();
      if (context === null) {
        return null;
      }
      const built = buildGateReceiptKey({
        predicateId: name,
        treeHash: context.treeHash,
        predicateDefinitionDigest: createHash('sha256')
          .update(JSON.stringify({ argv: command.argv, coverage: command.coverage ?? null }))
          .digest('hex'),
        toolchainVersions: context.toolchainVersions,
        declaredEnvironmentDigest: context.declaredEnvironmentDigest,
      });
      return built.ok ? built.key : null;
    } catch {
      return null;
    }
  }

  /**
   * A recorded passing receipt for the key, as a result, or null (a miss: the command runs). The store keeps
   * only a verdict and a reference, so a command that declares coverage is never reused (its coverage could
   * not be shown), and a recorded fail is never reused (a flake is not replayed).
   */
  private async findReceipt(
    wiring: GateReceiptReuseWiring,
    key: GateReceiptKey,
    command: GateCommand,
  ): Promise<GatePredicateResult | null> {
    if (command.coverage !== undefined) {
      return null;
    }
    try {
      const found = await wiring.port.findGateReceipt(key);
      if (found.outcome !== 'hit' || found.verdict !== 'pass') {
        return null;
      }
      return {
        name: '',
        kind: 'command',
        verdict: 'pass',
        exitCode: 0,
        durationMs: 0,
        detail: 'reused receipt: ' + boundedDetail(found.receiptRef),
      };
    } catch {
      return null;
    }
  }

  /** A failure to record never changes the result: the next gate just runs the command again. */
  private async recordReceipt(
    wiring: GateReceiptReuseWiring,
    key: GateReceiptKey,
    command: GateCommand,
    result: GatePredicateResult,
  ): Promise<void> {
    if (command.coverage !== undefined || result.verdict !== 'pass' || result.exitCode !== 0) {
      return;
    }
    try {
      await wiring.port.recordGateReceipt({
        key,
        verdict: 'pass',
        receiptRef: 'gate-pass:' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32),
      });
    } catch {
      // Unrecorded is a miss next time, never a failure now.
    }
  }

  private async runGit(
    executor: CommandExecutorPort,
    worktreePath: string,
    argv: readonly string[],
  ): Promise<CommandRunResult> {
    return executor.run(
      ['env', ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', worktreePath, ...CLONE_GIT_CONFIG_PINS, ...argv],
      { cwd: worktreePath, timeoutMs: GIT_TIMEOUT_MS },
    );
  }

  /**
   * Unit GATE1: whether the worktree host can run the e2e fixture at all —
   * `sshd` and `nc` must both be on PATH, as CI's e2e job installs them.
   * Probed through the host executor; any failure, throw or unusable probe
   * reads as missing, so the e2e command fails closed.
   */
  private async probeE2ePrerequisites(
    executor: CommandExecutorPort,
    worktreePath: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly exitCode: number | null }> {
    try {
      const probe = await executor.run(E2E_PREREQUISITES_PROBE_ARGV, {
        cwd: worktreePath,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      if (isUsableRun(probe) && probe.error === undefined && probe.exitCode === 0) {
        return { ok: true };
      }
      return { ok: false, exitCode: isUsableRun(probe) ? probe.exitCode : null };
    } catch {
      return { ok: false, exitCode: null };
    }
  }

  /**
   * Whether `<worktreePath>/node_modules/.yarn-state.yml` exists, checked
   * through the host executor (never a local `fs` read: the worktree lives on
   * the recorded host). Any failure — non-zero exit, executor error, throw —
   * reads as absent.
   */
  private async stateFilePresent(executor: CommandExecutorPort, worktreePath: string): Promise<boolean> {
    try {
      const probe = await executor.run(['test', '-f', join(worktreePath, YARN_STATE_FILE)], {
        cwd: worktreePath,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      return isUsableRun(probe) && probe.error === undefined && probe.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * TP5A1: whether the worktree's generated Next.js types are absent:
   * `apps/web/tsconfig.json` exists (a web app worktree at all) and
   * `apps/web/.next/types` does not exist (the generated artifacts were never
   * produced). Host-side state only, probed through the host executor; any
   * error, throw, non-zero exit or unusable probe reads as "not absent"
   * (failing closed, so a failing typecheck stays the command's own verdict).
   */
  private async nextTypesAbsent(executor: CommandExecutorPort, worktreePath: string): Promise<boolean> {
    try {
      const probe = await executor.run(
        [
          'test',
          '-f',
          join(worktreePath, 'apps', 'web', 'tsconfig.json'),
          '-a',
          '!',
          '-d',
          join(worktreePath, 'apps', 'web', '.next', 'types'),
        ],
        { cwd: worktreePath, timeoutMs: PROBE_TIMEOUT_MS },
      );
      return isUsableRun(probe) && probe.error === undefined && probe.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Whether the worktree is a yarn project: `package.json` and `yarn.lock` both
   * exist, probed with one `test` through the host executor. Any failure reads
   * as not a yarn project, which leaves the gate behaving as before CB1.
   */
  private async isYarnProject(executor: CommandExecutorPort, worktreePath: string): Promise<boolean> {
    try {
      const probe = await executor.run(
        ['test', '-f', join(worktreePath, 'package.json'), '-a', '-f', join(worktreePath, 'yarn.lock')],
        { cwd: worktreePath, timeoutMs: PROBE_TIMEOUT_MS },
      );
      return isUsableRun(probe) && probe.error === undefined && probe.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * The memoized environment check of ONE gate run: probe the dependency
   * state file once; when it is absent, run at most one bounded
   * `yarn install --immutable` through the same executor and gate-slot
   * wrapper as the commands, then probe again. Ready when the state file is
   * (or becomes) present; otherwise not ready, with the install's exit code
   * and duration. Packages that are links out of the worktree do not count as
   * installed: they are removed, without following a link, before that one
   * install. When they cannot be removed safely, nothing is installed.
   * The returned closure is per `evaluateGatePredicates` call
   * and never shared across gate runs.
   */
  private environmentInstaller(
    executor: CommandExecutorPort,
    worktreePath: string,
    gateSlot: GateSlotConfiguration | undefined,
    budget: GateSlotBudget,
    detached?: DetachedGateContext,
  ): () => Promise<EnvironmentReadiness> {
    let flight: Promise<EnvironmentReadiness> | null = null;
    return () => {
      flight ??= this.ensureEnvironment(executor, worktreePath, gateSlot, budget, detached);
      return flight;
    };
  }

  private async ensureEnvironment(
    executor: CommandExecutorPort,
    worktreePath: string,
    gateSlot: GateSlotConfiguration | undefined,
    budget: GateSlotBudget,
    detached?: DetachedGateContext,
  ): Promise<EnvironmentReadiness> {
    const statePresent = await this.stateFilePresent(executor, worktreePath);
    const host: HostRead = async (argv, options) => succeededOutput(await executor.run(argv, options));
    const links = await readPackageLinks(host, worktreePath);
    if (statePresent && links !== 'outside') {
      return { ready: true };
    }
    // Only a yarn project can need an install: a worktree without a
    // package.json AND a yarn.lock is gated exactly as before CB1 (no install
    // attempted, no environment verdict).
    if (!(await this.isYarnProject(executor, worktreePath))) {
      return { ready: true };
    }
    const started = this.nowMs();
    // An install that this gate run already started is never pulled away from under itself.
    const installStarted = detached?.known.has(detached.keyHash + '-install') === true;
    const trackedFiles = async (pathspecs: readonly string[]): Promise<string | null> =>
      succeededOutput(await this.runGit(executor, worktreePath, ['ls-files', '-z', '--', ...pathspecs]));
    if (links === 'outside' && !installStarted) {
      const removal = await removeLinkedPackages(host, worktreePath, trackedFiles);
      if (removal === 'unanswered') {
        return { ready: false, exitCode: null, durationMs: this.nowMs() - started };
      }
      if (removal !== 'removed') {
        return unrepairable(removal, this.nowMs() - started);
      }
    }
    let installExitCode: number | null = null;
    let installRun: unknown;
    try {
      const waitSeconds = Math.max(
        1,
        Math.min(
          GATE_SLOT_MAX_WAIT_SECONDS,
          Math.floor(this.commandTimeoutMs / GATE_SLOT_WAIT_DIVISOR_MS),
        ),
      );
      // The install takes one of the host's gate slots when one is declared,
      // exactly like the commands it unblocks. A failed install keeps a
      // bounded, secret-screened tail so a later persistent failure can
      // archive it; a pass discards it.
      const install = await budget.run(() =>
        this.runMaybeDetached(
          executor,
          detached,
          'install',
          worktreePath,
          worktreeCommandArgv(worktreePath, gateSlot, [], YARN_INSTALL_ARGV, waitSeconds),
          { timeoutMs: this.commandTimeoutMs, maxBufferBytes: this.maxOutputBytes },
        ),
      );
      if (install.ok && install.value === JOB_PENDING) {
        return { ready: false, pending: true };
      }
      if (install.ok && install.value !== JOB_PENDING) {
        const ran: unknown = install.value.run;
        installRun = ran;
        if (isUsableRun(ran) && ran.error === undefined && ran.exitCode !== null) {
          installExitCode = ran.exitCode;
          const change = gitFolderChange(ran, gateSlot, worktreePath);
          if (change !== null) {
            return { ready: false, exitCode: installExitCode, durationMs: this.nowMs() - started, gitFolderChange: change };
          }
        }
      }
    } catch {
      installExitCode = null;
      installRun = undefined;
    }
    const outputTail = boundedInstallOutputTail(installRun);
    const installed =
      installExitCode === 0 && (await this.stateFilePresent(executor, worktreePath));
    if (installed && links === 'outside' && (await readPackageLinks(host, worktreePath)) === 'outside') {
      return unrepairable('links-again', this.nowMs() - started);
    }
    if (installed) {
      return { ready: true };
    }
    // Exit 0 with the marker still absent is not an install-output failure
    // (the command reported success). Every other miss — non-zero exit,
    // timeout, executor error, throw, or a budget that did not complete —
    // keeps the tail when there is one.
    return {
      ready: false,
      exitCode: installExitCode,
      durationMs: this.nowMs() - started,
      ...(installExitCode !== 0 && outputTail !== undefined ? { outputTail } : {}),
    };
  }

  private async commitPredicate(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
  ): Promise<GatePredicateResult> {
    const started = this.nowMs();
    const base = request.baseCommit;
    const candidateHeadSha = request.candidateHeadSha;

    const fail = (detail: string): GatePredicateResult => ({
      name: 'commit',
      kind: 'commit',
      verdict: 'fail',
      exitCode: null,
      durationMs: this.nowMs() - started,
      detail,
    });
    const unknown = (detail: string): GatePredicateResult => ({
      name: 'commit',
      kind: 'commit',
      verdict: 'unknown',
      exitCode: null,
      durationMs: this.nowMs() - started,
      detail,
    });

    if (!COMMIT_PATTERN.test(base) || !COMMIT_PATTERN.test(candidateHeadSha)) {
      return fail('invalid base or candidate commit');
    }

    // The status below reads the files with the settings of the folder, which are the lane's when the repository is.
    if (request.laneFolder === 'own' && !(await ownRepositoryIsReadable(executor, request.worktreePath, GIT_TIMEOUT_MS))) {
      return unknown('the lane repository could not be read safely');
    }

    const revParse = await this.runGit(executor, request.worktreePath, ['rev-parse', 'HEAD']);
    if (gitFailed(revParse)) {
      return unknown('git rev-parse did not complete');
    }
    const head = revParse.stdout.trim();
    if (revParse.exitCode !== 0 || head !== candidateHeadSha) {
      return fail('HEAD is not the candidate commit');
    }

    const mergeBase = await this.runGit(executor, request.worktreePath, [
      'merge-base',
      '--is-ancestor',
      base,
      candidateHeadSha,
    ]);
    if (gitFailed(mergeBase)) {
      return unknown('git merge-base did not complete');
    }
    if (mergeBase.exitCode === 1) {
      return fail('base is not an ancestor of the candidate head');
    }
    if (mergeBase.exitCode !== 0) {
      return unknown('git merge-base did not complete');
    }

    const revList = await this.runGit(executor, request.worktreePath, [
      'rev-list',
      '--count',
      base + '..' + candidateHeadSha,
    ]);
    if (gitFailed(revList) || revList.exitCode !== 0) {
      return unknown('git rev-list did not complete');
    }
    const countText = revList.stdout.trim();
    if (!/^\d+$/.test(countText)) {
      return fail('no commit since the base');
    }
    const count = Number.parseInt(countText, 10);
    if (!Number.isSafeInteger(count) || count < 1) {
      return fail('no commit since the base');
    }

    const status = await this.runGit(executor, request.worktreePath, [
      'status',
      '--porcelain=v1',
      '--untracked-files=normal',
    ]);
    if (gitFailed(status) || status.exitCode !== 0) {
      return unknown('git status did not complete');
    }
    if (status.stdout !== '') {
      return fail('uncommitted changes in the worktree');
    }

    return {
      name: 'commit',
      kind: 'commit',
      verdict: 'pass',
      exitCode: null,
      durationMs: this.nowMs() - started,
      detail: 'head ' + candidateHeadSha + ', ' + count + ' commit(s) since the base',
    };
  }

  private diffUnknown(started: number, detail: string): GatePredicateResult {
    return {
      name: 'diff-check',
      kind: 'diff-check',
      verdict: 'unknown',
      exitCode: null,
      durationMs: this.nowMs() - started,
      detail,
    };
  }

  private async diffPredicate(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    lists: OptionalPathLists,
  ): Promise<GatePredicateResult> {
    const started = this.nowMs();
    const laneDiffCheck = this.laneDiffCheckFor(executor);
    let result: LaneDiffCheckResult;
    try {
      result = await inGatePollSource('diff-predicate', async () =>
        await inCurrentPhase('diff-check', async () =>
          await laneDiffCheck.checkLaneDiff({
            worktreePath: request.worktreePath,
            ...(request.laneFolder !== undefined ? { laneFolder: request.laneFolder } : {}),
            baseCommit: request.baseCommit,
            allowedPathPrefixes: request.allowedPathPrefixes,
            ...(lists.ownedPaths !== undefined ? { ownedPaths: lists.ownedPaths } : {}),
            ...(lists.expectedArtifacts !== undefined ? { expectedArtifacts: lists.expectedArtifacts } : {}),
          }),
        ),
      );
    } catch {
      return this.diffUnknown(started, 'diff check threw');
    }
    if (result.outcome === 'clean') {
      return {
        name: 'diff-check',
        kind: 'diff-check',
        verdict: 'pass',
        exitCode: null,
        durationMs: this.nowMs() - started,
        detail: 'clean',
      };
    }
    if (result.outcome === 'findings') {
      const joined = result.findings
        .slice(0, 10)
        .map(
          (finding) =>
            encodeDiffCheckPath(finding.path) + (finding.line === undefined ? '' : ':' + finding.line) + ' ' + finding.rule,
        )
        .join('; ');
      return {
        name: 'diff-check',
        kind: 'diff-check',
        verdict: 'fail',
        exitCode: null,
        durationMs: this.nowMs() - started,
        detail: result.findings.length + ' finding(s): ' + joined,
      };
    }
    return this.diffUnknown(started, 'diff check error: ' + result.reason);
  }

  /**
   * The task cache of this evaluation: the folder the turbo commands take
   * their results from, or the fixed reason there is none. A host without a
   * cache root has no task cache at all and no probe runs.
   */
  private async decideTaskCache(
    executor: CommandExecutorPort,
    request: EvaluateGatePredicatesRequest,
    hostSpec: RunnerForAttemptHostSpec | undefined,
    gateSlot: GateSlotConfiguration | undefined,
  ): Promise<GateTaskCacheDecision> {
    const cacheRoot = gateSlot?.cacheRoot;
    if (cacheRoot === undefined) return { kind: 'off' };
    if (!isCleanCacheRoot(cacheRoot)) return { kind: 'refused', code: 'not-clean' };
    const folderName = cacheFolderName(request.worktreePath);
    if (folderName === null) return { kind: 'refused', code: 'folder-name' };
    const keepOut = await this.readTaskCacheKeepOut();
    if (keepOut === null) return { kind: 'refused', code: 'folders-unknown' };
    // The folders the probe resolves: the worktree, the folder holding it, the
    // worktree root of the host and the keep-out list of the installation.
    const named: string[] = [request.worktreePath];
    const parent = parentFolderOf(request.worktreePath);
    if (parent !== null) named.push(parent);
    const hostRoot = hostSpec?.worktreeRoot;
    if (hostRoot !== undefined) named.push(hostRoot);
    named.push(...keepOut);
    const facts = await this.probeCacheRoot(executor, cacheRoot, named);
    if (facts === null) return { kind: 'refused', code: 'folders-unknown' };
    const refusal = cacheRootRefusal(cacheRoot, facts);
    if (refusal !== null) return { kind: 'refused', code: refusal };
    return { kind: 'accepted', cacheDir: cacheRoot + '/' + folderName };
  }

  /** The folders the composition root names, or null when they are unknown. */
  private async readTaskCacheKeepOut(): Promise<readonly string[] | null> {
    if (this.taskCacheKeepOut === undefined) return null;
    try {
      const folders = await this.taskCacheKeepOut();
      // One folder that is no text leaves the whole list unknown; the probe refuses one that is no path.
      return Array.isArray(folders) && folders.every((folder) => typeof folder === 'string') ? folders : null;
    } catch {
      return null;
    }
  }

  /** The probe of the cache root and the folders around it, read on the gate host. */
  private async probeCacheRoot(
    executor: CommandExecutorPort,
    cacheRoot: string,
    folders: readonly string[],
  ): Promise<CacheRootFacts | null> {
    try {
      const run = await executor.run(
        ['sh', '-c', GATE_TASK_CACHE_PROBE_SCRIPT, 'fleet-gate-cache-probe', cacheRoot, ...folders],
        { timeoutMs: CACHE_PROBE_TIMEOUT_MS, maxBufferBytes: CACHE_PROBE_MAX_BYTES },
      );
      if (!isUsableRun(run) || run.error !== undefined || run.exitCode !== 0) return null;
      return parseCacheProbeFacts(run.stdout, folders);
    } catch {
      return null;
    }
  }

  /** The argv one gate command runs with on its host: in the worktree, behind the gate slot, with CI's environment. */
  private hostArgv(
    worktreePath: string,
    command: GateCommand,
    gateSlot: GateSlotConfiguration | undefined,
    baseCommit: string,
    taskCache: GateTaskCacheDecision,
  ): string[] {
    // KF-30b: with a declared gate slot the command is prefixed so it takes
    // one of the host-wide flock slots through the trusted, host-installed
    // wrapper — never the worktree's own `bin/gate-slot`. The slot wait may
    // use at most a third of the command budget, capped at 600 s and never
    // below 1 s. The e2e command has a smaller budget, which its wait counts against.
    const budgetMs = invokesPackageScript(command.argv, 'test:e2e')
      ? Math.min(this.commandTimeoutMs, E2E_JOB_BUDGET_MS)
      : this.commandTimeoutMs;
    const waitSeconds = Math.max(
      1,
      Math.min(
        GATE_SLOT_MAX_WAIT_SECONDS,
        Math.floor(budgetMs / GATE_SLOT_WAIT_DIVISOR_MS),
      ),
    );
    return worktreeCommandArgv(
      worktreePath,
      gateSlot,
      // The task cache of this worktree goes directly after the gate slot
      // program and before CI's environment, so the receipt key keeps its value.
      gateTaskCachePrefix(command.argv, worktreePath, taskCache),
      [
        ...(invokesPackageScript(command.argv, 'test:bin') ? GATE_SHELL_TEST_ENV_PREFIX : ciEnvPrefix(command, gateSlot)),
        ...command.argv,
        ...baseScopedArgs(command, baseCommit),
      ],
      waitSeconds,
      isShellTestRunnerArgv(command.argv) ? command.argv[1] : undefined,
    );
  }

  /** The highest retry attempt already journalled for a command; at most GATE_SLOT_RETRY_MAX lookups. */
  private currentAttempt(detached: DetachedGateContext, index: number): number {
    let n = 0;
    while (n < GATE_SLOT_RETRY_MAX && detached.known.has(detached.keyHash + '-' + retryRole(index, n + 1))) {
      n += 1;
    }
    return n;
  }

  private async runCommand(
    executor: CommandExecutorPort,
    worktreePath: string,
    command: GateCommand,
    index: number,
    gateSlot: GateSlotConfiguration | undefined,
    ciRunState: CiGateRunState,
    baseCommit: string,
    candidateHeadSha: string,
    platformRepository: boolean,
    taskCache: GateTaskCacheDecision,
  ): Promise<GatePredicateResult> {
    let started = this.nowMs();
    const name = commandName(command, index);
    // Unit GATE1: `test:e2e` fails closed before it runs when the host lacks
    // the e2e fixture's prerequisites (sshd and nc, as CI's e2e job installs
    // them), or when `yarn build` already consumed the combined 15-minute
    // `yarn build` + `test:e2e` budget. When both are fine, the command runs
    // within what the build left of that budget — never silently skipped.
    let effectiveTimeoutMs = this.commandTimeoutMs;
    if (invokesPackageScript(command.argv, 'test:e2e')) {
      const probe = await this.probeE2ePrerequisites(executor, worktreePath);
      if (!probe.ok) {
        return {
          name,
          kind: 'command',
          verdict: 'fail',
          exitCode: probe.exitCode,
          durationMs: this.nowMs() - started,
          detail: E2E_PREREQUISITES_MISSING_DETAIL,
        };
      }
      const remaining = E2E_JOB_BUDGET_MS - ciRunState.buildDurationMs;
      if (remaining <= 0) {
        return {
          name,
          kind: 'command',
          verdict: 'fail',
          exitCode: null,
          durationMs: this.nowMs() - started,
          detail: E2E_BUDGET_CONSUMED_DETAIL,
        };
      }
      effectiveTimeoutMs = Math.min(this.commandTimeoutMs, remaining);
    }
    const argv = this.hostArgv(worktreePath, command, gateSlot, baseCommit, taskCache);
    // KF-30b: with a declared gate slot, exit 75 whose LAST stderr line (after
    // one trailing newline) is the fixed `gate-slot` line is host congestion,
    // not the command's own verdict — earlier stderr lines (ssh warnings) do
    // not matter. A detached slot wait is retried in place, in the same gate
    // generation, at most GATE_SLOT_RETRY_MAX times, each retry on the role
    // `c<attempt * 100 + index>`; a retry that is still running leaves the pass
    // pending and carries no cause. Exhaustion, or a run without detached
    // jobs, returns `unknown` with cause `gate-slot-wait-limit`, which parks
    // the run `ambiguous` at the gate, fail closed and visible to the owner.
    // A `gate-sandbox:` line directly before the fixed one changes the detail only.
    // A run carrying an executor error (such as an executor timeout) is never
    // congestion, even when its partial stderr ends with the fixed line — its
    // exit code is not the command's verdict. Without a declared gate slot,
    // exit 75 is the command's own result. Any other exit 75 stays the
    // command's result.
    let attempt = ciRunState.detached === undefined ? 0 : this.currentAttempt(ciRunState.detached, index);
    let run: CommandRunResult;
    let slotWait: SlotWait | null = null;
    for (;;) {
      try {
        const ran = await this.runMaybeDetached(
          executor,
          ciRunState.detached,
          retryRole(index, attempt),
          worktreePath,
          argv,
          { timeoutMs: effectiveTimeoutMs, maxBufferBytes: this.maxOutputBytes },
        );
        if (ran === JOB_PENDING) {
          return {
            name,
            kind: 'command',
            verdict: 'unknown',
            exitCode: null,
            durationMs: this.nowMs() - started,
            detail: 'gate job still running',
          };
        }
        run = ran.run;
        if (ran.elapsedMs !== null) {
          // A detached job's own wall time, from the host clock, not this poll's.
          started = this.nowMs() - ran.elapsedMs;
        }
      } catch {
        return {
          name,
          kind: 'command',
          verdict: 'unknown',
          exitCode: null,
          durationMs: this.nowMs() - started,
          detail: 'command did not complete',
        };
      }
      // Untrusted runtime input: a run whose shape is not a usable record (a
      // non-string stream, a wrong exit code, a getter on any field) is refused
      // whole — no field is read afterwards, so a getter is never invoked and a
      // wrong-typed value can never pass.
      if (!isUsableRun(run)) {
        return {
          name,
          kind: 'command',
          verdict: 'unknown',
          exitCode: null,
          durationMs: this.nowMs() - started,
          detail: 'command did not complete',
        };
      }
      slotWait =
        gateSlot !== undefined &&
        run.error === undefined &&
        run.exitCode === GATE_SLOT_EXIT_CODE
          ? readSlotWait(run.stderr, worktreePath)
          : null;
      if (slotWait !== null && ciRunState.detached !== undefined && attempt < GATE_SLOT_RETRY_MAX) {
        attempt += 1;
        continue;
      }
      break;
    }
    if (slotWait !== null) {
      return {
        name,
        kind: 'command',
        verdict: 'unknown',
        exitCode: run.exitCode,
        durationMs: this.nowMs() - started,
        detail: slotWaitDetail(slotWait, ciRunState.detached !== undefined),
        cause: 'gate-slot-wait-limit',
      };
    }

    // The `.git` folder changed during the check: nothing the command said counts, and it is not repeated.
    const change = gitFolderChange(run, gateSlot, worktreePath);
    if (change !== null) {
      return gitFolderChangedResult(name, change, this.nowMs() - started);
    }

    // KF-30c: a command killed by the OS or cgroup under concurrent gate load
    // (SIGKILL 137, SIGTERM 143) never reported its own verdict. Only a run
    // that completed with one of those exit codes is congestion; a run with
    // an executor error or no exit code stays `unknown` with no cause.
    if (run.error === undefined && run.exitCode !== null && RESOURCE_EXHAUSTED_EXIT_CODES.has(run.exitCode)) {
      return resourceExhaustedResult(name, run.exitCode, this.nowMs() - started);
    }

    // LINTARCH2: `lint:arch` exits 2 when the linter could not run (missing
    // binary, unparseable output, crash), never when it found violations (1).
    // That is an infrastructure outcome, so it is `unknown` (retry, then park)
    // and never `fail` (which sends a fix round). Matched on the frozen argv
    // of the command alone, never on output text; no cause is attached.
    if (
      run.error === undefined &&
      run.exitCode === 2 &&
      gateArgvEquals(command.argv, ['yarn', 'lint:arch'])
    ) {
      return {
        name,
        kind: 'command',
        verdict: 'unknown',
        exitCode: run.exitCode,
        durationMs: this.nowMs() - started,
        detail: 'linter could not run (exit 2)',
      };
    }

    // TP5A1: `lint:arch` whose executor classified the run as a typed timeout
    // is the architecture budget expiring, never a finding: unknown, retry
    // then park, never a fix round. Only the typed
    // signal classifies it, and only on a run that honours the port contract:
    // a timeout is a run that never reported its own exit code (`null`) and
    // carries the executor's error, never a completed run with an exit code.
    // Free-text `error` output never does, and a non-`lint:arch` command or
    // any other failure mode (exit 1, max-buffer, spawn-error) stays out of
    // this path entirely. The code is read through its own data property, so
    // a getter is never invoked and an invalid value was already refused by
    // `isUsableRun`.
    if (
      isLintArchCommand(command) &&
      run.exitCode === null &&
      run.error !== undefined &&
      ownDataProperty(run, 'errorCode').value === 'timeout'
    ) {
      return lintArchTimeoutResult(name, run, this.nowMs() - started);
    }

    const raw = rawVerdict(run, this.isRemote(executor));
    // A command that named a test file and ran none proved nothing: the
    // runner's own line says so. Only a command without declared coverage is
    // judged here: a declared count that was not read is never a pass.
    if (
      raw === 'pass' &&
      command.coverage === undefined &&
      namedTestRun(command.argv, run.stdout, run.stderr) === 'ran-none'
    ) {
      return await this.namedTestRunResult(
        name,
        run,
        command,
        executor,
        worktreePath,
        baseCommit,
        candidateHeadSha,
        started,
      );
    }
    // TP5A1: a failing `typecheck` whose worktree host probe confirms the
    // generated Next.js types are absent is a generated-artifact gap, not the
    // source's own error. Host-side state only: command output is never
    // matched for `TS6053` or `.next/types`.
    if (raw === 'fail' && isTypecheckCommand(command) && (await this.nextTypesAbsent(executor, worktreePath))) {
      return missingGeneratedTypesResult(name, run, command, this.nowMs() - started);
    }
    // A command that failed while naming a missing module is the worktree
    // environment's failure, not the command's own verdict — but only when
    // the dependency state file really is absent; with it present the
    // missing module is a real failure of the command (e.g. a wrong import).
    if (raw === 'fail') {
      const combined = run.stdout + '\n' + run.stderr;
      if (combined.includes('Cannot find module') || combined.includes('ERR_MODULE_NOT_FOUND')) {
        // A non-yarn worktree can never be environment-not-installed (nothing
        // here could install it): its failure stays the command's own verdict.
        const present =
          (await this.stateFilePresent(executor, worktreePath)) ||
          !(await this.isYarnProject(executor, worktreePath));
        if (!present) {
          // The missing-module path carries the command's own tail (the 32 KiB
          // command bound), not the shorter install tail.
          return environmentNotInstalledResult(
            name,
            run.exitCode,
            this.nowMs() - started,
            boundedRedactedOutputTail(run.stdout, run.stderr),
          );
        }
      }
    }
    const verdict = mapVerdict(raw);
    // PT1a: a failing command's output may name the file that failed; only the
    // screened, repo-relative path is carried, never the output.
    const failing = verdict === 'fail'
      ? failingFileFields(readFailingFiles(run.stdout, run.stderr, worktreePath, command.argv, platformRepository))
      : {};
    // GD2: only a failing command carries the bounded, redacted output tail.
    const tail = verdict === 'fail' ? boundedRedactedOutputTail(run.stdout, run.stderr) : undefined;
    if (command.coverage === undefined) {
      return {
        name,
        kind: 'command',
        verdict,
        exitCode: run.exitCode,
        durationMs: this.nowMs() - started,
        detail: detailForCommand(run, command, undefined, worktreePath),
        ...failing,
        ...(tail === undefined ? {} : { outputTail: tail }),
      };
    }

    const output = [run.stdout, run.stderr].filter((part) => part.trim() !== '').join('\n');
    const read = readCheckCoverage(command.coverage.reader, output);
    const coverage: CheckCoverage = isCheckCoverage(read)
      ? read
      : { ran: false, reason: 'coverage reader returned a malformed value' };
    const verdictWithCoverage = applyCoverage(raw, coverage, {
      unitKind: command.coverage.unitKind,
      minUnits: command.coverage.minUnits,
    });
    const coverageVerdict = mapVerdict(verdictWithCoverage);
    const coverageTail = coverageVerdict === 'fail' ? boundedRedactedOutputTail(run.stdout, run.stderr) : undefined;
    return {
      name,
      kind: 'command',
      verdict: coverageVerdict,
      exitCode: run.exitCode,
      durationMs: this.nowMs() - started,
      detail: detailForCommand(run, command, coverage, worktreePath),
      coverage,
      ...(coverageVerdict === 'fail'
        ? failingFileFields(readFailingFiles(run.stdout, run.stderr, worktreePath, command.argv, platformRepository))
        : {}),
      ...(coverageTail === undefined ? {} : { outputTail: coverageTail }),
    };
  }

  /**
   * The result of a command that named a test file and ran none: the change
   * deleted that file (the command does not apply to this change), the
   * command names it by its repository path (the command keeps its verdict)
   * or no test file matches it (the command proved nothing and fails).
   *
   * The changed files are read through the same git helper as the other reads
   * of this adapter, and only in this case.
   */
  private async namedTestRunResult(
    name: string,
    run: CommandRunResult,
    command: GateCommand,
    executor: CommandExecutorPort,
    worktreePath: string,
    baseCommit: string,
    candidateHeadSha: string,
    started: number,
  ): Promise<GatePredicateResult> {
    const files = namedTestFiles(command.argv);
    const deleted = await this.deletedPathsOfChange(
      executor,
      worktreePath,
      baseCommit,
      candidateHeadSha,
      files,
    );
    const durationMs = this.nowMs() - started;
    if (deleted === null) {
      return {
        name,
        kind: 'command',
        verdict: 'unknown',
        exitCode: run.exitCode,
        durationMs,
        detail: 'exit 0, no test ran: the changed files could not be read',
      };
    }
    const judgement = judgeNamedTestRun(files, deleted);
    if (judgement.kind === 'deleted') {
      return {
        name,
        kind: 'command',
        verdict: 'not-applicable',
        exitCode: run.exitCode,
        durationMs,
        detail: 'exit 0, no test ran: the named test file was deleted by this change',
      };
    }
    // A package.json that could not be read leaves the matching package
    // unproven. It does not hide a deletion already proven in the command's own
    // package, which the judgement above has accepted.
    if (deleted.some((path) => path.packageUnreadable)) {
      return {
        name,
        kind: 'command',
        verdict: 'unknown',
        exitCode: run.exitCode,
        durationMs,
        detail: 'exit 0, no test ran: the changed files could not be read',
      };
    }
    if (judgement.kind === 'repository-path') {
      return {
        name,
        kind: 'command',
        verdict: 'pass',
        exitCode: run.exitCode,
        durationMs,
        detail: 'exit 0, no test ran: the file is named by its repository path',
      };
    }
    const tail = boundedRedactedOutputTail(run.stdout, run.stderr);
    return {
      name,
      kind: 'command',
      verdict: 'fail',
      exitCode: run.exitCode,
      durationMs,
      detail: 'exit 0, no test ran: no test file matches ' + judgement.file,
      ...(tail === undefined ? {} : { outputTail: tail }),
    };
  }

  /**
   * The paths the change deleted between the base and the candidate, each
   * with the package it was in. Null when the deleted path list could not be
   * read. A package.json of a matching folder that could not be read is kept
   * as an unreadable match, so it can be ignored only after the command's own
   * deletion has been proven.
   */
  private async deletedPathsOfChange(
    executor: CommandExecutorPort,
    worktreePath: string,
    baseCommit: string,
    candidateHeadSha: string,
    files: readonly NamedTestFile[],
  ): Promise<readonly DeletedPathRead[] | null> {
    let run: CommandRunResult;
    try {
      run = await this.runGit(executor, worktreePath, [
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        '--diff-filter=D',
        baseCommit,
        candidateHeadSha,
      ]);
    } catch {
      return null;
    }
    if (gitFailed(run) || run.exitCode !== 0) {
      return null;
    }
    const deleted: DeletedPathRead[] = [];
    for (const path of run.stdout.split('\0').filter((entry) => entry !== '')) {
      let packageName: string | null = null;
      let packageUnreadable = false;
      for (const file of files) {
        const folder = packageFolderOfDeletedFile(path, file.path);
        if (folder === null) {
          continue;
        }
        packageName = await this.packageNameInFolder(executor, worktreePath, candidateHeadSha, folder);
        packageUnreadable = packageName === null;
        break;
      }
      deleted.push({ path, packageName, packageUnreadable });
    }
    return deleted;
  }

  /**
   * The `name` of the package.json in a folder of the candidate commit, or
   * null when it cannot be read: git failed, the folder names no package, or
   * the text is no object with a string name.
   */
  private async packageNameInFolder(
    executor: CommandExecutorPort,
    worktreePath: string,
    candidateHeadSha: string,
    folder: string,
  ): Promise<string | null> {
    if (!PACKAGE_FOLDER.test(folder)) {
      return null;
    }
    let run: CommandRunResult;
    try {
      run = await this.runGit(executor, worktreePath, [
        'show',
        '--no-show-signature',
        candidateHeadSha + ':' + folder + '/package.json',
      ]);
    } catch {
      return null;
    }
    if (gitFailed(run) || run.exitCode !== 0) {
      return null;
    }
    return packageNameOf(run.stdout);
  }
}

/** A package folder whose path git can address: `packages/<name>` or `apps/<name>`. */
const PACKAGE_FOLDER = /^(?:packages|apps)\/[^/:]+$/;

/**
 * The `name` of a package.json text, or null when the text is no object with
 * a string name. The text is parsed once, here; nothing is looked up in the
 * parsed object but its own name.
 */
function packageNameOf(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const name = (parsed as { readonly name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

const PROBE_TIMEOUT_MS = 10_000;
const VERSION_PROBE_MAX_BYTES = 4096;
const TURBO_JSON_MAX_BYTES = 65_536;
const DECLARED_VALUE_MAX_BYTES = 8192;
const MAX_DECLARED_ENVIRONMENT_NAMES = 16;
/** The domain's own version rule (`gate-receipt-key.ts`). */
const TOOLCHAIN_VERSION_TOKEN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
/** A declared name is passed to `printenv` as an argument, so it can never look like an option or a pattern. */
const DECLARED_ENVIRONMENT_NAME = /^[A-Za-z_]\w{0,127}$/;
/**
 * Runs `argv` inside the worktree as a plain argv command: no shell, no `sh -c`.
 * The executor may ignore `cwd` (an ssh transport runs in the login directory),
 * so the probe is prefixed with `env -C <worktree> --`, which changes directory and
 * execs the rest as separate words; `--` ends env's options, so no word is read as
 * one. Every word reaches the program literally.
 * A host whose `env` has no `-C` fails the probe, which is a receipt miss.
 */
function inWorktree(worktreePath: string, argv: readonly string[]): string[] {
  return ['/usr/bin/env', '-C', worktreePath, '--', ...argv];
}

/** One guarded receipt-input command, run inside the worktree, with a timeout and an output cap. A throw or a run with no completed exit is undefined. */
export async function runReceiptProbe(
  executor: CommandExecutorPort,
  worktreePath: string,
  argv: readonly string[],
  maxBufferBytes: number,
): Promise<CommandRunResult | undefined> {
  try {
    const run = await executor.run(inWorktree(worktreePath, argv), {
      cwd: worktreePath,
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBufferBytes,
    });
    if (run === null || typeof run !== 'object' || run.error !== undefined || run.exitCode === null) {
      return undefined;
    }
    if (typeof run.exitCode !== 'number' || typeof run.stdout !== 'string') {
      return undefined;
    }
    // The executor enforces the cap; a result past it is still never read, so a key is never built from cut output.
    return Buffer.byteLength(run.stdout, 'utf8') > maxBufferBytes ? undefined : run;
  } catch {
    return undefined;
  }
}

function parseToolchainVersion(stdout: string): string | undefined {
  const token = stdout.split(/\s+/).find((part) => /\d/.test(part));
  return token !== undefined && TOOLCHAIN_VERSION_TOKEN.test(token) ? token : undefined;
}

/**
 * The versions of the gate toolchain on the host, read as `<tool> --version`. Any unreadable tool makes the
 * whole set unreadable (undefined, a receipt miss). Never throws and never returns a partial set.
 */
export async function readGateToolchainVersions(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<GateReceiptToolchainVersions | undefined> {
  try {
    const versions: Record<string, string> = {};
    for (const name of GATE_RECEIPT_TOOLCHAIN_NAMES) {
      // `hexagen` and `turbo` are project dependencies, not global executables:
      // their binaries live in the worktree's `node_modules/.bin`, so the probe
      // names that file directly (the `cd` wrapper is independent of the
      // executor's working directory).
      const binary =
        name === 'hexagen' || name === 'turbo'
          ? join(worktreePath, 'node_modules', '.bin', name)
          : name;
      const run = await runReceiptProbe(executor, worktreePath, [binary, '--version'], VERSION_PROBE_MAX_BYTES);
      if (run?.exitCode !== 0) {
        return undefined;
      }
      const version = parseToolchainVersion(run.stdout);
      if (version === undefined) {
        return undefined;
      }
      versions[name] = version;
    }
    const { node, yarn, hexagen, turbo } = versions;
    if (node === undefined || yarn === undefined || hexagen === undefined || turbo === undefined) {
      return undefined;
    }
    return { node, yarn, hexagen, turbo };
  } catch {
    return undefined;
  }
}

const TURBO_TASK_SCHEMA: PlainRecordSchema = {
  env: { kind: 'array', items: { kind: 'string', maxLength: 128 }, maxLength: 64, optional: true },
};

/** The sorted union of the `env` names of `turbo.json`'s tasks, or undefined when absent, malformed or too many. */
function declaredEnvironmentNames(turboJson: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(turboJson);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const tasks = (parsed as { tasks?: unknown }).tasks;
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) {
    return undefined;
  }
  const names = new Set<string>();
  for (const task of Object.values(tasks)) {
    if (!collectTaskEnvironmentNames(task, names)) {
      return undefined;
    }
  }
  return names.size === 0 ? undefined : [...names].sort(compareCodeUnits);
}

/** Bytewise (UTF-16 code unit) order: the sorted names feed the receipt digest, so the order never depends on the locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** Adds one task's declared `env` names to `names`. False when the task is malformed, a name is invalid or there are too many. */
function collectTaskEnvironmentNames(task: unknown, names: Set<string>): boolean {
  // Runtime input: each task is read as a plain record (own data properties only, bounded, never throws).
  const read = readPlainRecord(task, TURBO_TASK_SCHEMA);
  if (!read.ok) {
    return false;
  }
  const env = read.value['env'];
  if (env === undefined) {
    return true;
  }
  for (const name of env as readonly string[]) {
    if (!DECLARED_ENVIRONMENT_NAME.test(name)) {
      return false;
    }
    names.add(name);
    if (names.size > MAX_DECLARED_ENVIRONMENT_NAMES) {
      return false;
    }
  }
  return true;
}

/**
 * The SHA-256 of the declared environment: the `env` names of `turbo.json`'s tasks with their values on the
 * host. Only the digest is returned; no name's value and no path leaves this function. Any unreadable part is
 * undefined (a receipt miss). Never throws.
 */
export async function readGateDeclaredEnvironmentDigest(
  executor: CommandExecutorPort,
  worktreePath: string,
): Promise<string | undefined> {
  try {
    // The path is absolute and the probe runs inside the worktree (the `cd`
    // wrapper): a relative `turbo.json` could resolve to a different file in
    // the SSH login directory and its variables would then be missing from the
    // digest.
    const turbo = await runReceiptProbe(
      executor,
      worktreePath,
      ['cat', join(worktreePath, 'turbo.json')],
      TURBO_JSON_MAX_BYTES,
    );
    if (turbo?.exitCode !== 0) {
      return undefined;
    }
    const names = declaredEnvironmentNames(turbo.stdout);
    if (names === undefined) {
      return undefined;
    }
    const entries: Array<[string, string]> = [];
    for (const name of names) {
      const run = await runReceiptProbe(executor, worktreePath, ['printenv', name], DECLARED_VALUE_MAX_BYTES);
      if (run === undefined || (run.exitCode !== 0 && run.exitCode !== 1)) {
        return undefined;
      }
      // printenv exits 1 for a variable that is not set: its value is the empty string.
      const value = run.exitCode === 1 ? '' : run.stdout.replace(/\n$/, '');
      if (Buffer.byteLength(value, 'utf8') > DECLARED_VALUE_MAX_BYTES) {
        return undefined;
      }
      entries.push([name, value]);
    }
    return createHash('sha256')
      .update(JSON.stringify({ names, values: Object.fromEntries(entries) }))
      .digest('hex');
  } catch {
    return undefined;
  }
}

/** The receipt-key inputs read with the batched probes. Each part is undefined when unreadable (a receipt miss). */
export interface BatchedReceiptInputs {
  readonly treeHash: string | undefined;
  readonly toolchainVersions: GateReceiptToolchainVersions | undefined;
  readonly declaredEnvironmentDigest: string | undefined;
}

type ToolVersions = Readonly<Record<'yarn' | 'hexagen' | 'turbo', string>>;

function versionOf(record: ProbeRecord | undefined): string | undefined {
  if (record === undefined || record.rc !== 0 || record.bytes > BATCH_VERSION_PROBE_MAX_BYTES) {
    return undefined;
  }
  return parseToolchainVersion(record.text);
}

/**
 * The same three receipt inputs as the per-call path (candidate tree, toolchain versions, declared
 * environment digest), from ONE remote round per worktree plus at most one per host on a cold cache.
 * Worktree values are cached while the key read in the same round matches (the lock files for the
 * toolchain, HEAD plus the digest of `turbo.json` for its declared names); host values (`node`, the
 * declared variables) for five minutes. A failure is never cached, and any failure is undefined.
 * Never throws.
 */
export async function readGateReceiptInputsBatched(
  executor: CommandExecutorPort,
  worktreePath: string,
  candidateHeadSha: string,
  hostKey: string,
  cache: WorktreeProbeCache,
  nowMs: () => number,
): Promise<BatchedReceiptInputs> {
  const unreadable: BatchedReceiptInputs = {
    treeHash: undefined,
    toolchainVersions: undefined,
    declaredEnvironmentDigest: undefined,
  };
  try {
    const records = await runProbeRound(
      executor,
      worktreeRoundArgv({
        worktreePath,
        receipt: {
          candidateRevision: candidateHeadSha,
          lockDigest: cache.expectedLockDigest(worktreePath, hostKey, nowMs()),
          turboKey: cache.expectedTurboKey(worktreePath, hostKey),
        },
      }),
      WORKTREE_ROUND_TAGS,
      WORKTREE_ROUND_TIMEOUT_MS,
      worktreePath,
    );
    if (records === null) {
      return unreadable;
    }
    const tree = singleRecord(records, 'TR');
    const treeHash = tree !== undefined && tree.rc === 0 ? tree.text.trim() : undefined;

    // Toolchain (yarn, hexagen, turbo): served from the cache only while the lock digest read now matches it.
    const lock = digestOf(singleRecord(records, 'LK'));
    let tools: ToolVersions | undefined;
    if (singleRecord(records, 'TH') !== undefined) {
      tools = lock === undefined ? undefined : cache.toolchain(worktreePath, lock, hostKey, nowMs());
    } else {
      const yarn = versionOf(singleRecord(records, 'YV'));
      const hexagen = versionOf(singleRecord(records, 'HV'));
      const turbo = versionOf(singleRecord(records, 'TV'));
      if (yarn !== undefined && hexagen !== undefined && turbo !== undefined) {
        tools = { yarn, hexagen, turbo };
        if (lock !== undefined) {
          cache.setToolchain(worktreePath, lock, tools, hostKey, nowMs());
        }
      }
    }

    // turbo.json's declared names: keyed on HEAD and the digest of the bytes read in the same round.
    const head = singleRecord(records, 'HD');
    const turboDigest = digestOf(singleRecord(records, 'TD'));
    const headSha = head !== undefined && head.rc === 0 ? head.text.trim() : undefined;
    const turboKey =
      headSha !== undefined && COMMIT_PATTERN.test(headSha) && turboDigest !== undefined
        ? headSha + ':' + turboDigest
        : undefined;
    let names: readonly string[] | undefined;
    if (singleRecord(records, 'TX') !== undefined) {
      names = turboKey === undefined ? undefined : cache.turboNames(worktreePath, turboKey, hostKey);
    } else {
      const turboJson = singleRecord(records, 'TJ');
      if (turboJson !== undefined && turboJson.rc === 0 && turboJson.bytes <= BATCH_TURBO_JSON_MAX_BYTES) {
        names = declaredEnvironmentNames(turboJson.text);
        if (names !== undefined && turboKey !== undefined) {
          cache.setTurboNames(worktreePath, turboKey, names, hostKey);
        }
      }
    }

    // Host values: live cache entries first, then one round for whatever is missing.
    const values = new Map<string, string>();
    let node = cache.hostValue(hostKey, 'node', nowMs());
    const missing: string[] = [];
    for (const name of names ?? []) {
      const cached = cache.hostValue(hostKey, 'env:' + name, nowMs());
      if (cached === undefined) {
        missing.push(name);
      } else {
        values.set(name, cached);
      }
    }
    if (node === undefined || missing.length > 0) {
      const argv = hostRoundArgv(node === undefined, missing, worktreePath);
      // Concurrent cold reads of one worktree on one host share a single round.
      const host =
        argv === null
          ? null
          : await cache.coalesce(JSON.stringify([hostKey, worktreePath, argv]), () =>
              runProbeRound(executor, argv, HOST_ROUND_TAGS, HOST_ROUND_TIMEOUT_MS, worktreePath),
            );
      if (host !== null) {
        if (node === undefined) {
          const nodeVersion = versionOf(singleRecord(host, 'NV'));
          if (nodeVersion !== undefined) {
            node = nodeVersion;
            cache.setHostValue(hostKey, 'node', nodeVersion, nowMs());
          }
        }
        const answers = host.get('EV') ?? [];
        if (answers.length === missing.length) {
          missing.forEach((name, index) => {
            const answer = answers[index];
            // printenv exits 1 for a variable that is not set: its value is the empty string.
            if (answer === undefined || (answer.rc !== 0 && answer.rc !== 1)) {
              return;
            }
            if (answer.bytes > BATCH_DECLARED_VALUE_MAX_BYTES) {
              return;
            }
            const value = answer.rc === 1 ? '' : answer.text.replace(/\n$/, '');
            if (Buffer.byteLength(value, 'utf8') > BATCH_DECLARED_VALUE_MAX_BYTES) {
              return;
            }
            values.set(name, value);
            cache.setHostValue(hostKey, 'env:' + name, value, nowMs());
          });
        }
      }
    }

    const toolchainVersions: GateReceiptToolchainVersions | undefined =
      tools === undefined || node === undefined ? undefined : { node, ...tools };
    let declaredEnvironmentDigest: string | undefined;
    if (names !== undefined && names.every((name) => values.has(name))) {
      declaredEnvironmentDigest = createHash('sha256')
        .update(
          JSON.stringify({
            names,
            values: Object.fromEntries(names.map((name): [string, string] => [name, values.get(name) ?? ''])),
          }),
        )
        .digest('hex');
    }
    return { treeHash, toolchainVersions, declaredEnvironmentDigest };
  } catch {
    return unreadable;
  }
}
