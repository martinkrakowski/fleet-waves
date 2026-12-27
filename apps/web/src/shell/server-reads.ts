/**
 * Per-render sharing of the two reads that several views of `/lanes` ask for.
 *
 * React `cache` scopes the attempt list (`{ limit: 200 }`) and open questions
 * (`{ state: "open" }`) to one server render: the sidebar, root layout and
 * lanes page share one read of each without caching anything across requests.
 * Other reads pass straight through to the underlying API client, and a caller
 * that passes its own client to a loader still wins over these shared reads.
 */

import { cache } from "react";
import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../lib/api-client";
import {
  loadQuestionSummary as loadQuestionSummaryFromApi,
  type QuestionSummary,
} from "../app/questions/summary";

export type ServerMemo = <T>(fn: () => T) => () => T;

type AttemptListQuery = Parameters<FleetWebApiClient["fetchAttemptList"]>[0];
type QuestionListQuery = Parameters<FleetWebApiClient["fetchQuestionList"]>[0];

const REQUIRED_CLIENT_METHODS = [
  "fetchAttemptView",
  "fetchAttemptList",
  "fetchAttemptJournal",
  "fetchCoordinationView",
  "fetchAttentionView",
  "fetchQuestionList",
  "fetchHeadEvidenceView",
  "fetchProjectList",
  "fetchProjectView",
  "fetchWorkOrderView",
] as const;

function isFleetWebApiClient(value: unknown): value is FleetWebApiClient {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return REQUIRED_CLIENT_METHODS.every(
    (name) => typeof candidate[name] === "function",
  );
}

export function createServerReads(
  memo: ServerMemo = cache,
  createClient: () => FleetWebApiClient = createFleetWebApiClient,
): FleetWebApiClient {
  const base = memo(() => {
    const client = createClient();
    if (!isFleetWebApiClient(client)) {
      throw new TypeError("createServerReads requires a FleetWebApiClient");
    }
    return client;
  });
  const attempts = memo(() => base().fetchAttemptList({ limit: 200 }, null));
  const questions = memo(() => base().fetchQuestionList({ state: "open" }, null));

  return memo(() => ({
    ...base(),
    fetchAttemptList: async <T>(
      query: AttemptListQuery,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (
        query.limit === 200 &&
        query.projectId === undefined &&
        fallback === null
      ) {
        return (await attempts()) as LiveEndpointResult<T>;
      }
      return base().fetchAttemptList(query, fallback);
    },
    fetchQuestionList: async <T>(
      query: QuestionListQuery,
      fallback: T,
    ): Promise<LiveEndpointResult<T>> => {
      if (
        query.state === "open" &&
        query.limit === undefined &&
        query.before === undefined &&
        fallback === null
      ) {
        return (await questions()) as LiveEndpointResult<T>;
      }
      return base().fetchQuestionList(query, fallback);
    },
  }))();
}

/** Stable across one request, scoped by React `cache`; never holds cross-request state. */
export const serverReads: FleetWebApiClient = createServerReads();

/** Open-question summary backed by the shared reads unless a client is passed. */
export async function loadQuestionSummary(
  client?: Pick<FleetWebApiClient, "fetchQuestionList">,
): Promise<QuestionSummary> {
  return loadQuestionSummaryFromApi(client ?? serverReads);
}
