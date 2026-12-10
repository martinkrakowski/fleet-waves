/**
 * Shared HTTP read for every web reader.
 *
 * Resolves to a `LiveEndpointResult` and never throws; the token is passed in,
 * never read here.
 */

import { describeFailure } from "./describe-failure";

/** Status the API boundary returns for a use case that is not implemented. */
export const NOT_IMPLEMENTED_STATUS = 501;

/** Where the payload in a `LiveEndpointResult` came from. */
export type LiveEndpointSource = "api" | "fixture-fallback";

export interface LiveEndpointResult<T> {
  readonly source: LiveEndpointSource;
  /** HTTP status, or `null` when no response was ever received. */
  readonly status: number | null;
  readonly data: T;
  /** Why the fixture was used, or `null` when the API answered. */
  readonly fallbackReason: string | null;
}

function apiResult<T>(status: number, data: T): LiveEndpointResult<T> {
  return { source: "api", status, data, fallbackReason: null };
}

function fixtureFallback<T>(
  status: number | null,
  fallback: T,
  fallbackReason: string,
): LiveEndpointResult<T> {
  return { source: "fixture-fallback", status, data: fallback, fallbackReason };
}

/** Trailing slashes on `baseUrl` must not double up with the path slash. */
function endpointUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { readonly name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function withAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ??
        Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
        }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason ??
          Object.assign(new Error("The operation was aborted"), {
            name: "AbortError",
          }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** One endpoint read: the path under the API origin and the fixture to fall back to. */
export type EndpointRead = <T>(
  path: string,
  fallback: T,
) => Promise<LiveEndpointResult<T>>;

export interface EndpointReaderSettings {
  /** Trimmed origin; "" means unconfigured (fixture fallback, no request). */
  readonly baseUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  /** Bearer token read server side by the caller, or null. */
  readonly token: string | null;
}

const MAX_PATH_SEGMENT_LENGTH = 128;

/** A read path is safe when it sits under /v1/ and every segment is a plain name once decoded (an encoded slash is one name). */
function isSafeReadPath(pathname: string): boolean {
  if (!pathname.startsWith("/v1/")) {
    return false;
  }
  for (const raw of pathname.slice("/v1/".length).split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return false;
    }
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.length > MAX_PATH_SEGMENT_LENGTH ||
      segment.includes("\\")
    ) {
      return false;
    }
    for (let index = 0; index < segment.length; index += 1) {
      if (segment.charCodeAt(index) < 0x20) {
        return false;
      }
    }
  }
  return true;
}

export function createEndpointReader(
  settings: EndpointReaderSettings,
): EndpointRead {
  const { baseUrl, fetchImpl, timeoutMs, token } = settings;

  /**
   * Reads one endpoint and degrades to `fallback` on every failure mode. The
   * JSON body is cast to `T` at this boundary: it comes from our own API, and
   * the fixture stays the authority whenever the body cannot be trusted.
   */
  return async function read<T>(
    path: string,
    fallback: T,
  ): Promise<LiveEndpointResult<T>> {
    if (baseUrl.length === 0) {
      return fixtureFallback(null, fallback, "api boundary is not configured");
    }

    const queryStart = path.indexOf("?");
    const pathname = queryStart < 0 ? path : path.slice(0, queryStart);
    if (!isSafeReadPath(pathname)) {
      return fixtureFallback(
        404,
        fallback,
        `invalid path parameter in ${pathname}`,
      );
    }

    const url = endpointUrl(baseUrl, path);

    const headers: Record<string, string> = { accept: "application/json" };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const signal = AbortSignal.timeout(timeoutMs);

    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers,
        // Every API read is live state: a server render must never reuse a cached answer.
        cache: "no-store",
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        return fixtureFallback(
          null,
          fallback,
          `api boundary timed out after ${timeoutMs} ms for ${path}`,
        );
      }
      return fixtureFallback(
        null,
        fallback,
        `api boundary is unreachable: ${describeFailure(error)}`,
      );
    }

    if (response.status === NOT_IMPLEMENTED_STATUS) {
      return fixtureFallback(
        response.status,
        fallback,
        `api boundary returned ${NOT_IMPLEMENTED_STATUS} ` +
          `NOT_IMPLEMENTED for ${path}`,
      );
    }

    if (!response.ok) {
      return fixtureFallback(
        response.status,
        fallback,
        `api boundary returned ${response.status} for ${path}`,
      );
    }

    let payload: unknown;
    try {
      payload = await withAbortSignal(response.json(), signal);
    } catch (error) {
      if (isAbortError(error)) {
        return fixtureFallback(
          null,
          fallback,
          `api boundary timed out after ${timeoutMs} ms for ${path}`,
        );
      }
      return fixtureFallback(
        response.status,
        fallback,
        `api boundary returned unparseable JSON for ${path}: ` +
          describeFailure(error),
      );
    }

    return apiResult(response.status, payload as T);
  };
}
