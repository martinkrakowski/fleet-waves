import type {
  OrchestratorRequestKind,
  OrchestratorRequestState,
} from "../requests/map-request";
import type { EndpointRead, LiveEndpointResult } from "./transport";

export const REQUESTS_PATH = "/v1/requests";

export interface RequestListQuery {
  readonly projectId?: string;
  readonly state?: OrchestratorRequestState;
  readonly states?: readonly OrchestratorRequestState[];
  readonly kind?: OrchestratorRequestKind;
  readonly limit?: number;
}

/** A request answer kept as text so its strict parser owns the JSON boundary. */
export type SerializedRequestResponse = string;

/**
 * The `/v1/requests` readers. Optional on the composed client so existing test
 * fakes that spell out only the readers they exercise stay assignable; the real
 * client always provides both.
 */
export interface RequestReaders {
  fetchRequestList?<T>(
    query: RequestListQuery,
    fallback: T,
  ): Promise<LiveEndpointResult<T | SerializedRequestResponse>>;
  fetchRequestView?<T>(
    requestId: string,
    fallback: T,
  ): Promise<LiveEndpointResult<T | SerializedRequestResponse>>;
}

export function requestListPath(query: RequestListQuery): string {
  const params = new URLSearchParams();
  if (query.projectId !== undefined) {
    params.set("projectId", query.projectId);
  }
  if (query.state !== undefined) {
    params.set("state", query.state);
  }
  // The API takes `states` only as a repeated key, so a single state is sent twice.
  const states = query.states ?? [];
  for (const state of states.length === 1 ? [...states, ...states] : states) {
    params.append("states", state);
  }
  if (query.kind !== undefined) {
    params.set("kind", query.kind);
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  const queryString = params.toString();
  return queryString ? `${REQUESTS_PATH}?${queryString}` : REQUESTS_PATH;
}

export function requestViewPath(requestId: string): string {
  return `${REQUESTS_PATH}/${encodeURIComponent(requestId)}`;
}

export function createRequestReaders(readText: EndpointRead): RequestReaders {
  return {
    fetchRequestList: async <T>(query: RequestListQuery, fallback: T) =>
      readText<T | SerializedRequestResponse>(requestListPath(query), fallback),
    fetchRequestView: async <T>(requestId: string, fallback: T) =>
      readText<T | SerializedRequestResponse>(requestViewPath(requestId), fallback),
  };
}
