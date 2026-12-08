# Testing

## Slow tests report

`node scripts/slow-tests-report.mjs [--budget-ms <ms>] <vitest-json-file...>` reads one or more Vitest JSON reporter output files and prints every test whose duration exceeds the budget (default `2000` ms) as `file :: test title :: ms`, slowest first, so near-limit tests are visible before merge. It is report-only: it prints nothing and exits `0` when no test is over budget, and exits `0` after printing slow tests too. It exits `2` with a message on `stderr` for a usage error (no files, invalid `--budget-ms`) or invalid input (unreadable file, malformed JSON, unexpected shape). Skipped tests with no duration are ignored. Wiring the report into the CI job summary is handled separately.
