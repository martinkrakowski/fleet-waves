import type { EndpointRead, LiveEndpointResult } from "./transport";

export type QuestionStateQuery =
  | "open"
  | "answered"
  | "rejected"
  | "expired"
  | "acknowledged";

export interface QuestionListQuery {
  readonly state?: QuestionStateQuery;
  /** Ask for a page of at most this many questions, newest first. */
  readonly limit?: number;
  /** Only questions older than this one. Needs `limit`. */
  readonly before?: string;
}

export interface CoordinationReaders {
  fetchCoordinationView<T>(fallback: T): Promise<LiveEndpointResult<T>>;
  fetchAttentionView<T>(fallback: T): Promise<LiveEndpointResult<T>>;
  fetchQuestionList<T>(
    query: QuestionListQuery,
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export function questionListPath(query: QuestionListQuery): string {
  const params = new URLSearchParams();
  if (query.state !== undefined) {
    params.set("state", query.state);
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  if (query.before !== undefined) {
    params.set("before", query.before);
  }
  const queryString = params.toString();
  return queryString ? `/v1/questions?${queryString}` : "/v1/questions";
}

export function createCoordinationReaders(
  read: EndpointRead,
): CoordinationReaders {
  return {
    fetchCoordinationView<T>(
      fallback: T,
    ): Promise<LiveEndpointResult<T>> {
      return read("/v1/coordination", fallback);
    },
    fetchAttentionView<T>(
      fallback: T,
    ): Promise<LiveEndpointResult<T>> {
      return read("/v1/attention", fallback);
    },
    fetchQuestionList<T>(
      query: QuestionListQuery,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> {
      return read(questionListPath(query), fallback);
    },
  };
}
