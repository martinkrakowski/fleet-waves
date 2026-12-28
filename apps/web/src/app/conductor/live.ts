/**
 * Server-side loader for the Conductor page's live data layer.
 *
 * Reads `GET /v1/runs` and `GET /v1/runs/passes` once, server side. There is
 * no fixture: an unconfigured boundary renders a banner, and every other
 * unread renders an error view with its reason — never sample rows. The
 * schedule is authoritative; a failed or illegible pass list renders as
 * `unreadable` (never as an empty readable list, which would look like
 * "no passes recorded yet") rather than failing the page. The run board is
 * parsed from the same envelope: an `unknown` store outcome is surfaced with
 * its reason, and a malformed board refuses into the error view rather than
 * guessing.
 */

import {
  createFleetWebApiClient,
  type FleetWebApiClient,
  type LiveEndpointResult,
} from "../../lib/api-client";
import { NOT_IMPLEMENTED_STATUS } from "../../lib/api/transport";
import { NOT_CONFIGURED_REASON } from "../attempt/live";
import { parseScheduleEnvelope, type ScheduleView } from "./map-schedule";
import {
  parseConductorPassesEnvelope,
  type PassListView,
} from "./map-passes";
import {
  parseReaperFindingsEnvelope,
  type ReaperFindingsView,
} from "./map-reaper-findings";
import {
  parseRunDetailEnvelope,
  parseRunsBoardEnvelope,
  type RunCardView,
  type RunJournalEntryView,
  type RunsHaltState,
} from "./map-runs";

const PASS_LIST_LIMIT = 32;
const FINDINGS_LIMIT = 200;

export type ConductorView =
  | {
      readonly view: "listed";
      readonly schedule: ScheduleView;
      readonly passes: PassListView;
      readonly findings: ReaperFindingsView;
      readonly runs: readonly RunCardView[];
      readonly runsTruncated: boolean;
    }
  | { readonly view: "unknown"; readonly reason: string }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type ConductorData = ConductorView & {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
};

export type RunDetailView =
  | {
      readonly view: "listed";
      readonly halt: RunsHaltState;
      readonly driverLeaseLapsed: boolean | null;
      readonly run: RunCardView;
      readonly journal: readonly RunJournalEntryView[];
      readonly journalTruncated: boolean;
    }
  | { readonly view: "not-found" }
  | { readonly view: "unknown"; readonly reason: string }
  | { readonly view: "error"; readonly reason: string }
  | { readonly view: "not-configured" };

export type RunDetailData = RunDetailView & {
  readonly source: "api" | "fixture-fallback";
  readonly fallbackReason: string | null;
  readonly observedAtIso: string;
};

const UNREADABLE_PASSES: PassListView = {
  store: "unreadable",
  passes: [],
  total: 0,
  truncated: false,
};

const UNREADABLE_FINDINGS: ReaperFindingsView = {
  store: "unreadable",
  findings: [],
  total: 0,
  truncated: false,
  reason: "unreadable",
  summary: null,
};

function envelopeCode(data: unknown): string | null {
  if (typeof data === "object" && data !== null) {
    const code = (data as Record<string, unknown>).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return null;
}

function notConfigured(observedAtIso: string): ConductorData {
  return {
    view: "not-configured",
    source: "fixture-fallback",
    fallbackReason: NOT_CONFIGURED_REASON,
    observedAtIso,
  };
}

function notConfiguredDetail(observedAtIso: string): RunDetailData {
  return {
    view: "not-configured",
    source: "fixture-fallback",
    fallbackReason: NOT_CONFIGURED_REASON,
    observedAtIso,
  };
}

function fallbackErrorDetail(
  fallbackReason: string | null,
  observedAtIso: string,
): RunDetailData {
  return {
    view: "error",
    reason: fallbackReason ?? "the api client gave no fallback reason",
    source: "fixture-fallback",
    fallbackReason,
    observedAtIso,
  };
}

/**
 * A failed passes read is never an empty readable list: the API answers 200
 * with an empty list when nothing is recorded (VZ6), so every fallback read
 * or envelope the parser refuses is reported `unreadable` instead.
 */
function readPasses(passesEndpoint: LiveEndpointResult<unknown>): PassListView {
  if (passesEndpoint.source !== "api") {
    return UNREADABLE_PASSES;
  }
  return parseConductorPassesEnvelope(passesEndpoint.data) ?? UNREADABLE_PASSES;
}

/**
 * A missing, failed or unparsable findings read is reported `unreadable`
 * rather than an empty list, and never fails the page.
 */
function readFindings(
  findingsEndpoint: LiveEndpointResult<unknown> | undefined,
): ReaperFindingsView {
  if (findingsEndpoint === undefined || findingsEndpoint.source !== "api") {
    return UNREADABLE_FINDINGS;
  }
  return parseReaperFindingsEnvelope(findingsEndpoint.data) ?? UNREADABLE_FINDINGS;
}

function errorReason(data: unknown, path: string): string {
  const code = envelopeCode(data);
  return code !== null && code !== "OK"
    ? `api boundary answered ${code} for ${path}`
    : `api boundary returned an unexpected schedule shape for ${path}`;
}

/**
 * The parsed detail view for an API answer: refused envelopes report one
 * failure, `unknown` outcomes surface their reason, and `not-found` is
 * derived from the API's typed answer.
 */
function detailView(
  endpoint: LiveEndpointResult<unknown>,
  runId: string,
): RunDetailView {
  const parsed = parseRunDetailEnvelope(endpoint.data);
  if (parsed === null) {
    return {
      view: "error",
      reason: errorReason(endpoint.data, `/v1/runs/${runId}`),
    };
  }
  if (parsed.outcome === "not-found") {
    return { view: "not-found" };
  }
  if (parsed.outcome === "unknown") {
    return { view: "unknown", reason: parsed.reason };
  }
  return {
    view: "listed",
    halt: parsed.halt,
    driverLeaseLapsed: parsed.driverLeaseLapsed,
    run: parsed.run,
    journal: parsed.journal,
    journalTruncated: parsed.journalTruncated,
  };
}

/**
 * The board read's fallback outcomes: an unconfigured boundary or a 501
 * NOT_IMPLEMENTED answer both stop auto-refresh, every other fallback is an
 * error with its reason.
 */
function fallbackConductor(
  endpoint: LiveEndpointResult<unknown>,
  observedAtIso: string,
): ConductorData {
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

export async function loadConductor(
  client: Pick<
    FleetWebApiClient,
    "fetchRunSchedule" | "fetchConductorPasses" | "fetchReaperFindings"
  > = createFleetWebApiClient(),
  now: () => Date = () => new Date(),
): Promise<ConductorData> {
  const observedAtIso = now().toISOString();
  const fetchRunSchedule = client.fetchRunSchedule;
  const fetchConductorPasses = client.fetchConductorPasses;
  const fetchReaperFindings = client.fetchReaperFindings;
  if (fetchRunSchedule === undefined || fetchConductorPasses === undefined) {
    return notConfigured(observedAtIso);
  }
  const endpoint = await fetchRunSchedule(null);

  if (endpoint.source === "fixture-fallback") {
    return fallbackConductor(endpoint, observedAtIso);
  }

  const runsParsed = parseRunsBoardEnvelope(endpoint.data);
  if (runsParsed?.kind === "unknown") {
    return {
      view: "unknown",
      reason: runsParsed.reason,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  const parsed = parseScheduleEnvelope(endpoint.data);
  if (parsed === null) {
    const code = envelopeCode(endpoint.data);
    const reason =
      code !== null && code !== "OK"
        ? `api boundary answered ${code} for /v1/runs`
        : "api boundary returned an unexpected schedule shape for /v1/runs";
    return {
      view: "error",
      reason,
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  if (runsParsed === null || runsParsed.kind !== "listed") {
    return {
      view: "error",
      reason: "api boundary returned an unexpected run board shape for /v1/runs",
      source: endpoint.source,
      fallbackReason: endpoint.fallbackReason,
      observedAtIso,
    };
  }

  const passesEndpoint = await fetchConductorPasses(
    { limit: PASS_LIST_LIMIT },
    null,
  );
  const findingsEndpoint =
    fetchReaperFindings === undefined
      ? undefined
      : await fetchReaperFindings({ limit: FINDINGS_LIMIT }, null);

  return {
    view: "listed",
    schedule: parsed,
    passes: readPasses(passesEndpoint),
    findings: readFindings(findingsEndpoint),
    runs: runsParsed.board.runs,
    runsTruncated: runsParsed.board.runsTruncated,
    source: endpoint.source,
    fallbackReason: endpoint.fallbackReason,
    observedAtIso,
  };
}

export async function loadRunDetail(
  runId: string,
  client: Pick<FleetWebApiClient, "fetchRunDetail"> = createFleetWebApiClient(),
  now: () => Date = () => new Date(),
): Promise<RunDetailData> {
  const observedAtIso = now().toISOString();
  const id = runId.trim();
  if (id === "") {
    return {
      view: "error",
      reason: "run id is required",
      source: "fixture-fallback",
      fallbackReason: null,
      observedAtIso,
    };
  }
  const fetchRunDetail = client.fetchRunDetail;
  if (fetchRunDetail === undefined) {
    return notConfiguredDetail(observedAtIso);
  }
  const endpoint = await fetchRunDetail(id, null);

  if (endpoint.source === "fixture-fallback") {
    if (
      endpoint.fallbackReason === NOT_CONFIGURED_REASON ||
      endpoint.status === NOT_IMPLEMENTED_STATUS
    ) {
      // Set the transport's not-configured reason so useAutoRefresh stops.
      return notConfiguredDetail(observedAtIso);
    }
    // The transport discards non-OK bodies, so a 404 fallback is how the
    // API's `not-found` answer arrives.
    if (endpoint.status === 404) {
      return {
        view: "not-found",
        source: endpoint.source,
        fallbackReason: endpoint.fallbackReason,
        observedAtIso,
      };
    }
    return fallbackErrorDetail(endpoint.fallbackReason, observedAtIso);
  }

  const view = detailView(endpoint, id);
  return {
    ...view,
    source: endpoint.source,
    fallbackReason: endpoint.fallbackReason,
    observedAtIso,
  };
}
