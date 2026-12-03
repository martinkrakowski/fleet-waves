import { describe, expect, it } from "vitest";
import { MAX_ORCHESTRATOR_SESSIONS, parseOrchestratorListEnvelope } from "./map-orchestrator";

function entry(
  overrides: {
    session?: Record<string, unknown>;
    revision?: unknown;
    attached?: unknown;
    attentive?: unknown;
  } = {},
): Record<string, unknown> {
  const { session, revision, attached, attentive } = overrides;
  return {
    session: {
      orchestratorId: "orch-1",
      cliKind: "opencode",
      model: "GLM-5.3-Flash",
      host: "host-1",
      projects: ["fleet-v2"],
      claims: ["dispatch-attempt"],
      scopes: ["read", "message"],
      startedAtIso: "2026-11-29T10:00:00.000Z",
      lastHeartbeatIso: "2026-11-29T10:05:00.000Z",
      leaseUntilIso: "2026-11-29T10:10:00.000Z",
      lastPolledRequestsAtIso: "2026-11-29T10:04:00.000Z",
      status: "active",
      registeredByTokenId: "shared-bearer",
      ...session,
    },
    revision: revision ?? 3,
    attached: attached ?? true,
    attentive: attentive ?? true,
  };
}

function envelope(entries: unknown[]): Record<string, unknown> {
  return {
    operationId: "op-o1",
    code: "OK",
    result: { sessions: entries },
  };
}

describe("parseOrchestratorListEnvelope", () => {
  it("parses a valid envelope with null model and null lastPolledRequestsAtIso", () => {
    const parsed = parseOrchestratorListEnvelope(
      envelope([entry({ session: { model: null, lastPolledRequestsAtIso: null } })]),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed?.[0].model).toBeNull();
    expect(parsed?.[0].lastPolledRequestsAtIso).toBeNull();
    expect(parsed?.[0].cliKind).toBe("opencode");
    expect(parsed?.[0].revision).toBe(3);
  });

  it("strips unknown keys including registeredByTokenId", () => {
    const [view] = parseOrchestratorListEnvelope(envelope([entry()])) ?? [];
    expect(view).not.toHaveProperty("registeredByTokenId");
    expect(view).not.toHaveProperty("session");
    expect(Object.keys(view ?? {})).toEqual([
      "orchestratorId",
      "cliKind",
      "model",
      "host",
      "projects",
      "claims",
      "scopes",
      "startedAtIso",
      "lastHeartbeatIso",
      "leaseUntilIso",
      "lastPolledRequestsAtIso",
      "status",
      "revision",
      "attached",
      "attentive",
    ]);
  });

  it("returns null for a non-OK code", () => {
    expect(parseOrchestratorListEnvelope({ code: "REFUSED", result: {} })).toBeNull();
  });

  it("returns null when result.sessions is not an array", () => {
    expect(
      parseOrchestratorListEnvelope({ code: "OK", result: { sessions: "no" } }),
    ).toBeNull();
    expect(parseOrchestratorListEnvelope({ code: "OK", result: {} })).toBeNull();
  });

  it("returns null for an oversized list", () => {
    const oversized = Array.from(
      { length: MAX_ORCHESTRATOR_SESSIONS + 1 },
      () => entry(),
    );
    expect(parseOrchestratorListEnvelope(envelope(oversized))).toBeNull();
  });

  it("accepts a list at the safe maximum", () => {
    const full = Array.from({ length: MAX_ORCHESTRATOR_SESSIONS }, () => entry());
    expect(parseOrchestratorListEnvelope(envelope(full))).toHaveLength(
      MAX_ORCHESTRATOR_SESSIONS,
    );
  });

  it.each([
    ["a malformed entry", [{}]],
    ["a non-object entry", [42]],
    ["a session that is not an object", [{ session: null, revision: 1, attached: true, attentive: true }]],
  ] as const)("refuses the whole list when %s", (_name, entries) => {
    expect(parseOrchestratorListEnvelope(envelope([...entries]))).toBeNull();
  });

  it.each([
    "claude-code",
    "agy",
    "opencode",
    "codex",
    "conductor",
    "other",
  ])("accepts the known cliKind %s", (cliKind) => {
    expect(
      parseOrchestratorListEnvelope(envelope([entry({ session: { cliKind } })])),
    ).toHaveLength(1);
  });

  it("refuses an unknown cliKind", () => {
    expect(
      parseOrchestratorListEnvelope(
        envelope([entry({ session: { cliKind: "cursor" } })]),
      ),
    ).toBeNull();
  });

  it("refuses an unknown status", () => {
    expect(
      parseOrchestratorListEnvelope(
        envelope([entry({ session: { status: "zombie" } })]),
      ),
    ).toBeNull();
  });

  it.each([
    ["revision", { revision: -1 }],
    ["revision (non-integer)", { revision: 1.5 }],
    ["revision (missing type)", { revision: "3" }],
  ])("refuses a bad %s", (_name, override) => {
    expect(parseOrchestratorListEnvelope(envelope([entry(override)]))).toBeNull();
  });

  it("refuses bad attached/attentive flags", () => {
    expect(parseOrchestratorListEnvelope(envelope([{ ...entry(), attached: "yes" }]))).toBeNull();
    expect(parseOrchestratorListEnvelope(envelope([{ ...entry(), attentive: "yes" }]))).toBeNull();
  });

  it("refuses non-string timestamps, hosts, projects, claims or scopes", () => {
    expect(parseOrchestratorListEnvelope(envelope([entry({ session: { startedAtIso: 1 } })]))).toBeNull();
    expect(parseOrchestratorListEnvelope(envelope([entry({ session: { host: 1 } })]))).toBeNull();
    expect(parseOrchestratorListEnvelope(envelope([entry({ session: { projects: ["ok", 2] } })]))).toBeNull();
    expect(parseOrchestratorListEnvelope(envelope([entry({ session: { claims: "dispatch" } })]))).toBeNull();
    expect(parseOrchestratorListEnvelope(envelope([entry({ session: { scopes: null } })]))).toBeNull();
  });
});
