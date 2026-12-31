#!/bin/sh
# Tests for scripts/lane-diff-check.sh on throwaway git repositories. The fake credentials used here are
# assembled at run time from harmless parts, so this file itself matches none of the patterns.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
SCRIPT=${LDC_TEST_SCRIPT:-$here/scripts/lane-diff-check.sh}
RUNSH=${LDC_TEST_SH:-sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/lane-diff-check-test.XXXXXX") || exit 1
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
run() { "$RUNSH" "$SCRIPT" "$@" > "$T/o" 2> "$T/e"; echo $? > "$T/rc"; }
rc() { cat "$T/rc"; }

R=$T/repo
mkdir -p "$R/packages/x/src" "$R/.github/workflows" && cd "$R" || exit 1
git init -q . && git config user.email t@example.invalid && git config user.name t
printf '/.lane/\n.agents/\n.env\nsecrets/\n/CLAUDE.md\nnode_modules/\n' > .gitignore
echo 'export const a = 1;' > packages/x/src/a.ts
echo 'name: gate' > .github/workflows/gate.yml
git add . && git -c commit.gpgsign=false commit -q -m init
git tag base
mkdir -p .lane && printf '# brief\n\nFiles: packages/x/src/a.ts, docs/notes.md.\n' > .lane/brief.md

echo '# usage'
run; check 'no worktree is a usage error (2)' '[ "$(rc)" = 2 ]'
run "$T"; check 'a dir outside git is 2' '[ "$(rc)" = 2 ]'
run "$R" --base nope; check 'an unknown --base is 2' '[ "$(rc)" = 2 ]'

echo '# clean'
run "$R" --base base; check 'an untouched worktree is clean (0)' '[ "$(rc)" = 0 ] && grep -q "0 file(s) reviewed" "$T/o"'
echo 'export const a = 2;' > packages/x/src/a.ts
run "$R" --base base; check 'an ordinary source change is clean (0)' '[ "$(rc)" = 0 ] && grep -q "1 file(s) reviewed" "$T/o"'
git -c commit.gpgsign=false commit -qam change
run "$R" --base base; check 'a committed change since base is still reviewed' 'grep -q "1 file(s) reviewed" "$T/o"'
run "$R" --base HEAD; check 'with the base at HEAD nothing is reviewed' 'grep -q "0 file(s) reviewed" "$T/o"'

echo '# protected paths'
echo 'name: gate2' > .github/workflows/gate.yml
run "$R" --base base; check 'a changed workflow is a finding (1)' '[ "$(rc)" = 1 ] && grep -q "^protected: .github/workflows/gate.yml" "$T/o"'
run "$R" --base base --allow-protected '^\.github/'; check '--allow-protected lifts it' '[ "$(rc)" = 0 ] && grep -q "^allowed-protected: .github/workflows/gate.yml" "$T/o"'
git checkout -q -- .github/workflows/gate.yml
mkdir -p .gemini && echo '{}' > .gemini/settings.json
run "$R" --base base; check 'a new agy permissions file is a finding' '[ "$(rc)" = 1 ] && grep -q "^protected: .gemini/settings.json" "$T/o"'
rm -rf .gemini
echo '{"scripts":{}}' > package.json
run "$R" --base base; check 'a new package.json is a finding' '[ "$(rc)" = 1 ] && grep -q "^protected: package.json" "$T/o"'
rm -f package.json
echo x > packages/x/package.json
run "$R" --base base; check 'a workspace package.json is a finding' 'grep -q "^protected: packages/x/package.json" "$T/o"'
rm -f packages/x/package.json
echo '{}' > turbo.json
echo '{}' > packages/x/turbo.json
run "$R" --base base; check 'a root or workspace turbo.json is a finding (speed plan D27)' '[ "$(rc)" = 1 ] && grep -q "^protected: turbo.json$" "$T/o" && grep -q "^protected: packages/x/turbo.json$" "$T/o"'
rm -f turbo.json packages/x/turbo.json

# Allow row: exactly scripts/check-turbo-env.mjs is lifted; nothing else under scripts/.
mkdir -p scripts
echo 'x' > scripts/check-turbo-env.mjs
run "$R" --base base; check 'a diff touching only scripts/check-turbo-env.mjs is clean (0)' '[ "$(rc)" = 0 ] && ! grep -q "^protected:" "$T/o"'
echo 'x' > scripts/lane-diff-check.sh
run "$R" --base base; check 'scripts/lane-diff-check.sh beside it is flagged, the allowed file is not' '[ "$(rc)" = 1 ] && grep -q "^protected: scripts/lane-diff-check.sh$" "$T/o" && ! grep -q "^protected: scripts/check-turbo-env.mjs" "$T/o"'
rm -f scripts/lane-diff-check.sh
echo 'x' > scripts/other.mjs; echo 'x' > scripts/lane-diff-check.protected; mkdir -p scripts/bin; echo 'x' > scripts/bin/t.sh; echo 'x' > scripts/check-turbo-env.mjs.bak
run "$R" --base base; check 'other scripts/ paths stay flagged' '[ "$(rc)" = 1 ] && grep -q "^protected: scripts/other.mjs$" "$T/o" && grep -q "^protected: scripts/lane-diff-check.protected$" "$T/o" && grep -q "^protected: scripts/bin/t.sh$" "$T/o" && grep -q "^protected: scripts/check-turbo-env.mjs.bak$" "$T/o"'
rm -rf scripts
# Malformed allow rows fail closed (exit 2): a directory, a prefix, a metacharacter, any-depth.
for bad in '!scripts/	0	1' '!scripts/*	0	1' '!scripts/.*	0	1' '!scripts/a|b	0	1' '!scripts/check-turbo-env\.mjs	1	1'; do
  { cat "$here/scripts/lane-diff-check.protected"; printf '%s\n' "$bad"; } > "$T/bad.protected"
  run "$R" --base base --rules "$T/bad.protected"; check "a malformed allow row is refused (2): $bad" '[ "$(rc)" = 2 ] && grep -q "malformed allow row" "$T/e"'
done

echo '# secret patterns'
tok="ghp_"; tok="${tok}abcdefghijklmnopqrstuvwxyz0123456789"
printf 'const t = "%s";\n' "$tok" > packages/x/src/b.ts
run "$R" --base base
check 'a token-shaped string in a new file is a finding (1)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/b.ts:1 (github-token)" "$T/o"'
check 'the matched value is never printed' '! grep -q "abcdefghij" "$T/o" && ! grep -q "abcdefghij" "$T/e"'
rm -f packages/x/src/b.ts
pk="-----BEGIN"; pk="$pk OPENSSH PRIVATE KEY-----"
{ echo 'line one'; echo "$pk"; } > packages/x/src/key.txt
run "$R" --base base; check 'a private key block is a finding with its line' 'grep -q "^secret-pattern: packages/x/src/key.txt:2 (private-key-block)" "$T/o"'
rm -f packages/x/src/key.txt
printf 'see /home/%s/.ssh/id_ed25519 for the key\n' martin > packages/x/src/note.md
run "$R" --base base; check 'a home credential path is a finding' 'grep -q "(home-credential-path)" "$T/o"'
rm -f packages/x/src/note.md
printf 'const password = "%s";\n' hunter2hunter2 > packages/x/src/c.ts
run "$R" --base base; check 'a password assignment is a finding' 'grep -q "(password-assignment)" "$T/o"'
rm -f packages/x/src/c.ts
echo 'const password = process.env.PASSWORD;' > packages/x/src/d.ts
run "$R" --base base; check 'reading a password from the environment is not a finding' '[ "$(rc)" = 0 ]'
rm -f packages/x/src/d.ts

echo '# brief scope'
mkdir -p docs apps/cli && echo n > docs/notes.md && echo o > apps/cli/other.ts
run "$R" --base base --brief .lane/brief.md
check 'a file the brief names is in scope' '! grep -q "outside-brief.*docs/notes.md" "$T/o"'
check 'a file the brief does not name is a warning, not a finding' '[ "$(rc)" = 0 ] && grep -q "^outside-brief (warning): apps/cli/other.ts" "$T/o"'
run "$R" --base base --brief .lane/brief.md --strict-brief
check '--strict-brief makes it a finding (1)' '[ "$(rc)" = 1 ] && grep -q "^outside-brief: apps/cli/other.ts" "$T/o"'
run "$R" --base base --brief .lane/brief.md --quiet
check '--quiet prints nothing' '[ ! -s "$T/o" ]'

rm -rf docs apps/cli

echo '# review fixes'
git mv .github/workflows/gate.yml packages/x/gate.yml
run "$R" --base base; check 'a staged rename away from a protected path is a finding' '[ "$(rc)" = 1 ] && grep -q "^protected: .github/workflows/gate.yml" "$T/o"'
git mv packages/x/gate.yml .github/workflows/gate.yml
odd="packages/x/src/caf\303\251 file.ts"; odd=$(printf "$odd")
printf 'const t = "%s";\n' "$tok" > "$odd"
run "$R" --base base; check 'a non-ASCII file name is scanned as the real file' '[ "$(rc)" = 1 ] && grep -q "(github-token)" "$T/o"'
rm -f "$odd"
printf '# brief\n\nUpdate README.md only.\n' > .lane/brief2.md
echo r > README.md
run "$R" --base base --brief .lane/brief2.md --strict-brief; check 'a root-level file the brief names is in scope' '! grep -q "outside-brief.*README.md" "$T/o"'
rm -f README.md
U=$T/unborn; mkdir -p "$U/.github" && ( cd "$U" && git init -q . && echo x > .github/w.yml && git add .github/w.yml )
run "$U"; check 'a staged protected file before the first commit is a finding' '[ "$(rc)" = 1 ] && grep -q "^protected: .github/w.yml" "$T/o"'

echo '# L1 security remediation (B3, M1, shell minors 9-11, fix-1)'
# B3 + Fix 3: Claude Code and opencode configuration paths are protected at any depth and case-insensitively.
mkdir -p .claude .opencode
echo '{"hooks":{}}' > .claude/settings.json
echo '{"permissions":[]}' > .opencode/opencode.json
echo '{}' > opencode.json
run "$R" --base base
check 'Claude Code and opencode permission files are findings (B3)' '[ "$(rc)" = 1 ] && grep -q "^protected: .claude/settings.json$" "$T/o" && grep -q "^protected: .opencode/opencode.json$" "$T/o" && grep -q "^protected: opencode.json$" "$T/o"'
rm -rf .claude .opencode opencode.json
mkdir -p .Claude packages/app/.claude
echo '{}' > .Claude/settings.json
echo '{}' > packages/app/.claude/settings.json
echo '{}' > opencode.jsonc
run "$R" --base base
check 'case-insensitive and nested Claude/opencode paths are protected (Fix 3)' '[ "$(rc)" = 1 ] && grep -q "^protected: .Claude/settings.json$" "$T/o" && grep -q "^protected: packages/app/.claude/settings.json$" "$T/o" && grep -q "^protected: opencode.jsonc$" "$T/o"'
rm -rf .Claude packages/app opencode.jsonc

# M1 + Fix 2: every ignored, untracked file outside the dependency/build skip list is reviewed.
mkdir -p .agents secrets
echo '{"tools":[]}' > .agents/x.json
printf '%s=%s\n' OPENCODE_SERVER_PASSWORD hunter2hunter2 > .env
printf 'const t = "%s";\n' "$tok" > secrets/token.txt
echo '# rules' > CLAUDE.md
run "$R" --base base
check 'ignored protected and secret-shaped files are findings (M1)' '[ "$(rc)" = 1 ] && grep -q "^protected: .agents/x.json$" "$T/o" && grep -q "(opencode-server-password)" "$T/o"'
check 'ignored secrets/token.txt and ignored root CLAUDE.md are findings (Fix 2)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: secrets/token.txt:1 (github-token)$" "$T/o" && grep -q "^protected: CLAUDE.md$" "$T/o"'
rm -rf .agents .env secrets CLAUDE.md
mkdir -p node_modules/pkg
printf 'const t = "%s";\n' "$tok" > node_modules/pkg/index.js
run "$R" --base base
check 'an ignored file under node_modules/ is skipped (Fix 2)' '[ "$(rc)" = 0 ] && ! grep -q "node_modules" "$T/o"'
rm -rf node_modules

# Fix 4 (D3): a committed .lane/brief.md is protected; an ignored, untracked .lane/brief.md is skipped.
run "$R" --base base
check 'an ignored, untracked .lane/brief.md is not a finding (Fix 4)' '[ -f .lane/brief.md ] && [ "$(rc)" = 0 ] && ! grep -q "\.lane" "$T/o"'
if git add -f .lane/brief.md && git -c commit.gpgsign=false commit -q -m lane-brief; then
  run "$R" --base base
  check 'a committed .lane/brief.md is a protected finding (Fix 4)' '[ "$(rc)" = 1 ] && grep -q "^protected: .lane/brief.md$" "$T/o"'
  git reset -q HEAD~1 && git reset -q -- .lane/brief.md
else
  check 'the committed .lane/brief.md fixture was created (Fix 4)' 'false'
fi

# Shell minor 10 + Fix 5: a NUL-containing file is scanned (grep -a), not skipped as binary.
printf 'const x = 1;\000const t = "%s";\n' "$tok" > packages/x/src/nul.ts
run "$R" --base base
check 'a NUL-containing file is still scanned' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/nul.ts:1 (github-token)$" "$T/o" && ! grep -q "Binary file" "$T/o" && ! grep -q "Binary file" "$T/e"'
rm -f packages/x/src/nul.ts

# Shell minor 11 + Fix 1: symlinks are resolved up to 40 hops and never followed when scanning.
mkdir -p "$T/outside" && echo 'nothing secret here' > "$T/outside/thing"
printf 'const t = "%s";\n' "$tok" > "$T/outside/file"
ln -s "$T/outside/thing" packages/x/src/abs-link
ln -s ../../outside/thing packages/rel-link
run "$R" --base base
check 'a symlink leaving the worktree is a finding' '[ "$(rc)" = 1 ] && grep -q "^symlink-escape: packages/x/src/abs-link$" "$T/o" && grep -q "^symlink-escape: packages/rel-link$" "$T/o"'
rm -f packages/x/src/abs-link packages/rel-link
mkdir -p sub
ln -s "$T/outside" sub/out
ln -s sub/out/file link
run "$R" --base base
check 'a symlink to a directory outside is symlink-escape (Fix 1)' '[ "$(rc)" = 1 ] && grep -q "^symlink-escape: sub/out$" "$T/o"'
check 'a chained symlink escape reports symlink-escape and never scans the outside file (Fix 1)' '[ "$(rc)" = 1 ] && grep -q "^symlink-escape: link$" "$T/o" && ! grep -q "secret-pattern" "$T/o" && ! grep -q "abcdefghij" "$T/o"'
rm -rf sub link

# Fix 1 (re-review): a directory symlink ABOVE a tracked file. The leaf is a plain file, so only the
# physical directory shows it lives outside; the scan must never read it.
mkdir -p "$T/outside2" && printf 'const t = "%s";\n' "$tok" > "$T/outside2/secret.ts"
mkdir -p dsub && printf 'const x = 1;\n' > dsub/secret.ts
if git add dsub/secret.ts && git -c commit.gpgsign=false commit -q -m dsub; then
  rm -rf dsub && ln -s "$T/outside2" dsub
  run "$R" --base base
  check 'a directory symlink above a tracked file is symlink-escape and is never scanned (Fix 1)' '[ "$(rc)" = 1 ] && grep -q "^symlink-escape: dsub/secret.ts$" "$T/o" && ! grep -q "^secret-pattern: dsub" "$T/o"'
  rm -f dsub && git reset -q --hard HEAD~1
else
  check 'the dsub fixture was created (Fix 1)' 'false'
fi
ln -s does-not-exist packages/x/src/dangling
run "$R" --base base
check 'a dangling symlink is symlink-unresolved (Fix 1)' '[ "$(rc)" = 1 ] && grep -q "^symlink-unresolved: packages/x/src/dangling$" "$T/o"'
rm -f packages/x/src/dangling

# Shell minor 9 + Fix 6: a bare directory word in a brief does not put the tree in scope.
printf '# brief\n\nFiles: packages, docs/notes.md.\n' > .lane/brief3.md
mkdir -p docs && echo n > docs/notes.md
echo z > packages/x/src/extra.ts
run "$R" --base base --brief .lane/brief3.md --strict-brief
check 'a bare directory word does not put the tree in scope' '[ "$(rc)" = 1 ] && grep -q "^outside-brief: packages/x/src/extra.ts$" "$T/o" && ! grep -q "outside-brief.*docs/notes.md" "$T/o"'
rm -rf docs packages/x/src/extra.ts .lane/brief3.md

# Fix 7: a reviewed file over 5 MiB is not grepped and is reported as unscanned-large-file.
dd if=/dev/zero of=packages/x/src/big.bin bs=1024 count=5121 2>/dev/null
run "$R" --base base
check 'a file over 5 MiB is reported as unscanned-large-file (Fix 7)' '[ "$(rc)" = 1 ] && grep -q "^unscanned-large-file: packages/x/src/big.bin$" "$T/o"'
rm -f packages/x/src/big.bin

# Fable review of L1: a file whose name is not valid UTF-8 is still reviewed. In a UTF-8 locale GNU
# grep treats that line as binary and drops it from the list (3.11 drops the line; older versions
# drop every later line too), so a secret in such a file was never scanned.
bad=$(printf 'packages/x/src/\377.ts')
# APFS (macOS) refuses a name that is not valid UTF-8, so there the case cannot arise: skip it.
if printf 'const t = "%s";\n' "$tok" > "$bad" 2>/dev/null; then
  mkdir -p .claude && printf '{}\n' > .claude/settings.json
  LC_ALL=C.UTF-8 LANG=C.UTF-8 run "$R" --base base
  check 'a file with an invalid-UTF-8 name is still scanned, and later paths still listed (Fable 1)' '[ "$(rc)" = 1 ] && grep -aq "(github-token)" "$T/o" && grep -q "^protected: .claude/settings.json$" "$T/o"'
  rm -rf "$bad" .claude
else
  echo "skip invalid-UTF-8 file name: this filesystem refuses such names"
fi

# Fable review of L1: a secret committed and then removed from the worktree is still scanned, from
# the committed blob, because that is what gets pushed.
printf 'const t = "%s";\n' "$tok" > packages/x/src/gone.ts
if git add packages/x/src/gone.ts && git -c commit.gpgsign=false commit -q -m gone; then
  rm -f packages/x/src/gone.ts
  run "$R" --base base
  check 'a committed secret deleted from the worktree is still found (Fable 2)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/gone.ts (committed):1 (github-token)$" "$T/o"'
  git reset -q --hard HEAD~1
else
  check 'the gone.ts fixture was created (Fable 2)' 'false'
fi

# Fable review of L1: an unreadable file is a finding, never a silent skip.
if [ "$(id -u)" != 0 ]; then
  printf 'x\n' > packages/x/src/locked.ts && chmod 000 packages/x/src/locked.ts
  run "$R" --base base
  check 'an unreadable file is a finding (Fable 2)' '[ "$(rc)" = 1 ] && grep -q "^unreadable: packages/x/src/locked.ts$" "$T/o"'
  chmod 600 packages/x/src/locked.ts; rm -f packages/x/src/locked.ts
fi

# Fable review of L1: a lane-set core.fsmonitor in the shared .git/config never runs in the gate.
git config core.fsmonitor "touch $T/fsmonitor-ran #"
run "$R" --base base
check 'a lane-set core.fsmonitor never runs in the gate (Fable 5)' '[ ! -e "$T/fsmonitor-ran" ]'
git config --unset core.fsmonitor

echo '# L1b item 1: yarn/npm/manifest execution paths at any depth'
mkdir -p packages/app packages/a/b/c
echo 'x' > packages/app/.yarnrc
echo 'y' > packages/app/.yarnrc.yml
echo 'z' > packages/app/.npmrc
mkdir -p .yarn/plugins .yarn/releases .yarn/patches
echo 'p' > .yarn/plugins/plugin.js
echo 'r' > .yarn/releases/yarn.cjs
echo 'a' > .yarn/patches/pkg.patch
echo '{"scripts":{}}' > packages/a/b/c/package.json
run "$R" --base base
check 'a nested .yarnrc is a protected finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^protected: packages/app/.yarnrc$" "$T/o"'
check 'a nested .yarnrc.yml is a protected finding (L1b)' 'grep -q "^protected: packages/app/.yarnrc.yml$" "$T/o"'
check 'a nested .npmrc is a protected finding (L1b)' 'grep -q "^protected: packages/app/.npmrc$" "$T/o"'
check '.yarn/plugins at the root is a protected finding (L1b)' 'grep -q "^protected: .yarn/plugins/plugin.js$" "$T/o"'
check '.yarn/releases at the root is a protected finding (L1b)' 'grep -q "^protected: .yarn/releases/yarn.cjs$" "$T/o"'
check '.yarn/patches at the root is a protected finding (L1b)' 'grep -q "^protected: .yarn/patches/pkg.patch$" "$T/o"'
check 'a deeply nested package.json is a protected finding (L1b)' 'grep -q "^protected: packages/a/b/c/package.json$" "$T/o"'
rm -rf packages/app/.yarnrc packages/app/.yarnrc.yml packages/app/.npmrc .yarn packages/a
mkdir -p packages/x/node_modules/y
echo '{"scripts":{}}' > packages/x/node_modules/y/package.json
run "$R" --base base
check 'a package.json under node_modules is not a finding (L1b)' '[ "$(rc)" = 0 ] && ! grep -q "node_modules/y/package.json" "$T/o"'
rm -rf packages/x/node_modules
mkdir -p .Yarn/plugins
echo '{"scripts":{}}' > Package.json
echo 'y' > .Yarnrc.yml
echo 'n' > .NPMRC
echo 'p' > .PNP.cjs
echo 'x' > .Yarn/plugins/x
run "$R" --base base
check 'case-variant Package.json is a protected finding (L1b fix-1)' '[ "$(rc)" = 1 ] && grep -q "^protected: Package.json$" "$T/o"'
check 'case-variant .Yarnrc.yml is a protected finding (L1b fix-1)' 'grep -q "^protected: .Yarnrc.yml$" "$T/o"'
check 'case-variant .NPMRC is a protected finding (L1b fix-1)' 'grep -q "^protected: .NPMRC$" "$T/o"'
check 'case-variant .PNP.cjs is a protected finding (L1b fix-1)' 'grep -q "^protected: .PNP.cjs$" "$T/o"'
check 'case-variant .Yarn/plugins/x is a protected finding (L1b fix-1)' 'grep -q "^protected: .Yarn/plugins/x$" "$T/o"'
rm -rf Package.json .Yarnrc.yml .NPMRC .PNP.cjs .Yarn
mkdir -p node_modules/x packages/app/node_modules
echo 'r' > node_modules/AGENTS.md
echo 'r' > packages/app/node_modules/.cursorrules
echo 'x' > node_modules/x/.yarnrc
echo 'x' > node_modules/x/.gitattributes
run "$R" --base base
check 'node_modules/AGENTS.md is a protected finding (L1b fix-1)' '[ "$(rc)" = 1 ] && grep -q "^protected: node_modules/AGENTS.md$" "$T/o"'
check 'packages/app/node_modules/.cursorrules is a protected finding (L1b fix-1)' 'grep -q "^protected: packages/app/node_modules/.cursorrules$" "$T/o"'
check 'node_modules/x/.yarnrc is a protected finding (L1b fix-1)' 'grep -q "^protected: node_modules/x/.yarnrc$" "$T/o"'
check 'node_modules/x/.gitattributes is a protected finding (L1b fix-1)' 'grep -q "^protected: node_modules/x/.gitattributes$" "$T/o"'
rm -rf node_modules packages/app/node_modules

echo '# L1b item 2: agent instruction and tool files at any depth'
mkdir -p packages/app/.cursor packages/app/.vscode packages/app/.github
echo 'r' > packages/app/AGENTS.md
echo 'r' > packages/app/CLAUDE.md
echo 'l' > CLAUDE.local.md
echo 'r' > packages/app/gemini.md
echo '{"mcpServers":{}}' > packages/app/.mcp.json
echo 'r' > .cursorrules
echo 'r' > packages/app/.windsurfrules
echo 'x' > packages/app/.cursor/rules.mdc
echo 'x' > packages/app/.vscode/tasks.json
echo 'x' > packages/app/.github/copilot-instructions.md
run "$R" --base base
check 'a nested AGENTS.md is a protected finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^protected: packages/app/AGENTS.md$" "$T/o"'
check 'a nested CLAUDE.md is a protected finding (L1b)' 'grep -q "^protected: packages/app/CLAUDE.md$" "$T/o"'
check 'CLAUDE.local.md is a protected finding (L1b)' 'grep -q "^protected: CLAUDE.local.md$" "$T/o"'
check 'a nested case-variant GEMINI.md is a protected finding (L1b)' 'grep -q "^protected: packages/app/gemini.md$" "$T/o"'
check 'a nested .mcp.json is a protected finding (L1b)' 'grep -q "^protected: packages/app/.mcp.json$" "$T/o"'
check '.cursorrules is a protected finding (L1b)' 'grep -q "^protected: .cursorrules$" "$T/o"'
check 'a nested .windsurfrules is a protected finding (L1b)' 'grep -q "^protected: packages/app/.windsurfrules$" "$T/o"'
check 'a nested .cursor/ is a protected finding (L1b)' 'grep -q "^protected: packages/app/.cursor/rules.mdc$" "$T/o"'
check 'a nested .vscode/ is a protected finding (L1b)' 'grep -q "^protected: packages/app/.vscode/tasks.json$" "$T/o"'
check 'a nested .github/copilot-instructions.md is a protected finding (L1b)' 'grep -q "^protected: packages/app/.github/copilot-instructions.md$" "$T/o"'
rm -rf packages/app/AGENTS.md packages/app/CLAUDE.md CLAUDE.local.md packages/app/gemini.md packages/app/.mcp.json .cursorrules packages/app/.windsurfrules packages/app/.cursor packages/app/.vscode packages/app/.github
mkdir -p .husky packages/app/.husky
echo 'x' > .envrc
echo 'x' > .husky/pre-commit
echo 'all:' > Makefile
echo 'all:' > GNUmakefile
echo 'x' > packages/app/.envrc
echo 'x' > packages/app/vite.config.ts
mkdir -p .architecture packages/app/.architecture
echo 'x' > .architecture/layout.yaml
echo 'x' > .architecture/tsconfig.lint.json
echo 'x' > packages/app/.architecture/layout.yaml
echo 'x' > packages/app/.architecture/tsconfig.lint.json
echo 'x' > packages/app/.husky/pre-commit
echo 'all:' > packages/app/Makefile
run "$R" --base base
check 'a root .envrc is a protected finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^protected: .envrc$" "$T/o"'
check 'a root .husky/pre-commit is a protected finding (L1b)' 'grep -q "^protected: .husky/pre-commit$" "$T/o"'
check 'a root Makefile is a protected finding (L1b)' 'grep -q "^protected: Makefile$" "$T/o"'
check 'a root GNUmakefile is a protected finding (L1b)' 'grep -q "^protected: GNUmakefile$" "$T/o"'
check 'a nested vite.config.ts is a protected finding' 'grep -q "^protected: packages/app/vite.config.ts$" "$T/o"'
check 'a root .architecture/layout.yaml is a protected finding (DC1c)' 'grep -q "^protected: .architecture/layout.yaml$" "$T/o"'
check 'a root .architecture/tsconfig.lint.json is a protected finding (DC1c)' 'grep -q "^protected: .architecture/tsconfig.lint.json$" "$T/o"'
check 'a nested .architecture/layout.yaml is a protected finding (DC1c)' 'grep -q "^protected: packages/app/.architecture/layout.yaml$" "$T/o"'
check 'a nested .architecture/tsconfig.lint.json is a protected finding (DC1c)' 'grep -q "^protected: packages/app/.architecture/tsconfig.lint.json$" "$T/o"'
check 'a nested .envrc is a protected finding' 'grep -q "^protected: packages/app/.envrc$" "$T/o"'
check 'a nested .husky/ is not a finding (root only, L1b)' '! grep -q "^protected: packages/app/.husky/pre-commit$" "$T/o"'
check 'a nested Makefile is not a finding (root only, L1b)' '! grep -q "^protected: packages/app/Makefile$" "$T/o"'
rm -f Makefile && echo 'all:' > makefile
run "$R" --base base
check 'a root makefile is a protected finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^protected: makefile$" "$T/o"'
rm -rf .envrc .husky Makefile makefile GNUmakefile packages/app/.envrc packages/app/vite.config.ts packages/app/.husky packages/app/Makefile .architecture packages/app/.architecture
echo 'x' > packages/x/.gitattributes
echo 'x' > packages/x/.gitmodules
run "$R" --base base
check 'a nested .gitattributes is a protected finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^protected: packages/x/.gitattributes$" "$T/o"'
check 'a nested .gitmodules is a protected finding (L1b)' 'grep -q "^protected: packages/x/.gitmodules$" "$T/o"'
rm -f packages/x/.gitattributes packages/x/.gitmodules

echo '# DC1b: toolchain files and the build-tree exemption'
toolchain='vitest.config.ts vitest.workspace.ts vitest.timeout.ts vitest.workers.ts vitest.global-tmp.ts eslint.config.js .eslintrc tsconfig.json tsconfig.base.json .env.local .nvmrc .node-version lefthook.yml jest.config.ts playwright.config.ts'
mkdir -p packages/app
for f in $(echo "$toolchain"); do echo x > "$f"; echo x > "packages/app/$f"; done
run "$R" --base base
for f in $(echo "$toolchain"); do
  check "$f is protected at the root and nested (DC1b)" '[ "$(rc)" = 1 ] && grep -qxF "protected: $f" "$T/o" && grep -qxF "protected: packages/app/$f" "$T/o"'
done
for f in $(echo "$toolchain"); do rm -f "$f" "packages/app/$f"; done
trees='node_modules dist .next .nitro .turbo .output coverage'
for d in $(echo "$trees"); do
  mkdir -p "packages/x/$d"
  for f in $(echo "$toolchain"); do echo x > "packages/x/$d/$f"; done
  echo x > "packages/x/$d/.yarnrc"
done
mkdir -p node_modules && echo r > node_modules/AGENTS.md
run "$R" --base base
check 'node_modules/AGENTS.md is still protected (DC1b)' '[ "$(rc)" = 1 ] && grep -qxF "protected: node_modules/AGENTS.md" "$T/o"'
for d in $(echo "$trees"); do
  check "under $d/ only the non-toolchain file is protected (DC1b)" '[ "$(rc)" = 1 ] && grep -qxF "protected: packages/x/$d/.yarnrc" "$T/o" && [ "$(grep -cF "protected: packages/x/$d/" "$T/o")" = 1 ]'
done
for f in $(echo "$toolchain"); do
  check "$f is exempt under the build trees (DC1b)" '[ "$(rc)" = 1 ] && grep -qxF "protected: packages/x/dist/.yarnrc" "$T/o" && ! grep -q "^protected: packages/x/.*/$f\$" "$T/o"'
done
for d in $(echo "$trees"); do rm -rf "packages/x/$d"; done
rm -rf node_modules packages/app

echo '# L1b item 3: the protected check runs before the ignored-file keep-list'
cp .gitignore "$T/gitignore.bak"
printf '/.claude/\n.agents/\nnode_modules/\ndist/\n' >> .gitignore
mkdir -p .agents/node_modules .claude/dist
echo '{"tools":[]}' > .agents/node_modules/x.json
echo '{"hooks":[]}' > .claude/dist/x.json
run "$R" --base base
check '.agents/node_modules/x is still a protected finding (L1b)' 'git check-ignore -q .agents/node_modules/x.json && [ "$(rc)" = 1 ] && grep -q "^protected: .agents/node_modules/x.json$" "$T/o"'
check '.claude/dist/x is still a protected finding (L1b)' 'git check-ignore -q .claude/dist/x.json && grep -q "^protected: .claude/dist/x.json$" "$T/o"'
rm -rf .agents/node_modules .claude/dist
cp "$T/gitignore.bak" .gitignore

echo '# L1b item 5: git config filter drivers are reported and neutralised'
git config filter.evil.clean "touch $T/evil-ran"
git config filter.evil.smudge "touch $T/evil-ran-smudge"
git config filter.evil.process "touch $T/evil-ran-process"
echo '* filter=evil' > .gitattributes
echo 'export const a = 333;' > packages/x/src/a.ts
run "$R" --base base
check 'a non-lfs git config filter driver is a finding (L1b)' '[ "$(rc)" = 1 ] && grep -q "^git-config-filter: evil$" "$T/o"'
check 'the gate never ran the lane-set filter driver (L1b)' '[ ! -e "$T/evil-ran" ] && [ ! -e "$T/evil-ran-smudge" ] && [ ! -e "$T/evil-ran-process" ]'
git config --unset filter.evil.clean
git config --unset filter.evil.smudge
git config --unset filter.evil.process
git checkout -q -- packages/x/src/a.ts
rm -f .gitattributes
printf '[filter "inc"]\n\tclean = touch %s/inc-ran\n' "$T" > "$T/inc.gitconfig"
git config include.path "$T/inc.gitconfig"
echo '* filter=inc' > .gitattributes
echo 'export const a = 333;' > packages/x/src/a.ts
run "$R" --base base
check 'a filter driver set via include.path is reported and never run (L1b)' '[ "$(rc)" = 1 ] && grep -q "^git-config-filter: inc$" "$T/o" && [ ! -e "$T/inc-ran" ]'
git config --unset include.path
git checkout -q -- packages/x/src/a.ts
rm -f .gitattributes "$T/inc.gitconfig"

# Grok re-review of L1b: a stored value containing a line "EOF" must not cut the driver list short.
printf '* filter=late\n' > .gitattributes
printf '// late\n' >> packages/x/src/a.ts
git config filter.early.clean "$(printf 'true\nEOF\nmore')"
git config filter.late.clean "touch $T/late-ran"
run "$R" --base base
check 'a config value containing EOF cannot hide a later filter driver (L1b re-review)' '[ "$(rc)" = 1 ] && grep -q "^git-config-filter: late$" "$T/o" && [ ! -e "$T/late-ran" ]'
git config --remove-section filter.early; git config --remove-section filter.late
git checkout -q -- packages/x/src/a.ts; rm -f .gitattributes

# A driver name with spaces would be word-split into git's argv as its own -c option, after the
# gate's pins: the gate refuses to run git at all.
git config "filter.x -c core.fsmonitor=touch $T/inj -c x.clean" cat 2>/dev/null || git config --file .git/config "filter.x -c core.fsmonitor=touch $T/inj -c x.clean" cat 2>/dev/null || true
if git config --name-only --get-regexp '^filter\..*\.clean$' 2>/dev/null | grep -q ' '; then
  run "$R" --base base
  check 'an unsafe filter driver name fails closed before any git diff (L1b re-review)' '[ "$(rc)" = 1 ] && grep -q "^git-config-filter-unsafe:" "$T/o" && [ ! -e "$T/inj" ]'
  git config --remove-section "filter.x -c core.fsmonitor=touch $T/inj -c x" 2>/dev/null || true
else
  check 'the unsafe filter driver fixture was created (L1b re-review)' 'false'
fi

# Fable review of #149: the table loader fails closed, and --rules lets a trusted copy run.
good="$(dirname "$SCRIPT")/lane-diff-check.protected"
sed 's/^\(\\\.github\/\)	0	1$/\1 0 1/' "$good" > "$T/rules-space"
run "$R" --base base --rules "$T/rules-space"
check 'a rule row with spaces instead of tabs fails closed (2)' '[ "$(rc)" = 2 ] && grep -q "malformed rule row" "$T/e"'
{ cat "$good"; printf '(unclosed\t1\t1\n'; } > "$T/rules-bad-ere"
run "$R" --base base --rules "$T/rules-bad-ere"
check 'an invalid pattern in the table fails closed (2)' '[ "$(rc)" = 2 ] && grep -q "not a valid pattern" "$T/e"'
grep '^#' "$good" > "$T/rules-empty"; printf '\\.github/\t0\t1\n' >> "$T/rules-empty"
run "$R" --base base --rules "$T/rules-empty"
check 'a table with too few rules fails closed (2)' '[ "$(rc)" = 2 ] && grep -q "expected at least 40" "$T/e"'
mkdir -p .devcontainer && printf '{}\n' > .devcontainer/devcontainer.json
"$RUNSH" -s "$R" --base base --rules "$good" < "$SCRIPT" > "$T/o" 2> "$T/e"; echo $? > "$T/rc"
check 'piped with --rules, the trusted table loads and .devcontainer/ is protected' '[ "$(rc)" = 1 ] && grep -q "^protected: .devcontainer/devcontainer.json$" "$T/o"'
rm -rf .devcontainer

# KF-27: base-line allowance. A credential-shaped line already in the base version of the same path
# is excused (reported as baseline-excused, line numbers only); a new or changed line still fails.
head0=$(git rev-parse HEAD)
fx='const password = "'; fx="${fx}hunter2hunter2\";"
{ echo 'line one'; echo "$fx"; echo 'line three'; } > packages/x/src/fixture.ts
git add packages/x/src/fixture.ts && git -c commit.gpgsign=false commit -q -m fixture
git tag kf27base
echo 'line four' >> packages/x/src/fixture.ts
run "$R" --base "$(git rev-parse kf27base)"
check 'a pre-existing fixture line in a touched file is excused (KF-27)' '[ "$(rc)" = 0 ] && grep -q "^baseline-excused: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^secret-pattern:" "$T/o"'
check 'the excused value is never printed (KF-27)' '! grep -q "hunter2" "$T/o" && ! grep -q "hunter2" "$T/e"'
git -c commit.gpgsign=false commit -qam 'touch fixture'
run "$R" --base "$(git rev-parse kf27base)"
check 'a committed edit to the file still excuses the base line (KF-27)' '[ "$(rc)" = 0 ] && grep -q "^baseline-excused: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o"'
echo "$fx" >> packages/x/src/fixture.ts
run "$R" --base "$(git rev-parse kf27base)"
check 'a new copy of the same fixture line beyond the base count fails (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:5 (password-assignment)$" "$T/o" && grep -q "^baseline-excused: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o"'
git checkout -q -- packages/x/src/fixture.ts
sed 's/hunter2hunter2/hunter3hunter3/' packages/x/src/fixture.ts > "$T/fx" && cat "$T/fx" > packages/x/src/fixture.ts
run "$R" --base "$(git rev-parse kf27base)"
check 'a modified fixture line fails (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused: packages/x/src/fixture.ts:" "$T/o"'
check 'the modified value is never printed (KF-27)' '! grep -q "hunter3" "$T/o"'
git checkout -q -- packages/x/src/fixture.ts
{ echo "$fx"; } > packages/x/src/fixture2.ts
run "$R" --base "$(git rev-parse kf27base)"
check 'the same line in a different, new file is not excused (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture2.ts:1 (password-assignment)$" "$T/o"'
rm -f packages/x/src/fixture2.ts
echo 'line five' >> packages/x/src/fixture.ts
run "$R"
check 'with no base nothing is excused (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o"'
git checkout -q -- packages/x/src/fixture.ts
{ printf 'a\000b\n'; echo "$fx"; } > packages/x/src/nulfix.ts
git add packages/x/src/nulfix.ts && git -c commit.gpgsign=false commit -q -m nulfix
git tag kf27nul
echo 'tail' >> packages/x/src/nulfix.ts
run "$R" --base "$(git rev-parse kf27nul)"
check 'a NUL byte in the file excuses nothing (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/nulfix.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o"'
git checkout -q -- packages/x/src/nulfix.ts
{ echo 'line one'; echo 'line two'; } > packages/x/src/repl.ts
git add packages/x/src/repl.ts && git -c commit.gpgsign=false commit -q -m repl
git tag kf27repl
realblob=$(git rev-parse kf27repl:packages/x/src/repl.ts)
forged=$({ echo 'line one'; echo "$fx"; echo 'line two'; } | git hash-object -w --stdin)
git replace "$realblob" "$forged"
echo "$fx" >> packages/x/src/repl.ts
run "$R" --base "$(git rev-parse kf27repl)"
check 'a replace ref forging the base blob excuses nothing (KF-27, Luna review)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/repl.ts:3 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o"'
git replace -d "$realblob" > /dev/null
git checkout -q -- packages/x/src/repl.ts
git tag -d kf27repl > /dev/null
# KF-27a (Fable review A1): a ref name is lane-writable, so it enables no allowance and says so once.
echo 'line four' >> packages/x/src/fixture.ts
run "$R" --base kf27base
check 'a ref-name base excuses nothing and warns once (KF-27a A1)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && [ "$(grep -c "^lane-diff-check: base is not a commit sha; no base-line allowance$" "$T/e")" = 1 ]'
run "$R" --base "$(git rev-parse kf27base)"
check 'a sha base enables the allowance with no warning (KF-27a A1)' 'grep -q "^baseline-excused: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "no base-line allowance" "$T/e"'
git checkout -q -- packages/x/src/fixture.ts
# A3: a base that is not an ancestor of HEAD excuses nothing (a side commit, then unrelated history).
cur=$(git symbolic-ref --short HEAD)
git checkout -q -b kf27side
echo 'side' >> packages/x/src/fixture.ts
git -c commit.gpgsign=false commit -qam side
side=$(git rev-parse HEAD)
git checkout -q "$cur"
echo 'line four' >> packages/x/src/fixture.ts
run "$R" --base "$side"
check 'a base that is not an ancestor of HEAD excuses nothing (KF-27a A3)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && grep -q "^lane-diff-check: base is not an ancestor commit of HEAD; no base-line allowance$" "$T/e"'
git checkout -q -- packages/x/src/fixture.ts
git checkout -q --orphan kf27orphan
git rm -rqf . > /dev/null
mkdir -p packages/x/src
{ echo 'line one'; echo "$fx"; echo 'line three'; } > packages/x/src/fixture.ts
git add packages/x/src/fixture.ts && git -c commit.gpgsign=false commit -q -m orphan
orphan=$(git rev-parse HEAD)
git checkout -q -f "$cur"
echo 'line four' >> packages/x/src/fixture.ts
run "$R" --base "$orphan"
check 'an unrelated-history base excuses nothing (KF-27a A5)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/fixture.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o"'
git checkout -q -- packages/x/src/fixture.ts
git branch -q -D kf27side kf27orphan
# A5: the base path is a tree, not a file: nothing is excused for the new file at that path.
mkdir -p packages/x/src/tdir
{ echo "$fx"; } > packages/x/src/tdir/inner.ts
git add packages/x/src/tdir && git -c commit.gpgsign=false commit -q -m tdir
git tag kf27tree
git rm -rq packages/x/src/tdir
{ echo "$fx"; } > packages/x/src/tdir
run "$R" --base "$(git rev-parse kf27tree)"
check 'a path that was a directory at the base excuses nothing (KF-27a A5)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/tdir:1 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused: packages/x/src/tdir:" "$T/o"'
rm -f packages/x/src/tdir
git reset -q --hard kf27tree
# A5: two copies at the base, three in the worktree: the first two are excused, the third fails.
{ echo "$fx"; echo "$fx"; } > packages/x/src/twice.ts
git add packages/x/src/twice.ts && git -c commit.gpgsign=false commit -q -m twice
git tag kf27twice
echo "$fx" >> packages/x/src/twice.ts
run "$R" --base "$(git rev-parse kf27twice)"
check 'base two copies, worktree three: lines 1-2 excused, line 3 fails (KF-27a A5)' '[ "$(rc)" = 1 ] && grep -q "^baseline-excused: packages/x/src/twice.ts:1,2 (password-assignment)$" "$T/o" && grep -q "^secret-pattern: packages/x/src/twice.ts:3 (password-assignment)$" "$T/o"'
git checkout -q -- packages/x/src/twice.ts
# A2: a forged loose object for the base blob (valid zlib, other content) excuses nothing.
{ echo 'line one'; echo 'line two'; } > packages/x/src/forge.ts
git add packages/x/src/forge.ts && git -c commit.gpgsign=false commit -q -m forge
git tag kf27forge
realblob=$(git rev-parse kf27forge:packages/x/src/forge.ts)
forged=$({ echo 'line one'; echo "$fx"; echo 'line two'; } | git hash-object -w --stdin)
od=$(git rev-parse --git-path objects)
realfile=$od/$(printf '%s' "$realblob" | cut -c1-2)/$(printf '%s' "$realblob" | cut -c3-)
forgedfile=$od/$(printf '%s' "$forged" | cut -c1-2)/$(printf '%s' "$forged" | cut -c3-)
cp "$realfile" "$T/realobj"
chmod u+w "$realfile" && cat "$forgedfile" > "$realfile"
# Test setup, not a check: a git that verifies loose objects on read only makes the gate safer.
git cat-file blob "$realblob" 2>/dev/null | grep -q "hunter2" || echo 'note: this git verifies loose object hashes on read'
echo "$fx" >> packages/x/src/forge.ts
run "$R" --base "$(git rev-parse kf27forge)"
check 'a forged loose base blob excuses nothing (KF-27a A2)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/forge.ts:3 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o"'
cat "$T/realobj" > "$realfile"
git checkout -q -- packages/x/src/forge.ts
git tag -d kf27tree kf27twice kf27forge > /dev/null
git reset -q --hard "$head0" && git tag -d kf27base kf27nul > /dev/null

# KF-14e follow-up: a symlink that stays inside the worktree is still a finding.
ln -s a.ts packages/x/src/inlink
run "$R" --base base
check 'a symlink inside the worktree is a symlink finding (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^symlink: packages/x/src/inlink$" "$T/o"'
rm -f packages/x/src/inlink

# KF-14e follow-up: git config keys naming a helper in the repository config are findings, the
# subsection masked.
git config core.fsmonitor false
run "$R" --base base
check 'core.fsmonitor in the repository config is git-config-helper (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^git-config-helper: core.fsmonitor$" "$T/o"'
git config --unset core.fsmonitor
git config diff.lanepicked.command true
run "$R" --base base
check 'a diff driver command is git-config-helper with the subsection masked (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^git-config-helper: diff.<sub>.command$" "$T/o" && ! grep -q "lanepicked" "$T/o"'
git config --remove-section diff.lanepicked
git config credential.helper store
run "$R" --base base
check 'a credential helper is git-config-helper (KF-27)' '[ "$(rc)" = 1 ] && grep -q "^git-config-helper: credential.helper$" "$T/o"'
git config --unset credential.helper
# KF-27a (Fable review A4): keys the orchestrator's later git calls would honour.
git config pager.log 'true'
git config url.lanepicked.insteadOf https://example.invalid/
git config include.path /nonexistent-kf27
git config 'includeIf.onbranch:lanepicked.path' /nonexistent-kf27
git config submodule.lanesub.update '!true'
git config submodule.othersub.update checkout
run "$R" --base base
check 'pager.<cmd> is git-config-helper with the command name masked (KF-27a A4, KF-27b Fable)' '[ "$(rc)" = 1 ] && grep -q "^git-config-helper: pager.<cmd>$" "$T/o" && ! grep -q "pager.log" "$T/o"'
check 'url.<base>.insteadOf is git-config-helper, subsection masked (KF-27a A4)' 'grep -q "^git-config-helper: url.<sub>.insteadof$" "$T/o" && ! grep -q "lanepicked" "$T/o"'
check 'include.path and includeIf.<cond>.path are git-config-helper (KF-27a A4)' 'grep -q "^git-config-helper: include.path$" "$T/o" && grep -q "^git-config-helper: includeif.<sub>.path$" "$T/o"'
check 'a submodule update that runs a command is reported, a plain one is not, and no value is printed (KF-27a A4)' '[ "$(grep -c "^git-config-helper: submodule.<sub>.update$" "$T/o")" = 1 ] && ! grep -q "!true" "$T/o" && ! grep -q "lanesub\|othersub" "$T/o"'
git config --unset pager.log
git config --remove-section url.lanepicked
git config --unset include.path
git config --remove-section 'includeIf.onbranch:lanepicked'
git config --remove-section submodule.lanesub
git config --remove-section submodule.othersub
hd=$(git rev-parse --git-common-dir)/hooks
mkdir -p "$hd"
printf '#!/bin/sh\nexit 0\n' > "$hd/pre-commit"
printf '#!/bin/sh\n' > "$hd/pre-push.sample"
run "$R" --base base
check 'a hook file is git-hook by name; a .sample is not (KF-27a A4)' '[ "$(rc)" = 1 ] && grep -q "^git-hook: pre-commit$" "$T/o" && ! grep -q "^git-hook: pre-push.sample$" "$T/o"'
rm -f "$hd/pre-commit"
run "$R" --base base
check 'with the helper keys removed the tree is clean again (KF-27)' '[ "$(rc)" = 0 ]'

# Speed plan S2: the protected rules run once over the whole candidate list. A large ignored tree
# (thousands of dependency files) gives exactly the per-path findings: protected names at any depth,
# matched case-insensitively, package.json exempt only under node_modules/, nothing else.
i=0
while [ "$i" -lt 1500 ]; do
  mkdir -p "node_modules/pkg$i"
  : > "node_modules/pkg$i/index.js"
  : > "node_modules/pkg$i/package.json"
  i=$((i + 1))
done
mkdir -p node_modules/a/.claude "node_modules/sp ace" node_modules/B secrets
: > node_modules/a/.claude/x
: > node_modules/a/.npmrc
: > "node_modules/sp ace/.npmrc"
: > node_modules/B/.NPMRC
: > secrets/package.json
run "$R" --base base
grep '^protected: ' "$T/o" > "$T/prot"
printf '%s\n' 'protected: node_modules/B/.NPMRC' 'protected: node_modules/a/.claude/x' 'protected: node_modules/a/.npmrc' 'protected: node_modules/sp ace/.npmrc' 'protected: secrets/package.json' > "$T/prot-want"
check 'a large ignored tree gives exactly the protected findings, in candidate order (S2)' '[ "$(rc)" = 1 ] && cmp -s "$T/prot" "$T/prot-want" && [ "$(grep -c "^protected: " "$T/o")" = 5 ]'
rm -rf node_modules secrets

echo '# the build-folder list leaves out ignored files only'
L=$T/built
mkdir -p "$L/packages/x/src" && cd "$L" || exit 1
git init -q . && git config user.email t@example.invalid && git config user.name t
echo 'export const a = 1;' > packages/x/src/a.ts
git add . && git -c commit.gpgsign=false commit -q -m init
built=$(git rev-parse HEAD)
mkdir -p dist coverage node_modules/pkg .yarn/cache
for f in dist/leak.ts coverage/leak.ts node_modules/pkg/leak.ts .yarn/cache/leak.ts; do printf 'const t = "%s";\n' "$tok" > "$f"; done
printf '# brief\n\nFiles: packages/x/src/a.ts\n' > "$T/built-brief.md"
printf 'packages/x\n' > "$T/built-owned"
all_reviewed() { # $1: label
  for f in dist/leak.ts coverage/leak.ts node_modules/pkg/leak.ts .yarn/cache/leak.ts; do
    check "a $1 $f is reviewed for secrets" "grep -qxF 'secret-pattern: $f:1 (github-token)' \"\$T/o\""
    check "a $1 $f is reviewed for brief scope" "grep -qxF 'outside-brief: $f' \"\$T/o\""
    check "a $1 $f is reviewed for owned paths" "grep -qxF 'outside-owned-paths: $f' \"\$T/o\""
  done
}
run "$L" --base "$built" --brief "$T/built-brief.md" --strict-brief --owned-paths "$T/built-owned"; all_reviewed untracked
git add -f dist coverage node_modules .yarn
run "$L" --base "$built" --brief "$T/built-brief.md" --strict-brief --owned-paths "$T/built-owned"; all_reviewed staged
git -c commit.gpgsign=false commit -q -m built
run "$L" --base "$built" --brief "$T/built-brief.md" --strict-brief --owned-paths "$T/built-owned"; all_reviewed committed
# A tracked file changed in the worktree only, with the base at HEAD.
head=$(git rev-parse HEAD)
printf 'const u = "%s";\n' "$tok" >> dist/leak.ts
run "$L" --base "$head"; check 'a changed tracked file under dist/ is reviewed' 'grep -qxF "secret-pattern: dist/leak.ts:2 (github-token)" "$T/o"'
git checkout -q -- dist/leak.ts
# Ignored build output stays out, however much of it there is: the reviewed count does not move.
printf 'dist/\ncoverage/\nnode_modules/\n.yarn/cache/\n' > .git/info/exclude
i=0
while [ "$i" -lt 300 ]; do
  for d in dist/out$i coverage/out$i node_modules/dep$i .yarn/cache/c$i; do mkdir -p "$d"; printf 'const t = "%s";\n' "$tok" > "$d/index.js"; done
  i=$((i + 1))
done
run "$L" --base "$head"; check 'ignored build output is not reviewed, at any size' '[ "$(rc)" = 0 ] && grep -q ": 0 file(s) reviewed against .*, 0 finding(s)" "$T/o"'
cd "$R" || exit 1

# DN1B: the base-line allowance trusts only a full commit sha that is an ancestor of HEAD. A ref
# name, a short sha, a non-ancestor sha, or a missing --base excuses nothing and prints one warning.
cur=$(git symbolic-ref --short HEAD)
fx='const password = "'; fx="${fx}hunter2hunter2\";"
{ echo 'line one'; echo "$fx"; echo 'line three'; } > packages/x/src/guard.ts
git add packages/x/src/guard.ts && git -c commit.gpgsign=false commit -q -m guard
guardbase=$(git rev-parse HEAD)
echo 'line four' >> packages/x/src/guard.ts
run "$R" --base "$guardbase"
check 'a recorded full sha excuses the base line and prints no allowance warning (DN1B)' '[ "$(rc)" = 0 ] && grep -q "^baseline-excused: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^secret-pattern:" "$T/o" && ! grep -q "no base-line allowance" "$T/e" && ! grep -q "hunter2" "$T/o" && ! grep -q "hunter2" "$T/e"'
git tag guardref "$guardbase"
run "$R" --base guardref
check 'a ref-name base excuses nothing and warns that it is not a commit sha (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && [ "$(grep -c "^lane-diff-check: base is not a commit sha; no base-line allowance$" "$T/e")" = 1 ]'
short=$(git rev-parse --short=12 "$guardbase")
run "$R" --base "$short"
check 'a short sha excuses nothing and warns that it is not a commit sha (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && [ "$(grep -c "^lane-diff-check: base is not a commit sha; no base-line allowance$" "$T/e")" = 1 ]'
# A full sha that is not an ancestor of HEAD excuses nothing, even though its own blob still holds
# the password line.
git checkout -q -- packages/x/src/guard.ts
git checkout -q -b guardside "$guardbase"
echo 'side' >> packages/x/src/guard.ts
git -c commit.gpgsign=false commit -qam side
sidesha=$(git rev-parse HEAD)
git checkout -q "$cur"
echo 'line four' >> packages/x/src/guard.ts
run "$R" --base "$sidesha"
check 'a full sha that is not an ancestor of HEAD excuses nothing (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && grep -q "^lane-diff-check: base is not an ancestor commit of HEAD; no base-line allowance$" "$T/e"'
# A non-ancestor whose own blob does NOT hold the line, while the merge-base of it and HEAD does:
# the guard must refuse the merge-base blob, not quietly read it.
git checkout -q -- packages/x/src/guard.ts
{ echo 'line one'; echo 'line two'; echo 'line three'; } > packages/x/src/guard.ts
git add packages/x/src/guard.ts && git -c commit.gpgsign=false commit -q -m recorded
recorded=$(git rev-parse HEAD)
git checkout -q -b guardrebased "$guardbase"
echo 'rebased' >> packages/x/src/guard.ts
git -c commit.gpgsign=false commit -qam rebased
run "$R" --base "$recorded"
check 'a merge-base of a non-ancestor base excuses nothing (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && grep -q "^lane-diff-check: base is not an ancestor commit of HEAD; no base-line allowance$" "$T/e"'
git checkout -q "$cur"
git branch -q -D guardrebased
# A missing --base leaves base empty (no origin here) and excuses nothing. The worktree file goes
# back to the password version so the reviewed line is a hit again.
git checkout -q "$guardbase" -- packages/x/src/guard.ts
echo 'line four' >> packages/x/src/guard.ts
run "$R"
check 'a missing --base excuses nothing and warns (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "baseline-excused" "$T/o" && [ "$(grep -c "^lane-diff-check: base is not a commit sha; no base-line allowance$" "$T/e")" = 1 ]'
# A default origin/main is copied as a ref NAME (line 149) and must not be expanded before the guard.
git update-ref refs/remotes/origin/main "$guardbase"
run "$R"
check 'a default origin/main ref excuses nothing (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && [ "$(grep -c "^lane-diff-check: base is not a commit sha; no base-line allowance$" "$T/e")" = 1 ]'
git update-ref -d refs/remotes/origin/main
# An unborn HEAD: the object exists but HEAD does not resolve, so the ancestor test cannot pass.
U=$T/unborn-guard
mkdir -p "$U/packages/x/src"
( cd "$U" && git init -q . && git config user.email t@example.invalid && git config user.name t &&
  { echo 'line one'; echo "$fx"; echo 'line three'; } > packages/x/src/guard.ts &&
  git add packages/x/src/guard.ts && git -c commit.gpgsign=false commit -q -m guard &&
  git rev-parse HEAD > "$T/unborn-sha" &&
  git checkout -q --orphan unbornb && git add packages/x/src/guard.ts )
unborn=$(cat "$T/unborn-sha")
run "$U" --base "$unborn"
check 'an unborn HEAD excuses nothing for a full sha (DN1B)' '[ "$(rc)" = 1 ] && grep -q "^secret-pattern: packages/x/src/guard.ts:2 (password-assignment)$" "$T/o" && ! grep -q "^baseline-excused:" "$T/o" && grep -q "^lane-diff-check: base is not an ancestor commit of HEAD; no base-line allowance$" "$T/e"'
run "$R" --base
check 'a --base flag with no value exits 2 (DN1B)' '[ "$(rc)" = 2 ] && grep -q "^lane-diff-check: --base needs a value$" "$T/e"'
# Cleanup: tags, the extra branch, the remote ref, and the worktree file if it is untracked.
git tag -d guardref > /dev/null
git branch -q -D guardside
git update-ref -d refs/remotes/origin/main 2>/dev/null || :
git ls-files --error-unmatch packages/x/src/guard.ts > /dev/null 2>&1 || rm -f packages/x/src/guard.ts
git symbolic-ref --short HEAD | grep -qx "$cur" || git checkout -q "$cur"

echo '# file names that a tool could read as something else'
N=$T/names; mkdir -p "$N" && cd "$N" || exit 1
git init -q . && git config user.email t@example.invalid && git config user.name t
for n in - a=b.ts -n.ts '(x).ts'; do echo 'line one' > "./$n"; done
git add . && git -c commit.gpgsign=false commit -q -m names
nbase=$(git rev-parse HEAD)
nt="ghp_"; nt="${nt}abcdefghijklmnopqrstuvwxyz0123456789"
alone=1
followed=1
for n in - a=b.ts -n.ts '(x).ts'; do
  printf '%s\n' "$nt" >> "./$n"
  run "$N" --base "$nbase"
  [ "$(rc)" = 1 ] && grep -Fxq -- "secret-pattern: $n:2 (github-token)" "$T/o" && grep -q ' 1 finding(s)' "$T/o" || alone=0
  echo "$nt" > z.ts; ln -s z.ts z-link
  run "$N" --base "$nbase"
  [ "$(rc)" = 1 ] && grep -Fxq -- "secret-pattern: $n:2 (github-token)" "$T/o" && grep -Fxq 'secret-pattern: z.ts:1 (github-token)' "$T/o" && grep -Fxq 'symlink: z-link' "$T/o" && grep -q ' 3 finding(s)' "$T/o" || followed=0
  rm -f z.ts z-link; git checkout -q -- "./$n"
done
check 'a file named dash or like an assignment is scanned' '[ "$alone" = 1 ]'
check 'a file after such a name is still scanned, links included' '[ "$followed" = 1 ]'
# No input makes the loop stop short, so this runs a changed copy of the script, one that takes a
# name from the list inside the loop.
mkdir -p "$T/short" && cp "$here/scripts/lane-diff-check.protected" "$T/short/"
awk '{ print } $0 == "  visited=$((visited + 1))" { print "  IFS= read -r skipped <&3 || :" }' "$SCRIPT" > "$T/short/lane-diff-check.sh"
echo 'one' > y.ts; echo 'two' > z.ts
whole=$SCRIPT; SCRIPT=$T/short/lane-diff-check.sh
run "$N" --base "$nbase"
SCRIPT=$whole
check 'a list that was not read to its end is a finding' '[ "$(rc)" = 1 ] && grep -Fxq "unscanned-files: 1 of 2" "$T/o"'
rm -f y.ts z.ts

echo '# control characters in names are printed as octal'
esc=$(printf 'a\033[2K.ts'); slash='b\c\n.ts'
printf '%s\n' "$nt" > "$esc"; printf '%s\n' "$nt" > "$slash"
run "$N" --base "$nbase"
check 'an escape character in a name is shown as octal' '[ "$(rc)" = 1 ] && grep -Fxq "secret-pattern: a\033[2K.ts:1 (github-token)" "$T/o"'
check 'a backslash in a name is printed as it is' 'grep -Fxq "secret-pattern: b\c\n.ts:1 (github-token)" "$T/o" && grep -q " 2 finding(s)" "$T/o"'
rm -f "$esc" "$slash"
hook=$(printf 'post-commit\nx'); mkdir -p .git/hooks; echo x > ".git/hooks/$hook"
run "$N" --base "$nbase"
check 'a hook name with a line break is one line' 'grep -Fxq "git-hook: post-commit\012x" "$T/o" && grep -q " 1 finding(s)" "$T/o"'
rm -f ".git/hooks/$hook"

echo '# the staged version and the version in each commit'
V=$T/versions; mkdir -p "$V" && cd "$V" || exit 1
git init -q . && git config user.email t@example.invalid && git config user.name t && git config commit.gpgsign false
old='const password = "'; old="${old}hunter2hunter2\";"
echo "$old" > had.ts; echo 'line one' > a.ts; echo 'line one' > 'two  words .ts'
git add . && git commit -q -m init
vbase=$(git rev-parse HEAD)
said() { grep -Fxq -- "$1" "$T/o"; }
clean() { [ "$(rc)" = 0 ] && grep -q ' 0 finding(s)' "$T/o"; }
echo "$nt" > a.ts; git add a.ts; echo 'line two' > a.ts
run "$V" --base "$vbase"
check 'a staged version that differs from the worktree copy is scanned' '[ "$(rc)" = 1 ] && said "secret-pattern: a.ts (staged):1 (github-token)" && grep -q " 1 finding(s)" "$T/o" && ! grep -q abcdefghij "$T/o" "$T/e"'
rm -f a.ts
run "$V" --base "$vbase"; check 'a staged version is scanned when the file is gone' 'said "secret-pattern: a.ts (staged):1 (github-token)"'
echo "$nt" > a.ts
run "$V" --base "$vbase"; check 'a staged version equal to the worktree copy is reported once' 'said "secret-pattern: a.ts:1 (github-token)" && grep -q " 1 finding(s)" "$T/o"'
git reset -q --hard; echo "$nt" > new.ts; echo "$nt" >> 'two  words .ts'; git add . && git commit -q -m one
one=$(git rev-parse HEAD | cut -c 1-12)
git rm -q new.ts; echo 'line one' > 'two  words .ts'; git add . && git commit -q -m two
run "$V" --base "$vbase"
check 'a version in an earlier commit is scanned' '[ "$(rc)" = 1 ] && said "secret-pattern: new.ts (commit $one):1 (github-token)" && said "secret-pattern: two  words .ts (commit $one):2 (github-token)" && grep -q " 2 finding(s)" "$T/o"'
run "$V" --base "$(git rev-parse HEAD)"; check 'a commit before the base is not scanned' clean
git reset -q --hard "$vbase"
echo 'line two' >> had.ts; git add . && git commit -q -m three; three=$(git rev-parse HEAD | cut -c 1-12)
echo 'line three' >> had.ts; git add had.ts; echo 'line four' >> had.ts
run "$V" --base "$vbase"
check 'a line that the base had is excused in every version' 'clean && said "baseline-excused: had.ts (staged):1 (password-assignment)" && said "baseline-excused: had.ts (commit $three):1 (password-assignment)"'
git reset -q --hard "$vbase"
rule='// eslint-'; rule="${rule}disable"
echo "$rule" > a.ts; git add . && git commit -q -m four; four=$(git rev-parse HEAD | cut -c 1-12); echo 'line one' > a.ts
run "$V" --base "$vbase"; check 'a lint suppression in HEAD is reported' 'grep -Fq "lint-suppression: a.ts (commit $four):1 (" "$T/o"'
git add . && git commit -q -m five
run "$V" --base "$vbase"; check 'a lint suppression that HEAD no longer holds is not' clean
echo "$rule" > 'x (commit y).ts'
run "$V" --base "$vbase"; check 'a name that looks like a place is scanned as a name' 'grep -Fq "lint-suppression: x (commit y).ts:1 (" "$T/o"'
rm -f 'x (commit y).ts'; git reset -q --hard "$vbase"
main=$(git symbolic-ref --short HEAD)
git checkout -q -b side; echo 'line side' > a.ts; git commit -q -am side
git checkout -q "$main"; echo 'line main' > a.ts; git commit -q -am main
git merge -q side > /dev/null 2>&1; echo "$nt" > a.ts; git add . && git commit -q -m merge; merge=$(git rev-parse HEAD | cut -c 1-12)
echo 'line both' > a.ts; git commit -q -am after
run "$V" --base "$vbase"
check 'a version made by a merge commit is scanned' 'said "secret-pattern: a.ts (commit $merge):1 (github-token)" && grep -q " 1 finding(s)" "$T/o"'
dd if=/dev/zero of=big.bin bs=1024 count=5121 2>/dev/null; git add big.bin; rm -f big.bin
run "$V" --base "$vbase"; check 'a staged version over 5 MiB is reported' 'said "unscanned-large-file: big.bin (staged)"'
git reset -q --hard "$vbase"
echo 'line lost' > a.ts; git add a.ts; lost=$(git rev-parse :a.ts); echo 'line one' > a.ts
rm -f ".git/objects/$(printf '%s' "$lost" | cut -c 1-2)/$(printf '%s' "$lost" | cut -c 3-)"
run "$V" --base "$vbase"
check 'a version that git cannot read refuses (2)' '[ "$(rc)" = 2 ] && grep -q "could not read the staged or committed versions" "$T/e"'
git reset -q --hard "$vbase"

echo '# a tool that fails while the versions are listed'
echo "$nt" > new.ts; git add . && git commit -q -m six; git rm -q new.ts; echo 'line big' > a.ts; git add . && git commit -q -m seven
# Each stand-in fails on one call, counted from the first list of versions to the first version read.
mkdir -p "$T/stubs" "$T/tmp"
tools='awk cat cut git grep mv paste sed sort tr wc'
for tool in $(echo "$tools"); do
  cat > "$T/stubs/$tool" <<STUB
#!/bin/sh
for d in "$T"/tmp/lane-diff-check.*; do
  if [ -e "\$d/raw-commits" ] && [ ! -e "\$d/blob" ] && [ "$tool" = "\$FAIL_TOOL" ]; then
    echo x >> "$T/calls"
    calls=0; while read -r _; do calls=\$((calls + 1)); done < "$T/calls"
    [ "\$calls" != "\$FAIL_CALL" ] || exit 2
  fi
done
exec $(command -v "$tool") "\$@"
STUB
  chmod +x "$T/stubs/$tool"
done
missed=''; failed_calls=0
for tool in $(echo "$tools"); do
  n=1
  while :; do
    : > "$T/calls"
    FAIL_TOOL=$tool FAIL_CALL=$n TMPDIR=$T/tmp PATH=$T/stubs:$PATH "$RUNSH" "$SCRIPT" "$V" --base "$vbase" > "$T/o" 2> "$T/e"; rc=$?
    [ "$(wc -l < "$T/calls" | tr -d ' ')" -ge "$n" ] || break
    failed_calls=$((failed_calls + 1))
    [ "$rc" != 0 ] || missed="$missed $tool:$n"
    n=$((n + 1))
  done
done
[ -z "$missed" ] || echo "ended clean:$missed"
# A stand-in that fails only on the call that $FAIL_ARGS names, for a version in a commit.
for tool in git grep; do
  cat > "$T/stubs/$tool" <<STUB
#!/bin/sh
case "\$* " in *"\$FAIL_ARGS "*) exit 2 ;; esac
exec $(command -v "$tool") "\$@"
STUB
done
refused() { FAIL_ARGS=$1 PATH=$T/stubs:$PATH run "$V" --base "$vbase"; [ "$(rc)" = 2 ]; }
export FAIL_ARGS FAIL_TOOL FAIL_CALL; FAIL_TOOL=''; FAIL_CALL=0
check 'a failed batch read refuses (2)' 'refused "cat-file --batch"'
check 'a failed search by line refuses (2)' 'refused "-naE -e"'
check 'a failed search for the excused lines refuses (2)' 'refused "-vxFf"'
check 'a failed search over the file list refuses (2)' 'refused "-av ^\$"'
check 'every failed call while versions are listed is noticed' '[ -z "$missed" ] && [ "$failed_calls" -ge 20 ]'
git reset -q --hard "$vbase"
echo "$rule" > a.ts; git add . && git commit -q -m eight; echo 'line one' > a.ts
cat > "$T/stubs/git" <<STUB
#!/bin/sh
case " \$* " in *" HEAD:a.ts "* | *" ls-tree "*) exit 128 ;; esac
exec $(command -v git) "\$@"
STUB
rm -f "$T/calls"; PATH=$T/stubs:$PATH run "$V" --base "$vbase"
check 'a lint suppression stays reported or refused when HEAD cannot be read' '[ "$(rc)" != 0 ]'

echo '# the git config, the hooks and HEAD must be readable'
git reset -q --hard "$vbase"
# A stand-in git that fails only on the call that $FAIL_ARGS names, as a killed or broken git would.
cat > "$T/stubs/git" <<STUB
#!/bin/sh
case "\$* " in *"\$FAIL_ARGS "*) exit 128 ;; esac
exec $(command -v git) "\$@"
STUB
run "$V" --base "$vbase"; check 'the fixture is clean (0)' '[ "$(rc)" = 0 ]'
check 'a failed listing of the local config refuses (2)' 'refused "--local --includes --name-only --list"'
check 'a failed read of the worktree extension refuses (2)' 'refused "--get extensions.worktreeConfig"'
git config submodule.x.update checkout
check 'a failed read of a submodule update refuses (2)' 'refused "--get submodule.x.update"'
git config --unset submodule.x.update
git worktree add -q --detach "$T/second" "$vbase"
run "$V" --base "$vbase"; check 'a second worktree without its own config stays clean (0)' '[ "$(rc)" = 0 ]'
git config extensions.worktreeConfig true
run "$V" --base "$vbase"; check 'the worktree extension without a worktree config stays clean (0)' '[ "$(rc)" = 0 ]'
git config --worktree user.name t
run "$V" --base "$vbase"; check 'a harmless worktree config stays clean (0)' '[ "$(rc)" = 0 ]'
check 'a failed listing of the worktree config refuses (2)' 'refused "--worktree --includes --name-only --list"'
git config --worktree core.pager x
run "$V" --base "$vbase"; check 'a helper key in the worktree config is a finding (1)' '[ "$(rc)" = 1 ] && grep -q "^git-config-helper: core.pager$" "$T/o"'
git config --worktree --unset core.pager
git config --unset extensions.worktreeConfig
git worktree remove --force "$T/second"

mkdir -p .git/hooks && echo x > .git/hooks/pre-commit
if [ "$(id -u)" != 0 ]; then
  for mode in 000 100 400; do
    chmod "$mode" .git/hooks; run "$V" --base "$vbase"; chmod 700 .git/hooks
    check "a hooks folder with mode $mode refuses (2)" '[ "$(rc)" = 2 ] && grep -q "could not list the hooks" "$T/e"'
  done
fi
rm -rf .git/hooks; ln -s "$T/nowhere" .git/hooks
run "$V" --base "$vbase"; check 'a hooks link that leads nowhere refuses (2)' '[ "$(rc)" = 2 ]'
rm -f .git/hooks
run "$V" --base "$vbase"; check 'no hooks folder is clean (0)' '[ "$(rc)" = 0 ]'

git checkout -q --orphan unborn; git rm -q -f had.ts
run "$V"; check 'an unborn branch is still reviewed (0)' '[ "$(rc)" = 0 ]'
FAIL_ARGS="show-ref --verify --quiet refs/heads/unborn" PATH=$T/stubs:$PATH run "$V"
check 'a failed lookup of the branch is not an unborn branch (2)' '[ "$(rc)" = 2 ] && grep -q "could not read HEAD" "$T/e"'

echo '# whose settings are read: the clone named by --clone decides, never the folder'
G="git -c user.email=t@example.invalid -c user.name=t -c commit.gpgsign=false"
# $1 holds a commit with a repository checked out inside, whose own filter writes the file $T/mark.
nested_in() {
  mkdir "$1/inner" && cd "$1/inner" && git init -q . && echo '* filter=y' > .gitattributes && echo file > file &&
    git add . && $G commit -qm inner && git config filter.y.clean "echo x >> $T/mark; cat" &&
    cd "$1" && git -c advice.addEmbeddedRepo=false add inner 2>/dev/null && $G commit -qm nested && echo FILE > inner/file && touch -t 203001010000 inner/file
}
C=$T/clone; git init -q "$C" && cd "$C" && echo a > a && git add a && $G commit -qm one
cbase=$(git rev-parse HEAD)
git worktree add -q -b linked "$T/linked" && nested_in "$T/linked"
git init -q "$T/lane" && cd "$T/lane" && git fetch -q "$C" "$cbase" && git reset -q --hard FETCH_HEAD && nested_in "$T/lane"
rm -f "$T/mark"
run "$T/linked" --base "$cbase" --clone "$C"
check 'a worktree of the named clone is read as before' '[ "$(rc)" = 0 ] && [ -s "$T/mark" ] && [ ! -s "$T/e" ]'
rm -f "$T/mark"
run "$T/linked" --base "$cbase"
check 'without --clone a worktree is not entered further and refuses (2)' '[ "$(rc)" = 2 ] && [ ! -e "$T/mark" ] && grep -q "name its clone with --clone" "$T/e"'
run "$T/lane" --base "$cbase" --clone "$C"
check 'a repository of its own is protected' '[ "$(rc)" = 2 ] && [ ! -e "$T/mark" ] && grep -q "does not list this folder" "$T/e"'
mv "$T/lane/.git" "$T/lane-git" && echo "gitdir: $T/lane-git" > "$T/lane/.git"
for with in '' "--clone $C"; do
  run "$T/lane" --base "$cbase" $with
  check "a git folder set aside changes nothing ($with)" '[ "$(rc)" = 2 ] && [ ! -e "$T/mark" ]'
done
# The folder can copy every file that a linked worktree has; the clone still does not list it.
mkdir -p "$T/lane-git/worktrees/w" && cp "$T/lane-git/HEAD" "$T/lane-git/index" "$T/lane-git/worktrees/w/"
echo ../.. > "$T/lane-git/worktrees/w/commondir"; echo "$T/lane/.git" > "$T/lane-git/worktrees/w/gitdir"
echo "gitdir: $T/lane-git/worktrees/w" > "$T/lane/.git"
run "$T/lane" --base "$cbase" --clone "$C"
check 'a copied worktree entry changes nothing' '[ "$(rc)" = 2 ] && [ ! -e "$T/mark" ]'
echo "gitdir: $C/.git/worktrees/linked" > "$T/lane/.git"
run "$T/lane" --base "$cbase" --clone "$C"
check 'the entry of another worktree changes nothing' '[ "$(rc)" = 2 ] && [ ! -e "$T/mark" ]'
# The list of what is checked out inside goes through tr and sed; each fails here only for that list.
mkdir "$T/tr" "$T/sed"
printf '#!/bin/sh\n[ "$1" != "%s" ] || exit 1\nexec %s "$@"\n' '\\n\\0' "$(command -v tr)" > "$T/tr/tr"
printf '#!/bin/sh\ncase "$2" in *160000*) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v sed)" > "$T/sed/sed"
chmod +x "$T/tr/tr" "$T/sed/sed"
for tool in tr sed; do
  PATH=$T/$tool:$PATH run "$T/linked" --base "$cbase"
  check "a failed $tool refuses instead of skipping what is checked out inside" '[ "$(rc)" = 2 ] && grep -q "could not list changed files" "$T/e"'
done
# A partial clone: the first version of the changed file is not in it.
S=$T/source; git init -q "$S" && cd "$S" && git config uploadpack.allowFilter true && git config uploadpack.allowAnySHA1InWant true &&
  echo one > a && git add a && $G commit -qm one && pbase=$(git rev-parse HEAD) && blob=$(git rev-parse HEAD:a) && echo two > a && $G commit -qam two
P=$T/partial; git clone -q --filter=blob:none "file://$S" "$P" && git -C "$P" worktree add -q --detach "$T/partial-linked"
missing() { GIT_NO_LAZY_FETCH=1 git -C "$P" cat-file -e "$blob" 2>/dev/null; [ "$?" != 0 ]; }
echo two > "$P/b"; echo two > "$T/partial-linked/b"
run "$P" --base "$pbase"
check 'a partial clone is said to be one, and nothing is fetched' 'missing && grep -q "this is a partial clone and nothing is fetched here" "$T/e"'
run "$T/partial-linked" --base "$pbase" --clone "$P"
check 'a worktree of a partial clone is read as before, without a message' '[ "$(rc)" = 0 ] && [ ! -s "$T/e" ]'
git -C "$P" cat-file -e "$blob"
run "$P" --base "$pbase"
check 'a partial clone that has the objects is checked (0)' '[ "$(rc)" = 0 ] && grep -q "2 file(s) reviewed" "$T/o"'
run "$T/linked" --clone "$T/none"; check 'a --clone that is not there is a usage error (2)' '[ "$(rc)" = 2 ]'
cd "$R" || exit 1

echo
echo "$(grep -o "check '" "$self" | wc -l | tr -d ' ') checks defined, $fails failed"
[ "$fails" = 0 ]
