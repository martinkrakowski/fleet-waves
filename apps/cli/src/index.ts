/**
 * Fleet CLI driver: the operator-facing application boundary across the four
 * bounded contexts. Subcommands map one JSON payload (or `--kebab-case` flags)
 * onto one application port call and print the typed result to stdout as one
 * JSON document.
 *
 * Exit codes: 0 for completed operations, 1 for refusal-family results and
 * unexpected errors, 2 for usage errors. All I/O goes through the injected
 * `CliIo`, so package code never touches `console`.
 */

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  ContainerDiskQuotaAdapter,
  executorForHost,
  isSafeSshHost,
  resolveInstallationHostForRole,
  sshArgvFor,
  type CommandExecutorPort,
  type CommandRunResult,
  type ContainerDiskQuotaPort,
} from '@fleet/work-execution';

import { terminalJson } from './terminal-json.js';

import {
  loadInstallation,
  type FleetInstallationModel,
  type HostSection,
  type LoadResult,
} from '@fleet/installation';
import type {
  DoctorLine,
  DoctorProbes,
  HostProbeExecutor,
  HostProbeSpec,
} from '@fleet/onboarding';
import {
  boundDoctorDetail,
  createNodeDoctorExecutor,
  createNodeDoctorProbes,
  DISK_QUOTA_MIN_HEADROOM,
  doctorExitCode,
  evaluateDiskQuotaHeadroom,
  freeSeatProjectLines,
  probeHost,
  probeHostd,
  hostdVerdict,
  runDoctor,
} from '@fleet/onboarding';

import {
  createFleetCliRuntime,
  resolveRunnerSettings,
  type FleetCliRuntime,
} from './composition.js';
import { ProjectProfileRepositoryAdapter } from '@fleet/operator-coordination';
import { hostsCommand, type HostsCliOptions } from './hosts.js';
import { seatsCommand, seatsSelectionNeedsRuntime, type SeatsCliOptions } from './seats.js';
import { policyCommand, type PolicyCliOptions } from './policy.js';
import { setupCommand, type SetupCliOptions } from './setup.js';
import { initCommand, type InitCliOptions } from './init.js';
import { projectsCommand, type ProjectsCliOptions } from './projects.js';
import { planCommand, planHelpOnly, type PlanCliOptions } from './plan.js';
import { stateCommand, stateDoctorLine, type StateCliOptions } from './state.js';
import { conductorCommand, installationTrustState, type ConductorCliOptions } from './conductor.js';
import { hostdCommand, hostdHelpRequested, HOSTD_HELP } from './hostd.js';
import { configCheckCommand, configCheckHelpRequested, CONFIG_CHECK_HELP } from './config-check.js';
import { runnersCommand, runnersHelpRequested, RUNNERS_HELP, type RunnersCliOptions } from './runners.js';
import { sentinelCommand, sentinelHelpRequested, SENTINEL_HELP, type SentinelCliOptions } from './sentinel.js';
import { alertsCommand, alertsHelpRequested, ALERTS_HELP, type AlertsCliOptions } from './alerts.js';
import { optimizerCommand, optimizerHelpRequested, OPTIMIZER_HELP, type OptimizerCliOptions } from './optimizer.js';
import { daemonCommand, daemonHelpRequested, DAEMON_HELP, type DaemonCliOptions } from './daemon.js';
import { telemetryCommand, type TelemetryCliOptions } from './telemetry.js';
import {
  orchestratorCommand,
  orchestratorHelpRequested,
  ORCHESTRATOR_HELP,
  type OrchestratorCliOptions,
} from './orchestrator.js';
import { killallCommand, type KillallCliOptions } from './commands/killall.js';
import { lifecycleCommand, type LifecycleCliOptions } from './commands/lifecycle.js';
import { reportCommand, type ReportCliOptions } from './report.js';
import {
  CliUsageError,
  SUCCESS_OUTCOMES,
  QUESTIONS_POSITIONAL_SUBCOMMANDS,
  type Payload,
  type CommandHandler,
} from './commands/payload.js';
import { decisionsCommands } from './commands/decisions.js';
import { workOrderCommands } from './commands/work-order.js';
import { briefCommands } from './commands/brief.js';
import { capacityCommands } from './commands/capacity.js';
import { attemptCommands } from './commands/attempt.js';
import { forgeCommands, forgeSyncIfDue, decodeForgeSyncIfDue } from './commands/forge.js';
import { evidenceCommands } from './commands/evidence.js';
import { knowledgeCommands } from './commands/knowledge.js';
import { coordinationCommands } from './commands/coordination.js';
import { ownerKeyCommand } from './commands/owner-key.js';
import { questionsCommands, MAX_LIST_JSON_BYTES } from './commands/questions.js';
import { ownerItemsCommands, withdrawOwnerItem, type OwnerItemsCliOptions } from './commands/owner-items.js';
import { mergeCommands } from './merge.js';
import { relaunchCommands } from './relaunch.js';
import { releaseCommands } from './release.js';
import { cutoverCommands } from './commands/cutover.js';
import { scorecardCommands } from './commands/scorecard.js';
import { spendCommands } from './commands/spend.js';
import { progressCommand, progressHelpRequested, PROGRESS_HELP } from './commands/progress.js';
import { boardCommand } from './board.js';
import { laneCommand } from './commands/lane.js';
import { tuiCommand, type TuiCommandOptions } from './tui/command.js';
import { todoCommand, type TodoCliOptions } from './todo.js';
import { trialCommand, type TrialCliOptions } from './trial.js';

export { resolveRunnerSettings };

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Default process-stream I/O; used by `main` and any caller omitting `io`. */
const processIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};



/**
 * A line-oriented command result: one stdout line per record instead of one
 * JSON document. The `outcome` field keeps the shared exit-code contract.
 */
interface CliPerLineResult {
  readonly outcome?: string;
  readonly lines: readonly unknown[];
}

function isPerLineResult(result: unknown): result is CliPerLineResult {
  return (
    typeof result === 'object' &&
    result !== null &&
    Array.isArray((result as { lines?: unknown }).lines) &&
    (result as { lines: readonly unknown[] }).lines.every(
      (line) => typeof line === 'string',
    )
  );
}

function kebabToCamel(key: string): string {
  return key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/** The page inputs of `questions list`. */
const PAGE_KEYS: ReadonlySet<string> = new Set(['limit', 'before']);

/** Options for `parseFlags`; only the `questions` id subcommands opt in today. */
interface ParseFlagsOptions {
  /**
   * Collect bare positional tokens (the question id) under the `positional`
   * key instead of refusing them; handlers that read `positional` validate it.
   */
  readonly allowPositional?: boolean;
  /**
   * Repeatable flag keys: when present, repeated occurrences accumulate as an
   * array instead of replacing the last value. Used only by `owner-items add`
   * for the `ref` key; every other group stays last-wins.
   */
  readonly repeatableKeys?: ReadonlySet<string>;
  /**
   * Refuse an option given twice: `--json` more than once, a key repeated
   * inside the `--json` object, a flag repeated on argv, or a key given both
   * in `--json` and as a flag.
   */
  readonly rejectDuplicateFlags?: boolean;
  /** Refuse `--json` more than once, and leave every other repeat as it is. */
  readonly singleJson?: boolean;
  /**
   * Keys that take one source: refused when repeated inside `--json`, or given
   * both in `--json` and as a flag.
   */
  readonly singleSourceKeys?: ReadonlySet<string>;
  /**
   * The largest `--json` text this command accepts, in bytes. A larger text is
   * refused before it is parsed.
   */
  readonly maxJsonBytes?: number;
}

/**
 * The first top-level key that a syntactically valid JSON object text repeats,
 * among `only` when given, or undefined. `JSON.parse` keeps the last duplicate silently, so the text
 * itself is scanned: strings are skipped with escapes honoured and only the
 * keys at depth one are decoded.
 */
function firstDuplicateJsonKey(raw: string, only?: ReadonlySet<string>): string | undefined {
  const seen = new Set<string>();
  let depth = 0;
  let expectKey = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '"') {
      let end = index + 1;
      while (raw[end] !== '"') {
        end += raw[end] === '\\' ? 2 : 1;
      }
      if (depth === 1 && expectKey) {
        const key = JSON.parse(raw.slice(index, end + 1)) as string;
        if (seen.has(key) && (only?.has(key) ?? true)) return key;
        seen.add(key);
        expectKey = false;
      }
      index = end;
    } else if (char === '{' || char === '[') {
      depth += 1;
      expectKey = depth === 1 && char === '{';
    } else if (char === '}' || char === ']') {
      depth -= 1;
    } else if (char === ',' && depth === 1) {
      expectKey = true;
    }
  }
  return undefined;
}

/** The refusal for an input given more than once. */
function repeatedOption(key: string): CliUsageError {
  return new CliUsageError(`Option ${key} must not be specified more than once.`);
}

/**
 * Record which single-source keys one `--json` object carries, refusing a key
 * the text repeats.
 */
function claimJsonKeys(raw: string, parsed: object, keys: ReadonlySet<string>, claimed: Set<string>): void {
  const repeated = firstDuplicateJsonKey(raw, keys);
  if (repeated !== undefined) throw repeatedOption(repeated);
  for (const key of keys) {
    if (Object.hasOwn(parsed, key)) claimed.add(key);
  }
}

/** Assign one flag value; a repeatable key accumulates successive values as an array. */
function setFlagValue(
  payload: Payload,
  key: string,
  value: unknown,
  repeatableKeys?: ReadonlySet<string>,
): void {
  if (repeatableKeys?.has(key)) {
    const existing = payload[key];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else if (existing !== undefined) {
      payload[key] = [existing, value];
    } else {
      payload[key] = value;
    }
    return;
  }
  payload[key] = value;
}

/**
 * The largest `--json` text accepted, in UTF-8 bytes: the Linux limit for one
 * argument, so no shell call can pass more.
 */
const MAX_JSON_PAYLOAD_BYTES = 131_072;

/**
 * Refuse an oversized `--json` text before anything reads it; the message
 * never echoes it.
 */
function refuseOversizedJson(raw: string, maxBytes: number): void {
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new CliUsageError(`--json payload is larger than ${maxBytes} bytes`);
  }
}

/**
 * The payload keys a command accepts, by `group subcommand`. A command without
 * an entry takes its keys unchecked.
 */
const EXACT_PAYLOAD_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  // `projectId` stays listed so that the handler answers it with its own refusal.
  'work-order held': new Set(['nowIso', 'projectId']),
  'work-order drop-held': new Set(['workOrderId', 'yes']),
  'work-order inspect': new Set(['workOrderId']),
  // `questions digest` stays unlisted: its own refusal names the flag.
  'questions ask': new Set(['file']),
  'questions list': new Set(['state', 'since', 'limit', 'before']),
  'questions show': new Set(['positional']),
  'questions answer': new Set(['positional', 'revision', 'accept', 'reject', 'option', 'text', 'reason']),
  'questions sync': new Set(),
  'questions expire': new Set(),
  'questions acknowledge': new Set(['positional', 'by']),
  'questions wait': new Set(['positional', 'max', 'interval']),
  // `forge sync` reads exactly these flags; the handler decodes them.
  'forge sync': new Set(['project', 'pr', 'ifDue', 'intervalMinutes']),
  'coordination grants-status': new Set(['project', 'warnDays', 'nowIso']),
};

/** Refuse a key outside the command's list; the message never echoes the key or a value. */
function refuseUnknownKeys(command: string, payload: Payload): void {
  if (!Object.hasOwn(EXACT_PAYLOAD_KEYS, command)) return;
  const allowed = EXACT_PAYLOAD_KEYS[command];
  if (Object.keys(payload).some((key) => !allowed.has(key))) {
    throw new CliUsageError(`${command} was given an option it does not accept`);
  }
}

/**
 * Parse remaining tokens into a payload: flags first, `--json` overlay last.
 * Bare positional tokens are a usage error unless `allowPositional` is set,
 * so a mistyped argument never silently disappears.
 */
function parseFlags(tokens: readonly string[], options?: ParseFlagsOptions): Payload {
  const payload: Payload = {};
  const positionals: string[] = [];
  let jsonPayload: Payload | undefined;
  const rejectDuplicates = options?.rejectDuplicateFlags === true;
  const singleJson = rejectDuplicates || options?.singleJson === true;
  const flagKeys = new Set<string>();
  const singleSourceKeys = options?.singleSourceKeys ?? new Set<string>();
  const jsonSourceKeys = new Set<string>();
  const setFlag = (key: string, value: unknown): void => {
    // Plain assignment of this name makes no own key, so no later key check could see it.
    if (key === '__proto__') {
      throw new CliUsageError('A reserved option name is not accepted');
    }
    if (rejectDuplicates && flagKeys.has(key)) {
      throw repeatedOption(key);
    }
    flagKeys.add(key);
    setFlagValue(payload, key, value, options?.repeatableKeys);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--json') {
      const raw = tokens[index + 1];
      if (raw === undefined) {
        throw new CliUsageError('--json requires a JSON payload argument');
      }
      refuseOversizedJson(raw, options?.maxJsonBytes ?? MAX_JSON_PAYLOAD_BYTES);
      if (singleJson && jsonPayload !== undefined) {
        throw new CliUsageError('Option --json must not be specified more than once.');
      }
      index += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new CliUsageError(
          `--json payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new CliUsageError('--json payload must be a JSON object');
      }
      if (rejectDuplicates) {
        const duplicate = firstDuplicateJsonKey(raw);
        if (duplicate !== undefined) {
          throw new CliUsageError(`Option ${duplicate} must not be specified more than once.`);
        }
      }
      claimJsonKeys(raw, parsed, singleSourceKeys, jsonSourceKeys);
      jsonPayload = parsed as Payload;
      continue;
    }
    if (!token.startsWith('--') || token === '--') {
      if (options?.allowPositional === true) {
        positionals.push(token);
        continue;
      }
      throw new CliUsageError(`Unexpected argument: ${token}`);
    }
    const body = token.slice(2);
    const separator = body.indexOf('=');
    const key = kebabToCamel(separator === -1 ? body : body.slice(0, separator));
    if (separator !== -1) {
      setFlag(key, body.slice(separator + 1));
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined || next.startsWith('--')) {
      setFlag(key, true);
      continue;
    }
    setFlag(key, next);
    index += 1;
  }
  const twoSources = [...jsonSourceKeys].find((key) => flagKeys.has(key));
  if (twoSources !== undefined) {
    throw repeatedOption(twoSources);
  }
  if (jsonPayload !== undefined) {
    if (rejectDuplicates) {
      for (const key of Object.keys(jsonPayload)) {
        if (flagKeys.has(key)) {
          throw new CliUsageError(`Option ${key} must not be specified more than once.`);
        }
      }
    }
    // Merge through own-property definition, never `Object.assign` (or plain
    // assignment): a JSON `"__proto__"` key is an own enumerable key of the
    // parsed object, and `Object.assign` invokes the inherited prototype
    // setter for it, planting an inherited value that every own-key
    // whitelist (`Object.keys`) cannot see. Defining it as an own property
    // keeps it visible to `Object.keys`, so command groups reject it as the
    // unknown option it is.
    for (const key of Object.keys(jsonPayload)) {
      Object.defineProperty(payload, key, {
        value: jsonPayload[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  if (positionals.length > 0) {
    payload['positional'] = positionals;
  }
  return payload;
}
/** The command group token: the first argument that is not the `--state-dir` option or its value. */
function groupTokenOf(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-dir') {
      index += 1;
    } else if (!argv[index].startsWith('--state-dir=')) {
      return argv[index];
    }
  }
  return undefined;
}

/**
 * Strip the global `--state-dir <path>` / `--state-dir=<path>` option from any
 * position so it never reaches group dispatch or `parseFlags`, falling back to
 * the `FLEET_STATE_DIR` environment value when the flag is omitted. Valid
 * paths are normalized with `path.resolve`; a missing, empty or malformed
 * value is a usage error. The last occurrence wins, except when
 * `rejectDuplicate` is set (the `scorecard` group), where a second one is a
 * usage error.
 */
export function extractStateDirOption(
  argv: readonly string[],
  envStateDir?: string,
  rejectDuplicate = false,
): { readonly stateDir?: string; readonly restArgv: readonly string[] } {
  let stateDir: string | undefined;
  const restArgv: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      restArgv.push(...argv.slice(index));
      break;
    }
    if (rejectDuplicate && (token === '--state-dir' || token.startsWith('--state-dir=')) && stateDir !== undefined) {
      throw new CliUsageError('Option --state-dir must not be specified more than once.');
    }
    if (token === '--state-dir') {
      const value = argv[index + 1];
      index += 1;
      if (
        value === undefined ||
        value.trim() === '' ||
        value.startsWith('--') ||
        value.includes('\0')
      ) {
        throw new CliUsageError('Invalid --state-dir value');
      }
      stateDir = resolve(value);
      continue;
    }
    if (token.startsWith('--state-dir=')) {
      const value = token.slice('--state-dir='.length);
      if (value.trim() === '' || value.startsWith('--') || value.includes('\0')) {
        throw new CliUsageError('Invalid --state-dir value');
      }
      stateDir = resolve(value);
      continue;
    }
    restArgv.push(token);
  }
  if (stateDir === undefined) {
    const fromEnv = envStateDir?.trim();
    if (fromEnv !== undefined && fromEnv !== '') {
      stateDir = resolve(fromEnv);
    }
  }
  return { stateDir, restArgv };
}

function unknownPullRequestCount(period: unknown): unknown {
  const ciCost = (period as { ciCost?: { unknownPullRequestCount?: unknown } } | null | undefined)?.ciCost;
  return ciCost?.unknownPullRequestCount;
}

/**
 * `scorecard` exit codes: an appended or already-present row completes (0); a
 * comparison completes only with no unknown row and no unknown pull-request CI
 * cost in either period. A refusal, an unknown count that is not exactly zero
 * and any outcome this table does not know are exit 1, never success.
 */
function scorecardExitCode(result: Record<string, unknown>, outcome: string, subcommand?: string): number {
  if (subcommand === 'append') {
    return outcome === 'appended' || outcome === 'already-present' ? 0 : 1;
  }
  if (subcommand === 'seats') {
    return outcome === 'reported' ? 0 : 1;
  }
  if (subcommand === 'compare' && outcome === 'compared') {
    const counts = [result.unknownRowCount, unknownPullRequestCount(result.before), unknownPullRequestCount(result.after)];
    return counts.every((count) => count === 0) ? 0 : 1;
  }
  return 1;
}

/** Read and list subcommands whose result is a plain object with no `outcome`. */
const OUTCOME_LESS_COMMANDS: ReadonlySet<string> = new Set([
  'coordination attention-items',
  'coordination outstanding',
  'questions list',
  'merge list',
]);

/** True for a list result whose page request the use case refused. */
function isRefusedPage(result: object): boolean {
  const page = 'page' in result ? (result as { page: unknown }).page : undefined;
  return typeof page === 'object' && page !== null && 'outcome' in page && page.outcome === 'refused';
}

/** `release canary`: the code of the signal that ended it, once its result is written; else its outcome decides. */
function canaryExitCode(result: object, outcome: string): number {
  const code = 'signalExitCode' in result ? result.signalExitCode : null;
  if (code === 129 || code === 130 || code === 143) return code;
  return SUCCESS_OUTCOMES.has(outcome) ? 0 : 1;
}

/** `forge sync --if-due`: a skip that is not due or halted completes, as does a recorded run; all else is 1. */
function forgeSyncIfDueExitCode(result: unknown): number {
  if (typeof result !== 'object' || result === null) return 1;
  const { outcome, reason, syncOutcome } = result as {
    readonly outcome?: unknown;
    readonly reason?: unknown;
    readonly syncOutcome?: unknown;
  };
  if (outcome === 'skipped' && (reason === 'not-due' || reason === 'halted')) return 0;
  if (outcome === 'ran' && syncOutcome === 'recorded') return 0;
  return 1;
}

/**
 * The process exit code for one command result: only an outcome in
 * SUCCESS_OUTCOMES completes (0). A missing or non-string outcome and any
 * unrecognised outcome exit 1; the four outcome-less read/list subcommands
 * complete (0) when they return a plain object without a refused page. Exported for the CLI's
 * exit-code tests, like the helpers around it.
 */
export function exitCodeForResult(result: unknown, group?: string, subcommand?: string): number {
  if (typeof result !== 'object' || result === null) return 1;
  const outcome = 'outcome' in result ? (result as { outcome: unknown }).outcome : undefined;
  if (typeof outcome !== 'string') {
    return !Array.isArray(result) && group !== undefined && subcommand !== undefined &&
      OUTCOME_LESS_COMMANDS.has(`${group} ${subcommand}`) && !isRefusedPage(result)
      ? 0
      : 1;
  }
  if (group === 'scorecard') {
    return scorecardExitCode(result as Record<string, unknown>, outcome, subcommand);
  }
  // `questions wait` reports the settled lifecycle state itself: answered
  // and acknowledged complete the wait, while rejected, expired and
  // timeout are refusal-family exits with the state named in the body.
  if (group === 'questions' && subcommand === 'wait') {
    return outcome === 'answered' || outcome === 'acknowledged' ? 0 : 1;
  }
  // `merge decide` journals a shadow decision: only a journalled (or
  // already-journalled) decision completes; every refusal-family and
  // not-ready/budget-exhausted outcome is exit 1.
  if (group === 'merge' && subcommand === 'decide') {
    return outcome === 'journalled' || outcome === 'already-journalled' ? 0 : 1;
  }
  if (group === 'release' && subcommand === 'canary') return canaryExitCode(result, outcome);
  return SUCCESS_OUTCOMES.has(outcome) ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Command table. Each handler builds one typed request from the payload; the
// use case owns every behavioural decision.
// ---------------------------------------------------------------------------

const COMMANDS: Readonly<Record<string, Readonly<Record<string, CommandHandler>>>> = {
  decisions: decisionsCommands,
  'work-order': workOrderCommands,
  brief: briefCommands,
  capacity: capacityCommands,
  attempt: attemptCommands,
  forge: forgeCommands,
  evidence: evidenceCommands,
  knowledge: knowledgeCommands,
  coordination: coordinationCommands,
  questions: questionsCommands,
  'owner-items': ownerItemsCommands,
  merge: mergeCommands,
  relaunch: relaunchCommands,
  release: releaseCommands,
  cutover: cutoverCommands,
  scorecard: scorecardCommands,
  spend: spendCommands,
};

// ---------------------------------------------------------------------------
// `doctor`: read-only installation checks with real probes
// ---------------------------------------------------------------------------

export interface DoctorCliOptions {
  /**
   * Pre-loaded installation; the existing loader composes one when omitted.
   * A `missing` or `invalid` result is refused with exit 1, never checked.
   */
  readonly loadResult?: LoadResult;
  /** Probe implementation; the node probes compose one when omitted. */
  readonly probes?: DoctorProbes;
  /**
   * Candidate absolute paths probed for the reviewed `gh` binary when
   * node probes are composed (tests only).
   */
  readonly ghBinaryCandidates?: readonly string[];
  /**
   * Argv executor for `doctor --host` (the host probe subset and the
   * leftover-forward check); the node doctor executor composes when omitted.
   */
  readonly hostProbeExecutor?: HostProbeExecutor;
  /**
   * Container disk-quota port for the `container-disk-quota` line of a
   * lane-runner host that declares a container (AB-OP1B); the adapter over
   * the probe executor composes when omitted.
   */
  readonly containerDiskQuota?: ContainerDiskQuotaPort;
  /**
   * Minimum free fraction of the container's root quota; absent means
   * `DISK_QUOTA_MIN_HEADROOM` (10%) from @fleet/onboarding.
   */
  readonly diskQuotaMinHeadroom?: number;
  /** The resolved state directory; when set, doctor adds one state-files line. */
  readonly stateDir?: string;
}

const DOCTOR_HELP = `Usage: fleet-v2 doctor [--probe-seats] [--host <name>] [--json]

Read-only checks over the loaded installation: hosts and roles, platform
tools, configured tool versions, credential file modes (never contents), the
bundled ocm-run hash and each configured seat. With a state directory selected
(--state-dir or FLEET_STATE_DIR) it adds one line for the JSON state stores
(see fleet-v2 state check).

  --probe-seats  run each seat's one-step probe (a live model call). Seat
                 probes run from the operator's machine — the host running
                 fleet-v2 doctor — never on a remote host.
  --host <name>  run only that host's probe subset from the installation's
                 hosts entry (reachability, tool versions, worktree root,
                 loopback server, declared capabilities, the auth file),
                 plus one check for a leftover forward on a port no
                 configured host owns; never together with --probe-seats
  --json         print one JSON document per doctor line

Exit codes: 0 all PASS, 1 any FAIL or UNKNOWN — and also a missing or invalid
installation, which doctor refuses to check — 2 usage error. Without
--probe-seats every seat is reported UNKNOWN, so doctor exits 1 whenever the
installation defines seats.`;

/** Parse doctor's own flags; `--json` here selects output shape, not a payload. */
function parseDoctorFlags(tokens: readonly string[]): {
  probeSeats: boolean;
  json: boolean;
  host?: string;
} {
  let probeSeats = false;
  let json = false;
  let host: string | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--probe-seats') {
      probeSeats = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--host' || token.startsWith('--host=')) {
      const value = token === '--host' ? tokens[index + 1] : token.slice('--host='.length);
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        throw new CliUsageError(`--host requires a host name\n${DOCTOR_HELP}`);
      }
      if (token === '--host') {
        index += 1;
      }
      host = value;
      continue;
    }
    throw new CliUsageError(`Unknown doctor option: ${token}\n${DOCTOR_HELP}`);
  }
  if (host !== undefined && probeSeats) {
    throw new CliUsageError(
      `doctor --host runs one host's probes; --probe-seats belongs to the full doctor run\n${DOCTOR_HELP}`,
    );
  }
  return { probeSeats, json, host };
}

export function formatDoctorLine(doctorLine: DoctorLine): string {
  return `${doctorLine.status} ${doctorLine.scope} ${doctorLine.subject} ${doctorLine.check} — ${doctorLine.detail}`;
}

/** Run one probe; a throw becomes `undefined` and reports as unknown. */
async function probeSafely(
  run: () => Promise<{ exitCode: number | null; error?: string }>,
): Promise<{ exitCode: number | null; error?: string } | undefined> {
  try {
    return await run();
  } catch {
    return undefined;
  }
}

/**
 * One line for a leftover forward on a port no configured host owns: the
 * port next to the named host's runner port that the configuration does not
 * dial (an ssh host dials `port + 1` here, a local host dials `port` there
 * directly), checked on the orchestrator's loopback, where `ocm-run` leaves
 * `ssh -f -N` forwards behind. Nothing is removed; the detail says how to
 * close it by hand.
 */
async function unownedForwardLine(
  name: string,
  hosts: Readonly<Record<string, HostSection>>,
  executor: HostProbeExecutor,
): Promise<DoctorLine | undefined> {
  const runner = hosts[name]?.runner;
  if (runner === undefined) {
    return undefined;
  }
  const owned = new Set<number>();
  for (const host of Object.values(hosts)) {
    if (host.runner !== undefined) {
      owned.add(host.transport === 'local' ? host.runner.port : host.runner.port + 1);
    }
  }
  const port = [runner.port, runner.port + 1].find((candidate) => !owned.has(candidate));
  if (port === undefined) {
    return undefined;
  }
  const result = await probeSafely(() =>
    executor.run(['nc', '-z', '127.0.0.1', String(port)], { timeoutMs: 5_000 }),
  );
  const base = {
    scope: 'host' as const,
    subject: name,
    check: 'unowned-forward',
  };
  if (result === undefined) {
    return {
      ...base,
      status: 'UNKNOWN',
      detail: boundDoctorDetail(`127.0.0.1:${port}: the leftover-forward check could not be run`),
    };
  }
  if (result.error !== undefined) {
    return {
      ...base,
      status: 'UNKNOWN',
      detail: boundDoctorDetail(
        `127.0.0.1:${port}: the leftover-forward check could not be run (${result.error})`,
      ),
    };
  }
  if (result.exitCode === 0) {
    return {
      ...base,
      status: 'FAIL',
      detail: boundDoctorDetail(
        `127.0.0.1:${port} is listening but no configured host owns it; if it is a leftover ssh -f -N forward, close it: pgrep -f 'ssh .*-L 127.0.0.1:${port}' then kill the pid`,
      ),
    };
  }
  return {
    ...base,
    status: 'PASS',
    detail: boundDoctorDetail(
      `nothing is listening on 127.0.0.1:${port}, which no configured host owns`,
    ),
  };
}

/**
 * A non-negative safe integer read as an own data property of a plain
 * non-array record; a getter is refused, never invoked. `undefined` on
 * anything else, without throwing (AB-OP1B).
 */
function ownNonNegativeSafeInteger(source: unknown, key: string): number | undefined {
  try {
    if (typeof source !== 'object' || source === null || Array.isArray(source)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !('value' in descriptor) || 'get' in descriptor || 'set' in descriptor) {
      return undefined;
    }
    const value = descriptor.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

/** The byte counts of a `ok` container-quota result, own data descriptors only. */
function readQuotaResultNumbers(result: unknown): { readonly usedBytes: number; readonly totalBytes: number } | undefined {
  try {
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      return undefined;
    }
    const proto: unknown = Object.getPrototypeOf(result);
    if (proto !== Object.prototype && proto !== null) {
      return undefined;
    }
    const outcomeDescriptor = Object.getOwnPropertyDescriptor(result, 'outcome');
    if (outcomeDescriptor === undefined || !('value' in outcomeDescriptor) || outcomeDescriptor.value !== 'ok') {
      return undefined;
    }
    const usedBytes = ownNonNegativeSafeInteger(result, 'usedBytes');
    const totalBytes = ownNonNegativeSafeInteger(result, 'totalBytes');
    if (usedBytes === undefined || totalBytes === undefined || totalBytes <= 0 || usedBytes > totalBytes) {
      return undefined;
    }
    return { usedBytes, totalBytes };
  } catch {
    return undefined;
  }
}

/** GiB, one decimal, from a byte count. */
function gib(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(1);
}

/**
 * The `container-disk-quota` line of a lane-runner host (AB-OP1B): the
 * declared container's root quota headroom, read on the parent host through
 * the injected port. A host with no declared container is `not-checked` and
 * passes; every unreadable, malformed or hostile state is `quota-unknown`;
 * only a readable low value fails. Details carry numbers only — raw command
 * output never reaches a detail line.
 */
async function containerDiskQuotaLine(
  hostName: string,
  hostEntry: HostSection,
  options: DoctorCliOptions,
): Promise<DoctorLine> {
  const container = hostEntry.container;
  if (container === undefined) {
    return { scope: 'host', subject: hostName, check: 'container-disk-quota', status: 'PASS', detail: 'not-checked' };
  }
  // The port is read through its own data descriptor inside try/catch, so a
  // getter on `options.containerDiskQuota` is refused without ever running.
  let port: ContainerDiskQuotaPort | undefined;
  let supplied = false;
  let minHeadroom: unknown = DISK_QUOTA_MIN_HEADROOM;
  try {
    const portDescriptor = Object.getOwnPropertyDescriptor(options, 'containerDiskQuota');
    if (portDescriptor !== undefined) {
      supplied = !('value' in portDescriptor) || portDescriptor.value !== undefined;
      const candidate = 'value' in portDescriptor ? portDescriptor.value : undefined;
      if (typeof candidate === 'object' && candidate !== null) {
        const method = Object.getOwnPropertyDescriptor(candidate, 'readContainerDiskQuota');
        port =
          method !== undefined && 'value' in method && typeof method.value === 'function'
            ? (candidate as ContainerDiskQuotaPort)
            : undefined;
      }
    }
    const minDescriptor = Object.getOwnPropertyDescriptor(options, 'diskQuotaMinHeadroom');
    if (minDescriptor !== undefined) {
      minHeadroom = 'value' in minDescriptor ? (minDescriptor.value ?? DISK_QUOTA_MIN_HEADROOM) : Number.NaN;
    }
  } catch {
    port = undefined;
    supplied = true;
    minHeadroom = Number.NaN;
  }
  let result: unknown;
  try {
    if (port === undefined && !supplied) {
      const executor =
        options.hostProbeExecutor !== undefined
          ? hostProbeContainerExecutor(hostEntry, options.hostProbeExecutor)
          : executorForHost(hostEntry);
      port = new ContainerDiskQuotaAdapter({ executor });
    }
    result = port === undefined ? undefined : await port.readContainerDiskQuota({ instanceName: container });
  } catch {
    result = undefined;
  }
  const evaluated = evaluateDiskQuotaHeadroom(readQuotaResultNumbers(result), minHeadroom as number);
  if (evaluated.status === 'UNKNOWN') {
    return { scope: 'host', subject: hostName, check: 'container-disk-quota', status: 'UNKNOWN', detail: 'quota-unknown' };
  }
  const body = `${gib(evaluated.freeBytes)} GiB (${evaluated.headroomPct.toFixed(1)}%) free of ${gib(evaluated.totalBytes)} GiB`;
  if (evaluated.status === 'FAIL') {
    return { scope: 'host', subject: hostName, check: 'container-disk-quota', status: 'FAIL', detail: `quota-low: ${body}` };
  }
  return { scope: 'host', subject: hostName, check: 'container-disk-quota', status: 'PASS', detail: body };
}

/**
 * The container-quota executor built over an injected probe executor: for an
 * ssh host the argv travels wrapped as `ssh <alias> -- sh -c '<quoted argv>'`
 * after the safe-host rule; for a local host it runs as-is. An unsafe alias
 * refuses before any spawn.
 */
function hostProbeContainerExecutor(
  hostEntry: HostSection,
  probeExecutor: HostProbeExecutor,
): CommandExecutorPort {
  const runThroughProbe = async (
    argv: readonly string[],
    runOptions?: { readonly timeoutMs?: number; readonly maxBufferBytes?: number },
  ): Promise<CommandRunResult> => {
    if (hostEntry.transport === 'ssh') {
      if (hostEntry.sshAlias === undefined || !isSafeSshHost(hostEntry.sshAlias)) {
        return { exitCode: null, signal: null, stdout: '', stderr: '', error: 'unsafe ssh host' };
      }
      return await probeExecutor.run(['ssh', ...sshArgvFor(hostEntry.sshAlias, argv)], runOptions);
    }
    return await probeExecutor.run(argv, runOptions);
  };
  return { run: runThroughProbe };
}

/**
 * `doctor --host <name>` (plan section 4): the named host's own probe subset
 * through the engine's probe plan, plus the leftover-forward check. The exit
 * code is doctor's own: 0 only when every line passed.
 */
async function doctorHostCommand(
  hostName: string,
  loadResult: Exclude<LoadResult, { status: 'invalid' }>,
  io: CliIo,
  json: boolean,
  executor: HostProbeExecutor,
  options: DoctorCliOptions = {},
): Promise<number> {
  const installation = loadResult.installation;
  if (installation.schemaVersion !== 2 || installation.hosts === undefined) {
    io.stderr('doctor --host needs a schema version 2 installation with named hosts\n');
    return 1;
  }
  const hosts = installation.hosts;
  const hostEntry = Object.hasOwn(hosts, hostName) ? hosts[hostName] : undefined;
  if (hostEntry === undefined) {
    io.stderr(`no host named '${hostName}' is configured in the installation\n`);
    return 1;
  }
  const laneRunnerName = resolveInstallationHostForRole(installation, 'lane-runner');
  const laneRunnerHost = laneRunnerName !== undefined ? hosts[laneRunnerName] : undefined;
  const runner = hostEntry.runner;
  const spec: HostProbeSpec = {
    name: hostName,
    transport: hostEntry.transport,
    ...(hostEntry.sshAlias !== undefined ? { sshAlias: hostEntry.sshAlias } : {}),
    worktreeRoot: hostEntry.worktreeRoot,
    ...(hostEntry.tmpDir !== undefined ? { tmpDir: hostEntry.tmpDir } : {}),
    ...(hostEntry.roles.includes('lane-runner') ? { isLaneRunner: true } : {}),
    ...(runner !== undefined
      ? {
          runner: {
            kind: runner.kind,
            port: runner.port,
            ...(runner.authFile !== undefined ? { authFile: runner.authFile } : {}),
            ...(runner.capabilities !== undefined
              ? { capabilities: runner.capabilities }
              : {}),
            ...(runner.gateSlot !== undefined ? { gateSlot: runner.gateSlot } : {}),
          },
        }
      : {}),
    ...(hostEntry.roles.includes('verifier') &&
    laneRunnerName !== undefined &&
    laneRunnerHost !== undefined
      ? {
          laneRunnerWorktreeRoot: {
            hostName: laneRunnerName,
            worktreeRoot: laneRunnerHost.worktreeRoot,
          },
        }
      : {}),
  };
  const lines = await probeHost(spec, executor);
  if (hostEntry.hostd !== undefined) {
    const hostdResult = await probeHostd(
      {
        host: hostEntry.sshAlias ?? hostName,
        mode: hostEntry.hostd.mode,
        ...(hostEntry.hostd.sshAlias !== undefined ? { sshAlias: hostEntry.hostd.sshAlias } : {}),
      },
      executor,
    );
    lines.push(hostdVerdict(hostName, hostdResult));
  }
  if (hostEntry.roles.includes('lane-runner')) {
    lines.push(await containerDiskQuotaLine(hostName, hostEntry, options));
  }
  const unowned = await unownedForwardLine(hostName, hosts, executor);
  if (unowned !== undefined) {
    lines.push(unowned);
  }
  for (const doctorLine of lines) {
    io.stdout(json ? `${JSON.stringify(doctorLine)}\n` : `${formatDoctorLine(doctorLine)}\n`);
  }
  return doctorExitCode(lines);
}

/**
 * Run the doctor engine over the installation and print one line per check.
 * The exit code follows `doctorExitCode`: 0 only when every line passed. A
 * missing or invalid installation is refused with exit 1, not a usage error.
 */
function isHelpToken(token: string | undefined): boolean {
  return token === 'help' || token === '--help' || token === '-h';
}

/**
 * CB17: the free-seat lines for the registered projects (read-only over the state directory). A store
 * that cannot be read is one UNKNOWN line, never a silent pass.
 */
async function freeSeatDoctorLines(stateDir: string, model: FleetInstallationModel): Promise<DoctorLine[]> {
  try {
    const profiles = await new ProjectProfileRepositoryAdapter({ stateDir, readOnly: true }).listProfiles();
    return freeSeatProjectLines(model, profiles);
  } catch {
    return [
      {
        scope: 'seat',
        subject: stateDir,
        check: 'free-seat-eligibility',
        status: 'UNKNOWN',
        detail: 'the project profiles could not be read',
      },
    ];
  }
}

export async function doctorCommand(
  argv: readonly string[],
  io: CliIo,
  options: DoctorCliOptions = {},
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${DOCTOR_HELP}\n`);
    return 0;
  }
  const { probeSeats, json, host } = parseDoctorFlags(argv);
  const loadResult = options.loadResult ?? loadInstallation();
  if (loadResult.status === 'invalid') {
    io.stderr(`installation invalid (${loadResult.file}):\n`);
    for (const error of loadResult.errors) {
      io.stderr(`${error}\n`);
    }
    io.stderr('doctor refuses to run checks against an invalid installation\n');
    return 1;
  }
  if (loadResult.status === 'absent') {
    io.stderr('installation missing: doctor has no installation to check\n');
    return 1;
  }
  if (host !== undefined) {
    // One host's own probe subset, never the seat probes: those belong to
    // the full sweep and run from the operator's machine.
    const executor = options.hostProbeExecutor ?? createNodeDoctorExecutor();
    return doctorHostCommand(host, loadResult, io, json, executor, options);
  }
  const probes =
    options.probes ??
    createNodeDoctorProbes(
      options.ghBinaryCandidates !== undefined
        ? { ghBinaryCandidates: options.ghBinaryCandidates }
        : undefined,
    );
  const lines: DoctorLine[] = [];
  for await (const doctorLine of runDoctor(loadResult, probes, {
    probeSeats,
    // H3b: the routing check inspects the operator's environment; the engine
    // itself never reads process.env.
    env: process.env,
    // E4-1: the notifications check reports for this platform; the engine
    // itself never reads process.platform.
    platform: process.platform,
  })) {
    lines.push(doctorLine);
    io.stdout(json ? `${JSON.stringify(doctorLine)}\n` : `${formatDoctorLine(doctorLine)}\n`);
  }
  if (options.stateDir !== undefined) {
    const stateLine = await stateDoctorLine(options.stateDir);
    lines.push(stateLine);
    io.stdout(json ? `${JSON.stringify(stateLine)}\n` : `${formatDoctorLine(stateLine)}\n`);
    for (const projectLine of await freeSeatDoctorLines(options.stateDir, loadResult.model)) {
      lines.push(projectLine);
      io.stdout(json ? `${JSON.stringify(projectLine)}\n` : `${formatDoctorLine(projectLine)}\n`);
    }
  }
  return doctorExitCode(lines);
}

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

const QUESTIONS_HELP = `Usage: fleet-v2 questions <subcommand> [flags]

Owner questions the orchestrator asks the owner to answer. A two-way question
is answered here; a one-way question is answered only by the owner's signed
decision file for its linked request, which 'questions sync' and 'questions
wait' pick up. An answer records advice and unblocks; it grants nothing,
fires no action and touches no coordination request.

  ask --file <path>              record one new question from a JSON file
                                 carrying questionId, askedBy, title, body,
                                 options, recommendation, and optionally
                                 doorKind ('two-way' is the only door this
                                 CLI can answer), linkedRequestId, blocks
                                 and expiresAt
  list [--state <s>] [--since <iso>] [--limit <n>] [--before <id>]
                                 list questions, optionally only one state
                                 (open, answered, rejected, expired,
                                 acknowledged) and/or asked at or after an
                                 ISO timestamp with an explicit zone
                                 (e.g. 2026-10-16T08:00:00Z or +02:00).
                                 One page is printed, newest first: --limit
                                 (1 to 500) sets its size and is 100 when
                                 omitted. page.nextBefore is the --before
                                 value of the next page, or null at the end;
                                 --before alone reads the next page at the
                                 default size
  digest                         print a short list of the open questions
                                 that still need the owner; takes no flags
  show <id>                      print one question's full record
  answer <id> --revision <n>     answer a two-way question at the revision
                                 you saw, with exactly one of:
    --accept                       record the recommended option
    --reject [--reason <text>]     reject it, with an optional reason
    --option <id> [--text <text>]  answer with another option and free text
  sync                           re-read every open one-way question's linked
                                 signed decision and settle answered/rejected
  expire                         settle two-way questions past their expiry:
                                 one with a default that applies is answered
                                 with it, one whose default waits for the
                                 owner stays open and is listed as overdue,
                                 and one without a default moves to expired,
                                 stays blocking and is re-asked. A one-way
                                 question is never expired
  acknowledge <id> --by <name>   record that the asker acted on the answer
  wait <id> [--max 30m] [--interval 15s]
                                 poll until the question settles, syncing
                                 one-way questions each round; exits 0
                                 answered/acknowledged, 1 rejected/expired/
                                 timeout (the JSON body says which)

Durations take a unit of ms, s, m or h. Exit codes: 0 completed,
1 refused/rejected/blocked/unknown/not-found, 2 usage error.`;

const HELP_TEXT = `fleet-v2 — Fleet CLI operator driver across the four bounded contexts.

Usage: fleet-v2 [--state-dir <path>] <command> <subcommand> [--json '<payload>'] [--flag value ...]

Global state option: --state-dir <path> (or the FLEET_STATE_DIR environment
variable) selects the directory that backs durable CLI state; it may appear
in any position, and every store is in-memory when neither is given.

Pass the full typed request as one JSON object with --json, or supply fields
as --kebab-case flags (arrays as comma-separated values). The typed result
prints to stdout as one JSON document.

doctor prints one check per line (JSON documents with --json). Without
--probe-seats every seat is UNKNOWN, so doctor exits 1 when seats exist.
doctor --host <name> prints only that host's probe subset.

The hosts group manages the installation file's named hosts: list, add,
edit, remove and rename, each write confirmed and compare-and-swapped, and
shows or installs the user-scope daemon scheduler units from the daemon
section.

The seats group lists the installation file's seats, checks them with the
loader and the doctor's seat probes (seats list, seats check), and shows or
changes policy.useFreeSeats: seats free-tier status|on|off, each change
confirmed and compare-and-swapped. seats show prints the seat catalogue and
seats next the seat the next selection would take, both without writing; seats
take takes one rotation ticket and prints the seat for a review.

The policy group shows or changes policy.autoMerge: policy auto-merge status|on|off,
each change confirmed and compare-and-swapped.

The projects group lists, shows, probes, registers, adopts, edits and retires
project profiles; every change is confirmed unless --yes is given.

init sets up a fresh installation file non-interactively (every step is a
flag); run 'fleet-v2 init --help' for its flags.

state check reads every JSON state store under the state directory and reports
ok, missing, unreadable or invalid record per file; it never writes. state
restore replaces a missing or unreadable store from a quarantine copy after
confirmation; it is CLI only. state compact removes finished attempt, journal
and reservation records no live run references, keeps the last five
pre-compaction copies in quarantine and checks the stores before and after.

A seat plan lists ordered seats per role (first-pass, fix, review). brief
prepare --seatPlanFromInstallation builds it from the installation's chains;
attempt fix rotates to the next eligible fix seat and skips seats whose
health is unhealthy; attempt next-seat --role fix|review shows the next one,
and only the latest attempt of a work order may be named.

The conductor group shows lane runs and records a halt, a run stop or a
resume; the driver obeys the records. Run 'fleet-v2 conductor --help'.

The telemetry group exports run telemetry spans (a run, a work order or a
time window) to the collector route, or prints them with a dry run, and shows
the configuration status. Run 'fleet-v2 telemetry --help'.

The orchestrator group registers an orchestrator session (attach), lists the
sessions (status) and lists queued web requests as data (pending); tick runs one
read-only shadow tick and ticks lists or shows the tick journal. Run
'fleet-v2 orchestrator --help'.

The killall group stops every running lane, pauses the merge train and sets the
killall halt marker; --lift clears the pause then the marker. Run
'fleet-v2 killall --help'.

The lifecycle group reports, read-only, the drain marker, the last lifecycle
operation of each scope and the two halt markers. No admission path reads the
drain marker yet. Run 'fleet-v2 lifecycle --help'.

The cutover group reports the shadow comparison of the fleet-v2 merge queue
against the shell train's recorded queue for one repository (read-only, ids and
codes only), and moves the cutover record: 'switch' is the one-way door through
the shadow criteria evidence, and 'retire' closes the record after the 14-day
rollback window. Run 'fleet-v2 cutover --help'.
The report group prints read-only JSON reports: 'weekly' is the run-journal
service report for the trailing 7 days, 'lane-usage' is the lane usage cost
report over a bounded window and 'change-cost' is the cost of each merged change. Run 'fleet-v2 report --help'.

The spend group works on the spend ledger's pending markers: 'markers' lists a
month's appends still marked as pending and whether each has a stored row, and
'clear-marker' removes one that is at least five minutes old, so that the
month is counted from its stored rows; one with no stored row needs
--allow-unrecorded. Each removal is recorded in the state directory.

The progress command prints the read-only feature-progress view of the imported
lane plans: each feature set with percent done and lane counts. It writes
nothing and never calls a forge. Run 'fleet-v2 progress --help'.

The board group prints the read-only work board: one line per source reading
and the four columns (Done, Waiting, In flight, Queued), with stored forge
observations included. 'board lane <ref>' prints one lane card with its
waits-on lines. It writes nothing and never calls a forge. Run
'fleet-v2 board --help'.

The relaunch group reports what a relaunch would find and, under an owner
grant, applies it. relaunch inventory lists, per lane host, the registered
clones' worktrees, the runner's state per worktree directory, the conductor's
status and each lane's population (conducted, attempt-recorded, unrecorded).
relaunch plan orders the relaunch of those lanes and stores one immutable plan
by digest. relaunch request-grant derives the digest-bound relaunch:apply
owner grant coordinates (request id, grant id and the exact request, sign and
resolve commands) from a plan digest. relaunch apply is dry-run by default:
it reports what the stored plan would do and mutates nothing; --apply
--grant <id> applies one wave, with --save-inputs and --adopt-inputs as JSON
arrays of per-lane facts and --now / --deadline as ISO instants.

The runners group lists the runners of the operator's runner registry with the age of
their last pull, read from GET /v1/runners (read-only): runners list [--json]. It is
unknown, and exits 1, when any registered runner has no heartbeat age. runners doctor
[--json] runs the registry health checks and prints one doctor line per check; the
credential-mode line is never probed there, stays UNKNOWN and does not change the
verdict. Run 'fleet-v2 runners --help'.

The tui group opens the shared terminal shell: Runs and To-do are read in-process from the local state stores; Questions and Permissions read and, after an explicit confirmation, answer two-way questions and give permission verdicts over /v1 when FLEET_API_URL is set; Watch reads one lane run's redacted output incrementally and is strictly read-only. Run 'fleet-v2 tui --help'.

The lane group runs the lane diff check over one worktree (read-only, findings
carry path, line and rule name only): lane diff-check <worktree>
--allowed-path-prefixes '<json array>' [--base <value>]
[--policy-protected-paths '<json array>']. Only a 40-digit lowercase hex base
sha enables the base-line allowance; any other base value is never a clean
exit. Run 'fleet-v2 lane diff-check --help'.

Commands:
  work-order register|inspect|close|stale|rerun|held|drop-held
  work-order register ... [--brief-request <file>]   refuse the order when a start would refuse this brief
  work-order size --tier 1|2 [--model <id>] [--owned-paths <a,b>] [--changed-lines <n>] [--brief <file>] [--read-tokens <n>]
  doctor [--probe-seats] [--host <name>] [--json]
  setup --ui [--web-port <n>]
  hosts list|add|edit|remove|rename|daemon|show
  seats list|check|free-tier [status|on|off] [--yes] | observe --seat <seatId> --outcome <outcome> (--attempt <id> | --review-request <id>) [--dry-run]
  seats show [--json] | next --projectId <id> --role <first-pass|fix|review> [--kind <kind>] [--workOrderId <id>] [--attemptId <id>] [--round <n>] [--json]
  seats take --role <review|pre-merge> --workOrder <id> --kind <kind> [--json]
  policy auto-merge [status|on|off] [--allow-high-risk true|false] [--on-blocked ask-owner|hold] [--yes]
  projects list|show|probe|add|adopt|edit|retire
  init [--profile single|multi] [--tools <a,b>] ... [--yes]
  state check|restore|compact
  conductor status|halt|stop|resume|start|run
  conductor watch <runId>
  daemon tick|status|pause|resume
  sentinel invariants [--json] [--doctor]
  alerts tick|status|test [--json]
  optimizer plan [--json]
  runners list|doctor [--json]
  hostd render-config --host <name>
  config check <file>
  telemetry export|status
  orchestrator attach|status|pending|tick|ticks
  killall [--lift]
  lifecycle status
  report weekly
  report lane-usage [--since <ISO>] [--until <ISO>] [--infra-usd-per-hour <n>] [--infra-rate-source <label>] [--infra-usd-measured <n>] [--infra-minutes <n>]
  report change-cost --input <file> [--since <ISO>] [--until <ISO>]
  trial assign --trial <name> --arms <a,b[,c]> --work-order <id> | list --trial <name>
  relaunch inventory [--host <name>]
  relaunch plan [--host <name>] [--max-active-runs <n>] [--dispatch-stagger-ms <ms>] [--deadline <iso>] [--now <iso>]
  relaunch request-grant --plan-digest <64 hex> --policy-revision <revision> [--now <iso>]
  relaunch apply --plan-digest <64 hex> [--apply --grant <id>] [--save-inputs <json>] [--adopt-inputs <json>] [--now <iso>] [--deadline <iso>]
  release install|swap|rollback --root <path> [--sha <40 hex>] [--source <path>] [--keep <n>] [--apply --project <id>]
  merge decide --repository owner/repo --pull-request <n> --head <40 hex> [--base main|chain/<name>] [--timeout <duration>]
  merge import --repository owner/repo --legacy-state-dir <path> [--apply --grant <id> --project <id>] (no --authority)
  cutover shadow report --repository owner/repo --legacy-state-dir <path>
  cutover shadow record-day --repository owner/repo --legacy-state-dir <path> [--day YYYY-MM-DD]
  cutover shadow attest --fact <id> --note <text> --expected-revision <n> --operation-id <id> --authority <label> [--evidence <text>] [--deadline-iso <iso>]
  cutover rollback --expected-revision <n> --operation-id <id> [--now-iso <iso>] [--deadline-iso <iso>]
  cutover switch --expected-revision <n> --operation-id <id> --relaunch-plan-digest <64 hex> [--now-iso <iso>] [--deadline-iso <iso>]
  cutover release-shell --expected-revision <n> [--now-iso <iso>] [--deadline-iso <iso>]
  cutover retire --expected-revision <n> --operation-id <id> [--now-iso <iso>] [--deadline-iso <iso>]
  scorecard append --run-id <id> [--now-iso <iso>]
  scorecard compare --split <date|iso> [--from <date|iso>] [--to <date|iso>] [--budget-ms <ms>]
  scorecard seats [--min-sample <n>]
  spend markers --month <YYYY-MM>
  spend clear-marker --month <YYYY-MM> --marker <64 hex> [--allow-unrecorded]
  progress [--project <id>]... [--now <iso>] [--json]
  board [--project <id>] [--column done|in-flight|queued|waiting] [--plan <id>] [--package <name>] [--tier 0|1|2] [--since <iso>] [--json]
  board lane <ref> [--json]
  lane diff-check <worktree> --allowed-path-prefixes '<json array>' [--base <value>]
  tui [--thread-id <id>] [--run-id <id>]
  brief prepare --acceptanceSpec '<json>' [--allowedPathPrefixes '["packages/x/src"]'] [--seatPlan '<json>' | --seatPlanFromInstallation] [--firstPassSeat auto]
  capacity reserve
  attempt dispatch|reconcile|stop|collect|usage|fix|next-seat|accept|auto-merge|cancel-prepared|explain
  forge execute
  forge threads list|reply|resolve --repository owner/repo --pull-request-number <n> [--thread-id <id>] [--body-file <path>] [--yes]
  forge sync [--project <id>] [--pr <owner/repo>#<n>] [--if-due] [--interval-minutes <n>]
  evidence request-verification|record-verification|request-review|record-review|disposition|assess|inspect
  knowledge capture-notes|check-claim|decide|publish|propose-context|select-context|candidates|record-reuse|supersede
  decisions report --consumer knowledge-ranking
  coordination register-profile|capabilities-grant|capabilities|request-decision|resolve-auth|consume-auth|publish-observation|attention|attention-items|attention-dismiss|send-relay|ack-relay|outstanding|sign-decision|owner-key
    (sign-decision --pre-sign --action-scope merge:import-shadow --repository <owner/repo> --project <id> --expires-at <iso> --key <path> --yes pre-signs the standing grant before request-decision)
    (owner-key init --out <path> generates a 0600 Ed25519 owner key file; owner-key public --key <path> derives the public key)
  questions ask|list|show|digest|answer|sync|expire|acknowledge|wait
  owner-items add|list|resolve|withdraw
  todo [--project <id>] [--kind <kind>] [--all] [--json] [--digest [--since <iso>]]
  plan import|check|link-pr|declare|brief-check|list
  help | --help

Exit codes: 0 completed, 1 refused/rejected/blocked/unknown result, 2 usage error.`;

/** UTF-16 code-unit order: identical to the default sort(), stated explicitly (Sonar S2871). */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function groupHelp(group: string): string {
  const subcommands = Object.keys(COMMANDS[group] ?? {}).sort(compareCodeUnits);
  return `Usage: fleet-v2 ${group} <subcommand> [--json '<payload>'] [--flag value ...]\nSubcommands: ${subcommands.join(', ')}\nSee: fleet-v2 --help`;
}

interface TableCommand {
  readonly subcommand: string;
  readonly handler: CommandHandler;
  readonly rest: readonly string[];
}

/** Pick the subcommand of a `COMMANDS` group; `null` after reporting a usage error. Needs no runtime. */
function selectTableCommand(group: string, tokens: readonly string[], io: CliIo): TableCommand | null {
  if (tokens.length === 0 || tokens[0].startsWith('--')) {
    io.stderr(`${groupHelp(group)}\n`);
    return null;
  }
  const [subcommand, ...rest] = tokens;
  const subcommands = COMMANDS[group];
  if (!Object.hasOwn(subcommands, subcommand)) {
    io.stderr(`Unknown ${group} subcommand: ${subcommand}\n${groupHelp(group)}\n`);
    return null;
  }
  return { subcommand, handler: subcommands[subcommand], rest };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/**
 * The daemon branch's own load-and-compose step: `loadInstallation()` runs
 * inside this function, an invalid load result composes WITHOUT an
 * installation (so no pinned owner key exists at all), and a valid one
 * composes WITH the installation's owner section. Exported so the daemon
 * branch and its tests share one real code path.
 */
export function composeDaemonRuntimeFromInstallation(
  stateDir: string | undefined,
  onOwnerKeyWarning: (message: string) => void,
): FleetCliRuntime {
  const loadResult = loadInstallation();
  return createFleetCliRuntime(
    loadResult.status === 'invalid'
      ? {
          stateDir,
          loadInstallationForMergePolicy: () => loadResult,
          onOwnerKeyWarning,
        }
      : {
          stateDir,
          installation: loadResult.installation,
          loadInstallationForMergePolicy: () => loadInstallation(),
          onOwnerKeyWarning,
        },
  );
}

function composeInstalledRuntime(stateDir: string | undefined, io: CliIo): FleetCliRuntime | null {
  const loadResult = loadInstallation();
  if (loadResult.status === 'invalid') {
    io.stderr(`installation invalid (${loadResult.file}):\n`);
    for (const error of loadResult.errors) {
      io.stderr(`${error}\n`);
    }
    return null;
  }
  return createFleetCliRuntime({
    stateDir,
    installation: loadResult.installation,
    onOwnerKeyWarning: (message) => io.stderr(`${message}\n`),
  });
}

/** `todo` and `board` refuse a missing state directory rather than creating it and reading it as empty. */
function openExistingStateRuntime(
  command: 'todo' | 'board',
  stateDir: string | undefined,
  io: CliIo,
  injected: FleetCliRuntime | undefined,
): FleetCliRuntime | null {
  if (stateDir !== undefined && !(existsSync(stateDir) && statSync(stateDir).isDirectory())) {
    io.stderr('--state-dir must name an existing directory\n');
    return null;
  }
  if (injected !== undefined) {
    return injected;
  }
  if (stateDir === undefined) {
    const view = command === 'todo' ? 'list' : 'board';
    io.stderr(`${command}: no state directory is set: the ${view} is held in memory and is therefore empty\n`);
  }
  return composeInstalledRuntime(stateDir, io);
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = processIo,
  runtime?: FleetCliRuntime,
  doctorOptions?: DoctorCliOptions,
  hostsOptions?: HostsCliOptions,
  initOptions?: InitCliOptions,
  seatsOptions?: SeatsCliOptions,
  projectsOptions?: ProjectsCliOptions,
  stateOptions?: StateCliOptions,
  conductorOptions?: ConductorCliOptions,
  policyOptions?: PolicyCliOptions,
  telemetryOptions?: TelemetryCliOptions,
  reportOptions?: ReportCliOptions,
  killallOptions?: KillallCliOptions,
  daemonOptions?: DaemonCliOptions,
  tuiOptions?: TuiCommandOptions,
  planOptions?: PlanCliOptions,
  ownerItemsOptions?: OwnerItemsCliOptions,
  orchestratorOptions?: OrchestratorCliOptions,
  sentinelOptions?: SentinelCliOptions,
  runnersOptions?: RunnersCliOptions,
  optimizerOptions?: OptimizerCliOptions,
  lifecycleOptions?: LifecycleCliOptions,
  todoOptions?: TodoCliOptions,
  setupOptions?: SetupCliOptions,
  trialOptions?: TrialCliOptions,
  alertsOptions?: AlertsCliOptions,
): Promise<number> {
  try {
    const { stateDir, restArgv } = extractStateDirOption(
      argv,
      process.env.FLEET_STATE_DIR,
      groupTokenOf(argv) === 'scorecard',
    );
    if (restArgv.length === 0) {
      io.stderr(`${HELP_TEXT}\n`);
      return 2;
    }
    // The doctor reads the installation itself and refuses a missing or
    // invalid one with exit 1; it never composes the state-backed runtime.
    const group = restArgv[0];
    // The top-level help needs no file, state or runtime.
    if (isHelpToken(group)) {
      io.stdout(`${HELP_TEXT}\n`);
      return 0;
    }
    // `setup` checks the production builds and runs the local setup children
    // itself; it never reads or composes the installation.
    if (group === 'setup') {
      return await setupCommand(restArgv.slice(1), io, {
        ...setupOptions,
        stateDir: setupOptions?.stateDir ?? stateDir,
      });
    }
    if (group === 'doctor') {
      return await doctorCommand(restArgv.slice(1), io, { ...doctorOptions, stateDir: doctorOptions?.stateDir ?? stateDir });
    }
    // The hosts group manages the installation file itself on the shared
    // onboarding engine; it reads the file and composes only the state-backed
    // stores remove's live-work check needs.
    if (group === 'hosts') {
      const hostsStateDir = hostsOptions?.stateDir ?? stateDir;
      return await hostsCommand(restArgv.slice(1), io, { ...hostsOptions, stateDir: hostsStateDir });
    }
    // `init` manages the installation file itself on the shared onboarding
    // engine; it reads the file and composes no state-backed stores.
    if (group === 'init') {
      return await initCommand(restArgv.slice(1), io, initOptions ?? {});
    }
    // The seats group manages the free-tier flag on the shared onboarding
    // engine; `seats observe` (SR6) records through the composed runtime's
    // execution stack, and `show`, `next` and `take` answer through it. A help
    // request, a usage error of those three and already-provided ports (tests)
    // compose nothing.
    if (
      group === "seats" &&
      !seatsSelectionNeedsRuntime(restArgv.slice(1), seatsOptions) &&
      (restArgv[1] !== "observe" ||
        restArgv.length === 2 ||
        restArgv.slice(2).some(isHelpToken) ||
        seatsOptions?.recordSeatObservation !== undefined)
    ) {
      return await seatsCommand(restArgv.slice(1), io, seatsOptions ?? {});
    }
    // The policy group manages the auto-merge policy on the shared onboarding engine.
    if (group === 'policy') {
      return await policyCommand(restArgv.slice(1), io, policyOptions ?? {});
    }
    // `state` reads the store files directly and never composes the runtime
    // or loads the installation; it is CLI-only (owner decision D4).
    if (group === 'state') {
      return await stateCommand(restArgv.slice(1), io, { ...stateOptions, stateDir: stateOptions?.stateDir ?? stateDir });
    }
    // The questions group carries its own help block; a help request never
    // composes the runtime and never counts as a usage error.
    if (
      group === 'questions' &&
      // Only the help positions count (`questions --help`, `questions answer --help`):
      // a free-text flag value such as `--reason -h` must never be read as help.
      (isHelpToken(restArgv[1]) || (restArgv.length === 3 && isHelpToken(restArgv[2])))
    ) {
      io.stdout(`${QUESTIONS_HELP}\n`);
      return 0;
    }
    // The orchestrator group answers help before anything is loaded.
    if (group === 'orchestrator' && orchestratorHelpRequested(restArgv.slice(1))) {
      io.stdout(`${ORCHESTRATOR_HELP}\n`);
      return 0;
    }
    // `killall` halts active lane workers and pauses the train directly
    // through its state-backed stores; it never composes the runtime or
    // loads the installation.
    if (group === 'killall') {
      return await killallCommand(restArgv.slice(1), io, {
        ...killallOptions,
        stateDir: killallOptions?.stateDir ?? stateDir,
      });
    }
    if (group === 'lifecycle') {
      return await lifecycleCommand(restArgv.slice(1), io, { stateDir: lifecycleOptions?.stateDir ?? stateDir });
    }
    if (group === 'todo') {
      return await todoCommand(restArgv.slice(1), io, () => openExistingStateRuntime('todo', stateDir, io, runtime), todoOptions);
    }
    // `board` is read-only too: help and usage errors compose nothing, and a
    // missing state directory is refused before anything is composed.
    if (group === 'board') {
      return await boardCommand(restArgv.slice(1), io, () => openExistingStateRuntime('board', stateDir, io, runtime));
    }
    // `trial` manages its own state directory record; it composes no runtime or installation.
    if (group === 'trial') {
      return await trialCommand(restArgv.slice(1), io, {
        ...trialOptions,
        stateDir: trialOptions?.stateDir ?? stateDir,
      });
    }
    // The hostd group prints one host's agent configuration from the installation; it composes no runtime and opens no connection.
    if (group === 'hostd') {
      if (hostdHelpRequested(restArgv.slice(1))) {
        io.stdout(`${HOSTD_HELP}\n`);
        return 0;
      }
      return await hostdCommand(
        restArgv.slice(1),
        io,
        doctorOptions?.loadResult !== undefined ? { loadResult: doctorOptions.loadResult } : {},
      );
    }
    // The config group validates one candidate installation file through the
    // loader; it composes no runtime, takes no conductor lock and writes
    // nothing. Help is answered before anything is loaded.
    if (group === 'config') {
      if (configCheckHelpRequested(restArgv.slice(1))) {
        io.stdout(`${CONFIG_CHECK_HELP}\n`);
        return 0;
      }
      return await configCheckCommand(restArgv.slice(1), io, {});
    }
    // The optimizer group composes only the read-only optimizer ports; it never composes the runtime or takes the conductor driver lock.
    if (group === 'optimizer') {
      if (optimizerHelpRequested(restArgv.slice(1))) {
        io.stdout(`${OPTIMIZER_HELP}\n`);
        return 0;
      }
      return await optimizerCommand(restArgv.slice(1), io, {
        ...optimizerOptions,
        stateDir: optimizerOptions?.stateDir ?? stateDir,
      });
    }
    // The sentinel group never composes the runtime or takes the conductor driver lock; the invariant pass is read-only, and only the opt-in --doctor step records a finding and an attention item.
    if (group === 'sentinel') {
      if (sentinelHelpRequested(restArgv.slice(1))) {
        io.stdout(`${SENTINEL_HELP}\n`);
        return 0;
      }
      return await sentinelCommand(restArgv.slice(1), io, {
        ...sentinelOptions,
        stateDir: sentinelOptions?.stateDir ?? stateDir,
      });
    }
    // `progress --help` needs no runtime: answer it before composing one, so an
    // invalid installation file cannot turn a help request into a usage error.
    if (group === 'progress' && progressHelpRequested(restArgv.slice(1))) {
      io.stdout(`${PROGRESS_HELP}\n`);
      return 0;
    }
    // The alerts group composes only the alert state store, attention store and ntfy adapter;
    // it never composes the runtime or takes the conductor driver lock.
    if (group === 'alerts') {
      if (alertsHelpRequested(restArgv.slice(1))) {
        io.stdout(`${ALERTS_HELP}\n`);
        return 0;
      }
      return await alertsCommand(restArgv.slice(1), io, {
        ...alertsOptions,
        stateDir: alertsOptions?.stateDir ?? stateDir,
      });
    }
    // The runners group reads the runner registry file and `GET /v1/runners`; it never composes the runtime or loads the installation.
    if (group === 'runners') {
      if (runnersHelpRequested(restArgv.slice(1))) {
        io.stdout(`${RUNNERS_HELP}\n`);
        return 0;
      }
      return await runnersCommand(restArgv.slice(1), io, {
        ...runnersOptions,
        ...(stateDir === undefined ? {} : { stateDir: runnersOptions?.stateDir ?? stateDir }),
      });
    }
    // The daemon group answers help before anything is loaded, and resolves its
    // own runtime so an invalid installation file never reaches the generic
    // "installation invalid (<file>)" refusal (which echoes a path) and never
    // blocks `daemon pause` / `daemon resume`: the merge policy is simply unknown.
    if (group === 'daemon') {
      if (daemonHelpRequested(restArgv.slice(1))) {
        io.stdout(`${DAEMON_HELP}\n`);
        return 0;
      }
      let daemonRuntime: FleetCliRuntime;
      if (runtime !== undefined) {
        daemonRuntime = runtime;
      } else {
        daemonRuntime = composeDaemonRuntimeFromInstallation(stateDir, (message) =>
          io.stderr(`${message}\n`),
        );
      }
      return await daemonCommand(restArgv.slice(1), io, daemonRuntime, {
        ...daemonOptions,
        stateDir: daemonOptions?.stateDir ?? stateDir,
      });
    }
    // The lane group runs the lane diff check directly through its adapter;
    // it never composes the runtime or loads the installation, so a bad
    // installation cannot block it and no installation path is printed.
    if (group === 'lane') {
      // `diff-check` is the lane group's only subcommand and the parser takes
      // the worktree as its first positional, so the subcommand token must be
      // stripped here; leaving it in made every real invocation a usage error.
      const laneRest = restArgv[1] === 'diff-check' ? restArgv.slice(2) : restArgv.slice(1);
      return await laneCommand(laneRest, io);
    }
    // `coordination owner-key` (KEY1b) manages the owner's private key file
    // directly; it never composes the runtime or loads the installation, so
    // key generation works before any installation file exists.
    if (group === 'coordination' && restArgv[1] === 'owner-key') {
      return await ownerKeyCommand(restArgv.slice(2), io, stateDir);
    }
    // `plan --help` needs no runtime: answer it before composing one, so a bad
    // installation cannot turn a help request into a usage error.
    if (group === 'plan') {
      const planHelpExit = planHelpOnly(restArgv.slice(1), io);
      if (planHelpExit !== undefined) {
        return planHelpExit;
      }
    }
    // A table group's own help request needs no runtime: answer it before
    // the scorecard state-directory check and before composing a runtime or
    // loading the installation.
    if (
      Object.hasOwn(COMMANDS, group) &&
      restArgv.length === 2 &&
      isHelpToken(restArgv[1])
    ) {
      io.stdout(`${groupHelp(group)}\n`);
      return 0;
    }
    // A `scorecard` `--state-dir` that is not an existing directory is refused
    // before anything is composed or run, so the scorecard adapter never
    // creates the path and `compare` never reads a missing directory as an
    // absent scorecard.
    if (group === 'scorecard' && stateDir !== undefined && !(existsSync(stateDir) && statSync(stateDir).isDirectory())) {
      io.stderr('--state-dir must name an existing directory\n');
      return 2;
    }
    // A missing or unknown subcommand of a table group is a usage error whatever the installation says.
    const tableCommand = Object.hasOwn(COMMANDS, group)
      ? selectTableCommand(group, restArgv.slice(1), io)
      : undefined;
    if (tableCommand === null) {
      return 2;
    }
    // `forge sync` parses and validates its flags before composing the runtime,
    // so a malformed option is a usage error that reads neither the installation
    // nor the state.
    let forgeSyncPayload: Payload | undefined;
    if (group === 'forge' && tableCommand?.subcommand === 'sync') {
      const payload = parseFlags(tableCommand.rest);
      refuseUnknownKeys('forge sync', payload);
      if (Object.hasOwn(payload, 'ifDue') || Object.hasOwn(payload, 'intervalMinutes')) {
        decodeForgeSyncIfDue(payload);
      }
      forgeSyncPayload = payload;
    }
    // Composing a runtime creates a missing state directory, so this read-only
    // listing refuses one before anything is composed.
    if (
      group === 'coordination' &&
      tableCommand?.subcommand === 'grants-status' &&
      stateDir !== undefined &&
      !(existsSync(stateDir) && statSync(stateDir).isDirectory())
    ) {
      io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'state-dir-missing' })}\n`);
      return 1;
    }
    // An explicitly injected runtime stays authoritative; only a call without
    // one composes a fresh runtime bound to the resolved state directory.
    const activeRuntime = runtime ?? composeInstalledRuntime(stateDir, io);
    if (activeRuntime === null) {
      return 2;
    }
    // `progress` is a command without a subcommand: dispatch it before the
    // table groups' per-subcommand handling. Strictly read-only; it composes
    // no write path and never calls a forge.
    if (group === 'progress') {
      return await progressCommand(restArgv.slice(1), io, activeRuntime);
    }
    // The projects group manages its profiles through the composed runtime
    // (the state-backed pattern), not the installation file itself.
    if (group === 'projects') {
      return await projectsCommand(restArgv.slice(1), io, activeRuntime, projectsOptions ?? {});
    }
    // The seats subcommands that need the execution stack.
    if (group === 'seats') {
      return await seatsCommand(restArgv.slice(1), io, {
        ...seatsOptions,
        recordSeatObservation: activeRuntime.execution.recordSeatObservation,
        selection: seatsOptions?.selection ?? activeRuntime.execution,
      });
    }
    // The plan group manages imported lane plans through the composed runtime
    // (the state-backed pattern); its writes are confirmed like projects'.
    if (group === 'plan') {
      return await planCommand(restArgv.slice(1), io, activeRuntime, planOptions ?? {});
    }
    if (group === 'conductor') {
      return await conductorCommand(restArgv.slice(1), io, activeRuntime, {
        // PF4: a real driver re-reads the installation's trust state every pass; tests inject their own check.
        ...(runtime === undefined ? { checkInstallationTrust: installationTrustState } : {}),
        ...conductorOptions,
        stateDir: conductorOptions?.stateDir ?? stateDir,
      });
    }
    if (group === 'telemetry') {
      return await telemetryCommand(restArgv.slice(1), io, activeRuntime, telemetryOptions ?? {});
    }
    if (group === 'orchestrator') {
      // A real `attach` retires its session when standard input closes (its parent went away).
      return await orchestratorCommand(restArgv.slice(1), io, activeRuntime, {
        attachStdinClose: true,
        ...orchestratorOptions,
        stateDir: orchestratorOptions?.stateDir ?? stateDir,
      });
    }
    if (group === 'report') {
      return await reportCommand(restArgv.slice(1), io, activeRuntime, reportOptions ?? {});
    }
    if (group === 'tui') {
      return await tuiCommand(restArgv.slice(1), io, activeRuntime, {
        apiUrl: tuiOptions?.apiUrl ?? process.env.FLEET_API_URL,
        // The token, session secret and thread id come from the host's own wiring (`tuiOptions`) and
        // `--thread-id`; reading them from the environment needs `scripts/check-turbo-env.mjs` to
        // allow-list the names first (a follow-up the lane cannot make: scripts/ is protected).
        ...(tuiOptions?.token !== undefined ? { token: tuiOptions.token } : {}),
        ...(tuiOptions?.sessionSecret !== undefined ? { sessionSecret: tuiOptions.sessionSecret } : {}),
        ...(tuiOptions?.threadId !== undefined ? { threadId: tuiOptions.threadId } : {}),
        ...(tuiOptions?.runId !== undefined ? { runId: tuiOptions.runId } : {}),
        ...(tuiOptions?.watchRun !== undefined ? { watchRun: tuiOptions.watchRun } : {}),
        ...(tuiOptions?.interactive !== undefined ? { interactive: tuiOptions.interactive } : {}),
        ...(tuiOptions?.render !== undefined ? { render: tuiOptions.render } : {}),
        ...(tuiOptions?.nowIso !== undefined ? { nowIso: tuiOptions.nowIso } : {}),
        ...(tuiOptions?.fetchImpl !== undefined ? { fetchImpl: tuiOptions.fetchImpl } : {}),
        ...(tuiOptions?.timeoutMs !== undefined ? { timeoutMs: tuiOptions.timeoutMs } : {}),
      });
    }
    if (tableCommand === undefined) {
      io.stderr(`Unknown command: ${group}\nRun 'fleet-v2 --help' for the available commands.\n`);
      return 2;
    }
    const { subcommand, handler, rest } = tableCommand;
    // `questions` id subcommands and `knowledge candidates` take one bare
    // positional id; every other group keeps the strict flags-only shape.
    const allowPositional =
      (group === 'questions' && QUESTIONS_POSITIONAL_SUBCOMMANDS.has(subcommand)) ||
      (group === 'knowledge' && subcommand === 'candidates') ||
      (group === 'cutover' && subcommand === 'shadow') ||
      (group === 'forge' && subcommand === 'threads') ||
      (group === 'owner-items' && (subcommand === 'resolve' || subcommand === 'withdraw'));
    const payload = forgeSyncPayload ?? parseFlags(rest, {
      allowPositional,
      rejectDuplicateFlags: group === 'scorecard',
      singleJson: group === 'questions',
      ...(group === 'owner-items' && subcommand === 'add'
        ? { repeatableKeys: new Set(['ref']) }
        : {}),
      // A repeated page flag collects into an array, which the handler refuses.
      // A page input given by both a flag and `--json` is refused while parsing.
      // The page payload is bounded: a larger `--json` text is refused before
      // it is parsed.
      ...(group === 'questions' && subcommand === 'list'
        ? { repeatableKeys: PAGE_KEYS, singleSourceKeys: PAGE_KEYS, maxJsonBytes: MAX_LIST_JSON_BYTES }
        : {}),
    });
    refuseUnknownKeys(`${group} ${subcommand}`, payload);
    // `owner-items withdraw` is intercepted before the table handler so it
    // can receive the `CliIo` and the injected confirm gate directly.
    if (group === 'owner-items' && subcommand === 'withdraw') {
      const result = await withdrawOwnerItem(payload, activeRuntime, io, ownerItemsOptions ?? {});
      io.stdout(`${terminalJson(result)}\n`);
      return exitCodeForResult(result, group, subcommand);
    }
    // `forge sync --if-due` is intercepted before the table handler so it can
    // run the periodic tick with the state directory and its own exit codes.
    if (
      group === 'forge' &&
      subcommand === 'sync' &&
      (Object.hasOwn(payload, 'ifDue') || Object.hasOwn(payload, 'intervalMinutes'))
    ) {
      const result = await forgeSyncIfDue(payload, activeRuntime, { stateDir });
      io.stdout(`${terminalJson(result)}\n`);
      return forgeSyncIfDueExitCode(result);
    }
    const result = await handler(payload, activeRuntime, io);
    // Line-oriented outputs (`knowledge candidates`, `decisions report`)
    // print one line per record instead of one JSON document; a refusal
    // carries no lines and falls back to the JSON document that names it.
    if (isPerLineResult(result) && result.lines.length > 0) {
      for (const line of result.lines) {
        io.stdout(`${line}\n`);
      }
    } else {
      io.stdout(`${terminalJson(result)}\n`);
    }
    return exitCodeForResult(result, group, subcommand);
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`${error.message}\n`);
      return 2;
    }
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * Commands that must never arm the bounded exit, as `group subcommand` pairs.
 * Both reach `CaptureCompletedAttemptNotesUseCase`, which starts claim triage
 * (a network call, then flag writes) un-awaited after the result is returned;
 * ending the process early would drop those flag writes.
 */
export const EXIT_UNBOUNDED_COMMANDS: readonly string[] = [
  'knowledge capture-notes',
  'attempt collect',
];

/** The group and subcommand tokens, skipping the `--state-dir` option and its value. */
function commandTokensOf(argv: readonly string[]): readonly string[] {
  const tokens: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--state-dir') {
      index += 1;
    } else if (!argv[index].startsWith('--state-dir=')) {
      tokens.push(argv[index]);
    }
  }
  return tokens;
}

/** How long a settled command may linger before the process is ended. */
export const EXIT_FORCE_DELAY_MS = 50;

/**
 * Process entry point. Runs the CLI against the real argument vector and
 * process streams and carries the exit code through `process.exitCode`. For a
 * generic command group a short unref'd timer then ends the process once output has flushed, so a
 * stray open handle cannot keep it alive.
 */
export function main(run: (argv: readonly string[]) => Promise<number> = runCli): void {
  const argv = process.argv.slice(2);
  const group = groupTokenOf(argv);
  const tokens = commandTokensOf(argv);
  const bounded =
    group !== undefined &&
    Object.prototype.hasOwnProperty.call(COMMANDS, group) &&
    !EXIT_UNBOUNDED_COMMANDS.includes(`${tokens[0]} ${tokens[1] ?? ''}`);
  const finish = (code: number): void => {
    process.exitCode = code;
    if (bounded) {
      // Exit only once queued stdout and stderr writes have been handed to the
      // OS, so a large result piped to a slow reader is never truncated.
      setTimeout(() => {
        process.stdout.write('', () => {
          process.stderr.write('', () => process.exit(code));
        });
      }, EXIT_FORCE_DELAY_MS).unref();
    }
  };
  void run(argv).then(finish, (error: unknown) => {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    finish(1);
  });
}
