/**
 * Reader of `GET /v1/settings`.
 *
 * The answer is handed on as text, so it is parsed once, by the caller's
 * boundary parser, and never read further than just past the byte limit.
 */

import type { EndpointRead, LiveEndpointResult } from "./transport";

/** Largest settings answer that is read. */
export const MAX_SETTINGS_BYTES = 1024 * 1024;

export interface SettingsReaders {
  fetchSettings?<T>(fallback: T): Promise<LiveEndpointResult<T | string>>;
}

/** The body as text. Reading stops as soon as it is over the limit. */
async function readBoundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  // A leading byte order mark is kept, so that it counts against the limit.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let text = "";
  let bytes = 0;
  while (bytes <= MAX_SETTINGS_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text + decoder.decode();
}

/** Wraps `fetch` so that the shared transport yields the body as one string. */
export function asTextBodyFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (!response.ok) {
      return response;
    }
    const text = await readBoundedText(response);
    return new Response(JSON.stringify(text), { status: response.status });
  };
}

export function createSettingsReaders(read: EndpointRead): SettingsReaders {
  return {
    fetchSettings<T>(fallback: T): Promise<LiveEndpointResult<T | string>> {
      return read<T | string>("/v1/settings", fallback);
    },
  };
}
