// Tool-input element limit tests: the MCP server starts with a limit on the
// number of array elements and object members one tool input may hold, an
// oversized input is answered before the schema of the tool reads it, and the
// largest brief preview input still goes through.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClientResult, FleetApiClient } from "./client.js";
import type { LoadedSdk } from "./sdk.js";
import { startServer } from "./server.js";

const sdkMocks = vi.hoisted(() => ({
  clientTransport: null as unknown,
}));

// Only the SDK loader is replaced: the server class stays the real one, and
// the stdio transport becomes the server side of a linked in-memory pair.
vi.mock("./sdk.js", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { InMemoryTransport } =
    await import("@modelcontextprotocol/sdk/inMemory.js");
  class LinkedStdioTransport {
    constructor() {
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      sdkMocks.clientTransport = clientSide;
      return serverSide;
    }
  }
  return {
    loadSdk: async (): Promise<LoadedSdk> => ({
      McpServer: McpServer as unknown as LoadedSdk["McpServer"],
      StdioServerTransport:
        LinkedStdioTransport as unknown as LoadedSdk["StdioServerTransport"],
    }),
  };
});

type RecordedCall = { method: string; path: string };

function recordingClient(): FleetApiClient & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const respond = (path: string): ApiClientResult =>
    path === "/v1/orchestrators"
      ? { ok: false, code: "not-configured", message: "no session" }
      : { operationId: "op-1", code: "OK", result: { outcome: "previewed" } };
  const call = async (
    method: string,
    path: string,
  ): Promise<ApiClientResult> => {
    calls.push({ method, path });
    return respond(path);
  };
  return {
    calls,
    get: (path: string) => call("GET", path),
    post: (path: string) => call("POST", path),
  };
}

type Listener = (...args: never[]) => void;

type ListenerHost = {
  listeners(event: string): Listener[];
  removeListener(event: string, listener: Listener): unknown;
};

const HOSTS: Array<[ListenerHost | undefined, string]> = [
  [process as unknown as ListenerHost, "SIGTERM"],
  [process as unknown as ListenerHost, "SIGINT"],
  [(process.stdin ?? undefined) as unknown as ListenerHost, "close"],
  [(process.stdin ?? undefined) as unknown as ListenerHost, "end"],
];

/** The number of array elements and object members of a value. */
function countElements(value: unknown): number {
  if (Array.isArray(value)) {
    return (
      value.length + value.reduce((sum, child) => sum + countElements(child), 0)
    );
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return (
      entries.length +
      entries.reduce((sum, [, child]) => sum + countElements(child), 0)
    );
  }
  return 0;
}

function repeated(count: number, prefix: string): string[] {
  return Array.from(
    { length: count },
    (_unused, index) => `${prefix}-${index}`,
  );
}

/** Twenty seats, each with twenty entries in its list. */
function seatList(): Record<string, unknown>[] {
  return repeated(20, "seat").map((id, index) => ({
    id,
    model: "example-provider/glm-5.3",
    tool: "opencode",
    variant: "default",
    agent: "lane",
    on: repeated(20, `work-order-${index}`),
  }));
}

/** Twenty commands, each with sixty-four arguments and one coverage entry. */
function commands(): Record<string, unknown>[] {
  return repeated(20, "command").map((name) => ({
    argv: repeated(64, `arg-${name}`),
    coverage: { reader: "vitest-summary", unitKind: "tests", minUnits: 1 },
  }));
}

/** One hundred context decisions. */
function decisions(): Record<string, unknown>[] {
  return repeated(100, "proposal").map((proposalId) => ({
    proposalId,
    knowledgeEntryId: `knowledge-${proposalId}`,
    version: "1",
    proposedBecause: "retrieval matched",
    decisionBecause: "owner accepted",
    accepted: true,
  }));
}

/** The brief preview input with every list at its largest size. */
function largestBriefPreviewInput(): Record<string, unknown> {
  const seats = seatList();
  return {
    workOrderId: "work-order-1",
    projectId: "project-1",
    taskId: "task-1",
    laneId: "lane-1",
    repository: "https://github.com/example/example-repository",
    baseCommit: "a".repeat(40),
    policyRevision: "policy-1",
    worktreePath: "/tmp/fleet-v2-worktree",
    modelAssignment: {
      model: "example-provider/glm-5.3",
      variant: "default",
      fallbackModel: "example-provider/grok-4.7",
      seatTool: "opencode",
      agent: "lane",
    },
    proseMarkdown: "prose",
    prNotes: { hardToUndo: "none", assumptions: "one", challengeThis: "two" },
    // The three seat lists hold the same seats; each one is counted apart.
    seatPlan: { version: 1, "first-pass": seats, fix: seats, review: seats },
    independentReviewer: "example-provider/grok-4.7",
    ownedPaths: repeated(200, "packages/example"),
    allowedPathPrefixes: repeated(200, "packages/example"),
    permissions: repeated(50, "filesystem:worktree"),
    acceptanceChecks: repeated(20, "check"),
    acceptanceSpec: {
      commitRequired: true,
      diffCheck: true,
      commands: commands(),
    },
    stepLimit: 40,
    timeLimitSeconds: 3600,
    resourceBounds: Object.fromEntries(
      repeated(32, "bound").map((name) => [name, "1"]),
    ),
    expectedArtifacts: repeated(200, "docs/artifact"),
    ownerDecisionReferences: repeated(50, "decision"),
    contextDecisions: decisions(),
  };
}

/** An input with more members than the limit allows. */
function oversizedInput(): Record<string, unknown> {
  return Object.fromEntries(repeated(40_000, "u").map((name, i) => [name, i]));
}

/** A client on the other side of the server's transport calls one tool. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; text: string }> {
  const client = new Client(
    { name: "input-limit-test", version: "0.1.0" },
    { capabilities: {} },
  );
  await client.connect(sdkMocks.clientTransport as Transport);
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return {
    isError: result.isError,
    text: (result.content ?? []).map((entry) => entry.text ?? "").join("\n"),
  };
}

describe("the limit on the elements of a tool input", () => {
  let listenerCounts: number[];

  beforeEach(() => {
    listenerCounts = HOSTS.map(
      ([host, event]) => host?.listeners(event).length ?? 0,
    );
  });

  afterEach(() => {
    // The server start hooks the process; a test leaves none of them behind.
    HOSTS.forEach(([host, event], index) => {
      for (const listener of (host?.listeners(event) ?? []).slice(
        listenerCounts[index],
      )) {
        host?.removeListener(event, listener);
      }
    });
  });

  it("stops an oversized input before the schema reads it", async () => {
    const client = recordingClient();
    await startServer({ client });
    // The orchestrator registered itself when the server started; the tool
    // call below must reach no route at all.
    client.calls.length = 0;
    const outcome = await callTool("fleet_brief_preview", oversizedInput());
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(
      "arguments contain more than the maximum of 32768 elements",
    );
    expect(client.calls).toEqual([]);
  });

  it("lets the largest brief preview input through", async () => {
    const client = recordingClient();
    await startServer({ client });
    client.calls.length = 0;
    const input = largestBriefPreviewInput();
    expect(countElements(input)).toBe(4511);
    const outcome = await callTool("fleet_brief_preview", input);
    expect(outcome.isError).toBeUndefined();
    expect(client.calls).toEqual([
      { method: "POST", path: "/v1/briefs/preview" },
    ]);
  });
});
