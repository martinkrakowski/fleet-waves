import type { EndpointRead, LiveEndpointResult } from "./transport";

export const ORCHESTRATORS_PATH = "/v1/orchestrators";

export type OrchestratorStatusQuery = "active" | "retired";

/**
 * The /v1/orchestrators reader. Optional on the composed client so existing
 * test fakes that spell out only the readers they exercise stay assignable;
 * the real client always provides it.
 */
export interface OrchestratorReaders {
  fetchOrchestratorList?<T>(
    query: { readonly status?: OrchestratorStatusQuery },
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export function orchestratorsPath(query: {
  readonly status?: OrchestratorStatusQuery;
}): string {
  const params = new URLSearchParams();
  if (query.status !== undefined) {
    params.set("status", query.status);
  }
  const queryString = params.toString();
  return queryString
    ? `${ORCHESTRATORS_PATH}?${queryString}`
    : ORCHESTRATORS_PATH;
}

export function createOrchestratorReaders(
  read: EndpointRead,
): OrchestratorReaders {
  return {
    fetchOrchestratorList: async <T>(
      query: { readonly status?: OrchestratorStatusQuery },
      fallback: T,
    ) => read(orchestratorsPath(query), fallback),
  };
}
