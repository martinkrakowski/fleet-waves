import { chmod, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { lookupVerb } from '@fleet/hostd-protocol';
import { createAuditLog, createFileAuditSink, type AuditLog } from './audit-log.js';
import { loadConfig, type ConfigLoadResult } from './config.js';
import { buildHandlers } from './handler-map.js';
import { createLaneDispatchHandler, type LaneRunnerLauncher } from './handlers/lane-dispatch.js';
import { createLaneLauncher } from './handlers/lane-launcher.js';
import { createShadowLaneLauncher } from './handlers/shadow-launcher.js';
import { createLaneStartPorts } from './lane-start.js';
import { createFetchHttpClient } from './fetch-http-client.js';
import { MIN_TRANSPORT_QUEUE, handlerExecutor, runJobLoop } from './job-loop.js';
import { createProcessGroup, type ProcessGroup } from './process-group.js';
import { assertSafeBaseUrl, createPullTransport, type HttpClient, type RunnerAuth } from './pull-transport.js';
import { createFileRunnerAuth, readRunnerCredential } from './runner-auth.js';
import { createStartResultDelivery } from './start-result-delivery.js';
import { createStartResultOutbox, recordingLauncher, type StartResultOutbox } from './start-result-outbox.js';
import type { VerbHandler } from './session.js';
import type { HostdTransport } from './transport.js';

/**
 * Exit code when any posted frame (any job's outcome, a renewal or a log chunk, not only the last job's) was
 * refused or failed in flight, or was still queued when `close()` dropped it. It wins over the transport-failure
 * code, because a failed post is what makes the next receive and send fail, and the operator needs to know a
 * result never arrived. A run ended by a signal exits 0 all the same.
 */
export const EXIT_UNDELIVERED = 3;

/** Jobs the loop runs before it returns and the process exits 0 for its supervisor to restart. */
export const DEFAULT_MAX_JOBS = 100_000;
export const MAX_MAX_JOBS = 1_000_000;
const QUEUE_SIZE = 64;
/** A start takes up to 10 s for git and 50 s for the session; shutdown waits no longer than their sum. */
const SETTLED_TIMEOUT_MS = 65_000;
/** The whole stop of the delivery, its last pass included. */
const LAST_PASS_MS = 5_000;

export interface PullAgentOptions {
  readonly configPath: string;
  readonly stateDir: string;
  readonly server: string;
  readonly credentialFile: string;
  readonly maxJobs?: number;
  // Ports: defaults are the real ones; tests inject fakes.
  readonly client?: HttpClient;
  readonly auth?: RunnerAuth;
  readonly group?: ProcessGroup;
  readonly audit?: AuditLog;
  readonly onSignal?: (handler: () => void) => () => void;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxQueued?: number;
  readonly report?: (line: string) => void;
  /** Operator environment read for `FLEET_PULL_SHADOW`; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Repositories `lane.dispatch` accepts; defaults to the repositories with gate commands in the config. */
  readonly registeredRepositories?: ReadonlySet<string>;
  /** Used only in shadow mode; defaults to the non-launching shadow launcher. */
  readonly shadowLauncher?: LaneRunnerLauncher;
}

interface LaneDispatchSetup {
  readonly registeredRepositories: ReadonlySet<string>;
  readonly launcher: LaneRunnerLauncher;
}

/**
 * `lane.dispatch` is offered in shadow mode, on only for the exact value `1`, or with a `laneLauncher` in the config,
 * which starts real lanes for start jobs and answers a shadow job as the shadow launcher does. Shadow mode comes
 * first: while it is on, no job starts a lane, whatever the config names. A throwing getter or any unusable input
 * leaves `lane.dispatch` off.
 */
function readLaneDispatchSetup(options: PullAgentOptions, config: ConfigLoadResult): LaneDispatchSetup | undefined {
  const flag = 'FLEET_PULL_SHADOW';
  try {
    const env = options.env ?? process.env;
    const laneLauncher = config.ok ? config.config.laneLauncher : undefined;
    const shadowMode = env[flag] === '1';
    if (!shadowMode && laneLauncher === undefined) return undefined;
    const declared = options.registeredRepositories;
    const gateCommands = config.ok ? config.config.gateCommands : undefined;
    const registeredRepositories =
      declared ?? (gateCommands === undefined ? new Set<string>() : new Set<string>(gateCommands.keys()));
    const launcher =
      shadowMode || laneLauncher === undefined
        ? (options.shadowLauncher ?? createShadowLaneLauncher())
        : createLaneLauncher({
            allowedModels: new Set(laneLauncher.allowedModels),
            ports: createLaneStartPorts({ config: laneLauncher, stateDir: path.resolve(options.stateDir) }),
          });
    if (!(registeredRepositories instanceof Set) || typeof launcher.launch !== 'function') return undefined;
    return { registeredRepositories, launcher };
  } catch {
    return undefined;
  }
}

/**
 * Kept start results are delivered in the background only for the exact value `1`. A throwing getter or any
 * other value leaves the switch off, and then the agent never makes an outbox directory.
 */
function resultOutboxEnabled(options: PullAgentOptions): boolean {
  try {
    const env = options.env ?? process.env;
    return env['FLEET_HOSTD_RESULT_OUTBOX'] === '1';
  } catch {
    return false;
  }
}

function defaultOnSignal(handler: () => void): () => void {
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
  return () => {
    process.off('SIGTERM', handler);
    process.off('SIGINT', handler);
  };
}

/**
 * Reports a start result that was not kept, once for that call, without any start value: its write failed, or the
 * job already has a result here. The first one stays, with its own lease: a job is started at most once on a host, so
 * the first answer is the one that can name a session. A new dispatch is a new job id, so this is not expected.
 */
function reportingOutbox(outbox: StartResultOutbox, report: (line: string) => void): StartResultOutbox {
  return {
    ...outbox,
    put: async (input) => {
      try {
        const answer = await outbox.put(input);
        if (answer.state !== 'stored') report('fleet-hostd: start-result-dropped');
        return answer;
      } catch (error) {
        report('fleet-hostd: start-result-dropped');
        throw error;
      }
    },
  };
}

/**
 * Waits for the starts to settle, but no longer than the bound. A launcher that never answers cannot keep the
 * agent alive after the job loop has ended.
 */
async function waitForSettled(task: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface KeptResults {
  readonly launcher: LaneRunnerLauncher;
  /** Waits for the starts in progress, then runs the last pass; both are bounded. */
  finish(): Promise<void>;
}

/**
 * Keeps the answer of every start in an outbox and delivers it in the background, beside the job loop. Answers
 * undefined, and reports one fixed code, when the outbox directory cannot be used: starts are never held back.
 */
async function keepStartResults(
  options: PullAgentOptions,
  inner: LaneRunnerLauncher,
  directory: string,
  report: (line: string) => void,
): Promise<KeptResults | undefined> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // A link in its place is not a usable directory.
    if (!(await lstat(directory)).isDirectory()) throw new Error('not a directory');
    await chmod(directory, 0o700);
    const outbox = reportingOutbox(createStartResultOutbox({ directory }), report);
    const delivery = createStartResultDelivery({
      outbox,
      client: options.client ?? createFetchHttpClient(),
      auth: options.auth ?? createFileRunnerAuth(options.credentialFile),
      baseUrl: assertSafeBaseUrl(options.server).origin,
      // Unreferenced: a wait of up to a minute that is still open must not hold the process once the agent has ended.
      sleep: options.sleep ?? ((ms: number) => new Promise((resolve) => void setTimeout(resolve, ms).unref())),
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      report,
    });
    const recorded = recordingLauncher(inner, outbox, () => report('fleet-hostd: start-result-dropped'));
    delivery.start();
    return {
      launcher: {
        launch: async (request) => {
          const answer = await recorded.launch(request);
          delivery.wake();
          return answer;
        },
      },
      finish: async () => {
        // A start that settles after the bound still writes its result while this process lives; the next one sends it.
        await waitForSettled(recorded.settled(), SETTLED_TIMEOUT_MS);
        await delivery.stop(LAST_PASS_MS);
      },
    };
  } catch {
    report('fleet-hostd: start-result-outbox-unusable');
    return undefined;
  }
}

/**
 * Runs the pull agent: validates the server URL and the credential first (exit 1 before any request when
 * either is unusable), then pulls and runs read-class jobs until the loop ends. Exit 0 means the loop ended
 * normally or on a signal; 1 means unusable setup or a transport failure. The credential never appears in
 * any output.
 */
export async function runPullAgent(options: PullAgentOptions): Promise<number> {
  const report = options.report ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_JOBS;
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 1 || maxJobs > MAX_MAX_JOBS) {
    report('fleet-hostd: --max-jobs is out of range');
    return 2;
  }
  const maxQueued = options.maxQueued ?? QUEUE_SIZE;
  // Wiring assertion: the loop's frame budget is sized for at least this queue.
  if (!Number.isSafeInteger(maxQueued) || maxQueued < MIN_TRANSPORT_QUEUE) {
    report('fleet-hostd: transport queue is smaller than the minimum');
    return 1;
  }
  try {
    assertSafeBaseUrl(options.server);
  } catch {
    report('fleet-hostd: unsafe runner url');
    return 1;
  }
  const credential = await readRunnerCredential(options.credentialFile);
  if (!credential.ok) {
    report(`fleet-hostd: ${credential.reason}`);
    return 1;
  }
  const stateDir = path.resolve(options.stateDir);
  const config = await loadConfig(options.configPath, stateDir);
  if (!config.ok) {
    report(`fleet-hostd: config ${config.reason}`);
    return 1;
  }
  let audit = options.audit;
  if (audit === undefined) {
    await mkdir(path.dirname(config.config.auditLogPath), { recursive: true, mode: 0o700 });
    audit = createAuditLog(createFileAuditSink(config.config.auditLogPath));
  }
  const handlers = buildHandlers(config);
  const laneDispatch = readLaneDispatchSetup(options, config);
  const laneDispatchEnabled = laneDispatch !== undefined;
  const kept =
    laneDispatch !== undefined && resultOutboxEnabled(options)
      ? await keepStartResults(options, laneDispatch.launcher, path.join(stateDir, 'outbox'), report)
      : undefined;
  // The pull agent's own map: `lane.dispatch` is added here and never to `buildHandlers`, so stdio never carries it.
  const pullHandlers = new Map<string, VerbHandler>(handlers);
  if (laneDispatch !== undefined) {
    pullHandlers.set(
      'lane.dispatch',
      createLaneDispatchHandler({
        config,
        registeredRepositories: laneDispatch.registeredRepositories,
        launcher: kept?.launcher ?? laneDispatch.launcher,
      }),
    );
  }
  // Read-class verbs run under a lease, plus `lane.dispatch` when it is on; the loop refuses the rest, so they are not offered to the server.
  const verbs = [...pullHandlers.keys()].filter(
    (name) => lookupVerb(name)?.verbClass === 'read' || (laneDispatchEnabled && name === 'lane.dispatch'),
  );
  const group = options.group ?? createProcessGroup();
  const transport = createPullTransport({
    client: options.client ?? createFetchHttpClient(),
    auth: options.auth ?? createFileRunnerAuth(options.credentialFile),
    baseUrl: options.server,
    verbs,
    pollIntervalMs: options.pollIntervalMs ?? 1_000,
    requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    maxQueued,
  });
  let receiveFailed = false;
  let signalled = false;
  let closing = false;
  const watched: HostdTransport = {
    async *receive() {
      try {
        yield* transport.receive();
      } catch (error) {
        if (!signalled && !closing) receiveFailed = true;
        throw error;
      }
    },
    send: (frame) => transport.send(frame),
    headroom: () => transport.headroom?.() ?? Number.POSITIVE_INFINITY,
    failed: () => transport.failed?.() ?? false,
    close: () => {
      // A failure after the loop itself began closing is the close, not a transport fault.
      closing = true;
      return transport.close();
    },
  };
  const stopSignals = (options.onSignal ?? defaultOnSignal)(() => {
    signalled = true;
    try {
      group.killAll();
    } catch {
      // `killAll` tries every group before it throws and then forgets them all, so there is nothing to retry.
    }
    void Promise.resolve(transport.close()).catch(() => undefined);
  });
  try {
    const ends = await runJobLoop({
      transport: watched,
      executor: handlerExecutor(new Map([...pullHandlers].filter(([name]) => verbs.includes(name)))),
      registered: new Set(verbs),
      admittedWriteVerbs: laneDispatchEnabled ? new Set(['lane.dispatch']) : undefined,
      audit,
      group,
      now: Date.now,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      maxJobs,
    }).finally(() => kept?.finish());
    if (signalled) return 0;
    if (transport.failed?.() === true) return EXIT_UNDELIVERED;
    return receiveFailed || ends.some((end) => end.end === 'transport-failed') ? 1 : 0;
  } finally {
    stopSignals();
  }
}
