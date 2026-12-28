/**
 * Server-side loader for the Lanes page's live data layer.
 *
 * Reads `GET /v1/attempts` through the web API client and degrades to the
 * deterministic fixture when the boundary is unconfigured, unimplemented or
 * returns an unexpected shape. The fixture is the authority whenever the API
 * body cannot be trusted, so the page renders rows and reports why.
 */

import type { FleetWebApiClient } from "../../lib/api-client";
import { serverReads } from "../../shell/server-reads";
import {
  attempts as fixtureAttempts,
  capacity as fixtureCapacity,
  workOrders as fixtureWorkOrders,
  type AttemptSummary,
  type WorkOrderSummary,
} from "./fixture";
import {
  parseAttemptListEnvelope,
  toAttemptSummary,
  toWorkOrderSummary,
} from "./map-attempt";

export interface LanesData {
  source: "api" | "fixture-fallback";
  fallbackReason: string | null;
  observedAtIso: string;
  attempts: AttemptSummary[];
  workOrders: Record<string, WorkOrderSummary>;
  capacity: { host: string; port: number; slots: number } | null;
  total: number;
  truncated: boolean;
}

function fixtureLanesData(reason: string, observedAtIso: string): LanesData {
  return {
    source: "fixture-fallback",
    fallbackReason: reason,
    observedAtIso,
    attempts: fixtureAttempts,
    workOrders: fixtureWorkOrders,
    capacity: fixtureCapacity,
    total: fixtureAttempts.length,
    truncated: false,
  };
}

export async function loadLanesData(
  client: FleetWebApiClient = serverReads,
  now: () => Date = () => new Date(),
): Promise<LanesData> {
  const observedAtIso = now().toISOString();
  const endpoint = await client.fetchAttemptList({ limit: 200 }, null).catch(
    () => ({
      source: "fixture-fallback" as const,
      status: null,
      data: null,
      fallbackReason: "the attempts list could not be loaded",
    }),
  );

  if (endpoint.source === "fixture-fallback") {
    return fixtureLanesData(
      endpoint.fallbackReason ?? "the api client gave no fallback reason",
      observedAtIso,
    );
  }

  const parsed = parseAttemptListEnvelope(endpoint.data);
  if (!parsed) {
    const code =
      typeof endpoint.data === "object" &&
      endpoint.data !== null &&
      typeof (endpoint.data as Record<string, unknown>).code === "string"
        ? ((endpoint.data as Record<string, unknown>).code as string)
        : null;
    const reason =
      code !== null && code !== "OK"
        ? `api boundary answered ${code} for /v1/attempts`
        : "api boundary returned an unexpected attempt list shape";
    return fixtureLanesData(reason, observedAtIso);
  }

  const attempts = parsed.rows.map(toAttemptSummary);
  const workOrders: Record<string, WorkOrderSummary> = {};
  for (const row of parsed.rows) {
    const woId = row.attempt.workOrderId;
    if (row.workOrder !== null || !Object.hasOwn(workOrders, woId)) {
      const summary = toWorkOrderSummary(row);
      Object.defineProperty(workOrders, woId, {
        value: summary,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  return {
    source: "api",
    fallbackReason: null,
    observedAtIso,
    attempts,
    workOrders,
    capacity: null,
    total: parsed.total,
    truncated: parsed.truncated,
  };
}
