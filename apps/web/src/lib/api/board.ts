import type { EndpointRead, LiveEndpointResult } from "./transport";

export const BOARD_PATH = "/v1/board";

export interface BoardQueryParams {
  readonly projectId?: string;
  readonly sinceIso?: string;
}

/**
 * The `GET /v1/board` reader. Optional on the composed client so existing test
 * fakes that spell out only the readers they exercise stay assignable; the
 * real client always provides it, and the Board server loader treats an absent
 * reader as not-read.
 */
export interface BoardReaders {
  fetchBoard?<T>(
    params: BoardQueryParams,
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export function createBoardReaders(read: EndpointRead): BoardReaders {
  return {
    fetchBoard: <T>(
      params: BoardQueryParams,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      const query = new URLSearchParams();
      if (typeof params.projectId === "string" && params.projectId.length > 0) {
        query.append("projectId", params.projectId);
      }
      if (typeof params.sinceIso === "string" && params.sinceIso.length > 0) {
        query.append("sinceIso", params.sinceIso);
      }
      const queryString = query.toString();
      const path = queryString ? `${BOARD_PATH}?${queryString}` : BOARD_PATH;
      return read(path, fallback);
    },
  };
}
