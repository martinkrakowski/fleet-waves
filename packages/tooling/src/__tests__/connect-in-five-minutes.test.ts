/**
 * DC12: the operator runbook `docs/runbooks/connect-in-five-minutes.md` and the
 * content test that reads it.
 *
 * The assessor is the contract this file pins. It answers `ok` or one typed
 * refusal, never throws, never mutates its input, never reads a property of a
 * non-string and never scans a text it has already refused. No fixture in this
 * file holds a credential-shaped literal: the shaped values are built at run
 * time, the way `apps/api/server/wiring/__tests__/webhook-signature.test.ts`
 * builds its own.
 */
import { readFileSync } from "node:fs";

import { LANE_DIFF_SECRET_PATTERNS } from "@fleet/shared";
import { describe, expect, it } from "vitest";

const runbookUrl = new URL(
  "../../../../docs/runbooks/connect-in-five-minutes.md",
  import.meta.url,
);
const cliSourceUrl = new URL(
  "../../../../apps/cli/src/index.ts",
  import.meta.url,
);
const mcpServerSourceUrl = new URL(
  "../../../../apps/mcp/src/server.ts",
  import.meta.url,
);

const runbook = readFileSync(runbookUrl, "utf8");
const cliSource = readFileSync(cliSourceUrl, "utf8");
const mcpServerSource = readFileSync(mcpServerSourceUrl, "utf8");

/** The largest text the assessor judges, in characters. */
export const MAX_CONNECT_RUNBOOK_CHARS = 65536;

/** Why the assessor refused a text. */
export type ConnectRunbookRefusalReason =
  | "invalid-input"
  | "too-large"
  | "secret-shape"
  | "inline-token"
  | "missing-section";

/** The answer of one assessment. */
export type ConnectRunbookAssessment =
  | { readonly outcome: "ok" }
  | { readonly outcome: "refused"; readonly reason: ConnectRunbookRefusalReason };

/**
 * The phrases the runbook carries, one per contract point. A runbook document
 * must carry every one of them; a fenced sample lifted out of the document
 * carries the subset that belongs to it.
 */
export const REQUIRED_CONNECT_PHRASES: readonly string[] = [
  "fleet-v2 login --cloud <url>",
  "fleet-v2 logout",
  "fleet-v2 whoami",
  "https://<cloud-host>/<mcp-path>",
  "mcpServers",
  '"url"',
  "Cursor",
  "FLEET_API_TOKEN_FILE",
  "FLEET_API_TOKEN",
  "No module in this tree reads FLEET_API_TOKEN.",
  "verifyWebhookSignature",
  "createReplayCache",
  "decideWebhookDelivery",
  "signature-invalid",
  "secret-invalid",
  "header-missing",
  "header-malformed",
  "body-invalid",
  "body-too-large",
  "mismatch",
  "fresh",
  "replay",
  "sha256=",
  "read, message, hook, verdict, operate, orchestrate, tail, halt",
  "Forbidden: scope required",
  "StdioServerTransport",
  "OS keychain",
  // Where the bearer of this tree really lives: the API reads its server
  // bearer from a plaintext file and holds it in memory as it is, and an
  // interactive session keeps its token under its own value.
  "This tree's own bearers are plaintext",
  "holds it in memory as it is",
  "kept in memory under its own value",
  // The scope check is not blanket: the configured shared bearer is exempt
  // from it, and a path with no scope mapping has its own refusal.
  "The configured shared bearer is exempt",
  "Forbidden: unmapped route",
  // This tree serves no MCP endpoint; the URL example names a hosted one.
  "registers no MCP route",
  // A CI job authenticates an in-tree client through a file, not through the
  // environment variable the example above exports.
  "to a file it creates inside the job",
  // The webhook verifier is a helper; no inbound route receives a delivery.
  "registers no inbound webhook route",
  // One replay cache for the receiver's lifetime, not one per delivery.
  "Create the replay cache once",
];

/**
 * The two inline shapes the shared registry does not carry: a bare run of
 * 32 token characters, and a `Bearer` value with at least eight token
 * characters behind it.
 */
const INLINE_TOKEN_PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9_-]{32,}/,
  /Bearer [A-Za-z0-9_-]{8,}/,
];

/** A markdown heading line: the first sign of a runbook document. */
const MARKDOWN_HEADING = /^#{1,6}[ \t]/m;

/**
 * The completeness rule.
 *
 * A runbook document — a text with a markdown heading — must carry every
 * required phrase: a document that drops one section is `missing-section`. A
 * fenced sample lifted out of the document has no heading; it is judged for
 * secret safety and must carry at least one required phrase, so an empty, a
 * whitespace-only and an unrecognised text are still refused. The
 * completeness contract belongs to the document, not to a fragment of it.
 */
function carriesRequiredContent(text: string): boolean {
  let present = 0;
  for (const phrase of REQUIRED_CONNECT_PHRASES) {
    if (text.includes(phrase)) {
      present += 1;
    }
  }
  if (present === REQUIRED_CONNECT_PHRASES.length) {
    return true;
  }
  if (MARKDOWN_HEADING.test(text)) {
    return false;
  }
  return present > 0;
}

/**
 * Judge one candidate text.
 *
 * Order and cost:
 *
 * 1. a non-string is refused in O(1) without reading a property of it, so no
 *    getter runs, no Proxy trap fires and no key is copied;
 * 2. a text longer than `MAX_CONNECT_RUNBOOK_CHARS` is refused in O(1) from
 *    `.length` alone, so an oversized body is never scanned;
 * 3. the seventeen shared secret shapes are scanned in one pass;
 * 4. the two local inline-token shapes are scanned in one pass;
 * 5. the required phrases decide the last refusal.
 *
 * The function never throws, never mutates its input and answers with a fresh
 * object on every call.
 */
export function assessConnectRunbook(text: unknown): ConnectRunbookAssessment {
  if (typeof text !== "string") {
    return { outcome: "refused", reason: "invalid-input" };
  }
  if (text.length > MAX_CONNECT_RUNBOOK_CHARS) {
    return { outcome: "refused", reason: "too-large" };
  }
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    if (pattern.regex.test(text)) {
      return { outcome: "refused", reason: "secret-shape" };
    }
  }
  for (const pattern of INLINE_TOKEN_PATTERNS) {
    if (pattern.test(text)) {
      return { outcome: "refused", reason: "inline-token" };
    }
  }
  if (!carriesRequiredContent(text)) {
    return { outcome: "refused", reason: "missing-section" };
  }
  return { outcome: "ok" };
}

/** The text under `heading`, without the heading itself. */
function sectionAfter(text: string, heading: string): string {
  const index = text.indexOf(heading);
  if (index < 0) {
    throw new Error(`heading not found: ${heading}`);
  }
  return text.slice(index + heading.length);
}

/** The body of the first fenced JSON block in `text`. */
function firstJsonFence(text: string): string {
  const match = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(text);
  if (match === null) {
    throw new Error("no fenced JSON block found");
  }
  return match[1];
}

/** The body of the first fenced YAML block in `text`. */
function firstYamlFence(text: string): string {
  const match = /```yaml[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(text);
  if (match === null) {
    throw new Error("no fenced YAML block found");
  }
  return match[1];
}

interface McpServerExample {
  readonly url?: unknown;
  readonly headers?: unknown;
  readonly env?: unknown;
  readonly command?: unknown;
}

/** The parsed `mcpServers["fleet-v2"]` entry of one fenced example. */
function fleetServerOf(fence: string): McpServerExample {
  const parsed = JSON.parse(fence) as {
    readonly mcpServers?: Record<string, McpServerExample>;
  };
  const server = parsed.mcpServers?.["fleet-v2"];
  if (server === undefined) {
    throw new Error("the example names no fleet-v2 server");
  }
  return server;
}

describe("the connect-in-five-minutes runbook", () => {
  it("login, logout and whoami match the CLI command table", () => {
    // The command table is the source of truth: a login command exists only
    // when the CLI names one.
    const registeredLogin =
      /fleet-v2 login/.test(cliSource) || /^[\t ]*'?login'?:/m.test(cliSource);
    const notRegistered =
      "fleet-v2 login, fleet-v2 logout and fleet-v2 whoami are not registered in this tree.";
    if (registeredLogin) {
      expect(runbook).not.toContain(notRegistered);
    } else {
      expect(runbook).toContain(notRegistered);
    }
    expect(runbook).toContain("fleet-v2 login --cloud <url>");
    expect(runbook).toContain("fleet-v2 logout");
    expect(runbook).toContain("fleet-v2 whoami");
    // A missing scope is a 403 with the frozen body; the body names no scope
    // and never echoes the bearer.
    expect(runbook).toContain('{ error: "Forbidden: scope required" }');
    expect(runbook).toContain("The body does not name the scope");
    // An unauthenticated call is a 401 from `authenticationFailure`.
    expect(runbook).toContain("authenticationFailure");
    expect(runbook).toContain("Unauthorized: missing Authorization header");
    expect(runbook).toContain("Unauthorized: invalid Authorization format");
    expect(runbook).toContain("Unauthorized: api token not configured");
    expect(runbook).toContain("Unauthorized: invalid bearer token");
    // `orchestrate` is issued to a registered orchestrator only.
    expect(runbook).toContain("orchestrate-not-registered");
    expect(runbook).toContain("registeredOrchestrator");
    // The frozen scopes, on one line.
    expect(runbook).toContain(
      "read, message, hook, verdict, operate, orchestrate, tail, halt",
    );
    // The bearer of this tree is not kept only as a hash: the API reads its
    // server bearer from a plaintext file and holds it in memory as it is,
    // and an interactive session keeps its token under its own value.
    expect(runbook).toContain("This tree's own bearers are plaintext");
    expect(runbook).toContain("holds it in memory as it is");
    expect(runbook).toContain("kept in memory under its own value");
    // The 403 above is not blanket: the configured shared bearer is exempt
    // from the scope check, and a path with no scope mapping is refused with
    // its own body.
    expect(runbook).toContain("The configured shared bearer is exempt");
    expect(runbook).toContain("Forbidden: unmapped route");
  });

  it("the Claude Code example is a URL and has no inline token", () => {
    const section = sectionAfter(runbook, "## Claude Code");
    const fence = firstJsonFence(section);
    const server = fleetServerOf(fence);
    expect(server.url).toBe("https://<cloud-host>/<mcp-path>");
    // The hosted example carries the URL and nothing else.
    expect(server.headers).toBeUndefined();
    expect(server.env).toBeUndefined();
    expect(server.command).toBeUndefined();
    expect(assessConnectRunbook(fence)).toEqual({ outcome: "ok" });
    expect(assessConnectRunbook(runbook)).toEqual({ outcome: "ok" });
    // The tracked local example starts the server over stdio.
    expect(section).toContain("`command`");
    expect(section).toContain("`args`");
    expect(section).toContain("FLEET_API_URL");
    expect(section).toContain("FLEET_API_TOKEN_FILE");
    // The transport sentence follows the server source.
    if (mcpServerSource.includes("StreamableHTTP")) {
      expect(runbook).not.toContain(
        "The HTTP transport is not in apps/mcp/src/server.ts.",
      );
    } else {
      expect(runbook).toContain(
        "The HTTP transport is not in apps/mcp/src/server.ts.",
      );
    }
    // The URL names a hosted deployment's MCP endpoint. This tree registers no
    // MCP route, so the runbook says so and never presents the URL as an
    // endpoint of this repository's API.
    expect(runbook).toContain("registers no MCP route");
    expect(runbook).toContain("serves no MCP endpoint");
  });

  it("the Cursor example is a URL and has no inline token", () => {
    const section = sectionAfter(runbook, "## Cursor");
    const fence = firstJsonFence(section);
    const server = fleetServerOf(fence);
    expect(server.url).toBe("https://<cloud-host>/<mcp-path>");
    expect(server.headers).toBeUndefined();
    expect(server.env).toBeUndefined();
    expect(server.command).toBeUndefined();
    expect(assessConnectRunbook(fence)).toEqual({ outcome: "ok" });
    expect(assessConnectRunbook(runbook)).toEqual({ outcome: "ok" });
    // The operator pastes the example into the client's own settings.
    expect(section).toContain("Cursor's MCP settings");
    // The repository configures no client on the operator's behalf.
    expect(runbook).toContain("adds no `.cursor/` file");
  });

  it("CI takes the bearer from the environment", () => {
    expect(firstYamlFence(sectionAfter(runbook, "## CI"))).toBe(
      "env:\n  FLEET_API_TOKEN: ${FLEET_API_TOKEN}",
    );
    expect(runbook).toContain("No module in this tree reads FLEET_API_TOKEN.");
    expect(runbook).toContain("FLEET_API_TOKEN_FILE");
    expect(runbook).toContain("readApiTokenFromFile");
    expect(runbook).toContain("never committed");
    // The exported variable authenticates no in-tree client, so the runbook
    // names the file the bearer has to reach instead.
    expect(runbook).toContain("to a file it creates inside the job");
    expect(runbook).toContain("`FLEET_API_TOKEN_FILE`");
  });

  it("the webhook sample follows verifyWebhookSignature and has no secret-shaped literal", () => {
    for (const phrase of [
      "verifyWebhookSignature",
      "createReplayCache",
      "decideWebhookDelivery",
      "signature-invalid",
      "secret-invalid",
      "header-missing",
      "header-malformed",
      "body-invalid",
      "body-too-large",
      "mismatch",
      "fresh",
      "replay",
      "sha256=",
    ]) {
      expect(runbook).toContain(phrase);
    }
    expect(assessConnectRunbook(runbook)).toEqual({ outcome: "ok" });
    // The verifier is a helper, not a route: this tree receives no inbound
    // delivery, so the runbook never presents the helper as an endpoint.
    expect(runbook).toContain("registers no inbound webhook route");
    expect(runbook).toContain("is a helper, not a route");
    // One cache for the receiver's lifetime: a cache built per delivery
    // forgets the earlier delivery ids and reads a repeat as fresh.
    expect(runbook).toContain("Create the replay cache once");
    expect(runbook).toContain("builds an empty cache");
    // No shaped literal survives anywhere in the runbook.
    expect(runbook.match(/[A-Za-z0-9_-]{32,}/g)).toBeNull();
    expect(runbook.match(/Bearer [A-Za-z0-9_-]{8,}/g)).toBeNull();
  });

  it("an empty or unrecognised runbook is refused", () => {
    for (const text of ["", "   ", "hello"]) {
      expect(assessConnectRunbook(text)).toEqual({
        outcome: "refused",
        reason: "missing-section",
      });
    }
    // Every call answers with a fresh object.
    const first = assessConnectRunbook("hello");
    const second = assessConnectRunbook("hello");
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
  });

  it("non-string, null, a hostile getter, a Proxy, an array hole, a lying length and oversized text are refused", () => {
    let getterCalls = 0;
    const hostileGetter = {
      get length(): number {
        getterCalls += 1;
        throw new Error("the length of a non-string is never read");
      },
    };
    let trapCalls = 0;
    const hostileProxy = new Proxy(
      {},
      {
        get(): never {
          trapCalls += 1;
          throw new Error("no trap may fire");
        },
        has(): never {
          trapCalls += 1;
          throw new Error("no trap may fire");
        },
        ownKeys(): never {
          trapCalls += 1;
          throw new Error("no trap may fire");
        },
        getOwnPropertyDescriptor(): never {
          trapCalls += 1;
          throw new Error("no trap may fire");
        },
      },
    );
    const polluted: Record<string, unknown> = {
      constructor: "not a prototype",
      prototype: "not a prototype",
    };
    Object.defineProperty(polluted, "__proto__", {
      value: "not a prototype",
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const hostile: readonly unknown[] = [
      null,
      undefined,
      0,
      false,
      Symbol("not a string"),
      () => "not a string",
      Array(3),
      hostileProxy,
      hostileGetter,
      polluted,
      { length: 999_999 },
    ];
    for (const value of hostile) {
      expect(assessConnectRunbook(value)).toEqual({
        outcome: "refused",
        reason: "invalid-input",
      });
    }
    expect(getterCalls).toBe(0);
    expect(trapCalls).toBe(0);
    // The polluting keys stay where they are and are never copied out.
    expect(Object.prototype.hasOwnProperty.call(polluted, "__proto__")).toBe(true);
    expect(Object.keys(polluted)).toEqual([
      "constructor",
      "prototype",
      "__proto__",
    ]);
    expect(Object.keys(assessConnectRunbook(polluted))).toEqual([
      "outcome",
      "reason",
    ]);
    // An oversized text is refused from its length alone.
    expect(
      assessConnectRunbook("a".repeat(MAX_CONNECT_RUNBOOK_CHARS + 1)),
    ).toEqual({ outcome: "refused", reason: "too-large" });
    // A text at the limit that carries no required phrase is refused as
    // incomplete: never too large, never ok. Its characters are not token
    // characters, so the refusal is the completeness one.
    const atTheLimit = ". ".repeat(MAX_CONNECT_RUNBOOK_CHARS / 2);
    expect(atTheLimit).toHaveLength(MAX_CONNECT_RUNBOOK_CHARS);
    expect(assessConnectRunbook(atTheLimit)).toEqual({
      outcome: "refused",
      reason: "missing-section",
    });
  });
});
