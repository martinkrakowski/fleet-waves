#!/bin/sh
# Static checks on the image definition: what the build context leaves out, how the base images
# are named, and what the serving user owns. No container engine is needed.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
dockerfile=$here/Dockerfile
ignore=$here/.dockerignore
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
for f in "$dockerfile" "$ignore"; do
  if [ ! -f "$f" ] || [ ! -r "$f" ]; then
    echo "FAIL missing or unreadable file: $f"
    exit 1
  fi
done

title='the build context leaves out the history, installs and local files'
problems=''
for entry in .git '**/node_modules' '**/dist' '**/.next' '**/.output' '**/.nitro' '**/.turbo' \
  .worktrees .lane .fleet installation '**/.env*' coverage docs; do
  grep -qxF -e "$entry" "$ignore" || problems="$problems
  not left out: $entry"
done
# A "!" line would bring a path back into the context.
if grep -q '^[[:space:]]*!' "$ignore"; then
  problems="$problems
  .dockerignore brings a path back with '!'"
fi
if [ -z "$problems" ]; then ok "$title"; else bad "$title$problems"; fi

title='every base image is named by a digest'
froms=$(grep -niE '^[[:space:]]*FROM([[:space:]]|$)' "$dockerfile")
unpinned=$(printf '%s\n' "$froms" |
  grep -vE '^[0-9]+:FROM [^ @]+:[^ @/]+@sha256:[0-9a-f]{64}( AS [a-z0-9_-]+)?$')
if [ -z "$froms" ]; then
  bad "$title
  no FROM line found"
elif [ -n "$unpinned" ]; then
  bad "$title
$unpinned"
else
  ok "$title"
fi

title='only the web cache and the installation folder belong to the serving user'
# The last stage: everything from the last FROM line on.
final=$(awk 'toupper($1) == "FROM" { out = "" } { out = out $0 "\n" } END { printf "%s", out }' "$dockerfile" |
  grep -v '^[[:space:]]*#')
owners=$(printf '%s\n' "$final" | grep -E 'chown|chmod|install .*-[a-z]*o')
users=$(printf '%s\n' "$final" | grep -E '^[[:space:]]*USER[[:space:]]')
if [ "$owners" = 'RUN install -d -o node -g node apps/web/.next/cache installation' ] &&
  [ "$users" = 'USER node' ] &&
  printf '%s\n' "$final" | grep -qxF 'COPY --from=build /app /app' &&
  grep -qE '^RUN .*rm -rf apps/web/\.next/cache$' "$dockerfile"; then
  ok "$title"
else
  bad "$title
  ownership lines: $owners
  user lines: $users"
fi

title='the serving user can write the default installation folder'
# The loader falls back to <working directory>/installation/fleet.json. A write puts its lock and
# temporary file beside that file, so the folder itself must belong to the serving user.
if grep -qF "return join(cwd, 'installation', 'fleet.json');" "$here/packages/installation/src/load.ts" &&
  printf '%s\n' "$final" | grep -qxF 'WORKDIR /app' &&
  printf '%s\n' "$final" | grep -qE '^RUN install -d -o node -g node (.* )?installation( |$)'; then
  ok "$title"
else
  bad "$title"
fi

[ "$fails" -eq 0 ] || exit 1
