/**
 * Reader of `GET /v1/settings`.
 *
 * The answer is handed on as text, so it is parsed once, by the caller's
 * boundary parser, and never read further than just past the byte limit.
 */

import { MAX_TEXT_BODY_BYTES } from "./text-body";
import type { EndpointRead, LiveEndpointResult } from "./transport";

/** Largest settings answer that is read. */
export const MAX_SETTINGS_BYTES = MAX_TEXT_BODY_BYTES;

export interface SettingsReaders {
  fetchSettings?<T>(fallback: T): Promise<LiveEndpointResult<T | string>>;
}

export function createSettingsReaders(read: EndpointRead): SettingsReaders {
  return {
    fetchSettings<T>(fallback: T): Promise<LiveEndpointResult<T | string>> {
      return read<T | string>("/v1/settings", fallback);
    },
  };
}
