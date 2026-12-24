// Domain (pure): the lane diff check. This is the TypeScript twin of
// `scripts/lane-diff-check.sh` (S2); both must reach the same verdict on the
// same inputs. It answers three questions about one worktree's change set and
// never reports a matched secret value — findings carry path, line and rule
// name only.

import {
  readPlainRecord,
  snapshotPlainData,
  type IsProxy,
  type PlainRecordSchema,
} from "@fleet/shared";

/**
 * Status of one changed path. Non-deleted paths carry their whole scanned
 * content (worktree and index) as `addedLines`; `deleted` files carry none
 * and pass when under a prefix.
 */
export type LaneDiffFileStatus = "added" | "modified" | "deleted" | "untracked";

export interface LaneDiffChangedPath {
  readonly path: string;
  readonly status: LaneDiffFileStatus;
  /** 1-based line numbers with the scanned text (whole content), for non-deleted paths. */
  readonly addedLines?: readonly {
    readonly line: number;
    readonly text: string;
  }[];
  /**
   * The base version's lines of the same path (split the same way as the
   * scanned content), when the adapter could read a plain base blob free of
   * NUL bytes on both sides. `null` or absent means unknown: the base-line
   * allowance excuses nothing (fail closed).
   */
  readonly baseLines?: readonly string[] | null;
  /** True when the worktree path is a symbolic link (a finding in itself). */
  readonly isSymlink?: boolean;
}

/** One secret shape to scan added lines against, with its reporting rule name. */
export interface LaneDiffSecretPattern {
  readonly name: string;
  readonly regex: RegExp;
}

export interface CheckLaneDiffInput {
  readonly changedPaths: readonly LaneDiffChangedPath[];
  /**
   * The frozen brief's allowed path prefixes. Every changed path must fall
   * under one; an absent or empty list refuses every path (fail closed), so
   * an old brief without the field can never pass the edit-only check.
   */
  readonly allowedPathPrefixes: readonly string[];
  /**
   * The frozen brief's owned paths (a narrower scope than the allowed read
   * prefixes). Omitted (`undefined`) leaves the rule inactive for legacy
   * callers; present, every changed path must fall under one of them, equal
   * an `expectedArtifacts` entry, or be a generated barrel that belongs to
   * one. A `null`, non-array, or malformed list refuses every changed path.
   */
  readonly ownedPaths?: readonly string[];
  /** Exact paths the brief expects the lane to produce; they pass the owned rule. */
  readonly expectedArtifacts?: readonly string[];
  /** Policy additions to the fixed protected list. */
  readonly policyProtectedPaths?: readonly string[];
  /**
   * Secret shapes to scan with. Required and never empty: an empty list is
   * a refusal (`secret-patterns-missing`), never a silent pass — the check
   * must not report clean when it could not scan.
   */
  readonly secretPatterns: readonly LaneDiffSecretPattern[];
  /**
   * The repository's own git config key names that match a helper shape,
   * already masked (subsection replaced) and lowercased by the adapter. Each
   * distinct key is one `git-config-helper:<key>` finding on `.git/config`;
   * no config value is ever read or carried.
   */
  readonly helperConfigKeys?: readonly string[];
  /**
   * The trusted Proxy detector used by the one boundary decode. Omitted, the
   * decode still never throws: every value whose reflection misbehaves is a
   * typed refusal either way.
   */
  readonly isProxy?: IsProxy;
}

export interface LaneDiffFinding {
  readonly path: string;
  readonly line?: number;
  readonly rule: string;
}

export interface LaneDiffVerdict {
  readonly ok: boolean;
  readonly findings: readonly LaneDiffFinding[];
}

/**
 * One protected-path rule. `pattern` is an ERE fragment shared with
 * `scripts/lane-diff-check.protected`: a trailing "/" is a directory rule, a
 * trailing "*" is a name-prefix rule, anything else is the exact file name
 * (it may contain "/"). `anyDepth` matches at any depth (repository root only
 * otherwise); `caseInsensitive` folds case (every rule is case-insensitive:
 * macOS volumes are case-insensitive). Only `package.json` is exempted under a
 * `node_modules/` directory (dependency manifests); every other rule still
 * applies under `node_modules/`, so `node_modules/AGENTS.md`,
 * `node_modules/x/.yarnrc` and `.agents/node_modules/x` stay protected.
 */
export interface LaneDiffProtectedRule {
  readonly pattern: string;
  readonly anyDepth: boolean;
  readonly caseInsensitive: boolean;
}

/**
 * The single protected-path table, mirrored from `scripts/lane-diff-check.protected`
 * (S2); the parity test asserts the two produce the same verdict on a shared
 * fixture list. Keep them in lockstep.
 */
export const PROTECTED_PATH_RULES: readonly LaneDiffProtectedRule[] = [
  // Repository-root directories.
  { pattern: "\\.git/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.github/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.gemini/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.agents/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.agy/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.lane/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.architecture/", anyDepth: false, caseInsensitive: true },
  { pattern: "bin/", anyDepth: false, caseInsensitive: true },
  { pattern: "scripts/", anyDepth: false, caseInsensitive: true },
  { pattern: "deploy/", anyDepth: false, caseInsensitive: true },
  { pattern: "installation/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.yarn/plugins/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.yarn/releases/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.yarn/patches/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.husky/", anyDepth: false, caseInsensitive: true },
  // Directories at any depth (agent and editor tool trees).
  { pattern: "\\.claude/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.opencode/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.cursor/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.vscode/", anyDepth: true, caseInsensitive: true },
  // Repository-root files.
  { pattern: "Dockerfile", anyDepth: false, caseInsensitive: true },
  { pattern: "Makefile", anyDepth: false, caseInsensitive: true },
  { pattern: "makefile", anyDepth: false, caseInsensitive: true },
  { pattern: "GNUmakefile", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.envrc", anyDepth: false, caseInsensitive: true },
  // Repository-root name prefixes.
  { pattern: "\\.pnp\\.*", anyDepth: false, caseInsensitive: true },
  // Files at any depth (package managers, lockfiles, git plumbing).
  { pattern: "package\\.json", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.yarnrc", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.yarnrc\\.yml", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.npmrc", anyDepth: true, caseInsensitive: true },
  { pattern: "yarn\\.lock", anyDepth: true, caseInsensitive: true },
  { pattern: "package-lock\\.json", anyDepth: true, caseInsensitive: true },
  { pattern: "pnpm-lock\\.yaml", anyDepth: true, caseInsensitive: true },
  // Agent instruction and tool files at any depth, case-insensitively.
  { pattern: "CLAUDE\\.md", anyDepth: true, caseInsensitive: true },
  { pattern: "CLAUDE\\.local\\.md", anyDepth: true, caseInsensitive: true },
  { pattern: "AGENTS\\.md", anyDepth: true, caseInsensitive: true },
  { pattern: "GEMINI\\.md", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.mcp\\.json", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.cursorrules", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.windsurfrules", anyDepth: true, caseInsensitive: true },
  {
    pattern: "\\.github/copilot-instructions\\.md",
    anyDepth: true,
    caseInsensitive: true,
  },
  { pattern: "\\.gitattributes", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.gitmodules", anyDepth: true, caseInsensitive: true },
  // Name prefixes at any depth.
  { pattern: "opencode\\.json*", anyDepth: true, caseInsensitive: true },
  // Host-tool loaders added after Fable's review of #149.
  { pattern: "\\.devcontainer/", anyDepth: true, caseInsensitive: true },
  { pattern: "mise\\.toml", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.mise\\.toml", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.mise/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.tool-versions", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.windsurf/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.clinerules*", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.roo/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.aider\\.conf\\.yml", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.idea/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.zed/", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.dir-locals\\.el", anyDepth: true, caseInsensitive: true },
  { pattern: "\\.yarn/sdks/", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.claude-plugin/", anyDepth: true, caseInsensitive: true },
  { pattern: "pnpm-workspace\\.yaml", anyDepth: false, caseInsensitive: true },
  { pattern: "\\.pnpmfile\\.cjs", anyDepth: true, caseInsensitive: true },
  // Turbo task configuration (lane speed plan D27/D29): cache inputs and env declarations.
  { pattern: String.raw`turbo\.json`, anyDepth: true, caseInsensitive: true },
  // Toolchain configuration at any depth; exempt under dependency and build trees.
  { pattern: String.raw`vitest\.config\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`vitest\.workspace\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`vitest\.timeout\.ts`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`vitest\.workers\.ts`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`vitest\.global-tmp\.ts`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`eslint\.config\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`\.eslintrc*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`tsconfig[^/]*\.json`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`\.env*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`\.nvmrc`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`\.node-version`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`lefthook\.yml`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`jest\.config\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`playwright\.config\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`vite\.config\.*`, anyDepth: true, caseInsensitive: true },
  { pattern: String.raw`\.architecture/layout\.yaml`, anyDepth: true, caseInsensitive: true },
];

/**
 * Allow rows of `scripts/lane-diff-check.protected` (rows starting with "!"): each names one
 * exact file that no protected rule reports. `pattern` is the ERE fragment without the "!".
 */
export const PROTECTED_ALLOW_RULES: readonly LaneDiffProtectedRule[] = [
  { pattern: String.raw`scripts/check-turbo-env\.mjs`, anyDepth: false, caseInsensitive: true },
];

/**
 * An allow row names one exact repository-root file: letters, digits, "_", "-", "/" and an
 * escaped dot only (no other regex metacharacter), never a directory or prefix, never any-depth.
 * `scripts/lane-diff-check.sh` applies the same test to every "!" row.
 */
export function isValidProtectedAllowRule(rule: LaneDiffProtectedRule): boolean {
  return !rule.anyDepth && /^(?:[A-Za-z0-9_/-]|\\\.)+$/.test(rule.pattern) && !rule.pattern.endsWith("/");
}

for (const rule of PROTECTED_ALLOW_RULES) {
  if (!isValidProtectedAllowRule(rule)) {
    throw new Error("lane-diff-check: malformed allow rule");
  }
}

const ALLOW_REGEXES: readonly RegExp[] = PROTECTED_ALLOW_RULES.map(
  (rule) =>
    new RegExp(asciiLower(`${rule.anyDepth ? "(^|/)" : "^"}${rule.pattern}$`)),
);

/** The toolchain rules that never apply under a dependency or build-output tree. */
export const BUILD_EXEMPT_PATTERNS: ReadonlySet<string> = new Set([
  String.raw`vitest\.config\.*`,
  String.raw`vitest\.workspace\.*`,
  String.raw`vitest\.timeout\.ts`,
  String.raw`vitest\.workers\.ts`,
  String.raw`vitest\.global-tmp\.ts`,
  String.raw`eslint\.config\.*`,
  String.raw`\.eslintrc*`,
  String.raw`tsconfig[^/]*\.json`,
  String.raw`\.env*`,
  String.raw`\.nvmrc`,
  String.raw`\.node-version`,
  String.raw`lefthook\.yml`,
  String.raw`jest\.config\.*`,
  String.raw`playwright\.config\.*`,
  String.raw`vite\.config\.*`,
  String.raw`\.architecture/layout\.yaml`,
]);

/** The dependency and build-output trees under which the toolchain rules do not apply. */
export const BUILD_EXEMPT_TREES: readonly string[] = [
  "node_modules",
  "dist",
  ".next",
  ".nitro",
  ".turbo",
  ".output",
  "coverage",
];

const BUILD_TREE_REGEX = new RegExp(
  `(^|/)(${BUILD_EXEMPT_TREES.map((tree) => tree.replaceAll(".", "\\.")).join("|")})/`,
);

type LaneDiffProtectedRuleKind ="dir" | "prefix" | "file";

function ruleKind(pattern: string): LaneDiffProtectedRuleKind {
  if (pattern.endsWith("/")) return "dir";
  if (pattern.endsWith("*")) return "prefix";
  return "file";
}

function ruleBody(rule: LaneDiffProtectedRule): string {
  const kind = ruleKind(rule.pattern);
  return kind === "dir" || kind === "prefix"
    ? rule.pattern.slice(0, -1)
    : rule.pattern;
}

/** The rule's plain name (ERE escapes removed), for path-segment comparison. */
function ruleName(rule: LaneDiffProtectedRule): string {
  return ruleBody(rule).replaceAll("\\.", ".");
}

interface ProtectedRuleMatcher {
  readonly rule: LaneDiffProtectedRule;
  readonly regex: RegExp;
}

/** Precompiled matchers, mirroring the shell's case-insensitive grep groups. */
const PROTECTED_MATCHERS: readonly ProtectedRuleMatcher[] =
  PROTECTED_PATH_RULES.map((rule) => {
    const body = ruleBody(rule);
    const any = `(^|/)${body}`;
    const root = `^${body}`;
    let source: string;
    switch (ruleKind(rule.pattern)) {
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
    // ASCII-only case folding, the same as the shell's `grep -i` under LC_ALL=C (Grok re-review
    // of L1b): the `i` flag would also fold non-ASCII letters (U+017F matches "s"), so the two
    // gates would disagree. The source and the path are both ASCII-lowercased instead.
    return { rule, regex: new RegExp(asciiLower(source)) };
  });

/** Lower-cases ASCII A-Z only, as `grep -i` does in the C locale. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** True when some ancestor directory of the path is named `node_modules`. */
function isUnderNodeModules(path: string): boolean {
  return /(^|\/)node_modules\//.test(asciiLower(path));
}

/** True when some ancestor directory is a dependency or build-output tree. */
function isUnderBuildTree(path: string): boolean {
  return BUILD_TREE_REGEX.test(asciiLower(path));
}

/**
 * Every rule that protects `path` (`package.json` is exempted under `node_modules/`; the
 * toolchain rules are exempted under dependency and build-output trees).
 */
function protectingMatchers(path: string): readonly ProtectedRuleMatcher[] {
  if (ALLOW_REGEXES.some((regex) => regex.test(asciiLower(path)))) return [];
  return PROTECTED_MATCHERS.filter(({ rule, regex }) => {
    if (!regex.test(asciiLower(path))) return false;
    if (rule.pattern === "package\\.json" && isUnderNodeModules(path)) {
      return false;
    }
    if (BUILD_EXEMPT_PATTERNS.has(rule.pattern) && isUnderBuildTree(path)) {
      return false;
    }
    return true;
  });
}

/**
 * The fixed protected rule, matching the table in
 * `scripts/lane-diff-check.protected`. Exported for the parity test.
 */
export function isFixedProtectedPath(path: string): boolean {
  return protectingMatchers(path).length > 0;
}

/** Strip trailing slashes so a prefix compares as a path segment. */
function normalizePrefix(prefix: string): string {
  let normalized = prefix.trim();
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** True when `path` is `prefix` itself or lives under it. */
export function pathUnderPrefix(path: string, prefix: string): boolean {
  const p = normalizePrefix(prefix);
  if (p === "") return false;
  return path === p || path.startsWith(`${p}/`);
}

const BARREL_MARKER = "// @generated by @hexagen/sync";
const BARREL_EXPORT_LINE = /^export \* from "\.\/([A-Za-z0-9._/-]+)\.js";$/;
const BARREL_BLANK_LINE = /^\s*$/;
const BARREL_FORBIDDEN_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
const BARREL_STATUSES: readonly string[] = ["added", "modified", "untracked"];
/** The default detector of `checkLaneDiff`; the decode still refuses an accessor or a throwing reflection. */
const NO_PROXY_DETECTOR: IsProxy = () => false;
/**
 * Bounds for the one boundary decode of an untrusted changed-path record.
 * Generous enough that any real diff (whole scanned content) fits: a file of
 * 100k lines or a 1 MiB line is decoded, everything hostile is refused.
 */
const LANE_DIFF_SNAPSHOT_LIMITS = {
  maxDepth: 8,
  maxKeys: 16,
  maxArrayLength: 100_000,
  maxNodes: 1_000_000,
  maxStringLength: 1_048_576,
};

function isBarrelBodyLine(text: string): boolean {
  if (BARREL_BLANK_LINE.test(text)) return true;
  const match = BARREL_EXPORT_LINE.exec(text);
  if (match === null) return false;
  const specifier = match[1] as string;
  return !specifier.includes("//") && !specifier.split("/").includes("..");
}

function hasForbiddenKey(record: object): boolean {
  return BARREL_FORBIDDEN_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

/** Upper bounds of a decoded barrel record; a real barrel is a few dozen short lines. */
const BARREL_MAX_LINES = 100_000;
const BARREL_MAX_TEXT = 1_048_576;
const BARREL_RECORD_SCHEMA: PlainRecordSchema = {
  path: { kind: "string", maxLength: BARREL_MAX_TEXT },
  status: { kind: "literal", values: BARREL_STATUSES },
  isSymlink: { kind: "boolean", optional: true },
  addedLines: {
    kind: "array",
    maxLength: BARREL_MAX_LINES,
    items: {
      kind: "record",
      schema: {
        line: { kind: "integer", min: 0 },
        text: { kind: "string", maxLength: BARREL_MAX_TEXT },
      },
    },
  },
};

/**
 * Structural barrel check. The record is read once through the shared
 * own-data reader (own data properties only, no getter run, dense arrays
 * only, bounded); the pollution-key check and the content check use that
 * decoded copy. May throw only when the key check meets a hostile Proxy,
 * which the caller turns into `false`.
 */
function isGeneratedBarrelRecord(changed: unknown): boolean {
  if (typeof changed !== "object" || changed === null || hasForbiddenKey(changed)) return false;
  const read = readPlainRecord(changed, BARREL_RECORD_SCHEMA);
  if (!read.ok) return false;
  const record = read.value as {
    readonly path: string;
    readonly status: string;
    readonly isSymlink?: boolean;
    readonly addedLines: readonly { readonly text: string }[];
  };
  if (record.path.split("/").pop() !== "index.ts") return false;
  if (record.isSymlink === true) return false;
  const lines = record.addedLines;
  if (lines.length < 1) return false;
  // The original items are checked for pollution keys only after the decode
  // proved the array dense, bounded and made of plain records.
  const original = (changed as { readonly addedLines: readonly object[] }).addedLines;
  for (let index = 0; index < lines.length; index += 1) {
    const text = (lines[index] as { readonly text: string }).text;
    if (hasForbiddenKey(original[index] as object)) return false;
    if (index === 0 ? text !== BARREL_MARKER : !isBarrelBodyLine(text)) return false;
  }
  return true;
}

/**
 * True when `changed` is a hexagen-generated barrel: an `index.ts` that is
 * added, modified or untracked, is not a symlink, and whose whole content is
 * the `// @generated by @hexagen/sync` marker on line 1 followed only by blank
 * lines and `export * from "./<path>.js";` lines. Every failure is `false`,
 * never a throw.
 *
 * Every read is an own data property read through its descriptor, so an own
 * accessor is refused without being invoked. A Proxy is read through its
 * traps like any object (a transparent one reads as the record it wraps; no
 * trap immunity is claimed), and a trap that throws is `false`. A null,
 * undefined or non-object input, a non-plain object, a non-array
 * `addedLines`, a hole, a wrong-typed field, and an own `__proto__`,
 * `constructor` or `prototype` key (on the record or on any line item) are
 * all `false`. Cost is O(N) in the line count.
 */
export function isGeneratedBarrel(changed: LaneDiffChangedPath): boolean {
  try {
    return isGeneratedBarrelRecord(changed);
  } catch {
    return false;
  }
}

/** The directory part of a path, `""` for a root-level name. */
function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * True when a generated barrel sits in the directory that holds a prefix (one
 * level above a file or directory prefix) or inside a prefix directory.
 */
function barrelBelongsToPrefix(barrelPath: string, prefixes: readonly string[]): boolean {
  const barrelDir = dirnameOf(barrelPath);
  return prefixes.some((prefix) => {
    const p = normalizePrefix(prefix);
    if (p === "" || p.startsWith("/")) return false;
    return dirnameOf(p) === barrelDir || barrelDir === p || barrelDir.startsWith(`${p}/`);
  });
}

/**
 * True when a protected path is explicitly allowed by a prefix. A lockfile
 * is exempt only when a prefix names it exactly; a protected directory's
 * contents are exempt only when a prefix names that directory itself
 * (`.github`, `.lane`, …). A prefixes list that never mentions them keeps
 * them protected — a broad prefix like `packages/x` never lifts the rule.
 * A protected file (lockfile, `package.json`, `.gitattributes`,
 * `.gitmodules`, or nested agent config) inside a lifted directory stays
 * protected unless a prefix names it exactly: lifting `scripts` does not
 * lift `scripts/package.json` or `scripts/.claude/settings.json`.
 */
function prefixExplicitlyAllowsProtected(
  path: string,
  prefixes: readonly string[],
): boolean {
  const top = path.split("/")[0];
  return prefixes.some((prefix) => {
    const normalized = normalizePrefix(prefix);
    if (normalized === path) return true;
    if (normalized !== top) return false;
    const matchers = protectingMatchers(path);
    if (matchers.length === 0) return false;
    return matchers.every(
      ({ rule }) =>
        ruleKind(rule.pattern) === "dir" && ruleName(rule) === top,
    );
  });
}

/**
 * Published documentation example values that match a secret shape but are
 * not credentials: the access key id from the AWS documentation. Only this
 * exact 20-character token, standing alone (not inside a longer run of key
 * characters), is blanked before scanning. Any other value of the same shape
 * still matches. The shell twin carries the same exemption.
 */
const DOCUMENTED_EXAMPLE_VALUES: readonly RegExp[] = [
  /(?<![A-Za-z0-9_])AKIAIOSFODNN7EXAMPLE(?![A-Za-z0-9_])/g,
];

function withoutDocumentedExamples(text: string): string {
  let out = text;
  for (const example of DOCUMENTED_EXAMPLE_VALUES) out = out.replace(example, " ");
  return out;
}

/**
 * Scan the scanned content lines (whole file content for non-deleted
 * paths) for secret shapes and report every hit as
 * `secret-pattern:<name>` with its 1-based line. The matched text is never
 * part of a finding.
 *
 * Base-line allowance (KF-27): a hit is excused when the exact same line
 * text occurs in the base version of the same path (`baseLines`), at most
 * as many times as it occurs there. Hits are consumed in ascending line
 * order and one base occurrence is decremented per excused line, so a
 * duplicated fixture line beyond the base count still fails. A line hit by
 * two patterns is excused or not as one line. `baseLines` null or absent
 * (no base blob, a read failure, a NUL byte on either side) is unknown and
 * excuses nothing.
 */
function secretFindings(
  changed: LaneDiffChangedPath,
  patterns: readonly LaneDiffSecretPattern[],
): LaneDiffFinding[] {
  const findings: LaneDiffFinding[] = [];
  // Copy each pattern once without the `g`/`y` flags: a supplied regex
  // carrying `g` keeps `lastIndex` across `.test()` calls and would silently
  // skip lines, and `y` anchors at lastIndex. Without them `.test()` keeps
  // no state, so one copy serves every line.
  const matchers = patterns.map((pattern) => ({
    name: pattern.name,
    matcher: new RegExp(
      pattern.regex.source,
      pattern.regex.flags.replace(/[gy]/g, ""),
    ),
  }));
  // Base occurrences by exact line text; only built when the base is known.
  const baseCounts = new Map<string, number>();
  if (changed.baseLines) {
    for (const text of changed.baseLines) {
      baseCounts.set(text, (baseCounts.get(text) ?? 0) + 1);
    }
  }
  // Hits are consumed in ascending line order.
  const lines = [...(changed.addedLines ?? [])].sort(
    (a, b) => a.line - b.line,
  );
  for (const added of lines) {
    // The example-key exemption applies to the aws-access-key rule only; every
    // other rule scans the unmodified line.
    const scanned = withoutDocumentedExamples(added.text);
    const matched = matchers.filter(({ name, matcher }) =>
      matcher.test(name === "aws-access-key" ? scanned : added.text),
    );
    if (matched.length === 0) continue;
    const remaining = baseCounts.get(added.text) ?? 0;
    if (remaining > 0) {
      // The base already had this exact line: one base occurrence is
      // consumed and the whole line is excused, for every pattern.
      baseCounts.set(added.text, remaining - 1);
      continue;
    }
    for (const { name } of matched) {
      findings.push({
        path: changed.path,
        line: added.line,
        rule: `secret-pattern:${name}`,
      });
    }
  }
  return findings;
}

/** A plain record read: `null` for anything that is not a non-array object. */
function plainRecordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * The label of a finding for a record that failed validation: the `path` of
 * an already-decoded snapshot when it is a string, otherwise `""`. A record
 * whose snapshot was refused is never read again, so no getter or trap of the
 * original runs after the one boundary decode.
 */
function findingPathOf(decoded: unknown): string {
  const path = plainRecordOf(decoded)?.["path"];
  return typeof path === "string" ? path : "";
}

const LANE_DIFF_STATUSES: readonly string[] = ["added", "modified", "deleted", "untracked"];

/**
 * A decoded changed-path record whose fields have the types the rules read.
 * `addedLines` is always a dense array of `{ line: number, text: string }`
 * when present, so the secret scan can never observe a hostile entry.
 */
interface ValidatedChangedPath {
  readonly path: string;
  readonly status: LaneDiffFileStatus;
  readonly addedLines: readonly { line: number; text: string }[] | undefined;
  readonly baseLines: readonly string[] | null | undefined;
  readonly isSymlink: unknown;
}

/**
 * Type-checks one decoded (snapshot) record. Every failure is `null`, so the
 * caller can refuse with a typed verdict instead of throwing on the rules.
 */
function validateChangedPath(value: unknown): ValidatedChangedPath | null {
  const record = plainRecordOf(value);
  if (record === null || hasForbiddenKey(record)) return null;
  const path = record["path"];
  if (typeof path !== "string") return null;
  const status = record["status"];
  if (typeof status !== "string" || !LANE_DIFF_STATUSES.includes(status)) return null;
  let addedLines: readonly { line: number; text: string }[] | undefined;
  const rawLines = record["addedLines"];
  if (rawLines !== undefined) {
    if (!Array.isArray(rawLines)) return null;
    for (const item of rawLines) {
      const entry = plainRecordOf(item);
      if (entry === null || hasForbiddenKey(entry)) return null;
      if (typeof entry["line"] !== "number" || typeof entry["text"] !== "string") return null;
    }
    addedLines = rawLines;
  }
  let baseLines: readonly string[] | null | undefined;
  const rawBase = record["baseLines"];
  if (rawBase !== null && rawBase !== undefined) {
    if (!Array.isArray(rawBase)) return null;
    for (const text of rawBase) {
      if (typeof text !== "string") return null;
    }
    baseLines = rawBase;
  } else {
    baseLines = rawBase;
  }
  return {
    path,
    status: status as LaneDiffFileStatus,
    addedLines,
    baseLines,
    isSymlink: record["isSymlink"],
  };
}

/** Entries the owned and expected lists may never carry: prototype-polluting names. */
const OWNED_LIST_FORBIDDEN_ENTRIES: readonly string[] = ["__proto__", "constructor", "prototype"];

/** The decoded owned and expected lists of one check. */
interface OwnedScopeLists {
  readonly ownedPaths: readonly string[];
  readonly expectedArtifacts: readonly string[];
}

/**
 * The owned scope of one check, decoded once: `null` when `ownedPaths` is
 * omitted (the rule is inactive), `"refused"` when either list is malformed
 * (every changed path is then refused), otherwise the decoded lists.
 */
type OwnedScope = OwnedScopeLists | "refused" | null;

/**
 * One owned or expected list as a dense array of non-empty strings, read once
 * through `snapshotPlainData`. Null for anything else: a non-array, a hole, an
 * accessor, a Proxy (with a detector), an over-long array, a non-string or
 * blank entry, or a prototype-polluting entry.
 */
function decodeOwnedList(value: unknown, isProxy: IsProxy): readonly string[] | null {
  const snap = snapshotPlainData(value, isProxy, LANE_DIFF_SNAPSHOT_LIMITS);
  if (!snap.ok || !Array.isArray(snap.value)) return null;
  const entries = snap.value as readonly unknown[];
  for (const entry of entries) {
    if (
      typeof entry !== "string" ||
      entry.trim() === "" ||
      OWNED_LIST_FORBIDDEN_ENTRIES.includes(entry)
    ) {
      return null;
    }
  }
  return entries as readonly string[];
}

/** Decodes the owned scope from the two raw input fields, each read once by the caller. */
function decodeOwnedScope(ownedPaths: unknown, expectedArtifacts: unknown, isProxy: IsProxy): OwnedScope {
  if (ownedPaths === undefined) return null;
  const owned = decodeOwnedList(ownedPaths, isProxy);
  const expected = expectedArtifacts === undefined ? [] : decodeOwnedList(expectedArtifacts, isProxy);
  if (owned === null || expected === null) return "refused";
  return { ownedPaths: owned, expectedArtifacts: expected };
}

/** The `packages/<pkg>` or `apps/<app>` root of a path, `null` when it has none or is unsafe. */
function packageRootOf(path: string): string | null {
  if (path === "" || path.startsWith("/")) return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) return null;
  return (segments[0] === "packages" || segments[0] === "apps") && segments.length >= 3
    ? `${segments[0]}/${segments[1]}`
    : null;
}

/** True when the basename of a path is a `.test.ts` or `.spec.ts` file (case-sensitive). */
function isColocatedTestPath(path: string): boolean {
  const base = path.slice(dirnameOf(path).length + 1);
  return base.endsWith(".test.ts") || base.endsWith(".spec.ts");
}

/**
 * A single `.ts` or `.tsx` file entry as its directory and stem. Null for a
 * directory, a glob, a non-TypeScript name, an empty stem or an unsafe path.
 */
function ownedSingleTsFile(entry: string): { dir: string; stem: string } | null {
  const trimmed = entry.trim();
  if (trimmed.endsWith("/") || /[*?[\]{}]/.test(trimmed)) return null;
  const extension = trimmed.endsWith(".tsx") ? ".tsx" : trimmed.endsWith(".ts") ? ".ts" : null;
  if (extension === null || packageRootOf(trimmed) === null) return null;
  const dir = dirnameOf(trimmed);
  const base = trimmed.slice(dir.length + 1);
  const stem = base.slice(0, base.length - extension.length);
  return stem === "" ? null : { dir, stem };
}

/**
 * True when a colocated test file belongs to an owned single `.ts`/`.tsx`
 * file: the sibling `<stem>.test.ts|.spec.ts`, or a depth-one
 * `<dir>/__tests__/<name>.test.ts|.spec.ts`, inside the same package and an
 * allowed prefix. Every other shape is `false`.
 */
function colocatedTestBelongsToOwned(
  changedPath: string,
  ownedPaths: readonly string[],
  allowedPrefixes: readonly string[],
): boolean {
  if (!isColocatedTestPath(changedPath)) return false;
  if (!allowedPrefixes.some((prefix) => pathUnderPrefix(changedPath, prefix))) return false;
  const changedPkg = packageRootOf(changedPath);
  if (changedPkg === null) return false;
  const changedDir = dirnameOf(changedPath);
  const changedBase = changedPath.slice(changedDir.length + 1);
  return ownedPaths.some((entry) => {
    const owned = ownedSingleTsFile(entry);
    if (owned === null || packageRootOf(entry.trim()) !== changedPkg) return false;
    if (changedDir === owned.dir) {
      return changedBase === `${owned.stem}.test.ts` || changedBase === `${owned.stem}.spec.ts`;
    }
    return changedDir === `${owned.dir}/__tests__`;
  });
}

/**
 * True when a valid changed path is owned: under an owned path, exactly an
 * expected artifact, a colocated test of an owned single file, or a generated
 * barrel that belongs to an owned path. `snapshotValue` is the frozen snapshot
 * the barrel check reads.
 */
function ownedByScope(
  scope: OwnedScopeLists,
  path: string,
  snapshotValue: unknown,
  allowedPrefixes: readonly string[],
): boolean {
  return (
    scope.ownedPaths.some((entry) => pathUnderPrefix(path, entry)) ||
    scope.expectedArtifacts.some((entry) => path === entry) ||
    colocatedTestBelongsToOwned(path, scope.ownedPaths, allowedPrefixes) ||
    (isGeneratedBarrel(snapshotValue as LaneDiffChangedPath) &&
      barrelBelongsToPrefix(path, scope.ownedPaths))
  );
}

/**
 * Check one worktree's change set: allowed prefixes, owned paths, protected
 * paths and secret shapes on added lines. Pure: no filesystem, no subprocess.
 *
 * Every untrusted changed-path record is decoded once, at the boundary, with
 * `snapshotPlainData`, and every later read uses that snapshot, never the
 * original. An own accessor is refused without being invoked; a Proxy is
 * refused by the detector when `input.isProxy` supplies one. Every hostile
 * shape (a `null` or non-object entry, a wrong-typed `path` or `status`, an
 * accessor, a sparse or non-iterable `addedLines`) is a typed
 * `outside-allowed-paths` verdict — never a throw.
 */
export function checkLaneDiff(input: CheckLaneDiffInput): LaneDiffVerdict {
  const findings: LaneDiffFinding[] = [];
  const prefixes = input.allowedPathPrefixes ?? [];
  const policyProtectedPaths = input.policyProtectedPaths ?? [];
  // Fail closed: a missing list is the same as an empty one — a refusal.
  const patterns = input.secretPatterns ?? [];
  const isProxy = input.isProxy ?? NO_PROXY_DETECTOR;
  // The owned lists are decoded once, before the loop; each raw field is read
  // a single time and only its snapshot is used afterwards.
  const ownedScope = decodeOwnedScope(input.ownedPaths, input.expectedArtifacts, isProxy);
  let visited = 0;

  for (const changed of input.changedPaths) {
    visited += 1;
    // Decode the record once, here, before any rule reads it.
    const snap = snapshotPlainData(changed, isProxy, LANE_DIFF_SNAPSHOT_LIMITS);
    const changedData = snap.ok ? validateChangedPath(snap.value) : null;
    const frozen: unknown = snap.ok ? snap.value : undefined;
    if (!changedData) {
      // A refused snapshot carries no value and the original is never read
      // again, so its finding has the empty label.
      const path = findingPathOf(frozen);
      // Rule 1 fails closed: an undecodable or wrong-shaped record is never
      // under an allowed prefix.
      findings.push({ path, rule: "outside-allowed-paths" });
      if (ownedScope !== null) {
        findings.push({ path, rule: "outside-owned-paths" });
      }
      if (patterns.length === 0) {
        findings.push({ path, rule: "secret-patterns-missing" });
      }
      continue;
    }
    // Rule 1: every path must fall under an allowed prefix. Rule 2 is
    // independent, exactly like the script: a protected path is reported
    // even when it is also outside the prefixes. The generated barrel one
    // level above a prefix is the file `yarn sync` must rewrite, so it passes.
    // `pathUnderPrefix` only ever sees the validated string path.
    const underAllowed =
      prefixes.some((prefix) => pathUnderPrefix(changedData.path, prefix)) ||
      (isGeneratedBarrel(frozen as LaneDiffChangedPath) &&
        barrelBelongsToPrefix(changedData.path, prefixes));
    if (!underAllowed) {
      findings.push({ path: changedData.path, rule: "outside-allowed-paths" });
    }
    // Rule 1b (OWN1): with owned paths active, a changed path must be owned,
    // expected or a barrel of an owned path. A malformed scope refuses all.
    if (
      ownedScope === "refused" ||
      (ownedScope !== null && !ownedByScope(ownedScope, changedData.path, frozen, prefixes))
    ) {
      findings.push({ path: changedData.path, rule: "outside-owned-paths" });
    }
    // Rule 2: protected paths are refused. The fixed list is lifted only by
    // a prefix that explicitly names the protected path or directory; policy
    // additions are never lifted — they are OR-ed in and apply even when the
    // brief explicitly allows a fixed protected prefix.
    if (
      (isFixedProtectedPath(changedData.path) &&
        !prefixExplicitlyAllowsProtected(changedData.path, prefixes)) ||
      policyProtectedPaths.some((entry) => pathUnderPrefix(changedData.path, entry))
    ) {
      findings.push({ path: changedData.path, rule: "protected-path" });
    }
    // Rule 3: secret shapes on added lines, with path, line and rule only.
    // Fail closed: without any pattern the check cannot have scanned, so it
    // refuses instead of passing. The scan only ever sees the validated
    // dense line array.
    if (patterns.length === 0) {
      findings.push({ path: changedData.path, rule: "secret-patterns-missing" });
    } else {
      findings.push(
        ...secretFindings(
          {
            path: changedData.path,
            status: changedData.status,
            addedLines: changedData.addedLines,
            baseLines: changedData.baseLines,
          },
          patterns,
        ),
      );
    }
    // Rule 4 (KF-27): a changed path that is a symbolic link is a finding
    // even when its target stays inside the worktree.
    if (changedData.isSymlink) {
      findings.push({ path: changedData.path, rule: "symlink" });
    }
  }
  // A malformed owned scope with no changed path still refuses, with an empty label.
  if (ownedScope === "refused" && visited === 0) {
    findings.push({ path: "", rule: "outside-owned-paths" });
  }

  // Rule 5 (KF-27): config key names that make git run a helper program are
  // findings on `.git/config`; one finding per distinct masked key, and no
  // config value is ever part of a finding.
  const seenHelperKeys = new Set<string>();
  for (const key of input.helperConfigKeys ?? []) {
    if (seenHelperKeys.has(key)) continue;
    seenHelperKeys.add(key);
    findings.push({ path: ".git/config", rule: `git-config-helper:${key}` });
  }

  return { ok: findings.length === 0, findings };
}

/**
 * Validate one allowed-path-prefix candidate for the frozen brief. Returns
 * the rejection reason, or null when the prefix is acceptable. Prefixes are
 * non-empty relative paths: no `..`, no absolute form, no leading `/`, and
 * never the lane plumbing directories `.git` or `.lane`.
 */
export function validateAllowedPathPrefix(prefix: string): string | null {
  if (typeof prefix !== "string" || prefix.trim() === "") {
    return "allowedPathPrefixes entries must be non-empty strings";
  }
  const value = prefix.trim();
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) {
    return `allowedPathPrefixes entry must be a relative path: ${value}`;
  }
  const segments = value.split("/");
  if (segments.includes("..")) {
    return `allowedPathPrefixes entry must not contain '..': ${value}`;
  }
  // Empty and "." segments name nothing, and some volumes fold case.
  const named = segments
    .filter((segment) => segment !== "" && segment !== ".")
    .map(asciiLower);
  if (named.length === 0) {
    return `allowedPathPrefixes entry must not name the whole tree: ${value}`;
  }
  // Any depth: a nested repository or lane folder has the same name.
  if (named.includes(".git") || named.includes(".lane")) {
    return `allowedPathPrefixes entry must not name .git or .lane: ${value}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The `lane diff-check` CLI argument parser (pure). It returns a typed result
// and never throws: every malformed input is the same `usage` kind, and no
// usage reason is ever a string taken from the input (a rejected value is
// never echoed). Cost bounds are hard: past any of them the function returns
// usage without reading further inputs.
// ---------------------------------------------------------------------------

/** The trusted base-line allowance: a 40-digit lowercase hex commit sha. */
const LANE_DIFF_CLI_BASE_SHA_PATTERN = /^[0-9a-f]{40}$/;

/** Hard cost bounds for one parsed invocation. */
const LANE_DIFF_CLI_MAX_TOKENS = 64;
const LANE_DIFF_CLI_MAX_WORKTREE_LENGTH = 4096;
const LANE_DIFF_CLI_MAX_PREFIXES = 32;
const LANE_DIFF_CLI_MAX_PREFIX_LENGTH = 200;

/** Prototype-polluting path segments can never be a prefix. */
const LANE_DIFF_CLI_FORBIDDEN_PREFIXES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export type LaneDiffCliBaseline =
  | { readonly allowance: "trusted"; readonly baseCommit: string }
  | { readonly allowance: "off" };

export type LaneDiffCliArgsParseResult =
  | { readonly kind: "usage" }
  | {
      readonly kind: "ready";
      readonly worktreePath: string;
      readonly allowedPathPrefixes: readonly string[];
      readonly policyProtectedPaths?: readonly string[];
      readonly baseline: LaneDiffCliBaseline;
    };

/** A fixed usage refusal; no input string is ever carried or echoed. */
const LANE_DIFF_CLI_USAGE: LaneDiffCliArgsParseResult = { kind: "usage" };

function usage(): LaneDiffCliArgsParseResult {
  return LANE_DIFF_CLI_USAGE;
}

/**
 * Parse one JSON string into a validated string array. Returns null on
 * anything malformed: invalid JSON, a non-array, an element that is not a
 * string (a null element included), a forbidden prototype-polluting element,
 * or an element past the length cap. `minEntries` is 1 for the required
 * prefixes, 0 for the optional policy paths; the count cap is shared. The
 * result array is built with `push`, so no element ever becomes an object
 * key and `__proto__` cannot pollute anything.
 */
function parseLaneDiffStringArray(
  json: string,
  minEntries: number,
): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  if (parsed.length < minEntries || parsed.length > LANE_DIFF_CLI_MAX_PREFIXES) {
    return null;
  }
  const entries: string[] = [];
  for (const element of parsed) {
    if (typeof element !== "string") return null;
    if (element.length > LANE_DIFF_CLI_MAX_PREFIX_LENGTH) return null;
    if (LANE_DIFF_CLI_FORBIDDEN_PREFIXES.has(element)) return null;
    if (validateAllowedPathPrefix(element) !== null) return null;
    entries.push(element);
  }
  return entries;
}

/**
 * Parse the `lane diff-check` argv (everything after the group and
 * subcommand). One try/catch wraps every read, so a hostile getter, a Proxy
 * with a throwing get trap, or any other read failure is the same typed
 * usage result, never a thrown named error.
 */
export function parseLaneDiffCliArgs(argv: unknown): LaneDiffCliArgsParseResult {
  try {
    // Only a real array of bounded length is parsed; an array-like object, a
    // non-iterable value, or an enormous length refuses before any index is
    // read. A hole is not a flag: every element must exist.
    if (!Array.isArray(argv)) return usage();
    if (argv.length > LANE_DIFF_CLI_MAX_TOKENS) return usage();
    for (let index = 0; index < argv.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(argv, index)) return usage();
      if (typeof argv[index] !== "string") return usage();
    }

    let worktreePath: string | null = null;
    let allowedPathPrefixes: readonly string[] | null = null;
    let policyProtectedPaths: readonly string[] | undefined;
    let baseline: LaneDiffCliBaseline = { allowance: "off" };
    let sawBase = false;

    for (let index = 0; index < argv.length; index += 1) {
      const token: string = argv[index] as string;
      if (token === "--allowed-path-prefixes" || token === "--policy-protected-paths" || token === "--base") {
        // Every flag takes exactly one value; a missing, empty, or repeated
        // value is usage.
        index += 1;
        if (index >= argv.length) return usage();
        const value: string = argv[index] as string;
        if (value === "") return usage();
        if (token === "--allowed-path-prefixes") {
          if (allowedPathPrefixes !== null) return usage();
          const parsed = parseLaneDiffStringArray(value, 1);
          if (parsed === null) return usage();
          allowedPathPrefixes = parsed;
        } else if (token === "--policy-protected-paths") {
          if (policyProtectedPaths !== undefined) return usage();
          const parsed = parseLaneDiffStringArray(value, 0);
          if (parsed === null) return usage();
          policyProtectedPaths = parsed;
        } else {
          if (sawBase) return usage();
          sawBase = true;
          // Only a full 40-digit lowercase hex sha is trusted. Anything else
          // (a 64-digit sha, uppercase hex, HEAD, a ref name) is allowance
          // off: the value is never resolved, printed, or carried further.
          baseline = LANE_DIFF_CLI_BASE_SHA_PATTERN.test(value)
            ? { allowance: "trusted", baseCommit: value }
            : { allowance: "off" };
        }
        continue;
      }
      if (token.startsWith("--")) return usage();
      // The single positional worktree.
      if (worktreePath !== null) return usage();
      if (
        token.length < 1 ||
        token.length > LANE_DIFF_CLI_MAX_WORKTREE_LENGTH ||
        token.includes("\n") ||
        token.includes("\u0000")
      ) {
        return usage();
      }
      worktreePath = token;
    }

    if (worktreePath === null || allowedPathPrefixes === null) return usage();
    return {
      kind: "ready",
      worktreePath,
      allowedPathPrefixes,
      ...(policyProtectedPaths !== undefined ? { policyProtectedPaths } : {}),
      baseline,
    };
  } catch {
    // A throwing getter, a hostile Proxy trap, or any read failure is the
    // same typed refusal.
    return usage();
  }
}

const DIFF_CHECK_REFUSAL_MAX_FINDINGS = 10;
const DIFF_CHECK_REFUSAL_PREFIX = /^\d+ finding\(s\): /;
const DIFF_CHECK_POLLUTING_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
/** The fields every result record must carry, each a string. */
const DIFF_CHECK_REQUIRED_FIELDS: readonly string[] = ["name", "kind", "verdict", "detail"];

/**
 * Encodes a finding path for the `diff-check` gate detail, whose entries are
 * joined with `; `: `%` becomes `%25`, `;` becomes `%3B` and `:` becomes `%3A`, so a legal path
 * containing `; ` can never be mistaken for an entry boundary and a path ending
 * in `:<digits>` can never be mistaken for a path with a line number.
 */
export function encodeDiffCheckPath(path: string): string {
  return path.replace(/%/g, "%25").replace(/;/g, "%3B").replace(/:/g, "%3A");
}

/** The inverse of `encodeDiffCheckPath`; other `%` sequences are kept as written. */
export function decodeDiffCheckPath(encoded: string): string {
  return encoded.replace(/%3B|%3A|%25/g, (match) => (match === "%3B" ? ";" : match === "%3A" ? ":" : "%"));
}

export interface DiffCheckRefusalFinding {
  readonly path: string;
  readonly rule: string;
}

export interface DiffCheckRefusal {
  readonly findings: readonly DiffCheckRefusalFinding[];
  /** A journal reason code matching LANE_RUN_JOURNAL_REASON_CODE_PATTERN. */
  readonly code: string;
}

/**
 * Validates every element of the snapshotted results against the declared
 * record shape and answers the first `diff-check` record. `null` when any
 * element is malformed (the whole input is refused rather than partially
 * trusted) or when no `diff-check` record exists.
 */
function findDiffCheckRecord(elements: readonly unknown[]): Record<string, unknown> | null {
  let diff: Record<string, unknown> | null = null;
  for (const element of elements) {
    if (typeof element !== "object" || element === null || Array.isArray(element)) return null;
    const record = element as Record<string, unknown>;
    if (Object.keys(record).some((key) => DIFF_CHECK_POLLUTING_KEYS.includes(key))) return null;
    // All four required fields present and strings.
    if (DIFF_CHECK_REQUIRED_FIELDS.some((field) => typeof record[field] !== "string")) return null;
    if (diff === null && record["kind"] === "diff-check") diff = record;
  }
  return diff;
}

/**
 * Walks the `; `-joined entries lazily with `indexOf` so parsing stops,
 * without materialising the rest of the detail, once ten findings are
 * collected. Entries without a path or a rule are dropped.
 */
function parseDiffCheckFindings(detail: string, from: number): DiffCheckRefusalFinding[] {
  const findings: DiffCheckRefusalFinding[] = [];
  let start = from;
  while (start <= detail.length && findings.length < DIFF_CHECK_REFUSAL_MAX_FINDINGS) {
    const boundary = detail.indexOf("; ", start);
    const end = boundary === -1 ? detail.length : boundary;
    const entry = detail.slice(start, end);
    start = end + 2;
    const split = entry.lastIndexOf(" ");
    if (split < 1) continue;
    const rule = entry.slice(split + 1);
    const path = decodeDiffCheckPath(entry.slice(0, split).replace(/:\d+$/, ""));
    if (path.length > 0 && rule.length > 0) findings.push({ path, rule });
  }
  return findings;
}

/**
 * The refusal a failed `diff-check` gate predicate carries: up to 10 parsed
 * `{ path, rule }` findings and a typed reason code derived from the first
 * rule. Findings carry path and rule name only, never file content or a
 * matched value.
 *
 * Every failure is a typed `null`, never a throw: a non-failing or absent
 * `diff-check` result, a detail without the `N finding(s): ` prefix or with no
 * parseable entry, and any hostile or wrong-typed input. The untrusted
 * `results` is read ONCE through `snapshotPlainData` (bounded by its default
 * limits: 1024 array items, 4096 nodes, 16384 string characters), so a
 * null/undefined input, a non-array, a sparse array hole, a throwing getter, a
 * Proxy (when `isProxy` is a real detector), an array-like with a lying length
 * and an over-large input are all `ok: false` and answer `null`. A result
 * element that is not an object, that owns a `__proto__`, `constructor` or
 * `prototype` key, or that does not match the declared record shape (missing
 * `name`, `kind`, `verdict` or `detail`, or any of them not a string), answers
 * `null`. A non-string `detail` on the diff-check
 * result answers `null`. Cost is O(n) in the snapshot, and detail parsing stops
 * as soon as 10 valid findings are collected.
 */
export function diffCheckRefusalOf(
  results: readonly {
    readonly name: string;
    readonly kind: string;
    readonly verdict: string;
    readonly detail: string;
  }[],
  isProxy: IsProxy,
): DiffCheckRefusal | null {
  const snap = snapshotPlainData(results, isProxy);
  if (!snap.ok || !Array.isArray(snap.value)) return null;

  const diff = findDiffCheckRecord(snap.value as readonly unknown[]);
  if (diff === null || diff["verdict"] !== "fail") return null;
  const detail = diff["detail"];
  if (typeof detail !== "string") return null;

  const prefix = DIFF_CHECK_REFUSAL_PREFIX.exec(detail);
  if (prefix === null) return null;

  const findings = parseDiffCheckFindings(detail, prefix[0].length);
  if (findings.length === 0) return null;

  const code = ("diff-check-" + findings[0]!.rule.toLowerCase().replace(/[^a-z0-9]/g, "-")).slice(0, 64);
  return { findings, code };
}
