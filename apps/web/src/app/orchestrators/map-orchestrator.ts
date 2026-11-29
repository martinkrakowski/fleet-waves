/**
 * Pure mapping from the `GET /v1/orchestrators` wire envelope to the
 * Orchestrators view's `OrchestratorSessionView` records. A session's
 * `registeredByTokenId` is a credential-adjacent identifier: it is never
 * carried, and no unknown key survives. One malformed record refuses the
 * whole list, so the page reports the read as unexpected instead of trusting
 * a shape it cannot read.
 */

import { isRecord } from "../../lib/attempt-wire";

const CLI_KINDS = new Set([
  "claude-code",
  "agy",
  "opencode",
  "codex",
  "conductor",
  "other",
]);
const STATUSES = new Set(["active", "retired"]);

/** A list larger than this is refused as an unexpected shape, never trusted. */
export const MAX_ORCHESTRATOR_SESSIONS = 256;

export interface OrchestratorSessionView {
  readonly orchestratorId: string;
  readonly cliKind: string;
  readonly model: string | null;
  readonly host: string;
  readonly projects: readonly string[];
  readonly claims: readonly string[];
  readonly scopes: readonly string[];
  readonly startedAtIso: string;
  readonly lastHeartbeatIso: string;
  readonly leaseUntilIso: string;
  readonly lastPolledRequestsAtIso: string | null;
  readonly status: "active" | "retired";
  readonly revision: number;
  readonly attached: boolean;
  readonly attentive: boolean;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseNullableString(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  return parseString(value);
}

function parseStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of value) {
    const text = parseString(item);
    if (text === undefined) {
      return undefined;
    }
    out.push(text);
  }
  return out;
}

function parseEntry(value: unknown): OrchestratorSessionView | undefined {
  if (!isRecord(value) || !isRecord(value.session)) {
    return undefined;
  }
  const session = value.session;
  const orchestratorId = parseString(session.orchestratorId);
  const cliKind = parseString(session.cliKind);
  const model = parseNullableString(session.model);
  const host = parseString(session.host);
  const projects = parseStringList(session.projects);
  const claims = parseStringList(session.claims);
  const scopes = parseStringList(session.scopes);
  const startedAtIso = parseString(session.startedAtIso);
  const lastHeartbeatIso = parseString(session.lastHeartbeatIso);
  const leaseUntilIso = parseString(session.leaseUntilIso);
  const lastPolledRequestsAtIso = parseNullableString(
    session.lastPolledRequestsAtIso,
  );
  const status = parseString(session.status);
  if (
    orchestratorId === undefined ||
    cliKind === undefined ||
    !CLI_KINDS.has(cliKind) ||
    model === undefined ||
    host === undefined ||
    projects === undefined ||
    claims === undefined ||
    scopes === undefined ||
    startedAtIso === undefined ||
    lastHeartbeatIso === undefined ||
    leaseUntilIso === undefined ||
    lastPolledRequestsAtIso === undefined ||
    status === undefined ||
    !STATUSES.has(status) ||
    !isNonNegativeInteger(value.revision) ||
    typeof value.attached !== "boolean" ||
    typeof value.attentive !== "boolean"
  ) {
    return undefined;
  }
  // `registeredByTokenId` and every other unknown key are dropped on purpose.
  return {
    orchestratorId,
    cliKind,
    model,
    host,
    projects,
    claims,
    scopes,
    startedAtIso,
    lastHeartbeatIso,
    leaseUntilIso,
    lastPolledRequestsAtIso,
    status: status as "active" | "retired",
    revision: value.revision,
    attached: value.attached,
    attentive: value.attentive,
  };
}

export function parseOrchestratorListEnvelope(
  payload: unknown,
): readonly OrchestratorSessionView[] | null {
  if (
    !isRecord(payload) ||
    payload.code !== "OK" ||
    !isRecord(payload.result) ||
    !Array.isArray(payload.result.sessions)
  ) {
    return null;
  }
  if (payload.result.sessions.length > MAX_ORCHESTRATOR_SESSIONS) {
    return null;
  }
  const sessions: OrchestratorSessionView[] = [];
  for (const entry of payload.result.sessions) {
    const parsed = parseEntry(entry);
    if (parsed === undefined) {
      return null;
    }
    sessions.push(parsed);
  }
  return sessions;
}
