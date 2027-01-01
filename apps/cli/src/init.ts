/**
 * `fleet-v2 init` (plan section 5, lane O10a): the NON-INTERACTIVE engine
 * and command. Every step is driven by flags; the interactive prompts are
 * the next lane (O10b) and will feed the same engine answers.
 *
 * This module owns only argument handling and output; every rule about the
 * file comes from the engine and the loader:
 *
 * - detection runs through `detectInitEnvironment` on the injected executor;
 * - the plan is `buildInitPlan(answers, detected)`, whose candidate is
 *   checked by the real `parseInstallation`;
 * - writes are the H2 write-node's compare-and-swap write under
 *   `<file>.lock`; an existing file is never overwritten without `--force`;
 * - after a write the doctor engine runs and its lines are printed — the
 *   doctor's own command owns the doctor exit code, so init exits 0 on a
 *   completed write (0 done, 1 refused, 2 usage).
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  buildInitPlan,
  createNodeDoctorExecutor,
  createNodeDoctorProbes,
  detectInitEnvironment,
  doctorExitCode,
  readInstallationFile,
  readHashOf,
  runDoctor,
  writeInstallation,
  type DoctorCommandExecutor,
  type DoctorLine,
  type DoctorProbes,
  type InitAnswers,
  type InitForge,
  type InitHostAnswer,
  type InitIsolation,
  type InitPlan,
  type InitPlanResult,
  type InitShelf,
} from "@fleet/onboarding";
import { isToolId, BUILT_IN_TOOLS } from "@fleet/tooling";
import {
  loadInstallation,
  resolveInstallationFile,
  type LoadResult,
} from "@fleet/installation";

import { formatDoctorLine, type CliIo } from "./index.js";

/** Options the driver and tests inject; every default composes the real thing. */
export interface InitCliOptions {
  /** Installation file; the loader's own resolution applies when omitted. */
  readonly installationFile?: string;
  /**
   * Executor for the detection probes; the node doctor executor composes
   * when omitted. Tests substitute it wholesale.
   */
  readonly detectionExecutor?: DoctorCommandExecutor;
  /** The doctor probes the post-write doctor run uses; real ones by default. */
  readonly doctorProbes?: DoctorProbes;
  /**
   * The loader for the post-write doctor run; the real `loadInstallation`
   * against the written file by default. Injectable for tests.
   */
  readonly loadForDoctor?: (file: string) => LoadResult;
}

const INIT_HELP = `Usage: fleet-v2 init [flags]

Non-interactive first-run setup (plan section 5): every step is a flag.
Without --yes the plan and the file it would write are printed and nothing
is written. With --yes the file is written through the engine's
compare-and-swap write under <file>.lock (an existing file is never
overwritten without --force), then the doctor engine runs and its lines are
printed.

  --profile single|multi      one local host doing every role, or named
                              hosts from --hosts
  --tools <a,b,c>             built-in tool ids to enable ('claude' is
                              accepted as an alias for claude-code)
  --recommend                 let the seat recommender propose seats and
                              chains; a catalogue it cannot build is
                              reported, not fatal
  --no-free-seats             write policy.useFreeSeats false: the
                              recommender proposes no free seat and a
                              paid seat may lead a chain (v2 only)
  --isolation none|container  the runner capability declaration (D4, D5):
                              none writes all three booleans false and
                              filesystemScope "inherited-directory";
                              container writes them true and
                              "scoped-worktree"
  --forge none|github         the v2 forge mode (D6)
  --forgeRepo owner/repo      required with --forge github
  --shelf local|git           the keeper shelf provider (D1); absent means
                              local
  --shelfRepo <path>          required with --shelf git (the shelf
                              repository directory)
  --hosts <json>              --profile multi only: one JSON array of host
                              drafts in the shape 'hosts add' drafts:
                              [{"name":..., "transport":..., "sshAlias"?,
                              "worktreeRoot":..., "roles":[...],
                              "runner"?:{...}}]
  --yes                       write the file and run doctor
  --force                     replace an existing installation file

The chosen isolation is applied to every drafted runner that does not name
its own declaration. With --isolation none, dispatch will refuse until the
declaration changes. The credential checklist (step 10) lists the credential
files the chosen features need with their chmod 600 commands and creates
none.

Exit codes: 0 done (plan printed, or file written), 1 refused, 2 usage
error.`;

interface InitArgs {
  readonly answers: InitAnswers;
  readonly yes: boolean;
  readonly force: boolean;
}

type ParsedInitArgs =
  | { readonly ok: true; readonly help: boolean; readonly args: InitArgs }
  | { readonly ok: false; readonly error: string };

/**
 * The value flags. The brief's own spellings are `--forgeRepo` and
 * `--shelfRepo`; their kebab-case forms are accepted as the same flags,
 * since the rest of this CLI is kebab-case.
 */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "profile",
  "tools",
  "isolation",
  "forge",
  "forgeRepo",
  "forge-repo",
  "shelf",
  "shelfRepo",
  "shelf-repo",
  "hosts",
]);

/** Normalise the accepted spellings to one canonical name. */
const FLAG_ALIASES: Readonly<Record<string, string>> = {
  "forge-repo": "forgeRepo",
  "shelf-repo": "shelfRepo",
};
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "recommend",
  "no-free-seats",
  "yes",
  "force",
]);

/**
 * Tool aliases the plan's own example command uses: `claude` names the
 * claude-code tool. Anything else must be a built-in id.
 */
const TOOL_ALIASES: Readonly<Record<string, string>> = {
  claude: "claude-code",
};

function isHelpToken(token: string): boolean {
  return token === "help" || token === "--help" || token === "-h";
}

function usage(error: string): ParsedInitArgs {
  return { ok: false, error: `${error}\n${INIT_HELP}` };
}

/** The keys one host draft may carry (the `hosts add` draft shape). */
const HOST_DRAFT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "transport",
  "sshAlias",
  "worktreeRoot",
  "tmpDir",
  "roles",
  "runner",
]);

/**
 * The shape every host draft must have before the engine sees it: an
 * object with a string `name`, a `roles` array and a string
 * `worktreeRoot`, and no key outside the draft shape. Any problem is a
 * usage error, never a cast past it.
 */
function hostDraftShapeError(drafts: readonly unknown[]): string | undefined {
  const expected = `expected keys: ${[...HOST_DRAFT_KEYS].join(", ")}`;
  for (const [index, draft] of drafts.entries()) {
    if (typeof draft !== "object" || draft === null || Array.isArray(draft)) {
      return `--hosts: entry ${index} is not a host draft object (${expected})`;
    }
    const entry = draft as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!HOST_DRAFT_KEYS.has(key)) {
        return `--hosts: entry ${index} has unknown key '${key}' (${expected})`;
      }
    }
    if (typeof entry.name !== "string") {
      return `--hosts: entry ${index} needs a string 'name' (${expected})`;
    }
    if (!Array.isArray(entry.roles)) {
      return `--hosts: entry ${index} needs a 'roles' array (${expected})`;
    }
    if (typeof entry.worktreeRoot !== "string") {
      return `--hosts: entry ${index} needs a string 'worktreeRoot' (${expected})`;
    }
  }
  return undefined;
}

/** A validated flag-group result, or the usage error it refuses with. */
type FlagGroup<T> =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly value: T };

/** The raw token scan's outcome: help, one collected pair, or a usage error. */
type TokenScan =
  | { readonly kind: "error"; readonly error: string }
  | {
      readonly kind: "pair";
      readonly flag: string;
      readonly value: string | undefined;
    };

/**
 * One flag token split into its canonical name and inline value, with the
 * `--`/non-`--` and boolean-with-value refusals applied. Value resolution
 * from the next token stays with the collecting loop.
 */
function parseFlagToken(token: string): TokenScan {
  if (!token.startsWith("--") || token === "--") {
    return { kind: "error", error: `Unexpected argument: ${token}` };
  }
  const body = token.slice(2);
  const separator = body.indexOf("=");
  const rawFlag = separator === -1 ? body : body.slice(0, separator);
  const flag = FLAG_ALIASES[rawFlag] ?? rawFlag;
  const value = separator === -1 ? undefined : body.slice(separator + 1);
  if (BOOLEAN_FLAGS.has(flag) && value !== undefined) {
    return { kind: "error", error: `--${flag} takes no value` };
  }
  return { kind: "pair", flag, value };
}

/** The collected value flags and boolean flags of one invocation. */
interface CollectedTokens {
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
}

type CollectedInitTokens =
  | { readonly ok: true; readonly help: boolean; readonly collected: CollectedTokens }
  | { readonly ok: false; readonly error: string };

/** A value flag's value: its inline value, or the next token when it consumes one. */
type FlagValue =
  | { readonly ok: true; readonly value: string; readonly consumesNext: boolean }
  | { readonly ok: false; readonly error: string };

function resolveFlagValue(
  tokens: readonly string[],
  index: number,
  scan: { readonly flag: string; readonly value: string | undefined },
): FlagValue {
  if (scan.value !== undefined) {
    return { ok: true, value: scan.value, consumesNext: false };
  }
  const next = tokens[index + 1];
  if (next === undefined) {
    return { ok: false, error: `--${scan.flag} requires a value` };
  }
  return { ok: true, value: next, consumesNext: true };
}

/**
 * Scan the tokens: help short-circuits, booleans are collected, and every
 * value flag takes its inline value or the next token. Any problem is a
 * usage message, never a guess.
 */
function collectInitTokens(tokens: readonly string[]): CollectedInitTokens {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (isHelpToken(token)) {
      return { ok: true, help: true, collected: { values, booleans } };
    }
    const scan = parseFlagToken(token);
    if (scan.kind === "error") {
      return { ok: false, error: scan.error };
    }
    if (BOOLEAN_FLAGS.has(scan.flag)) {
      booleans.add(scan.flag);
      continue;
    }
    if (!VALUE_FLAGS.has(scan.flag)) {
      return { ok: false, error: `Unknown init option: --${scan.flag}` };
    }
    const resolved = resolveFlagValue(tokens, index, scan);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    if (resolved.consumesNext) {
      index += 1;
    }
    if (values.has(scan.flag)) {
      return { ok: false, error: `--${scan.flag} was given more than once` };
    }
    values.set(scan.flag, resolved.value);
  }
  return { ok: true, help: false, collected: { values, booleans } };
}

function parseProfileFlag(values: ReadonlyMap<string, string>): FlagGroup<"single" | "multi"> {
  const profile = values.get("profile");
  if (profile !== "single" && profile !== "multi") {
    return { ok: false, error: '--profile must be "single" or "multi"' };
  }
  return { ok: true, value: profile };
}

function parseToolsFlag(values: ReadonlyMap<string, string>): FlagGroup<readonly string[]> {
  const toolsText = values.get("tools");
  if (toolsText === undefined) {
    return {
      ok: false,
      error: "--tools is required (a comma-separated list of built-in tool ids)",
    };
  }
  const tools = toolsText
    .split(",")
    .map((entry) => TOOL_ALIASES[entry.trim()] ?? entry.trim());
  if (tools.some((tool) => tool === "")) {
    return {
      ok: false,
      error: "--tools must name built-in tool ids, e.g. opencode,claude-code",
    };
  }
  for (const tool of tools) {
    if (!isToolId(tool)) {
      return {
        ok: false,
        error: `--tools: '${tool}' is not a built-in tool (built in: ${BUILT_IN_TOOLS.map((entry) => entry.id).join(", ")})`,
      };
    }
  }
  return { ok: true, value: tools };
}

function parseIsolationFlag(values: ReadonlyMap<string, string>): FlagGroup<InitIsolation> {
  const isolation = values.get("isolation");
  if (isolation === undefined) {
    return { ok: false, error: "--isolation is required (none, container or custom)" };
  }
  if (
    isolation !== "none" &&
    isolation !== "container" &&
    isolation !== "custom"
  ) {
    return { ok: false, error: "--isolation must be none, container or custom" };
  }
  if (isolation === "custom") {
    return {
      ok: false,
      error:
        "--isolation custom needs the four declaration values, which only the interactive path asks for; use none or container here",
    };
  }
  return { ok: true, value: isolation };
}

function parseForgeFlags(
  values: ReadonlyMap<string, string>,
): FlagGroup<{ readonly forge: InitForge; readonly forgeRepo?: string }> {
  const forge = values.get("forge");
  if (forge === undefined) {
    return { ok: false, error: "--forge is required (none or github)" };
  }
  if (forge !== "none" && forge !== "github") {
    return { ok: false, error: "--forge must be none or github" };
  }
  const forgeRepo = values.get("forgeRepo");
  if (forge === "github" && forgeRepo === undefined) {
    return { ok: false, error: "--forge github requires --forgeRepo owner/repo" };
  }
  if (forge === "none" && forgeRepo !== undefined) {
    return { ok: false, error: "--forgeRepo belongs to --forge github" };
  }
  return {
    ok: true,
    value: forge === "github" && forgeRepo !== undefined ? { forge, forgeRepo } : { forge },
  };
}

function parseShelfFlags(
  values: ReadonlyMap<string, string>,
): FlagGroup<{ readonly shelf: InitShelf; readonly shelfRepo?: string }> {
  // Plan step 9, "default no → local": an absent --shelf means local.
  const shelf = values.get("shelf") ?? "local";
  if (shelf !== "local" && shelf !== "git") {
    return { ok: false, error: "--shelf must be local or git" };
  }
  const shelfRepo = values.get("shelfRepo");
  if (shelf === "git" && shelfRepo === undefined) {
    return { ok: false, error: "--shelf git requires --shelfRepo <path>" };
  }
  if (shelf === "local" && shelfRepo !== undefined) {
    return { ok: false, error: "--shelfRepo belongs to --shelf git" };
  }
  return {
    ok: true,
    value: shelf === "git" && shelfRepo !== undefined ? { shelf, shelfRepo } : { shelf },
  };
}

function parseHostsFlag(
  values: ReadonlyMap<string, string>,
  profile: string,
): FlagGroup<readonly InitHostAnswer[] | undefined> {
  const hostsText = values.get("hosts");
  if (hostsText === undefined) {
    if (profile === "multi") {
      return { ok: false, error: "--profile multi requires --hosts <json>" };
    }
    return { ok: true, value: undefined };
  }
  if (profile !== "multi") {
    return { ok: false, error: "--hosts belongs to --profile multi" };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(hostsText);
  } catch {
    return { ok: false, error: "--hosts must be one JSON array of host drafts" };
  }
  if (!Array.isArray(parsedJson)) {
    return { ok: false, error: "--hosts must be one JSON array of host drafts" };
  }
  const shapeError = hostDraftShapeError(parsedJson);
  if (shapeError !== undefined) {
    return { ok: false, error: shapeError };
  }
  return { ok: true, value: parsedJson as readonly InitHostAnswer[] };
}

function buildInitAnswers(
  profile: "single" | "multi",
  tools: readonly string[],
  booleans: ReadonlySet<string>,
  isolation: InitIsolation,
  forge: { readonly forge: InitForge; readonly forgeRepo?: string },
  shelf: { readonly shelf: InitShelf; readonly shelfRepo?: string },
  hosts: readonly InitHostAnswer[] | undefined,
): InitAnswers {
  return {
    profile,
    tools: [...tools],
    recommend: booleans.has("recommend"),
    ...(booleans.has("no-free-seats") ? { useFreeSeats: false } : {}),
    isolation,
    ...(forge.forgeRepo !== undefined ? { forgeRepo: forge.forgeRepo } : {}),
    forge: forge.forge,
    shelf: shelf.shelf,
    ...(shelf.shelfRepo !== undefined ? { shelfRepo: shelf.shelfRepo } : {}),
    ...(hosts !== undefined ? { hosts } : {}),
  };
}

/**
 * Parse one init invocation; every problem is a usage message, never a
 * guess. Flag values are validated here so the engine only ever sees typed
 * answers.
 */
function parseInitArgs(tokens: readonly string[]): ParsedInitArgs {
  const scanned = collectInitTokens(tokens);
  if (!scanned.ok) {
    return usage(scanned.error);
  }
  if (scanned.help) {
    return {
      ok: true,
      help: true,
      args: { answers: undefined as never, yes: false, force: false },
    };
  }
  const { values, booleans } = scanned.collected;
  const profile = parseProfileFlag(values);
  if (!profile.ok) {
    return usage(profile.error);
  }
  const tools = parseToolsFlag(values);
  if (!tools.ok) {
    return usage(tools.error);
  }
  const isolation = parseIsolationFlag(values);
  if (!isolation.ok) {
    return usage(isolation.error);
  }
  const forge = parseForgeFlags(values);
  if (!forge.ok) {
    return usage(forge.error);
  }
  const shelf = parseShelfFlags(values);
  if (!shelf.ok) {
    return usage(shelf.error);
  }
  const hosts = parseHostsFlag(values, profile.value);
  if (!hosts.ok) {
    return usage(hosts.error);
  }
  return {
    ok: true,
    help: false,
    args: {
      answers: buildInitAnswers(
        profile.value,
        tools.value,
        booleans,
        isolation.value,
        forge.value,
        shelf.value,
        hosts.value,
      ),
      yes: booleans.has("yes"),
      force: booleans.has("force"),
    },
  };
}

function printErrors(io: CliIo, errors: readonly string[]): void {
  for (const error of errors) {
    io.stderr(`${error}\n`);
  }
}

/** The seat recommendation as the table step 5 shows, or its refusal reasons. */
function printRecommendation(
  io: CliIo,
  answers: InitAnswers,
  plan: InitPlanResult,
): void {
  if (!answers.recommend || !plan.ok) {
    return;
  }
  const recommendation = plan.plan.recommendation;
  if (recommendation === undefined) {
    return;
  }
  io.stdout("seats\n");
  if (recommendation.outcome === "catalogue") {
    for (const seat of recommendation.seats) {
      io.stdout(
        `  ${seat.id}  ${seat.tool} ${seat.model}${seat.variant !== undefined ? `#${seat.variant}` : ""}  ${seat.roles.join(", ")}  ${seat.costClass}\n`,
      );
      const reason = recommendation.reasons[seat.id];
      if (reason !== undefined) {
        io.stdout(`    ${reason}\n`);
      }
    }
  } else {
    for (const reason of recommendation.reasons) {
      io.stdout(`  no catalogue: ${reason}\n`);
    }
  }
  for (const skip of recommendation.skipped) {
    io.stdout(`  skipped: ${skip}\n`);
  }
}

/** The credential checklist (step 10): paths and chmod commands, created never. */
function printCredentialChecklist(
  io: CliIo,
  credentials: readonly { path?: string; command: string; note?: string }[],
): void {
  io.stdout("credential checklist (nothing is created)\n");
  if (credentials.length === 0) {
    io.stdout("  no credential files are needed for the chosen features\n");
    return;
  }
  for (const credential of credentials) {
    io.stdout(`  ${credential.command}\n`);
    if (credential.note !== undefined) {
      io.stdout(`    ${credential.note}\n`);
    }
  }
}

/**
 * Whether the read installation is a schema v1 file that `--no-free-seats`
 * cannot apply to (policy.useFreeSeats exists only in v2).
 */
function isV1InstallationWithNoFreeSeats(
  answers: InitAnswers,
  read: Awaited<ReturnType<typeof readInstallationFile>>,
): boolean {
  if (answers.useFreeSeats !== false || read.status !== "read") {
    return false;
  }
  const value = read.value;
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { schemaVersion?: unknown }).schemaVersion === 1
  );
}

/**
 * The refusals an existing installation file raises before anything is
 * planned: unreadable (exit 1), v1 with --no-free-seats (exit 1), or
 * present without --force (exit 1). Returns the exit code to stop at, or
 * the read result when preflight passes.
 */
async function preflightExistingInstallation(
  file: string,
  answers: InitAnswers,
  force: boolean,
  io: CliIo,
): Promise<
  { readonly exit: number } | { readonly read: Awaited<ReturnType<typeof readInstallationFile>> }
> {
  const read = await readInstallationFile(file);
  if (read.status === "unreadable") {
    io.stderr(
      `${file}: could not be read (${read.reason}); nothing was written\n`,
    );
    return { exit: 1 };
  }
  if (isV1InstallationWithNoFreeSeats(answers, read)) {
    io.stderr(
      `init --no-free-seats: ${file} is a schema version 1 installation; migrate to v2 first (policy.useFreeSeats exists only in v2); nothing was written\n`,
    );
    return { exit: 1 };
  }
  if (read.status === "read" && !force) {
    io.stderr(
      `refusing to overwrite an existing installation file (${file}); pass --force to replace it\n`,
    );
    return { exit: 1 };
  }
  return { read };
}

/** The installation plan as step 5 prints it, before any write. */
function printInstallationPlan(
  io: CliIo,
  file: string,
  answers: InitAnswers,
  plan: InitPlan,
): void {
  io.stdout("installation plan\n");
  io.stdout(
    `  profile ${answers.profile}  tools ${answers.tools.join(", ")}\n`,
  );
  io.stdout(
    `  isolation ${answers.isolation}  forge ${answers.forge}  shelf ${answers.shelf}\n`,
  );
  io.stdout(
    plan.useFreeSeats
      ? "  free seats on (policy.useFreeSeats absent; absent means true)\n"
      : "  free seats off (policy.useFreeSeats false)\n",
  );
  for (const missing of plan.missingTools) {
    io.stdout(
      `  missing tool: ${missing}${plan.requiredMissingTools.includes(missing) ? " (needed by the chosen features)" : ""}\n`,
    );
  }
  if (plan.isolationNote !== undefined) {
    io.stdout(`  ${plan.isolationNote}\n`);
  }
  printRecommendation(io, answers, { ok: true, plan });
  printCredentialChecklist(io, plan.credentials);
  io.stdout(`would write ${file}:\n`);
  io.stdout(plan.text);
}

/**
 * Load the freshly written file back for the doctor run, reporting a load
 * failure; returns the load result, or undefined with the exit code to
 * stop at.
 */
function loadWrittenInstallationForDoctor(
  file: string,
  options: InitCliOptions,
  io: CliIo,
): { readonly load: Exclude<LoadResult, { status: "invalid" | "absent" }> } | { readonly exit: number } {
  const loadResult = options.loadForDoctor
    ? options.loadForDoctor(file)
    : loadInstallation({ file });
  if (loadResult.status === "invalid") {
    io.stderr("the written file failed to load:\n");
    printErrors(io, loadResult.errors);
    return { exit: 1 };
  }
  if (loadResult.status === "absent") {
    io.stderr("the written file could not be loaded back\n");
    return { exit: 1 };
  }
  return { load: loadResult };
}

/**
 * `fleet-v2 init`: detect, plan, print (and with --yes write and doctor).
 * Exit codes: 0 done, 1 refused, 2 usage error.
 */
export async function initCommand(
  argv: readonly string[],
  io: CliIo,
  options: InitCliOptions = {},
): Promise<number> {
  const parsed = parseInitArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(`${INIT_HELP}\n`);
    return 0;
  }
  const { answers, yes, force } = parsed.args;
  const file =
    options.installationFile ??
    resolveInstallationFile(undefined, process.env, process.cwd());

  const preflight = await preflightExistingInstallation(
    file,
    answers,
    force,
    io,
  );
  if ("exit" in preflight) {
    return preflight.exit;
  }
  const read = preflight.read;

  const detection = await detectInitEnvironment(
    options.detectionExecutor ?? createNodeDoctorExecutor(),
    answers.tools,
  );
  const plan = buildInitPlan(answers, detection);
  if (!plan.ok) {
    io.stderr("init refused:\n");
    printErrors(io, plan.errors);
    return 1;
  }

  printInstallationPlan(io, file, answers, plan.plan);

  if (!yes) {
    io.stdout("nothing was written (pass --yes to write)\n");
    return 0;
  }

  // A first write may target a directory that does not exist yet; the write
  // node locks `<file>.lock` in it and never creates directories itself.
  if (read.status === "absent") {
    await mkdir(dirname(file), { recursive: true });
  }
  const result = await writeInstallation({
    file,
    candidate: plan.plan.candidate,
    expectedHash: readHashOf(read),
  });
  if (result.status === "refused") {
    printErrors(io, result.errors);
    io.stderr("nothing was written\n");
    return 1;
  }
  io.stdout(`written ${file} (sha256 ${result.hash})\n`);

  // The doctor engine over the freshly written file. Its lines are printed;
  // the doctor command owns the doctor exit code, so init stays 0 (done).
  const loaded = loadWrittenInstallationForDoctor(file, options, io);
  if ("exit" in loaded) {
    return loaded.exit;
  }
  const probes = options.doctorProbes ?? createNodeDoctorProbes();
  return runDoctorAfterWrite(loaded.load, probes, io);
}

/** Print the doctor lines and finish; the exit code stays init's own. */
async function runDoctorAfterWrite(
  loadResult: Exclude<LoadResult, { status: "invalid" }>,
  probes: DoctorProbes,
  io: CliIo,
): Promise<number> {
  const lines: DoctorLine[] = [];
  for await (const doctorLine of runDoctor(loadResult, probes, {
    probeSeats: false,
    env: process.env,
  })) {
    lines.push(doctorLine);
    io.stdout(`${formatDoctorLine(doctorLine)}\n`);
  }
  if (doctorExitCode(lines) !== 0) {
    io.stdout(
      "doctor reported non-PASS lines; run fleet-v2 doctor for the authoritative report and exit code\n",
    );
  }
  return 0;
}
