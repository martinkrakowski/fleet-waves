// A bounded copy of a parsed `/v1` answer for MCP tools that decide on one.
// Nothing calls it yet.

/** The largest depth a copied answer may have; the top value is depth 1. */
export const PLAIN_ANSWER_MAX_DEPTH = 8;

/** The largest number of values a copied answer may hold; every value counts. */
export const PLAIN_ANSWER_MAX_NODES = 2_000;

/** Why an answer was refused. */
export type PlainAnswerRefusalReason =
  | "not-an-object"
  | "reserved-key"
  | "too-deep"
  | "too-many-nodes"
  | "non-finite-number";

/** Either a frozen copy of a parsed answer or a typed refusal. */
export type PlainAnswerResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: PlainAnswerRefusalReason };

/** Keys that would reach an object's prototype chain if they were assigned. */
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

interface NodeBudget {
  nodes: number;
}

function copyArray(
  source: readonly unknown[],
  depth: number,
  budget: NodeBudget,
): PlainAnswerResult {
  const target: unknown[] = [];
  for (const entry of source) {
    const child = copyNode(entry, depth + 1, budget);
    if (!child.ok) {
      return child;
    }
    target.push(child.value);
  }
  return { ok: true, value: Object.freeze(target) };
}

function copyRecord(
  source: Record<string, unknown>,
  depth: number,
  budget: NodeBudget,
): PlainAnswerResult {
  const target: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(source)) {
    if (RESERVED_KEYS.has(key)) {
      return { ok: false, reason: "reserved-key" };
    }
    const child = copyNode(entry, depth + 1, budget);
    if (!child.ok) {
      return child;
    }
    target[key] = child.value;
  }
  return { ok: true, value: Object.freeze(target) };
}

/**
 * Copy one value at `depth`, counting it against the node budget first, so a
 * limit refuses a child before it is copied.
 */
function copyNode(
  value: unknown,
  depth: number,
  budget: NodeBudget,
): PlainAnswerResult {
  budget.nodes += 1;
  if (budget.nodes > PLAIN_ANSWER_MAX_NODES) {
    return { ok: false, reason: "too-many-nodes" };
  }
  if (depth > PLAIN_ANSWER_MAX_DEPTH) {
    return { ok: false, reason: "too-deep" };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, reason: "non-finite-number" };
    }
    return { ok: true, value };
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    return copyArray(value, depth, budget);
  }
  if (typeof value === "object") {
    return copyRecord(value as Record<string, unknown>, depth, budget);
  }
  return { ok: false, reason: "not-an-object" };
}

/**
 * Copy a parsed `/v1` answer into a new, deeply frozen structure whose objects
 * have a null prototype, refusing what a tool must not decide on.
 *
 * The input is serialised JSON: the API client bounds the bytes and parses
 * them, so a value here holds no accessor, `Proxy`, array hole or symbol key,
 * and this function writes no guard for those. Never use it for live values;
 * `@fleet/shared`'s `snapshotPlainData` is the stricter guard for those.
 *
 * The top value must be an object that is not an array. The copy may be at
 * most {@link PLAIN_ANSWER_MAX_DEPTH} deep (the top is depth 1) and hold at
 * most {@link PLAIN_ANSWER_MAX_NODES} values (every value counts, the top
 * included). A key named `__proto__`, `constructor` or `prototype` at any
 * depth, and a number that is not finite, is refused.
 */
export function copyPlainAnswer(value: unknown): PlainAnswerResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "not-an-object" };
  }
  return copyNode(value, 1, { nodes: 0 });
}
