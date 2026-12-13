import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { lookupVerb } from '@fleet/hostd-protocol';
import { createAuditLog, createFileAuditSink, type AuditLog } from './audit-log.js';
import { loadConfig } from './config.js';
import { buildHandlers } from './handler-map.js';
import { createFetchHttpClient } from './fetch-http-client.js';
import { MIN_TRANSPORT_QUEUE, handlerExecutor, runJobLoop } from './job-loop.js';
import { createProcessGroup, type ProcessGroup } from './process-group.js';
import { assertSafeBaseUrl, createPullTransport, type HttpClient, type RunnerAuth } from './pull-transport.js';
import { createFileRunnerAuth, readRunnerCredential } from './runner-auth.js';
import type { HostdTransport } from './transport.js';

/**
 * Exit code when any posted frame (any job's outcome, a renewal or a log chunk, not only the last job's) was
 * refused or failed in flight. It wins over the transport-failure code, because a failed post is what makes
 * the next receive and send fail, and the operator needs to know a result never arrived.
 */
export const EXIT_UNDELIVERED = 3;

/** Jobs the loop runs before it returns and the process exits 0 for its supervisor to restart. */
export const DEFAULT_MAX_JOBS = 100_000;
export const MAX_MAX_JOBS = 1_000_000;
const QUEUE_SIZE = 64;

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
  // Only read-class verbs run under a lease; the loop refuses the rest, so they are not offered to the server.
  const verbs = [...handlers.keys()].filter((name) => lookupVerb(name)?.verbClass === 'read');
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
      // The loop's own cleanup kills the group again.
    }
    void Promise.resolve(transport.close()).catch(() => undefined);
  });
  try {
    const ends = await runJobLoop({
      transport: watched,
      executor: handlerExecutor(new Map([...handlers].filter(([name]) => verbs.includes(name)))),
      registered: new Set(verbs),
      audit,
      group,
      now: Date.now,
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      maxJobs,
    });
    if (signalled) return 0;
    if (transport.failed?.() === true) return EXIT_UNDELIVERED;
    return receiveFailed || ends.some((end) => end.end === 'transport-failed') ? 1 : 0;
  } finally {
    stopSignals();
  }
}
