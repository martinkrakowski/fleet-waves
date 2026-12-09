/**
 * Source-level contract tests for the questions UI (unit VB1423, tests only).
 *
 * The tests read the SOURCE of `question-card.tsx` and `questions-client.tsx`
 * and assert the AGENTS.md web UI action rules at source level:
 *
 * - every mutating control (`<Button`, `<button`, `onClick=`) must be tied,
 *   through its specific handler/state identifier appearing in an
 *   `@fleet/ui` `AlertBox` opening tag's `onConfirm=`/`open=` attribute value
 *   (never through body text, never through a generic stem like "button"),
 *   to a confirmation body that states what the action does (verb + concrete
 *   target noun), what it does not do, and whether a live route exists yet;
 * - `Select`/`Switch` view controls keep immediate `onChange=` handlers and
 *   never require confirmation;
 * - both components currently contain zero mutating controls and render
 *   explicit read-only / CLI-boundary copy.
 *
 * Every helper returns typed `{ ok, reason }` refusals on every failure path
 * (never throws, never passes unknown state) and is cost-bounded.
 */
import { Buffer } from "node:buffer";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Bounded budgets shared by every helper in this file.
const MAX_BYTES = 65_536;
const MAX_LINES = 2_000;
const MAX_MATCHES = 200;
const MAX_ARRAY_LENGTH = 10_000;

const QUESTION_CARD_PATH = join(import.meta.dirname, "..", "question-card.tsx");
const QUESTIONS_CLIENT_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "questions-client.tsx",
);

type Refusal = { ok: false; reason: string };
type Snapshot<T> = { ok: true; value: T } | Refusal;

type Match = { line: number; token: string };

const MUTATION_TOKENS = ["<Button", "<button", "onClick="] as const;
const VIEW_CONTROL_TOKENS = ["<Select", "<Switch"] as const;

// Object-prototype own keys that must never be accepted from hostile input.
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Generic tag/attribute stems that can never serve as a tie identifier
// (prior review finding 2): an AlertBox mentioning "button" is not a tie.
const GENERIC_IDENTIFIERS = new Set([
  "button",
  "onclick",
  "click",
  "handler",
  "onconfirm",
  "oncancel",
  "confirm",
  "cancel",
  "open",
  "close",
  "toggle",
  "label",
  "title",
  "tone",
  "variant",
  "size",
]);
const RESERVED_WORDS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "event",
  "function",
  "return",
  "this",
  "new",
  "await",
  "async",
  "target",
  "value",
  "props",
  "state",
]);

// Closed lists read from question-card.tsx: its real domain nouns are
// question(s), answer(s), decision, request, option(s), expiry, revision,
// acknowledgement, advice, block(s) and the one-way door.
const CONFIRMATION_VERBS = new Set([
  "deletes",
  "delete",
  "removes",
  "remove",
  "withdraws",
  "withdraw",
  "cancels",
  "cancel",
  "discards",
  "discard",
  "submits",
  "submit",
  "releases",
  "release",
  "resets",
  "reset",
  "revokes",
  "revoke",
  "approves",
  "approve",
  "signs",
  "sign",
  "clears",
  "clear",
  "sends",
  "send",
  "records",
  "record",
  "copies",
  "copy",
  "grants",
  "grant",
]);
const CONFIRMATION_TARGETS = new Set([
  "question",
  "questions",
  "answer",
  "answers",
  "decision",
  "decisions",
  "request",
  "requests",
  "option",
  "options",
  "expiry",
  "revision",
  "revisions",
  "acknowledgement",
  "acknowledgements",
  "advice",
  "block",
  "blocks",
  "door",
]);
// A pronoun target never satisfies the does-clause (prior review finding 4).
const TARGET_PRONOUNS = new Set([
  "it",
  "this",
  "that",
  "things",
  "thing",
  "them",
  "everything",
  "nothing",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unwrap<T>(result: Snapshot<T>, message: string): T {
  if (!result.ok) {
    throw new Error(`${message}: refused with ${result.reason}`);
  }
  return result.value;
}

/**
 * Validates that `value` is a plain non-array, non-null object whose own
 * properties carry no getters/setters, rejecting reserved object-prototype
 * own keys. Getters are never invoked: descriptors are inspected without
 * reading `value[key]`.
 *
 * Proxy residual: JavaScript offers no reliable Proxy test; a Proxy that
 * faithfully presents a plain shape is accepted, and reflective errors from
 * hostile traps become typed refusals.
 *
 * Cost bound: O(ownKeys.length), capped at MAX_LINES.
 */
function snapshotPlainData(value: unknown): Snapshot<Record<string, unknown>> {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "invalid-options" };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, reason: "invalid-options" };
    }
    // Every OWN property is inspected, enumerable or not: Object.keys omits
    // non-enumerable own properties, so a hidden getter or a non-enumerable
    // reserved key would otherwise slip through unchecked (fix-round finding 1).
    const keys = [
      ...Object.getOwnPropertyNames(value),
      ...Object.getOwnPropertySymbols(value),
    ];
    if (keys.length > MAX_LINES) {
      return { ok: false, reason: "invalid-options" };
    }
    for (const key of keys) {
      if (RESERVED_KEYS.has(String(key))) {
        return { ok: false, reason: "invalid-options" };
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined) {
        return { ok: false, reason: "invalid-options" };
      }
      if ("get" in descriptor || "set" in descriptor) {
        return { ok: false, reason: "getter-rejected" };
      }
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, reason: "invalid-options" };
  }
}

/**
 * Reads at most MAX_BYTES utf-8 bytes of `filePath` in one open/fstat/read.
 * Every failure path returns a typed refusal and every path closes the
 * descriptor. Opening errors (missing path, EACCES) are `unreadable-file`;
 * fstat/read errors (including EISDIR for an existing directory path, which
 * opens fine on Linux) are `read-failed`.
 *
 * Cost bound: O(1) descriptor metadata plus at most MAX_BYTES + 1 bytes read.
 */
function readBoundedSource(
  filePath: unknown,
  options?: unknown,
): Snapshot<string> {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return { ok: false, reason: "invalid-path" };
  }
  if (options !== undefined) {
    const optionsSnapshot = snapshotPlainData(options);
    if (!optionsSnapshot.ok) {
      return optionsSnapshot;
    }
  }
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return { ok: false, reason: "unreadable-file" };
  }
  try {
    const stat = fstatSync(fd);
    if (stat.size > MAX_BYTES) {
      return { ok: false, reason: "file-too-large" };
    }
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, buffer, 0, MAX_BYTES + 1, 0);
    } catch {
      return { ok: false, reason: "read-failed" };
    }
    if (bytesRead > MAX_BYTES) {
      return { ok: false, reason: "file-too-large" };
    }
    return { ok: true, value: buffer.subarray(0, bytesRead).toString("utf8") };
  } catch {
    return { ok: false, reason: "read-failed" };
  } finally {
    closeSync(fd);
  }
}

/**
 * Validates a hostile array: real array, dense (no holes), within
 * MAX_ARRAY_LENGTH, no reserved object-prototype own keys, only string
 * elements and no getter properties on any index (getters are never
 * invoked). The entire body is wrapped so that a throwing Proxy trap
 * becomes a typed refusal instead of an exception (prior review finding 6).
 *
 * Cost bound: O(arr.length) reflection, capped at MAX_ARRAY_LENGTH.
 */
function validateArrayShape(arr: unknown): Snapshot<string[]> {
  try {
    if (!Array.isArray(arr)) {
      return { ok: false, reason: "invalid-array" };
    }
    if (arr.length > MAX_ARRAY_LENGTH) {
      return { ok: false, reason: "invalid-array" };
    }
    // Same enumeration rule as snapshotPlainData: non-enumerable own
    // properties (a hidden getter on an index, a non-enumerable reserved key)
    // must still be inspected (fix-round finding 1).
    for (const key of [
      ...Object.getOwnPropertyNames(arr),
      ...Object.getOwnPropertySymbols(arr),
    ]) {
      if (RESERVED_KEYS.has(String(key))) {
        return { ok: false, reason: "invalid-array" };
      }
      // Only CANONICAL array indices skip descriptor inspection (round-2
      // finding 1): a digit-only key that is not an actual index, such as
      // "01" or "1e2", is an ordinary own key and its getter is inspected
      // without being read.
      if (
        typeof key === "string" &&
        String(Number(key)) === key &&
        Number(key) >= 0 &&
        Number(key) < arr.length
      ) {
        continue;
      }
      const namedDescriptor = Object.getOwnPropertyDescriptor(arr, key);
      if (namedDescriptor === undefined) {
        return { ok: false, reason: "invalid-array" };
      }
      if ("get" in namedDescriptor || "set" in namedDescriptor) {
        return { ok: false, reason: "getter-rejected" };
      }
    }
    for (let i = 0; i < arr.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(arr, i)) {
        return { ok: false, reason: "invalid-array" };
      }
      const descriptor = Object.getOwnPropertyDescriptor(arr, i);
      if (descriptor === undefined) {
        return { ok: false, reason: "invalid-array" };
      }
      if ("get" in descriptor || "set" in descriptor) {
        return { ok: false, reason: "getter-rejected" };
      }
      if (typeof arr[i] !== "string") {
        return { ok: false, reason: "invalid-element" };
      }
    }
    return { ok: true, value: arr as string[] };
  } catch {
    return { ok: false, reason: "invalid-array" };
  }
}

/**
 * Literal `String.prototype.includes` scan of `lines` for `tokens`
 * (no backtracking regular expressions). Enforces, after shape validation
 * and before scanning: `tokens.length <= MAX_LINES` (a longer token list
 * within MAX_ARRAY_LENGTH is `budget-exhausted`, not invalid-array — prior
 * review finding 3) and a cumulative UTF-8 byte budget across every line and
 * token string measured with Buffer.byteLength (prior review finding 7: a
 * budget named in bytes is never measured in UTF-16 code units).
 * MAX_MATCHES caps emitted matches only, never the scan itself.
 *
 * Cost bound: O(total accepted input bytes * accepted token count), bounded
 * by MAX_BYTES and MAX_LINES.
 */
function scanLinesForTokens(
  lines: unknown,
  tokens: unknown,
): Snapshot<Match[]> {
  try {
    const linesShape = validateArrayShape(lines);
    if (!linesShape.ok) {
      return linesShape;
    }
    const tokensShape = validateArrayShape(tokens);
    if (!tokensShape.ok) {
      return tokensShape;
    }
    const acceptedLines = linesShape.value;
    const acceptedTokens = tokensShape.value;
    if (acceptedTokens.length > MAX_LINES) {
      return { ok: false, reason: "budget-exhausted" };
    }
    let totalBytes = 0;
    for (const line of acceptedLines) {
      totalBytes += Buffer.byteLength(line, "utf8");
    }
    for (const token of acceptedTokens) {
      totalBytes += Buffer.byteLength(token, "utf8");
    }
    if (totalBytes > MAX_BYTES) {
      return { ok: false, reason: "budget-exhausted" };
    }
    const matches: Match[] = [];
    for (let t = 0; t < acceptedTokens.length; t++) {
      const token = acceptedTokens[t];
      for (let l = 0; l < acceptedLines.length; l++) {
        if (acceptedLines[l].includes(token)) {
          if (matches.length < MAX_MATCHES) {
            matches.push({ line: l + 1, token });
          }
        }
      }
    }
    return { ok: true, value: matches };
  } catch {
    return { ok: false, reason: "invalid-array" };
  }
}

/**
 * Extracts the JSX opening tag that starts at `start` (e.g. `<AlertBox ...>`),
 * ending at the first `>` at brace depth 0 outside string literals, so that
 * `=>` arrows inside attribute expressions never end the tag early.
 *
 * Cost bound: O(tag length) <= O(source length), source already <= MAX_BYTES.
 */
function extractOpeningTag(source: string, start: number): string | null {
  let braceDepth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      continue;
    }
    if (ch === ">" && braceDepth === 0) {
      return source.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Extracts a named attribute value from an opening tag, supporting
 * `"..."`, `'...'` and `{...}` forms. Cost bound: O(tag length).
 */
function attributeValue(tag: string, name: string): string | null {
  // The attribute NAME must be exact (round-2 finding 2): a word boundary
  // alone also matches inside `data-onConfirm`, so the character before the
  // name must not be part of an identifier or a JSX-namespace dash.
  const match = new RegExp(
    `(?<![A-Za-z0-9_$-])${escapeRegExp(name)}\\s*=\\s*`,
  ).exec(tag);
  if (match === null) {
    return null;
  }
  return expressionValue(tag, match.index + match[0].length);
}

/**
 * Extracts the expression/string starting at `start` in a source string:
 * quoted string content or balanced-brace content (the braces themselves
 * excluded). Cost bound: O(expression length).
 */
function expressionValue(source: string, start: number): string {
  const first = source[start];
  if (first === '"' || first === "'" || first === "`") {
    let i = start + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === first) {
        return source.slice(start + 1, i);
      }
      i += 1;
    }
    return source.slice(start + 1);
  }
  if (first === "{") {
    let braceDepth = 0;
    let quote: string | null = null;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (quote !== null) {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
        continue;
      }
      if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth === 0) {
          return source.slice(start + 1, i);
        }
      }
    }
    return source.slice(start + 1);
  }
  const rest = /^[^>\s]+/.exec(source.slice(start));
  return rest === null ? "" : rest[0];
}

function containsWord(haystack: string, needle: string): boolean {
  if (needle.length === 0) {
    return false;
  }
  return new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(haystack);
}

/**
 * Identifier candidates for a mutation tie: real code identifiers from an
 * attribute value, excluding single characters, generic tag/attribute stems
 * (prior review finding 2) and reserved JS words. Cost bound: O(value length).
 */
function identifiersIn(value: string): string[] {
  const words = value.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const word of words) {
    if (word.length < 3) {
      continue;
    }
    const key = word.toLowerCase();
    if (GENERIC_IDENTIFIERS.has(key) || RESERVED_WORDS.has(key)) {
      continue;
    }
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(word);
  }
  return result;
}

/**
 * Validates one confirmation body against the AGENTS.md rule: it must state
 * (1) what the action does — an action verb naming a CONCRETE target noun
 * from the card's real noun list, a pronoun never qualifying (finding 4);
 * (2) what it does not do; and (3) whether a live route exists yet — either
 * naming a concrete route path or stating that no live route exists yet.
 * Vague placeholder wording ("the thing", "this feature", "does the thing")
 * is rejected (finding 1). Cost bound: O(body length).
 */
function validateConfirmationBody(rawBody: string): Snapshot<true> {
  if (typeof rawBody !== "string") {
    return { ok: false, reason: "incomplete-confirmation-body" };
  }
  const body = rawBody
    // Strip JSX elements and decode the common entities the body could carry.
    .replace(/<[^<>]*>/g, " ")
    .replace(/&(?:apos|#39|quot|lt|gt);/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (/the thing|this feature|does the thing|this action does/i.test(body)) {
    return { ok: false, reason: "incomplete-confirmation-body" };
  }
  let hasActionClause = false;
  const clausePattern = /\b([a-z][a-z-]*)\s+(?:the|this|that|a|an|its)\s+([a-z][a-z-]*)/gi;
  for (const match of body.matchAll(clausePattern)) {
    const verb = (match[1] ?? "").toLowerCase();
    const target = (match[2] ?? "").toLowerCase();
    if (
      CONFIRMATION_VERBS.has(verb) &&
      CONFIRMATION_TARGETS.has(target) &&
      !TARGET_PRONOUNS.has(target)
    ) {
      hasActionClause = true;
      break;
    }
  }
  if (!hasActionClause) {
    return { ok: false, reason: "incomplete-confirmation-body" };
  }
  if (!/\bdoes not\s+[a-z]/i.test(body)) {
    return { ok: false, reason: "incomplete-confirmation-body" };
  }
  const namesNoLiveRoute = /\bno live route\b/i.test(body);
  const namesConcreteRoute = /\/[a-z0-9][a-z0-9./:_-]*[a-z0-9]/i.test(body);
  if (!namesNoLiveRoute && !namesConcreteRoute) {
    return { ok: false, reason: "incomplete-confirmation-body" };
  }
  return { ok: true, value: true };
}

/**
 * Verifies that `source` imports `AlertBox` from `@fleet/ui`. Without this
 * check any local JSX element named AlertBox would satisfy the confirmation
 * requirement (fix-round finding 2). The scan parses actual import
 * statements (round-2 finding 3): only a string literal exactly beginning
 * the `@fleet/ui` specifier counts, and from there the scan walks back over
 * the single statement — stopping at a `;` — to its `import` keyword, then
 * requires `AlertBox` among that statement's own named or default bindings.
 * Text elsewhere (`const marker = "@fleet/ui";`) never qualifies.
 *
 * Cost bound: O(source length) literal scans, no backtracking patterns.
 */
function importsAlertBoxFromFleetUi(source: string): boolean {
  let from = 0;
  for (;;) {
    // Only a specifier that STARTS a string literal is a module specifier.
    const doubleQuote = source.indexOf('"@fleet/ui', from);
    const singleQuote = source.indexOf("'@fleet/ui", from);
    const first =
      doubleQuote === -1
        ? singleQuote
        : singleQuote === -1
          ? doubleQuote
          : Math.min(doubleQuote, singleQuote);
    if (first === -1) {
      return false;
    }
    from = first + 1;
    // Walk back over this one statement to its `import` keyword. A `;`
    // reached first means the literal sits in a different statement.
    let importAt = -1;
    for (let i = first - 1; i >= 0; i--) {
      const ch = source[i];
      if (ch === ";") {
        break;
      }
      if (
        ch === "t" &&
        source.startsWith("import", i - 5) &&
        (i < 6 || !/[A-Za-z0-9_$]/.test(source[i - 6] ?? ""))
      ) {
        importAt = i - 5;
        break;
      }
    }
    if (importAt === -1) {
      continue;
    }
    const statement = source.slice(importAt, first);
    if (!/\bfrom\s*$/.test(statement)) {
      continue;
    }
    // Named bindings live in the statement's own brace group; a default
    // binding sits before it (`import AlertBox, { Button }`) or alone.
    const openBrace = statement.indexOf("{");
    const closeBrace = statement.lastIndexOf("}");
    if (openBrace !== -1 && closeBrace > openBrace) {
      if (containsWord(statement.slice(openBrace + 1, closeBrace), "AlertBox")) {
        return true;
      }
      if (/^\s*import\s+AlertBox\s*,?\s*$/.test(statement.slice(0, openBrace))) {
        return true;
      }
    } else if (/^\s*import\s+AlertBox\s+from\s*$/.test(statement)) {
      return true;
    }
  }
}

function tagBoundaryOk(source: string, at: number, tokenLength: number): boolean {
  const next = source[at + tokenLength];
  return next === undefined || /[\s>/]/.test(next);
}

/**
 * Walks the FULL source (every occurrence — not the MAX_MATCHES-capped
 * emitted matches; see the parked-run finding) and enforces:
 *
 * - every `<Select`/`<Switch` opening tag carries an immediate `onChange=`
 *   (refusal `non-immediate-view-control`);
 * - every `<Button`/`<button`/`onClick=` mutation is tied by a SPECIFIC
 *   handler/state identifier (never a generic stem, never body text —
 *   findings 2 and 5) to an `AlertBox` opening tag whose `onConfirm=`/`open=`
 *   attribute value contains that identifier, and that AlertBox renders a
 *   concrete confirmation body (refusals `unconfirmed-mutation` and
 *   `incomplete-confirmation-body`).
 *
 * Cost bound: O(source.length * tokenCount) with literal includes scans,
 * bounded by MAX_BYTES.
 */
function assertNoUnconfirmedMutations(
  source: unknown,
): Snapshot<{ mutationCount: number; controlCount: number }> {
  if (typeof source !== "string") {
    return { ok: false, reason: "invalid-source" };
  }
  if (Buffer.byteLength(source, "utf8") > MAX_BYTES) {
    return { ok: false, reason: "budget-exhausted" };
  }
  const lines = source.split("\n");
  // A legal-size source made of many one-byte lines still exceeds the array
  // validation cap; that is a cost refusal, never a pass.
  if (lines.length > MAX_ARRAY_LENGTH) {
    return { ok: false, reason: "budget-exhausted" };
  }
  // Shape and budget validation run through scanLinesForTokens; the analysis
  // below deliberately does NOT consume its capped emitted matches.
  const mutationScan = scanLinesForTokens(lines, MUTATION_TOKENS);
  if (!mutationScan.ok) {
    return mutationScan;
  }
  const controlScan = scanLinesForTokens(lines, VIEW_CONTROL_TOKENS);
  if (!controlScan.ok) {
    return controlScan;
  }

  let controlCount = 0;
  for (const controlToken of VIEW_CONTROL_TOKENS) {
    let from = 0;
    for (;;) {
      const at = source.indexOf(controlToken, from);
      if (at === -1) {
        break;
      }
      from = at + controlToken.length;
      if (!tagBoundaryOk(source, at, controlToken.length)) {
        continue;
      }
      const tag = extractOpeningTag(source, at);
      if (tag === null || !tag.includes("onChange=")) {
        return { ok: false, reason: "non-immediate-view-control" };
      }
      controlCount += 1;
    }
  }

  // Collect mutations: tag-bearing tokens first (recording their tag ranges
  // so the onClick= inside those tags is not double-counted), then any
  // standalone onClick= elsewhere.
  const mutationIdentifiers: string[][] = [];
  const taggedRanges: Array<[number, number]> = [];
  for (const mutationToken of MUTATION_TOKENS) {
    if (mutationToken === "onClick=") {
      continue;
    }
    let from = 0;
    for (;;) {
      const at = source.indexOf(mutationToken, from);
      if (at === -1) {
        break;
      }
      from = at + mutationToken.length;
      if (!tagBoundaryOk(source, at, mutationToken.length)) {
        continue;
      }
      const tag = extractOpeningTag(source, at);
      if (tag === null) {
        mutationIdentifiers.push([]);
        continue;
      }
      taggedRanges.push([at, at + tag.length]);
      mutationIdentifiers.push(identifiersIn(attributeValue(tag, "onClick") ?? ""));
    }
  }
  // The standalone onClick= scan is linear, not O(onClick * ranges)
  // (fix-round finding 3): the tag ranges are sorted once and both the
  // ranges and the onClick= positions are visited left-to-right with an
  // advancing pointer (the ranges do not overlap, each from its own tag).
  taggedRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let rangeCursor = 0;
  let from = 0;
  for (;;) {
    const at = source.indexOf("onClick=", from);
    if (at === -1) {
      break;
    }
    from = at + "onClick=".length;
    while (rangeCursor < taggedRanges.length && taggedRanges[rangeCursor][1] <= at) {
      rangeCursor += 1;
    }
    const range = taggedRanges[rangeCursor];
    if (range !== undefined && range[0] <= at && at < range[1]) {
      continue;
    }
    mutationIdentifiers.push(identifiersIn(expressionValue(source, at)));
  }

  // AlertBoxes: tie candidates bind the identifier to the AlertBox's own
  // opening-tag props (onConfirm=/open= values), never to children text
  // (finding 5). The confirmation body is the AlertBox children. A JSX
  // element named AlertBox only counts when the source imports AlertBox
  // from @fleet/ui (fix-round finding 2) — a local component with that
  // name never satisfies the confirmation requirement.
  const alertBoxes: Array<{ attributes: string; hasOnConfirm: boolean; body: string }> = [];
  if (importsAlertBoxFromFleetUi(source)) {
    from = 0;
    for (;;) {
      const at = source.indexOf("<AlertBox", from);
      if (at === -1) {
        break;
      }
      from = at + "<AlertBox".length;
      const tag = extractOpeningTag(source, at);
      if (tag === null) {
        continue;
      }
      const bodyEnd = source.indexOf("</AlertBox>", at + tag.length);
      alertBoxes.push({
        attributes: `${attributeValue(tag, "onConfirm") ?? ""} ${attributeValue(tag, "open") ?? ""}`,
        hasOnConfirm: attributeValue(tag, "onConfirm") !== null,
        body: source.slice(at + tag.length, bodyEnd === -1 ? source.length : bodyEnd),
      });
    }
  }

  // The tie analysis is linear, not O(mutations * alertBoxes) (fix-round
  // finding 3): each AlertBox is indexed once by the identifiers in its own
  // opening-tag props, so a mutation looks up only the boxes that could tie
  // it, and each AlertBox body is validated at most once (memoized below).
  const boxesByIdentifier = new Map<string, number[]>();
  for (let b = 0; b < alertBoxes.length; b++) {
    if (!alertBoxes[b].hasOnConfirm) {
      continue;
    }
    for (const id of identifiersIn(alertBoxes[b].attributes)) {
      const bucket = boxesByIdentifier.get(id.toLowerCase());
      if (bucket === undefined) {
        boxesByIdentifier.set(id.toLowerCase(), [b]);
      } else {
        bucket.push(b);
      }
    }
  }
  const bodyOkCache = new Array<boolean | null>(alertBoxes.length).fill(null);
  // Test-visible cost instrumentation (round-2 finding 4): reset per call,
  // incremented once per bucket walk in identifierTies below.
  tieBucketWalks = 0;
  // Per-IDENTIFIER memo (round-2 finding 4): when every control shares one
  // identifier such as `setOpen`, each mutation must not re-walk the whole
  // bucket. An identifier's verdict is computed once — TIED_CONFIRMED when
  // any box in its bucket carries a valid confirmation body, TIED_INVALID
  // when it ties boxes but none validates, UNTIED otherwise — and every
  // mutation sharing the identifier then costs O(1) map lookups. Total work
  // stays O(number of (box, identifier) pairs + total mutation identifiers),
  // never O(mutations * AlertBoxes).
  const UNTIED = 0;
  const TIED_INVALID = 1;
  const TIED_CONFIRMED = 2;
  const identifierVerdict = new Map<string, number>();
  const identifierTies = (id: string): number => {
    const key = id.toLowerCase();
    const memo = identifierVerdict.get(key);
    if (memo !== undefined) {
      return memo;
    }
    let verdict = UNTIED;
    tieBucketWalks += 1;
    for (const b of boxesByIdentifier.get(key) ?? []) {
      let boxOk = bodyOkCache[b];
      if (boxOk === null) {
        boxOk = validateConfirmationBody(alertBoxes[b].body).ok;
        bodyOkCache[b] = boxOk;
      }
      if (boxOk) {
        verdict = TIED_CONFIRMED;
        break;
      }
      verdict = TIED_INVALID;
    }
    identifierVerdict.set(key, verdict);
    return verdict;
  };
  for (const identifiers of mutationIdentifiers) {
    let best = UNTIED;
    for (const id of identifiers) {
      const verdict = identifierTies(id);
      if (verdict === TIED_CONFIRMED) {
        best = TIED_CONFIRMED;
        break;
      }
      if (verdict === TIED_INVALID) {
        best = TIED_INVALID;
      }
    }
    if (best === UNTIED) {
      return { ok: false, reason: "unconfirmed-mutation" };
    }
    if (best === TIED_INVALID) {
      return { ok: false, reason: "incomplete-confirmation-body" };
    }
  }

  return { ok: true, value: { mutationCount: mutationIdentifiers.length, controlCount } };
}

// Test-visible cost instrumentation for the tie analysis (round-2 finding
// 4): the number of identifier buckets WALKED during the most recent
// assertNoUnconfirmedMutations call. The memoized analysis walks a bucket
// once per DISTINCT identifier; a per-mutation walk walks it once per
// MUTATION, which is O(mutations * AlertBoxes) when controls share one
// identifier.
let tieBucketWalks = 0;

let tempSequence = 0;
function tempDir(): string {
  tempSequence += 1;
  return mkdtempSync(join(tmpdir(), `fleet-q-src-${process.pid}-${tempSequence}-`));
}

function missingPath(): string {
  const path = join(tmpdir(), `fleet-q-src-missing-${process.pid}`);
  rmSync(path, { force: true });
  return path;
}

const BODY_OK =
  "Withdraws the question from this browser's list. It does not modify existing answers. No live route exists yet.";
const BODY_VAGUE =
  "This action does the thing you requested. It does not modify existing answers. A live route exists for this feature.";
const BODY_PRONOUN =
  "Deletes it. It does not modify existing answers. No live route exists yet.";
const BODY_BARE = "Are you sure?";

function widgetSource(body: string, trigger: string, alertBoxOpenTag: string): string {
  return [
    'import { AlertBox, Button } from "@fleet/ui";',
    "export function Widget() {",
    "  return (",
    alertBoxOpenTag,
    `      <p>${body}</p>`,
    `      ${trigger}`,
    "    </AlertBox>",
    "  );",
    "}",
  ].join("\n");
}

const TIED_ALERT_BOX =
  "    <AlertBox open={withdrawOpen} onConfirm={() => setWithdrawOpen(false)} onCancel={() => setWithdrawOpen(false)}>";
const TRIGGER_BUTTON =
  '<Button onClick={() => setWithdrawOpen(true)}>Withdraw question</Button>';
const TRIGGER_LOWERCASE_BUTTON =
  "<button onClick={() => setWithdrawOpen(true)}>Withdraw question</button>";
const UNRELATED_ALERT_BOX =
  "<AlertBox open={otherOpen} onConfirm={() => setOtherOpen(false)} onCancel={() => setOtherOpen(false)}>";

describe("bounded helper refusals", () => {
  it("refuses null, undefined, non-string, and empty paths with invalid-path", () => {
    for (const path of [null, undefined, 42, true, {}, [], ""]) {
      expect(readBoundedSource(path)).toEqual({ ok: false, reason: "invalid-path" });
    }
    // Cost bound: O(1) type checks on fixed invalid inputs.
  });

  it("refuses non-plain options, getter properties without invoking them, reserved object-prototype keys, and throwing proxy traps", () => {
    let getterCalls = 0;
    const getterOptions: Record<string, unknown> = {};
    Object.defineProperty(getterOptions, "path", {
      get() {
        getterCalls += 1;
        return "x";
      },
      enumerable: true,
    });
    const reservedOptions = { constructor: 1 };
    const protoOptions: Record<string, unknown> = {};
    Object.defineProperty(protoOptions, "__proto__", {
      value: 1,
      enumerable: true,
    });
    const throwingProxy = new Proxy<Record<string, unknown>>(
      {},
      {
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    expect(snapshotPlainData(null)).toEqual({ ok: false, reason: "invalid-options" });
    expect(snapshotPlainData(new Date())).toEqual({ ok: false, reason: "invalid-options" });
    expect(snapshotPlainData([1])).toEqual({ ok: false, reason: "invalid-options" });
    expect(snapshotPlainData(new Map())).toEqual({ ok: false, reason: "invalid-options" });
    expect(snapshotPlainData(getterOptions)).toEqual({
      ok: false,
      reason: "getter-rejected",
    });
    expect(getterCalls, "getter never invoked").toBe(0);
    expect(snapshotPlainData(reservedOptions)).toEqual({
      ok: false,
      reason: "invalid-options",
    });
    expect(snapshotPlainData(protoOptions)).toEqual({
      ok: false,
      reason: "invalid-options",
    });
    expect(snapshotPlainData(throwingProxy)).toEqual({
      ok: false,
      reason: "invalid-options",
    });
    // Options are validated before the file is opened, so the refusal wins
    // even for a path that does not exist.
    expect(readBoundedSource(missingPath(), throwingProxy)).toEqual({
      ok: false,
      reason: "invalid-options",
    });
    // Positive controls: plain data and a transparent Proxy residual pass.
    expect(snapshotPlainData({ a: 1 })).toEqual({ ok: true, value: { a: 1 } });
    expect(snapshotPlainData(new Proxy({}, {})).ok).toBe(true);
    // Cost bound: O(ownKeys.length) reflection on fixed small inputs.
  });

  it("returns unreadable-file for missing or unreadable file paths", () => {
    expect(readBoundedSource(missingPath())).toEqual({
      ok: false,
      reason: "unreadable-file",
    });
    // Cost bound: O(1) failed open on a fixed missing path.
  });

  it("refuses an existing but unreadable path with read-failed", () => {
    // A directory opens for reading on Linux but readSync fails with EISDIR,
    // so the directory path itself is the unreadable existing path (no chmod
    // dependence). Closure of the descriptor is proved host-independently by
    // fd-slot reuse: reserve the lowest free slot, hand it back, run the
    // reader, and check the slot was returned after the failed read (it only
    // comes back if the reader closed its own descriptor).
    const dir = tempDir();
    let reservedFd: number | null = null;
    let finalFd: number | null = null;
    try {
      expect(readBoundedSource(dir)).toEqual({ ok: false, reason: "read-failed" });
      reservedFd = openSync(dir, "r");
      const probe = openSync(dir, "r");
      closeSync(probe);
      expect(readBoundedSource(dir)).toEqual({ ok: false, reason: "read-failed" });
      finalFd = openSync(dir, "r");
      expect(finalFd, "the reader handed back its descriptor slot").toBe(probe);
    } finally {
      if (reservedFd !== null) {
        closeSync(reservedFd);
      }
      if (finalFd !== null) {
        closeSync(finalFd);
      }
      rmSync(dir, { recursive: true, force: true });
    }
    // Cost bound: O(1) descriptor open/fstat/fail/close cycles.
  });

  it("returns file-too-large when file exceeds MAX_BYTES", () => {
    const dir = tempDir();
    try {
      const largePath = join(dir, "large.txt");
      writeFileSync(largePath, Buffer.alloc(MAX_BYTES + 1, 0x61));
      expect(readBoundedSource(largePath)).toEqual({
        ok: false,
        reason: "file-too-large",
      });
      const exactPath = join(dir, "exact.txt");
      writeFileSync(exactPath, Buffer.alloc(MAX_BYTES, 0x62));
      const exact = readBoundedSource(exactPath);
      expect(exact.ok).toBe(true);
      expect(exact.ok && exact.value.length).toBe(MAX_BYTES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Cost bound: O(MAX_BYTES) bounded read on two fixed files.
  });

  it("refuses null, undefined, non-iterable, array-like, sparse holes, and lengths exceeding MAX_ARRAY_LENGTH in lines and tokens", () => {
    for (const lines of [null, undefined, 42, { length: 1, 0: "a" }]) {
      expect(scanLinesForTokens(lines, [])).toEqual({
        ok: false,
        reason: "invalid-array",
      });
    }
    for (const tokens of [null, undefined, 42, { length: 1, 0: "a" }]) {
      expect(scanLinesForTokens(["a"], tokens)).toEqual({
        ok: false,
        reason: "invalid-array",
      });
    }
    const sparse = new Array<string>(2);
    sparse[1] = "a";
    expect(scanLinesForTokens(sparse, [])).toEqual({
      ok: false,
      reason: "invalid-array",
    });
    expect(scanLinesForTokens(["a"], sparse)).toEqual({
      ok: false,
      reason: "invalid-array",
    });
    expect(
      scanLinesForTokens(new Array<string>(MAX_ARRAY_LENGTH + 1).fill("a"), []),
    ).toEqual({ ok: false, reason: "invalid-array" });
    // Cost bound: O(MAX_ARRAY_LENGTH) reflection per fixed invalid array.
  });

  it("refuses wrong primitive elements, getter elements without invoking them, and reserved object-prototype own keys in both lines and tokens", () => {
    let getterCalls = 0;
    const getterArray: string[] = [];
    Object.defineProperty(getterArray, 0, {
      get() {
        getterCalls += 1;
        return "a";
      },
      enumerable: true,
    });
    const reservedArray = ["a"];
    Object.defineProperty(reservedArray, "constructor", {
      value: "x",
      enumerable: true,
    });
    for (const [lines, tokens] of [
      [[42], []],
      [[null], []],
      [[], [42]],
      [[], [null]],
      [getterArray, []],
      [[], getterArray],
      [reservedArray, []],
      [[], reservedArray],
    ] as Array<[unknown, unknown]>) {
      const result = scanLinesForTokens(lines, tokens);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(["invalid-element", "getter-rejected", "invalid-array"]).toContain(
          result.reason,
        );
      }
    }
    expect(getterCalls, "element getter never invoked").toBe(0);
    // Cost bound: O(array length) reflection on fixed small arrays.
  });

  it("returns budget-exhausted when tokens.length exceeds MAX_LINES within MAX_ARRAY_LENGTH, and invalid-array when length exceeds MAX_ARRAY_LENGTH", () => {
    // 2_001 tokens: a real dense array within MAX_ARRAY_LENGTH, so it must
    // reach the budget check (finding 3), not be refused as invalid-array.
    expect(
      scanLinesForTokens(["line"], new Array<string>(MAX_LINES + 1).fill("a")),
    ).toEqual({ ok: false, reason: "budget-exhausted" });
    expect(
      scanLinesForTokens(["line"], new Array<string>(MAX_ARRAY_LENGTH + 1).fill("a")),
    ).toEqual({ ok: false, reason: "invalid-array" });
    expect(
      scanLinesForTokens(new Array<string>(MAX_ARRAY_LENGTH + 1).fill("a"), []),
    ).toEqual({ ok: false, reason: "invalid-array" });
    // Cost bound: O(MAX_ARRAY_LENGTH) shape reflection before the budget check.
  });

  it("returns budget-exhausted when cumulative bytes exceed MAX_BYTES or source exceeds MAX_BYTES", () => {
    expect(
      scanLinesForTokens(["x".repeat(40_000), "x".repeat(30_000)], []),
    ).toEqual({ ok: false, reason: "budget-exhausted" });
    expect(
      scanLinesForTokens(["x".repeat(40_000)], ["x".repeat(30_000)]),
    ).toEqual({ ok: false, reason: "budget-exhausted" });
    expect(assertNoUnconfirmedMutations("x".repeat(MAX_BYTES + 1))).toEqual({
      ok: false,
      reason: "budget-exhausted",
    });
    // Boundary: exactly MAX_BYTES is still accepted by the byte budget
    // (the analysis adds the ~20 token bytes on top, so leave headroom).
    expect(scanLinesForTokens(["x".repeat(MAX_BYTES)], []).ok).toBe(true);
    expect(assertNoUnconfirmedMutations("x".repeat(MAX_BYTES - 40)).ok).toBe(true);
    // Cost bound: O(source bytes) accumulation on fixed bounded inputs.
  });

  it("refuses input whose UTF-8 byte length exceeds MAX_BYTES though its string length does not", () => {
    // "\u00e9".repeat(32_769) is 32_769 UTF-16 code units (well under
    // MAX_BYTES counted as string.length) but 65_538 UTF-8 bytes (finding 7).
    expect(scanLinesForTokens(["\u00e9".repeat(32_769)], [])).toEqual({
      ok: false,
      reason: "budget-exhausted",
    });
    expect(assertNoUnconfirmedMutations("\u00e9".repeat(32_769))).toEqual({
      ok: false,
      reason: "budget-exhausted",
    });
    // Boundary: 32_768 characters are exactly 65_536 bytes and stay accepted.
    expect(scanLinesForTokens(["\u00e9".repeat(32_768)], []).ok).toBe(true);
    // Cost bound: O(bytes) accumulation on one fixed bounded input.
  });

  it("returns invalid-array for an array Proxy whose ownKeys trap throws, without throwing", () => {
    const ownKeysProxy = new Proxy<string[]>(["a", "b"], {
      ownKeys() {
        throw new Error("boom");
      },
    });
    expect(() => scanLinesForTokens(ownKeysProxy, [])).not.toThrow();
    expect(scanLinesForTokens(ownKeysProxy, [])).toEqual({
      ok: false,
      reason: "invalid-array",
    });
    // A faithful Proxy presenting real array invariants is an accepted residual.
    expect(scanLinesForTokens(new Proxy<string[]>(["a"], {}), []).ok).toBe(true);
    // Cost bound: O(1) reflection attempts on fixed proxies.
  });

  it("returns invalid-array for an array Proxy whose getOwnPropertyDescriptor trap throws, without throwing", () => {
    const descriptorProxy = new Proxy<string[]>(["a"], {
      getOwnPropertyDescriptor() {
        throw new Error("boom");
      },
    });
    expect(() => scanLinesForTokens(descriptorProxy, [])).not.toThrow();
    expect(scanLinesForTokens(descriptorProxy, [])).toEqual({
      ok: false,
      reason: "invalid-array",
    });
    // Cost bound: O(1) reflection attempts on fixed proxies.
  });

  it("refuses non-string inputs to assertNoUnconfirmedMutations with invalid-source", () => {
    for (const source of [null, undefined, 42, true, [], {}, ["<Button"]]) {
      expect(assertNoUnconfirmedMutations(source)).toEqual({
        ok: false,
        reason: "invalid-source",
      });
    }
    // Cost bound: O(1) type checks on fixed invalid inputs.
  });
});

describe("confirmation body validator", () => {
  it("refuses vague confirmation body such as 'This action does the thing you requested. It does not modify existing answers. A live route exists for this feature.' with incomplete-confirmation-body", () => {
    expect(validateConfirmationBody(BODY_VAGUE)).toEqual({
      ok: false,
      reason: "incomplete-confirmation-body",
    });
    // The same vagueness is refused when it reaches the validator through a
    // properly tied AlertBox rendered by a source, not only in isolation.
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_VAGUE, TRIGGER_BUTTON, TIED_ALERT_BOX)),
    ).toEqual({ ok: false, reason: "incomplete-confirmation-body" });
    // Cost bound: O(body length) single-pass checks on fixed strings.
  });

  it("refuses a confirmation body whose action has a verb but no concrete target", () => {
    expect(validateConfirmationBody(BODY_PRONOUN)).toEqual({
      ok: false,
      reason: "incomplete-confirmation-body",
    });
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_PRONOUN, TRIGGER_BUTTON, TIED_ALERT_BOX)),
    ).toEqual({ ok: false, reason: "incomplete-confirmation-body" });
    // Positive control: the concrete target from the card's own nouns passes.
    expect(validateConfirmationBody(BODY_OK)).toEqual({ ok: true, value: true });
    expect(validateConfirmationBody(BODY_BARE)).toEqual({
      ok: false,
      reason: "incomplete-confirmation-body",
    });
    // Cost bound: O(body length) single-pass checks on fixed strings.
  });
});

describe("unconfirmed mutation analysis", () => {
  it("refuses non-enumerable own properties: hidden getters and non-enumerable reserved keys are inspected", () => {
    // Object.keys omits non-enumerable own properties, so the validators
    // enumerate getOwnPropertyNames and getOwnPropertySymbols instead
    // (fix-round finding 1): a hidden getter or reserved key is still seen.
    let getterCalls = 0;
    const hiddenGetter: Record<string, unknown> = { a: 1 };
    Object.defineProperty(hiddenGetter, "secret", {
      get() {
        getterCalls += 1;
        return 1;
      },
      enumerable: false,
    });
    expect(snapshotPlainData(hiddenGetter)).toEqual({
      ok: false,
      reason: "getter-rejected",
    });
    expect(getterCalls, "hidden getter never invoked").toBe(0);
    const hiddenReserved: Record<string, unknown> = { a: 1 };
    Object.defineProperty(hiddenReserved, "constructor", {
      value: 1,
      enumerable: false,
    });
    expect(snapshotPlainData(hiddenReserved)).toEqual({
      ok: false,
      reason: "invalid-options",
    });
    const symbolGetter: Record<string, unknown> = { a: 1 };
    Object.defineProperty(symbolGetter, Symbol("s"), {
      get() {
        getterCalls += 1;
        return 1;
      },
      enumerable: false,
    });
    expect(snapshotPlainData(symbolGetter)).toEqual({
      ok: false,
      reason: "getter-rejected",
    });
    expect(getterCalls, "symbol-keyed getter never invoked").toBe(0);
    // The same enumeration rule applies to the array validator.
    const reservedArray = ["a"];
    Object.defineProperty(reservedArray, "constructor", {
      value: "x",
      enumerable: false,
    });
    expect(scanLinesForTokens(reservedArray, [])).toEqual({
      ok: false,
      reason: "invalid-array",
    });
    const getterArray = ["a"];
    Object.defineProperty(getterArray, "hidden", {
      get() {
        getterCalls += 1;
        return "x";
      },
      enumerable: false,
    });
    expect(scanLinesForTokens(getterArray, [])).toEqual({
      ok: false,
      reason: "getter-rejected",
    });
    expect(getterCalls, "array getter never invoked").toBe(0);
    // Cost bound: O(ownKeys.length) reflection on fixed small inputs.
  });

  it("refuses an AlertBox tie when AlertBox is not imported from @fleet/ui", () => {
    // The checker must not accept any JSX element named AlertBox: it only
    // counts when the source imports AlertBox from @fleet/ui (fix-round
    // finding 2). A locally defined or differently imported AlertBox never
    // satisfies the confirmation requirement.
    const localImport = widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX).replace(
      '"@fleet/ui"',
      '"./alert-box"',
    );
    expect(assertNoUnconfirmedMutations(localImport)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    const noImport = widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX).replace(
      'import { AlertBox, Button } from "@fleet/ui";\n',
      "",
    );
    expect(assertNoUnconfirmedMutations(noImport)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // An import from another package that merely mentions AlertBox is not
    // the required @fleet/ui import either.
    const otherPackage = widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX).replace(
      '"@fleet/ui"',
      '"@other/ui"',
    );
    expect(assertNoUnconfirmedMutations(otherPackage)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // Positive control: the genuine @fleet/ui import keeps the tie valid.
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX)).ok,
    ).toBe(true);
    // Cost bound: O(source.length) literal import scans per fixed fixture.
  });

  it("refuses mutating button without AlertBox onConfirm and refuses bare confirmation body", () => {
    expect(
      assertNoUnconfirmedMutations(
        ['<Button onClick={() => setWithdrawOpen(true)}>Withdraw question</Button>'].join("\n"),
      ),
    ).toEqual({ ok: false, reason: "unconfirmed-mutation" });
    expect(
      assertNoUnconfirmedMutations(
        [
          "const onClick = () => setWithdrawOpen(true);",
          "<div onClick={onClick}>Withdraw question</div>",
        ].join("\n"),
      ),
    ).toEqual({ ok: false, reason: "unconfirmed-mutation" });
    // An AlertBox tied through open= only is not enough: onConfirm= is required.
    expect(
      assertNoUnconfirmedMutations(
        widgetSource(
          BODY_OK,
          TRIGGER_BUTTON,
          "    <AlertBox open={withdrawOpen} onCancel={() => setWithdrawOpen(false)}>",
        ),
      ),
    ).toEqual({ ok: false, reason: "unconfirmed-mutation" });
    // A tied AlertBox with a bare "Are you sure?" body is still unconfirmed.
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_BARE, TRIGGER_BUTTON, TIED_ALERT_BOX)),
    ).toEqual({ ok: false, reason: "incomplete-confirmation-body" });
    // Cost bound: O(source.length * tokenCount) on fixed small fixtures.
  });

  it("refuses mutating Button or button when only an unrelated AlertBox mentioning 'button' exists", () => {
    // The unrelated AlertBox's body merely mentions "button" and even carries
    // fully compliant-sounding copy; the tie must bind through the mutation's
    // own identifier in the AlertBox's onConfirm=/open= attribute values, so
    // this stays refused.
    const unrelated = widgetSource(
      "The button above opens this box. " + BODY_OK,
      TRIGGER_BUTTON,
      UNRELATED_ALERT_BOX,
    );
    expect(assertNoUnconfirmedMutations(unrelated)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // Cost bound: O(source.length * tokenCount) on one fixed small fixture.
  });

  it("refuses a lowercase button mutation when only an unrelated AlertBox exists", () => {
    const unrelated = widgetSource(
      "The button above opens this box. " + BODY_OK,
      TRIGGER_LOWERCASE_BUTTON,
      UNRELATED_ALERT_BOX,
    );
    expect(assertNoUnconfirmedMutations(unrelated)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // Cost bound: O(source.length * tokenCount) on one fixed small fixture.
  });

  it("refuses a mutation whose handler is mentioned only in the body of an AlertBox with a different onConfirm", () => {
    // The handler name appears ONLY in the AlertBox children, never in its
    // onConfirm=/open= attribute values (finding 5), so the tie must fail.
    const mentionedInBody = [
      'import { AlertBox, Button } from "@fleet/ui";',
      "export function Widget() {",
      "  return (",
      "  <div>",
      `    ${TRIGGER_BUTTON}`,
      `    ${UNRELATED_ALERT_BOX}`,
      "      <p>Confirmed through setWithdrawOpen once wired. " + BODY_OK + "</p>",
      "    </AlertBox>",
      "  </div>",
      "  );",
      "}",
    ].join("\n");
    expect(assertNoUnconfirmedMutations(mentionedInBody)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // Positive control: the same identifier in the onConfirm= attribute value
    // of a multi-line AlertBox opening tag ties the mutation and passes.
    const tiedMultiline = [
      "import { AlertBox, Button } from \"@fleet/ui\";",
      "export function WithdrawBox() {",
      "  return (",
      "    <AlertBox",
      "      open={withdrawOpen}",
      "      onConfirm={() => setWithdrawOpen(false)}",
      "      onCancel={() => setWithdrawOpen(false)}",
      "    >",
      `      <p>${BODY_OK}</p>`,
      `      ${TRIGGER_BUTTON}`,
      "    </AlertBox>",
      "  );",
      "}",
    ].join("\n");
    const tiedResult = assertNoUnconfirmedMutations(tiedMultiline);
    expect(tiedResult).toEqual({ ok: true, value: { mutationCount: 1, controlCount: 0 } });
    // Cost bound: O(source.length * tokenCount) on two fixed small fixtures.
  });

  it("refuses Select or Switch view controls without immediate onChange handlers", () => {
    expect(
      assertNoUnconfirmedMutations('<Select label="State" value="open" />'),
    ).toEqual({ ok: false, reason: "non-immediate-view-control" });
    // Multi-line opening tag without onChange must still be caught.
    expect(
      assertNoUnconfirmedMutations(
        [
          "<Select",
          '  label="State"',
          "  value={stateFilter}",
          ">",
          '  <option value="open">open</option>',
          "</Select>",
        ].join("\n"),
      ),
    ).toEqual({ ok: false, reason: "non-immediate-view-control" });
    expect(
      assertNoUnconfirmedMutations('<Switch checked={blockingOnly} label="Blocking only" />'),
    ).toEqual({ ok: false, reason: "non-immediate-view-control" });
    // Positive controls: immediate onChange handlers pass.
    expect(
      assertNoUnconfirmedMutations(
        '<Switch checked={blockingOnly} onChange={setBlockingOnly} label="Blocking only" />',
      ),
    ).toEqual({ ok: true, value: { mutationCount: 0, controlCount: 1 } });
    expect(
      assertNoUnconfirmedMutations(
        [
          "<Select",
          '  label="State"',
          "  value={stateFilter}",
          "  onChange={(e) => setStateFilter(e.target.value)}",
          ">",
        ].join("\n"),
      ),
    ).toEqual({ ok: true, value: { mutationCount: 0, controlCount: 1 } });
    // Cost bound: O(source.length * tokenCount) on fixed small fixtures.
  });

  it("refuses the 201st Switch missing onChange even though scanLinesForTokens stops emitting at MAX_MATCHES", () => {
    const withHandler = '<Switch checked={true} onChange={setFlag} label="n" />';
    const missing = '<Switch checked={true} label="missing" />';
    const lines = [...Array.from({ length: 200 }, () => withHandler), missing];
    const source = lines.join("\n");
    // Precondition: the emitted matches are capped at MAX_MATCHES, so any
    // check that consumes only emitted matches cannot see control 201.
    const scan = scanLinesForTokens(lines, ["<Switch"]);
    expect(scan).toEqual({ ok: true, value: Array.from({ length: 200 }, (_, i) => ({ line: i + 1, token: "<Switch" })) });
    // The analysis walks the full source and still refuses control 201.
    expect(assertNoUnconfirmedMutations(source)).toEqual({
      ok: false,
      reason: "non-immediate-view-control",
    });
    // Control: 201 well-formed switches all pass.
    expect(
      assertNoUnconfirmedMutations(
        Array.from({ length: 201 }, () => withHandler).join("\n"),
      ),
    ).toEqual({ ok: true, value: { mutationCount: 0, controlCount: 201 } });
    // Cost bound: O(source.length * tokenCount) over a ~12 KB fixture.
  });

  it("stays subquadratic: doubling tied mutations and AlertBoxes does not quadruple the analysis time", () => {
    // Fix-round finding 3: per-mutation filtering over ALL AlertBoxes and a
    // per-onClick scan of taggedRanges made the analysis quadratic. The
    // fixture below ties every mutation to its own AlertBox (the worst case
    // for the old filter), so a quadratic implementation doubles twice when
    // the pair count doubles, while the indexed implementation doubles once.
    const synthetic = (pairs: number): string =>
      [
        'import { AlertBox, Button } from "@fleet/ui";',
        ...Array.from({ length: pairs }, (_, i) =>
          [
            `  <AlertBox open={withdrawOpen${i}} onConfirm={() => setWithdrawOpen${i}(false)}>`,
            `    <p>Withdraws the question ${i}. It does not modify existing answers. No live route exists yet.</p>`,
            `    <Button onClick={() => setWithdrawOpen${i}(true)}>Withdraw question ${i}</Button>`,
            "  </AlertBox>",
          ].join("\n"),
        ),
      ].join("\n");
    const small = synthetic(100);
    const large = synthetic(200);
    expect(small.length).toBeLessThan(MAX_BYTES);
    expect(large.length).toBeLessThan(MAX_BYTES);
    const expected: Snapshot<{ mutationCount: number; controlCount: number }> = {
      ok: true,
      value: { mutationCount: 100, controlCount: 0 },
    };
    expect(assertNoUnconfirmedMutations(small)).toEqual(expected);
    expect(assertNoUnconfirmedMutations(large)).toEqual({
      ok: true,
      value: { mutationCount: 200, controlCount: 0 },
    });
    const median = (fn: () => unknown): number => {
      const samples: number[] = [];
      for (let run = 0; run < 5; run++) {
        fn(); // warm-up pass, untimed
        const started = performance.now();
        fn();
        samples.push(performance.now() - started);
      }
      samples.sort((a, b) => a - b);
      return samples[2] ?? samples[samples.length - 1] ?? Number.POSITIVE_INFINITY;
    };
    // Doubling the source is ~2x for the linear analysis; a per-mutation
    // bucket walk is ~4x. Three measurement attempts (each the median of
    // five warmed runs) guard against scheduler noise without hiding a real
    // quadratic blow-up, which fails on every attempt.
    let passed = false;
    let detail = "no measurement succeeded";
    for (let attempt = 0; attempt < 3 && !passed; attempt++) {
      const smallMs = median(() => assertNoUnconfirmedMutations(small));
      const largeMs = median(() => assertNoUnconfirmedMutations(large));
      detail = `large=${largeMs}ms small=${smallMs}ms (ratio ${(largeMs / smallMs).toFixed(2)})`;
      if (largeMs < 3 * smallMs && largeMs < 1_000) {
        passed = true;
      }
    }
    expect(passed, `subquadratic bound violated: ${detail}`).toBe(true);
    // Cost bound: O(source bytes * token count) on two fixed bounded fixtures.
  });

  it("distinguishes a clean source from a mutating source rather than passing constantly", () => {    expect(
      assertNoUnconfirmedMutations('const answer = null;\nexport const x = answer;\n'),
    ).toEqual({ ok: true, value: { mutationCount: 0, controlCount: 0 } });
    expect(
      assertNoUnconfirmedMutations(
        "<button onClick={() => withdraw()}>Withdraw question</button>",
      ),
    ).toEqual({ ok: false, reason: "unconfirmed-mutation" });
    // Cost bound: O(source.length * tokenCount) on fixed small fixtures.
  });
});

describe("fix round 2 findings", () => {
  it("inspects the descriptor of a digit-only non-index own key such as arr['01']", () => {
    // Round-2 finding 1: /^\d+$/ skipped descriptors for every digit-only
    // key, but "01" is an ordinary own key, not an array index — its getter
    // must be seen (and never invoked).
    let getterCalls = 0;
    const padded: string[] = ["a"];
    Object.defineProperty(padded, "01", {
      get() {
        getterCalls += 1;
        return "b";
      },
      enumerable: true,
    });
    const result = scanLinesForTokens(padded, []);
    expect(result).toEqual({ ok: false, reason: "getter-rejected" });
    expect(getterCalls, "the padded-key getter is never invoked").toBe(0);
    // A key that is a huge numeric literal is likewise not an index.
    const huge: string[] = ["a"];
    Object.defineProperty(huge, "1e21", {
      get() {
        getterCalls += 1;
        return "b";
      },
      enumerable: true,
    });
    expect(scanLinesForTokens(huge, [])).toEqual({
      ok: false,
      reason: "getter-rejected",
    });
    expect(getterCalls, "neither getter is ever invoked").toBe(0);
    // Real array indices keep working: a dense string array passes.
    expect(scanLinesForTokens(["a", "b"], ["a"]).ok).toBe(true);
    // Cost bound: O(ownKeys.length + arr.length) reflection on fixed inputs.
  });

  it("does not count data-onConfirm as an onConfirm attribute", () => {
    // Round-2 finding 2: the word-boundary regex matched onConfirm inside
    // data-onConfirm, so a box with only that data attribute was accepted.
    const dataOnly = widgetSource(
      BODY_OK,
      TRIGGER_BUTTON,
      "    <AlertBox open={withdrawOpen} data-onConfirm={() => setWithdrawOpen(true)} onCancel={() => setWithdrawOpen(false)}>",
    );
    expect(assertNoUnconfirmedMutations(dataOnly)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // The exact attribute name is still parsed on real onConfirm=.
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX)).ok,
    ).toBe(true);
    // Cost bound: O(source.length * tokenCount) on two fixed small fixtures.
  });

  it("does not mistake a string literal mentioning @fleet/ui for an AlertBox import", () => {
    // Round-2 finding 3: the nearest prior import for the literal
    // "@fleet/ui" was an unrelated local AlertBox import, so a local
    // component satisfied the confirmation check.
    const localMarker = [
      'import { AlertBox } from "./local";',
      'const marker = "@fleet/ui";',
      "export function Widget() {",
      "  return (",
      TIED_ALERT_BOX,
      `      <p>${BODY_OK}</p>`,
      `      ${TRIGGER_BUTTON}`,
      "    </AlertBox>",
      "  );",
      "}",
    ].join("\n");
    expect(assertNoUnconfirmedMutations(localMarker)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // A real named import of something else, with @fleet/ui only inside a
    // string, does not count either.
    const otherNamed = [
      'import { Text } from "@fleet/ui";',
      'const doc = "see @fleet/ui docs";',
      "export function Widget() {",
      "  return (",
      TIED_ALERT_BOX,
      `      <p>${BODY_OK}</p>`,
      `      ${TRIGGER_BUTTON}`,
      "    </AlertBox>",
      "  );",
      "}",
    ].join("\n");
    expect(assertNoUnconfirmedMutations(otherNamed)).toEqual({
      ok: false,
      reason: "unconfirmed-mutation",
    });
    // Positive controls: the genuine named and default import forms count.
    expect(
      assertNoUnconfirmedMutations(widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX)).ok,
    ).toBe(true);
    const defaultImport = widgetSource(BODY_OK, TRIGGER_BUTTON, TIED_ALERT_BOX).replace(
      "import { AlertBox, Button }",
      "import AlertBox, { Button }",
    );
    expect(assertNoUnconfirmedMutations(defaultImport).ok).toBe(true);
    // Cost bound: O(source.length) literal scans per fixed fixture.
  });

  it("walks a shared identifier bucket once, not once per mutating control", () => {
    // Round-2 finding 4: when all mutations and all AlertBoxes share one
    // identifier, the old per-mutation bucket walk was O(mutations * boxes).
    // The per-identifier memo must walk the bucket once per DISTINCT
    // identifier, asserted deterministically through tieBucketWalks.
    // The worst case decouples the two axes: every mutation is a bare
    // self-closing Button sharing the identifier `setOpen`, and every
    // AlertBox carries that same identifier in its onConfirm= value, so one
    // shared bucket holds ALL boxes and the old per-mutation walk cost
    // O(mutations * boxes).
    const shared = (mutations: number, boxes: number): string =>
      [
        'import { AlertBox, Button } from "@fleet/ui";',
        ...Array.from(
          { length: mutations },
          () => '    <Button onClick={setOpen} aria-label="w" />',
        ),
        ...Array.from({ length: boxes }, () =>
          [
            "  <AlertBox open={open} onConfirm={setOpen}>",
            "    <p>Deletes the answer. Does not grant. /go</p>",
            "  </AlertBox>",
          ].join("\n"),
        ),
      ].join("\n");
    const small = shared(270, 150);
    const large = shared(540, 300);
    expect(small.length).toBeLessThan(MAX_BYTES);
    expect(large.length).toBeLessThan(MAX_BYTES);
    expect(assertNoUnconfirmedMutations(small)).toEqual({
      ok: true,
      value: { mutationCount: 270, controlCount: 0 },
    });
    expect(assertNoUnconfirmedMutations(large)).toEqual({
      ok: true,
      value: { mutationCount: 540, controlCount: 0 },
    });
    // The cost bound is asserted through the tieBucketWalks counter: the
    // memoized analysis walks the shared bucket exactly ONCE per call (one
    // distinct identifier), while a per-mutation walk would walk it once per
    // mutation — 540 walks here, i.e. O(mutations * AlertBoxes). This is a
    // deterministic count, not a noisy wall-clock ratio.
    assertNoUnconfirmedMutations(small);
    expect(tieBucketWalks, "small fixture bucket walks").toBe(1);
    assertNoUnconfirmedMutations(large);
    expect(tieBucketWalks, "large fixture bucket walks").toBe(1);
    // A fixture with DISTINCT identifiers walks one bucket per identifier.
    const distinctFixture = [
      'import { AlertBox, Button } from "@fleet/ui";',
      ...Array.from({ length: 3 }, (_, i) =>
        [
          `  <AlertBox open={open${i}} onConfirm={setOpen${i}}>`,
          "    <p>Deletes the answer. Does not grant. /go</p>",
          `  </AlertBox>`,
          `    <Button onClick={setOpen${i}} aria-label="w" />`,
        ].join("\n"),
      ),
    ].join("\n");
    assertNoUnconfirmedMutations(distinctFixture);
    expect(tieBucketWalks, "one walk per distinct identifier").toBe(3);
    // A shared-identifier mutation with NO tied box is still refused.
    expect(
      assertNoUnconfirmedMutations(
        '<Button onClick={() => setOpen(true)}>Withdraw question</Button>',
      ),
    ).toEqual({ ok: false, reason: "unconfirmed-mutation" });
    // Cost bound: O(source bytes * token count) on two fixed bounded fixtures.
  });
});

describe("question-card and questions-client source contracts", () => {
  const cardRead = readBoundedSource(QUESTION_CARD_PATH);
  const clientRead = readBoundedSource(QUESTIONS_CLIENT_PATH);
  const cardSource = unwrap(cardRead, "question-card.tsx reads within MAX_BYTES");
  const clientSource = unwrap(clientRead, "questions-client.tsx reads within MAX_BYTES");

  it("reads both question sources through readBoundedSource and passes assertNoUnconfirmedMutations with zero mutating controls", () => {
    expect(cardRead.ok).toBe(true);
    expect(clientRead.ok).toBe(true);
    const cardAnalysis = unwrap(
      assertNoUnconfirmedMutations(cardSource),
      "question-card.tsx passes the mutation analysis",
    );
    const clientAnalysis = unwrap(
      assertNoUnconfirmedMutations(clientSource),
      "questions-client.tsx passes the mutation analysis",
    );
    expect(cardAnalysis).toEqual({ mutationCount: 0, controlCount: 0 });
    expect(clientAnalysis).toEqual({ mutationCount: 0, controlCount: 3 });
    for (const source of [cardSource, clientSource]) {
      expect(source).not.toContain("<Button");
      expect(source).not.toContain("<button");
      expect(source).not.toContain("onClick=");
      expect(source).not.toContain("AlertBox");
      expect(source).not.toContain("onConfirm");
    }
    // Cost bound: O(source bytes * token count) on two fixed < 10 KB files.
  });

  it("pins question-card read-only and CLI-boundary copy", () => {
    // Copy is line-wrapped in the source, so assert against whitespace-compacted text.
    const compacted = cardSource.replace(/\s+/g, " ");
    // Banner at the one-way door (lines 37-48 of the component).
    expect(compacted).toContain("One-way door: needs the owner's signed decision");
    expect(compacted).toContain("The web cannot sign and records nothing here");
    // CLI boundary copy (line 53): answering happens through the CLI.
    expect(compacted).toContain("Answer with the CLI until the web can (Q5)");
    expect(compacted).toContain("fleet-v2 questions sync");
    expect(compacted).toContain("recorded advice: it grants nothing");
    // Cost bound: O(source bytes) substring checks on one fixed file.
  });

  it("pins questions-client read-only description and immediate Select and Switch handlers", () => {
    // PageHeader read-only description (lines 100-104).
    expect(clientSource).toContain(
      "Read-only: nothing here answers, approves or grants anything",
    );
    expect(clientSource).toContain(
      "A one-way question is answered only by the owner's signed decision",
    );
    // The Select opening tag (lines 110-116) keeps its immediate onChange.
    const selectAt = clientSource.indexOf("<Select");
    expect(selectAt).toBeGreaterThan(-1);
    const selectTag = extractOpeningTag(clientSource, selectAt);
    expect(selectTag).not.toBeNull();
    expect(selectTag).toContain("onChange=");
    expect(selectTag).toContain("setStateFilter");
    // Both Switch controls (lines 123-132) keep immediate onChange.
    const switchPositions: number[] = [];
    let from = 0;
    for (;;) {
      const at = clientSource.indexOf("<Switch", from);
      if (at === -1) {
        break;
      }
      from = at + "<Switch".length;
      switchPositions.push(at);
    }
    expect(switchPositions).toHaveLength(2);
    for (const at of switchPositions) {
      const switchTag = extractOpeningTag(clientSource, at);
      expect(switchTag).not.toBeNull();
      expect(switchTag).toContain("onChange=");
      expect(switchTag).not.toContain("onConfirm=");
    }
    // Cost bound: O(source bytes) scans on one fixed file.
  });
});
