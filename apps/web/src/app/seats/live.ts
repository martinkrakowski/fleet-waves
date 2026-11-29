/**
 * Server-side loader for the Seats page's live data layer.
 *
 * Reads `GET /v1/seats` once, server side, and — when a project is named in
 * the query — the advisory `GET /v1/seats/next` preview. There is no fixture:
 * an unconfigured boundary renders a banner, and every other unread renders
 * an error view with its reason — never sample seats. A failed preview read
 * degrades the preview slot instead of failing the catalog read.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
} from "../../lib/api-client";
import { type SeatNextQuery } from "../../lib/api/seats";
import { NOT_IMPLEMENTED_STATUS } from "../../lib/api/transport";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import {
  parseSeatCatalogEnvelope,
  parseSeatNextEnvelope,
  type SeatCatalogView,
  type SeatNextView,
} from "./map-seats";

export type OkSeatCatalog = Extract<SeatCatalogView, { outcome: "ok" }>;

/** The advisory next-seat preview slot beside a listed catalog. */
export type SeatPreview =
  | { readonly status: "none" }
  | { readonly status: "ready"; readonly next: SeatNextView }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

export type SeatsView =
  | {
      readonly view: "listed";
      readonly catalog: OkSeatCatalog;
      readonly preview: SeatPreview;
    }
  | { readonly view: "absent" }
  | { readonly view: "unknown" }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type SeatsData = SeatsView & {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
};

/** Page query: the catalog read takes none of it; the preview uses the project. */
export interface SeatsQuery {
  readonly projectId?: string;
  readonly role?: string;
  readonly kind?: string;
  readonly workOrderId?: string;
}

function notConfigured(observedAtIso: string): SeatsData {
  return {
    view: "not-configured",
    source: "fixture-fallback",
    fallbackReason: NOT_CONFIGURED_REASON,
    observedAtIso,
  };
}

/**
 * Reads the envelope `code` without ever invoking a property: an accessor
 * on `code` yields no code (so the caller names the unexpected shape) rather
 * than throwing past the loader.
 */
function envelopeCode(data: unknown): string | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(data, "code");
  if (
    descriptor === undefined ||
    descriptor.get !== undefined ||
    descriptor.set !== undefined
  ) {
    return null;
  }
  return typeof descriptor.value === "string" ? descriptor.value : null;
}

/**
 * Reads the advisory preview. A refused read (HTTP 400) is reported as
 * `refused`; every other failure or malformed payload degrades the slot to
 * `unavailable` — the catalog read never fails because of its preview.
 */
async function readPreview(
  client: Pick<FleetWebApiClient, "fetchSeatNext">,
  query: SeatsQuery,
): Promise<SeatPreview> {
  const fetchSeatNext = client.fetchSeatNext;
  if (fetchSeatNext === undefined || query.projectId === undefined) {
    return { status: "none" };
  }
  const nextQuery: SeatNextQuery = {
    projectId: query.projectId,
    ...(query.role !== undefined ? { role: query.role } : {}),
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
    ...(query.workOrderId !== undefined ? { workOrderId: query.workOrderId } : {}),
  };
  const endpoint = await fetchSeatNext(nextQuery, null);
  if (endpoint.source === "fixture-fallback") {
    if (endpoint.status === 400) {
      return {
        status: "refused",
        reason:
          endpoint.fallbackReason ??
          "the api boundary refused the seat preview without a reason",
      };
    }
    return {
      status: "unavailable",
      reason:
        endpoint.fallbackReason ??
        "the api client gave no fallback reason for /v1/seats/next",
    };
  }
  const parsed = parseSeatNextEnvelope(endpoint.data);
  if (parsed === null) {
    const code = envelopeCode(endpoint.data);
    return {
      status: "unavailable",
      reason:
        code !== null && code !== "OK"
          ? `api boundary answered ${code} for /v1/seats/next`
          : "api boundary returned an unexpected seat preview shape for /v1/seats/next",
    };
  }
  return { status: "ready", next: parsed };
}

export async function loadSeats(
  query: SeatsQuery = {},
  client: Pick<FleetWebApiClient, "fetchSeatCatalog" | "fetchSeatNext"> = createFleetWebApiClient(),
  now: () => Date = () => new Date(),
): Promise<SeatsData> {
  const observedAtIso = now().toISOString();
  const fetchSeatCatalog = client.fetchSeatCatalog;
  if (fetchSeatCatalog === undefined) {
    return notConfigured(observedAtIso);
  }
  const endpoint = await fetchSeatCatalog(null);

  if (endpoint.source === "fixture-fallback") {
    if (
      endpoint.fallbackReason === NOT_CONFIGURED_REASON ||
      endpoint.status === NOT_IMPLEMENTED_STATUS
    ) {
      // Set the transport's not-configured reason so useAutoRefresh stops.
      return notConfigured(observedAtIso);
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

  const parsed = parseSeatCatalogEnvelope(endpoint.data);
  if (parsed === null) {
    const code = envelopeCode(endpoint.data);
    const reason =
      code !== null && code !== "OK"
        ? `api boundary answered ${code} for /v1/seats`
        : "api boundary returned an unexpected seat catalog shape for /v1/seats";
    return {
      view: "error",
      reason,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }
  if (parsed.outcome === "absent" || parsed.outcome === "unknown") {
    return {
      view: parsed.outcome,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  const preview = await readPreview(client, query);

  return {
    view: "listed",
    catalog: parsed,
    preview,
    source: endpoint.source,
    fallbackReason: endpoint.fallbackReason,
    observedAtIso,
  };
}
