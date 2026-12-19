// @generated adapter scaffold — implemented for lane OT-MODEL-AGY.
/**
 * AgyOrchestratorModelAdapter implements OrchestratorModelPort for the agy
 * seat of an orchestrator tick, by driving the reviewed `bin/agy-run` script
 * on the agy lane host through that host's `CommandExecutorPort` — the same
 * reviewed-script-behind-a-port shape as `AgyRunnerAdapter`, with the tick's
 * own rules:
 *
 *  - **The prompt never reaches the command line.** `agy-run`'s prompt is
 *    fixed ("read the brief file in the worktree"), so the tick's prompt and
 *    the redacted snapshot travel as the brief file, written into the tick's
 *    scratch worktree by the injected writer. The argv is the same for every
 *    tick, and no free text from a snapshot, a seat or an operator can alter
 *    what the model is asked to do.
 *  - **The reviewed runner is the only executable.** The tick always runs
 *    the reviewed `bin/agy-run` script, pinned to the repository's bundled
 *    copy by absolute path rather than its bare name on the lane host. The
 *    adapter takes no path and no option that could put another program in
 *    its place. The environment allow-list is the lane adapter's and passes
 *    `AGY_BIN` through to the local process the executor spawns; the remote
 *    script runs in the lane host's own login environment. A substituted executable may ignore
 *    `--mode plan`, `--sandbox` and the fixed prompt, and the whole boundary
 *    of a tick is that the reviewed script is what runs. An option that names
 *    another executable is refused before a process is spawned, and the bare
 *    name is never resolved through the lane host's PATH.
 *  - **Plan mode only.** The argv carries `--mode plan` and `--sandbox`: agy's
 *    read-only mode, confined to the scratch worktree. The adapter never
 *    passes `--mode full`, `--mode auto`, `--isolation-declared` or
 *    `--dangerously-skip-permissions`, and a constructor option that would
 *    widen the tick (a mode other than `plan`, the isolation declaration, the
 *    dangerous flag, a dropped sandbox, extra argv) is refused before a
 *    single process is spawned.
 *  - **The model is a value, never a flag.** The seat's model must match the
 *    same pattern the lane adapter uses, so a model such as
 *    `--dangerously-skip-permissions` or `-x` is refused before any argv is
 *    built. A model that is also an implementer's model is accepted: the
 *    orchestrator never reviews and never merges, so the reviewer-versus-
 *    implementer rule does not apply to a tick.
 *  - **The hook-file fence is not carried in.** The shell this replaces
 *    (`agy-orch-tick.sh`) fenced the model with `.agents/hooks.json` and
 *    `agy-orch-gate.py`. A tick's model gets read-only tools inside a scratch
 *    worktree that holds nothing but public `origin/main` and the snapshot
 *    brief, so there is nothing writable to fence: no hook file is written,
 *    read or shipped.
 *  - **A fresh conversation every tick.** The shell's saved-conversation
 *    rotation and its digest skip are not carried over. Every tick is a new
 *    conversation, and the typed snapshot-hash comparison that replaces the
 *    skip belongs to the use case, not to this adapter.
 *  - **The reply is untrusted text.** It is returned as it stands for the
 *    caller to parse; the adapter never executes or interprets it, and no
 *    reply text is ever logged. No credential, token, environment value or
 *    client content reaches a model or a journal from here.
 *  - **A failed tick is a typed unavailability, never an exception.** The
 *    port's contract is that `ask` never throws, so every failure — a writer
 *    that throws, an executor that throws, a run without an exit status, a
 *    refused run — comes back as `unavailable` with a typed reason.
 *
 * The exit mapping is the one the reviewed script's own header states
 * (`bin/agy-run` lines 56-62 and 736-755): `agy-run` passes agy's exit
 * status through, maps agy's exit 3 to 4 and an empty response to 1, and has
 * no timeout exit of its own.
 *
 *  - exit 0 with a non-empty response is `answered`;
 *  - exit 0 with an empty or missing response, and exits 1, 3, 4, 5 and 6,
 *    are `unavailable` / `refused` — never a clean result;
 *  - exit 75 (a refused, busy scratch worktree) is `unavailable` /
 *    `transport`;
 *  - exit 124 (the conventional timeout code, in case agy or a wrapper
 *    returns it) is `unavailable` / `timeout`;
 *  - exits 137 (SIGKILL) and 129, 130, 143 (HUP, INT, TERM) are
 *    `unavailable` / `refused` — never a clean result and never a timeout;
 *  - any other non-zero exit is `unavailable` / `refused`;
 *  - a run without an exit status is `unavailable` / `timeout` when the
 *    executor typed the cause as a timeout, and `unavailable` / `transport`
 *    otherwise;
 *  - a failed run whose output names a provider condition (the lane
 *    adapter's provider-line pattern, used here exactly as it is written
 *    there) is `unavailable` / `quota` rather than a plain refusal.
 *
 * The scratch worktree is dedicated to the tick and holds only public
 * `origin/main` and the snapshot brief; the model's tools are read-only and
 * confined to it, and its creation belongs to the composition root, not to
 * this adapter.
 */

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
  OrchestratorModelUnavailableReason,
  OrchestratorModelUsage,
} from '../../application/ports/out/OrchestratorModelPort.out-port.js';
import {
  AGY_MODEL_PATTERN,
  buildAgyRunnerEnv,
  isValidAgyModel,
  resolveBundledAgyRunPath,
} from './AgyRunnerAdapter.adapter.js';
import { callBudgetMs, leaseScratchDirectory, runWithinDeadline, type ScratchLease } from './OrchestratorModelDeadline.helper.js';

/** agy's read-only mode: the tick's model never edits a file and never runs a command. */
const AGY_TICK_MODE = 'plan';

/** agy-run's busy exit: another lane already runs in the scratch worktree. */
const AGY_RUN_EXIT_BUSY = 75;

/** The conventional timeout exit, in case agy or a wrapper returns it. */
const AGY_RUN_EXIT_TIMEOUT = 124;

/** The reviewed runner's output cap: a tick's JSON result must not truncate. */
const AGY_TICK_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** The longest answer a tick accepts; a longer one is refused, as in the sibling opencode adapter. */
const AGY_TICK_MAX_ANSWER_BYTES = 1024 * 1024;

/** ssh's own failure exit: the lane host was never reached or the connection broke. */
const SSH_FAILURE_EXIT = 255;

/** The shortest budget: agy-run takes whole minutes, rounded down so it never outlives the budget. */
const AGY_TICK_MIN_BUDGET_MS = 60_000;

/** The abort's reserve inside the call deadline: the run's limit is what is left minus this, so run plus abort end within the deadline. */
const AGY_ABORT_TIMEOUT_MS = 30_000;

/** The abort's own output cap: it prints a line or two. */
const AGY_ABORT_MAX_BUFFER_BYTES = 64 * 1024;

/**
 * The reviewed `bin/agy-run` script, pinned to the repository's bundled copy
 * by absolute path. The tick names the reviewed script and nothing else: a
 * bare `agy-run` would be resolved through the lane host's PATH, where a
 * different executable earlier on the path could ignore the pinned plan-mode
 * flags and the fixed prompt. Resolving to the bundled script makes the runner
 * a fixed path, not a value the PATH can substitute; the exact resolution is
 * the one the lane adapter already uses, so a tick and a lane run the same
 * reviewed script.
 */
const AGY_RUN_COMMAND = resolveBundledAgyRunPath();

/**
 * The provider-line pattern of the lane adapter
 * (`AgyRunnerAdapter.adapter.ts:268`), reproduced byte for byte so a tick and
 * a lane read the same provider text as the same condition. It is never
 * loosened here: a tick is refused for the same reasons a lane is.
 */
const AGY_PROVIDER_LINE =
  /quota|\b429\b|\b402\b|\b404\b|rate[- ]?limit|resource[-_ ]exhausted|model[- ]not[- ]found|model not found|unknown model|model[- ]missing|providermodelnotfound|\bbilling\b|payment required|insufficient credits|too many requests|usage exceeded|no endpoints? (?:found|available)|no route(?! to host)|no allowed providers|no providers? (?:are )?available|deadline exceeded|etimedout|\btimed? ?out\b/i;

/** agy-run's own wrapper prefix: its lines never name a provider condition. */
const AGY_WRAPPER_PREFIX = 'agy-run:';

/** The ANSI control sequences a provider line may carry. */
const AGY_ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');

/** One tick's seat, its model and the host it runs on. */
export interface AgyOrchestratorModelAdapterOptions {
  /** The seat this adapter answers for; carried on every result. */
  readonly seatId: string;
  /** The seat's model, as one value beside `--model`; never a flag. */
  readonly model: string;
  /** Absolute normalised path of the tick's scratch worktree on the lane host. */
  readonly scratchDir: string;
  /** The lane host's executor: the one that runs `agy-run` on that host. */
  readonly executor: CommandExecutorPort;
  /** The host-side writer that places the tick's brief in the scratch worktree. */
  readonly writeBrief: (dir: string, text: string) => Promise<void>;
  /** The tick's wall-clock ceiling in milliseconds; a request may shorten it, never lengthen it. */
  readonly timeoutMs: number;
  /** The executor's transport, as the host declares it; keeps the ssh agent socket for an ssh host. */
  readonly transport?: 'local' | 'ssh';
}

/** True when `value` is a JSON object and not an array. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number, or null: a missing number is never a fabricated zero. */
function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The reason a model may not be used, or null when it is usable. */
function modelRefusal(model: string): string | null {
  if (typeof model !== 'string' || !isValidAgyModel(model)) {
    return `the model must match ${AGY_MODEL_PATTERN.source} so it can never become a flag on agy's command line`;
  }
  return null;
}

/** The reason a scratch worktree may not be used, or null when it is usable. */
function scratchDirRefusal(scratchDir: string): string | null {
  if (typeof scratchDir !== 'string' || !scratchDir.startsWith('/')) {
    return 'the scratch directory must be an absolute path on the lane host';
  }
  if (scratchDir.includes('\0')) {
    return 'the scratch directory must not contain a NUL byte';
  }
  if (scratchDir.endsWith('/') || scratchDir.split('/').includes('..')) {
    return 'the scratch directory must be a normalised path without a trailing slash';
  }
  return null;
}

/** The reason a tick budget may not be used, or null when it is usable. */
function timeoutRefusal(timeoutMs: number): string | null {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < AGY_TICK_MIN_BUDGET_MS) {
    return 'the tick budget must be at least one minute, in milliseconds';
  }
  return null;
}

/**
 * The option names that would put another executable in the reviewed
 * runner's place. The adapter's own options carry none of them; a caller
 * that hands one over anyway is refused rather than obeyed.
 */
const RUNNER_PATH_OPTIONS: readonly string[] = [
  'agyRunBin',
  'agyBin',
  'agyRunPath',
  'runBin',
  'runnerBin',
  'bin',
  'command',
  'script',
];

/** The reason an option may not be honoured, or null when nothing widens the tick. */
function wideningRefusal(options: Record<string, unknown>): string | null {
  for (const key of RUNNER_PATH_OPTIONS) {
    if (options[key] !== undefined) {
      return `the tick always runs the reviewed ${AGY_RUN_COMMAND}; an option that names another executable (${key}) is refused`;
    }
  }
  const mode = options['mode'] ?? options['agyMode'];
  if (mode !== undefined && mode !== AGY_TICK_MODE) {
    return `the tick runs in ${AGY_TICK_MODE} mode; a mode option other than ${AGY_TICK_MODE} is refused`;
  }
  if (options['isolationDeclared'] === true || options['dangerouslySkipPermissions'] === true) {
    return 'the tick never widens its permissions; an isolation or dangerous-flag option is refused';
  }
  if (options['sandbox'] === false) {
    return 'the tick always runs under the sandbox; an option that drops it is refused';
  }
  for (const key of ['extraArgs', 'argv', 'additionalArgs']) {
    const value = options[key];
    if (Array.isArray(value) && value.length > 0) {
      return 'the tick argv is pinned; an option that adds to it is refused';
    }
  }
  return null;
}

/** The argv of one tick, exactly as pinned: the reviewed runner, fixed flags and three values. */
export function agyTickArgv(options: {
  readonly scratchDir: string;
  readonly model: string;
  readonly timeoutMs: number;
}): string[] {
  // agy-run takes whole minutes for its own print timeout, so the budget is
  // rounded down: the remote run then ends no later than the executor's
  // millisecond budget, and a tick that runs out of time never leaves agy
  // running on the lane host (the budget is at least one minute).
  const minutes = Math.max(1, Math.floor(options.timeoutMs / 60_000));
  return [
    AGY_RUN_COMMAND,
    '--dir',
    options.scratchDir,
    '--model',
    options.model,
    '--mode',
    AGY_TICK_MODE,
    '--sandbox',
    '--timeout',
    `${String(minutes)}m`,
  ];
}

/**
 * agy's JSON result, as far as a tick reads it: the reply text and the
 * usage numbers agy reported.
 */
interface AgyTickRecord {
  readonly response: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
}

/** Read agy's JSON result from a run's stdout: the whole stream, else its first object line. */
function parseAgyRecord(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) return parsed;
  } catch {
    // Not a single JSON object; the line scan below carries on.
  }
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsedLine: unknown = JSON.parse(line);
      if (isPlainRecord(parsedLine)) return parsedLine;
    } catch {
      // Not an agy result line; the scan carries on.
    }
  }
  return null;
}

/** The cost agy reported, under any of the names it uses; null when it reported none. */
function readCost(record: Record<string, unknown>, usage: Record<string, unknown>): number | null {
  const candidates = [
    usage['cost_usd'],
    usage['costUsd'],
    usage['cost'],
    record['cost_usd'],
    record['cost'],
  ];
  for (const candidate of candidates) {
    const value = readNumber(candidate);
    if (value !== null) return value;
  }
  return null;
}

/** The reply text and the usage numbers of one agy result. */
function readAgyRecord(stdout: string): AgyTickRecord {
  const record = parseAgyRecord(stdout);
  if (record === null) {
    return { response: null, inputTokens: null, outputTokens: null, costUsd: null };
  }
  const usage = isPlainRecord(record['usage']) ? record['usage'] : {};
  const response = record['response'];
  return {
    response: typeof response === 'string' ? response : null,
    inputTokens: readNumber(usage['input_tokens']),
    outputTokens: readNumber(usage['output_tokens']),
    costUsd: readCost(record, usage),
  };
}

/** One line of a run's output, without its ANSI control sequences. */
function cleanLine(raw: string): string {
  return raw.replace(AGY_ANSI_CSI, '').trim();
}

/** Whether a run's stderr names a provider condition, on any of its lines (agy-run's own prefix lines never do). */
function namesProviderCondition(stderr: string): boolean {
  for (const raw of stderr.split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (line === '' || line.startsWith(AGY_WRAPPER_PREFIX)) continue;
    if (AGY_PROVIDER_LINE.test(line)) return true;
  }
  return false;
}

/** The fixed line `bin/agy-run` prints when agy returned an empty response (script exit 1). */
const AGY_EMPTY_RESPONSE_LINE =
  'agy-run: agy returned an EMPTY response; that is a failed run, never a clean result';

/** Whether stderr carries agy-run's own empty-response line, as a whole line. */
function namesEmptyResponse(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((raw) => cleanLine(raw) === AGY_EMPTY_RESPONSE_LINE);
}

/** The reason a failed run is refused for; quota text counts only on stderr, never on the model's answer. */
function providerReason(run: CommandRunResult): OrchestratorModelUnavailableReason {
  return namesProviderCondition(run.stderr) ? 'quota' : 'refused';
}

/** The reason of a run that never reported an exit status. */
function unreportedReason(run: CommandRunResult): OrchestratorModelUnavailableReason {
  if (run.errorCode === 'timeout') return 'timeout';
  return run.errorCode === 'max-buffer' ? 'refused' : 'transport';
}

export class AgyOrchestratorModelAdapter implements OrchestratorModelPort {
  private readonly options: AgyOrchestratorModelAdapterOptions;
  /** The hold of the call in flight; at most one call per scratch directory runs, so there is one. */
  private lease: ScratchLease | null = null;

  constructor(options: AgyOrchestratorModelAdapterOptions) {
    const refusal =
      modelRefusal(options.model) ??
      scratchDirRefusal(options.scratchDir) ??
      timeoutRefusal(options.timeoutMs) ??
      wideningRefusal(options as unknown as Record<string, unknown>);
    if (refusal !== null) {
      throw new Error(`AgyOrchestratorModelAdapter refuses this seat: ${refusal}`);
    }
    this.options = options;
  }

  /** The seat this adapter answers for. */
  get seatId(): string {
    return this.options.seatId;
  }

  async ask(request: {
    tickId: string;
    prompt: string;
    snapshotText: string;
    timeoutMs: number;
  }): Promise<OrchestratorModelResult> {
    // Held until the call has answered AND every step it started (brief writer, run, abort) has settled:
    // a late writer must never overwrite the brief of a second call. Refused at once, nothing started.
    const lease = leaseScratchDirectory(this.options.scratchDir);
    if (lease === null) {
      return this.unavailable('transport');
    }
    this.lease = lease;
    try {
      return await this.askSeat(request);
    } catch {
      // The port never throws: a tick that cannot run is an unavailability.
      return this.unavailable('transport');
    } finally {
      lease.finish();
    }
  }

  /** The tick itself: write the brief, run the pinned argv, map the outcome. */
  private async askSeat(request: {
    tickId: string;
    prompt: string;
    snapshotText: string;
    timeoutMs: number;
  }): Promise<OrchestratorModelResult> {
    const budget = callBudgetMs(request.timeoutMs, this.options.timeoutMs);
    if (budget === null) {
      // A bound that is present but cannot be kept: a timeout at once, nothing started.
      return this.unavailable('timeout');
    }
    // One absolute end time, fixed here, covers writing the brief, the run and its abort. agy-run takes
    // whole minutes and enforces at least one, and the abort keeps its reserve: a bound below what a run
    // needs (one minute plus the reserve) is one answer, `timeout`, and nothing starts.
    if (budget < AGY_TICK_MIN_BUDGET_MS + AGY_ABORT_TIMEOUT_MS) return this.unavailable('timeout');
    const deadline = Date.now() + budget;
    // The run ends at the end time minus the abort's reserve, so run plus abort end within the deadline.
    // The writer shares that earlier end on purpose: a brief written after it leaves no time to run on.
    const runEnd = deadline - AGY_ABORT_TIMEOUT_MS;
    const written = await this.writeWithinDeadline(request, runEnd);
    if (written !== null) return written;
    const startedAt = Date.now();
    if (runEnd - startedAt < AGY_TICK_MIN_BUDGET_MS) return this.unavailable('timeout');
    const run = await this.run(runEnd);
    if (run.exitCode === null && (run.errorCode === 'timeout' || run.errorCode === 'max-buffer')) {
      // The executor killed only the local ssh client: end the remote run too, inside the same end time.
      await this.abortRemote(deadline);
    }
    return this.classify(run, Date.now() - startedAt);
  }

  /** Write the brief inside the call's deadline; null when it is written, else the unavailable result. */
  private async writeWithinDeadline(
    request: { readonly prompt: string; readonly snapshotText: string },
    endAtMs: number,
  ): Promise<OrchestratorModelResult | null> {
    try {
      const written = await runWithinDeadline(
        endAtMs,
        () => this.options.writeBrief(this.options.scratchDir, `${request.prompt}\n\n${request.snapshotText}`),
        this.lease,
      );
      // A writer that outlives the deadline is a timeout: the model has nothing to read.
      return written.kind === 'expired' ? this.unavailable('timeout') : null;
    } catch {
      // The brief never reached the scratch worktree: the tick never ran.
      return this.unavailable('transport');
    }
  }

  /** Run the pinned argv on the lane host with the agy environment allow-list. */
  private async run(runEnd: number): Promise<CommandRunResult> {
    try {
      const ran = await runWithinDeadline(
        runEnd,
        () => {
          // Computed when the step starts, from the end time: what is left right now.
          const limitMs = runEnd - Date.now();
          return this.options.executor.run(
            agyTickArgv({ scratchDir: this.options.scratchDir, model: this.options.model, timeoutMs: limitMs }),
            {
              env: buildAgyRunnerEnv(undefined, { transport: this.options.transport }),
              timeoutMs: limitMs,
              killProcessTree: true,
              maxBufferBytes: AGY_TICK_MAX_BUFFER_BYTES,
            },
          );
        },
        this.lease,
      );
      // An executor that ignores its own timeout is still bound by the deadline.
      return ran.kind === 'done'
        ? ran.value
        : { exitCode: null, signal: null, stdout: '', stderr: '', errorCode: 'timeout' };
    } catch {
      // An executor that throws never ran the command: no exit status, no
      // output, and a transport failure rather than a refusal.
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: 'the lane host executor failed',
        errorCode: 'spawn-error',
      };
    }
  }

  /**
   * End the remote agy run in the scratch worktree through the reviewed
   * script's own `--abort`, bounded and best effort: its outcome never
   * changes the tick's result, and a failure here is swallowed.
   */
  private async abortRemote(endAtMs: number): Promise<void> {
    try {
      await runWithinDeadline(
        endAtMs,
        () =>
          this.options.executor.run([AGY_RUN_COMMAND, '--abort', '--dir', this.options.scratchDir], {
            env: buildAgyRunnerEnv(undefined, { transport: this.options.transport }),
            timeoutMs: Math.max(1, Math.min(AGY_ABORT_TIMEOUT_MS, endAtMs - Date.now())),
            killProcessTree: true,
            maxBufferBytes: AGY_ABORT_MAX_BUFFER_BYTES,
          }),
        this.lease,
      );
    } catch {
      // Best effort: the remote run ends at its own print timeout at the latest.
    }
  }

  /** Map one run's outcome onto the port's result. */
  private classify(run: CommandRunResult, durationMs: number): OrchestratorModelResult {
    const code = run.exitCode;
    if (code === null) {
      return this.unavailable(unreportedReason(run));
    }
    // Transport failures are typed first: ssh's own exit never carries a
    // provider condition, whatever its message says ("Connection timed out").
    if (code === SSH_FAILURE_EXIT) {
      return this.unavailable('transport');
    }
    if (code === AGY_RUN_EXIT_TIMEOUT) {
      return this.unavailable('timeout');
    }
    if (code === AGY_RUN_EXIT_BUSY) {
      return this.unavailable('transport');
    }
    if (code === 1 && namesEmptyResponse(run.stderr) && providerReason(run) !== 'quota') {
      // agy-run turns an empty response into exit 1 with a fixed line; it is an empty answer, not a refusal.
      return this.unavailable('empty');
    }
    if (code !== 0) {
      return this.unavailable(providerReason(run));
    }
    const record = readAgyRecord(run.stdout);
    if (record.response === null) {
      // No JSON object, or no text response in it: a malformed answer.
      return this.unavailable(run.stdout.trim() === '' ? 'empty' : 'refused');
    }
    if (record.response.trim() === '') {
      // An empty response is never a clean result, whatever the script said.
      return this.unavailable('empty');
    }
    if (Buffer.byteLength(record.response, 'utf8') > AGY_TICK_MAX_ANSWER_BYTES) {
      return this.unavailable('refused');
    }
    const usage: OrchestratorModelUsage = {
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      costUsd: record.costUsd,
      durationMs,
    };
    return { kind: 'answered', seatId: this.options.seatId, text: record.response, usage };
  }

  /** A typed unavailability for this seat. */
  private unavailable(reason: OrchestratorModelUnavailableReason): OrchestratorModelResult {
    return { kind: 'unavailable', seatId: this.options.seatId, reason };
  }
}
