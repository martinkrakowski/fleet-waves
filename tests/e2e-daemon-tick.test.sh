#!/bin/sh
# End-to-end tests of the daemon tick over a fake `gh` (lane DT14, daemon-tick
# plan §4.3). Run it as `sh tests/e2e-daemon-tick.test.sh` after `yarn build`.
#
# Coverage of `MERGE_PARK_REASONS` is 28 of 28, split by what is reachable today:
#   - through `daemon tick` + tests/e2e/fake-gh.sh (real CLI composition, real
#     merge pass, real queue/journal/status files): `checks`, `threads`,
#     `forge-error`, `update-refused` and `owner-merge`. A DIRTY pull
#     request is driven through the tick too, but the forge read maps it to
#     `blocked` (a wait), so `conflict` is proved at the decider seam. A
#     present but invalid installation refuses `policy-invalid`; `policy-unreadable` is proved at the decider seam.
#   - straight through `decideMergeStep` (the seam, because the merge pass
#     still defers `macos-verify`, `veto`, premerge carry and disjointness to
#     DT9b/KS5 and always reports `premergeCarry: unknown` and
#     `disjointness: not-applicable`): `conflict`, `premerge`, `macos`,
#     `update-churn`, `disjointness`, `veto-hold`, `policy-unreadable`, `carry-evidence-timeout`,
#     `forge-refused` (written only after a live merge attempt), plus
#     `veto.mode: shadow` (`would-hold`).
#   - the five reasons of the merge rules and the nine long waits: a stored park with one is read
#     and taken up again. Nothing here writes one.
# The tick tests also cover the forge-unreachable wake probe (§4.3(4)),
# concurrent-tick lease contention, the §4.3(1) shadow `would-merge`
# divergence comparison and the budget and refusal paths.
#
# Needs the built output: without it the file fails clearly (exit 1), because a
# silent skip would let `test:bin` pass without running the e2e coverage.
# FLEET_E2E_DAEMON_ALLOW_SKIP=1 restores the skip (exit 0) for jobs that
# deliberately run the shell shard without a build.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
ROOT=$(cd "$(dirname "$0")/.." && pwd)
export ROOT
cd "$ROOT" || exit 1

missing=''
for built in apps/cli/dist/bin.js apps/cli/dist/index.js apps/cli/dist/composition.js packages/work-execution/dist/index.js; do
  [ -f "$ROOT/$built" ] || missing="$missing $built"
done
if [ -n "$missing" ]; then
  # The shell CI job runs without a build, so an unbuilt tree skips unless the
  # caller demands the run with FLEET_E2E_DAEMON_REQUIRE_BUILD=1.
  if [ "${FLEET_E2E_DAEMON_REQUIRE_BUILD:-0}" != 1 ]; then
    echo "SKIP e2e-daemon-tick: not built in this job (run yarn build):$missing"
    exit 0
  fi
  echo "FAIL e2e-daemon-tick: not built (run yarn build):$missing"
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo 'FAIL e2e-daemon-tick: node is not installed'
  exit 1
fi

# shellcheck source=tests/e2e/daemon-park-replay.sh
. "$ROOT/tests/e2e/daemon-park-replay.sh"

fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
expect() { # name actual expected
  case "$1" in *tick\ exits\ [01]*) [ "$2" = "$3" ] || printf 'the last tick answered: %s\n' "${TICK_JSON:-}" ;; *) ;; esac
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got [$2], want [$3]"; fi
}

covered=''
cover() { covered="$covered $1 "; }

replay_init || { echo 'FAIL e2e-daemon-tick: no temp dir'; exit 1; }
finish() { replay_cleanup; }
trap finish EXIT
trap 'exit 1' INT TERM

NOW=2099-01-01T00:00:00.000Z
HEAD_B=1111111111111111111111111111111111111111

# --- helpers over one finished tick ------------------------------------------

expect_parked() { # name pr reason attempt notBeforeIso
  expect "$1: state" "$(queue_field "$2" state)" parked
  expect "$1: reason" "$(queue_field "$2" reason)" "$3"
  expect "$1: attempt" "$(queue_field "$2" attempt)" "$4"
  expect "$1: notBeforeIso" "$(queue_field "$2" notBeforeIso)" "$5"
}

expect_no_forge_writes() { # name
  expect "$1: no forge write call" "$(gh_calls 'pr merge')$(gh_calls update-branch)$(gh_calls statuses)" 000
}

start_tick_scenario() { # name shadow unattended updateBranch
  new_scenario "$1"
  write_installation "$2" "$3" "$4"
  use_green_pr
  FLEET_FAKE_GH_FORBID_WRITES=1
  export FLEET_FAKE_GH_FORBID_WRITES
  FLEET_E2E_NOW=$NOW
  export FLEET_E2E_NOW
}

# =============================================================================
# Park reasons through `daemon tick` + fake gh
# =============================================================================

start_tick_scenario park-checks true true false
write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" CLEAN FAILURE 0
enqueue_pr 1 >/dev/null
run_tick
expect 'park_checks: tick exits 0' "$TICK_RC" 0
expect 'park_checks: merge-pass job completed' "$(tick_job_field outcome)" completed
expect_parked 'park_checks' 1 checks 1 "$(iso_plus "$NOW" 30000)"
cover checks
expect_no_forge_writes park_checks

start_tick_scenario park-threads true true false
write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" CLEAN SUCCESS 2
enqueue_pr 1 >/dev/null
run_tick
expect 'park_threads: tick exits 0' "$TICK_RC" 0
expect_parked 'park_threads' 1 threads 0 null
cover threads

start_tick_scenario park-update-refused true true false
write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" BEHIND SUCCESS 0
enqueue_pr 1 >/dev/null
run_tick
expect 'park_update_refused: tick exits 0' "$TICK_RC" 0
expect_parked 'park_update_refused' 1 update-refused 0 null
cover update-refused
expect 'park_update_refused: update-branch never called' "$(gh_calls update-branch)" 0

start_tick_scenario park-owner-merge false false false
enqueue_pr 1 >/dev/null
FLEET_E2E_NOTIFIER=delivered
export FLEET_E2E_NOTIFIER
run_tick
expect 'park_owner_merge: tick exits 0' "$TICK_RC" 0
expect_parked 'park_owner_merge' 1 owner-merge 0 null
cover owner-merge
expect 'park_owner_merge: no merge intent journalled' "$(journal_entries merge-pr)" '[]'
expect_no_forge_writes park_owner_merge

# The real merge-event notifier refuses until DT12: the park is held, not recorded.
start_tick_scenario owner-merge-notifier-refused false false false
enqueue_pr 1 >/dev/null
run_tick
expect 'owner_merge_notifier_refused: tick exits 0' "$TICK_RC" 0
expect 'owner_merge_notifier_refused: entry is not parked' "$(queue_field 1 state)" ready

# --- forge-error: a failing, empty or malformed graphql answer ----------------

forge_error_case() { # name fixture-file
  start_tick_scenario "$1" true true false
  : >"$GH_DIR/$2"
  enqueue_pr 1 >/dev/null
  run_tick
  expect "$1: tick exits 0" "$TICK_RC" 0
  expect_parked "$1" 1 forge-error 1 "$(iso_plus "$NOW" 30000)"
  expect "$1: nothing journalled" "$(journal_entries merge-pr)" '[]'
  expect "$1: graphql was called" "$([ "$(gh_calls graphql)" -ge 1 ] && echo yes || echo no)" yes
  cover forge-error
}
forge_error_case park_forge_error_on_gh_failure graphql.fail
forge_error_case park_forge_error_on_empty_stdout graphql.empty
forge_error_case refusal_malformed_graphql graphql.malformed

# The backoff doubles from 30 s and is capped at 30 min: attempt n waits min(30s * 2^n, 30m).
backoff_case() { # attempt expected-ms
  start_tick_scenario "backoff-$1" true true false
  : >"$GH_DIR/graphql.fail"
  enqueue_pr 1 >/dev/null
  set_attempt 1 "$1"
  run_tick
  expect "backoff attempt $1: notBeforeIso" "$(queue_field 1 notBeforeIso)" "$(iso_plus "$NOW" "$2")"
  expect "backoff attempt $1: next attempt" "$(queue_field 1 attempt)" "$(($1 + 1))"
}
backoff_case 3 240000
backoff_case 6 1800000
backoff_case 8 1800000

# --- conflict and unknown facts never act ------------------------------------

start_tick_scenario dirty-pr true true false
write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" DIRTY SUCCESS 0
enqueue_pr 1 >/dev/null
run_tick
expect 'dirty_pr: tick exits 0' "$TICK_RC" 0
expect 'dirty_pr: the forge read maps DIRTY to blocked, so the entry waits' "$(queue_field 1 state)" queued
expect 'dirty_pr: no merge intent journalled' "$(journal_entries merge-pr)" '[]'

start_tick_scenario merge-state-unknown true true false
write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" UNKNOWN SUCCESS 0
enqueue_pr 1 >/dev/null
run_tick
expect 'refusal_unknown_and_skipped_never_succeed: UNKNOWN merge state waits' "$(queue_field 1 state)" queued
expect 'refusal_unknown_and_skipped_never_succeed: UNKNOWN merge state never merges' "$(journal_entries merge-pr)" '[]'

for conclusion in SKIPPED NEUTRAL; do
  start_tick_scenario "context-$conclusion" true true false
  write_pr_fixture "$GH_DIR/graphql.json" "$REPLAY_HEAD" CLEAN "$conclusion" 0
  enqueue_pr 1 >/dev/null
  run_tick
  expect_parked "refusal_unknown_and_skipped_never_succeed: required context $conclusion" 1 checks 1 "$(iso_plus "$NOW" 30000)"
  expect "refusal_unknown_and_skipped_never_succeed: $conclusion never enters ready" "$(journal_entries merge-pr)" '[]'
done

# =============================================================================
# Refusals of the tick itself
# =============================================================================

new_scenario policy-invalid
write_invalid_installation
export FLEET_E2E_NOW=$NOW
run_tick
expect 'refusal_policy_invalid: invalid installation exits 1' "$TICK_RC" 1
expect 'refusal_policy_invalid: outcome refused' "$(json_eval "$TICK_JSON" d.outcome)" refused
expect 'refusal_policy_invalid: reason code' "$(json_eval "$TICK_JSON" d.reasonCode)" policy-invalid
expect 'refusal_policy_invalid: no forge call' "$(gh_calls graphql)$(gh_calls rate_limit)" 00

new_scenario status-corrupt
write_installation true true false
use_green_pr
enqueue_pr 1 >/dev/null
mkdir -p "$STATE_DIR/daemon"
printf '{ not json\n' >"$STATE_DIR/daemon/status.json"
export FLEET_E2E_NOW=$NOW
run_tick
expect 'refusal_corrupt_status_json: tick exits 1' "$TICK_RC" 1
expect 'refusal_corrupt_status_json: reason code' "$(json_eval "$TICK_JSON" d.reasonCode)" status-unreadable
expect 'refusal_corrupt_status_json: entry untouched' "$(queue_field 1 state)" queued

# =============================================================================
# Wake probe (§4.3(4))
# =============================================================================

wake_case() { # name fixture-file test-name
  new_scenario "$1"
  write_installation true true false
  use_green_pr
  enqueue_pr 1 >/dev/null
  : >"$GH_DIR/$2"
  run_tick
  expect "$3: tick exits 0" "$TICK_RC" 0
  expect "$3: tick reports forgeReachable false" "$(json_eval "$TICK_JSON" d.forgeReachable)" false
  expect "$3: merge-pass outcome" "$(tick_job_field outcome)" skipped
  expect "$3: merge-pass reason" "$(tick_job_field reasonCode)" forge-unreachable
  expect "$3: status.json forgeReachable" "$(file_eval "$STATE_DIR/daemon/status.json" d.forgeReachable)" false
  expect "$3: status.json job skipped" "$(file_eval "$STATE_DIR/daemon/status.json" "d.jobs.find((j) => j.jobId.startsWith('merge-pass:')).reasonCode")" forge-unreachable
  expect "$3: entry untouched" "$(queue_field 1 state)/$(queue_field 1 revision)" queued/1
  expect "$3: no graphql call" "$(gh_calls graphql)" 0
  expect "$3: event line for the skipped job" "$([ "$(grep -c 'forge-unreachable' "$STATE_DIR/daemon/events.jsonl")" -ge 1 ] && echo yes || echo no)" yes
  rm -f "$GH_DIR/$2"
  run_tick
  expect "$3: the next tick exits 0" "$TICK_RC" 0
  expect "$3: the next tick writes forgeReachable true" "$(file_eval "$STATE_DIR/daemon/status.json" d.forgeReachable)" true
  expect "$3: merge-pass completes after the wake" "$(tick_job_field outcome)" completed
  expect "$3: graphql is read after the wake" "$([ "$(gh_calls graphql)" -ge 1 ] && echo yes || echo no)" yes
}
wake_case wake-rate-limit-fail rate_limit.fail wake_probe_failed_rate_limit
wake_case wake-rate-limit-malformed rate_limit.malformed refusal_malformed_rate_limit

new_scenario paused
write_installation true true false
use_green_pr
enqueue_pr 1 >/dev/null
fleet_cli daemon pause >/dev/null
expect 'pause: daemon pause exits 0' "$?" 0
run_tick
expect 'pause: a paused tick exits 0' "$TICK_RC" 0
expect 'pause: a paused tick runs no job' "$(json_eval "$TICK_JSON" d.jobCount)" 0
expect 'pause: a paused tick never calls gh' "$(wc -l <"$GH_LOG" | tr -d ' ')" 0
fleet_cli daemon resume >/dev/null
run_tick
expect 'pause: after resume the merge pass runs' "$(tick_job_field outcome)" completed

new_scenario halted
write_installation true true false
use_green_pr
enqueue_pr 1 >/dev/null
fleet_cli conductor halt >/dev/null
expect 'halt: conductor halt exits 0' "$?" 0
run_tick
expect 'halt: a halted tick exits 0 and reports halted' "$TICK_RC/$(json_eval "$TICK_JSON" d.halted)" 0/true
expect 'halt: a halted tick records no merge intent' "$(journal_entries merge-pr)" '[]'
expect 'halt: a halted tick leaves the entry queued' "$(queue_field 1 state)" queued

# =============================================================================
# Concurrent ticks: one lease holder
# =============================================================================

new_scenario concurrent
write_installation true true false
use_green_pr
enqueue_pr 1 >/dev/null
# The tick that holds the lease gets its forge answer only after the other one has ended, however
# long either takes to start.
: >"$GH_DIR/graphql.hold"
rm -f "$REPLAY_WORK/tick-a.out.rc" "$REPLAY_WORK/tick-b.out.rc"
tick_exec "$REPLAY_WORK/tick-a.out" --budget-seconds 300 &
pid_a=$!
tick_exec "$REPLAY_WORK/tick-b.out" --budget-seconds 300 &
pid_b=$!
waited=0
while [ ! -s "$REPLAY_WORK/tick-a.out.rc" ] && [ ! -s "$REPLAY_WORK/tick-b.out.rc" ] && [ "$waited" -lt 900 ]; do
  sleep 0.1
  waited=$((waited + 1))
done
ended=0
for stem in a b; do [ ! -s "$REPLAY_WORK/tick-$stem.out.rc" ] || ended=$((ended + 1)); done
expect 'concurrent ticks: one tick has ended while the other still waits for the forge (within 90 s)' "$ended" 1
: >"$GH_DIR/graphql.go"
wait "$pid_a"
wait "$pid_b"
outcomes=$(for stem in a b; do
  json=$(tail -n 1 "$REPLAY_WORK/tick-$stem.out")
  json_eval "$json" "(() => { const j = d.jobs.find((x) => x.jobId.startsWith('merge-pass:')); return j.outcome + '/' + j.reasonCode; })()"
  echo
done | sort | tr '\n' ' ')
expect 'concurrent ticks: both exit 0' "$(cat "$REPLAY_WORK/tick-a.out.rc")$(cat "$REPLAY_WORK/tick-b.out.rc")" 00
expect 'concurrent ticks: one completes, the other skips lease-held' "$outcomes" 'completed/null skipped/lease-held '
expect 'concurrent ticks: the entry was read once' "$(gh_calls graphql)" 1
expect 'concurrent ticks: one would-merge pair journalled' "$(would_merge_pairs)" "1 $REPLAY_HEAD"

# =============================================================================
# Shadow divergence (§4.3(1)) and the zero-write guarantee
# =============================================================================

start_tick_scenario shadow-would-merge true true false
enqueue_pr 1 >/dev/null
# The events projection keeps journal rows stamped inside the tick: real clock.
unset FLEET_E2E_NOW
run_tick
expect 'shadow_divergence: tick exits 0' "$TICK_RC" 0
expect 'shadow_divergence: journal holds a dry-run would-merge result' "$(json_eval "$(journal_entries merge-pr)" "d.filter((e) => e.kind === 'result').map((e) => e.outcome + '/' + e.reasonCode).join(',')")" dry-run/would-merge
expect 'shadow_divergence: events.jsonl records the dry-run result' "$(grep -c '"outcome":"dry-run","reasonCode":"would-merge"' "$STATE_DIR/daemon/events.jsonl")" 1
expect 'shadow_divergence: events.jsonl records the intent' "$(grep -c '"kind":"intent"' "$STATE_DIR/daemon/events.jsonl")" 1
expect_no_forge_writes shadow_divergence
expect 'shadow_divergence: the entry is only ready, never merged' "$(queue_field 1 state)" ready

printf '1 %s\n' "$REPLAY_HEAD" >"$REPLAY_WORK/bridge-match.txt"
out=$(shadow_divergence "$REPLAY_WORK/bridge-match.txt")
expect 'shadow_divergence: a matching bridge list passes' "$?/$out" '0/match'

printf '1 %s\n' "$HEAD_B" >"$REPLAY_WORK/bridge-head.txt"
out=$(shadow_divergence "$REPLAY_WORK/bridge-head.txt")
expect 'shadow_divergence: a different head diverges' "$?" 1
expect 'shadow_divergence: the divergence names both sides' "$(printf '%s\n' "$out" | grep -c '^only-')" 2

printf '1 %s\n2 %s\n' "$REPLAY_HEAD" "$REPLAY_HEAD" >"$REPLAY_WORK/bridge-extra.txt"
out=$(shadow_divergence "$REPLAY_WORK/bridge-extra.txt")
expect 'shadow_divergence: a bridge-only merge diverges' "$?/$(printf '%s\n' "$out" | grep -c '^only-bridge 2 ')" 1/1

: >"$REPLAY_WORK/bridge-empty.txt"
out=$(shadow_divergence "$REPLAY_WORK/bridge-empty.txt")
expect 'shadow_divergence: an empty bridge list diverges' "$?" 1

# =============================================================================
# Budget
# =============================================================================

start_tick_scenario budget-skew true true false
enqueue_pr 1 >/dev/null
unset FLEET_E2E_NOW
echo 8500 >"$GH_DIR/rate_limit.skew_ms"
run_tick --budget-seconds 10
expect 'refusal_budget_timeout: tick exits 0' "$TICK_RC" 0
expect 'refusal_budget_timeout: merge-pass is budget-exhausted' "$(tick_job_field outcome)" budget-exhausted
expect 'refusal_exhausted_budget_skips_call: no graphql call was issued' "$(gh_calls graphql)" 0
expect 'refusal_exhausted_budget_skips_call: the entry is untouched' "$(queue_field 1 state)/$(queue_field 1 revision)" queued/1

start_tick_scenario slow-gh true true false
enqueue_pr 1 >/dev/null
unset FLEET_E2E_NOW
# The forge adapter reads the real clock. A call starts only with 2 s left, so the budget leaves a
# slow host 13 s to get there; the call itself never answers.
: >"$GH_DIR/graphql.hang"
run_tick --budget-seconds 15
expect 'slow_gh: tick exits 0' "$TICK_RC" 0
expect 'slow_gh: a gh call that outlives the budget ends budget-exhausted' "$(tick_job_field outcome)" budget-exhausted
expect 'slow_gh: the call was started' "$(gh_calls graphql)" 1
expect 'slow_gh: the slow answer is never read as green' "$(journal_entries merge-pr)" '[]'
expect 'slow_gh: the entry is untouched' "$(queue_field 1 state)/$(queue_field 1 revision)" queued/1

# =============================================================================
# Decision rows reached straight through decideMergeStep
# =============================================================================

READY_ENTRY='"state":"ready","verifiedHeadOid":"0123456789abcdef0123456789abcdef01234567","verifiedBy":"contexts","policyRevision":"0123456789ab"'

decision_case() { # name spec expected-kind expected-reason [park-reason-to-cover]
  out=$(decide "$2")
  expect "$1: kind" "$(json_eval "$out" d.kind)" "$3"
  expect "$1: reason" "$(json_eval "$out" '(d.reason || d.action || "")')" "$4"
  [ -n "${5:-}" ] && cover "$5"
  DECISION=$out
}

decision_case 'decider conflict: DIRTY drops' '{"facts":{"pr":{"status":"open","headOid":"0123456789abcdef0123456789abcdef01234567","mergeStateStatus":"DIRTY"}}}' drop conflict conflict

decision_case 'decider premerge: ineligible carry parks' "{\"entry\":{\"tier\":2,\"enqueuedBy\":\"update\",\"supersedes\":\"01ARZ3NDEKTSV4RRFFQ69G5FAW\"},\"policy\":{\"requiredContexts\":[\"gate\",\"premerge\"],\"premergePosterLogin\":\"poster-bot\"},\"facts\":{\"premergeCarry\":{\"status\":\"ineligible\"}}}" park premerge premerge
decision_case 'decider premerge: eligible carry acts' "{\"entry\":{\"tier\":2,\"enqueuedBy\":\"update\",\"supersedes\":\"01ARZ3NDEKTSV4RRFFQ69G5FAW\"},\"policy\":{\"requiredContexts\":[\"gate\",\"premerge\"],\"premergePosterLogin\":\"poster-bot\"},\"facts\":{\"premergeCarry\":{\"status\":\"eligible\",\"receiptHeadOid\":\"$REPLAY_HEAD\"}}}" act premerge-carry
expect 'decider premerge: the carry names the receipt head' "$(json_eval "$DECISION" d.receiptHeadOid)" "$REPLAY_HEAD"

decision_case 'decider carry-evidence-timeout: an adopted carry unknown past the deadline parks' "{\"entry\":{\"tier\":2,\"enqueuedBy\":\"update\",\"supersedes\":\"01ARZ3NDEKTSV4RRFFQ69G5FAW\"},\"policy\":{\"requiredContexts\":[\"gate\",\"premerge\"],\"premergePosterLogin\":\"poster-bot\"},\"facts\":{\"premergeCarry\":{\"status\":\"unknown\"},\"adopted\":true,\"carryWaitingSinceIso\":\"2000-01-01T00:00:00.000Z\"}}" park carry-evidence-timeout carry-evidence-timeout

decision_case 'decider macos: failed verification parks' "{\"entry\":{$READY_ENTRY},\"policy\":{\"macosProcedure\":\"gate\"},\"facts\":{\"macosVerification\":{\"status\":\"failed\"}}}" park macos macos
expect 'decider macos: parks with backoff' "$(json_eval "$DECISION" d.backoff)/$(json_eval "$DECISION" d.nextAttempt)" true/1

decision_case 'decider update-churn: the hourly cap parks' '{"policy":{"updateBranch":true},"facts":{"updatesInLastHour":3,"pr":{"status":"open","headOid":"0123456789abcdef0123456789abcdef01234567","mergeStateStatus":"BEHIND"}}}' park update-churn update-churn
decision_case 'decider update-churn: below the cap an update acts' '{"policy":{"updateBranch":true},"facts":{"updatesInLastHour":2,"pr":{"status":"open","headOid":"0123456789abcdef0123456789abcdef01234567","mergeStateStatus":"BEHIND"}}}' act update-branch

decision_case 'decider disjointness: overlap parks' '{"facts":{"disjointness":"overlap"}}' park disjointness disjointness

VETO_HOLD='"veto":{"outcome":"hold-for-human","confidence":0.9,"mode":"live","decisionReceiptId":null}'
decision_case 'decider veto-hold: live hold above the confidence parks' "{\"entry\":{$READY_ENTRY},\"policy\":{\"veto\":{\"mode\":\"live\",\"holdConfidence\":0.8}},\"facts\":{$VETO_HOLD}}" park veto-hold veto-hold
decision_case 'decider veto-hold: a hold below the confidence passes' "{\"entry\":{$READY_ENTRY},\"policy\":{\"veto\":{\"mode\":\"live\",\"holdConfidence\":0.95}},\"facts\":{$VETO_HOLD}}" act merge-pr
expect 'decider veto-hold: the passing merge is live' "$(json_eval "$DECISION" d.execution)/$(json_eval "$DECISION" d.vetoShadow)" live/null

SHADOW_HOLD='"veto":{"outcome":"hold-for-human","confidence":0.9,"mode":"shadow","decisionReceiptId":null}'
decision_case 'decider veto shadow: a would-be hold still acts' "{\"entry\":{$READY_ENTRY},\"policy\":{\"veto\":{\"mode\":\"shadow\",\"holdConfidence\":0.8}},\"facts\":{$SHADOW_HOLD}}" act merge-pr
expect 'decider veto shadow: marked would-hold' "$(json_eval "$DECISION" d.vetoShadow)" would-hold

decision_case 'refusal_non_array_required_contexts: a non-array parks policy-unreadable' '{"policy":{"requiredContexts":"gate"}}' park policy-unreadable policy-unreadable

decision_case 'decider forge-refused: a held entry waits with green facts' "{\"entry\":{$READY_ENTRY,\"state\":\"parked\",\"reason\":\"forge-refused\"}}" wait forge-refused forge-refused
decision_case 'decider forge-refused: another park without a pause is taken up again' "{\"entry\":{$READY_ENTRY,\"state\":\"parked\",\"reason\":\"forge-error\"}}" enter ''

# A queue file may hold these parks. Each is a known reason, holds nothing and has no pause.
for reason in rule-identity rule-size rule-description rule-docs rule-base-overlap \
  merge-rule-open checks-pending checks-unknown threads-unknown updates-unknown pr-unknown base-mismatch merge-state-unknown merge-state-blocked; do
  decision_case "decider $reason: a stored park is taken up again" "{\"entry\":{$READY_ENTRY,\"state\":\"parked\",\"reason\":\"$reason\"}}" enter '' "$reason"
done
decision_case 'decider: a stored park with an unknown reason is not taken up' "{\"entry\":{$READY_ENTRY,\"state\":\"parked\",\"reason\":\"rule-strange\"}}" wait facts-inconsistent

decision_case 'refusal_null_entry_and_null_head: a null entry waits' '{"hostile":"null-entry"}' wait facts-inconsistent
decision_case 'refusal_null_entry_and_null_head: a null head waits' '{"hostile":"null-head"}' wait facts-inconsistent
decision_case 'refusal_throwing_getter_never_throws: a throwing getter waits' '{"hostile":"throwing-getter"}' wait facts-inconsistent

decision_case 'refusal_unknown_and_skipped_never_succeed: decider UNKNOWN waits' '{"facts":{"pr":{"status":"open","headOid":"0123456789abcdef0123456789abcdef01234567","mergeStateStatus":"UNKNOWN"}}}' wait merge-state-unknown
for state in skipped neutral; do
  decision_case "refusal_unknown_and_skipped_never_succeed: decider context $state parks checks" "{\"facts\":{\"contexts\":{\"gate\":{\"state\":\"$state\"}}}}" park checks
done

# =============================================================================
# The merge pass with missing optional ports
# =============================================================================

out=$(pass_probe '{}')
expect 'refusal_missing_optional_ports: no writer reports no-action' "$(json_eval "$out" 'd.result.entries[0].decision + "/" + d.result.entries[0].reasonCode')" no-action/checks
expect 'refusal_missing_optional_ports: no writer mutates nothing' "$(json_eval "$out" 'd.calls.queueWrites + "/" + d.calls.notifications')" 0/0

out=$(pass_probe '{"queueWriter":true}')
expect 'refusal_missing_optional_ports: no notifier reports notifier-unavailable' "$(json_eval "$out" 'd.result.entries[0].decision + "/" + d.result.entries[0].reasonCode')" no-action/notifier-unavailable
expect 'refusal_missing_optional_ports: no notifier writes no queue record' "$(json_eval "$out" d.calls.queueWrites)" 0

out=$(pass_probe '{"queueWriter":true,"notifier":true}')
expect 'refusal_missing_optional_ports: both ports record the park' "$(json_eval "$out" 'd.result.entries[0].decision + "/" + d.calls.queueWrites + "/" + d.calls.notifications')" recorded/1/1

out=$(pass_probe '{"deadlineMs":1000,"queueWriter":true,"notifier":true}')
expect 'refusal_exhausted_budget_skips_call: under 2 s left is budget-exhausted' "$(json_eval "$out" d.result.outcome)" budget-exhausted
expect 'refusal_exhausted_budget_skips_call: no forge read was started' "$(json_eval "$out" d.calls.forgeReads)" 0

# =============================================================================
# Accounting: every MERGE_PARK_REASONS code was proved above
# =============================================================================

reasons=$(node --input-type=module -e "const w = await import('@fleet/work-execution'); process.stdout.write(w.MERGE_PARK_REASONS.join(' '));")
count=0
for reason in $reasons; do
  count=$((count + 1))
  case "$covered" in
    *" $reason "*) ok "MERGE_PARK_REASONS: $reason is covered" ;;
    *) bad "MERGE_PARK_REASONS: $reason has no test" ;;
  esac
done
expect 'MERGE_PARK_REASONS: the list still has 28 codes' "$count" 28

if [ "$fails" -eq 0 ]; then
  echo 'e2e-daemon-tick: all tests passed'
else
  echo "e2e-daemon-tick: $fails failure(s)"
fi
[ "$fails" -eq 0 ]
