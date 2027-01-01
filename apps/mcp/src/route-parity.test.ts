// FVM5: MCP-to-API mutation route parity test. The MCP tool surface may not
// silently drift from apps/api: every /v1 route whose required scope is
// `message` or `operate` must be called by a registered MCP tool or sit on
// the explicit exclusion list with a non-empty reason. Nothing here touches a
// live server, persists any record or imports anything from apps/api — the
// private API mapping is read as text.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ApiClientResult, FleetApiClient } from "./client.js";
import {
  buildRegistry,
  FLEET_TOOL_NAMES,
  type FleetRegistry,
} from "./registry.js";
import {
  checkRouteParity,
  MAX_FILE_BYTES,
  normalizeRoutePattern,
  PARITY_EXCLUSIONS,
  parseMutationRouteRules,
  type ParsedRouteRule,
  type RouteKey,
} from "./parity-exclusions.js";
import { previewDigest } from "./dry-run.js";

/** Resolve the API wiring file as text; no cross-app import, no export reuse. */
const ROUTE_SCOPES_PATH = path.resolve(
  decodeURIComponent(
    import.meta.url.replace(/^file:\/\//, "").replace(/\/[^/]*$/, ""),
  ),
  "../../../apps/api/server/wiring/route-scopes.ts",
);

const ROUTE_SCOPES_SOURCE = readFileSync(ROUTE_SCOPES_PATH, "utf8");

const RUNBOOK = readFileSync(
  path.resolve(path.dirname(ROUTE_SCOPES_PATH), "../../../../docs/runbooks/mcp-server.md"),
  "utf8",
);

/** The scope of every rule line in the source text, found without the parser under test. */
function ruleLineScopes(source: string): string[] {
  return Array.from(
    source.matchAll(/^\s*\["[A-Z]+", "\/v1\/[^"]*", "([a-z]+)"\],?$/gm),
    (match) => match[1] ?? "",
  );
}

interface RecordedCall {
  method: "GET" | "POST";
  path: string;
}

/** In-memory recording client: records every /v1 call, answers with a refusal. */
function recordingClient(): FleetApiClient & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    get: async (path: string) => {
      calls.push({ method: "GET", path });
      return {
        ok: false,
        code: "parity-recording",
        message: "recorded by the parity test.",
      } satisfies ApiClientResult;
    },
    post: async (path: string) => {
      calls.push({ method: "POST", path });
      return {
        ok: false,
        code: "parity-recording",
        message: "recorded by the parity test.",
      } satisfies ApiClientResult;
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

// Runtime-built 40-character sha; never a literal token-shaped value.
const TEST_SHA = "0".repeat(40);

/** Minimal valid input per tool, matching each strict Zod schema. */
const OWNER_ASK_TOOL_BODY = {
  questionId: "q-new",
  title: "Pick a lane model",
  body: "Which lane model should this work order use?",
  options: [
    { id: "o1", label: "Model A", consequence: "Faster, less thorough." },
    { id: "o2", label: "Model B", consequence: "Slower, more thorough." },
  ],
  recommendation: { optionId: "o1", because: "The change is small." },
  doorKind: "one-way",
  idempotencyKey: "ask-one",
} as const;

/** The exact request body the tool posts: the tool input plus `askedBy: "mcp"`. */
const OWNER_ASK_REQUEST_BODY = { ...OWNER_ASK_TOOL_BODY, askedBy: "mcp" };

const CONTEXT_PROPOSE_REQUEST_BODY = {
  projectId: "proj-1",
  laneId: "lane-1",
  taskSummary: "Summarize the lane's task for context selection.",
} as const;

const REQUEST_REQUEST_BODY = {
  requestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  kind: "dispatch-attempt",
  projectId: "proj-1",
  target: { attemptId: "att-1" },
} as const;

const TOOL_INPUTS: Record<string, unknown> = {
  fleet_coordination: {},
  fleet_attempt: { attemptId: "att-1" },
  fleet_attempt_list: {},
  fleet_attempt_journal: { attemptId: "att-1" },
  fleet_work_order: { workOrderId: "wo-1" },
  fleet_head_evidence: { headSha: TEST_SHA },
  fleet_question_list: {},
  fleet_question: { questionId: "q-1" },
  fleet_project_list: {},
  fleet_lane_run_list: {},
  fleet_conductor_status: {},
  fleet_brief_preview: {
    workOrderId: "wo-1",
    projectId: "proj-1",
    taskId: "task-1",
    laneId: "lane-1",
    repository: "fleet",
    baseCommit: TEST_SHA,
    policyRevision: "rev-1",
    worktreePath: "/tmp/worktrees/att-1",
    modelAssignment: {
      model: "seat-model",
      variant: "seat-variant",
      fallbackModel: "fallback-model",
      seatTool: "opencode",
    },
    independentReviewer: "reviewer-seat",
    ownedPaths: ["src/example.ts"],
    permissions: ["read"],
    acceptanceChecks: ["yarn typecheck"],
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ["yarn", "typecheck"] }],
    },
    stepLimit: 10,
    timeLimitSeconds: 60,
    resourceBounds: { cpus: "1" },
    expectedArtifacts: [],
    ownerDecisionReferences: [],
    contextDecisions: [],
  },
  fleet_telemetry_status: {},
  fleet_owner_ask: {
    ...OWNER_ASK_TOOL_BODY,
    dry_run: false,
    preview_digest: previewDigest(OWNER_ASK_REQUEST_BODY),
  },
  fleet_owner_answer_wait: { questionId: "q-1" },
  fleet_context_propose: {
    ...CONTEXT_PROPOSE_REQUEST_BODY,
    dry_run: false,
    preview_digest: previewDigest(CONTEXT_PROPOSE_REQUEST_BODY),
  },
  fleet_seat_catalog: {},
  fleet_seat_next: {
    projectId: "project-1",
    role: "review",
    kind: "code-review",
  },
  fleet_seat_assignments: { workOrderId: "wo-1" },
  fleet_reaper_finding_list: {},
  fleet_request: {
    ...REQUEST_REQUEST_BODY,
    dry_run: false,
    preview_digest: previewDigest(REQUEST_REQUEST_BODY),
  },
  fleet_board: {},
  fleet_board_lane: { ref: "wo:wo-1" },
};

/** The exact route each registered tool must call, in `:param` form. */
const EXPECTED_ROUTES: Record<string, { method: string; path: string }> = {
  fleet_coordination: { method: "GET", path: "/v1/coordination" },
  fleet_attempt: { method: "GET", path: "/v1/attempts/:param" },
  fleet_attempt_list: { method: "GET", path: "/v1/attempts" },
  fleet_attempt_journal: { method: "GET", path: "/v1/attempts/:param/journal" },
  fleet_work_order: { method: "GET", path: "/v1/work-orders/:param" },
  fleet_head_evidence: { method: "GET", path: "/v1/heads/:param/evidence" },
  fleet_question_list: { method: "GET", path: "/v1/questions" },
  fleet_question: { method: "GET", path: "/v1/questions/:param" },
  fleet_project_list: { method: "GET", path: "/v1/projects" },
  fleet_lane_run_list: { method: "GET", path: "/v1/runs" },
  fleet_conductor_status: { method: "GET", path: "/v1/runs" },
  fleet_brief_preview: { method: "POST", path: "/v1/briefs/preview" },
  fleet_telemetry_status: { method: "GET", path: "/v1/telemetry/status" },
  fleet_owner_ask: { method: "POST", path: "/v1/questions" },
  fleet_owner_answer_wait: { method: "GET", path: "/v1/questions/:param" },
  fleet_context_propose: { method: "POST", path: "/v1/knowledge/proposals" },
  fleet_seat_catalog: { method: "GET", path: "/v1/seats" },
  fleet_seat_next: { method: "GET", path: "/v1/seats/next" },
  fleet_seat_assignments: {
    method: "GET",
    path: "/v1/work-orders/:param/seats",
  },
  fleet_reaper_finding_list: { method: "GET", path: "/v1/reaper/findings" },
  fleet_request: { method: "POST", path: "/v1/requests" },
  fleet_board: { method: "GET", path: "/v1/board" },
  fleet_board_lane: { method: "GET", path: "/v1/board/lane" },
};

/** Concrete id segments used by the minimal tool inputs, for normalization. */
const CONCRETE_IDS = new Set(["att-1", "wo-1", "q-1", TEST_SHA]);

function toPatternForm(recordedPath: string): string {
  const pathWithoutQuery = recordedPath.split("?", 1)[0] ?? recordedPath;
  return `/${pathWithoutQuery
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => (CONCRETE_IDS.has(segment) ? ":param" : segment))
    .join("/")}`;
}

function makeRule(
  method: string,
  pattern: string,
  scope: string,
): ParsedRouteRule {
  return { method, pattern, scope };
}

/** Build a synthetic route-scopes source from raw rule lines. */
function makeSourceLines(lines: readonly string[]): string {
  return `const MUTATION_ROUTE_RULES = [\n${lines.join("\n")}\n];\n`;
}

/** Build a synthetic route-scopes source with the given rule triples. */
function makeSource(rules: ReadonlyArray<readonly [string, string, string]>): string {
  return makeSourceLines(
    rules.map(
      ([method, pattern, scope]) => `  ["${method}", "${pattern}", "${scope}"],`,
    ),
  );
}

/** 45 synthetic rules so fixture sources clear the MIN_RULES floor. */
function syntheticRules(
  scope: string,
  count = 45,
): ReadonlyArray<readonly [string, string, string]> {
  return Array.from(
    { length: count },
    (_, i) => ["POST", `/v1/fixtures/rule-${i}`, scope] as const,
  );
}

describe("MCP-to-API mutation route parity", () => {
  const client = recordingClient();
  const registry = buildRegistry(client);

  it("every registered tool calls exactly one /v1 route and the recorded set matches the fixed read surface", async () => {
    expect([...registry.tools.map((tool) => tool.name)]).toEqual([
      ...FLEET_TOOL_NAMES,
    ]);
    const callsByName = new Map<string, RecordedCall>();
    for (const name of FLEET_TOOL_NAMES) {
      const before = client.calls.length;
      const result = await toolNamed(registry, name).handler(TOOL_INPUTS[name]);
      const made = client.calls.slice(before);
      expect(
        made,
        `${name} must call exactly one /v1 route`,
      ).toHaveLength(1);
      const call = made[0];
      if (!call) {
        throw new Error(`${name} must call exactly one /v1 route`);
      }
      expect(call.path.startsWith("/v1/")).toBe(true);
      expect(result.isError).toBe(true);
      callsByName.set(name, call);
    }
    expect(client.calls).toHaveLength(FLEET_TOOL_NAMES.length);
    for (const name of FLEET_TOOL_NAMES) {
      const call = callsByName.get(name);
      if (!call) {
        throw new Error(`${name} was not recorded during the first pass`);
      }
      const expected = EXPECTED_ROUTES[name];
      expect(`${call.method} ${toPatternForm(call.path)}`).toBe(
        `${expected.method} ${expected.path}`,
      );
    }
  });

  it("each seat tool calls its one GET route", async () => {
    const seatClient = recordingClient();
    const seatRegistry = buildRegistry(seatClient);
    const cases = [
      {
        name: "fleet_seat_catalog",
        input: {},
        path: "/v1/seats",
      },
      {
        name: "fleet_seat_next",
        input: {
          projectId: "project-1",
          role: "review",
          kind: "code-review",
        },
        path: "/v1/seats/next?projectId=project-1&role=review&kind=code-review",
      },
      {
        name: "fleet_seat_assignments",
        input: { workOrderId: "wo-1" },
        path: "/v1/work-orders/wo-1/seats",
      },
    ] as const;

    for (const seatCase of cases) {
      const before = seatClient.calls.length;
      await toolNamed(seatRegistry, seatCase.name).handler(seatCase.input);
      expect(seatClient.calls.slice(before)).toEqual([
        { method: "GET", path: seatCase.path },
      ]);
    }
  });

  it("the runbook counts the tools and gives each one its route, its input names and its number ranges", () => {
    const count = (kind: string) => registry.tools.filter((tool) => tool.kind === kind).length;
    expect(RUNBOOK).toContain(
      `exactly ${registry.tools.length} tools (${count("read")} \`read\`, ${count("mutating")} \`mutating\`)`,
    );
    expect(RUNBOOK).toContain(`lists ${registry.tools.length} tools and`);
    const rows = Array.from(RUNBOOK.matchAll(/^\| `(fleet_\w+)` \| `([^`]+)` \| (.+) \|$/gm));
    expect(rows.map(([, name]) => name).sort()).toEqual([...FLEET_TOOL_NAMES].sort());
    for (const [, name = "", route = "", input = ""] of rows) {
      const expected = EXPECTED_ROUTES[name];
      expect(route.replace(/<\w+>/, ":param"), name).toBe(`${expected?.method} ${expected?.path}`);
      // The brief request has a text of its own below the table.
      if (name === "fleet_brief_preview") continue;
      const { shape } = toolNamed(registry, name).inputSchema as unknown as {
        shape: Record<string, { safeParse(value: unknown): { success: boolean } }>;
      };
      const names = Object.entries(shape).map(([key, schema]) => key + (schema.safeParse(undefined).success ? "?" : ""));
      const documented = Array.from((input.split(" — ")[0] ?? "").matchAll(/`(\w+\??)`/g), (match) => match[1]);
      expect(documented.sort(), name).toEqual(names.sort());
      for (const [, key = "", low, high] of input.matchAll(/`(\w+)\??` \((\d+)–(\d+)\)/g)) {
        const taken = [Number(low) - 1, Number(low), Number(high), Number(high) + 1].map(
          (value) => shape[key]?.safeParse(value).success,
        );
        expect(taken, `${name} ${key}`).toEqual([false, true, true, false]);
      }
    }
  });

  const parsed = parseMutationRouteRules(ROUTE_SCOPES_SOURCE);
  const toolRoutes: RouteKey[] = registry.tools.map((tool) => ({
    method: EXPECTED_ROUTES[tool.name].method,
    path: EXPECTED_ROUTES[tool.name].path,
  }));

  it("parseMutationRouteRules finds every rule line of the live route-scopes file, in total and per scope", () => {
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const lines = ruleLineScopes(ROUTE_SCOPES_SOURCE);
    // The lower bounds are the counts when this was written: a lost route fails, a new one needs no edit.
    expect(lines.length).toBeGreaterThanOrEqual(52);
    expect(parsed.rules).toHaveLength(lines.length);
    for (const [scope, atLeast] of [["message", 7], ["operate", 31]] as const) {
      const expected = lines.filter((found) => found === scope).length;
      expect(expected, scope).toBeGreaterThanOrEqual(atLeast);
      expect(parsed.rules.filter((rule) => rule.scope === scope), scope).toHaveLength(expected);
    }
  });

  it("checkRouteParity passes for the live registry, live rules and the published exclusion list", () => {
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const result = checkRouteParity(parsed.rules, toolRoutes, PARITY_EXCLUSIONS);
    expect(result).toEqual({ ok: true });
  });

  it("checkRouteParity ignores read, orchestrate, verdict and hook routes", () => {
    const nonParityRules: ParsedRouteRule[] = [
      makeRule("POST", "/v1/briefs/preview", "read"),
      makeRule("POST", "/v1/orchestrators", "orchestrate"),
      makeRule("POST", "/v1/reviews", "verdict"),
      makeRule("POST", "/v1/forge", "hook"),
    ];
    expect(
      checkRouteParity(nonParityRules, [], []),
    ).toEqual({ ok: true });
  });

  it("refuses null, undefined, and non-string route-scopes source", () => {
    for (const source of [null, undefined, 42, true, [], {}]) {
      const result = parseMutationRouteRules(source);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid-source");
      }
    }
    expect(parseMutationRouteRules("").ok).toBe(false);
  });

  it("refuses oversized route-scopes source beyond MAX_FILE_BYTES", () => {
    const oversized = `x`.repeat(MAX_FILE_BYTES + 1);
    const result = parseMutationRouteRules(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("source-too-large");
    }
  });

  it("refuses source with missing block or fewer than 40 rules", () => {
    const missing = "export const FROZEN_SCOPES = ['read'];\n";
    const missingResult = parseMutationRouteRules(missing);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.code).toBe("insufficient-rules");
    }
    const truncated = makeSource(syntheticRules("message", 39));
    const truncatedResult = parseMutationRouteRules(truncated);
    expect(truncatedResult.ok).toBe(false);
    if (!truncatedResult.ok) {
      expect(truncatedResult.code).toBe("insufficient-rules");
    }
  });

  it("refuses any quoted rule line that fails the strict triple pattern", () => {
    const lines = syntheticRules("message", 40).map(
      ([method, pattern, scope]) => `  ["${method}", "${pattern}", "${scope}"],`,
    );
    // A quoted line inside the array body with a lowercase method is refused.
    lines[39] = `  ["post", "/v1/broken", "message"],`;
    const result = parseMutationRouteRules(makeSourceLines(lines));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("malformed-rule-line");
    }
  });

  it("refuses null, undefined, non-array, array-like, hole, getter, oversized, and prototype-polluting exclusion inputs", () => {
    const validEntry = { method: "POST", pattern: "/v1/x", reason: "FVM1" };
    let getterInvoked = false;
    const getterEntry = Object.defineProperty(
      { method: "POST", pattern: "/v1/x", reason: "FVM1" },
      "reason",
      {
        get: () => {
          getterInvoked = true;
          return "FVM1";
        },
        enumerable: true,
      },
    );
    const polluting = { method: "POST", pattern: "/v1/x", reason: "FVM1" };
    Object.defineProperty(polluting, "__proto__", {
      value: {},
      enumerable: true,
    });
    const oversized = Array.from({ length: 2001 }, () => validEntry);
    const sparse = new Array(2);
    sparse[0] = validEntry;
    const cases: ReadonlyArray<[unknown, string]> = [
      [null, "invalid-exclusions"],
      [undefined, "invalid-exclusions"],
      [42, "invalid-exclusions"],
      ["nope", "invalid-exclusions"],
      [{ length: 1, 0: validEntry }, "invalid-exclusions"],
      [sparse, "invalid-exclusions"],
      [getterEntry, "invalid-exclusions"],
      [oversized, "invalid-exclusions"],
      [polluting, "invalid-exclusions"],
    ];
    for (const [input, code] of cases) {
      const result = checkRouteParity(
        [makeRule("POST", "/v1/x", "message")],
        [],
        input,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe(code);
      }
    }
    expect(getterInvoked).toBe(false);
  });

  it("refuses an exclusion entry with an empty or whitespace reason", () => {
    for (const reason of ["", "   ", "\t\n"]) {
      const result = checkRouteParity(
        [makeRule("POST", "/v1/x", "message")],
        [],
        [{ method: "POST", pattern: "/v1/x", reason }],
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("empty-reason");
      }
    }
  });

  it("refuses an unlisted message or operate route with the required guidance message", () => {
    const result = checkRouteParity(
      [makeRule("POST", "/v1/questions", "message")],
      [],
      [],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("missing-parity");
      expect(result.message).toContain("POST /v1/questions");
      expect(result.message).toBe(
        "Missing MCP parity for POST /v1/questions: add an MCP tool or an exclusion with a reason",
      );
    }
  });

  it("refuses a stale exclusion naming a route that does not exist", () => {
    const result = checkRouteParity(
      [makeRule("POST", "/v1/questions", "message")],
      [],
      [
        {
          method: "POST",
          pattern: "/v1/reviews",
          reason: "FVM4 owns the review tool.",
        },
      ],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("stale-exclusion");
    }
  });

  it("refuses a redundant exclusion for a route already covered by an MCP tool", () => {
    const result = checkRouteParity(
      [makeRule("POST", "/v1/runs/halt", "operate")],
      [{ method: "POST", path: "/v1/runs/halt" }],
      [
        {
          method: "POST",
          pattern: "/v1/runs/halt",
          reason: "FVM3 owns the halt tool.",
        },
      ],
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("redundant-exclusion");
    }
  });

  it("a concrete tool path covers a parameterized message route and its exclusion is redundant", () => {
    // A tool calls POST /v1/attempts/att-1/stop; the rule stores the
    // parameterized POST /v1/attempts/:id/stop. Coverage must key on the
    // normalized :param form, so the route is covered without any exclusion
    // and an exclusion for it is rejected as redundant.
    const rules = [makeRule("POST", "/v1/attempts/:id/stop", "operate")];
    const toolRoutes = [{ method: "POST", path: "/v1/attempts/att-1/stop" }];
    expect(checkRouteParity(rules, toolRoutes, [])).toEqual({ ok: true });
    const result = checkRouteParity(rules, toolRoutes, [
      {
        method: "POST",
        pattern: "/v1/attempts/:id/stop",
        reason: "FVM3 owns the stop tool.",
      },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("redundant-exclusion");
    }
  });

  it("refuses matching when about 2000 tool paths plus repeated wildcard rules exhaust the match budget", () => {
    // After normalization every `:name` collapses to `:param`, so the trie's
    // fan-out per level is one literal child plus one param child. A rule set
    // holding every literal/param combination over 10 segments therefore makes
    // one concrete query visit sum(2^d) nodes; repeated queries exhaust the
    // shared budget and the check must end in the typed refusal.
    const depth = 10;
    const comboRules: ParsedRouteRule[] = [];
    for (let mask = 0; mask < 1 << depth; mask++) {
      const segments: string[] = [];
      for (let i = 0; i < depth; i++) {
        segments.push((mask >> i) & 1 ? ":param" : `a${i}`);
      }
      comboRules.push(makeRule("POST", `/v1/${segments.join("/")}/leaf`, "operate"));
    }
    const queryPath = `/v1/${Array.from({ length: depth }, (_, i) => `a${i}`).join("/")}/leaf`;
    const manyPaths: RouteKey[] = Array.from(
      { length: 2000 },
      () => ({ method: "POST", path: queryPath }),
    );
    const result = checkRouteParity(comboRules, manyPaths, []);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("match-budget-exceeded");
    }
  });

  it("charges the match budget on the final-segment visit too, so leaf visits alone push distinct tool paths over the limit", () => {
    // Per query the trie visits internal nodes plus one leaf node per
    // literal/param combination. The path count is sized so that internal
    // visits alone stay under MAX_MATCH_STEPS and only the visits at
    // `index === segments.length` push the total over it.
    const depth = 6;
    const rules: ParsedRouteRule[] = [];
    for (let mask = 0; mask < 1 << depth; mask++) {
      const segments: string[] = [];
      for (let i = 0; i < depth; i++) {
        segments.push((mask >> i) & 1 ? ":param" : `a${i}`);
      }
      rules.push(makeRule("POST", `/v1/${segments.join("/")}/leaf`, "operate"));
    }
    const prefix = Array.from({ length: depth }, (_, i) => `a${i}`).join("/");
    const paths: RouteKey[] = Array.from({ length: 700 }, (_, i) => ({
      method: "POST",
      path: `/v1/${prefix}/leaf?x_${i}`,
    }));
    const result = checkRouteParity(rules, paths, []);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("match-budget-exceeded");
    }
  });

  it("parses only the real declaration when a comment holds a fake MUTATION_ROUTE_RULES assignment", () => {
    const realRules = syntheticRules("message", 45);
    const spoofed =
      "// const MUTATION_ROUTE_RULES = [[\"POST\", \"/v1/fake\", \"hook\"]];\n" +
      makeSource(realRules);
    const result = parseMutationRouteRules(spoofed);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rules).toHaveLength(45);
      expect(result.rules[0].pattern).toBe("/v1/fixtures/rule-0");
      expect(result.rules.every((rule) => rule.scope === "message")).toBe(true);
    }
  });

  it("refuses a declaration whose initializer is not the rules array literal", () => {
    const decoy =
      "const OTHER_THING = [\"POST\", \"/v1/decoy\", \"message\"];\n";
    const source =
      "const MUTATION_ROUTE_RULES = undefined;\n" + decoy;
    const result = parseMutationRouteRules(source);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("missing-array-initializer");
    }
  });

  it("refuses zero or multiple MUTATION_ROUTE_RULES declarations loudly", () => {
    const none = parseMutationRouteRules("const OTHER = 1;\n");
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.code).toBe("insufficient-rules");
    }
    const twice =
      makeSource(syntheticRules("message", 45)) +
      makeSource(syntheticRules("operate", 45));
    const duplicated = parseMutationRouteRules(twice);
    expect(duplicated.ok).toBe(false);
    if (!duplicated.ok) {
      expect(duplicated.code).toBe("ambiguous-declaration");
    }
  });

  it("normalizeRoutePattern refuses the __proto__, constructor and prototype segments", () => {
    for (const segment of ["__proto__", "constructor", "prototype"]) {
      let thrown: unknown;
      try {
        normalizeRoutePattern(`/v1/${segment}/x`);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe("PathRefusalError");
      expect((thrown as { code?: string }).code).toBe(
        "prototype-polluting-path",
      );
    }
  });

  it("normalizeRoutePattern strips queries, unifies param names and rejects non /v1 values", () => {
    expect(normalizeRoutePattern("/v1/attempts/a-1?since=x")).toBe(
      "/v1/attempts/a-1",
    );
    expect(normalizeRoutePattern("/v1/attempts/:id/stop")).toBe(
      "/v1/attempts/:param/stop",
    );
    expect(normalizeRoutePattern("/v1/heads/:sha/assessment")).toBe(
      "/v1/heads/:param/assessment",
    );
    expect(normalizeRoutePattern("/v1/questions/:id/acknowledgement")).toBe(
      "/v1/questions/:param/acknowledgement",
    );
    for (const bad of [null, undefined, 7, "", "v1/x", "/api/x", "/v2/x"]) {
      expect(normalizeRoutePattern(bad)).toBeNull();
    }
  });
});
