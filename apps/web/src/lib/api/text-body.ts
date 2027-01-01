/**
 * Hands a successful answer on as bounded text, so that it is parsed once, by
 * the caller's own boundary parser.
 */

/** The largest answer that is read as text. */
export const MAX_TEXT_BODY_BYTES = 1024 * 1024;

/**
 * The body as strict UTF-8 text, or null for bytes that are not UTF-8. A body
 * over the limit is the empty string, which every parser refuses: the chunk
 * that crosses the limit is neither decoded nor kept. A read that fails or
 * times out rejects with its own error.
 */
async function readBoundedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  // A leading byte order mark is kept, so that it counts against the limit.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const stop = (): void => {
    reader.cancel().catch(() => undefined);
  };
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (!done) {
      bytes += value.byteLength;
      if (bytes > MAX_TEXT_BODY_BYTES) {
        stop();
        return "";
      }
    }
    try {
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
    } catch {
      stop();
      return null;
    }
    if (done) {
      return text;
    }
  }
}

/** Wraps `fetch` so that the shared transport yields the body as one string. */
export function asTextBodyFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.ok) {
      return response;
    }
    const text = await readBoundedText(response);
    // An empty body is not JSON, so the transport reports malformed bytes as an unparseable answer.
    return new Response(text === null ? "" : JSON.stringify(text), {
      status: response.status,
    });
  };
}
