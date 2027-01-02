#!/usr/bin/env node
// Fails when code under apps/ or packages/ reads an environment variable that is neither
// declared in turbo.json nor named in this script's reviewed list of variables that are
// deliberately left undeclared (A-R2 of docs/planning/2026-10-28_lane-pipeline-speed-plan.md).
//
// Why: turbo runs every task in strict env mode, so a task sees only the variables turbo.json
// declares (`env`/`globalEnv`, hashed and passed; `passThroughEnv`/`globalPassThroughEnv`, passed
// but not hashed) plus a few system variables. A variable that changes a cached result must be
// in `env`, or a shared cache would replay a result computed under another value. A variable
// read only at runtime by the CLI, the API or a runner, or one a test sets for itself, is kept
// out of every task by strict mode and therefore cannot change a cached result; it is listed in
// RUNTIME_ONLY below so that leaving it undeclared is a reviewed decision, not an accident.
// Credential-shaped variables are never declared in turbo.json at all: passing one into a task
// would hand its value to whatever code the task runs (including a lane's tests).
//
// Output names variables and file:line only, never a value. Exit 0 clean, 1 findings, 2 error.
// Usage: node scripts/check-turbo-env.mjs (scans the repository this script lives in)
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Bytewise order, the same on every host and locale.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const SCAN_DIRS = ["apps", "packages"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".output",
  ".nitro",
  ".turbo",
  "coverage",
  "out",
]);
const EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

// Read only at runtime (CLI, API, runner and reviewer subprocess allow-lists), or set by a test
// for the code under test. Strict mode keeps each out of every turbo task. Adding a name here
// is a review decision: if a task's result can depend on the variable, declare it in turbo.json
// `env` instead.
const RUNTIME_ONLY = new Set([
  // Operator-host switch that narrows the balance floor's halt to new model work, read once when the conductor is
  // composed (apps/cli/src/conductor-halt-new-work.ts); a runtime setting, not a build or test input.
  "FLEET_CREDIT_FLOOR_NEW_WORK_ONLY",
  // Operator-host warning level of the conductor's credit floor, read when the live conductor is built and by the owner
  // alert tick (apps/cli/src/conductor-wiring.ts, apps/cli/src/alerts.ts); a runtime setting, not a build or test input.
  "FLEET_CREDIT_WARN_USD",
  // Host agent switch that keeps and delivers the results of lane starts, read once when the pull agent
  // starts (apps/hostd/src/pull-main.ts); a runtime setting, not a build or test input.
  "FLEET_HOSTD_RESULT_OUTBOX",
  // API process switch that lets a named service caller answer a question, read once at start; no build or test output depends on it.
  "FLEET_API_SERVICE_ANSWERS",
  // Operator-host settings of the conductor worktree gc's grace-period reap (grace hours, bundle directory), read once when the
  // conductor is composed (apps/cli/src/composition/conductor.ts); no build or test output depends on them.
  "FLEET_GC_GRACE_HOURS",
  "FLEET_GC_BUNDLE_DIR",
  // Operator-host switch of the two-phase conducted gate, read once when the conductor is composed
  // (apps/cli/src/composition/work-execution.ts, apps/cli/src/conductor-wiring.ts); a runtime setting, not a build or test input.
  "FLEET_GATE_PHASES",
  // Operator-host switch of the merged-tree section in the brief of a CI-fix round, read once when the conductor is
  // composed (apps/cli/src/conductor-wiring.ts); a runtime setting, not a build or test input.
  "FLEET_CI_FIX_MERGED_TREE",
  // Operator-host switch of the base run of the changed tests, read once when the execution hosts are composed
  // (apps/cli/src/composition/work-execution-hosts.ts); a runtime setting, no build or test output depends on it.
  "FLEET_TEST_PROOF",
  // Operator-host switch that runs the agy lanes of a guarded host as jobs, read once when the execution hosts are composed
  // (apps/cli/src/composition/agy-lane-jobs.ts); a runtime setting, no build or test output depends on it.
  "FLEET_DETACHED_AGY_LANES",
  // Operator-host switch of the merge train title suffix and the train's state directory, read once when the conductor is
  // composed (apps/cli/src/conductor-wiring.ts); runtime settings, not build or test inputs.
  "FLEET_TRAIN_TITLE_CODE",
  "FLEET_TRAIN_STATE",
  // Operator directory of the premerge receipt files `receipt-<pr>` (one directory per repository), read once at the
  // `conductor land adopt` CLI boundary (apps/cli/src/conductor-land.ts); no build or test output depends on it.
  "FLEET_LAND_RECEIPT_DIR",
  // Operator-host folder of the detached gate jobs and the state root that supplies it when unset, read once at
  // composition (apps/cli/src/gate-jobs-root.ts); runtime paths, not build or test inputs.
  "FLEET_GATE_JOBS_DIR",
  "FLEET_STATE_ROOT",
  // Operator file of literal path roots that need an owner approval, read per call by the same command
  // (apps/cli/src/conductor-land.ts); no build or test output depends on it.
  "FLEET_LAND_RESTRICTED_PATHS_FILE",
  // Operator path of the conductor lock file, read once by the drain-check CLI (apps/cli/src/conductor-drain-check.ts); a runtime path, not a build or test input.
  "FLEET_CONDUCTOR_LOCK",
  // Read at run time only to keep an operator-set ssh command for git calls (apps/cli/src/composition.ts); no build or test output depends on it.
  "GIT_SSH_COMMAND",
  // Lane Doctor operator configuration, read once at the sentinel CLI boundary; no build or test output depends on them.
  "FLEET_DOCTOR_IMPLEMENTER_MODELS",
  "FLEET_DOCTOR_MODEL",
  "FLEET_DOCTOR_NTFY_ENDPOINT",
  "FLEET_DOCTOR_PROJECT_ID",
  // Address of the owner-alert channel, read once at the alerts CLI boundary (apps/cli/src/alerts.ts); no build or test output depends on it.
  "FLEET_ALERTS_NTFY_ENDPOINT",
  // What the owner alerts watch (apps/cli/src/alerts.ts): two operator file paths and one on/off value, read per tick;
  // no build or test output depends on them.
  "FLEET_ALERTS_RELEASE_RESULT_FILE",
  "FLEET_ALERTS_AGY_ACTIVITY_PATH",
  "FLEET_ALERTS_AGY_EXPECTED_ON",
  // Operator probe configuration for `fleet-v2 sentinel invariants` (apps/cli/src/sentinel.ts): read once at the CLI
  // boundary to locate the worktree clone and filesystem; they change no build or test output, so they are not task inputs.
  // The host gate-slot settings `bin/gate-slot` reads, read once when the sentinel is composed (apps/cli/src/sentinel.ts) so the
  // INV1 probe counts the same slots; no build or test output depends on them.
  "FLEET_V2_GATE_SLOTS",
  "FLEET_V2_GATE_LOCK_DIR",
  "FLEET_SENTINEL_DRIVER_UNIT",
  "FLEET_SENTINEL_GATE_HOST",
  "FLEET_SENTINEL_JOBS_FILE",
  "FLEET_SENTINEL_WORKTREE_CLONE",
  "FLEET_SENTINEL_WORKTREE_FS",
  "FLEET_SENTINEL_WORKTREE_LIMIT",
  // Operator-host path of the runner registry file, read per call by `fleet-v2 runners list` (apps/cli/src/runners.ts);
  // a runtime path, not a build-time turbo input.
  "FLEET_RUNNER_REGISTRY_PATH",
  // Operator-host path of the shadow pull runner registry file; unset turns the shadow off (apps/cli/src/shadow-pull-client.ts).
  "FLEET_SHADOW_PULL_RUNNERS",
  // Asserted STRIPPED from a lane child process environment by spawn-run-child-env.test.ts,
  // which sets and restores them on process.env around each case; never read for behaviour.
  "HTTPS_PROXY",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  // Canary the hostd job-loop test sets on process.env and deletes again, to prove the credential never reaches a child; no build or test output depends on it.
  "FLEET_TEST_CANARY",
  // Set per gh call by the merge path, and read back only by tests; never a build input.
  "GH_CONFIG_DIR",
  // Fleet installation and routing, read by the CLI/API composition roots at runtime.
  "FLEET_STATE_DIR",
  // Operator checkout path read once by the conductor release-due command (apps/cli/src/conductor-release-due.ts); no build or test output depends on it.
  "FLEET_RELEASE_CHECKOUT",
  "FLEET_INSTALLATION_FILE",
  // Optional config root for the installation file, read by the installation
  // loader at runtime; never a build or test input.
  "FLEET_CONFIG_ROOT",
  "FLEET_API_URL",
  // The api review transport's endpoint and declared schema enforcement: read by the API and CLI
  // composition roots at runtime, and set by the wiring tests for the code under test. No task's
  // result depends on the ambient value, because every test that reads them sets them itself.
  "FLEET_REVIEW_API_BASE_URL",
  "FLEET_REVIEW_API_SCHEMA",
  // Opt-in switch for the gated peak-RSS suite in status-memory-budget.test.ts (SB1): set by hand when
  // running vitest directly; it only enables extra tests, so no task result depends on it. SB7 may declare it.
  "FLEET_STATUS_BUDGET",
  "FLEET_API_ALLOWED_ORIGINS",
  "FLEET_API_ALLOW_REMOTE",
  "FLEET_TELEMETRY_ENDPOINT",
  // Operator-host switch: `process` leaves the driver's own telemetry exporter out (apps/cli/src/composition/telemetry.ts).
  "FLEET_TELEMETRY_SENDER",
  "FLEET_OCM_RUN_BIN",
  "FLEET_AGY_RUN_BIN",
  "FLEET_RUNNER_AGENT",
  "FLEET_RUNNER_MODEL",
  "FLEET_RUNNER_VARIANT",
  // Trusted TLS proxy peer addresses for the /runner path space, read once by the API startup plugin
  // (apps/api/server/wiring/runner/runner-operator-config.ts); no build or test output depends on it.
  "FLEET_RUNNER_TRUSTED_PROXIES",
  // API process switch that keeps the lease store's memory in a state file, read once at start; no build or test output depends on it.
  "FLEET_RUNNER_DURABLE_OUTCOMES",
  "FLEET_WORKTREE_SSH_HOST",
  "FLEET_FORGE_PUSH_ORIGIN",
  "FLEET_OWNER_PUBLIC_KEY",
  "FLEET_PR_TITLE",
  "FLEET_PR_BODY",
  "FLEET_PR_DELETE_BRANCH",
  // The setup-mode API's runtime switches and listener address: read by the API
  // composition root at runtime only; no task's result depends on the ambient
  // value, because setup mode is started by an operator, never by a task.
  "FLEET_SETUP_MODE",
  "FLEET_DEPLOYMENT",
  // The setup-mode web server's start-up inputs (apps/web/src/lib/setup/startup.ts): the API socket path and the
  // descriptor for the port report are set by the operator command; NEXT_RUNTIME is set by Next itself at start. All are read once at runtime; no build or test output depends on them.
  "FLEET_SETUP_API_SOCKET",
  "FLEET_SETUP_PORT_FD",
  "NEXT_RUNTIME",
  "NITRO_PORT",
  "PORT",
  "NITRO_UNIX_SOCKET",
  // The runner tunnel, read by the runner adapters and bin/ocm-run at runtime.
  "OCM_HOST",
  "OCM_REMOTE_PORT",
  "OCM_PORT",
  "OCM_START_MAX",
  "AGY_BIN",
  // The API's listen host (Nitro runtime).
  "NITRO_HOST",
  "HOST",
  // The setup-mode web child's loopback bind hostname (apps/cli/src/setup.ts); runtime only.
  "HOSTNAME",
  // Host variables copied into subprocess allow-lists at runtime.
  "LOGNAME",
  "LC_ALL",
  "TMPDIR",
  "SYSTEMROOT",
  "YARN_NM_MODE",
  // The speech runtime dir the spd-say adapter forwards to its child at runtime; never a build input.
  "XDG_RUNTIME_DIR",
  // The session bus address the CLI's keychain helper process is given at runtime (apps/cli/src/credential-keychain.ts); never a build input.
  "DBUS_SESSION_BUS_ADDRESS",
  // Operator opt-in for spoken train-health alerts on the operator host; never a build input.
  "FLEET_AUDIBLE_ALERT",
  // Passed through by the release runner's child allowlist; never a build input.
  "COREPACK_ENABLE_DOWNLOAD_PROMPT",
  "TZ",
  // git and ssh variables the adapters clear or pin for their children.
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_CONFIG_COUNT",
  "GIT_ASKPASS",
  "GIT_TERMINAL_PROMPT",
  // Pinned by e2e tests so a host's git config never reaches a test repository.
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "SSH_ASKPASS",
  // Operator-host root bounding API claim target checks, read once when the API runtime is composed; no build or test output depends on it.
  String("FLEET_CLAIM_CHECK_ROOT"),
  // API process switch requiring a scoped token on live routes, read per request; tests set it for themselves, so no ambient task output depends on it.
  String("FLEET_API_LIVE_SCOPED_ONLY"),
  // Web process switch allowing the live relays to mint session tokens, read per request; tests set it for themselves, so no ambient task output depends on it.
  String("FLEET_WEB_LIVE_SESSION_TOKENS"),
]);
// Operator-host switch of the update of an accepted unit with a generated-list conflict, read once when the conductor is
// composed (apps/cli/src/conductor-wiring.ts); a runtime setting, not a build or test input.
RUNTIME_ONLY.add("FLEET_LIST_CONFLICT_UPDATE");

// Credential-shaped names (or their file paths and sockets): never declared in turbo.json, never
// hashed and never passed into a task. Code reads them only at runtime; tests plant fakes.
const CREDENTIAL = new Set([
  // Path to the runner digest file (hashes of runner credentials): read once by the API startup plugin; never a task input.
  "FLEET_RUNNER_DIGEST_FILE",
  // Path to the runner client digest file (hashes of lasting tokens): read by the API process only; never a task input.
  "FLEET_RUNNER_CLIENT_DIGEST_FILE",
  // Path to the ntfy publish token for the Lane Doctor (apps/cli/src/sentinel.ts); never a task input.
  "FLEET_DOCTOR_NTFY_TOKEN_FILE",
  // Path to the ntfy publish token of the owner alerts (apps/cli/src/alerts.ts); never a task input.
  "FLEET_ALERTS_NTFY_TOKEN_FILE",
  "AWS_SECRET_ACCESS_KEY",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_AUTH_FILE",
  "FLEET_API_TOKEN_FILE",
  // Path to the credential of a service that names its callers: read once at API start; never a task input.
  "FLEET_API_SERVICE_TOKEN_FILE",
  // The setup-mode token file: read once by the API bootstrap at runtime and
  // scrubbed from the environment; never passed into a task.
  "FLEET_SETUP_TOKEN_FILE",
  "FLEET_TELEMETRY_TOKEN_FILE",
  "FLEET_CONDUCTOR_WAKE_TOKEN_FILE",
  // Path to the shadow pull client's operate-scope token, read for each submit and cancel (apps/cli/src/shadow-pull-client.ts).
  "FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE",
  // Path to the shadow pull client's read-scope token, read for each status and runner list (apps/cli/src/shadow-pull-client.ts).
  "FLEET_SHADOW_PULL_READ_TOKEN_FILE",
  "FLEET_TEST_SECRET",
  "PASSWORD",
  "SSH_AUTH_SOCK",
  "NEXT_PUBLIC_FLEET_API_TOKEN",
  "NEXT_PUBLIC_TOKEN_FILE",
]);
const CREDENTIAL_SHAPE =
  /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH/;

const NAME = "[A-Za-z_][A-Za-z0-9_]*";
const UPPER = "[A-Z][A-Z0-9_]*";
const Q = "['\"`]";
const PATTERNS = [
  // process.env.NAME, process.env?.NAME, import.meta.env.NAME
  new RegExp(`(?:process|import\\.meta)\\.env\\??\\.(${NAME})`, "g"),
  // process.env['NAME']
  new RegExp(
    `(?:process|import\\.meta)\\.env\\??\\.?\\[\\s*${Q}(${NAME})${Q}\\s*\\]`,
    "g",
  ),
  // an environment record passed around: env.NAME, runnerEnv?.NAME, capturedEnv.NAME
  new RegExp(`\\b\\w*[eE]nv\\??\\.(${UPPER})\\b`, "g"),
  // env['NAME']
  new RegExp(`\\b\\w*[eE]nv\\??\\.?\\[\\s*${Q}(${UPPER})${Q}\\s*\\]`, "g"),
  // (process.env as Record<string, string>).NAME
  new RegExp(`process\\.env\\s+as\\s+[^)]*\\)\\??\\.(${NAME})`, "g"),
  // readEnvironmentValue(env, 'NAME') and similar helpers (not errorEnvelope(event, 'CODE'))
  new RegExp(
    `\\b\\w*[eE]nv(?!elope)\\w*\\(\\s*[\\w.]+\\s*,\\s*${Q}(${UPPER})${Q}`,
    "g",
  ),
];
// const { A, B: b } = process.env
const DESTRUCTURE = /\{([^{}]*)\}\s*=\s*process\.env\b/g;
// Allow-list arrays of names: RUNNER_ENV_ALLOWLIST = ['PATH', ...], ROUTING_ENV_VARS = [...]
const NAME_ARRAY =
  /\b[A-Z][A-Z0-9_]*(?:ENV|VARS)[A-Z0-9_]*\b[^=\n]*=\s*(?:Object\.freeze\()?\[([^\]]*)\]/g;
const QUOTED_UPPER = new RegExp(`${Q}(${UPPER})${Q}`, "g");

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path.join(dir, entry.name));
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
      yield path.join(dir, entry.name);
    }
  }
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.codePointAt(i) === 10) line += 1;
  return line;
}

/** name -> first `file:line` that reads it */
const reads = new Map();
function record(name, file, text, index) {
  if (!reads.has(name))
    reads.set(name, `${path.relative(root, file)}:${lineOf(text, index)}`);
}

for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(root, dir))) {
    const text = readFileSync(file, "utf8");
    for (const pattern of PATTERNS) {
      for (const m of text.matchAll(pattern)) record(m[1], file, text, m.index);
    }
    for (const m of text.matchAll(DESTRUCTURE)) {
      for (const part of m[1].split(",")) {
        const name = part
          .split(":")[0]
          .split("=")[0]
          .replace(/\.\.\..*/, "")
          .trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
          record(name, file, text, m.index);
      }
    }
    for (const m of text.matchAll(NAME_ARRAY)) {
      for (const q of m[1].matchAll(QUOTED_UPPER))
        record(q[1], file, text, m.index);
    }
  }
}

let turbo;
try {
  turbo = JSON.parse(readFileSync(path.join(root, "turbo.json"), "utf8"));
} catch (error) {
  console.error(`check-turbo-env: cannot read turbo.json: ${error.message}`);
  process.exit(2);
}

// Every declared name, by kind, from the root turbo.json and every package's own turbo.json.
// Wildcards (NEXT_PUBLIC_*) match by prefix; a leading "!" excludes.
const hashed = [...(turbo.globalEnv ?? [])];
const passed = [...(turbo.globalPassThroughEnv ?? [])];
const configs = [turbo];
for (const dir of SCAN_DIRS) {
  let entries = [];
  try {
    entries = readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    // no such directory
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, dir, entry.name, "turbo.json");
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      configs.push(JSON.parse(text));
    } catch (error) {
      console.error(
        `check-turbo-env: cannot parse ${path.relative(root, file)}: ${error.message}`,
      );
      process.exit(2);
    }
  }
}
for (const config of configs) {
  for (const task of Object.values(config.tasks ?? {})) {
    hashed.push(...(task.env ?? []));
    passed.push(...(task.passThroughEnv ?? []));
  }
}
const matches = (patterns, name) =>
  patterns.some(
    (p) =>
      !p.startsWith("!") &&
      (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : p === name),
  );

const findings = [];
if (turbo.envMode !== "strict")
  findings.push('turbo.json: envMode must be "strict"');
for (const p of [...hashed, ...passed]) {
  const bare = p.replace(/^!/, "").replace(/\*$/, "");
  if (
    !p.startsWith("!") &&
    (CREDENTIAL.has(bare) || CREDENTIAL_SHAPE.test(bare))
  ) {
    findings.push(
      `turbo.json declares credential-shaped variable ${p}; leave it undeclared so no task receives it`,
    );
  }
}
for (const name of [...reads.keys()].sort(byCodeUnit)) {
  const where = reads.get(name);
  const declared = matches(hashed, name) || matches(passed, name);
  if (CREDENTIAL.has(name)) continue; // must stay undeclared; checked above
  if (RUNTIME_ONLY.has(name)) {
    if (declared)
      findings.push(
        `${name} is declared in turbo.json and listed RUNTIME_ONLY in this script; keep one (${where})`,
      );
    continue;
  }
  if (!declared) {
    const hint = CREDENTIAL_SHAPE.test(name)
      ? "add it to CREDENTIAL in this script"
      : "declare it in turbo.json env, or list it in RUNTIME_ONLY with a reason";
    findings.push(`${name} is read (${where}) but not declared: ${hint}`);
  }
}
for (const name of [...RUNTIME_ONLY, ...CREDENTIAL].sort(byCodeUnit)) {
  if (!reads.has(name))
    findings.push(
      `${name} is listed in this script but no longer read under apps/ or packages/; remove it`,
    );
}

if (findings.length > 0) {
  for (const f of findings) console.error(`check-turbo-env: ${f}`);
  process.exit(1);
}
console.log(
  `check-turbo-env: ok, ${reads.size} variable name(s) read, each declared or reviewed`,
);
