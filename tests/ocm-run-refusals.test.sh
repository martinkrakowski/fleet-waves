#!/bin/sh
# Tests for bin/ocm-run: a start that a provider error ends at once (section 8b). The checks and the fake world
# they run in are in tests/ocm-run.test.sh; this file only makes them run beside its other checks.
set -eu
OCM_TEST_PART=refusals
export OCM_TEST_PART
exec sh "$(dirname "$0")/ocm-run.test.sh"
