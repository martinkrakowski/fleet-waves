// Setup-mode proxy (onboarding settings UI plan, U3, second part): seven fixed
// operations forwarded over a local Unix socket with the bearer token added
// server-side. Bodies are bounded bytes forwarded and read without parsing;
// no path passthrough, no redirect, no credential in any answer.
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";

import { setupErrorResponse } from "./route-request";

/** A proxied request body may not exceed 256 KiB. */
export const MAX_SETUP_PROXY_REQUEST_BYTES = 256 * 1024;

/** A non-streamed answer and a doctor stream may not exceed 1 MiB. */
export const MAX_SETUP_PROXY_RESPONSE_BYTES = 1024 * 1024;

/** The socket timeout for the six non-streamed operations. */
export const SETUP_PROXY_TIMEOUT_MS = 15_000;

/** The socket timeout for the streamed doctor operation. */
export const SETUP_DOCTOR_TIMEOUT_MS = 120_000;

export type SetupOperationName =
  | "state"
  | "detect"
  | "recommend"
  | "validate"
  | "write"
  | "doctor"
  | "draft";

export type SetupOperation = {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly timeoutMs: number;
  readonly stream: boolean;
};

/** The only seven paths the web server may ever forward, each entry frozen too. */
const SETUP_OPERATION_ENTRIES: Record<SetupOperationName, SetupOperation> = {
  state: { method: "GET", path: "/setup/state", timeoutMs: SETUP_PROXY_TIMEOUT_MS, stream: false },
  detect: { method: "POST", path: "/setup/detect", timeoutMs: SETUP_PROXY_TIMEOUT_MS, stream: false },
  recommend: {
    method: "POST",
    path: "/setup/recommend",
    timeoutMs: SETUP_PROXY_TIMEOUT_MS,
    stream: false,
  },
  validate: {
    method: "POST",
    path: "/setup/validate",
    timeoutMs: SETUP_PROXY_TIMEOUT_MS,
    stream: false,
  },
  write: { method: "POST", path: "/setup/write", timeoutMs: SETUP_PROXY_TIMEOUT_MS, stream: false },
  doctor: {
    method: "POST",
    path: "/setup/doctor",
    timeoutMs: SETUP_DOCTOR_TIMEOUT_MS,
    stream: true,
  },
  draft: { method: "GET", path: "/setup/draft", timeoutMs: SETUP_PROXY_TIMEOUT_MS, stream: false },
};
for (const operation of Object.values(SETUP_OPERATION_ENTRIES)) {
  Object.freeze(operation);
}
export const SETUP_OPERATIONS: Readonly<Record<SetupOperationName, SetupOperation>> =
  Object.freeze(SETUP_OPERATION_ENTRIES);

export type ProxySetupOptions = {
  readonly operation: string;
  readonly socketPath: string;
  readonly token: string;
  readonly body?: Buffer;
  /** Overrides the operation's timeout in tests; production callers omit it. */
  readonly timeoutMs?: number;
};

type Call = {
  readonly req: ClientRequest;
  readonly resolve: (response: Response) => void;
  timeout: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
};

/** Own-key lookup, so reserved prototype keys are never operations. */
export function lookupSetupOperation(operation: unknown): SetupOperation | null {
  if (typeof operation !== "string" || !Object.hasOwn(SETUP_OPERATIONS, operation)) {
    return null;
  }
  return SETUP_OPERATIONS[operation as SetupOperationName];
}

/** Statuses that must carry no body at all; the fetch constructor refuses one. */
const NULL_BODY_STATUSES: readonly number[] = [101, 103, 204, 205, 304];

/** True when the status may not carry a body. */
function isNullBodyStatus(status: number): boolean {
  return NULL_BODY_STATUSES.includes(status);
}

function unavailableResponse(): Response {
  return setupErrorResponse(502, "setup-api-unavailable");
}

/**
 * The fetch constructor refuses a body with a null body status and a status
 * outside 200-599. An answer that cannot be built is reported as `null`, so
 * the caller answers a fixed refusal instead of leaving the promise pending.
 */
function buildAnswer(status: number, body: BodyInit | null, headers: Headers): Response | null {
  try {
    return new Response(body, { status, headers });
  } catch {
    return null;
  }
}

/** Only the status and content type of the API, plus no-store, leave the proxy. */
function answerHeaders(upstream: IncomingMessage): Headers {
  const headers = new Headers();
  headers.set("cache-control", "no-store");
  const raw = upstream.headers["content-type"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === "string" && value.length > 0) {
    headers.set("content-type", value);
  }
  return headers;
}

function clearTimer(call: Call): void {
  if (call.timeout !== undefined) {
    clearTimeout(call.timeout);
    call.timeout = undefined;
  }
}

function finish(call: Call, response: Response, streaming = false): void {
  if (call.settled) {
    return;
  }
  call.settled = true;
  if (!streaming) {
    clearTimer(call);
  }
  call.resolve(response);
}

function fail(call: Call): void {
  call.req.destroy();
  if (call.settled) {
    return;
  }
  finish(call, unavailableResponse());
}

/** Read at most 1 MiB of an answer as bytes; null when the cap is passed. */
async function readBoundedAnswer(upstream: IncomingMessage, call: Call): Promise<Buffer<ArrayBuffer> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of upstream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_SETUP_PROXY_RESPONSE_BYTES) {
        call.req.destroy();
        return null;
      }
      chunks.push(buffer);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks);
}

/** Read a bounded non-stream answer as bytes without parsing it. */
async function collectAnswer(upstream: IncomingMessage, call: Call): Promise<void> {
  const bytes = await readBoundedAnswer(upstream, call);
  if (bytes === null) {
    fail(call);
    return;
  }
  const status = upstream.statusCode ?? 502;
  // A null body status keeps the status and carries no body.
  const body = isNullBodyStatus(status) ? null : bytes;
  finish(call, buildAnswer(status, body, answerHeaders(upstream)) ?? unavailableResponse());
}

function startDoctorStream(
  upstream: IncomingMessage,
  call: Call,
  first: Buffer | null,
  status: number,
  headers: Headers,
): void {
  let total = 0;
  let failed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = (): void => {
        if (failed) {
          return;
        }
        failed = true;
        clearTimer(call);
        call.req.destroy();
        controller.error(new Error("setup-api-unavailable"));
      };
      const onChunk = (chunk: Buffer): void => {
        if (failed) {
          return;
        }
        total += chunk.length;
        if (total > MAX_SETUP_PROXY_RESPONSE_BYTES) {
          stop();
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
      };
      upstream.on("data", onChunk);
      upstream.on("end", () => {
        if (!failed) {
          controller.close();
        }
      });
      upstream.on("error", stop);
      upstream.on("aborted", stop);
      if (first !== null) {
        onChunk(first);
      }
    },
    cancel() {
      failed = true;
      clearTimer(call);
      call.req.destroy();
    },
  });
  const answer = buildAnswer(status, stream, headers);
  if (answer === null) {
    fail(call);
    return;
  }
  finish(call, answer, true);
}

/** Stream the doctor answer, resolving only once its first byte is available. */
function streamAnswer(upstream: IncomingMessage, call: Call): void {
  const headers = answerHeaders(upstream);
  const status = upstream.statusCode ?? 502;
  const onFailure = (): void => fail(call);
  upstream.once("error", onFailure);
  upstream.once("aborted", onFailure);
  upstream.once("close", () => clearTimer(call));

  const stopEarlyListeners = (): void => {
    upstream.removeListener("error", onFailure);
    upstream.removeListener("aborted", onFailure);
  };

  if (isNullBodyStatus(status)) {
    // A null body status carries no stream: the answer keeps the status.
    stopEarlyListeners();
    void collectAnswer(upstream, call);
    return;
  }

  upstream.once("data", (first: Buffer) => {
    stopEarlyListeners();
    startDoctorStream(upstream, call, first, status, headers);
  });

  upstream.once("end", () => {
    stopEarlyListeners();
    finish(call, buildAnswer(status, null, headers) ?? unavailableResponse());
  });
}

function callSetupApi(
  options: ProxySetupOptions,
  operation: SetupOperation,
  body: Buffer,
): Promise<Response> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = { authorization: `Bearer ${options.token}` };
    if (operation.method === "POST") {
      headers["content-type"] = "application/json";
    }
    if (body.length > 0) {
      headers["content-length"] = String(body.length);
    }
    const req = httpRequest({
      socketPath: options.socketPath,
      method: operation.method,
      path: operation.path,
      headers,
    });
    const call: Call = { req, resolve, timeout: undefined, settled: false };
    req.on("response", (upstream) => {
      if (operation.stream) {
        streamAnswer(upstream, call);
      } else {
        void collectAnswer(upstream, call);
      }
    });
    req.on("error", () => fail(call));
    call.timeout = setTimeout(() => fail(call), options.timeoutMs ?? operation.timeoutMs);
    req.end(body.length > 0 ? body : undefined);
  });
}

/** Forward one of the seven fixed operations to the setup API on its socket. */
export async function proxySetupRequest(options: ProxySetupOptions): Promise<Response> {
  const operation = lookupSetupOperation(options.operation);
  if (operation === null) {
    return setupErrorResponse(404, "not-found");
  }
  const body = options.body ?? Buffer.alloc(0);
  if (body.length > MAX_SETUP_PROXY_REQUEST_BYTES) {
    return setupErrorResponse(413, "payload-too-large");
  }
  return callSetupApi(options, operation, body);
}
