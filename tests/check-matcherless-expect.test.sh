#!/bin/sh
# Tests for scripts/check-matcherless-expect.mjs (CB36). Each case builds a fresh temp git
# repo with a symlinked node_modules so the script resolves this repository's typescript.
# Skips (exit 0) when node or node_modules/typescript is missing.
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$here/scripts/check-matcherless-expect.mjs
if ! command -v node >/dev/null 2>&1; then
  echo 'skip check-matcherless-expect tests: node is not installed'
  exit 0
fi
if [ ! -d "$here/node_modules/typescript" ]; then
  echo 'skip check-matcherless-expect tests: node_modules/typescript is missing'
  exit 0
fi
T=$(mktemp -d "${TMPDIR:-/tmp}/check-matcherless-expect-test.XXXXXX") || exit 1
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
trap 'rm -rf "$T"' EXIT

new_repo() { # $1 = directory
  mkdir -p "$1/src"
  (
    cd "$1" &&
      git init -q &&
      git config user.name 'Test' &&
      git config user.email 'test@example.invalid' &&
      printf 'node_modules\n' >.gitignore &&
      ln -s "$here/node_modules" node_modules &&
      printf '{}\n' >package.json &&
      printf 'export const seed = 1;\n' >src/seed.ts &&
      git add -A >/dev/null && git commit -qm base
  )
}

run() { # $1 = repo; sets rc, stdout
  stdout=$(node "$SCRIPT" --root "$1" --base "$(git -C "$1" rev-parse HEAD)" 2>"$T/err")
  rc=$?
}

# a. a matcherless expect in a new test file: exit 1, file:line named, never the source text.
R=$T/a
new_repo "$R"
base_a=$(git -C "$R" rev-parse HEAD)
printf "import { it, expect } from 'vitest';\nit('x', () => {\n  const secretValue = 1;\n  expect(secretValue);\n});\n" >"$R/src/a.test.ts"
node "$SCRIPT" --root "$R" --base "$base_a" >"$T/out" 2>"$T/err"
rc=$?
stdout=$(cat "$T/out")
if [ $rc -eq 1 ]; then ok 'expect(x) without a matcher exits 1'; else bad "expect(x) without a matcher exits 1 (rc $rc: $stdout)"; fi
case $stdout in
*src/a.test.ts:4*) ok 'the finding names the file and line' ;;
*) bad "the finding names the file and line ($stdout)" ;;
esac
case $stdout in
*secretValue*) bad 'no output line echoes source text' ;;
*) ok 'no output line echoes source text' ;;
esac

# b. the same call with a matcher, awaited rejects, and a variable: clean.
printf "import { it, expect } from 'vitest';\nit('x', async () => {\n  expect(1).toBe(1);\n  await expect(Promise.resolve(1)).resolves.toBe(1);\n  const assertion = expect(2);\n  assertion.toBe(2);\n});\n" >"$R/src/a.test.ts"
node "$SCRIPT" --root "$R" --base "$base_a" >"$T/out" 2>"$T/err"
rc=$?
if [ $rc -eq 0 ]; then ok 'expect(x).toBe(1) and expect assigned to a variable are clean'; else bad "expect(x).toBe(1) is clean (rc $rc: $(cat "$T/out"))"; fi

# c. expect.soft and an awaited bare expect are findings.
printf "import { it, expect } from 'vitest';\nit('x', async () => {\n  expect.soft(1);\n  await expect(1);\n});\n" >"$R/src/a.test.ts"
node "$SCRIPT" --root "$R" --base "$base_a" >"$T/out" 2>"$T/err"
rc=$?
[ $rc -eq 1 ] && [ "$(grep -c 'without a matcher' "$T/out")" = 2 ] && ok 'expect.soft(x) and await expect(x) are both flagged' || bad "expect.soft/await flagged (rc $rc)"

# d. a bare expect in a non-test file is ignored.
rm "$R/src/a.test.ts"
printf "export function expect(x: number) { return x; }\nexpect(1);\n" >"$R/src/helper.ts"
node "$SCRIPT" --root "$R" --base "$base_a" >"$T/out" 2>"$T/err"
[ $? -eq 0 ] && ok 'a non-test file is ignored' || bad 'a non-test file is ignored'

# e. an existing matcherless call on a line the change does not touch is not reported.
R=$T/e
new_repo "$R"
printf "it('x', () => {\n  expect(1);\n});\n" >"$R/src/old.test.ts"
git -C "$R" add -A >/dev/null && git -C "$R" commit -qm old
base_e=$(git -C "$R" rev-parse HEAD)
printf "it('x', () => {\n  expect(1);\n});\nit('y', () => {\n  expect(2).toBe(2);\n});\n" >"$R/src/old.test.ts"
node "$SCRIPT" --root "$R" --base "$base_e" >"$T/out" 2>"$T/err"
[ $? -eq 0 ] && ok 'a pre-existing matcherless call is not reported' || bad 'a pre-existing matcherless call is not reported'

# g. void expect(x) and a .spec.ts file are flagged; a matcher deleted from a multi-line
# expect is flagged because the statement is judged whole; a moved file reports only its edits.
R=$T/g
new_repo "$R"
printf "it('x', () => {\n  expect(1)\n    .toBe(1);\n});\n" >"$R/src/m.test.ts"
git -C "$R" add -A >/dev/null && git -C "$R" commit -qm multi
base_g=$(git -C "$R" rev-parse HEAD)
printf "it('x', () => {\n  expect(1)\n    ;\n});\n" >"$R/src/m.test.ts"
node "$SCRIPT" --root "$R" --base "$base_g" >"$T/out" 2>"$T/err"
[ $? -eq 1 ] && ok 'a matcher deleted from a multi-line expect is flagged' || bad 'a matcher deleted from a multi-line expect is flagged'
printf "it('x', () => {\n  void expect(1);\n});\n" >"$R/src/v.spec.ts"
git -C "$R" checkout -q -- src/m.test.ts
node "$SCRIPT" --root "$R" --base "$base_g" >"$T/out" 2>"$T/err"
[ $? -eq 1 ] && grep -q 'src/v.spec.ts:2' "$T/out" && ok 'void expect(x) in a .spec.ts file is flagged' || bad 'void expect(x) in a .spec.ts file is flagged'
rm "$R/src/v.spec.ts"
git -C "$R" mv src/m.test.ts src/moved.test.ts
printf "it('x', () => {\n  expect(1)\n    .toBe(1);\n});\n" >"$R/src/moved.test.ts"
git -C "$R" add -A >/dev/null
node "$SCRIPT" --root "$R" --base "$base_g" >"$T/out" 2>"$T/err"
[ $? -eq 0 ] && ok 'a renamed unchanged test file is clean' || bad 'a renamed unchanged test file is clean'

# h. a bare expect wrapped in a type assertion, non-null or satisfies is still matcherless.
R=$T/h
new_repo "$R"
base_h=$(git -C "$R" rev-parse HEAD)
printf "it('x', async () => {\n  expect(1) as unknown;\n  await (expect(2) as unknown);\n  expect(3)!;\n  expect(4) satisfies unknown;\n  expect(5).toBe(5);\n});\n" >"$R/src/h.test.ts"
node "$SCRIPT" --root "$R" --base "$base_h" >"$T/out" 2>"$T/err"
[ $? -eq 1 ] && [ "$(grep -c 'without a matcher' "$T/out")" = 4 ] && ok 'expect(x) as unknown, non-null and satisfies are flagged' || bad "type-asserted expect flagged ($(cat "$T/out"))"

# f. usage errors exit 2; -h exits 0.
node "$SCRIPT" --root "$R" >/dev/null 2>&1
[ $? -eq 2 ] && ok 'a missing --base exits 2' || bad 'a missing --base exits 2'
node "$SCRIPT" --root "$R" --base not-a-rev >/dev/null 2>&1
[ $? -eq 2 ] && ok 'an unresolvable base exits 2' || bad 'an unresolvable base exits 2'
node "$SCRIPT" -h >/dev/null 2>&1
[ $? -eq 0 ] && ok '-h exits 0' || bad '-h exits 0'

# i. settings of the checked tree: the marker script records any run of it.
R=$T/monitor
new_repo "$R"
printf "it('x', () => {\n  expect(1);\n});\n" >"$R/src/a.test.ts"
printf '#!/bin/sh\n: >"%s"\n' "$T/monitor-ran" >"$T/monitor.sh"
chmod +x "$T/monitor.sh"
git -C "$R" config core.fsmonitor "$T/monitor.sh"
run "$R"
if [ $rc -eq 1 ] && [ ! -e "$T/monitor-ran" ]; then ok 'a filesystem monitor setting in the tree is not used'; else bad "a filesystem monitor setting in the tree is not used (rc $rc: $stdout)"; fi

R=$T/driver
new_repo "$R"
printf "it('x', () => {\n  expect(0).toBe(0);\n});\n" >"$R/src/a.test.ts"
git -C "$R" add -A >/dev/null && git -C "$R" commit -qm tracked
printf "it('x', () => {\n  expect(1);\n});\n" >"$R/src/a.test.ts"
printf '#!/bin/sh\n: >"%s"\n' "$T/driver-ran" >"$T/driver.sh"
chmod +x "$T/driver.sh"
printf '*.ts diff=marker\n' >"$R/.git/info/attributes"
git -C "$R" config diff.marker.textconv "$T/driver.sh"
git -C "$R" config diff.marker.command "$T/driver.sh"
run "$R"
if [ $rc -eq 1 ] && [ ! -e "$T/driver-ran" ]; then ok 'a diff driver in the tree is not used'; else bad "a diff driver in the tree is not used (rc $rc: $stdout)"; fi

[ "$fails" -eq 0 ] && echo 'check-matcherless-expect: all tests passed' || echo "check-matcherless-expect: $fails failure(s)"
[ "$fails" -eq 0 ]
