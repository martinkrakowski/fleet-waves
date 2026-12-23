#!/bin/sh
# Tests for .github/workflows/gate.yml: which pull requests run the full suites, and under which check name the
# aggregate job reports. The real `run` blocks are read out of the workflow and executed against a throwaway git
# repository, so a changed rule fails here. Skips (exit 0) when node is missing.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
if ! command -v node >/dev/null 2>&1; then echo 'skip gate-workflow-train-code tests: node is not installed'; exit 0; fi
T=$(mktemp -d "${TMPDIR:-/tmp}/gate-workflow-test.XXXXXX") || exit 1
trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s: want [%s], got [%s]\n' "$1" "$3" "$2"; fails=$((fails + 1)); fi; }

( cd "$here" && node -e '
const fs = require("node:fs"); const yaml = require("js-yaml");
const jobs = yaml.load(fs.readFileSync(".github/workflows/gate.yml", "utf8")).jobs;
const out = process.argv[1];
const put = (name, value) => fs.writeFileSync(out + "/" + name, String(value));
put("classify.sh", jobs.changes.steps.find((s) => s.id === "classify").run);
put("aggregate.sh", jobs.gate.steps[0].run);
put("gate-name", jobs.gate.name); put("gate-if", jobs.gate.if); put("gate-needs", jobs.gate.needs.join(" "));
put("test-if", jobs["build-test"].steps.find((s) => (s.run ?? "").includes("test-groups.mjs run")).if);
const all = yaml.load(fs.readFileSync(".github/workflows/gate.yml", "utf8")); const pr = (all.on ?? all[true]).pull_request;
put("events", pr === null ? "default" : JSON.stringify(pr));
const runs = (w) => Object.values(w.jobs).flatMap((j) => j.steps ?? []).map((s) => s.run ?? "").join("\n");
const code = yaml.load(fs.readFileSync(".github/workflows/gate-train-code.yml", "utf8"));
put("code-types", (code.on ?? code[true]).pull_request.types.join(" "));
put("title-in-run", /\$\{\{[^}]*title/i.test(runs(all) + runs(code)));
put("code-names", Object.entries(code.jobs).map(([id, j]) => j.name ?? id).join(" "));
const start = Object.values(code.jobs)[0]; put("rerun.sh", start.steps[0].run);
put("group", all.concurrency.group);
// The longest a run can take by its own job limits, against the longest the suffix workflow waits for it.
const chain = (id) => jobs[id]["timeout-minutes"] + Math.max(0, ...[jobs[id].needs ?? []].flat().map(chain));
put("run-minutes", Math.max(...Object.keys(jobs).map(chain)));
put("wait-minutes", Number(/seq 1 (\d+)/.exec(start.steps[0].run)[1]) * 15 / 60); put("start-minutes", start["timeout-minutes"]);
put("tests-if", jobs.tests.if); put("shell-if", jobs.shell.if); put("e2e-if", jobs.e2e.if); put("sync-if", jobs.sync.if);
' "$T" ) || { echo 'FAIL could not read the workflow'; exit 1; }

R=$T/repo
git init -q -b main "$R"
git -C "$R" config user.name Test; git -C "$R" config user.email test@example.invalid
commit() { mkdir -p "$R/$(dirname "$1")"; echo "$2" >> "$R/$1"; git -C "$R" add -A; git -C "$R" commit -qm "$1"; git -C "$R" rev-parse HEAD; }
base=$(commit src/a.ts base)
git -C "$R" checkout -q -b lane; lane=$(commit src/b.ts lane)
git -C "$R" checkout -q -b docs main; docs=$(commit docs/a.md docs)

# classify <head> [VAR=value ...]: prints "<docs_only> <withheld>". The defaults are a train candidate's first run.
classify() {
  c_head=$1; shift; : > "$T/output"
  ( cd "$R" && env EVENT=pull_request BASE="$base" HEAD="$c_head" BASE_REF=main HEAD_REF=fleet/run-01ABC SAME_REPO=true ATTEMPT=1 \
      TITLE='Fleet work order wo-x [train]' GITHUB_OUTPUT="$T/output" "$@" bash -e "$T/classify.sh" >/dev/null 2>&1 )
  printf '%s %s' "$(sed -n 's/^docs_only=//p' "$T/output")" "$(sed -n 's/^withheld=//p' "$T/output")"
}
full='false false'
check 'a candidate first run is withheld'               "$(classify "$lane")" 'false true'
check 'no suffix is a full run'                         "$(classify "$lane" TITLE='Fleet work order wo-x')" "$full"
for t in 'a [Train]' 'a[train]' 'a [train] ' 'a [train].' '[train] a' 'a [ train]' 'a (train)' '[train]' ''; do
  check "malformed suffix is a full run: '$t'"          "$(classify "$lane" TITLE="$t")" "$full"
done
check 'a title is data, never a command'                "$(classify "$lane" TITLE='$(touch '"$T"'/pwned) `touch '"$T"'/pwned`; exit 1 [train]') $([ -e "$T/pwned" ] && echo ran)" 'false true '
check 'a re-run is a full run'                          "$(classify "$lane" ATTEMPT=2)" "$full"
check 'a helper branch is a full run'                   "$(classify "$lane" HEAD_REF=helper/x)" "$full"
check 'a batch branch is a full run'                    "$(classify "$lane" HEAD_REF=train/batch-main-1-2)" "$full"
check 'a name that only contains the prefix is full'    "$(classify "$lane" HEAD_REF=x/fleet/run-1)" "$full"
check 'a fork is a full run'                            "$(classify "$lane" SAME_REPO=false)" "$full"
check 'an unreadable head repository is a full run'     "$(classify "$lane" SAME_REPO=)" "$full"
check 'another base is a full run'                      "$(classify "$lane" BASE_REF=chain/x)" "$full"
check 'a push is a full run'                            "$(classify "$lane" EVENT=push)" "$full"
check 'a manual run is a full run'                      "$(classify "$lane" EVENT=workflow_dispatch)" "$full"
check 'an unreadable head is a full run'                "$(classify 0000000000000000000000000000000000000000)" "$full"
check 'documents only keeps its own rule'               "$(classify "$docs")" 'true false'
check 'documents only holds for main alone'             "$(classify "$docs" BASE_REF=chain/x)" "$full"

# aggregate <withheld> <docs_only> <changes> <build-test> <tests> <sync> <shell> <e2e>: the exit code of the aggregate step.
aggregate() { env WITHHELD="$1" DOCS_ONLY="$2" CHANGES="$3" BUILD_TEST="$4" TESTS="$5" SYNC="$6" SHELL_SHARDS="$7" E2E="$8" bash -e "$T/aggregate.sh" >/dev/null 2>&1; echo $?; }
s=success; k=skipped
check 'full run, all green'                             "$(aggregate false false $s $s $s $s $s $s)" 0
check 'full run never accepts a skipped tests job'      "$(aggregate false false $s $s $k $s $s $s)" 1
check 'full run never accepts a skipped shell job'      "$(aggregate false false $s $s $s $s $k $s)" 1
check 'full run never accepts a skipped e2e job'        "$(aggregate false false $s $s $s $s $s $k)" 1
check 'withheld run accepts the three skipped suites'   "$(aggregate true false $s $s $k $s $k $k)" 0
check 'withheld run still needs build-test'             "$(aggregate true false $s $k $k $s $k $k)" 1
check 'withheld run still needs sync'                   "$(aggregate true false $s $s $k failure $k $k)" 1
check 'withheld run does not accept a cancelled suite'  "$(aggregate true false $s $s $k $s $k cancelled)" 1
check 'a failed classification accepts no skip'         "$(aggregate '' '' failure $k $k $s $k $k)" 1

# The name and the skips must read the same output: a run that skips a suite for deferral can never be called `gate`.
D="needs.changes.outputs.withheld"
check 'the aggregate name'           "$(cat "$T/gate-name")" "\${{ $D == 'true' && 'gate-withheld' || 'gate' }}"
check 'the aggregate always runs'    "$(cat "$T/gate-if")" '${{ always() }}'
check 'the aggregate needs them all' "$(cat "$T/gate-needs")" 'changes build-test tests sync shell e2e'
check 'the test step condition'      "$(cat "$T/test-if")" "\${{ $D != 'true' }}"
check 'the tests job condition'      "$(cat "$T/tests-if")" "\${{ needs.changes.outputs.docs_only != 'true' && $D != 'true' }}"
check 'the shell job condition'      "$(cat "$T/shell-if")" "\${{ needs.changes.outputs.docs_only != 'true' && $D != 'true' }}"
check 'the e2e job condition'        "$(cat "$T/e2e-if")" "\${{ needs.changes.outputs.docs_only != 'true' && $D != 'true' }}"
check 'sync always runs'             "$(cat "$T/sync-if")" undefined

# A re-run may belong to an older head, so it must not share a concurrency group with a newer head's run.
check 'a re-run has its own concurrency group' "$(cat "$T/group")" "gate-\${{ github.ref }}\${{ github.run_attempt != 1 && format('-rerun-{0}', github.run_id) || '' }}"
check 'the wait outlasts a run at its job limits' "$([ "$(cat "$T/wait-minutes")" -gt "$(cat "$T/run-minutes")" ] && echo yes)" yes
check 'and the job outlasts the wait'             "$([ "$(cat "$T/start-minutes")" -gt "$(cat "$T/wait-minutes")" ] && echo yes)" yes

check 'edits never start the gate workflow' "$(cat "$T/events")" default
check 'the suffix workflow listens to edits' "$(cat "$T/code-types")" edited
check 'and reports no required check'        "$(cat "$T/code-names")" start-full-gate
check 'no title is spliced into a script'    "$(cat "$T/title-in-run")" false

# start <old title> <new title> <run line> <jobs>: <jobs> is the answer itself, or the API's JSON for the
# real filter. Prints the exit code and the runs the suffix workflow asked to re-run.
mkdir -p "$T/bin"; printf '#!/bin/sh\nexit 0\n' > "$T/bin/sleep"
cat > "$T/bin/gh" <<'G'
#!/bin/sh
case "$1 $2" in
  "run list") if [ -n "${LATER:-}" ] && [ -e "$CALLS.listed" ]; then echo "$LATER"; else echo "$RUN"; fi; : > "$CALLS.listed" ;;
  "run rerun") echo "$3" >> "$CALLS"; [ -z "${REFUSE:-}" ] || { REFUSE=; exit 1; } ;;
  "api "*/pulls/*) echo "${CURRENT:-abc}" ;;
  "api "*) case "$JOB" in '{'*) while [ "$1" != --jq ]; do shift; done; printf '%s' "$JOB" | jq -r "$2" ;; *) echo "$JOB" ;; esac ;;
esac
G
chmod +x "$T/bin/gh" "$T/bin/sleep"
start() {
  : > "$T/calls"; rm -f "$T/calls.listed"
  env PATH="$T/bin:$PATH" CALLS="$T/calls" OLD_TITLE="$1" TITLE="$2" RUN="$3" JOB="$4" REPO=o/r NUMBER=5 HEAD=abc BRANCH=fleet/run-1 bash -e "$T/rerun.sh" >/dev/null 2>&1
  printf '%s:%s' "$?" "$(tr '\n' ' ' < "$T/calls")"
}
check 'removing the suffix starts the full run'      "$(start 'a [train]' 'a' '7 completed' true)" '0:7 '
check 'another title edit starts nothing'            "$(start 'a' 'b' '7 completed' true)" '0:'
check 'an edit that keeps the suffix starts nothing' "$(start 'a [train]' 'b [train]' '7 completed' true)" '0:'
check 'adding the suffix starts nothing'             "$(start 'a' 'a [train]' '7 completed' true)" '0:'
check 'a head that had its full run is left alone'   "$(start 'a [train]' 'a' '7 completed' false)" '0:'
if command -v jq >/dev/null 2>&1; then
  joblist() { printf '{"jobs":[{"name":"changes","conclusion":"%s"},{"name":"sync","conclusion":"%s"},{"name":"%s","conclusion":"%s"}]}' "$1" "$2" "$3" "$4"; }
  check 'the filter: a withheld run is re-run'          "$(start 'a [train]' 'a' '7 completed' "$(joblist success success gate-withheld success)")" '0:7 '
  check 'the filter: a green full run is left alone'    "$(start 'a [train]' 'a' '7 completed' "$(joblist success success gate success)")" '0:'
  check 'the filter: a red full run is left alone'      "$(start 'a [train]' 'a' '7 completed' "$(joblist success failure gate failure)")" '0:'
  check 'the filter: a failed classification is re-run' "$(start 'a [train]' 'a' '7 completed' "$(joblist failure success gate failure)")" '0:7 '
else
  echo 'skip the job filter checks: jq is not installed'
fi
LATER='7 completed'; export LATER
check 'a full run in progress is awaited, not repeated' "$(start 'a [train]' 'a' '7 in_progress' false)" '0:'
check 'a withheld run in progress is awaited, then re-run' "$(start 'a [train]' 'a' '7 in_progress' true)" '0:7 '
unset LATER
CURRENT=def; export CURRENT
check 'a head that moved since is left alone'        "$(start 'a [train]' 'a' '7 completed' true)" '0:'
unset CURRENT
check 'a run that never completes fails visibly'     "$(start 'a [train]' 'a' '7 in_progress' true)" '1:'

[ "$fails" = 0 ] && echo 'all gate workflow train code tests passed' || { echo "$fails failure(s)"; exit 1; }
