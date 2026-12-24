/**
 * Boundary parser of the `GET /v1/settings` answer.
 *
 * The text is bounded, parsed and decoded once, through one schema that names
 * every field the settings view may show. A key the schema does not name is
 * left out. Any other difference gives `null`, never an empty summary.
 */

import { createCodec } from "@fleet/shared";
import type { CodecEnv, InferSchema } from "@fleet/shared";

import { MAX_SETTINGS_BYTES } from "../../lib/api/settings";

export { MAX_SETTINGS_BYTES };

const MAX_LIST = 256;

// The input is the result of `JSON.parse`, which holds no proxy.
const codecEnv: CodecEnv = { isProxy: () => false };

const text = { kind: "string" } as const;
const flag = { kind: "boolean" } as const;
const count = { kind: "integer", min: 0 } as const;
const nullableFlag = { kind: "nullable", of: flag } as const;
const texts = { kind: "array", items: text, maxItems: MAX_LIST } as const;

const chainRoles = ["implementer", "reviewer", "high-risk-reviewer"] as const;

const runner = {
  kind: "open-object",
  fields: {
    kind: { kind: "enum", values: ["opencode", "agy"] },
    capabilitySource: {
      kind: "enum",
      values: ["declared", "undeclared", "legacy-asserted"],
    },
    filesystemScope: {
      kind: "enum",
      values: ["scoped-worktree", "inherited-directory", "unknown"],
    },
    networkEgressRestricted: nullableFlag,
    cpuAndMemoryLimited: nullableFlag,
    processTreeTermination: nullableFlag,
    agy: {
      optional: {
        kind: "open-object",
        fields: {
          mode: { kind: "enum", values: ["edit-only", "full"] },
          full: flag,
          acknowledgementStale: flag,
        },
      },
    },
  },
} as const;

const host = {
  kind: "open-object",
  fields: {
    name: text,
    transport: { kind: "enum", values: ["local", "ssh"] },
    sshAlias: { optional: text },
    worktreeRoot: { optional: text },
    roles: {
      kind: "array",
      items: { kind: "enum", values: ["orchestrator", "lane-runner", "verifier"] },
      maxItems: MAX_LIST,
    },
    runner: { optional: runner },
  },
} as const;

const seat = {
  kind: "open-object",
  fields: {
    id: text,
    tool: text,
    model: text,
    variant: { optional: text },
    agent: { optional: text },
    roles: {
      kind: "array",
      items: { kind: "enum", values: chainRoles },
      maxItems: MAX_LIST,
    },
    costClass: { optional: { kind: "enum", values: ["free", "plan-quota", "paid"] } },
    health: { optional: { kind: "enum", values: ["healthy", "unhealthy"] } },
    state: { optional: { kind: "enum", values: ["active", "inactive"] } },
    reason: { optional: text },
    until: { optional: text },
  },
} as const;

const freeTier = {
  kind: "open-object",
  fields: {
    setting: { kind: "enum", values: ["absent", "true", "false"] },
    enabled: flag,
    freeSeatIds: texts,
    unhealthySeatIds: texts,
    roles: {
      kind: "array",
      items: {
        kind: "open-object",
        fields: {
          role: { kind: "enum", values: [...chainRoles, "fix"] },
          inFile: count,
          inUse: count,
        },
      },
      maxItems: MAX_LIST,
    },
  },
} as const;

const autoMerge = {
  kind: "open-object",
  fields: {
    policy: {
      kind: "open-object",
      fields: {
        enabled: flag,
        allowHighRisk: flag,
        onBlocked: { kind: "enum", values: ["ask-owner", "hold"] },
      },
    },
    revision: text,
    explicit: flag,
  },
} as const;

const credential = {
  kind: "open-object",
  fields: { section: text, path: text },
} as const;

const summary = {
  kind: "open-object",
  fields: {
    status: { kind: "enum", values: ["loaded", "absent", "invalid"] },
    file: { optional: text },
    errors: texts,
    warnings: texts,
    hosts: { kind: "array", items: host, maxItems: MAX_LIST },
    seats: { kind: "array", items: seat, maxItems: MAX_LIST },
    tools: texts,
    freeTier: { optional: freeTier },
    autoMerge: { optional: autoMerge },
    telemetrySaltSet: flag,
    security: { kind: "open-object", fields: { version: text, text } },
    credentials: {
      optional: { kind: "array", items: credential, maxItems: MAX_LIST },
    },
  },
} as const;

const envelope = {
  kind: "open-object",
  fields: { code: { kind: "literal", value: "OK" }, result: summary },
} as const;

const envelopeCodec = createCodec("web.settings.answer", envelope, codecEnv);

/** The settings summary as the web app reads it. */
export type SettingsSummary = InferSchema<typeof summary>;

function isWithinByteLimit(value: string): boolean {
  // The length test comes first, so an oversized string is never encoded.
  return (
    value.length <= MAX_SETTINGS_BYTES &&
    new TextEncoder().encode(value).byteLength <= MAX_SETTINGS_BYTES
  );
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

export function parseSettingsEnvelope(input: unknown): SettingsSummary | null {
  if (typeof input !== "string" || !isWithinByteLimit(input)) {
    return null;
  }
  const decoded = envelopeCodec.decode(parseJson(input));
  // A copy with ordinary prototypes, so it can be passed to a client component.
  return decoded.ok
    ? (structuredClone(decoded.value.result) as SettingsSummary)
    : null;
}
