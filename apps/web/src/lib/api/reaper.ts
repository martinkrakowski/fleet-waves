import type { EndpointRead, LiveEndpointResult } from "./transport";

export const REAPER_FINDINGS_PATH = "/v1/reaper/findings";

/**
 * The `GET /v1/reaper/findings` path: the plain route without a query, or with
 * `?limit=<n>` when a limit is requested. The API bounds the limit at 200.
 */
export function reaperFindingsPath(query: { readonly limit?: number }): string {
  if (query.limit === undefined) {
    return REAPER_FINDINGS_PATH;
  }
  const params = new URLSearchParams({ limit: String(query.limit) });
  return `${REAPER_FINDINGS_PATH}?${params.toString()}`;
}

/**
 * The `GET /v1/reaper/findings` reader. Optional on the composed client so
 * existing test fakes that spell out only the readers they exercise stay
 * assignable; the real client always provides it.
 */
export interface ReaperReaders {
  fetchReaperFindings?<T>(
    query: { readonly limit?: number },
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export function createReaperReaders(read: EndpointRead): ReaperReaders {
  return {
    fetchReaperFindings: async <T>(
      query: { readonly limit?: number },
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => read(reaperFindingsPath(query), fallback),
  };
}
