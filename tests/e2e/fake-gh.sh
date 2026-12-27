#!/bin/sh
# A scripted stand-in for the GitHub CLI, used by tests/e2e-daemon-tick.test.sh.
# It never touches the network and holds no credential. Scenario files live in
# $FLEET_FAKE_GH_DIR; every call is appended to $FLEET_FAKE_GH_LOG (one argv line
# per call, the GraphQL query text elided).
#
#   gh api rate_limit      rate_limit.fail      -> stderr text, exit 1
#                          rate_limit.malformed -> non-JSON on stdout, exit 0
#                          rate_limit.skew_ms   -> its content is copied to clock.skew_ms
#                          otherwise            -> {} and exit 0
#   gh api graphql         graphql.fail      -> stderr text, exit 1
#                          graphql.empty     -> no output, exit 0
#                          graphql.malformed -> non-JSON on stdout, exit 0
#                          graphql.hang      -> never answers; ends when it is stopped
#                          graphql.hold      -> answers once graphql.go exists (at most 100 s)
#                          contextsAfter=<c> -> graphql.contexts-<c>.json
#                          threadsAfter=<t>  -> graphql.threads-<t>.json
#                          number=<n>        -> graphql.<n>.json
#                          otherwise         -> graphql.json
#   writes (pr merge, update-branch, statuses, any POST/PUT/PATCH/DELETE)
#                          logged; exit 99 when FLEET_FAKE_GH_FORBID_WRITES=1, else {} and exit 0
#
# Any other command exits 1 with a fixed stderr line.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh

dir=${FLEET_FAKE_GH_DIR:-}
log=${FLEET_FAKE_GH_LOG:-}

log_call() {
  [ -n "$log" ] || return 0
  line=''
  for arg in "$@"; do
    case "$arg" in
      query=*) arg='query=<elided>' ;;
      *) ;;
    esac
    line="$line $arg"
  done
  printf '%s\n' "${line# }" >>"$log"
}

log_call "$@"

if [ -z "$dir" ] || [ ! -d "$dir" ]; then
  echo 'fake-gh: FLEET_FAKE_GH_DIR is not a directory' >&2
  exit 1
fi

is_write() {
  case "$*" in
    'pr merge'* | 'pr update-branch'* | *update-branch* | *statuses*) return 0 ;;
    *--method*POST* | *--method*PUT* | *--method*PATCH* | *--method*DELETE*) return 0 ;;
    *-X*POST* | *-X*PUT* | *-X*PATCH* | *-X*DELETE*) return 0 ;;
    *) return 1 ;;
  esac
}

if is_write "$@"; then
  if [ "${FLEET_FAKE_GH_FORBID_WRITES:-0}" = 1 ]; then
    echo 'fake-gh: a write call was refused (FLEET_FAKE_GH_FORBID_WRITES=1)' >&2
    exit 99
  fi
  echo '{}'
  exit 0
fi

# The value of the first argument that starts with the given prefix.
arg_value() {
  prefix=$1
  shift
  for arg in "$@"; do
    case "$arg" in
      "$prefix"*)
        printf '%s\n' "${arg#"$prefix"}"
        return 0
        ;;
      *) ;;
    esac
  done
  return 1
}

answer_rate_limit() {
  if [ -f "$dir/rate_limit.fail" ]; then
    echo 'fake-gh: rate limit probe failed' >&2
    exit 1
  fi
  if [ -f "$dir/rate_limit.malformed" ]; then
    echo 'not json at all'
    exit 0
  fi
  if [ -f "$dir/rate_limit.skew_ms" ]; then
    cp "$dir/rate_limit.skew_ms" "$dir/clock.skew_ms"
  fi
  echo '{}'
  exit 0
}

graphql_fixture() {
  cursor=$(arg_value 'contextsAfter=' "$@") && { printf '%s\n' "$dir/graphql.contexts-$cursor.json"; return 0; }
  cursor=$(arg_value 'threadsAfter=' "$@") && { printf '%s\n' "$dir/graphql.threads-$cursor.json"; return 0; }
  number=$(arg_value 'number=' "$@") || number=''
  if [ -n "$number" ] && [ -f "$dir/graphql.$number.json" ]; then
    printf '%s\n' "$dir/graphql.$number.json"
    return 0
  fi
  printf '%s\n' "$dir/graphql.json"
}

answer_graphql() {
  if [ -f "$dir/graphql.hang" ]; then
    exec sleep 300
  fi
  held=0
  while [ -f "$dir/graphql.hold" ] && [ ! -e "$dir/graphql.go" ]; do
    [ "$held" -lt 1000 ] || { echo 'fake-gh: graphql was held for 100 s and never released' >&2; exit 1; }
    sleep 0.1
    held=$((held + 1))
  done
  if [ -f "$dir/graphql.fail" ]; then
    echo 'fake-gh: graphql failed' >&2
    exit 1
  fi
  if [ -f "$dir/graphql.empty" ]; then
    exit 0
  fi
  if [ -f "$dir/graphql.malformed" ]; then
    echo 'not json at all'
    exit 0
  fi
  fixture=$(graphql_fixture "$@")
  if [ ! -f "$fixture" ]; then
    echo 'fake-gh: no graphql fixture' >&2
    exit 1
  fi
  cat "$fixture"
  exit 0
}

if [ "${1:-}" = api ] && [ "${2:-}" = rate_limit ]; then
  answer_rate_limit
fi
if [ "${1:-}" = api ] && [ "${2:-}" = graphql ]; then
  answer_graphql "$@"
fi

echo 'fake-gh: unexpected gh call' >&2
exit 1
