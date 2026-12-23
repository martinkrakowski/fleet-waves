// Setup-mode proxy (onboarding settings UI plan, U3, second part): six fixed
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

/** The socket timeout for the five non-streamed operations. */
export const SETUP_PROXY_TIMEOUT_MS = 15_000;

/** The socket timeout for the streamed doctor operation. */
export const SETUP_DOCTOR_TIMEOUT_MS = 120_000;

export type SetupOperationName =
  | "state"
  | "detect"
  | "recommend"
  | "validate"
  | "write"
  | "doctor";

export type SetupOperation = {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly timeoutMs: number;
  readonly stream: boolean;
};

/** The only six paths the web server may ever forward, each entry frozen too. */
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

function unavailableResponse(): Response {
  return setupErrorResponse(502, "setup-api-unavailable");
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

/** Read a bounded non-stream answer as bytes without parsing it. */
async function collectAnswer(upstream: IncomingMessage, call: Call): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of upstream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_SETUP_PROXY_RESPONSE_BYTES) {
        call.req.destroy();
        finish(call, unavailableResponse());
        return;
      }
      chunks.push(buffer);
    }
  } catch {
    fail(call);
    return;
  }
  finish(
    call,
    new Response(Buffer.concat(chunks), {
      status: upstream.statusCode ?? 502,
      headers: answerHeaders(upstream),
    }),
  );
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
  finish(call, new Response(stream, { status, headers }), true);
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

  upstream.once("data", (first: Buffer) => {
    stopEarlyListeners();
    startDoctorStream(upstream, call, first, status, headers);
  });

  upstream.once("end", () => {
    stopEarlyListeners();
    finish(call, new Response(null, { status, headers }));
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

/** Forward one of the six fixed operations to the setup API on its socket. */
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
