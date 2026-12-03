import type { EndpointRead, LiveEndpointResult } from "./transport";

/** Query for the advisory next-seat preview read (`GET /v1/seats/next`). */
export interface SeatNextQuery {
  readonly projectId: string;
  readonly role?: string;
  readonly kind?: string;
  readonly workOrderId?: string;
  readonly attemptId?: string;
  readonly round?: number;
}

/**
 * The /v1/seats readers. Optional on the composed client so existing test
 * fakes that spell out only the readers they exercise stay assignable; the
 * real client always provides them.
 */
export interface SeatReaders {
  fetchSeatCatalog?<T>(fallback: T): Promise<LiveEndpointResult<T>>;
  fetchSeatNext?<T>(
    query: SeatNextQuery,
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
  fetchWorkOrderSeats?<T>(
    workOrderId: string,
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export const SEATS_PATH = "/v1/seats";
export const SEATS_NEXT_PATH = "/v1/seats/next";

export function seatNextPath(query: SeatNextQuery): string {
  const params = new URLSearchParams();
  params.set("projectId", query.projectId);
  if (query.role !== undefined) {
    params.set("role", query.role);
  }
  if (query.kind !== undefined) {
    params.set("kind", query.kind);
  }
  if (query.workOrderId !== undefined) {
    params.set("workOrderId", query.workOrderId);
  }
  if (query.attemptId !== undefined) {
    params.set("attemptId", query.attemptId);
  }
  if (query.round !== undefined) {
    params.set("round", String(query.round));
  }
  return `${SEATS_NEXT_PATH}?${params.toString()}`;
}

export function createSeatReaders(read: EndpointRead): SeatReaders {
  return {
    fetchSeatCatalog: async <T>(fallback: T) => read(SEATS_PATH, fallback),
    fetchSeatNext: async <T>(query: SeatNextQuery, fallback: T) =>
      read(seatNextPath(query), fallback),
    fetchWorkOrderSeats: async <T>(workOrderId: string, fallback: T) =>
      read(`/v1/work-orders/${encodeURIComponent(workOrderId)}/seats`, fallback),
  };
}
