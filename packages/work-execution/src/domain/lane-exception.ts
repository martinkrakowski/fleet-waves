// Domain (pure): the repository-exception rule model's never-exceptable floor,
// the exception-path validator and the rule-row parser. An exception is exactly
// one reviewed allow row (`!<pattern>\t0\t1`) in `scripts/lane-diff-check.protected`
// (the syntax Part 1 of PR #2157 introduced); no scope, expiry, installation
// entry or owner model exists. Nothing here reads a file or a clock.

import { PROTECTED_PATH_RULES } from "./lane-diff-check.js";
import type { LaneDiffProtectedRule } from "./lane-diff-check.js";

// ---------------------------------------------------------------------------
// The hard floor
// ---------------------------------------------------------------------------

/**
 * The same kind classification `lane-diff-check.ts` uses to compile a rule into
 * a matcher: a trailing "/" is a directory, a trailing "*" is a name prefix,
 * anything else is the exact file name (which may contain "/").
 */
type FloorRuleKind = "dir" | "prefix" | "file";

function floorRuleKind(pattern: string): FloorRuleKind {
  if (pattern.endsWith("/")) return "dir";
  if (pattern.endsWith("*")) return "prefix";
  return "file";
}

/** The rule body with its kind marker ("/" or "*") removed. */
function floorRuleBody(rule: LaneDiffProtectedRule): string {
  const kind = floorRuleKind(rule.pattern);
  return kind === "dir" || kind === "prefix"
    ? rule.pattern.slice(0, -1)
    : rule.pattern;
}

/** Lower-cases ASCII A-Z only, as `grep -i` does in the C locale. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/**
 * Compiles one protected rule into the floor's matcher, exactly mirroring the
 * construction at `lane-diff-check.ts` (the `PROTECTED_MATCHERS` table): dir
 * rows anchor a whole segment, prefix rows have no trailing anchor, file rows
 * anchor `$`; `anyDepth` rows match at any depth, others at the repository root;
 * source and path are both ASCII-lowercased. The allow rows and the
 * `node_modules` / build-tree exemptions are deliberately NOT applied here: the
 * floor is at least as wide as the checker.
 */
function floorRegexOf(rule: LaneDiffProtectedRule): RegExp {
  const body = floorRuleBody(rule);
  const any = `(^|/)${body}`;
  const root = `^${body}`;
  let source: string;
  switch (floorRuleKind(rule.pattern)) {
    case "dir":
      source = `${rule.anyDepth ? any : root}(/|$)`;
      break;
    case "prefix":
      source = rule.anyDepth ? any : root;
      break;
    default:
      source = `${rule.anyDepth ? any : root}$`;
      break;
  }
  return new RegExp(asciiLower(source));
}

/**
 * The floor's compiled table: every row of `PROTECTED_PATH_RULES` EXCEPT the
 * single `scripts/` row (that row is replaced by the narrower, explicit
 * `scripts/` floor below, so a lane can never exempt the whole `scripts/` tree).
 * Compiled directly from the exported table — never through
 * `isFixedProtectedPath`, which after #2157 consults the allow rows and the
 * `node_modules` / build-tree exemptions and would report
 * `scripts/check-turbo-env.mjs` as not protected (right for the checker, wrong
 * for a floor the allow rows must not lift).
 */
const FLOOR_TABLE_REGEXES: readonly RegExp[] = PROTECTED_PATH_RULES.filter(
  (rule) => rule.pattern !== "scripts/",
).map((rule) => floorRegexOf(rule));

/**
 * Under `scripts/`, the floor is exactly these three, case-insensitively: the
 * checker shell (`scripts/lane-diff-check.sh`), its rule table
 * (`scripts/lane-diff-check.protected`) and the whole `scripts/bin/` tree.
 */
const SCRIPTS_FLOOR_REGEXES: readonly RegExp[] = [
  /^scripts\/lane-diff-check\.sh$/,
  /^scripts\/lane-diff-check\.protected$/,
  /^scripts\/bin(\/|$)/,
];

/** `AGENTS.md` and `CLAUDE.md` at any depth, case-insensitively. */
const AGENT_MD_FLOOR_REGEX = /(^|\/)(agents\.md|claude\.md)$/;

/** Any path under a `node_modules` segment. */
const NODE_MODULES_FLOOR_REGEX = /(^|\/)node_modules\//;

/** The trailing file name (basename) of a path, `""` for an empty path. */
function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

/**
 * True for a credential-shaped file name (already ASCII-lowercased): a name
 * starting `.env`, ending `.pem`, `.key`, `.p12`, `.pfx` or `.kdbx`, starting
 * `id_rsa` or `id_ed25519`, or containing `credential`, `secret` or `token`.
 * Name-only: no value is ever read.
 */
function credentialNameIsFloor(basename: string): boolean {
  return (
    basename.startsWith(".env") ||
    basename.endsWith(".pem") ||
    basename.endsWith(".key") ||
    basename.endsWith(".p12") ||
    basename.endsWith(".pfx") ||
    basename.endsWith(".kdbx") ||
    basename.startsWith("id_rsa") ||
    basename.startsWith("id_ed25519") ||
    basename.includes("credential") ||
    basename.includes("secret") ||
    basename.includes("token")
  );
}

/**
 * True when `path` is on the never-exceptable floor. The floor is a constant in
 * this file that no parameter, environment or policy can extend or shrink: the
 * protected table (minus `scripts/`), the explicit `scripts/` floor, the agent
 * instruction files, any `node_modules/` path and credential-shaped names. A
 * non-string is never a floor path.
 */
export function isHardFloorPath(path: unknown): boolean {
  if (typeof path !== "string") return false;
  const lower = asciiLower(path);
  if (FLOOR_TABLE_REGEXES.some((regex) => regex.test(lower))) return true;
  if (SCRIPTS_FLOOR_REGEXES.some((regex) => regex.test(lower))) return true;
  if (AGENT_MD_FLOOR_REGEX.test(lower)) return true;
  if (NODE_MODULES_FLOOR_REGEX.test(lower)) return true;
  if (credentialNameIsFloor(basenameOf(lower))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The exception-path validator
// ---------------------------------------------------------------------------

export type ExceptionPathValidation =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: ExceptionPathRefusal };

export type ExceptionPathRefusal = "path-invalid" | "path-hard-floor";

/** The one path alphabet: letters, digits, `_`, `.`, `/`, `-`. */
const EXCEPTION_PATH_ALPHABET = /^[A-Za-z0-9_./-]+$/;

/** The longest exception path accepted (a hard cost bound). */
const EXCEPTION_PATH_MAX_LENGTH = 512;

/**
 * Validates one candidate exception path. Returns `{ ok: true, path }` for an
 * exact, non-floor, relative path, or a typed refusal:
 * - `path-invalid` for a non-string, an empty or over-long path, any character
 *   outside `[A-Za-z0-9_./-]` (covers control characters, NUL, backslash,
 *   `* ? [ ] { } !`, spaces, a drive or scheme colon and every non-ASCII
 *   character), a leading or trailing slash, an empty segment (`//`) or a `.` /
 *   `..` segment;
 * - `path-hard-floor` when the path is on the never-exceptable floor.
 *
 * The allow-row alphabet of #2157 (letters, digits, `_`, `-`, `/`, and an
 * escaped dot) is the same alphabet with the dot escaped, so every valid
 * exception path can be written as an allow row.
 */
export function validateExceptionPath(path: unknown): ExceptionPathValidation {
  if (typeof path !== "string") return { ok: false, reason: "path-invalid" };
  if (path.length === 0 || path.length > EXCEPTION_PATH_MAX_LENGTH) {
    return { ok: false, reason: "path-invalid" };
  }
  if (!EXCEPTION_PATH_ALPHABET.test(path)) {
    return { ok: false, reason: "path-invalid" };
  }
  if (path.startsWith("/") || path.endsWith("/")) {
    return { ok: false, reason: "path-invalid" };
  }
  if (path.includes("//")) return { ok: false, reason: "path-invalid" };
  if (path.split("/").some((segment) => segment === "." || segment === "..")) {
    return { ok: false, reason: "path-invalid" };
  }
  if (isHardFloorPath(path)) return { ok: false, reason: "path-hard-floor" };
  return { ok: true, path };
}

// ---------------------------------------------------------------------------
// The rule-row parser
// ---------------------------------------------------------------------------

/** One exception row of the rule file, as an immutable value. */
export interface RepositoryException {
  readonly path: string;
  /** The 0-based index of the row within the file. */
  readonly rowIndex: number;
  readonly label: string;
  /** True when the row names a path on the hard floor (never an allowed exception). */
  readonly floorViolation?: true;
}

export type RepositoryExceptions =
  | { readonly ok: true; readonly exceptions: readonly RepositoryException[] }
  | { readonly ok: false; readonly reason: "rule-file-malformed" };

/** The hard bounds of one rule file, checked before any row is read. */
const RULE_FILE_MAX_BYTES = 262_144;
const RULE_FILE_MAX_ROWS = 4096;

/** The allow-row alphabet of #2157: letters, digits, `_`, `-`, `/`, and an escaped dot. */
const EXCEPTION_BODY_ALPHABET = /^(?:[A-Za-z0-9_/-]|\\\.)+$/;

const RULE_FILE_MALFORMED: RepositoryExceptions = {
  ok: false,
  reason: "rule-file-malformed",
};

/** The UTF-8 byte length of a string, for the rule-file size bound. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Parses the text of `scripts/lane-diff-check.protected` into its exception rows.
 * Returns `{ ok: true, exceptions }` (one `{ path, rowIndex, label }` per allow
 * row, `label` being `exception:<path>`, the `path` being the row's pattern
 * after the `!` with each `\.` turned back into `.`) or
 * `{ ok: false, reason: "rule-file-malformed" }`.
 *
 * Malformed is: not text, a NUL byte, over 262_144 bytes, over 4096 rows, a
 * row that is not the `pattern<TAB>anyDepth<TAB>caseInsensitive` shape, or an
 * allow row whose second field is not exactly `0` or whose third field is not
 * exactly `1`, a character outside the allow-row alphabet (a backslash only as
 * an escaped dot), or a trailing `/`. A file with no exception rows is `{ ok: true, exceptions: [] }`.
 * An exception row that names a floor path is still listed, with
 * `floorViolation: true`, and is never an allowed exception. Cost is one pass,
 * O(rows), capped at 4096 rows.
 */
export function parseRepositoryExceptions(ruleFileText: unknown): RepositoryExceptions {
  if (typeof ruleFileText !== "string") return RULE_FILE_MALFORMED;
  if (utf8ByteLength(ruleFileText) > RULE_FILE_MAX_BYTES) return RULE_FILE_MALFORMED;
  if (ruleFileText.includes("\u0000")) return RULE_FILE_MALFORMED;

  const rows = ruleFileText.split("\n");
  // A trailing newline yields one final empty element, which is not a row.
  if (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
  if (rows.length > RULE_FILE_MAX_ROWS) return RULE_FILE_MALFORMED;

  const exceptions: RepositoryException[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const line = rows[rowIndex];
    if (line === "" || line.startsWith("#")) continue;

    const fields = line.split("\t");
    if (fields.length !== 3) return RULE_FILE_MALFORMED;
    const [pattern, anyDepth, caseInsensitive] = fields as [string, string, string];
    if (
      (anyDepth !== "0" && anyDepth !== "1") ||
      (caseInsensitive !== "0" && caseInsensitive !== "1")
    ) {
      return RULE_FILE_MALFORMED;
    }

    if (!pattern.startsWith("!")) continue;

    const body = pattern.slice(1);
    // The exception syntax is exactly `!<pattern><TAB>0<TAB>1`: not any-depth, case-insensitive.
    if (anyDepth !== "0" || caseInsensitive !== "1") return RULE_FILE_MALFORMED;
    if (!EXCEPTION_BODY_ALPHABET.test(body)) return RULE_FILE_MALFORMED;
    if (body.endsWith("/")) return RULE_FILE_MALFORMED;

    const path = body.replace(/\\\./g, ".");
    const base = { path, rowIndex, label: `exception:${path}` };
    exceptions.push(
      isHardFloorPath(path) ? { ...base, floorViolation: true } : base,
    );
  }

  return { ok: true, exceptions };
}