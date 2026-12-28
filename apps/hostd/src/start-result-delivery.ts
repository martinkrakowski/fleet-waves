// Delivers the kept start results of the outbox to the server in the background, one pass at a time, while the
// job loop runs. A pass sends at most sixteen requests, tries the entries this process tried least often first
// and the oldest first among equals, and ends early on anything that is not a definite answer about one entry:
// the outbox is the only state, so nothing here holds a start back.
import type { HttpClient, RunnerAuth } from './pull-transport.js';
import type { StartResultEntry, StartResultOutbox } from './start-result-outbox.js';

/** The body asks for a short answer: anything longer is a network error, and the body itself is never read. */
const MAX_ANSWER_BYTES = 4 * 1024;
const MAX_REQUESTS_PER_PASS = 16;
const PROGRESS_WAIT_MS = 1_000;
const MAX_WAIT_MS = 60_000;
const RESULTS_PATH = '/runner/v1/results';

/** The status that says the server took the result: the entry goes without a drop report. */
const ACCEPTED_STATUS = 200;
/** Statuses that refuse the request itself for good: the unconfirmed result goes and is reported. */
const DISCARD_STATUSES: ReadonlySet<number> = new Set([400, 413]);
/** Statuses that say the server cannot take this entry now, but the entry stays and the others go on. */
const KEEP_STATUSES: ReadonlySet<number> = new Set([404, 503]);

export interface StartResultDeliveryOptions {
  readonly outbox: StartResultOutbox;
  readonly client: HttpClient;
  readonly auth: RunnerAuth;
  /** The server origin, already validated by the caller. */
  readonly baseUrl: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly requestTimeoutMs: number;
  /** Fixed codes only; never a job id, a session id or an answer. */
  readonly report?: (line: string) => void;
  readonly now?: () => number;
}

export interface StartResultDelivery {
  /** Starts the background loop; calls after the first do nothing. */
  start(): void;
  /** Says a new entry may be there: the next pass starts at once instead of waiting out the pause. */
  wake(): void;
  /** Ends the loop, then runs one last pass that must finish within `lastPassMs`. */
  stop(lastPassMs: number): Promise<void>;
}

type Attempt = 'accepted' | 'discarded' | 'kept' | 'conflict' | 'network';

interface PassOutcome {
  /** Whether entries were still listed after the pass. */
  readonly left: boolean;
  /** Whether the pass removed an entry or set one aside. */
  readonly progress: boolean;
}

/**
 * An array-like object (a non-negative integer length with indexed keys) is not an answer; an ordinary object
 * whose unknown field happens to be numeric is still an answer and that field is ignored.
 */
function isArrayLike(record: Record<string, unknown>): boolean {
  const length = record['length'];
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return false;
  return Object.keys(record).some((key) => /^(?:0|[1-9][0-9]*)$/.test(key));
}

/**
 * The one thing read from an answer is its status. An answer that is not an object, is array-like, has no
 * integer status, or whose body is missing or longer than the bound is a network error; every other field,
 * whatever its key, is ignored.
 */
function readAnswer(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (isArrayLike(record)) return undefined;
  if (typeof record['status'] !== 'number' || !Number.isInteger(record['status'])) return undefined;
  const body = record['body'];
  if (!(body instanceof Uint8Array) || body.byteLength > MAX_ANSWER_BYTES) return undefined;
  return record['status'];
}

/** One `authorization` header, read anew for each request; anything else is a refused credential. */
async function readCredential(auth: RunnerAuth): Promise<Record<string, string> | undefined> {
  try {
    const source: unknown = await auth.credentialHeaders({ kind: 'pull' });
    if (typeof source !== 'object' || source === null || Array.isArray(source)) return undefined;
    const entries = Object.entries(source);
    const [entry] = entries;
    if (entries.length !== 1 || entry === undefined) return undefined;
    const [name, value] = entry;
    if (name.toLowerCase() !== 'authorization' || typeof value !== 'string') return undefined;
    return { authorization: value };
  } catch {
    return undefined;
  }
}

export function createStartResultDelivery(options: StartResultDeliveryOptions): StartResultDelivery {
  const { outbox, client, auth, baseUrl, sleep, requestTimeoutMs } = options;
  const report = options.report ?? ((): void => undefined);
  const now = options.now ?? Date.now;
  const resultsUrl = `${baseUrl}${RESULTS_PATH}`;
  /** Attempts per entry, kept only for entries still in the outbox. */
  const tries = new Map<string, number>();
  const conflictsReported = new Set<string>();
  let loopTask: Promise<void> | undefined;
  let stopTask: Promise<void> | undefined;
  let stopping = false;
  let woke = false;
  let notify: (() => void) | undefined;

  const bodyOf = (entry: StartResultEntry): Uint8Array =>
    new TextEncoder().encode(
      JSON.stringify({ v: 1, jobId: entry.jobId, leaseId: entry.leaseId, epoch: entry.epoch, result: entry.result }),
    );

  const sendOnce = async (entry: StartResultEntry, limitMs: number): Promise<Attempt> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The deadline covers reading the credential as well as the request itself.
      const limit = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('http-failed'));
        }, Math.max(0, limitMs));
      });
      const headers = await Promise.race([readCredential(auth), limit]);
      // A refused credential keeps the entry and ends the pass.
      if (headers === undefined) return 'network';
      const answer: unknown = await Promise.race([
        client.request({
          method: 'POST',
          url: resultsUrl,
          headers: { ...headers, 'content-type': 'application/json' },
          body: bodyOf(entry),
          signal: controller.signal,
          maxResponseBytes: MAX_ANSWER_BYTES,
          maxResponseFrames: 1,
        }),
        limit,
      ]);
      const status = readAnswer(answer);
      if (status === undefined) return 'network';
      if (status === ACCEPTED_STATUS) return 'accepted';
      if (DISCARD_STATUSES.has(status)) return 'discarded';
      if (status === 409) return 'conflict';
      if (KEEP_STATUSES.has(status)) return 'kept';
      return 'network';
    } catch {
      return 'network';
    } finally {
      clearTimeout(timer);
    }
  };

  const limitOf = (deadline: number | undefined): number => {
    if (deadline === undefined) return requestTimeoutMs;
    return Math.max(0, Math.min(requestTimeoutMs, deadline - now()));
  };

  const expired = Symbol('expired');
  /** Waits for one step no longer than the remaining final-pass deadline. */
  const beforeDeadline = async <T>(task: Promise<T>, deadline: number | undefined): Promise<T | typeof expired> => {
    if (deadline === undefined) return task;
    const remaining = deadline - now();
    if (remaining <= 0) return expired;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<typeof expired>((resolve) => {
          timer = setTimeout(() => resolve(expired), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const runPass = async (deadline?: number): Promise<PassOutcome> => {
    const entries = await beforeDeadline(outbox.list(), deadline);
    if (entries === expired) return { left: true, progress: false };
    for (const jobId of [...tries.keys()]) {
      if (!entries.some((entry) => entry.jobId === jobId)) tries.delete(jobId);
    }
    if (entries.length === 0) return { left: false, progress: false };
    // Least tried first, oldest first among equals: a new entry goes first and every entry gets its turn.
    const ordered = [...entries]
      .sort(
        (left, right) =>
          (tries.get(left.jobId) ?? 0) - (tries.get(right.jobId) ?? 0) ||
          left.at - right.at ||
          left.jobId.localeCompare(right.jobId),
      )
      .slice(0, MAX_REQUESTS_PER_PASS);
    let progress = false;
    for (const entry of ordered) {
      if (deadline !== undefined && now() >= deadline) return { left: true, progress };
      tries.set(entry.jobId, (tries.get(entry.jobId) ?? 0) + 1);
      const attempt = await sendOnce(entry, limitOf(deadline));
      if (attempt === 'network') return { left: true, progress };
      if (attempt === 'kept') continue;
      if (attempt === 'accepted' || attempt === 'discarded') {
        // A rename that fails leaves the entry as it is.
        const removed = await beforeDeadline(outbox.remove(entry.jobId), deadline);
        if (removed === expired) return { left: true, progress };
        if (removed) {
          progress = true;
          // A request refused for good drops an unconfirmed result: report it rather than losing it silently.
          if (attempt === 'discarded') report('fleet-hostd: start-result-dropped');
        }
        continue;
      }
      const answer = await beforeDeadline(outbox.quarantine(entry.jobId), deadline);
      if (answer === expired) return { left: true, progress };
      if (answer.ok) {
        progress = true;
        if (!conflictsReported.has(entry.jobId)) {
          conflictsReported.add(entry.jobId);
          report('fleet-hostd: start-result-conflict');
        }
      }
      if (answer.dropped > 0) report('fleet-hostd: start-result-dropped');
    }
    return { left: true, progress };
  };

  /** Wakes the loop out of a pause or an idle wait; a pause also ends at its own time. */
  const pause = async (ms: number): Promise<void> => {
    await Promise.race([
      sleep(ms),
      new Promise<void>((resolve) => {
        notify = resolve;
      }),
    ]);
  };

  const idle = async (): Promise<void> => {
    if (woke || stopping) return;
    await new Promise<void>((resolve) => {
      notify = resolve;
    });
  };

  const loop = async (): Promise<void> => {
    let backoff = PROGRESS_WAIT_MS;
    while (!stopping) {
      const outcome = await runPass();
      if (stopping) break;
      if (woke) {
        woke = false;
        backoff = PROGRESS_WAIT_MS;
        continue;
      }
      if (!outcome.left) {
        await idle();
        continue;
      }
      // One second after a pass that removed or set aside an entry; otherwise the wait doubles, up to a minute.
      const wait = outcome.progress ? PROGRESS_WAIT_MS : backoff;
      backoff = outcome.progress ? PROGRESS_WAIT_MS : Math.min(backoff * 2, MAX_WAIT_MS);
      await pause(wait);
    }
  };

  return {
    start: (): void => {
      if (loopTask !== undefined) return;
      stopping = false;
      loopTask = loop().catch((): void => undefined);
    },
    wake: (): void => {
      woke = true;
      notify?.();
    },
    stop: (lastPassMs: number): Promise<void> => {
      if (stopTask !== undefined) return stopTask;
      stopping = true;
      notify?.();
      const lastPass = async (): Promise<void> => {
        await (loopTask ?? Promise.resolve());
        if (Number.isSafeInteger(lastPassMs) && lastPassMs > 0) await runPass(now() + lastPassMs);
      };
      stopTask = lastPass();
      return stopTask;
    },
  };
}
