import { describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { CONDUCTOR_HELP, conductorCommand, type ConductorCliOptions } from '../conductor.js';
import {
  CONDUCTOR_SUBCOMMANDS,
  findConductorSubcommand,
} from '../conductor-subcommands.js';
import type { CliIo } from '../index.js';

// The help text as it read before the subcommand table existed, plus the pass-health entry.
const PREVIOUS_CONDUCTOR_HELP = `Usage: fleet-v2 conductor status [<runId>]
       fleet-v2 conductor status --stalled
       fleet-v2 conductor status --live
       fleet-v2 conductor schedule [--json] [--passes]
       fleet-v2 conductor halt [--lift]
       fleet-v2 conductor stop <runId> [--force] [--revision <n>]
       fleet-v2 conductor resume <runId> [--revision <n>]
       fleet-v2 conductor start --brief-request <file.json> --tier 1|2 [--run-id <id> --attempt-id <id>] [--max-active-runs <n>]
       fleet-v2 conductor start --abandon --run-id <id> --attempt-id <id>
       fleet-v2 conductor run --live|--dry-run [--once] [--max-active-runs <n>] [--pass-concurrency <n>]
       fleet-v2 conductor reap --worktrees|--sessions|--reservations [--dry-run] [--yes] [--force-unsealed]
       fleet-v2 conductor worktrees gc [--dry-run]
       fleet-v2 conductor worktrees bundle
       fleet-v2 conductor worktrees orphans [--apply]
       fleet-v2 conductor worktrees release [--dry-run] [--yes] [--grace-minutes N]
       fleet-v2 conductor premerge attest --run <runId> [--yes]
       fleet-v2 conductor land adopt --pr <n> --tier <0|1|2> --adopter <id> (--dry-run | --shadow)
       fleet-v2 conductor pass-health [--max-age-minutes <n>]
       fleet-v2 conductor release-due [--checkout <abs>] [--min-interval-minutes <n>]

conductor pass-health is read-only: it reads the recorded pass outcomes and prints
one JSON document, exits 0 when a pass inside the window (default 30 minutes)
succeeded, 1 when every recent pass failed, none is recent or the evidence is missing,
unreadable, stale or dated in the future, and 2 on a usage error. It writes
nothing and takes no lock.

conductor release-due is read-only: it prints one JSON document, exits 0 when a
release is due, 1 when it is not due and 2 on a usage error, and never
releases, restarts or writes a lock. It never fetches; fetch origin/main in
the checkout first.

conductor status --stalled lists the runs held longer than
policy.daemon.stallAfterMinutes (default 30), oldest first: a parked row is
run id, park class, age in minutes and work order, and a non-park row is run
id, state, age in minutes, work order and last advanced time, with no park
class; it is the view of the same stall rule that raises the conductor's
stall:<runId> attention items.

conductor status --live lists only the runs whose journal-projected state is
not terminal: it omits the terminal states stopped and merged and keeps every
other state. It takes no run id and does not combine with --stalled; the
default status (with or without a run id) is unchanged.

Read-only status of one lane run (or every run) with its projected state,
the halt marker and the driver lease; a kill-switch halt the driver checks
before any external action (halt --lift clears it); halt never stops a running
lane; a stop recorded as a keyed run-journal intent — stop is graceful by
default, --force stops the running lane now; a resume recorded for a parked
run. The driver obeys the records; nothing here dispatches, and the CLI
never takes a run lease. stop and resume refuse with reason
driver-lease-live (exit 1) while another process holds a live driver
lease; a lapsed or absent lease allows the call; the check and the record
are one atomic step under the lease store's lock. A resume of a run parked
fix-no-progress is refused unless the worktree inspection shows uncommitted
tracked work: then the resume escalates the park back to fixing for a
commit-pending fix round, at most once per run; a clean worktree keeps the
run parked (worktree-clean). conductor schedule is a
read-only view of the live runs grouped by base branch, in creation order
within each, with their held slots, package keys and the admission
count; --json prints the whole view. conductor reap --worktrees removes the clean
worktree of every finished lane run (terminal run, terminal work order,
every attempt cancelled or collected, no held reservation) on explicit
request: --dry-run lists the candidates and removes nothing, and without it
--yes is required; the branch fleet/<runId> is kept — no branch, run record
or evidence is removed. Since C2' the removal is gated on the attempt's
sealed artifact manifest: an uncollected or tampered worktree is refused.
--force-unsealed (with --worktrees only) removes an uncollected or tampered
worktree only through a scoped, one-way owner approval consumed from the
coordination store; every clean, unlocked and idle check still runs. conductor reap --sessions lists and, on request,
aborts sessions with no live attempt: worktrees whose every attempt is
finished (cancelled, collected or ended) and none holds a reservation, but
where the runner still reports a running session; --dry-run lists them and
aborts nothing, and without it --yes is required; it interrupts those
sessions and does not delete session records, worktrees, branches or runs.
conductor reap --reservations lists every held capacity reservation's
classification and, with --yes, releases only the reservations of finished
runs (every run that lists the attempt is merged or stopped and the attempt
is ended, collected or cancelled); --dry-run opens the stores read-only,
writes nothing and releases nothing, and without it --yes is required. A
reservation no run lists is reported only and never released here (see
conductor start --abandon). It deletes no worktrees, branches or runs.
Notices go to stderr; a release whose outcome is unknown may have completed.
--max-active-runs on conductor start is the
active-run cap the start's admission check uses. --pass-concurrency on
conductor run is how many live runs one pass advances concurrently
(default 1, the serial pass), capped at 4 and at --max-active-runs.

conductor worktrees orphans reports, per configured project clone, the registered
worktrees no run owns and (with --apply) removes the eligible ones: clean,
unlocked, on a branch, idle for at least 168 hours, named by no live run,
attempt or reservation, and with any unpublished HEAD archived under
refs/archive/* first; the branch is kept. Helper-prefixed and detached
worktrees are never touched; unregistered directories and plain files under a
worktree root are only counted. Without --apply nothing is written or
removed. One pass removes at most 20 worktrees within two minutes (run it
again for more); --apply takes the same worktree schedule lease as gc and
exits 1 if the lease is held or unusable, or any eligible worktree was
refused or could not be decided.

conductor run --live dispatches real lanes. Run it only with the owner's
explicit authority; it also needs policy.conductor.enabled and a state
directory. conductor run --dry-run copies the state stores into a scratch
directory and drives them with recording fakes, printing what the driver
would do; it reaches no host, needs neither --live nor
policy.conductor.enabled, and never writes the real state. conductor run
--live registers one orchestrator session (cliKind conductor, claim
start-lane-run) after a pass holds the driver lease and retires it on exit.
It does not claim a request and does not start a lane. Dry-run writes no
session. conductor start reserves capacity and prepares a worktree on a lane
host; it needs policy.conductor.enabled and a state directory, and dispatches
nothing.
start --abandon works while the conductor is disabled. The status document
also lists the reservations a crashed start left held, and conductor start
raises one attention item per crashed start.

Each subcommand prints one JSON document on stdout (conductor run prints one
JSON line per pass; conductor schedule without --json prints text lines and,
with --passes, the recorded passes).

Exit codes: 0 completed (a stop already recorded still exits 0), 1 refused,
not found or blocked, 2 usage error.`;

describe('conductor subcommand table', () => {
  it('keeps CONDUCTOR_HELP byte-identical to its previous literal', () => {
    expect(CONDUCTOR_HELP).toBe(PREVIOUS_CONDUCTOR_HELP);
  });

  it('keeps entries alphabetical and unique', () => {
    const names = CONDUCTOR_SUBCOMMANDS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it('looks up release-due and nothing for an unknown name', () => {
    expect(findConductorSubcommand('release-due')?.name).toBe('release-due');
    expect(findConductorSubcommand('status')).toBeUndefined();
  });

  it('routes release-due through the table before the generic help shortcut', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } as unknown as CliIo;
    const code = await conductorCommand(['release-due', '--zz-unknown'], io, {} as FleetCliRuntime, {} as ConductorCliOptions);
    expect(code).toBe(2);
    expect(err.join('')).toContain('conductor release-due: usage');
    expect(out).toEqual([]);
  });
});
