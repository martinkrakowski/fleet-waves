// Adapter helper — the host-side reader of an opencode server's agent list.
/**
 * The host-side wiring of the `OpencodeOrchestratorModelAdapter`'s `readAgents`
 * seam: it asks the opencode server of one lane host for its agent list and
 * returns the decoded body. The request always goes to that host's loopback
 * address — the remote port itself for a local host, the remote port plus one
 * for an ssh host, the port `bin/ocm-run` forwards — so no host name, no
 * operator-supplied URL and no credential ever reaches a command line. Every
 * failure is a fixed, secret-free error, and the auth file is read per call.
 *
 * One read has one budget, and it starts before the auth file is read: the
 * read of the file, the request and the reading of the answer share it, so a
 * file that blocks cannot keep the call (and the scratch lease it holds) past
 * the deadline the caller gave.
 *
 * A body that stalls is cancelled through the reader that holds its lock, and
 * no cancel is awaited without a bound, so an answer that never comes cannot
 * keep the call either.
 */

import { open } from 'node:fs/promises';

import type {
  OpencodeAgentListReader,
  OpencodeOrchestratorHost,
} from './OpencodeOrchestratorModelAdapter.adapter.js';
import { runWithinDeadline, scratchDirectoryRefusal } from './OrchestratorModelDeadline.helper.js';

/** The most bytes one agent-list answer may hold, declared length and streamed bytes alike. */
export const MAX_AGENT_LIST_RESPONSE_BYTES = 1024 * 1024;

/** The most bytes one auth file may hold. */
export const MAX_AUTH_FILE_BYTES = 16 * 1024;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_PORT = 65_535;
const AGENT_LIST_PATH = '/api/agent';
const AUTH_SECRET_KEY = 'OPENCODE_SERVER_PASSWORD';
const AUTH_USER_KEY = 'OPENCODE_SERVER_USERNAME';
const DEFAULT_AUTH_USER = 'opencode';
/** The only own keys an agent-list envelope may hold. */
const ENVELOPE_KEYS = new Set(['data', 'location']);

/** The fixed refusals: none of them carries the request, the body, the file or a credential. */
const OPTIONS_INVALID = 'agent list reader options invalid';
const RESPONSE_TOO_LARGE = 'agent list response too large';
const AUTH_UNREADABLE = 'opencode auth file unreadable';
const REQUEST_FAILED = 'agent list request failed';
const RESPONSE_INVALID = 'agent list response invalid';
const AUTH_INCOMPLETE = 'opencode auth file missing password';

export interface OpencodeAgentListReaderOptions {
  /** The lane host the opencode server runs on. */
  readonly host: OpencodeOrchestratorHost;
  /** The wall-clock budget of one read in milliseconds; 10 000 by default. */
  readonly timeoutMs?: number;
  /** The fetch used for the request; the global `fetch` when omitted. */
  readonly fetchImpl?: typeof fetch;
  /** Reads the auth file's text; the bounded default reader when omitted. */
  readonly readAuthFile?: (path: string) => Promise<string>;
}

/** One call's checked plan; nothing is read or sent before it exists. */
interface ReadPlan {
  readonly url: string;
  readonly scratchDir: string;
  /** The end of the call's budget; the auth file read and the request share it. */
  readonly deadlineMs: number;
  /** The signal of the request; it aborts when the call's budget is spent. */
  readonly signal: AbortSignal;
  readonly authFile: string | null;
  readonly fetchImpl: typeof fetch;
  readonly readAuthFile: (path: string) => Promise<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The port the request goes to: the remote port itself for a local host and
 * the remote port plus one for an ssh host, the port `bin/ocm-run` forwards.
 * An ssh host without room for that forward is refused.
 */
function dialPort(transport: unknown, remotePort: unknown): number | null {
  if (transport !== 'local' && transport !== 'ssh') return null;
  if (typeof remotePort !== 'number' || !Number.isInteger(remotePort)) return null;
  const isSsh = transport === 'ssh';
  const ceiling = isSsh ? MAX_PORT - 1 : MAX_PORT;
  if (remotePort < 1 || remotePort > ceiling) return null;
  return isSsh ? remotePort + 1 : remotePort;
}

/** The budget of one read; an absent budget is the default, an unusable one is a refusal. */
function timeoutOf(value: unknown): number | null {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < 1 || value > MAX_TIMEOUT_MS) return null;
  return value;
}

/** Reads the auth file's text, at most one byte over the cap, and closes it. */
async function readAuthFileBounded(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_AUTH_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return buffer.toString('utf8', 0, total);
  } finally {
    await handle.close();
  }
}

/**
 * The credentials of a shell env file: lines with an optional `export` and an
 * optional pair of matching quotes around the value are read, every other line
 * is ignored, and the last line of a key wins.
 */
function parseAuthFile(text: string): { readonly user: string; readonly secret: string | null } {
  let user = DEFAULT_AUTH_USER;
  let secret: string | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim().replace(/^export[ \t]+/, '');
    const separator = line.indexOf('=');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    const quoted = value.length >= 2 && value[0] === value[value.length - 1];
    const unquoted = quoted && (value.startsWith('"') || value.startsWith("'")) ? value.slice(1, -1) : value;
    if (key === AUTH_USER_KEY) user = unquoted;
    if (key === AUTH_SECRET_KEY) secret = unquoted;
  }
  return { user, secret };
}

/**
 * The basic-auth credential of one call; it never leaves this scope. The read
 * of the file shares the call's budget: a file that blocks is abandoned when
 * the budget is spent, so the call answers within its deadline instead of
 * holding the caller's scratch lease past it.
 */
async function readCredential(plan: ReadPlan, authFile: string): Promise<string> {
  let text: string;
  try {
    const read = await runWithinDeadline(plan.deadlineMs, () => plan.readAuthFile(authFile));
    if (read.kind === 'expired') throw new Error(AUTH_UNREADABLE);
    text = read.value;
  } catch {
    throw new Error(AUTH_UNREADABLE);
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_AUTH_FILE_BYTES) {
    throw new Error(AUTH_UNREADABLE);
  }
  const values = parseAuthFile(text);
  if (values.secret === null) {
    throw new Error(AUTH_INCOMPLETE);
  }
  return Buffer.from(`${values.user}:${values.secret}`, 'utf8').toString('base64');
}

/**
 * Starts a cancel and never waits for it: a cancel that never settles must not
 * hold the call, and a rejection is swallowed. The refusal answers at once.
 */
function startCancel(cancel: () => Promise<unknown> | undefined): void {
  try {
    void Promise.resolve(cancel()).catch(() => undefined);
  } catch {
    // A cancel that fails at once is swallowed too.
  }
}

/**
 * The answer's text, read in chunks and abandoned the moment it passes the
 * cap: a declared oversized length is refused before reading, and an undeclared
 * or lying one is cut at the cap, so a large answer is never fully buffered.
 * Every chunk is read against the call's deadline, so a body that stalls is
 * abandoned at once.
 */
async function readBoundedBody(response: Response, deadlineMs: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_AGENT_LIST_RESPONSE_BYTES) {
    startCancel(() => response.body?.cancel());
    throw new Error(RESPONSE_TOO_LARGE);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  let tooLarge = false;
  let cancelled = false;
  // The reader holds the lock on the body, so a cancel of the body itself is
  // refused while it is held: the cancel goes through the reader, and it is
  // never awaited, so a cancel that never settles does not hold the call.
  const cancelThroughReader = (): void => {
    if (cancelled) return;
    cancelled = true;
    startCancel(() => reader.cancel());
  };
  try {
    for (;;) {
      const chunk = await runWithinDeadline(deadlineMs, () => reader.read());
      if (chunk.kind === 'expired') {
        cancelThroughReader();
        throw new Error(REQUEST_FAILED);
      }
      const { done, value } = chunk.value;
      if (done || value === undefined) break;
      if (total + value.byteLength > MAX_AGENT_LIST_RESPONSE_BYTES) {
        tooLarge = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    throw new Error(REQUEST_FAILED);
  } finally {
    cancelThroughReader();
  }
  if (tooLarge) {
    throw new Error(RESPONSE_TOO_LARGE);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * One read of the agent list: the decoded body, or a fixed refusal. The body
 * is an agent list when it is a bare list, or an envelope that holds exactly
 * `data` (an array) and, at most, `location`; any other own key is refused,
 * the reserved ones included. The auth file read, the request and the reading
 * of the answer share the call's budget: a step that outlives it is abandoned
 * and the call refuses.
 */
async function readAgentList(plan: ReadPlan): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'x-opencode-directory': plan.scratchDir,
  };
  if (plan.authFile !== null) {
    headers['Authorization'] = `Basic ${await readCredential(plan, plan.authFile)}`;
  }
  let response: Response;
  try {
    // The request shares the budget with the auth file read: a budget spent
    // there leaves none here, and then no request is sent at all.
    const sent = await runWithinDeadline(plan.deadlineMs, () =>
      plan.fetchImpl(plan.url, {
        method: 'GET',
        headers,
        signal: plan.signal,
        // Never follow a redirect: the address is the loopback one, so a 3xx is a
        // failure of this request, not a new destination to ask.
        redirect: 'error',
      }),
    );
    if (sent.kind === 'expired') throw new Error(REQUEST_FAILED);
    response = sent.value;
  } catch {
    throw new Error(REQUEST_FAILED);
  }
  if (response.status !== 200) {
    // The cancel of the answer is never awaited: a body whose cancel never
    // settles must not hold the refusal.
    startCancel(() => response.body?.cancel());
    throw new Error(REQUEST_FAILED);
  }
  // The body read shares the budget: a body that stalls is abandoned at the
  // deadline and cancelled through the reader that holds its lock.
  const text = await readBoundedBody(response, plan.deadlineMs);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(RESPONSE_INVALID);
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!isRecord(parsed)) {
    throw new Error(RESPONSE_INVALID);
  }
  const keys = Object.keys(parsed);
  if (!keys.includes('data') || !keys.every((key) => ENVELOPE_KEYS.has(key)) || !Array.isArray(parsed['data'])) {
    throw new Error(RESPONSE_INVALID);
  }
  return parsed;
}

/**
 * The host-side reader of the agent list of one lane host. The factory itself
 * never throws; the reader it returns rejects with a fixed error when the
 * options, the auth file, the request or the answer are unusable. The
 * transport, the port, the budget and the scratch directory are checked on
 * every call, before any file is read and before any request is sent, and the
 * budget starts there: it covers the auth file read as well as the request.
 */
export function createOpencodeAgentListReader(
  options: OpencodeAgentListReaderOptions,
): OpencodeAgentListReader {
  const source: Record<string, unknown> = isRecord(options) ? options : {};
  const host: Record<string, unknown> = isRecord(source['host']) ? source['host'] : {};
  return async (scratchDir: string): Promise<unknown> => {
    const port = dialPort(host['transport'], host['remotePort']);
    const timeoutMs = timeoutOf(source['timeoutMs']);
    if (port === null || timeoutMs === null) {
      throw new Error(OPTIONS_INVALID);
    }
    if (typeof scratchDir !== 'string' || scratchDirectoryRefusal(scratchDir) !== null) {
      throw new Error(OPTIONS_INVALID);
    }
    const authFile = host['authFile'];
    const fetchImpl = source['fetchImpl'];
    const readAuthFile = source['readAuthFile'];
    // The budget of the whole call starts here, before the auth file is read,
    // so the read of the file and the request share it.
    const deadlineMs = Date.now() + timeoutMs;
    return readAgentList({
      url: `http://127.0.0.1:${port}${AGENT_LIST_PATH}`,
      scratchDir,
      deadlineMs,
      signal: AbortSignal.timeout(timeoutMs),
      authFile: typeof authFile === 'string' && authFile.trim() !== '' ? authFile.trim() : null,
      fetchImpl: typeof fetchImpl === 'function' ? (fetchImpl as typeof fetch) : fetch,
      readAuthFile:
        typeof readAuthFile === 'function'
          ? (readAuthFile as (path: string) => Promise<string>)
          : readAuthFileBounded,
    });
  };
}
