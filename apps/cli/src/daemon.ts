/**
 * `fleet-v2 daemon tick|status|pause|resume|takeover-check` (lane DT10b,
 * daemon-tick plan §3.1): the operator and scheduler entry points of the merge daemon. `tick`
 * runs one bounded tick, `status` reports the last tick's health read-only,
 * `pause` and `resume` write the pause marker, `takeover-check` reports read-only
 * whether another driver or a driver lease is active.
 *
 * Output discipline: stdout and stderr carry ids, fixed reason codes, booleans,
 * timestamps and counts only. A usage error prints a fixed message and the help
 * text and never echoes a token, a value, a path or an error string. The
 * command never throws.
 *
 * Exit codes: 0 completed or healthy, 1 refused, unhealthy or unknown, 2 usage.
 * Watchdog (owner decision 2026-11-18): when only the audible announcement
 * fails on an otherwise healthy train, `daemon watchdog` exits 0 and prints a
 * warning to stderr; an unhealthy train still exits 1.
 */
import {
  DAEMON_MAX_BUDGET_SECONDS,
  computeTickDeadlineIso,
  isDaemonPaused,
  isZonedIsoDateTime,
  parseDaemonJobId,
  type DriverTakeoverPreflightResult,
} from '@fleet/work-execution';

import type { CliIo } from './index.js';
import type { FleetCliRuntime } from './composition.js';
import {
  createDriverTakeoverPreflight,
  toDaemonRepositoryRefs,
  type CreateDriverTakeoverPreflightInput,
} from './composition/daemon.js';

export const DAEMON_HELP = `Usage: fleet-v2 daemon <subcommand> (state: --state-dir <dir> or FLEET_STATE_DIR)
  daemon tick [--budget-seconds <n>] [--job <id>]...   run one bounded tick
  daemon status [--json]                               report the last tick's health (read-only)
  daemon watchdog [--budget-seconds <n>] [--json]         check merge-train health once and raise attention items
  daemon pause                                         pause the daemon
  daemon resume                                        resume the daemon
  daemon takeover-check --process-pattern <pattern> --lock-path <path> [--json]   check read-only whether a legacy driver or lease is active (pattern must not match itself, e.g. [d]rive-runs)
Exit codes: 0 completed or healthy, 1 refused, unhealthy or unknown, 2 usage error. When only the audible announcement fails on a healthy train, watchdog exits 0 with a stderr warning.`;

export interface DaemonCliOptions {
  readonly stateDir?: string;
  readonly now?: () => string;
  /** Builds the `takeover-check` preflight; the read-only composition when absent. */
  readonly createTakeoverPreflight?: (
    input: CreateDriverTakeoverPreflightInput,
  ) => ReturnType<typeof createDriverTakeoverPreflight>;
  /** This process's own command line as a process listing shows it; read from the process when absent. */
  readonly ownProcessLine?: string;
}

const MAX_ARGV = 256;
const MAX_JOB_FILTER = 64;
const SUBCOMMANDS: readonly string[] = ['tick', 'status', 'watchdog', 'pause', 'resume', 'takeover-check'];
const MAX_PROCESS_PATTERN_LENGTH = 128;
const MAX_LOCK_PATH_LENGTH = 1024;
const CONTROL_CHARACTER = /\p{Cc}/u;
const HELP_TOKENS: readonly string[] = ['help', '--help', '-h'];
const SAFE_REASON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A fixed reason code or the fallback: a reason that is not a short lowercase code is never printed. */
function safeReason(value: unknown, fallback: string): string {
  return typeof value === 'string' && SAFE_REASON_PATTERN.test(value) ? value : fallback;
}

/** True when argv asks for help: `help`, `--help`, `-h`, or `<subcommand> --help|-h` and nothing else. Never throws. */
export function daemonHelpRequested(argv: readonly string[]): boolean {
  try {
    if (!Array.isArray(argv) || argv.length === 0) {
      return false;
    }
    const first: unknown = argv[0];
    if (typeof first !== 'string') {
      return false;
    }
    if (HELP_TOKENS.includes(first)) {
      return true;
    }
    return SUBCOMMANDS.includes(first) && argv.length === 2 && (argv[1] === '--help' || argv[1] === '-h');
  } catch {
    return false;
  }
}

/** True when argv is a dense array of at most 256 strings. Never throws. */
function isValidArgv(argv: unknown): argv is readonly string[] {
  try {
    if (!Array.isArray(argv) || argv.length > MAX_ARGV) {
      return false;
    }
    for (let index = 0; index < argv.length; index += 1) {
      if (!Object.hasOwn(argv, index) || typeof argv[index] !== 'string') {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

interface ParsedTickArgs {
  readonly budgetSeconds: number | undefined;
  readonly jobs: readonly string[];
}

/** A tick/watchdog budget: a decimal integer in `1..DAEMON_MAX_BUDGET_SECONDS`; else null. */
function parseBudgetSecondsValue(value: string): number | null {
  if (!/^[0-9]{1,5}$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > DAEMON_MAX_BUDGET_SECONDS) {
    return null;
  }
  return parsed;
}

function splitLongFlag(token: string): { readonly name: string; readonly value: string | undefined } {
  const equals = token.indexOf('=');
  if (token.startsWith('--') && equals > 0) {
    return { name: token.slice(0, equals), value: token.slice(equals + 1) };
  }
  return { name: token, value: undefined };
}

function readFlagValue(
  args: readonly string[],
  index: number,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } | null {
  if (inlineValue !== undefined) {
    return { value: inlineValue, nextIndex: index };
  }
  if (index + 1 < args.length) {
    return { value: args[index + 1], nextIndex: index + 1 };
  }
  return null;
}

function parseNextBudgetFlag(
  args: readonly string[],
  index: number,
  inlineValue: string | undefined,
  currentBudget: number | undefined,
): { readonly budgetSeconds: number; readonly nextIndex: number } | null {
  if (currentBudget !== undefined) {
    return null;
  }
  const flagValue = readFlagValue(args, index, inlineValue);
  if (flagValue === null) {
    return null;
  }
  const budgetSeconds = parseBudgetSecondsValue(flagValue.value);
  if (budgetSeconds === null) {
    return null;
  }
  return { budgetSeconds, nextIndex: flagValue.nextIndex };
}

function appendUniqueJobFilter(jobs: string[], value: string, seenJobs: number): number | null {
  const nextSeenJobs = seenJobs + 1;
  if (nextSeenJobs > MAX_JOB_FILTER || parseDaemonJobId(value) === null) {
    return null;
  }
  if (!jobs.includes(value)) {
    jobs.push(value);
  }
  return nextSeenJobs;
}

function parseNextJobFlag(
  args: readonly string[],
  index: number,
  inlineValue: string | undefined,
  jobs: string[],
  seenJobs: number,
): { readonly seenJobs: number; readonly nextIndex: number } | null {
  const flagValue = readFlagValue(args, index, inlineValue);
  if (flagValue === null) {
    return null;
  }
  const nextSeenJobs = appendUniqueJobFilter(jobs, flagValue.value, seenJobs);
  if (nextSeenJobs === null) {
    return null;
  }
  return { seenJobs: nextSeenJobs, nextIndex: flagValue.nextIndex };
}

/** Strict `tick` flags; null for any usage error. */
function parseTickArgs(args: readonly string[]): ParsedTickArgs | null {
  let budgetSeconds: number | undefined;
  const jobs: string[] = [];
  let seenJobs = 0;
  for (let index = 0; index < args.length; index += 1) {
    const { name, value } = splitLongFlag(args[index]);
    if (name !== '--budget-seconds' && name !== '--job') {
      return null;
    }
    if (name === '--budget-seconds') {
      if (budgetSeconds !== undefined) {
        // A duplicate flag still reads its following token first, as the original parser did.
        readFlagValue(args, index, value);
        return null;
      }
      const parsed = parseNextBudgetFlag(args, index, value, budgetSeconds);
      if (parsed === null) {
        return null;
      }
      budgetSeconds = parsed.budgetSeconds;
      index = parsed.nextIndex;
      continue;
    }
    const job = parseNextJobFlag(args, index, value, jobs, seenJobs);
    if (job === null) {
      return null;
    }
    seenJobs = job.seenJobs;
    index = job.nextIndex;
  }
  return { budgetSeconds, jobs };
}

/** `status` accepts `--json` at most once and nothing else; null for a usage error. */
function parseStatusArgs(args: readonly string[]): { readonly json: boolean } | null {
  if (args.length === 0) {
    return { json: false };
  }
  return args.length === 1 && args[0] === '--json' ? { json: true } : null;
}

/** Strict `watchdog` flags; null for any usage error. */
function parseWatchdogArgs(
  args: readonly string[],
): { readonly budgetSeconds: number | undefined; readonly json: boolean } | null {
  let budgetSeconds: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const { name, value } = splitLongFlag(args[index]);
    if (name !== '--budget-seconds' && name !== '--json') {
      return null;
    }
    if (name === '--json') {
      if (value !== undefined || json) {
        return null;
      }
      json = true;
      continue;
    }
    const parsed = parseNextBudgetFlag(args, index, value, budgetSeconds);
    if (parsed === null) {
      return null;
    }
    budgetSeconds = parsed.budgetSeconds;
    index = parsed.nextIndex;
  }
  return { budgetSeconds, json };
}

interface ParsedTakeoverArgs {
  readonly processPattern: string;
  readonly lockPath: string;
}

/** The raw `takeover-check` flags, each at most once; null for an unknown, duplicate or incomplete flag. */
function readTakeoverFlags(args: readonly string[]): ReadonlyMap<string, string> | null {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const { name, value } = splitLongFlag(args[index]);
    if (flags.has(name)) {
      return null;
    }
    if (name === '--json') {
      if (value !== undefined) {
        return null;
      }
      flags.set(name, '');
      continue;
    }
    if (name !== '--process-pattern' && name !== '--lock-path') {
      return null;
    }
    const flagValue = readFlagValue(args, index, value);
    if (flagValue === null) {
      return null;
    }
    flags.set(name, flagValue.value);
    index = flagValue.nextIndex;
  }
  return flags;
}

function isBoundedText(value: string | undefined, maxLength: number): value is string {
  return value !== undefined && value.length > 0 && value.length <= maxLength && !CONTROL_CHARACTER.test(value);
}

/**
 * A backslash before a letter or a digit: `\d` or `\w` here, but a plain `d` or something else to the POSIX
 * extended expressions of `pgrep`, so the check below would judge another pattern than the one that is searched.
 */
const ENGINE_DEPENDENT_ESCAPE = /\\[A-Za-z0-9]/;

/** True for a pattern both engines read alike that compiles and matches none of the texts of this command's own process line. */
function isUsableProcessPattern(pattern: string, ownTexts: readonly string[]): boolean {
  if (ENGINE_DEPENDENT_ESCAPE.test(pattern)) {
    return false;
  }
  try {
    const regex = new RegExp(pattern);
    return !ownTexts.some((text) => regex.test(text));
  } catch {
    return false;
  }
}

/**
 * Strict `takeover-check` flags; null for any usage error. The probe matches
 * whole command lines, this command's own included, so a pattern that matches
 * its own text, these arguments or this process's line is refused: it could
 * never answer `clear`. `--json` is accepted for symmetry; the answer is
 * always one JSON line.
 */
function parseTakeoverArgs(args: readonly string[], ownProcessLine: string): ParsedTakeoverArgs | null {
  const flags = readTakeoverFlags(args);
  const processPattern = flags?.get('--process-pattern');
  const lockPath = flags?.get('--lock-path');
  if (!isBoundedText(processPattern, MAX_PROCESS_PATTERN_LENGTH) || !isBoundedText(lockPath, MAX_LOCK_PATH_LENGTH)) {
    return null;
  }
  if (!lockPath.startsWith('/') || lockPath.split('/').includes('..')) {
    return null;
  }
  const ownTexts = [processPattern, `daemon takeover-check ${args.join(' ')}`, ownProcessLine];
  return isUsableProcessPattern(processPattern, ownTexts) ? { processPattern, lockPath } : null;
}

/** The command line `pgrep -f` sees for this process. */
function currentProcessLine(): string {
  return [process.execPath, ...process.execArgv, ...process.argv.slice(1)].join(' ');
}

type ParsedDaemonArgs =
  | { readonly kind: 'tick'; readonly tick: ParsedTickArgs }
  | { readonly kind: 'status'; readonly json: boolean }
  | { readonly kind: 'watchdog'; readonly budgetSeconds: number | undefined; readonly json: boolean }
  | { readonly kind: 'pause' | 'resume' }
  | { readonly kind: 'takeover-check'; readonly takeover: ParsedTakeoverArgs };

/** Checks that need no parsing: an exit code for invalid, empty, help and unknown-subcommand argv, else null. */
function preflight(argv: readonly string[], io: CliIo): number | null {
  if (!isValidArgv(argv)) {
    io.stderr(`Invalid daemon arguments\n${DAEMON_HELP}\n`);
    return 2;
  }
  if (argv.length === 0) {
    io.stderr(`${DAEMON_HELP}\n`);
    return 2;
  }
  if (daemonHelpRequested(argv)) {
    io.stdout(`${DAEMON_HELP}\n`);
    return 0;
  }
  if (!SUBCOMMANDS.includes(argv[0])) {
    io.stderr(`Unknown daemon subcommand\n${DAEMON_HELP}\n`);
    return 2;
  }
  return null;
}

/** The subcommand's own strict flags; null for a usage error. */
function parseSubcommandArgs(
  subcommand: string,
  args: readonly string[],
  options?: DaemonCliOptions,
): ParsedDaemonArgs | null {
  if (subcommand === 'tick') {
    const tick = parseTickArgs(args);
    return tick === null ? null : { kind: 'tick', tick };
  }
  if (subcommand === 'status') {
    const status = parseStatusArgs(args);
    return status === null ? null : { kind: 'status', json: status.json };
  }
  if (subcommand === 'watchdog') {
    const watchdog = parseWatchdogArgs(args);
    return watchdog === null ? null : { kind: 'watchdog', ...watchdog };
  }
  if (subcommand === 'takeover-check') {
    const takeover = parseTakeoverArgs(args, options?.ownProcessLine ?? currentProcessLine());
    return takeover === null ? null : { kind: 'takeover-check', takeover };
  }
  return args.length > 0 ? null : { kind: subcommand === 'pause' ? 'pause' : 'resume' };
}

/** Commands that write need a durable state directory, given by option or by the runtime. */
function hasDurableState(runtime: FleetCliRuntime, options?: DaemonCliOptions): boolean {
  return (typeof options?.stateDir === 'string' && options.stateDir.trim().length > 0) || runtime.daemon.durable;
}

interface DaemonClock {
  /** A fresh reading; the last good one when this reading fails; null before any good reading. */
  readonly readNow: () => string | null;
  /** A fresh reading only: null when the clock throws or answers an invalid time. Never a stale value. */
  readonly readFresh: () => string | null;
}

function createClock(runtime: FleetCliRuntime, options?: DaemonCliOptions): DaemonClock {
  let lastGoodNow: string | null = null;
  const readFresh = (): string | null => {
    try {
      const value: unknown = options?.now !== undefined ? options.now() : runtime.daemon.now();
      return typeof value === 'string' && isZonedIsoDateTime(value) ? value : null;
    } catch {
      return null;
    }
  };
  const readNow = (): string | null => {
    lastGoodNow = readFresh() ?? lastGoodNow;
    return lastGoodNow;
  };
  return { readNow, readFresh };
}

async function dispatch(
  parsed: Exclude<ParsedDaemonArgs, { readonly kind: 'takeover-check' }>,
  io: CliIo,
  runtime: FleetCliRuntime,
  nowIso: string,
  clock: DaemonClock,
): Promise<number> {
  if (parsed.kind === 'tick') {
    return await runTick(io, runtime, parsed.tick, nowIso, clock.readFresh);
  }
  if (parsed.kind === 'status') {
    return await runStatus(io, runtime, parsed.json, nowIso);
  }
  if (parsed.kind === 'watchdog') {
    return await runWatchdog(io, runtime, parsed, nowIso);
  }
  return await runPause(io, runtime, parsed.kind === 'pause', nowIso);
}

export async function daemonCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options?: DaemonCliOptions,
): Promise<number> {
  try {
    const early = preflight(argv, io);
    if (early !== null) {
      return early;
    }
    const subcommand = argv[0];
    // Parse before anything else runs, so a usage error never depends on the stores or the clock.
    const parsed = parseSubcommandArgs(subcommand, argv.slice(1), options);
    if (parsed === null) {
      io.stderr(`Invalid daemon ${subcommand} arguments\n${DAEMON_HELP}\n`);
      return 2;
    }
    if (parsed.kind === 'takeover-check') {
      return await runTakeoverCheck(io, parsed.takeover, createClock(runtime, options), options);
    }
    if (parsed.kind !== 'status' && !hasDurableState(runtime, options)) {
      io.stderr(
        `daemon ${subcommand} needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${DAEMON_HELP}\n`,
      );
      return 2;
    }
    const clock = createClock(runtime, options);
    const nowIso = clock.readNow();
    if (nowIso === null) {
      io.stdout(`${JSON.stringify({ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-clock' })}\n`);
      return 1;
    }
    return await dispatch(parsed, io, runtime, nowIso, clock);
  } catch {
    io.stderr('daemon command failed\n');
    return 1;
  }
}

/** One read-only takeover preflight as one JSON line; exit 0 only for `clear`. */
async function runTakeoverCheck(
  io: CliIo,
  takeover: ParsedTakeoverArgs,
  clock: DaemonClock,
  options?: DaemonCliOptions,
): Promise<number> {
  const stateDir = options?.stateDir;
  if (stateDir === undefined || stateDir.trim().length === 0) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'state-dir-required' })}\n`);
    return 1;
  }
  let result: DriverTakeoverPreflightResult;
  try {
    const createPreflight = options?.createTakeoverPreflight ?? createDriverTakeoverPreflight;
    // A clock that cannot be read answers no time at all, which the preflight reports as unknown.
    result = await createPreflight({ ...takeover, stateDir, nowIso: () => clock.readFresh() ?? '' }).execute();
  } catch {
    io.stdout(`${JSON.stringify({ outcome: 'checked', verdict: 'unknown', reason: 'preflight-error' })}\n`);
    return 1;
  }
  const { verdict, lease, legacy, pendingRequests } = result;
  io.stdout(`${JSON.stringify({ outcome: 'checked', verdict, lease, legacy, pendingRequests })}\n`);
  return verdict === 'clear' ? 0 : 1;
}

async function runTick(
  io: CliIo,
  runtime: FleetCliRuntime,
  parsed: ParsedTickArgs,
  nowIso: string,
  readFresh: () => string | null,
): Promise<number> {
  const tickId = `tick-${runtime.daemon.newUlid()}`;
  const refuse = (reasonCode: string): number => {
    io.stdout(`${JSON.stringify({ outcome: 'refused', exitCode: 1, tickId, reasonCode })}\n`);
    return 1;
  };

  const policyAnswer = await runtime.daemon.mergePolicy.readMergePolicy().catch(() => null);
  if (policyAnswer === null || policyAnswer.outcome !== 'known') {
    return refuse(safeReason(policyAnswer?.reason, 'policy-unreadable'));
  }
  // An empty repository list is valid configuration (the MergePolicyPort contract
  // returns `known` with `repositories: []` for a valid installation with zero
  // configured merge repositories), so the tick completes as a no-op. Only a
  // non-array list is an unreadable policy.
  if (!Array.isArray(policyAnswer.repositories)) {
    return refuse('policy-unreadable');
  }

  const budgetSeconds = parsed.budgetSeconds ?? policyAnswer.daemon.budgetSeconds;
  const deadlineIso = computeTickDeadlineIso(nowIso, budgetSeconds);
  if (deadlineIso === null) {
    return refuse('invalid-budget');
  }

  // Pause is checked before the probe: a paused tick never calls the forge. An unreadable marker is paused.
  let paused = true;
  try {
    paused = isDaemonPaused(await runtime.daemon.pause.read());
  } catch {
    paused = true;
  }
  const forgeReachable = paused ? false : await probeWithFreshClock(runtime, readFresh, deadlineIso);

  const result = await runtime.daemon.runDaemonTick
    .runTick({
      tickId,
      repositories: toDaemonRepositoryRefs(policyAnswer),
      budgetSeconds,
      deadlineIso,
      intervalSeconds: policyAnswer.daemon.intervalSeconds,
      settleSeconds: policyAnswer.daemon.settleSeconds,
      ...(parsed.jobs.length > 0 ? { jobFilter: parsed.jobs } : {}),
      forgeReachable,
    })
    .catch(() => null);
  if (result === null) {
    return refuse('tick-failed');
  }
  if (result.outcome === 'refused') {
    io.stdout(
      `${JSON.stringify({
        outcome: 'refused',
        exitCode: 1,
        tickId: result.tickId,
        reasonCode: safeReason(result.reasonCode, 'tick-failed'),
      })}\n`,
    );
    return 1;
  }
  io.stdout(
    `${JSON.stringify({
      outcome: 'completed',
      exitCode: result.exitCode,
      tickId: result.tickId,
      paused: result.status?.paused ?? false,
      halted: result.status?.halted ?? false,
      forgeReachable: result.status?.forgeReachable ?? null,
      jobCount: result.jobs.length,
      repositoryCount: result.status?.repositories.length ?? 0,
      jobs: result.jobs.map((job) => ({
        jobId: job.jobId,
        outcome: job.outcome,
        reasonCode: job.reasonCode,
      })),
    })}\n`,
  );
  return result.exitCode;
}

/**
 * The forge probe measured against a fresh clock reading. Fail closed: when the clock throws or answers an invalid
 * time the budget left is unknown, so the probe is skipped (the forge counts as unreachable), never run from the
 * command's start time.
 */
async function probeWithFreshClock(
  runtime: FleetCliRuntime,
  readFresh: () => string | null,
  deadlineIso: string,
): Promise<boolean> {
  const probeNow = readFresh();
  return probeNow === null ? false : await runtime.daemon.probeForge({ nowIso: probeNow, deadlineIso });
}

async function runStatus(io: CliIo, runtime: FleetCliRuntime, json: boolean, nowIso: string): Promise<number> {
  const result = await runtime.daemon.inspectDaemonStatus.inspectStatus({ nowIso });
  if (json) {
    if (result.outcome === 'ok') {
      io.stdout(
        `${JSON.stringify({
          outcome: 'ok',
          healthy: result.health.healthy,
          exitCode: result.exitCode,
          reasons: result.health.reasons,
          refusedJobIds: result.health.refusedJobIds,
          starvedJobIds: result.health.starvedJobIds,
          status: result.status,
        })}\n`,
      );
      return result.exitCode;
    }
    io.stdout(
      `${JSON.stringify({
        outcome: result.outcome,
        healthy: false,
        exitCode: 1,
        reasonCode: result.reasonCode,
        status: null,
      })}\n`,
    );
    return 1;
  }
  if (result.outcome !== 'ok') {
    io.stdout(`daemon status ${result.outcome} reason=${result.reasonCode}\n`);
    return 1;
  }
  const s = result.status;
  const reasons = result.health.reasons.length > 0 ? ` reasons=${result.health.reasons.join(',')}` : '';
  let text = `daemon ${result.health.healthy ? 'healthy' : 'unhealthy'} tick=${s.tickId} exit=${s.exitCode} paused=${s.paused} halted=${s.halted} forge=${s.forgeReachable ?? 'null'} jobs=${s.jobs.length} repos=${s.repositories.length}${reasons}\n`;
  for (const j of s.jobs) {
    text += `job ${j.jobId} outcome=${j.outcome} reason=${j.reasonCode ?? 'none'} budgetStreak=${j.consecutiveBudgetExhausted}\n`;
  }
  for (const r of s.repositories) {
    text += `repo ${r.repoDigest} queued=${r.queued} ready=${r.ready} parked=${r.parked} head=${r.headEntryId ?? 'none'} merged=${r.lastMergedHead12 ?? 'none'}\n`;
  }
  io.stdout(text);
  return result.exitCode;
}

async function runPause(io: CliIo, runtime: FleetCliRuntime, paused: boolean, nowIso: string): Promise<number> {
  const result = await runtime.daemon.setDaemonPause.setPause({ paused, nowIso });
  if (result.outcome === 'recorded') {
    io.stdout(
      `${JSON.stringify({ outcome: 'recorded', paused: result.record.paused, changedAtIso: result.record.changedAtIso })}\n`,
    );
    return 0;
  }
  io.stdout(`${JSON.stringify({ outcome: 'refused', reasonCode: result.reasonCode })}\n`);
  return 1;
}

/** The findings cap of the watchdog report, matching the use case's `TRAIN_HEALTH_FINDINGS_MAX`. */
export const MAX_WATCHDOG_FINDINGS = 200;
/** A normalized finding key: `train-health:<rule>` optionally suffixed by a pull request number. */
const FINDING_KEY_PATTERN = /^train-health:[a-z-]{1,40}(:[0-9]{1,10})?$/;
/** The watchdog runs one watch pass per configured repository, at most this many. */
export const MAX_WATCHDOG_REPOSITORIES = 32;

export interface WatchdogFinding {
  readonly rule: string;
  readonly key: string;
  readonly pullRequest: number | null;
}

export interface WatchdogRepositoryReport {
  readonly repoDigest: string;
  readonly outcome: 'evaluated' | 'blind' | 'budget-exhausted' | 'refused';
  readonly exitCode: 0 | 1;
  readonly findings: readonly WatchdogFinding[];
  readonly raised: number;
  readonly cleared: number;
  readonly attentionFailures: number;
  /** Present only for `outcome: 'evaluated'`. */
  readonly healthy?: boolean;
  /** Present only for `outcome: 'blind' | 'refused'`. */
  readonly reasonCode?: string;
  /** CO-WD9a: sentences the alert port spoke (0 when no alert is wired). */
  readonly announced: number;
  /** CO-WD9a: speak calls that failed; on a healthy train these only warn (owner decision 2026-11-18), never force exit code 1. */
  readonly announceFailures: number;
  /** CO-WD9a: sentences the decision suppressed. */
  readonly announceSuppressed: number;
  /** CO-WD9a: sentences the budget left unspoken (best-effort; never changes exit code). */
  readonly announceUnspoken: number;
}

/**
 * Reads an own data property by descriptor: never a prototype property, never a
 * getter (`'value' in desc` excludes accessor descriptors), never an inherited
 * or synthesized member. Returns `undefined` when the property is absent, a
 * hole, an accessor, or the source is not an object. No optional chaining on
 * caller-supplied values.
 */
function ownValue(source: unknown, key: string | number): unknown {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const desc = Object.getOwnPropertyDescriptor(source, key);
  return desc !== undefined && 'value' in desc ? desc.value : undefined;
}

function safeFindingKey(value: unknown): string {
  return typeof value === 'string' && FINDING_KEY_PATTERN.test(value) ? value : 'train-health:unknown';
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function refusedRepo(repoDigest: string): WatchdogRepositoryReport {
  return {
    repoDigest,
    outcome: 'refused',
    exitCode: 1,
    reasonCode: 'watch-failed',
    findings: [],
    raised: 0,
    cleared: 0,
    attentionFailures: 0,
    announced: 0,
    announceFailures: 0,
    announceSuppressed: 0,
    announceUnspoken: 0,
  };
}

/**
 * One finding slot, normalized. Cost: constant per slot.
 */
function normalizeFinding(item: unknown): WatchdogFinding {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) {
    return { rule: 'unknown', key: 'train-health:unknown', pullRequest: null };
  }
  const pr = ownValue(item, 'pullRequest');
  return {
    rule: safeReason(ownValue(item, 'rule'), 'unknown'),
    key: safeFindingKey(ownValue(item, 'key')),
    pullRequest: typeof pr === 'number' && Number.isSafeInteger(pr) ? pr : null,
  };
}

/**
 * The answer's findings, normalized. Cost: linear in the capped input, bounded
 * by `MAX_WATCHDOG_FINDINGS = 200`; the length is checked before any traversal,
 * so an enormous reported length is refused without touching a single slot.
 * Returns null (refuse) for a present-but-not-array `findings`.
 */
function normalizeFindings(answer: object): readonly WatchdogFinding[] | null {
  const findingsRaw = ownValue(answer, 'findings');
  if (findingsRaw === undefined) {
    return [];
  }
  if (!Array.isArray(findingsRaw)) {
    return null;
  }
  const findingsLength = ownValue(findingsRaw, 'length');
  if (
    typeof findingsLength !== 'number' ||
    !Number.isSafeInteger(findingsLength) ||
    findingsLength < 0 ||
    findingsLength > MAX_WATCHDOG_FINDINGS
  ) {
    return null;
  }
  const findings: WatchdogFinding[] = [];
  for (let index = 0; index < findingsLength; index += 1) {
    findings.push(normalizeFinding(ownValue(findingsRaw, index)));
  }
  return findings;
}

/**
 * One repository's watchdog answer, normalized against hostile input. Cost:
 * linear in the capped input, bounded by `MAX_WATCHDOG_FINDINGS = 200`.
 * Never throws: every refusal is the typed `watch-failed` report.
 */
export function watchdogRepositoryReport(repoDigest: unknown, answer: unknown): WatchdogRepositoryReport {
  const safeDigest = typeof repoDigest === 'string' ? repoDigest : 'unknown';
  try {
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      return refusedRepo(safeDigest);
    }
    const outcome = ownValue(answer, 'outcome');
    if (outcome !== 'evaluated' && outcome !== 'blind' && outcome !== 'budget-exhausted' && outcome !== 'refused') {
      return refusedRepo(safeDigest);
    }
    const findings = normalizeFindings(answer);
    if (findings === null) {
      return refusedRepo(safeDigest);
    }
    const announceFailures = nonNegInt(ownValue(answer, 'announceFailures'));
    const report: WatchdogRepositoryReport = {
      repoDigest: safeDigest,
      outcome,
      // Exit 0 requires ALL of: evaluated, own exitCode 0, healthy true and
      // zero findings. Failed speak calls do not force exit 1 on a healthy
      // train (owner decision 2026-11-18): `runWatchdog` warns on stderr
      // instead, and an unhealthy train still exits 1.
      exitCode:
        outcome === 'evaluated' &&
        ownValue(answer, 'exitCode') === 0 &&
        ownValue(answer, 'healthy') === true &&
        findings.length === 0
          ? 0
          : 1,
      findings,
      raised: nonNegInt(ownValue(answer, 'raised')),
      cleared: nonNegInt(ownValue(answer, 'cleared')),
      attentionFailures: nonNegInt(ownValue(answer, 'attentionFailures')),
      announced: nonNegInt(ownValue(answer, 'announced')),
      announceFailures,
      announceSuppressed: nonNegInt(ownValue(answer, 'announceSuppressed')),
      announceUnspoken: nonNegInt(ownValue(answer, 'announceUnspoken')),
    };
    if (outcome === 'evaluated') {
      return { ...report, healthy: ownValue(answer, 'healthy') === true };
    }
    if (outcome === 'blind' || outcome === 'refused') {
      return { ...report, reasonCode: safeReason(ownValue(answer, 'reasonCode'), 'unknown') };
    }
    return report;
  } catch {
    return refusedRepo(safeDigest);
  }
}

/** The text verdict of one repository report: no nested ternaries, no echo of unknown outcomes. */
function watchdogVerdict(r: WatchdogRepositoryReport): string {
  if (r.outcome === 'evaluated') {
    return r.healthy === true ? 'healthy' : 'unhealthy';
  }
  return r.outcome;
}

/**
 * One `daemon watchdog` pass: read the merge policy, share one deadline across
 * every configured repository and watch each train once. Output carries ids,
 * fixed reason codes, keys and counts only — never paths, error text or
 * finding evidence.
 */
async function runWatchdog(
  io: CliIo,
  runtime: FleetCliRuntime,
  parsed: { readonly budgetSeconds: number | undefined; readonly json: boolean },
  nowIso: string,
): Promise<number> {
  const refuse = (reasonCode: string): number => {
    io.stdout(`${JSON.stringify({ outcome: 'refused', exitCode: 1, reasonCode })}\n`);
    return 1;
  };

  const policyAnswer = await runtime.daemon.mergePolicy.readMergePolicy().catch(() => null);
  if (policyAnswer === null || policyAnswer.outcome !== 'known') {
    return refuse(safeReason(policyAnswer?.reason, 'policy-unreadable'));
  }

  const deadlineIso = computeTickDeadlineIso(nowIso, parsed.budgetSeconds ?? policyAnswer.daemon.budgetSeconds);
  if (deadlineIso === null) {
    return refuse('invalid-budget');
  }

  const refs = toDaemonRepositoryRefs(policyAnswer);
  if (refs.length > MAX_WATCHDOG_REPOSITORIES) {
    return refuse('too-many-repositories');
  }

  const repositories: WatchdogRepositoryReport[] = [];
  for (const ref of refs) {
    const answer = await runtime.daemon.watchTrainHealth
      .watchTrainHealth({
        projectId: ref.projectId,
        repository: { owner: ref.owner, repo: ref.repo },
        repoDigest: ref.repoDigest,
        deadlineIso,
      })
      .catch(() => null);
    repositories.push(watchdogRepositoryReport(ref.repoDigest, answer));
  }
  // CO-WD9a: the alert mode is composition state; an invalid mode never masks
  // the passes above (they always run) but must never read as healthy.
  const audibleAlert = runtime.daemon.audibleAlertMode;
  const alertInvalid = audibleAlert === 'invalid';
  const exitCode = alertInvalid || repositories.some((r) => r.exitCode === 1) ? 1 : 0;

  // WD1 (owner decision 2026-11-18): on a healthy train a failed `speak` call
  // only warns. The warning is a fixed line with a count — never paths or
  // error text.
  const totalAnnounceFailures = repositories.reduce((sum, r) => sum + r.announceFailures, 0);
  const speechWarning =
    totalAnnounceFailures > 0 ? `watchdog warning: audible-announcement-failed count=${totalAnnounceFailures}\n` : '';

  if (parsed.json) {
    if (speechWarning !== '') {
      io.stderr(speechWarning);
    }
    io.stdout(
      `${JSON.stringify({
        outcome: 'completed',
        exitCode,
        ...(alertInvalid ? { reasonCode: 'audible-alert-invalid' } : {}),
        repositoryCount: repositories.length,
        repositories,
        audibleAlert,
      })}\n`,
    );
    return exitCode;
  }
  let text = `watchdog audible-alert=${audibleAlert}\n`;
  for (const r of repositories) {
    text += `watchdog ${r.repoDigest} ${watchdogVerdict(r)} findings=${r.findings.length} raised=${r.raised} cleared=${r.cleared} announced=${r.announced}\n`;
    for (const finding of r.findings) {
      text += `finding ${finding.key}\n`;
    }
  }
  io.stdout(text);
  if (speechWarning !== '') {
    io.stderr(speechWarning);
  }
  return exitCode;
}
