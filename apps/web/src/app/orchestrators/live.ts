/**
 * Server-side loader for the Orchestrators page's live data layer and the
 * root layout's presence chip.
 *
 * `loadOrchestrators` reads `GET /v1/orchestrators` with no query, so both
 * active and retired sessions are carried and filtered in the view. There is
 * no fixture: orchestrators exist only on a station, so an unconfigured
 * boundary and every failed read render an error view with the reason
 * verbatim, never sample data.
 *
 * `loadOrchestratorPresence` feeds the ROOT layout, so it never throws: any
 * failure (including building the client) becomes an error presence rather
 * than taking every page down. It reads active sessions only — the chip
 * speaks about what is attached right now.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
} from "../../lib/api-client";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import {
  parseOrchestratorListEnvelope,
  type OrchestratorSessionView,
} from "./map-orchestrator";

export type OrchestratorsView =
  | {
      readonly view: "listed";
      readonly sessions: readonly OrchestratorSessionView[];
    }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type OrchestratorsData = OrchestratorsView & {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
};

export type OrchestratorPresenceSummary =
  | {
      readonly status: "read";
      readonly sessions: readonly OrchestratorSessionView[];
      readonly observedAtIso: string;
    }
  | { readonly status: "error"; readonly reason: string }
  | { readonly status: "not-read" };

function shapeFailureReason(data: unknown): string {
  const code =
    typeof data === "object" &&
    data !== null &&
    typeof (data as Record<string, unknown>).code === "string"
      ? ((data as Record<string, unknown>).code as string)
      : null;
  return code !== null && code !== "OK"
    ? `api boundary answered ${code} for /v1/orchestrators`
    : "api boundary returned an unexpected orchestrators shape for /v1/orchestrators";
}

export async function loadOrchestrators(
  client: Pick<FleetWebApiClient, "fetchOrchestratorList"> = createFleetWebApiClient(),
  now: () => Date = () => new Date(),
): Promise<OrchestratorsData> {
  const observedAtIso = now().toISOString();
  const endpoint = await client.fetchOrchestratorList?.({}, null);
  if (endpoint === undefined) {
    return {
      view: "not-configured",
      source: "fixture-fallback",
      fallbackReason: NOT_CONFIGURED_REASON,
      observedAtIso,
    };
  }

  if (endpoint.source === "fixture-fallback") {
    if (endpoint.fallbackReason === NOT_CONFIGURED_REASON) {
      return {
        view: "not-configured",
        source: endpoint.source,
        fallbackReason: endpoint.fallbackReason,
        observedAtIso,
      };
    }
    return {
      view: "error",
      reason:
        endpoint.fallbackReason ?? "the api client gave no fallback reason",
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  const parsed = parseOrchestratorListEnvelope(endpoint.data);
  if (parsed === null) {
    return {
      view: "error",
      reason: shapeFailureReason(endpoint.data),
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  return {
    view: "listed",
    sessions: parsed,
    source: endpoint.source,
    fallbackReason: endpoint.fallbackReason,
    observedAtIso,
  };
}

export async function loadOrchestratorPresence(
  client?: Pick<FleetWebApiClient, "fetchOrchestratorList">,
  now: () => Date = () => new Date(),
): Promise<OrchestratorPresenceSummary> {
  try {
    return await loadOrchestratorPresenceUnchecked(
      client ?? createFleetWebApiClient(),
      now,
    );
  } catch {
    return { status: "error", reason: "the orchestrator presence could not be loaded" };
  }
}

async function loadOrchestratorPresenceUnchecked(
  client: Pick<FleetWebApiClient, "fetchOrchestratorList">,
  now: () => Date,
): Promise<OrchestratorPresenceSummary> {
  const endpoint = await client.fetchOrchestratorList?.({ status: "active" }, null);
  if (endpoint === undefined) {
    return { status: "not-read" };
  }

  if (endpoint.source === "fixture-fallback") {
    if (endpoint.fallbackReason === NOT_CONFIGURED_REASON) {
      return { status: "not-read" };
    }
    return {
      status: "error",
      reason:
        endpoint.fallbackReason ?? "the api client gave no fallback reason",
    };
  }

  const parsed = parseOrchestratorListEnvelope(endpoint.data);
  if (parsed === null) {
    return { status: "error", reason: shapeFailureReason(endpoint.data) };
  }

  return {
    status: "read",
    sessions: parsed.filter((s) => s.attached && s.status === "active"),
    observedAtIso: now().toISOString(),
  };
}
