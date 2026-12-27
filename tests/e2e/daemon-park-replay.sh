#!/bin/sh
# Helpers for tests/e2e-daemon-tick.test.sh. Source this file; it defines
# functions only and runs nothing.
#
# Three seams, all against the built output (`yarn build` first):
#   - `daemon tick` runs through `runCli` with a runtime built by
#     `createFleetCliRuntime`, because `runGhSubprocess` never searches PATH
#     (S4036): the fake `gh` is passed as `ghBinaryCandidates`. The runner is a
#     small ESM program run with `node --input-type=module` (`run_tick`).
#   - `merge enqueue|list`, `daemon pause|resume|status` and `conductor halt`
#     run through `node apps/cli/dist/bin.js --state-dir <dir>` (`fleet_cli`).
#   - the decision rows that `daemon tick` cannot reach today are driven
#     straight through `decideMergeStep` and `RunMergePassUseCase`
#     (`decide`, `pass_probe`).
#
# Only fixtures are written: no credential, token, host name or port appears in
# any file this library creates.

ROOT=${ROOT:-$(cd "$(dirname "$0")/.." && pwd)}
FAKE_GH=$ROOT/tests/e2e/fake-gh.sh
CLI_BIN=$ROOT/apps/cli/dist/bin.js

REPLAY_OWNER=fleet-org
REPLAY_REPO=alpha
REPLAY_HEAD=0123456789abcdef0123456789abcdef01234567
REPLAY_WORK=''

# The state lives in memory where the host has /dev/shm. A tick gives a lease release 2 s, and the
# release syncs a file and its folder: on a disk that other work keeps busy that takes longer, and a
# tick whose job did all its work is then refused. What a disk does is not what these tests prove.
replay_init() {
  replay_base=${TMPDIR:-/tmp}
  [ -d /dev/shm ] && [ -w /dev/shm ] && replay_base=/dev/shm
  REPLAY_WORK=$(mktemp -d "$replay_base/fleet-daemon-e2e.XXXXXX") || return 1
}

replay_cleanup() {
  [ -n "$REPLAY_WORK" ] && rm -rf "$REPLAY_WORK"
}

# A fresh state directory, fake-gh directory, call log and installation path.
new_scenario() {
  scenario_dir=$REPLAY_WORK/$1
  rm -rf "$scenario_dir"
  mkdir -p "$scenario_dir/state" "$scenario_dir/gh"
  STATE_DIR=$scenario_dir/state
  GH_DIR=$scenario_dir/gh
  GH_LOG=$scenario_dir/gh.log
  INSTALL_FILE=$scenario_dir/fleet.json
  : >"$GH_LOG"
  export FLEET_FAKE_GH_DIR=$GH_DIR FLEET_FAKE_GH_LOG=$GH_LOG
  unset FLEET_FAKE_GH_FORBID_WRITES FLEET_E2E_NOW FLEET_E2E_NOTIFIER
  FLEET_E2E_SKEW_FILE=$GH_DIR/clock.skew_ms
  export FLEET_E2E_SKEW_FILE
}

# A valid v2 installation with one merge repository. $1 shadow, $2 unattended,
# $3 updateBranch (true|false), $4 veto mode (off|shadow|live; default off).
write_installation() {
  veto_mode=${4:-off}
  cat >"$INSTALL_FILE" <<EOF
{
  "schemaVersion": 2,
  "hosts": {
    "lane-host": {
      "transport": "local",
      "worktreeRoot": "/srv/fleet/worktrees",
      "roles": ["orchestrator", "lane-runner"],
      "runner": {
        "kind": "opencode",
        "port": 46000,
        "capabilities": {
          "networkEgressRestricted": true,
          "cpuAndMemoryLimited": true,
          "processTreeTermination": true,
          "filesystemScope": "scoped-worktree"
        },
        "maxLanes": 2
      }
    }
  },
  "tools": ["opencode"],
  "seats": [
    { "id": "implementer", "tool": "opencode", "model": "example-provider/example-model", "roles": ["implementer"], "costClass": "plan-quota" }
  ],
  "chains": { "implementer": [{ "seatId": "implementer" }] },
  "policy": {
    "merge": {
      "repos": {
        "$REPLAY_OWNER/$REPLAY_REPO": {
          "projectId": "proj-alpha",
          "shadow": $1,
          "unattended": $2,
          "updateBranch": $3,
          "requiredContexts": ["gate"],
          "veto": { "mode": "$veto_mode" }
        }
      }
    }
  },
  "shelf": { "provider": "local" },
  "forge": { "mode": "github", "owner": "$REPLAY_OWNER", "repo": "$REPLAY_REPO" },
  "verification": { "procedures": { "gate": { "command": "yarn", "args": ["test"] } } }
}
EOF
}

write_invalid_installation() {
  printf '{ this is not json\n' >"$INSTALL_FILE"
}

# Print `$2` (a JS expression over `d`) evaluated against the JSON text `$1`.
json_eval() {
  FLEET_E2E_JSON=$1 FLEET_E2E_EXPR=$2 node -e '
    const d = JSON.parse(process.env.FLEET_E2E_JSON);
    const v = new Function("d", "return (" + process.env.FLEET_E2E_EXPR + ")")(d);
    process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
  ' 2>/dev/null
}

# The same over a JSON file.
file_eval() {
  json_eval "$(cat "$1" 2>/dev/null)" "$2"
}

# One GraphQL answer file. $1 path, $2 head oid, $3 mergeStateStatus, $4 gate
# conclusion (SUCCESS, FAILURE, SKIPPED, NEUTRAL, or none for no gate node),
# $5 unresolved thread count.
write_pr_fixture() {
  nodes=''
  if [ "$4" != none ]; then
    nodes="{\"__typename\":\"CheckRun\",\"name\":\"gate\",\"status\":\"COMPLETED\",\"conclusion\":\"$4\"}"
  fi
  threads=''
  count=0
  while [ "$count" -lt "$5" ]; do
    threads="$threads${threads:+,}{\"isResolved\":false}"
    count=$((count + 1))
  done
  cat >"$1" <<EOF
{"data":{"repository":{"pullRequest":{"state":"OPEN","headRefOid":"$2","mergeStateStatus":"$3","baseRefName":"main","statusCheckRollup":{"contexts":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[$nodes]}},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[$threads]}}}}}
EOF
}

# The default pull request answer every scenario starts from: green and clean.
use_green_pr() {
  write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" CLEAN SUCCESS 0
}

fleet_cli() {
  node "$CLI_BIN" --state-dir "$STATE_DIR" "$@"
}

enqueue_pr() {
  fleet_cli merge enqueue --repository "$REPLAY_OWNER/$REPLAY_REPO" --pull-request "$1" --head "${2:-$REPLAY_HEAD}" --tier 0
}

# Run one `daemon tick` through the built runCli. Output goes to $TICK_OUT, the
# exit code to $TICK_RC. FLEET_E2E_NOW pins the daemon clock; without it the
# clock is the real one plus the milliseconds the fake gh copied into
# clock.skew_ms (a probe that "took" long). FLEET_E2E_NOTIFIER=delivered
# answers the merge-event notification port, whose real adapter refuses until
# lane DT12 lands.
run_tick() {
  TICK_OUT=$REPLAY_WORK/tick.out
  tick_exec "$TICK_OUT" "$@"
  TICK_RC=$(cat "$TICK_OUT.rc")
  TICK_JSON=$(tail -n 1 "$TICK_OUT")
}

# The tick itself, so two can run at once: stdout to $1, stderr to $1.err, the
# exit code to $1.rc. The remaining arguments follow `daemon tick`.
tick_exec() {
  tick_out=$1
  shift
  FLEET_E2E_ROOT=$ROOT FLEET_E2E_STATE_DIR=$STATE_DIR FLEET_E2E_INSTALL=$INSTALL_FILE \
    FLEET_E2E_GH=$FAKE_GH FLEET_AUDIBLE_ALERT='' \
    node --input-type=module - "$@" >"$tick_out" 2>"$tick_out.err" <<'EOF'
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const env = process.env;
const root = env.FLEET_E2E_ROOT;
const { runCli } = await import(pathToFileURL(`${root}/apps/cli/dist/index.js`).href);
const { createFleetCliRuntime } = await import(pathToFileURL(`${root}/apps/cli/dist/composition.js`).href);
const { loadInstallation } = await import('@fleet/installation');
const { MergeNotificationAdapter } = await import('@fleet/work-execution');

if (env.FLEET_E2E_NOTIFIER === 'delivered') {
  MergeNotificationAdapter.prototype.notifyMergeEvent = async () => ({ outcome: 'notified' });
}

// Arrow functions everywhere: the shell-interpreter check forbids the
// `function` keyword even inside this heredoc.
const readSkewMs = () => {
  try {
    return Number(readFileSync(env.FLEET_E2E_SKEW_FILE, 'utf8')) || 0;
  } catch {
    return 0;
  }
};

const now = () => {
  if (env.FLEET_E2E_NOW) {
    return env.FLEET_E2E_NOW;
  }
  return new Date(Date.now() + readSkewMs()).toISOString();
}

const loaded = loadInstallation({ file: env.FLEET_E2E_INSTALL, env: {} });
const options = {
  stateDir: env.FLEET_E2E_STATE_DIR,
  loadInstallationForMergePolicy: () => loaded,
  ghBinaryCandidates: [env.FLEET_E2E_GH],
  daemonNow: now,
  daemonSleep: async () => {},
};
if (loaded.status !== 'invalid') {
  options.installation = loaded.installation;
}
const runtime = createFleetCliRuntime(options);
const io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};
const code = await runCli(['daemon', 'tick', ...process.argv.slice(2)], io, runtime);
process.exitCode = code;
EOF
  echo $? >"$tick_out.rc"
}

# The merge-pass job object of the last tick's JSON line.
tick_job() {
  json_eval "$TICK_JSON" "d.jobs.find((j) => j.jobId.startsWith('merge-pass:'))"
}

tick_job_field() {
  json_eval "$(tick_job)" "d.$1"
}

# The live (else latest) queue record of pull request $1, field $2.
queue_field() {
  file_eval "$STATE_DIR/merge-queue.json" "(() => {
    const all = d.filter((r) => r.pullRequest === $1);
    const live = all.filter((r) => !['merged', 'dropped', 'superseded'].includes(r.state));
    const r = live.length > 0 ? live[live.length - 1] : all[all.length - 1];
    return r === undefined ? null : r.$2;
  })()"
}

# Rewrite the attempt counter of pull request $1 (a stand-in for earlier parks).
set_attempt() {
  FLEET_E2E_FILE=$STATE_DIR/merge-queue.json FLEET_E2E_PR=$1 FLEET_E2E_ATTEMPT=$2 node -e '
    const fs = require("node:fs");
    const file = process.env.FLEET_E2E_FILE;
    const records = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const r of records) {
      if (r.pullRequest === Number(process.env.FLEET_E2E_PR)) r.attempt = Number(process.env.FLEET_E2E_ATTEMPT);
    }
    fs.writeFileSync(file, JSON.stringify(records));
  '
}

# Journal entries whose key contains $1, as a JSON array (run-journal.json).
# Reads the snapshot only: it does not see a run-journal.json.tail. Run journal tail appends are off unless
# FLEET_RUN_JOURNAL_TAIL_APPEND=1, which this replay never sets, so the snapshot is complete here.
journal_entries() {
  if [ ! -f "$STATE_DIR/run-journal.json" ]; then
    echo '[]'
    return 0
  fi
  file_eval "$STATE_DIR/run-journal.json" "(Array.isArray(d) ? d : (d.entries || [])).filter((e) => e.key.includes('$1'))"
}

# Count of fake gh calls whose argv line contains $1.
gh_calls() {
  grep -c -- "$1" "$GH_LOG" 2>/dev/null || true
}

# The ISO instant $2 milliseconds after $1.
iso_plus() {
  node -e 'process.stdout.write(new Date(Date.parse(process.argv[1]) + Number(process.argv[2])).toISOString())' "$1" "$2"
}

# The `<pr> <headOid>` pairs of every shadow `would-merge` dry-run in the
# journal, sorted, one per line (§4.3(1): the set the bridge is compared with).
would_merge_pairs() {
  file_eval "$STATE_DIR/run-journal.json" "d.filter((e) => e.kind === 'result' && e.outcome === 'dry-run' && e.reasonCode === 'would-merge').map((e) => e.key.split('/')[2] + ' ' + e.linkedId).sort().join('\n')"
}

# The §4.3(1) comparison: the shadow `would-merge` set against a bridge merge
# list file (`<pr> <headOid>` per line). Prints `match` and returns 0, or
# `divergence` with the pairs only one side holds and returns 1.
shadow_divergence() {
  would_merge_pairs | sed '/^$/d' | sort -u >"$REPLAY_WORK/shadow.pairs"
  sed '/^$/d' "$1" | sort -u >"$REPLAY_WORK/bridge.pairs"
  if cmp -s "$REPLAY_WORK/shadow.pairs" "$REPLAY_WORK/bridge.pairs"; then
    echo match
    return 0
  fi
  echo 'divergence: the shadow would-merge set differs from the bridge merge list'
  comm -23 "$REPLAY_WORK/shadow.pairs" "$REPLAY_WORK/bridge.pairs" | sed 's/^/only-shadow /'
  comm -13 "$REPLAY_WORK/shadow.pairs" "$REPLAY_WORK/bridge.pairs" | sed 's/^/only-bridge /'
  return 1
}

# The shared JS of the two direct seams. Mode `decide` prints one
# decideMergeStep decision; mode `pass` runs RunMergePassUseCase over fake
# ports and prints its report plus what the ports saw. Both read one JSON spec
# from FLEET_E2E_SPEC.
DIRECT_SEAM_JS=$(cat <<'EOF'
const wex = await import('@fleet/work-execution');
const spec = JSON.parse(process.env.FLEET_E2E_SPEC || '{}');
const NOW = spec.now || '2026-12-05T12:00:00.000Z';
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OWNER = 'fleet-org';
const REPO = 'alpha';
const DIGEST = wex.sha256HexDigest(`${OWNER}/${REPO}`).slice(0, 12);

const baseEntry = () => {
  return {
    version: 1, entryId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', repository: { owner: OWNER, repo: REPO },
    repoDigest: DIGEST, pullRequest: 1, headOid: HEAD, state: 'queued', reason: null, attempt: 0,
    notBeforeIso: null, enqueuedAtIso: NOW, enqueuedBy: 'conductor', supersedes: null, runId: null,
    attemptId: null, workOrderId: null, tier: 0, verifiedHeadOid: null, verifiedBy: null,
    policyRevision: null, premergeReceiptHeadOid: null, veto: null, mergeCommitOid: null,
    mergedAtIso: null, revision: 1,
  };
}

const baseFacts = () => {
  return {
    halted: false, paused: false, isQueueHead: true,
    pr: { status: 'open', headOid: HEAD, mergeStateStatus: 'CLEAN' },
    reReadHeadOid: HEAD, headObservedAtIso: NOW,
    contexts: { gate: { state: 'success', creatorLogin: null } },
    unresolvedThreads: { status: 'known', count: 0 }, updatesInLastHour: 0,
    premergeCarry: { status: 'unknown' }, disjointness: 'not-applicable',
    macosVerification: { status: 'none' }, observedBaseBranch: 'main',
  };
}

const basePolicy = () => {
  return {
    policyRevision: '0123456789ab', shadow: false, unattended: true, requiredContexts: ['gate'],
    updateBranch: false, macosProcedure: null, maxAttempts: 9,
    checksGraceMinutes: { gate: 5, premerge: 5 }, veto: { mode: 'off', holdConfidence: 0.8 },
  };
}

const throwingEntry = () => {
  const hostile = baseEntry();
  Object.defineProperty(hostile, 'state', { enumerable: true, get() { throw new Error('hostile getter'); } });
  return hostile;
}

const buildInputs = () => {
  const entry = { ...baseEntry(), ...(spec.entry || {}) };
  const facts = { ...baseFacts(), ...(spec.facts || {}) };
  const policy = { ...basePolicy(), ...(spec.policy || {}) };
  if (spec.hostile === 'null-entry') return { entry: null, facts, policy };
  if (spec.hostile === 'throwing-getter') return { entry: throwingEntry(), facts, policy };
  if (spec.hostile === 'null-head') return { entry, facts: { ...facts, pr: { status: 'open', headOid: null, mergeStateStatus: 'CLEAN' } }, policy };
  return { entry, facts, policy };
}

const runDecide = () => {
  const { entry, facts, policy } = buildInputs();
  process.stdout.write(JSON.stringify(wex.decideMergeStep(entry, facts, policy, NOW)));
}

const runPass = async () => {
  const entry = { ...baseEntry(), ...(spec.entry || {}) };
  const calls = { forgeReads: 0, queueWrites: 0, notifications: 0 };
  const deps = {
    queue: { listMergeEntries: async () => [entry] },
    forgeRead: {
      isConfigured: () => true,
      readForgeMerge: async () => {
        calls.forgeReads += 1;
        return {
          outcome: 'ok', prState: 'open', liveHeadSha: HEAD, mergeState: 'clean', baseRef: 'main',
          contexts: [{ name: 'gate', state: 'FAILURE', isGreen: false, creatorLogin: null }],
          unresolvedThreads: 0,
        };
      },
    },
    verification: {},
    journal: { append: async () => ({ outcome: 'appended' }), listForKey: async () => [], listForKeyPrefix: async () => [] },
    halt: { read: async () => ({ state: 'clear', record: null }) },
    isProxy: (await import('node:util')).types.isProxy,
    newUlid: () => '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    nowIso: () => NOW,
  };
  if (spec.queueWriter) {
    deps.queueWriter = { applyMergeTransition: async () => { calls.queueWrites += 1; return { outcome: 'applied', record: entry }; } };
  }
  if (spec.notifier) {
    deps.notifier = { notifyMergeEvent: async () => { calls.notifications += 1; return { outcome: 'notified' }; } };
  }
  const deadlineIso = new Date(Date.parse(NOW) + (spec.deadlineMs ?? 60000)).toISOString();
  const result = await new wex.RunMergePassUseCase(deps).runMergePass({
    repository: { owner: OWNER, repo: REPO }, repoDigest: DIGEST, projectId: 'proj-alpha',
    policy: { ...basePolicy(), ...(spec.policy || {}) }, deadlineIso,
  });
  process.stdout.write(JSON.stringify({ result, calls }));
}

if (process.env.FLEET_E2E_SEAM === 'pass') {
  await runPass();
} else {
  runDecide();
}
EOF
)

# One decideMergeStep decision for the JSON spec $1, printed as JSON.
decide() {
  FLEET_E2E_SPEC=$1 FLEET_E2E_SEAM=decide node --input-type=module -e "$DIRECT_SEAM_JS" 2>&1
}

# One RunMergePassUseCase run over fake ports for the JSON spec $1.
pass_probe() {
  FLEET_E2E_SPEC=$1 FLEET_E2E_SEAM=pass node --input-type=module -e "$DIRECT_SEAM_JS" 2>&1
}
