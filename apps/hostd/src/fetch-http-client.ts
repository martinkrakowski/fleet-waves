import type { HttpClient, HttpRequest, HttpResponse } from './pull-transport.js';

export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Readonly<Record<string, string>>; body: Uint8Array; signal: AbortSignal; redirect: 'manual' },
) => Promise<unknown>;

export interface FetchHttpClientOptions {
  readonly fetch?: FetchLike;
}

interface ChunkReader {
  read(): Promise<{ readonly done?: unknown; readonly value?: unknown }>;
  cancel(): Promise<unknown>;
  releaseLock(): void;
}

const HTTP_FAILED = 'http-failed';
const TOO_LARGE = 'response-too-large';

const nativeByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get;
const nativeSet = Uint8Array.prototype.set;

function httpFailed(): Error {
  return new Error(HTTP_FAILED);
}

function byteLengthOf(chunk: Uint8Array): number {
  if (typeof nativeByteLength !== 'function') throw httpFailed();
  try {
    // a hostile public getter is refused; the native slot is what gets counted
    void chunk.byteLength;
    return nativeByteLength.call(chunk) as number;
  } catch {
    throw httpFailed();
  }
}

function defaultFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== 'function') throw httpFailed();
  return candidate as FetchLike;
}

function limitOf(request: HttpRequest): number {
  let limit: unknown;
  try {
    limit = request.maxResponseBytes;
  } catch {
    throw httpFailed();
  }
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) throw httpFailed();
  return limit;
}

function isStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

function openReader(stream: unknown): ChunkReader {
  try {
    const getReader = (stream as { getReader?: unknown }).getReader;
    if (typeof getReader !== 'function') throw httpFailed();
    return (getReader as () => ChunkReader).call(stream);
  } catch {
    throw httpFailed();
  }
}

async function nextChunk(reader: ChunkReader): Promise<Uint8Array | null> {
  let done: unknown;
  let value: unknown;
  try {
    const step = await reader.read();
    done = step.done;
    value = step.value;
  } catch {
    throw httpFailed();
  }
  if (done === true) return null;
  if (!(value instanceof Uint8Array)) throw httpFailed();
  return value;
}

/** Cancels the stream; a cancel that throws, rejects or answers no promise is ignored. */
async function cancelQuietly(reader: ChunkReader): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // the refusal stands whether or not the cancel succeeds
  }
}

async function readCounted(stream: unknown, limit: number): Promise<Uint8Array> {
  const reader = openReader(stream);
  const chunks: { readonly bytes: Uint8Array; readonly size: number }[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await nextChunk(reader);
      if (chunk === null) break;
      const size = byteLengthOf(chunk);
      total += size;
      if (total > limit) {
        // not awaited: a cancel that never settles must not hold the
        // response-too-large rejection hostage
        void cancelQuietly(reader);
        throw new Error(TOO_LARGE);
      }
      chunks.push({ bytes: chunk, size });
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // a failed release does not change the outcome
    }
  }
  try {
    const body = new Uint8Array(total);
    let offset = 0;
    for (const { bytes, size } of chunks) {
      nativeSet.call(body, bytes, offset);
      offset += size;
    }
    return body;
  } catch {
    throw httpFailed();
  }
}

export function createFetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  return {
    async request(request: HttpRequest): Promise<HttpResponse> {
      const limit = limitOf(request);
      const send = options.fetch ?? defaultFetch();
      let result: unknown;
      try {
        result = await send(request.url, {
          method: 'POST',
          headers: request.headers,
          body: request.body,
          signal: request.signal,
          redirect: 'manual',
        });
      } catch {
        throw httpFailed();
      }
      let status: unknown;
      let body: unknown;
      try {
        if (result === null || result === undefined) throw httpFailed();
        status = (result as { status?: unknown }).status;
        body = (result as { body?: unknown }).body;
      } catch {
        throw httpFailed();
      }
      if (!isStatus(status)) throw httpFailed();
      if (body === null) return { status, body: new Uint8Array() };
      return { status, body: await readCounted(body, limit) };
    },
  };
}
