/**
 * UI-T6b: the browser half of the web session exchange.
 *
 * The operator pastes a URL whose fragment carries the single-use login code.
 * The fragment never reaches the web server (fragments are not sent in HTTP
 * requests): this module strips it from the address bar and posts the code to
 * the same-origin `POST /api/session`, which performs the server-side
 * `/sessions/login` call. The returned web session id is kept in
 * `sessionStorage` only — never in `localStorage` and never in a cookie, which
 * are not port-scoped. The login code and the session id are secrets in this
 * tab; nothing here renders, logs, or forwards them.
 *
 * Browser-safe: no `node:*` imports.
 */

import { describeFailure } from "./api/describe-failure";

export const WEB_SESSION_STORAGE_KEY = "fleet.web.sessionId";
export const WEB_SESSION_HEADER = "x-fleet-web-session";
export const WEB_SESSION_EXCHANGE_PATH = "/api/session";
export const WEB_WRITE_PROXY_PATH = "/api/write";
export const WEB_LOGOUT_PATH = "/api/logout";
export const LOGIN_CODE_MAX_LENGTH = 128;

const LOGIN_CODE_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The storage surface this module touches: `sessionStorage` only. */
export type WebSessionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface WebSessionLocationLike {
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
}

export interface WebSessionHistoryLike {
  replaceState(data: unknown, unused: string, url?: string | null): void;
}

export type BootstrapWebSessionResult =
  | {
      readonly status: "authenticated";
      readonly webSessionId: string;
      readonly scopes: readonly string[];
      readonly actor: string;
    }
  | { readonly status: "existing"; readonly webSessionId: string }
  | { readonly status: "unauthenticated"; readonly reason: string };

export type PostWriteOperationResult =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | {
      readonly ok: false;
      readonly status: number | null;
      readonly error: string;
      /** The proxy's parsed answer body, when one was readable. */
      readonly body?: unknown;
      /** Set only when nothing left this tab. Absent means "not known". */
      readonly sent?: false;
      /** Set when headers arrived but the body did not arrive whole. */
      readonly incomplete?: "late" | "cut";
    };

export interface BootstrapWebSessionOptions {
  readonly location?: WebSessionLocationLike;
  readonly history?: WebSessionHistoryLike;
  readonly storage?: WebSessionStorage;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface PostWriteOperationOptions {
  readonly operationId: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly payload?: unknown;
  readonly storage?: WebSessionStorage;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface LogoutWebSessionOptions {
  readonly storage?: WebSessionStorage | null;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export type LogoutWebSessionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

const DEFAULT_TIMEOUT_MS = 10_000;

/** The callers read "timed out" in the first of these as a passed time limit. */
const LATE_ERROR = "the request timed out and the outcome is unknown";
const CUT_ERROR = "the answer was cut off; the outcome is unknown";
const LATE_LOGIN_REASON = "the web login was not answered in time; the login code may be spent";

/** The fixed texts of `POST /api/session` a tab may show; any other is left out. */
const LOGIN_REFUSALS: Readonly<Record<number, readonly string[]>> = {
  400: ["Bad Request: the login code is missing or malformed"],
  403: ["Forbidden: the web login code was refused"],
  502: [
    "the api boundary refused the web login",
    "the api boundary web login answer was unreadable",
    "the api boundary answer exceeded the allowed size",
  ],
  503: ["api boundary is not configured", "Service Unavailable: the web session store is full"],
  504: ["the api boundary did not answer the web login in time; the login code may be spent"],
};

/**
 * Read the single-use login code out of a URL fragment. Accepts the bare code,
 * a leading "#", and an optional `code=` or `token=` prefix. Returns null when
 * the fragment is empty, longer than `LOGIN_CODE_MAX_LENGTH`, or contains any
 * character outside `[A-Za-z0-9._-]`.
 */
export function extractFragmentLoginCode(hash: string): string | null {
  if (typeof hash !== "string") {
    return null;
  }
  let candidate = hash.startsWith("#") ? hash.slice(1) : hash;
  if (candidate.startsWith("code=")) {
    candidate = candidate.slice("code=".length);
  } else if (candidate.startsWith("token=")) {
    candidate = candidate.slice("token=".length);
  }
  if (candidate.length === 0 || candidate.length > LOGIN_CODE_MAX_LENGTH) {
    return null;
  }
  if (!LOGIN_CODE_PATTERN.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Replace the current history entry with the fragment-free URL so the login
 * code leaves the address bar before anything else happens. Never throws: a
 * refused `replaceState` leaves the fragment in place and the exchange still
 * proceeds from the already-extracted code.
 */
export function stripUrlFragment(
  locationLike: WebSessionLocationLike,
  historyLike: WebSessionHistoryLike,
): void {
  try {
    historyLike.replaceState(null, "", locationLike.pathname + locationLike.search);
  } catch {
    // Never throws; the fragment may remain in the address bar.
  }
}

/**
 * Read the stored web session id from `sessionStorage`. Returns null when no
 * id is stored or when storage is unavailable (a SecurityError in a hardened
 * browser, or plain absence in a non-browser runtime).
 */
export function readStoredWebSessionId(storage?: WebSessionStorage | null): string | null {
  try {
    const target = storage ?? globalThis.sessionStorage;
    const value = target.getItem(WEB_SESSION_STORAGE_KEY);
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Store the web session id in `sessionStorage`. Returns false instead of
 * throwing when storage is unavailable.
 */
export function writeStoredWebSessionId(
  sessionId: string,
  storage?: WebSessionStorage | null,
): boolean {
  try {
    const target = storage ?? globalThis.sessionStorage;
    target.setItem(WEB_SESSION_STORAGE_KEY, sessionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the web session id from `sessionStorage`. Never throws.
 */
export function clearStoredWebSessionId(storage?: WebSessionStorage | null): void {
  try {
    const target = storage ?? globalThis.sessionStorage;
    target.removeItem(WEB_SESSION_STORAGE_KEY);
  } catch {
    // Never throws.
  }
}

interface SessionExchangeSuccessBody {
  readonly webSessionId: string;
  readonly scopes: readonly string[];
  readonly actor: string;
}

function isSessionExchangeSuccessBody(value: unknown): value is SessionExchangeSuccessBody {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as { readonly webSessionId?: unknown; readonly scopes?: unknown; readonly actor?: unknown };
  if (typeof record.webSessionId !== "string" || record.webSessionId.length === 0) {
    return false;
  }
  if (!Array.isArray(record.scopes) || !record.scopes.every((scope) => typeof scope === "string")) {
    return false;
  }
  return typeof record.actor === "string" && record.actor.length > 0;
}

/**
 * Establish (or re-read) the web session for this tab. With a login code in
 * the URL fragment it strips the fragment first and exchanges the code;
 * without one it reports the stored session when present. Never throws: every
 * failure is reported as `{ status: "unauthenticated", reason }` with a
 * host-free reason, and a failed exchange never writes `sessionStorage`.
 */
export async function bootstrapWebSession(
  options: BootstrapWebSessionOptions = {},
): Promise<BootstrapWebSessionResult> {
  const locationLike = options.location ?? globalThis.location;
  const historyLike = options.history ?? globalThis.history;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let code: string | null = null;
  if (locationLike !== undefined) {
    code = extractFragmentLoginCode(locationLike.hash);
    if (historyLike !== undefined && locationLike.pathname !== undefined) {
      stripUrlFragment(locationLike, historyLike);
    }
  }

  if (code === null) {
    const stored = readStoredWebSessionId(options.storage);
    if (stored !== null) {
      return { status: "existing", webSessionId: stored };
    }
    return { status: "unauthenticated", reason: "no login code in the url fragment" };
  }

  let answer: Answer;
  try {
    answer = await fetchWithTimeout(
      fetchImpl,
      WEB_SESSION_EXCHANGE_PATH,
      { code },
      timeoutMs,
    );
  } catch (error) {
    const reason = (error as Error).message === LATE_ERROR ? LATE_LOGIN_REASON : describeFailure(error);
    return { status: "unauthenticated", reason };
  }

  const { response, body: parsed } = answer;
  if (answer.fault === LATE_ERROR) {
    return { status: "unauthenticated", reason: LATE_LOGIN_REASON };
  }
  if (!response.ok) {
    return { status: "unauthenticated", reason: loginRefusal(response.status, parsed) };
  }

  if (!isSessionExchangeSuccessBody(parsed)) {
    return { status: "unauthenticated", reason: "the session exchange answer was unreadable" };
  }

  if (!writeStoredWebSessionId(parsed.webSessionId, options.storage)) {
    return {
      status: "unauthenticated",
      reason: "the browser refused to keep the session in this tab",
    };
  }

  return {
    status: "authenticated",
    webSessionId: parsed.webSessionId,
    scopes: parsed.scopes,
    actor: parsed.actor,
  };
}

function loginRefusal(status: number, body: unknown): string {
  const error = (body as { readonly error?: unknown } | null)?.error;
  const known = LOGIN_REFUSALS[status]?.find((text) => text === error);
  return known ?? `the session exchange answered ${status}`;
}

/**
 * Send one write operation through the same-origin `POST /api/write` proxy.
 * The web session id travels in `WEB_SESSION_HEADER`; the browser never talks
 * to the API boundary directly for writes and never sees a bearer token.
 * A 401 answer clears the stored session id. An answer whose body is late or
 * cut off has no status here: the outcome is unknown. Never throws.
 */
export async function postWriteOperation(
  options: PostWriteOperationOptions,
): Promise<PostWriteOperationResult> {
  const webSessionId = readStoredWebSessionId(options.storage);
  if (webSessionId === null) {
    return { ok: false, status: null, error: "no web session is stored in this tab", sent: false };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let answer: Answer;
  try {
    answer = await fetchWithTimeout(
      fetchImpl,
      WEB_WRITE_PROXY_PATH,
      {
        operationId: options.operationId,
        params: options.params ?? {},
        payload: options.payload ?? {},
      },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      { [WEB_SESSION_HEADER]: webSessionId },
    );
  } catch (error) {
    return { ok: false, status: null, error: describeFailure(error) };
  }

  const { response, body, fault } = answer;
  if (response.status === 401) {
    clearStoredWebSessionId(options.storage);
  }
  if (fault !== null) {
    return { ok: false, status: null, error: fault, incomplete: fault === LATE_ERROR ? "late" : "cut" };
  }
  if (response.ok) {
    return { ok: true, status: response.status, body };
  }

  const error =
    typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : `the write proxy answered ${response.status}`;
  return { ok: false, status: response.status, error, body };
}

/**
 * End this tab's web session. The stored session id is cleared first, whatever
 * the server answers, then `POST /api/logout` asks the web server to forget it.
 * With no stored session nothing is sent. Never throws.
 */
export async function logoutWebSession(
  options: LogoutWebSessionOptions = {},
): Promise<LogoutWebSessionResult> {
  const webSessionId = readStoredWebSessionId(options.storage);
  clearStoredWebSessionId(options.storage);
  if (webSessionId === null) {
    return { ok: true };
  }

  try {
    const { response } = await fetchWithTimeout(
      options.fetchImpl ?? globalThis.fetch.bind(globalThis),
      WEB_LOGOUT_PATH,
      {},
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      { [WEB_SESSION_HEADER]: webSessionId },
    );
    return response.ok
      ? { ok: true }
      : { ok: false, error: `the logout route answered ${response.status}` };
  } catch (error) {
    return { ok: false, error: describeFailure(error) };
  }
}

interface Answer {
  readonly response: Response;
  /** The parsed JSON body; null when there is none or it is not JSON. */
  readonly body: unknown;
  /** Why the body did not arrive whole, or null when it did. */
  readonly fault: typeof LATE_ERROR | typeof CUT_ERROR | null;
}

/**
 * The body as text. A signal given to `fetch` may not reach the body once the
 * headers are in, so this listener cancels the reader itself.
 */
async function readTextWithin(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const end = (): void => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", end, { once: true });
  try {
    if (signal.aborted) end();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const chunk = await reader.read();
      // A cancelled read reports an ordinary end.
      if (signal.aborted) {
        throw new Error(LATE_ERROR);
      }
      if (chunk.done) {
        return text + decoder.decode();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", end);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * One POST whose answer, headers and body, must arrive within the limit. Throws
 * when no headers arrive; a body that is late or cut off is a `fault`.
 */
async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  path: string,
  body: unknown,
  timeoutMs: number,
  extraHeaders: Record<string, string> = {},
): Promise<Answer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  try {
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...extraHeaders },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw controller.signal.aborted ? new Error(LATE_ERROR) : error;
    }
    try {
      const text = await readTextWithin(response, controller.signal);
      return { response, body: parseJson(text), fault: null };
    } catch {
      return { response, body: null, fault: controller.signal.aborted ? LATE_ERROR : CUT_ERROR };
    }
  } finally {
    clearTimeout(timer);
  }
}
