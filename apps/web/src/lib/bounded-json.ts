const DEFAULT_MAX_BYTES = 65_536;

/** Most `read` calls one answer may take, the closing one included. */
const MAX_STREAM_READS = 4096;

/** Depth and key rules for upstream answers and, in `write-proxy.ts`, request bodies. */
const MAX_JSON_DEPTH = 8;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Reads the length from the typed array itself, whatever the object claims. */
const intrinsicByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype) as object,
  "byteLength",
)!.get!;

export type BoundedUpstreamJson =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "too-large" | "unreadable" };

interface Cancellable {
  cancel(): unknown;
}

function tooLarge(): BoundedUpstreamJson {
  return { ok: false, reason: "too-large" };
}

function unreadable(): BoundedUpstreamJson {
  return { ok: false, reason: "unreadable" };
}

function ignore(): void {
  // A refusal does not depend on the cancel succeeding.
}

/** Cancel without waiting, so a cancel that fails or never settles changes nothing. */
export function discard(target: Cancellable | null | undefined): void {
  try {
    void Promise.resolve(target?.cancel()).catch(ignore);
  } catch {
    ignore();
  }
}

function declaresMoreThan(header: unknown, maxBytes: number): boolean {
  if (typeof header !== "string") {
    return false;
  }
  const length = Number(header);
  return Number.isFinite(length) && length > maxBytes;
}

/** True when a parsed value has no reserved key and no nesting deeper than 8 levels. */
export function hasSafeJsonStructure(value: unknown, depth = 1): boolean {
  if (value === null || typeof value !== "object") {
    return true;
  }
  if (depth > MAX_JSON_DEPTH) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(
    (key) => !FORBIDDEN_KEYS.has(key) && hasSafeJsonStructure(record[key], depth + 1),
  );
}

function decode(chunks: readonly Uint8Array[], totalBytes: number): BoundedUpstreamJson {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += Reflect.apply(intrinsicByteLength, chunk, []) as number;
  }
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(merged)) as unknown;
  return hasSafeJsonStructure(value) ? { ok: true, value } : unreadable();
}

async function readWithin(
  reader: ReadableStreamDefaultReader<unknown>,
  maxBytes: number,
): Promise<BoundedUpstreamJson> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (let reads = 0; reads < MAX_STREAM_READS; reads += 1) {
    const result = await reader.read();
    if (result.done === true) {
      return decode(chunks, totalBytes);
    }
    const chunk = result.value;
    if (Object.getPrototypeOf(chunk) !== Uint8Array.prototype) {
      return unreadable();
    }
    const byteLength = Reflect.apply(intrinsicByteLength, chunk, []) as number;
    totalBytes += byteLength;
    // Written as a negation so that a limit that is not a number refuses.
    if (!(totalBytes <= maxBytes)) {
      return tooLarge();
    }
    if (byteLength > 0) {
      chunks.push(chunk as Uint8Array);
    }
  }
  return unreadable();
}

/**
 * Read an upstream response body as JSON, within `maxBytes` bytes and a fixed
 * number of reads. It never throws; a refusal carries only a reason.
 *
 * There is no time limit here. A caller must pass its `fetch` an abort signal
 * that also covers the body read, or a slow answer holds this call open.
 */
export async function readBoundedUpstreamJson(
  response: Response,
  maxBytes: number = DEFAULT_MAX_BYTES,
): Promise<BoundedUpstreamJson> {
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  try {
    if (declaresMoreThan(response.headers.get("content-length"), maxBytes)) {
      discard(response.body);
      return tooLarge();
    }
    const body = response.body as ReadableStream<unknown> | null;
    if (body === null) {
      return unreadable();
    }
    reader = body.getReader();
    const result = await readWithin(reader, maxBytes);
    if (!result.ok) {
      discard(reader);
    }
    return result;
  } catch {
    discard(reader);
    return unreadable();
  }
}
