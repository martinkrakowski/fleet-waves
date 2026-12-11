#!/bin/sh
# LINTARCH1: tests for scripts/lint-arch.mjs: exit contract (0 compliant, 1 violations,
# 2 could not run) against a fake linter, and no inner timeout on the linter run.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$here/scripts/lint-arch.mjs
if ! command -v node >/dev/null 2>&1; then
  echo 'FAIL lint-arch tests: node is not installed'
  exit 1
fi
T=$(mktemp -d "${TMPDIR:-/tmp}/lint-arch-test.XXXXXX") || exit 1
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
trap 'rm -rf "$T"' EXIT

mkdir -p "$T/proj/.architecture"
: >"$T/proj/.architecture/manifest.yaml"

fake() { # $1 name, body via stdin
  cat >"$T/$1"
  chmod +x "$T/$1"
}

run() { # $1 = linter path; sets rc, out, err
  (cd "$T/proj" && node --input-type=module -e "import {main} from '$SCRIPT'; process.exitCode = await main(process.cwd(), {linterBin: process.argv[1]})" "$1" >"$T/out" 2>"$T/err")
  rc=$?
  out=$(cat "$T/out")
  err=$(cat "$T/err")
}

fake compliant <<'EOS'
#!/bin/sh
echo '{"fresh":[],"expired":[],"baselineGrowth":[],"filesScanned":12}'
EOS
run "$T/compliant"
[ "$rc" = 0 ] && ok 'exits 0 when compliant' || bad "compliant: rc=$rc"
case $out in *'Architecture is compliant'*) ok 'prints the compliant summary' ;; *) bad 'compliant summary missing' ;; esac

fake violations <<'EOS'
#!/bin/sh
echo 'domain imports infra' >&2
echo '{"fresh":["x"],"expired":[],"baselineGrowth":[],"filesScanned":12}'
exit 1
EOS
run "$T/violations"
[ "$rc" = 1 ] && ok 'exits 1 on violations' || bad "violations: rc=$rc"
case $err in *'1. domain imports infra'*) ok 'prints numbered violation lines' ;; *) bad 'violation lines missing' ;; esac

fake garbage <<'EOS'
#!/bin/sh
echo 'not json'
EOS
run "$T/garbage"
[ "$rc" = 2 ] && ok 'exits 2 on unparseable output' || bad "garbage: rc=$rc"

fake crash <<'EOS'
#!/bin/sh
exit 3
EOS
run "$T/crash"
[ "$rc" = 2 ] && ok 'exits 2 on another exit code' || bad "crash: rc=$rc"

fake sig <<'EOS'
#!/bin/sh
kill -TERM $$
EOS
run "$T/sig"
[ "$rc" = 2 ] && ok 'exits 2 when the linter dies by signal' || bad "signal: rc=$rc"

run "$T/does-not-exist"
[ "$rc" = 2 ] && ok 'exits 2 when the linter cannot be spawned' || bad "spawn error: rc=$rc"

fake nojson1 <<'EOS'
#!/bin/sh
echo 'boom' >&2
exit 1
EOS
run "$T/nojson1"
[ "$rc" = 2 ] && ok 'exits 2 on exit 1 without JSON' || bad "exit 1 no json: rc=$rc"

fake trunc <<'EOS'
#!/bin/sh
echo '{"fresh":[],"expired":[],"baselineGr'
EOS
run "$T/trunc"
[ "$rc" = 2 ] && ok 'exits 2 on a truncated JSON line' || bad "truncated: rc=$rc"

fake zero <<'EOS'
#!/bin/sh
echo '{"fresh":[],"expired":[],"baselineGrowth":[],"filesScanned":0}'
EOS
run "$T/zero"
[ "$rc" = 2 ] && ok 'exits 2 when filesScanned is 0' || bad "filesScanned 0: rc=$rc"

# The environment cannot swap the linter on the production path.
(cd "$T/proj" && LINT_ARCH_LINTER_BIN="$T/compliant" node "$SCRIPT" >"$T/out" 2>"$T/err")
rc=$?
[ "$rc" != 0 ] && ok 'LINT_ARCH_LINTER_BIN has no effect' || bad 'env var swapped the linter'

fake echoroot <<'EOS'
#!/bin/sh
echo "$HEXAGEN_ROOT" >"$ROOT_OUT"
echo '{"fresh":[],"expired":[],"baselineGrowth":[],"filesScanned":1}'
EOS
ROOT_OUT=$T/root.out HEXAGEN_ROOT=/somewhere/else run "$T/echoroot"
export_root=$(cat "$T/root.out" 2>/dev/null)
[ "$export_root" = "$T/proj" ] && ok 'an inherited HEXAGEN_ROOT does not change the result' || bad "HEXAGEN_ROOT was '$export_root'"

# No inner timeout: the spawn options carry none, and a slow linter is not ended.
if node --input-type=module -e "
import { buildSpawnOptions } from '$SCRIPT';
const o = buildSpawnOptions('/x');
if ('timeout' in o || 'signal' in o || 'killSignal' in o) process.exit(1);
"; then ok 'spawn options carry no timeout'; else bad 'spawn options carry a timeout'; fi

fake slow <<'EOS'
#!/bin/sh
sleep 0.3
echo '{"fresh":[],"expired":[],"baselineGrowth":[],"filesScanned":1}'
EOS
run "$T/slow"
[ "$rc" = 0 ] && ok 'a slow linter is still read to the end' || bad "slow: rc=$rc"

[ "$fails" = 0 ] || exit 1
