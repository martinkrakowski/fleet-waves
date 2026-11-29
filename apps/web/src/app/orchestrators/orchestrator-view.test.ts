import { describe, expect, it } from "vitest";
import type { OrchestratorSessionView } from "./map-orchestrator";
import {
  ATTACH_COMMAND,
  SESSION_FILTERS,
  filterSessions,
  formatCliKind,
  parseSessionFilter,
  presenceChipState,
  sessionCounts,
  sortSessions,
} from "./orchestrator-view";

const NOW = "2026-11-29T12:00:00.000Z";

function session(overrides: Partial<OrchestratorSessionView> = {}): OrchestratorSessionView {
  return {
    orchestratorId: "orch-1",
    cliKind: "opencode",
    model: "GLM-5.3-Flash",
    host: "host-1",
    projects: ["fleet-v2"],
    claims: ["dispatch-attempt"],
    scopes: ["read"],
    startedAtIso: "2026-11-29T10:00:00.000Z",
    lastHeartbeatIso: "2026-11-29T11:59:30.000Z",
    leaseUntilIso: "2026-11-29T12:05:00.000Z",
    lastPolledRequestsAtIso: "2026-11-29T11:59:50.000Z",
    status: "active",
    revision: 1,
    attached: true,
    attentive: true,
    ...overrides,
  };
}

describe("formatCliKind", () => {
  it.each([
    ["claude-code", "Claude Code"],
    ["codex", "Codex"],
    ["conductor", "Conductor"],
    ["agy", "agy"],
    ["opencode", "opencode"],
    ["other", "other"],
  ])("maps %s to %s", (cliKind, expected) => {
    expect(formatCliKind(cliKind)).toBe(expected);
  });
});

describe("presenceChipState", () => {
  it("describes an unconfigured boundary", () => {
    const state = presenceChipState({ status: "not-read" }, NOW);
    expect(state.label).toBe("Orchestrator: not configured");
    expect(state.tone).toBe("muted");
    expect(state.iconKind).toBe("orchestrator");
  });

  it("describes a failed read", () => {
    const state = presenceChipState({ status: "error" }, NOW);
    expect(state.label).toBe("Orchestrator: unavailable");
    expect(state.tone).toBe("error");
  });

  it("describes no attached session", () => {
    const state = presenceChipState({ status: "read", sessions: [] }, NOW);
    expect(state.label).toBe("Orchestrator: none attached");
  });

  it("describes the most recently polled attentive session", () => {
    const state = presenceChipState(
      {
        status: "read",
        sessions: [session({ orchestratorId: "orch-2", lastPolledRequestsAtIso: "2026-11-29T11:50:00.000Z" }), session()],
      },
      NOW,
    );
    expect(state.label).toBe(
      "Orchestrator: opencode · GLM-5.3-Flash · attached 30 s ago · looked 10 s ago (+1)",
    );
    expect(state.tone).toBe("ok");
  });

  it("appends (+N) when more sessions are attached", () => {
    const state = presenceChipState(
      {
        status: "read",
        sessions: [session(), session({ orchestratorId: "orch-2", model: null })],
      },
      NOW,
    );
    expect(state.label).toContain(" (+1)");
  });

  it("omits the model when it is null", () => {
    const state = presenceChipState(
      { status: "read", sessions: [session({ model: null })] },
      NOW,
    );
    expect(state.label).toBe(
      "Orchestrator: opencode · attached 30 s ago · looked 10 s ago",
    );
  });

  it("describes attached but non-attentive sessions", () => {
    const state = presenceChipState(
      { status: "read", sessions: [session({ attentive: false })] },
      NOW,
    );
    expect(state.label).toBe(
      "Orchestrator: opencode · GLM-5.3-Flash · attached, not looking (10 s ago)",
    );
    expect(state.tone).toBe("warn");
  });

  it("says never looked when the session has not polled yet", () => {
    const state = presenceChipState(
      {
        status: "read",
        sessions: [session({ attentive: false, lastPolledRequestsAtIso: null })],
      },
      NOW,
    );
    expect(state.label).toBe(
      "Orchestrator: opencode · GLM-5.3-Flash · attached, never looked",
    );
  });
});

describe("session filters, counts and ordering", () => {
  it("exposes the filter list and parses the url value", () => {
    expect(SESSION_FILTERS).toEqual(["attached", "active", "retired", "all"]);
    expect(parseSessionFilter("retired")).toBe("retired");
    expect(parseSessionFilter("nonsense")).toBe("attached");
  });

  const sessions = [
    session({ orchestratorId: "a", attached: false, status: "retired", lastHeartbeatIso: "2026-11-29T09:00:00.000Z" }),
    session({ orchestratorId: "b", attached: false, lastHeartbeatIso: "2026-11-29T11:00:00.000Z" }),
    session({ orchestratorId: "c", lastHeartbeatIso: "2026-11-29T10:00:00.000Z" }),
  ];

  it("filters by attached, active, retired and all", () => {
    expect(filterSessions(sessions, "attached").map((s) => s.orchestratorId)).toEqual(["c"]);
    expect(filterSessions(sessions, "active").map((s) => s.orchestratorId)).toEqual(["b", "c"]);
    expect(filterSessions(sessions, "retired").map((s) => s.orchestratorId)).toEqual(["a"]);
    expect(filterSessions(sessions, "all")).toHaveLength(3);
  });

  it("counts each filter value", () => {
    expect(sessionCounts(sessions)).toEqual({
      attached: 1,
      active: 2,
      retired: 1,
      all: 3,
    });
  });

  it("sorts most recently heartbeated first", () => {
    expect(sortSessions(sessions).map((s) => s.orchestratorId)).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  it("keeps the attach command the CLI defines", () => {
    expect(ATTACH_COMMAND).toBe("fleet-v2 orchestrator attach");
  });
});
