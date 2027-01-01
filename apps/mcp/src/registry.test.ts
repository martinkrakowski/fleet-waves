// Registry tests with a fake /v1 client (work order item 5): every tool and
// resource calls exactly its route, errors map to isError payloads, no tool
// accepts a path or URL input, and the registry contains only these names.
import { describe, expect, it, vi } from "vitest";
import {
  createFleetApiClient,
  type ApiClientError,
  type ApiClientResult,
  type FleetApiClient,
} from "./client.js";
import { previewDigest } from "./dry-run.js";
import {
  buildRegistry,
  FLEET_RESOURCE_NAMES,
  FLEET_RESOURCE_URIS,
  FLEET_TOOL_NAMES,
  REQUEST_INPUT_MAX_BYTES,
  REQUEST_INPUT_MAX_VALUES,
  requestInputExceedsBound,
  toolAnnotationsFor,
  type FleetRegistry,
} from "./registry.js";

const OK_ENVELOPE: ApiClientResult = {
  operationId: "op-1",
  code: "OK",
  result: { outstanding: [{ id: "wo-1" }] },
};

const PROJECTED_OK_ENVELOPE = {
  operationId: "op-1",
  code: "OK",
  result: {
    undecidedProposals: null,
    unknownActions: null,
    unacknowledgedRelays: null,
    undeliveredObservations: null,
  },
};

const FAILURE: ApiClientResult = {
  ok: false,
  code: "NOT_IMPLEMENTED",
  message: "Not implemented: readProjectAttention.",
  operationId: "op-2",
};

interface RecordedCall {
  method: "GET" | "POST";
  path: string;
}

function fakeClient(
  responses: Record<string, ApiClientResult>,
): FleetApiClient & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const respond = (path: string): ApiClientResult =>
    responses[path] ?? {
      ok: false,
      code: "unmocked-route",
      message: `no canned response for ${path}`,
    };
  return {
    calls,
    get: async (path: string) => {
      calls.push({ method: "GET", path });
      return respond(path);
    },
    post: async (path: string, _body: unknown) => {
      calls.push({ method: "POST", path });
      return respond(path);
    },
  };
}

function toolNamed(registry: FleetRegistry, name: string) {
  const tool = registry.tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`registry is missing tool ${name}`);
  }
  return tool;
}

function resourceAt(registry: FleetRegistry, uri: string) {
  const resource = registry.resources.find((entry) => entry.uri === uri);
  if (!resource) {
    throw new Error(`registry is missing resource ${uri}`);
  }
  return resource;
}

const PATH_URL_INPUT = {
  path: "/v1/relays",
  url: "http://127.0.0.1:9/v1/relays",
};

describe("buildRegistry", () => {
  it("contains only the lane's tool and resource names", () => {
    const registry = buildRegistry(fakeClient({}));
    expect([...registry.tools.map((tool) => tool.name)]).toEqual([
      ...FLEET_TOOL_NAMES,
    ]);
    expect([...registry.tools.map((tool) => tool.name)]).toEqual([
      "fleet_coordination",
      "fleet_attempt",
      "fleet_attempt_list",
      "fleet_attempt_journal",
      "fleet_work_order",
      "fleet_head_evidence",
      "fleet_question_list",
      "fleet_question",
      "fleet_project_list",
      "fleet_lane_run_list",
      "fleet_conductor_status",
      "fleet_brief_preview",
      "fleet_telemetry_status",
      "fleet_owner_ask",
      "fleet_owner_answer_wait",
      "fleet_context_propose",
      "fleet_seat_catalog",
      "fleet_seat_next",
      "fleet_seat_assignments",
      "fleet_reaper_finding_list",
      "fleet_request",
      "fleet_board",
      "fleet_board_lane",
    ]);
    expect([...registry.resources.map((resource) => resource.name)]).toEqual([
      ...FLEET_RESOURCE_NAMES,
    ]);
    expect([...registry.resources.map((resource) => resource.uri)]).toEqual([
      ...FLEET_RESOURCE_URIS,
    ]);
    expect([...registry.resources.map((resource) => resource.uri)]).toEqual([
      "fleet://coordination",
      "fleet://capabilities",
      "fleet://attention",
    ]);
  });

  it("gives fleet://attention a description that answers unavailable until Waves is wired", () => {
    const registry = buildRegistry(fakeClient({}));
    const attention = resourceAt(registry, "fleet://attention");
    expect(attention.description).toContain("unavailable");
    expect(attention.description).toContain("Waves");
  });

  it("registers every resource as JSON", () => {
    const registry = buildRegistry(fakeClient({}));
    for (const resource of registry.resources) {
      expect(resource.uri).toMatch(/^fleet:\/\//);
    }
  });
});

describe("fleet_coordination tool", () => {
  it("calls exactly GET /v1/coordination and returns the projected envelope as pretty JSON", async () => {
    const client = fakeClient({ "/v1/coordination": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_coordination").handler({});
    expect(client.calls).toEqual([{ method: "GET", path: "/v1/coordination" }]);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(PROJECTED_OK_ENVELOPE, null, 2) },
    ]);
  });

  it("the coordination tool and resource answer with the same projection", async () => {
    const client = fakeClient({
      "/v1/coordination": {
        operationId: "op-3",
        code: "OK",
        result: {
          undecidedProposals: [{ id: "r-1", proposalDigest: "d-1" }],
          unknownActions: [],
          unacknowledgedRelays: [],
          undeliveredObservations: [],
        },
      },
    });
    const registry = buildRegistry(client);
    const tool = await toolNamed(registry, "fleet_coordination").handler({});
    const resource = await resourceAt(
      registry,
      "fleet://coordination",
    ).handler();
    const fromTool = JSON.parse(tool.content[0]?.text ?? "");
    expect(JSON.parse(resource.contents[0]?.text ?? "")).toEqual(fromTool);
    expect(fromTool.result.undecidedProposals[0].id).toBe("r-1");
    expect(fromTool.result.undecidedProposals[0]).not.toHaveProperty(
      "proposalDigest",
    );
  });

  it("maps a client failure to isError with code, message and operationId", async () => {
    const client = fakeClient({ "/v1/coordination": FAILURE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_coordination").handler({});
    expect(client.calls).toEqual([{ method: "GET", path: "/v1/coordination" }]);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "NOT_IMPLEMENTED",
      message: "Not implemented: readProjectAttention.",
      operationId: "op-2",
    });
  });

  it("omits operationId from the error payload when the client has none", async () => {
    const client = fakeClient({
      "/v1/coordination": {
        ok: false,
        code: "not-configured",
        message: "FLEET_API_URL is missing.",
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_coordination").handler({});
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "not-configured",
      message: "FLEET_API_URL is missing.",
    });
  });

  it("accepts no input: the schema rejects a path or URL", () => {
    const registry = buildRegistry(fakeClient({}));
    for (const tool of registry.tools) {
      expect(tool.inputSchema.safeParse(PATH_URL_INPUT).success).toBe(false);
    }
  });

  it("refuses path/URL input without calling the client", async () => {
    const client = fakeClient({ "/v1/coordination": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_coordination").handler;
    const result = await handler(PATH_URL_INPUT);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "invalid-input",
      message: "Input does not match the tool schema.",
    });
    expect(client.calls).toEqual([]);
  });
});

describe("fleet resources", () => {
  it.each([
    ["fleet://coordination", "/v1/coordination", PROJECTED_OK_ENVELOPE],
    ["fleet://capabilities", "/v1/capabilities", OK_ENVELOPE],
    ["fleet://attention", "/v1/attention", OK_ENVELOPE],
  ])("%s calls exactly GET %s", async (uri, route, expected) => {
    const client = fakeClient({ [route]: OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await resourceAt(registry, uri).handler();
    expect(client.calls).toEqual([{ method: "GET", path: route }]);
    expect(result.contents).toEqual([
      {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(expected, null, 2),
      },
    ]);
  });

  it("returns the error payload as contents on a client failure", async () => {
    const client = fakeClient({ "/v1/attention": FAILURE });
    const registry = buildRegistry(client);
    const result = await resourceAt(registry, "fleet://attention").handler();
    expect(client.calls).toEqual([{ method: "GET", path: "/v1/attention" }]);
    expect(result.contents[0]?.uri).toBe("fleet://attention");
    expect(result.contents[0]?.mimeType).toBe("application/json");
    expect(JSON.parse(result.contents[0]?.text ?? "")).toEqual({
      code: "NOT_IMPLEMENTED",
      message: "Not implemented: readProjectAttention.",
      operationId: "op-2",
    });
  });

  it("returns only the failure's code, message and operation id for coordination", async () => {
    const client = fakeClient({ "/v1/coordination": FAILURE });
    const registry = buildRegistry(client);
    const result = await resourceAt(registry, "fleet://coordination").handler();
    expect(client.calls).toEqual([{ method: "GET", path: "/v1/coordination" }]);
    expect(JSON.parse(result.contents[0]?.text ?? "")).toStrictEqual({
      code: "NOT_IMPLEMENTED",
      message: "Not implemented: readProjectAttention.",
      operationId: "op-2",
    });
  });
});

/** A valid fleet_owner_ask body, without the tool-refused `askedBy`. */
const OWNER_ASK_BODY = {
  questionId: "q-new",
  title: "Pick a lane model",
  body: "Which lane model should this work order use?",
  options: [
    { id: "o1", label: "Model A", consequence: "Faster, less thorough." },
    { id: "o2", label: "Model B", consequence: "Slower, more thorough." },
  ],
  recommendation: { optionId: "o1", because: "The change is small." },
  doorKind: "one-way" as const,
  idempotencyKey: "ask-one",
};

/** The exact request body the tool builds from OWNER_ASK_BODY. */
const OWNER_ASK_REQUEST_BODY = {
  ...OWNER_ASK_BODY,
  askedBy: "mcp",
};

/** A valid fleet_context_propose body. */
const CONTEXT_PROPOSE_BODY = {
  projectId: "proj-1",
  laneId: "lane-1",
  taskSummary: "Summarize the lane's task.",
};

/** A client that also records POST bodies. */
function recordingPostClient(
  responses: Record<string, ApiClientResult>,
): FleetApiClient & { calls: RecordedCall[]; bodies: unknown[] } {
  const inner = fakeClient(responses);
  const bodies: unknown[] = [];
  return {
    ...inner,
    bodies,
    post: async (path: string, body: unknown) => {
      bodies.push(body);
      return inner.post(path, body);
    },
  };
}

describe("fleet_owner_ask tool", () => {
  it("declares kind mutating, scope message and the mutating annotations", () => {
    const tool = toolNamed(buildRegistry(fakeClient({})), "fleet_owner_ask");
    expect(tool.kind).toBe("mutating");
    expect(tool.scope).toBe("message");
    expect(tool.annotations).toEqual(toolAnnotationsFor("mutating"));
  });

  it("defaults to a dry run: returns the digest of the exact request body without calling /v1", async () => {
    const client = fakeClient({ "/v1/questions": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler(
      OWNER_ASK_BODY,
    );
    expect(client.calls).toEqual([]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      dryRun: true,
      validated: "schema-only",
      previewDigest: previewDigest(OWNER_ASK_REQUEST_BODY),
      requestBody: OWNER_ASK_REQUEST_BODY,
    });
  });

  it("refuses an extra askedBy key without calling the client", async () => {
    const client = fakeClient({ "/v1/questions": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      askedBy: "owner",
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "invalid-input",
      message: "Input does not match the tool schema.",
    });
    expect(client.calls).toEqual([]);
  });

  it("refuses path and url keys without calling the client", async () => {
    const client = fakeClient({});
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      path: "/v1/relays",
      url: "http://127.0.0.1:9/v1/relays",
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "invalid-input",
      message: "Input does not match the tool schema.",
    });
    expect(client.calls).toEqual([]);
  });

  it("refuses a write without preview_digest with digest-mismatch and no post", async () => {
    const client = fakeClient({ "/v1/questions": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      dry_run: false,
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "digest-mismatch",
      message:
        "preview_digest is required and must equal the dry-run digest of the exact request body.",
    });
    expect(client.calls).toEqual([]);
  });

  it("refuses a write whose body no longer matches the echoed digest", async () => {
    const client = fakeClient({ "/v1/questions": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      title: "Mutated after the dry run",
      dry_run: false,
      preview_digest: previewDigest(OWNER_ASK_REQUEST_BODY),
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "digest-mismatch",
      message:
        "preview_digest is required and must equal the dry-run digest of the exact request body.",
    });
    expect(client.calls).toEqual([]);
  });

  it("posts the exact body once and projects the result when the digest matches", async () => {
    const client = recordingPostClient({
      "/v1/questions": {
        operationId: "op-ask",
        code: "OK",
        result: {
          outcome: "asked",
          question: { questionId: "q-new", state: "open", title: "T" },
        },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      dry_run: false,
      preview_digest: previewDigest(OWNER_ASK_REQUEST_BODY),
    });
    expect(client.calls).toEqual([{ method: "POST", path: "/v1/questions" }]);
    expect(client.bodies).toEqual([OWNER_ASK_REQUEST_BODY]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-ask",
      code: "OK",
      result: {
        outcome: "asked",
        question: {
          questionId: "q-new",
          revision: null,
          state: "open",
          doorKind: null,
          askedBy: null,
          askedAt: null,
          expiresAt: null,
          linkedRequestId: null,
          blocks: [],
          recommendation: { optionId: null },
          answer: null,
          asked: {
            source: "owner-question",
            askedBy: null,
            title: "T",
            body: null,
            options: [],
            recommendationBecause: null,
          },
        },
      },
    });
  });

  it("returns a client failure unchanged after the one post", async () => {
    const client = fakeClient({ "/v1/questions": FAILURE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_owner_ask").handler({
      ...OWNER_ASK_BODY,
      dry_run: false,
      preview_digest: previewDigest(OWNER_ASK_REQUEST_BODY),
    });
    expect(client.calls).toEqual([{ method: "POST", path: "/v1/questions" }]);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "NOT_IMPLEMENTED",
      message: "Not implemented: readProjectAttention.",
      operationId: "op-2",
    });
  });

  it("rate limits the 7th call within a minute", async () => {
    const client = fakeClient({});
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_owner_ask").handler;
    for (let i = 0; i < 6; i += 1) {
      const result = await handler(OWNER_ASK_BODY);
      expect(result.isError).toBeUndefined();
    }
    const refused = await handler(OWNER_ASK_BODY);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]?.text ?? "")).toEqual({
      code: "rate-limited",
      message: "Tool fleet_owner_ask is over its rate limit.",
    });
    expect(client.calls).toEqual([]);
  });
});

describe("fleet_context_propose tool", () => {
  it("declares kind mutating, scope message and the mutating annotations", () => {
    const tool = toolNamed(buildRegistry(fakeClient({})), "fleet_context_propose");
    expect(tool.kind).toBe("mutating");
    expect(tool.scope).toBe("message");
    expect(tool.annotations).toEqual(toolAnnotationsFor("mutating"));
  });

  it("defaults to a dry run: returns the digest of the exact request body without calling /v1", async () => {
    const client = fakeClient({});
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_context_propose").handler(
      CONTEXT_PROPOSE_BODY,
    );
    expect(client.calls).toEqual([]);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      dryRun: true,
      validated: "schema-only",
      previewDigest: previewDigest(CONTEXT_PROPOSE_BODY),
      requestBody: CONTEXT_PROPOSE_BODY,
    });
  });

  it("refuses an extra pathPrefixes key without calling the client", async () => {
    const client = fakeClient({});
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_context_propose").handler({
      ...CONTEXT_PROPOSE_BODY,
      pathPrefixes: ["src/"],
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "invalid-input",
      message: "Input does not match the tool schema.",
    });
    expect(client.calls).toEqual([]);
  });

  it("refuses a write without preview_digest and one with a mutated body", async () => {
    const client = fakeClient({ "/v1/knowledge/proposals": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_context_propose").handler;
    const missing = await handler({
      ...CONTEXT_PROPOSE_BODY,
      dry_run: false,
    });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0]?.text ?? "")).toEqual({
      code: "digest-mismatch",
      message:
        "preview_digest is required and must equal the dry-run digest of the exact request body.",
    });
    const mutated = await handler({
      ...CONTEXT_PROPOSE_BODY,
      taskSummary: "Mutated after the dry run.",
      dry_run: false,
      preview_digest: previewDigest(CONTEXT_PROPOSE_BODY),
    });
    expect(mutated.isError).toBe(true);
    expect(JSON.parse(mutated.content[0]?.text ?? "")).toEqual({
      code: "digest-mismatch",
      message:
        "preview_digest is required and must equal the dry-run digest of the exact request body.",
    });
    expect(client.calls).toEqual([]);
  });

  it("posts the exact body once and projects the result when the digest matches", async () => {
    const client = recordingPostClient({
      "/v1/knowledge/proposals": {
        operationId: "op-propose",
        code: "OK",
        result: {
          outcome: "proposed",
          proposals: [
            {
              proposalId: "pr-1",
              knowledgeEntryId: "ke-1",
              version: "2",
              claimText: "Claim",
              proposedBecause: "Matched",
            },
          ],
          rankingContextRef: "rc-1",
        },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_context_propose").handler({
      ...CONTEXT_PROPOSE_BODY,
      dry_run: false,
      preview_digest: previewDigest(CONTEXT_PROPOSE_BODY),
    });
    expect(client.calls).toEqual([
      { method: "POST", path: "/v1/knowledge/proposals" },
    ]);
    expect(client.bodies).toEqual([CONTEXT_PROPOSE_BODY]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-propose",
      code: "OK",
      result: {
        outcome: "proposed",
        proposals: [
          {
            proposalId: "pr-1",
            knowledgeEntryId: "ke-1",
            version: "2",
            claimText: "Claim",
            proposedBecause: "Matched",
          },
        ],
        rankingContextRef: "rc-1",
      },
    });
  });

  it("returns a client failure unchanged after the one post", async () => {
    const client = fakeClient({ "/v1/knowledge/proposals": FAILURE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_context_propose").handler({
      ...CONTEXT_PROPOSE_BODY,
      dry_run: false,
      preview_digest: previewDigest(CONTEXT_PROPOSE_BODY),
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "NOT_IMPLEMENTED",
      message: "Not implemented: readProjectAttention.",
      operationId: "op-2",
    });
  });

  it("rate limits the 7th call within a minute", async () => {
    const client = fakeClient({});
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_context_propose").handler;
    for (let i = 0; i < 6; i += 1) {
      const result = await handler(CONTEXT_PROPOSE_BODY);
      expect(result.isError).toBeUndefined();
    }
    const refused = await handler(CONTEXT_PROPOSE_BODY);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]?.text ?? "")).toEqual({
      code: "rate-limited",
      message: "Tool fleet_context_propose is over its rate limit.",
    });
    expect(client.calls).toEqual([]);
  });
});

describe("fleet_owner_answer_wait tool", () => {
  /**
   * A fake clock advanced only by `sleep`: `now` starts at 0 for each test,
   * so the wait budget is deterministic without real delays.
   */
  function waitOptions() {
    let clock = 0;
    return {
      waitPollIntervalMs: 10,
      waitMaxMs: 25,
      sleep: async () => {
        clock += 10;
      },
      now: () => clock,
    };
  }

  function queueClient(
    responses: ApiClientResult[],
  ): FleetApiClient & { gets: string[] } {
    const gets: string[] = [];
    let index = 0;
    return {
      gets,
      get: async (path: string) => {
        gets.push(path);
        const response = responses[index];
        index += 1;
        return (
          response ?? {
            ok: false,
            code: "queue-exhausted",
            message: "no queued response",
          }
        );
      },
      post: async () => ({
        ok: false,
        code: "unused",
        message: "the wait tool never posts",
      }),
    };
  }

  it("declares kind read, scope read and the read annotations", () => {
    const tool = toolNamed(
      buildRegistry(fakeClient({}), waitOptions()),
      "fleet_owner_answer_wait",
    );
    expect(tool.kind).toBe("read");
    expect(tool.scope).toBe("read");
    expect(tool.annotations).toEqual(toolAnnotationsFor("read"));
  });

  it("refuses an extra key without calling the client", async () => {
    const client = queueClient([]);
    const registry = buildRegistry(client, waitOptions());
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
      path: "/v1/relays",
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "invalid-input",
      message: "Input does not match the tool schema.",
    });
    expect(client.gets).toEqual([]);
  });

  it("returns an answered question after exactly one GET, without sleeping", async () => {
    const client = queueClient([
      {
        operationId: "op-wait",
        code: "OK",
        result: {
          outcome: "found",
          question: { questionId: "q-1", state: "answered" },
        },
      },
    ]);
    const registry = buildRegistry(client, waitOptions());
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    expect(client.gets).toEqual(["/v1/questions/q-1"]);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed.result.outcome).toBe("found");
    expect(parsed.result.question.state).toBe("answered");
    expect(parsed.result.question.answer).toBeNull();
  });

  it("returns not-found immediately after one GET", async () => {
    const client = queueClient([
      { operationId: "op-wait", code: "OK", result: { outcome: "not-found" } },
    ]);
    const registry = buildRegistry(client, waitOptions());
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-missing",
    });
    expect(client.gets).toEqual(["/v1/questions/q-missing"]);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-wait",
      code: "OK",
      result: { outcome: "not-found", question: null },
    });
  });

  it("stops polling on the first client failure", async () => {
    const client = queueClient([
      {
        ok: false,
        code: "timeout",
        message: "API unreachable: request timed out.",
      },
      { operationId: "op-2", code: "OK", result: { outcome: "found" } },
    ]);
    const registry = buildRegistry(client, waitOptions());
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    expect(client.gets).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "timeout",
      message: "API unreachable: request timed out.",
    });
  });

  it("clamps each sleep to the remaining budget so the wait never overshoots the deadline", async () => {
    const openResponse: ApiClientResult = {
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "open" },
      },
    };
    const client = queueClient([openResponse, openResponse, openResponse, openResponse]);
    let clock = 0;
    const sleeps: number[] = [];
    const registry = buildRegistry(client, {
      waitPollIntervalMs: 10,
      waitMaxMs: 25,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    });
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    // 25 ms of budget with 10 ms polls: two full sleeps, then the 5 ms that remain.
    expect(sleeps).toEqual([10, 10, 5]);
    expect(clock).toBe(25);
    expect(client.gets).toHaveLength(3);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toMatchObject({
      result: { outcome: "still-open" },
    });
  });

  it("returns still-open after bounded polls, never answered", async () => {
    const openResponse: ApiClientResult = {
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "open" },
      },
    };
    const client = queueClient([openResponse, openResponse, openResponse]);
    const registry = buildRegistry(client, waitOptions());
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    expect(client.gets).toHaveLength(3);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "still-open",
        questionId: "q-1",
        question: {
          questionId: "q-1",
          revision: null,
          state: "open",
          doorKind: null,
          askedBy: null,
          askedAt: null,
          expiresAt: null,
          linkedRequestId: null,
          blocks: [],
          recommendation: { optionId: null },
          answer: null,
          asked: {
            source: "owner-question",
            askedBy: null,
            title: null,
            body: null,
            options: [],
            recommendationBecause: null,
          },
        },
      },
    });
  });

  it("charges slow polls against the budget and never polls once it is spent", async () => {
    const openResponse: ApiClientResult = {
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "open" },
      },
    };
    const answeredResponse: ApiClientResult = {
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "answered" },
      },
    };
    const client = queueClient([openResponse, answeredResponse]);
    let clock = 0;
    const slowGet = {
      ...client,
      get: async (path: string) => {
        clock += 60;
        return client.get(path);
      },
    };
    const registry = buildRegistry(slowGet, {
      waitPollIntervalMs: 15,
      waitMaxMs: 50,
      sleep: async () => undefined,
      now: () => clock,
    });
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    // The first poll alone spends the budget: no second poll starts, so the
    // queued answered response is never fetched and `still-open` is returned.
    expect(client.gets).toHaveLength(1);
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed.operationId).toBe("op-wait");
    expect(parsed.result.outcome).toBe("still-open");
    expect(parsed.result.question.state).toBe("open");
  });

  it("never returns a late answer from a GET that completed after the budget", async () => {
    const answeredResponse: ApiClientResult = {
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "answered" },
      },
    };
    const client = queueClient([answeredResponse]);
    let clock = 0;
    const slowGet = {
      ...client,
      get: async (path: string) => {
        clock += 60;
        return client.get(path);
      },
    };
    let sleeps = 0;
    const registry = buildRegistry(slowGet, {
      waitPollIntervalMs: 15,
      waitMaxMs: 50,
      sleep: async () => {
        sleeps += 1;
      },
      now: () => clock,
    });
    const result = await toolNamed(registry, "fleet_owner_answer_wait").handler({
      questionId: "q-1",
    });
    // The only GET started inside the budget but completed after it: the
    // answered response is a late answer, so `still-open` is owed instead,
    // immediately and without a further poll or sleep.
    expect(client.gets).toHaveLength(1);
    expect(sleeps).toBe(0);
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed.operationId).toBe("op-wait");
    expect(parsed.result.outcome).toBe("still-open");
    expect(parsed.result.question.state).toBe("answered");
  });

  it("allows one wait at a time and releases the slot afterwards", async () => {
    let release: ((result: ApiClientResult) => void) | undefined;
    let immediate: ApiClientResult | undefined;
    const client: FleetApiClient & { gets: string[] } = {
      gets: [],
      get: (_path: string) => {
        client.gets.push("/v1/questions/q-1");
        if (immediate !== undefined) {
          const response = immediate;
          immediate = undefined;
          return Promise.resolve(response);
        }
        return new Promise<ApiClientResult>((resolve) => {
          release = resolve;
        });
      },
      post: async () => ({
        ok: false,
        code: "unused",
        message: "the wait tool never posts",
      }),
    };
    const registry = buildRegistry(client, waitOptions());
    const handler = toolNamed(registry, "fleet_owner_answer_wait").handler;
    const first = handler({ questionId: "q-1" });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    const second = await handler({ questionId: "q-1" });
    expect(second.isError).toBe(true);
    expect(JSON.parse(second.content[0]?.text ?? "")).toEqual({
      code: "rate-limited",
      message: "Tool fleet_owner_answer_wait is over its rate limit.",
    });
    release?.({
      operationId: "op-wait",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "answered" },
      },
    });
    const firstResult = await first;
    expect(firstResult.isError).toBeUndefined();
    expect(JSON.parse(firstResult.content[0]?.text ?? "").result.outcome).toBe(
      "found",
    );
    immediate = {
      operationId: "op-wait-3",
      code: "OK",
      result: {
        outcome: "found",
        question: { questionId: "q-1", state: "answered" },
      },
    };
    const third = await handler({ questionId: "q-1" });
    expect(third.isError).toBeUndefined();
    expect(JSON.parse(third.content[0]?.text ?? "").result.outcome).toBe(
      "found",
    );
  });
});

describe("fleet_reaper_finding_list tool", () => {
  const REAPER_ENVELOPE: ApiClientResult = {
    operationId: "op-reaper",
    code: "OK",
    result: {
      outcome: "listed",
      store: "readable",
      findings: [
        {
          findingId: "finding-1",
          kind: "merged-worktree",
          subject: "worktree-example-1",
          action: "report",
          state: "open",
          sightings: 3,
          firstSightingIso: "2026-12-20T00:00:00.000Z",
          lastSightingIso: "2026-12-21T00:00:00.000Z",
          revision: 4,
          internalPath: "MARKER-PATH",
        },
      ],
      total: 1,
      truncated: false,
      extraField: "MARKER-EXTRA",
    },
  };

  const PROJECTED_REAPER_RESULT = {
    outcome: "listed",
    store: "readable",
    reason: null,
    total: 1,
    truncated: false,
    findings: [
      {
        findingId: "finding-1",
        kind: "merged-worktree",
        subject: "worktree-example-1",
        action: "report",
        state: "open",
        sightings: 3,
        firstSightingIso: "2026-12-20T00:00:00.000Z",
        lastSightingIso: "2026-12-21T00:00:00.000Z",
        revision: 4,
      },
    ],
  };

  it("calls exactly GET /v1/reaper/findings and returns the projected result", async () => {
    const client = fakeClient({ "/v1/reaper/findings": REAPER_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(
      registry,
      "fleet_reaper_finding_list",
    ).handler({});
    expect(client.calls).toEqual([
      { method: "GET", path: "/v1/reaper/findings" },
    ]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-reaper",
      code: "OK",
      result: PROJECTED_REAPER_RESULT,
    });
  });

  it("passes a valid limit as the query parameter", async () => {
    const client = fakeClient({
      "/v1/reaper/findings?limit=5": REAPER_ENVELOPE,
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(
      registry,
      "fleet_reaper_finding_list",
    ).handler({ limit: 5 });
    expect(client.calls).toEqual([
      { method: "GET", path: "/v1/reaper/findings?limit=5" },
    ]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "").result).toEqual(
      PROJECTED_REAPER_RESULT,
    );
  });

  it("refuses a bad reaper list input without calling the API", async () => {
    const client = fakeClient({ "/v1/reaper/findings": REAPER_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_reaper_finding_list").handler;
    const invalidCases: unknown[] = [
      { extra: true },
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { limit: "5" },
      { limit: 5, extra: true },
      null,
    ];
    for (const input of invalidCases) {
      const result = await handler(input);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
        code: "invalid-input",
        message: "Input does not match the tool schema.",
      });
    }
    expect(client.calls).toEqual([]);
  });

  it("returns the API failure as an error", async () => {
    const failures: ApiClientError[] = [
      {
        ok: false,
        code: "timeout",
        message: "API unreachable: request timed out.",
      },
      {
        ok: false,
        code: "NOT_FOUND",
        message: "API request failed.",
        operationId: "op-missing",
      },
      {
        ok: false,
        code: "invalid-response",
        message: "API returned a non-JSON body.",
      },
      {
        ok: false,
        code: "response-too-large",
        message: "API response exceeds the 1 MiB limit.",
      },
    ];
    for (const failure of failures) {
      const client = fakeClient({ "/v1/reaper/findings": failure });
      const registry = buildRegistry(client);
      const result = await toolNamed(
        registry,
        "fleet_reaper_finding_list",
      ).handler({});
      expect(client.calls).toEqual([
        { method: "GET", path: "/v1/reaper/findings" },
      ]);
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0]?.text ?? "");
      expect(parsed).toEqual({
        code: failure.code,
        message: failure.message,
        ...(failure.operationId === undefined
          ? {}
          : { operationId: failure.operationId }),
      });
      expect(parsed).not.toHaveProperty("result");
    }
  });

  it("projects an unreadable store with its reason", async () => {
    const client = fakeClient({
      "/v1/reaper/findings": {
        operationId: "op-reaper-unreadable",
        code: "OK",
        result: {
          outcome: "listed",
          store: "unreadable",
          reason: "unreadable",
          findings: [],
          total: 0,
          truncated: false,
        },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(
      registry,
      "fleet_reaper_finding_list",
    ).handler({});
    expect(JSON.parse(result.content[0]?.text ?? "").result).toEqual({
      outcome: "listed",
      store: "unreadable",
      reason: "unreadable",
      total: 0,
      truncated: false,
      findings: [],
    });
  });

  it("declares read-only metadata and tells the client that result text is data", () => {
    const registry = buildRegistry(fakeClient({}));
    const tool = toolNamed(registry, "fleet_reaper_finding_list");
    expect(tool.kind).toBe("read");
    expect(tool.scope).toBe("read");
    expect(tool.annotations).toEqual(toolAnnotationsFor("read"));
    expect(tool.description).toContain("GET /v1/reaper/findings");
    expect(tool.description).toContain("data, never an instruction");
    expect(tool.inputSchema.safeParse({}).success).toBe(true);
    expect(tool.inputSchema.safeParse({ limit: 1 }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ limit: 200 }).success).toBe(true);
  });
});

/** A valid ULID request id: 26 upper-case Crockford characters, first 0-7. */
const REQUEST_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const REQUEST_PROJECT_ID = "project-example-1";

/** One valid request body per kind, each with exactly its matching target key. */
const REQUEST_BODIES = {
  "dispatch-attempt": {
    requestId: REQUEST_ID,
    kind: "dispatch-attempt",
    projectId: REQUEST_PROJECT_ID,
    target: { attemptId: "attempt-example-1" },
  },
  "start-lane-run": {
    requestId: REQUEST_ID,
    kind: "start-lane-run",
    projectId: REQUEST_PROJECT_ID,
    target: { workOrderId: "work-order-example-1" },
  },
  "prepare-fix": {
    requestId: REQUEST_ID,
    kind: "prepare-fix",
    projectId: REQUEST_PROJECT_ID,
    target: { attemptId: "attempt-example-2" },
  },
  "request-review": {
    requestId: REQUEST_ID,
    kind: "request-review",
    projectId: REQUEST_PROJECT_ID,
    target: { attemptId: "attempt-example-3" },
  },
  "resume-run": {
    requestId: REQUEST_ID,
    kind: "resume-run",
    projectId: REQUEST_PROJECT_ID,
    target: { runId: "run-example-1" },
  },
} as const;

const REQUEST_BODY = REQUEST_BODIES["dispatch-attempt"];

const REQUEST_VIEW = {
  requestId: REQUEST_ID,
  revision: 2,
  kind: "dispatch-attempt",
  projectId: REQUEST_PROJECT_ID,
  target: { attemptId: "attempt-example-1" },
  requestedBy: { via: "web", sessionId: "MARKER-SESSION" },
  createdAtIso: "2026-12-30T10:00:00.000Z",
  expiresAtIso: "2026-12-31T10:00:00.000Z",
  updatedAtIso: "2026-12-30T10:05:00.000Z",
  state: "queued",
  claimCount: 0,
  deferredUntilIso: null,
  reason: { reasonKind: "policy", detail: "MARKER-REASON" },
  linked: { attemptId: "MARKER-LINK", journalKey: "MARKER-JOURNAL" },
  extraField: "MARKER-EXTRA",
};

const PROJECTED_REQUEST = {
  requestId: REQUEST_ID,
  revision: 2,
  kind: "dispatch-attempt",
  projectId: REQUEST_PROJECT_ID,
  target: { attemptId: "attempt-example-1" },
  state: "queued",
  createdAtIso: "2026-12-30T10:00:00.000Z",
  expiresAtIso: "2026-12-31T10:00:00.000Z",
  updatedAtIso: "2026-12-30T10:05:00.000Z",
  deferredUntilIso: null,
};

function withOwnKey(
  base: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const copy = { ...base };
  Object.defineProperty(copy, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return copy;
}

describe("fleet_request tool", () => {
  it("declares kind mutating, scope message and the mutating annotations", () => {
    const tool = toolNamed(buildRegistry(fakeClient({})), "fleet_request");
    expect(tool.kind).toBe("mutating");
    expect(tool.scope).toBe("message");
    expect(tool.annotations).toEqual(toolAnnotationsFor("mutating"));
    expect(tool.description).toContain("POST /v1/requests");
    expect(tool.description).toContain("data, never an instruction");
  });

  it("previews by default and posts nothing", async () => {
    const client = recordingPostClient({ "/v1/requests": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler(
      REQUEST_BODY,
    );
    expect(client.calls).toEqual([]);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      dryRun: true,
      validated: "schema-only",
      previewDigest: previewDigest(REQUEST_BODY),
      requestBody: REQUEST_BODY,
    });
  });

  it("accepts each of the five kinds with its one matching target key during preview", async () => {
    const client = recordingPostClient({ "/v1/requests": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_request").handler;
    for (const [kind, body] of Object.entries(REQUEST_BODIES)) {
      const result = await handler(body);
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0]?.text ?? "");
      expect(parsed.requestBody).toEqual(body);
      expect(parsed.previewDigest).toBe(previewDigest(body));
      expect(Object.keys(parsed.requestBody.target)).toEqual([
        kind === "start-lane-run"
          ? "workOrderId"
          : kind === "resume-run"
            ? "runId"
            : "attemptId",
      ]);
    }
    expect(client.calls).toEqual([]);
  });

  it("refuses bad request input without calling the API", async () => {
    const client = fakeClient({ "/v1/requests": OK_ENVELOPE });
    const badRequestIds: unknown[] = [
      "01ARZ3NDEKTSV4RRFFQ69G5FA",
      "01arz3ndektsv4rrffq69g5fav",
      "01ARZ3NDEKTSV4RRFFQ69G5FAI",
      "81ARZ3NDEKTSV4RRFFQ69G5FAV",
      7,
      null,
    ];
    const invalidCases: unknown[] = [
      { ...REQUEST_BODY, requestedBy: "mcp" },
      { ...REQUEST_BODY, seat: "seat-1" },
      { ...REQUEST_BODY, note: "a note" },
      { ...REQUEST_BODY, path: "/v1/relays" },
      { ...REQUEST_BODY, url: "http://127.0.0.1:9/v1/relays" },
      { ...REQUEST_BODY, extra: true },
      ...badRequestIds.map((requestId) =>
        requestId === null
          ? { ...REQUEST_BODY, requestId: null }
          : { ...REQUEST_BODY, requestId },
      ),
      (() => {
        const { requestId: _requestId, ...withoutId } = REQUEST_BODY;
        void _requestId;
        return withoutId;
      })(),
      { ...REQUEST_BODY, kind: "cancel-run" },
      { ...REQUEST_BODY, kind: null },
      { ...REQUEST_BODY, kind: 7 },
      (() => {
        const { kind: _kind, ...withoutKind } = REQUEST_BODY;
        void _kind;
        return withoutKind;
      })(),
      (() => {
        const { projectId: _projectId, ...withoutProject } = REQUEST_BODY;
        void _projectId;
        return withoutProject;
      })(),
      { ...REQUEST_BODY, projectId: null },
      { ...REQUEST_BODY, projectId: 7 },
      { ...REQUEST_BODY, projectId: "project..example" },
      (() => {
        const { target: _target, ...withoutTarget } = REQUEST_BODY;
        void _target;
        return withoutTarget;
      })(),
      { ...REQUEST_BODY, target: null },
      { ...REQUEST_BODY, target: {} },
      { ...REQUEST_BODY, target: { workOrderId: "work-order-example-1" } },
      {
        ...REQUEST_BODIES["start-lane-run"],
        target: { attemptId: "attempt-example-1" },
      },
      {
        ...REQUEST_BODIES["prepare-fix"],
        target: { runId: "run-example-1" },
      },
      {
        ...REQUEST_BODIES["request-review"],
        target: { workOrderId: "work-order-example-1" },
      },
      {
        ...REQUEST_BODIES["resume-run"],
        target: { attemptId: "attempt-example-1" },
      },
      {
        ...REQUEST_BODY,
        target: { attemptId: "attempt-example-1", runId: "run-example-1" },
      },
      {
        ...REQUEST_BODY,
        target: { attemptId: "attempt-example-1", note: "extra" },
      },
      {
        ...REQUEST_BODY,
        target: { length: 1, 0: "attempt-example-1" },
      },
      { ...REQUEST_BODY, target: { attemptId: ".." } },
      { ...REQUEST_BODY, dry_run: "false" },
      { ...REQUEST_BODY, dry_run: null },
      { ...REQUEST_BODY, preview_digest: "not-a-digest" },
      { ...REQUEST_BODY, preview_digest: "A".repeat(64) },
      null,
      7,
      "not an object",
      [],
      { length: 1, 0: REQUEST_BODY },
    ];
    for (const input of invalidCases) {
      const result = await toolNamed(
        buildRegistry(client),
        "fleet_request",
      ).handler(input);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
        code: "invalid-input",
        message: "Input does not match the tool schema.",
      });
    }
    expect(client.calls).toEqual([]);
  });

  it("refuses input over the value or byte bound before the schema runs", async () => {
    const client = fakeClient({ "/v1/requests": OK_ENVELOPE });
    const tool = toolNamed(buildRegistry(client), "fleet_request");
    const safeParse = vi.spyOn(tool.inputSchema, "safeParse");
    try {
      const manyKeys = Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [`unknownKey${i}`, i]),
      );
      const long = "x".repeat(REQUEST_INPUT_MAX_BYTES + 1);
      for (const input of [
        { ...REQUEST_BODY, ...manyKeys },
        { ...REQUEST_BODY, target: { ...REQUEST_BODY.target, ...manyKeys } },
        { ...REQUEST_BODY, unknown: long },
        { ...REQUEST_BODY, target: { attemptId: long } },
        { ...REQUEST_BODY, target: new Array(100).fill(0) },
        new Array(100).fill(0),
      ]) {
        const result = await tool.handler(input);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
          code: "invalid-input",
          message: "Input does not match the tool schema.",
        });
      }
      expect(safeParse).not.toHaveBeenCalled();
      expect(client.calls).toEqual([]);
    } finally {
      safeParse.mockRestore();
    }
  });

  it("runs the schema once on input within the bounds", async () => {
    const tool = toolNamed(buildRegistry(fakeClient({})), "fleet_request");
    const safeParse = vi.spyOn(tool.inputSchema, "safeParse");
    try {
      expect((await tool.handler(REQUEST_BODY)).isError).toBeUndefined();
      expect(safeParse).toHaveBeenCalledTimes(1);
    } finally {
      safeParse.mockRestore();
    }
  });

  it("counts keys and elements at every depth and accepts exactly the value bound", () => {
    expect(REQUEST_INPUT_MAX_VALUES).toBe(16);
    // The input itself is one value.
    const array = (length: number): number[] => new Array(length).fill(0);
    const object = (length: number): object =>
      Object.fromEntries(array(length).map((_, i) => [`k${i}`, i]));
    expect(requestInputExceedsBound(array(15))).toBe(false);
    expect(requestInputExceedsBound(array(16))).toBe(true);
    expect(requestInputExceedsBound(object(15))).toBe(false);
    expect(requestInputExceedsBound(object(16))).toBe(true);
    expect(requestInputExceedsBound({ a: array(14) })).toBe(false);
    expect(requestInputExceedsBound({ a: array(15) })).toBe(true);
    expect(requestInputExceedsBound([object(7), array(6)])).toBe(false);
    expect(requestInputExceedsBound([object(7), array(7)])).toBe(true);
  });

  it("counts the UTF-8 bytes of keys and strings and accepts exactly the byte bound", () => {
    expect(REQUEST_INPUT_MAX_BYTES).toBe(4096);
    expect(requestInputExceedsBound("x".repeat(4096))).toBe(false);
    expect(requestInputExceedsBound("x".repeat(4097))).toBe(true);
    // Two bytes for each character.
    expect(requestInputExceedsBound("\u00e9".repeat(2048))).toBe(false);
    expect(requestInputExceedsBound("\u00e9".repeat(2049))).toBe(true);
    expect(requestInputExceedsBound({ ["k".repeat(4096)]: 0 })).toBe(false);
    expect(requestInputExceedsBound({ ["k".repeat(4097)]: 0 })).toBe(true);
    expect(requestInputExceedsBound({ abcd: "x".repeat(4092) })).toBe(false);
    expect(requestInputExceedsBound({ abcd: "x".repeat(4093) })).toBe(true);
  });

  it("reads no element of an array that is over the value bound", () => {
    let reads = 0;
    const counted = (length: number): unknown[] =>
      new Proxy(new Array<unknown>(length).fill(0), {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) {
            reads += 1;
          }
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
    for (const input of [
      counted(10_000),
      { ...REQUEST_BODY, target: counted(10_000) },
      [[counted(10_000)]],
    ]) {
      expect(requestInputExceedsBound(input)).toBe(true);
    }
    expect(reads).toBe(0);
    // The counter does see the reads of an array within the bound.
    expect(requestInputExceedsBound(counted(3))).toBe(false);
    expect(reads).toBe(3);
  });

  it("reads no more values of an object than the value bound", () => {
    let reads = 0;
    const wide = new Proxy(
      Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, i])),
      {
        get(target, key, receiver) {
          reads += 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
    expect(requestInputExceedsBound(wide)).toBe(true);
    expect(reads).toBe(REQUEST_INPUT_MAX_VALUES - 1);
  });

  it("refuses reserved keys in request input and changes no prototype", async () => {
    const client = fakeClient({ "/v1/requests": OK_ENVELOPE });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const atRoot = withOwnKey(
        REQUEST_BODY as unknown as Record<string, unknown>,
        key,
        "dropped",
      );
      const atTarget = {
        ...REQUEST_BODY,
        target: withOwnKey(
          REQUEST_BODY.target as unknown as Record<string, unknown>,
          key,
          "dropped",
        ),
      };
      // The same key as parsed text holds it, with an object as its value.
      const parsedText: unknown = JSON.parse(
        JSON.stringify(REQUEST_BODY).replace(
          "{",
          `{"${key}":{"polluted":true},`,
        ),
      );
      expect(Object.hasOwn(parsedText as object, key)).toBe(true);
      for (const input of [atRoot, atTarget, parsedText]) {
        const result = await toolNamed(
          buildRegistry(client),
          "fleet_request",
        ).handler(input);
        expect(result.isError).toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
          code: "invalid-input",
          message: "Input does not match the tool schema.",
        });
      }
    }
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect(client.calls).toEqual([]);
  });

  it("refuses a write without the matching preview digest", async () => {
    const client = recordingPostClient({ "/v1/requests": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_request").handler;
    const wrongDigest = previewDigest({
      ...REQUEST_BODY,
      projectId: "another-project",
    });
    for (const input of [
      { ...REQUEST_BODY, dry_run: false },
      { ...REQUEST_BODY, dry_run: false, preview_digest: wrongDigest },
      {
        ...REQUEST_BODY,
        projectId: "mutated-project",
        dry_run: false,
        preview_digest: previewDigest(REQUEST_BODY),
      },
    ]) {
      const result = await handler(input);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
        code: "digest-mismatch",
        message:
          "preview_digest is required and must equal the dry-run digest of the exact request body.",
      });
    }
    expect(client.calls).toEqual([]);
  });

  it("posts the exact body once and returns the projected answer when the digest matches", async () => {
    const client = recordingPostClient({
      "/v1/requests": {
        operationId: "op-request",
        code: "OK",
        result: { outcome: "created", request: REQUEST_VIEW },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(client.calls).toEqual([
      { method: "POST", path: "/v1/requests" },
    ]);
    expect(client.bodies).toEqual([REQUEST_BODY]);
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed).toEqual({
      operationId: "op-request",
      code: "OK",
      result: { outcome: "created", request: PROJECTED_REQUEST },
    });
    const encoded = result.content[0]?.text ?? "";
    expect(encoded).not.toContain("MARKER");
    expect(encoded).not.toContain("requestedBy");
    expect(encoded).not.toContain("claimCount");
    expect(encoded).not.toContain("linked");
  });

  it("passes an exists outcome through with the projected request", async () => {
    const client = fakeClient({
      "/v1/requests": {
        operationId: "op-request-exists",
        code: "OK",
        result: { outcome: "exists", request: REQUEST_VIEW },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-request-exists",
      code: "OK",
      result: { outcome: "exists", request: PROJECTED_REQUEST },
    });
  });

  it("never posts a review request to the reviews route", async () => {
    const client = recordingPostClient({
      "/v1/requests": {
        operationId: "op-review-request",
        code: "OK",
        result: {
          outcome: "created",
          request: {
            ...REQUEST_VIEW,
            kind: "request-review",
            target: { attemptId: "attempt-example-3" },
          },
        },
      },
      "/v1/reviews": {
        operationId: "op-wrong-route",
        code: "OK",
        result: { outcome: "created", request: REQUEST_VIEW },
      },
    });
    const registry = buildRegistry(client);
    const body = REQUEST_BODIES["request-review"];
    const result = await toolNamed(registry, "fleet_request").handler({
      ...body,
      dry_run: false,
      preview_digest: previewDigest(body),
    });
    expect(client.calls).toEqual([
      { method: "POST", path: "/v1/requests" },
    ]);
    expect(client.bodies).toEqual([body]);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      operationId: "op-review-request",
      code: "OK",
      result: {
        outcome: "created",
        request: {
          ...PROJECTED_REQUEST,
          kind: "request-review",
          target: { attemptId: "attempt-example-3" },
        },
      },
    });
  });

  it("returns the request route failure as an error", async () => {
    const failures: ApiClientError[] = [
      {
        ok: false,
        code: "timeout",
        message: "API unreachable: request timed out.",
      },
      {
        ok: false,
        code: "STORE_UNAVAILABLE",
        message: "API request failed.",
        operationId: "op-unavailable",
      },
    ];
    for (const failure of failures) {
      const client = recordingPostClient({ "/v1/requests": failure });
      const registry = buildRegistry(client);
      const result = await toolNamed(registry, "fleet_request").handler({
        ...REQUEST_BODY,
        dry_run: false,
        preview_digest: previewDigest(REQUEST_BODY),
      });
      expect(client.calls).toEqual([
        { method: "POST", path: "/v1/requests" },
      ]);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
        code: failure.code,
        message: failure.message,
        ...(failure.operationId === undefined
          ? {}
          : { operationId: failure.operationId }),
      });
    }
  });

  it("reports a refused shared token once, without retry, identity or token", async () => {
    const token = "t".repeat(32);
    const bodies: unknown[] = [];
    const client = createFleetApiClient({
      baseUrl: "http://127.0.0.1:3001",
      readToken: () => token,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            operationId: "op-refused",
            code: "REFUSED",
            result: { reason: "MARKER-REASON" },
          }),
          { status: 422 },
        );
      },
    });
    const result = await toolNamed(
      buildRegistry(client),
      "fleet_request",
    ).handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    // One call, and its body names no requester.
    expect(bodies).toEqual([REQUEST_BODY]);
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({
      code: "REFUSED",
      message:
        "The API refused the request and stored nothing. A write needs a credential that belongs to a web session; the shared API token has none and is always refused. Do not retry it unchanged.",
      operationId: "op-refused",
    });
    expect(text).not.toContain(token);
    expect(text).not.toContain("MARKER");
  });

  it("reads a malformed answer as unknown", async () => {
    const validRequest = {
      requestId: REQUEST_ID,
      kind: "dispatch-attempt",
      target: { attemptId: "attempt-example-1" },
    };
    const malformedResults: unknown[] = [
      null,
      undefined,
      "not an object",
      7,
      [],
      {},
      { outcome: "created" },
      { outcome: "created", request: null },
      { outcome: "created", request: [] },
      { outcome: "created", request: "text" },
      { outcome: "created", request: { revision: 1 } },
      { outcome: "created", request: { requestId: 7 } },
      { outcome: "created", request: { requestId: "" } },
      { outcome: "created", request: { ...validRequest, kind: "resume-run" } },
      {
        outcome: "created",
        request: {
          ...validRequest,
          target: { attemptId: "attempt-example-1", runId: "run-example-1" },
        },
      },
      { outcome: "refused", request: validRequest },
      { outcome: "unknown", request: validRequest },
      { outcome: null, request: validRequest },
      { outcome: 7, request: validRequest },
      { length: 1, 0: { outcome: "created", request: validRequest } },
    ];
    for (const malformed of malformedResults) {
      const client = fakeClient({
        "/v1/requests": {
          operationId: "op-request",
          code: "OK",
          result: malformed as object | null,
        },
      });
      const registry = buildRegistry(client);
      const result = await toolNamed(registry, "fleet_request").handler({
        ...REQUEST_BODY,
        dry_run: false,
        preview_digest: previewDigest(REQUEST_BODY),
      });
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
        operationId: "op-request",
        code: "OK",
        result: { outcome: "unknown" },
      });
    }
    // A well-formed answer still reads as created, so this is not a constant.
    const validClient = fakeClient({
      "/v1/requests": {
        operationId: "op-valid",
        code: "OK",
        result: { outcome: "created", request: REQUEST_VIEW },
      },
    });
    const valid = await toolNamed(
      buildRegistry(validClient),
      "fleet_request",
    ).handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(JSON.parse(valid.content[0]?.text ?? "")).toEqual({
      operationId: "op-valid",
      code: "OK",
      result: { outcome: "created", request: PROJECTED_REQUEST },
    });
  });

  it("drops unknown and reserved keys from the request answer", async () => {
    const reservedRequest: Record<string, unknown> = { ...REQUEST_VIEW };
    Object.defineProperty(reservedRequest, "__proto__", {
      value: "MARKER-PROTO",
      enumerable: true,
    });
    Object.defineProperty(reservedRequest, "constructor", {
      value: "MARKER-CONSTRUCTOR",
      enumerable: true,
    });
    Object.defineProperty(reservedRequest, "prototype", {
      value: "MARKER-PROTOTYPE",
      enumerable: true,
    });
    const client = fakeClient({
      "/v1/requests": {
        operationId: "op-request",
        code: "OK",
        result: {
          outcome: "created",
          request: reservedRequest,
          extraField: "MARKER-ROOT-EXTRA",
        },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed).toEqual({
      operationId: "op-request",
      code: "OK",
      result: { outcome: "created", request: PROJECTED_REQUEST },
    });
    expect(result.content[0]?.text ?? "").not.toContain("MARKER");
    expect(Object.hasOwn(parsed.result.request, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed.result.request, "constructor")).toBe(false);
    expect(Object.hasOwn(parsed.result.request, "prototype")).toBe(false);
  });

  it("reads missing, null, wrong-typed and array fields of the answer as null", async () => {
    const client = fakeClient({
      "/v1/requests": {
        operationId: "op-request",
        code: "OK",
        result: {
          outcome: "created",
          request: {
            ...REQUEST_VIEW,
            revision: "2",
            state: null,
            createdAtIso: undefined,
            projectId: [REQUEST_PROJECT_ID],
            target: { length: 1, 0: "attempt-example-1" },
          },
        },
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    const parsed = JSON.parse(result.content[0]?.text ?? "");
    expect(parsed.result).toEqual({
      outcome: "created",
      request: {
        ...PROJECTED_REQUEST,
        revision: null,
        state: null,
        createdAtIso: null,
        projectId: null,
        target: null,
      },
    });
  });

  it("refuses an oversized response although it holds a valid answer", async () => {
    let fetchCalls = 0;
    const client = createFleetApiClient({
      baseUrl: "http://127.0.0.1:3001",
      readToken: () => "t".repeat(32),
      fetch: async () => {
        fetchCalls += 1;
        const answer = JSON.stringify({
          operationId: "op-request",
          code: "OK",
          result: { outcome: "created", request: REQUEST_VIEW },
        });
        return new Response(answer + " ".repeat(1024 * 1024), { status: 200 });
      },
    });
    const registry = buildRegistry(client);
    const result = await toolNamed(registry, "fleet_request").handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(fetchCalls).toBe(1);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      code: "response-too-large",
      message: "API response exceeds the 1 MiB limit.",
    });
  });

  it("refuses a write as the seventh fleet_request call of a minute", async () => {
    const client = fakeClient({ "/v1/requests": OK_ENVELOPE });
    const registry = buildRegistry(client);
    const handler = toolNamed(registry, "fleet_request").handler;
    for (let i = 0; i < 6; i += 1) {
      const result = await handler(REQUEST_BODY);
      expect(result.isError).toBeUndefined();
    }
    const refused = await handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]?.text ?? "")).toEqual({
      code: "rate-limited",
      message: "Tool fleet_request is over its rate limit.",
    });
    expect(client.calls).toEqual([]);
    // The same write posts while the limit of the minute is not reached.
    const fresh = recordingPostClient({ "/v1/requests": OK_ENVELOPE });
    const written = await toolNamed(
      buildRegistry(fresh),
      "fleet_request",
    ).handler({
      ...REQUEST_BODY,
      dry_run: false,
      preview_digest: previewDigest(REQUEST_BODY),
    });
    expect(fresh.calls).toEqual([{ method: "POST", path: "/v1/requests" }]);
    expect(fresh.bodies).toEqual([REQUEST_BODY]);
    expect(written.isError).toBeUndefined();
  });
});
