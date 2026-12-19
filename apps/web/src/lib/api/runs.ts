import type { EndpointRead, LiveEndpointResult } from "./transport";

export const RUN_SCHEDULE_PATH = "/v1/runs";

/**
 * The /v1/runs readers. Optional on the composed client so existing test
 * fakes that spell out only the readers they exercise stay assignable; the
 * real client always provides both.
 */
export interface RunReaders {
  fetchRunSchedule?<T>(fallback: T): Promise<LiveEndpointResult<T>>;
  fetchRunDetail?<T>(runId: string, fallback: T): Promise<LiveEndpointResult<T>>;
  fetchRunWatch?<T>(
    runId: string,
    cursor: number | undefined,
    fallback: T,
  ): Promise<LiveEndpointResult<T>>;
}

/**
 * The watch read path of one run. The cursor is only carried when it is a
 * non-negative safe integer; any other value reads the stream from its
 * start rather than sending an unreadable cursor.
 */
export function runWatchPath(runId: string, cursor?: number): string {
  const path = `${RUN_SCHEDULE_PATH}/${encodeURIComponent(runId)}/watch`;
  if (
    typeof cursor === "number" &&
    Number.isSafeInteger(cursor) &&
    cursor >= 0 &&
    !Object.is(cursor, -0)
  ) {
    return `${path}?cursor=${String(cursor)}`;
  }
  return path;
}

export function createRunReaders(read: EndpointRead): RunReaders {
  return {
    fetchRunSchedule: async <T>(fallback: T) =>
      read(RUN_SCHEDULE_PATH, fallback),
    fetchRunDetail: async <T>(runId: string, fallback: T) =>
      read(`${RUN_SCHEDULE_PATH}/${encodeURIComponent(runId)}`, fallback),
    fetchRunWatch: async <T>(
      runId: string,
      cursor: number | undefined,
      fallback: T,
    ) => read(runWatchPath(runId, cursor), fallback),
  };
}
