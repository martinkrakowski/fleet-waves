import type { EndpointRead, LiveEndpointResult } from "./transport";

export const PROGRESS_PATH = "/v1/progress";

/**
 * The `GET /v1/progress` reader. Optional on the composed client so existing
 * test fakes that spell out only the readers they exercise stay assignable; the
 * real client always provides it, and the Progress server loader treats an
 * absent reader as not-read.
 */
export interface ProgressReaders {
  fetchProgress?<T>(
    projectIds: readonly string[],
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

export function createProgressReaders(read: EndpointRead): ProgressReaders {
  return {
    fetchProgress: <T>(
      projectIds: readonly string[],
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      const params = new URLSearchParams();
      for (const projectId of projectIds) {
        params.append("projectIds", projectId);
      }
      const queryString = params.toString();
      const path = queryString
        ? `${PROGRESS_PATH}?${queryString}`
        : PROGRESS_PATH;
      return read(path, fallback);
    },
  };
}
