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
/** The status that says the server knows another result or a newer lease: the entry is set aside, never removed. */
const CONFLICT_STATUS = 409;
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
  /** The clock of the stop deadline, in milliseconds; a clock that cannot be set back unless a test gives one. */
  readonly now?: () => number;
}

export interface StartResultDelivery {
  /** Starts the background loop; calls after the first do nothing. */
  start(): void;
  /** Says a new entry may be there: the next pass starts at once instead of waiting out the pause. */
  wake(): void;
  /**
   * Ends the loop and runs one last pass, all of it within `lastPassMs`: a request of the loop that is under way is
   * aborted, so it cannot use up the time of the last pass, and its entry stays for that pass.
   */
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

function attemptOf(status: number | undefined): Attempt {
  if (status === undefined) return 'network';
  if (status === ACCEPTED_STATUS) return 'accepted';
  if (DISCARD_STATUSES.has(status)) return 'discarded';
  if (status === CONFLICT_STATUS) return 'conflict';
  return KEEP_STATUSES.has(status) ? 'kept' : 'network';
}

export function createStartResultDelivery(options: StartResultDeliveryOptions): StartResultDelivery {
  const { outbox, client, auth, baseUrl, sleep, requestTimeoutMs } = options;
  /** A report that fails never ends the loop or a pass: the entries behind it still have to go out. */
  const report = (line: string): void => {
    try {
      options.report?.(line);
    } catch {
      // There is nowhere left to say so.
    }
  };
  const now = options.now ?? ((): number => performance.now());
  const resultsUrl = `${baseUrl}${RESULTS_PATH}`;
  /** Attempts per entry, kept only for entries still in the outbox. */
  const tries = new Map<string, number>();
  const conflictsReported = new Set<string>();
  let loopTask: Promise<void> | undefined;
  let stopTask: Promise<void> | undefined;
  let stopping = false;
  let woke = false;
  let notify: (() => void) | undefined;
  let underWay: AbortController | undefined;

  const bodyOf = (entry: StartResultEntry): Uint8Array =>
    new TextEncoder().encode(
      JSON.stringify({ v: 1, jobId: entry.jobId, leaseId: entry.leaseId, epoch: entry.epoch, result: entry.result }),
    );

  const sendOnce = async (entry: StartResultEntry, limitMs: number): Promise<Attempt> => {
    const controller = new AbortController();
    underWay = controller;
    const timer = setTimeout(() => controller.abort(), limitMs);
    try {
      // The limit and a stop cover reading the credential as well as the request itself.
      const limit = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('http-failed')), { once: true });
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
      return attemptOf(readAnswer(answer));
    } catch {
      return 'network';
    } finally {
      clearTimeout(timer);
      underWay = undefined;
    }
  };

  const limitOf = (deadline: number | undefined): number => {
    if (deadline === undefined) return requestTimeoutMs;
    return Math.max(0, Math.min(requestTimeoutMs, deadline - now()));
  };

  /** No answer: the deadline passed first, or the store failed. Nothing is known then, so the entry stays. */
  const beforeDeadline = async <T>(task: Promise<T>, deadline: number | undefined): Promise<T | undefined> => {
    const answer = task.catch((): undefined => undefined);
    if (deadline === undefined) return answer;
    const remaining = deadline - now();
    if (remaining <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        answer,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** A pass of the loop is over as soon as a stop is asked for; the last pass is over at its deadline. */
  const isOver = (deadline: number | undefined): boolean => (deadline === undefined ? stopping : now() >= deadline);

  /** Least tried first, oldest first among equals: a new entry goes first and every entry gets its turn. */
  const nextEntries = (entries: readonly StartResultEntry[]): readonly StartResultEntry[] => {
    const listed = new Set(entries.map((entry) => entry.jobId));
    for (const jobId of [...tries.keys()].filter((known) => !listed.has(known))) {
      tries.delete(jobId);
      conflictsReported.delete(jobId);
    }
    return [...entries]
      .sort(
        (left, right) =>
          (tries.get(left.jobId) ?? 0) - (tries.get(right.jobId) ?? 0) ||
          left.at - right.at ||
          left.jobId.localeCompare(right.jobId),
      )
      .slice(0, MAX_REQUESTS_PER_PASS);
  };

  /** Removes a settled entry; answers whether it went. One that cannot be removed stays and is sent again. */
  const removeEntry = async (jobId: string, attempt: 'accepted' | 'discarded', deadline?: number): Promise<boolean> => {
    const removed = outbox.remove(jobId).then((gone) => {
      // A request refused for good drops an unconfirmed result: report it rather than losing it silently, also when
      // the removal ends after the deadline.
      if (gone && attempt === 'discarded') report('fleet-hostd: start-result-dropped');
      return gone;
    });
    return (await beforeDeadline(removed, deadline)) === true;
  };

  /** Sets a contradicted entry aside; answers whether it went. The report comes first: it does not depend on the disk. */
  const setAside = async (jobId: string, deadline?: number): Promise<boolean> => {
    if (!conflictsReported.has(jobId)) {
      conflictsReported.add(jobId);
      report('fleet-hostd: start-result-conflict');
    }
    const answer = await beforeDeadline(outbox.quarantine(jobId), deadline);
    if (answer === undefined) return false;
    if (answer.dropped > 0) report('fleet-hostd: start-result-dropped');
    return answer.ok;
  };

  const runPass = async (deadline?: number): Promise<PassOutcome> => {
    const entries = await beforeDeadline(outbox.list(), deadline);
    if (entries === undefined) return { left: true, progress: false };
    let progress = false;
    for (const entry of nextEntries(entries)) {
      if (isOver(deadline)) break;
      tries.set(entry.jobId, (tries.get(entry.jobId) ?? 0) + 1);
      const attempt = await sendOnce(entry, limitOf(deadline));
      if (attempt === 'network') break;
      if (attempt === 'kept') continue;
      const gone =
        attempt === 'conflict'
          ? await setAside(entry.jobId, deadline)
          : await removeEntry(entry.jobId, attempt, deadline);
      progress ||= gone;
    }
    return { left: entries.length > 0, progress };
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
      // A wake-up from here on asks for one more pass; one that came before is answered by this pass.
      if (woke) backoff = PROGRESS_WAIT_MS;
      woke = false;
      const outcome = await runPass();
      if (woke || stopping) continue;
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
      if (loopTask !== undefined || stopping) return;
      loopTask = loop();
    },
    wake: (): void => {
      woke = true;
      notify?.();
    },
    stop: (lastPassMs: number): Promise<void> => {
      if (stopTask !== undefined) return stopTask;
      stopping = true;
      // One deadline for the whole stop, from this moment: the end of the loop counts towards it.
      const deadline = now() + (Number.isSafeInteger(lastPassMs) ? Math.max(0, lastPassMs) : 0);
      notify?.();
      underWay?.abort();
      const lastPass = async (): Promise<void> => {
        // Never two passes at once: a loop that a slow store still holds at the deadline leaves no time for another.
        await beforeDeadline(loopTask ?? Promise.resolve(), deadline);
        if (now() < deadline) await runPass(deadline);
      };
      stopTask = lastPass();
      return stopTask;
    },
  };
}
