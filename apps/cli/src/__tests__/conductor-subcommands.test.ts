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
       fleet-v2 conductor start --brief-request <file.json> --tier 1|2 [--run-id <id> --attempt-id <id>] [--max-active-runs <n>] [--from-branch <branch> --from-head <sha> --handover <brief.md>]
       fleet-v2 conductor start --abandon --run-id <id> --attempt-id <id>
       fleet-v2 conductor run --live|--dry-run [--once] [--max-active-runs <n>] [--pass-concurrency <n>]
       fleet-v2 conductor reap --worktrees|--sessions|--reservations [--dry-run] [--yes] [--force-unsealed]
       fleet-v2 conductor worktrees gc [--dry-run]
       fleet-v2 conductor worktrees bundle
       fleet-v2 conductor worktrees orphans [--apply]
       fleet-v2 conductor worktrees release [--dry-run] [--yes] [--grace-minutes N]
       fleet-v2 conductor premerge attest --run <runId> [--yes]
       fleet-v2 conductor land adopt --pr <n> --tier <0|1|2> --adopter <id> (--dry-run | --shadow)
       fleet-v2 conductor land compare --legacy-state-dir <path>
       fleet-v2 conductor agy-job run --job <abs dir> --digest <sha256>
       fleet-v2 conductor close-work-order --work-order-id <id> --pr <n> --merge-sha <sha> [--bind-external] --yes
       fleet-v2 conductor drain-check
       fleet-v2 conductor halt --lift --if-changed-at <iso>
       fleet-v2 conductor halt --new-work-only
       fleet-v2 conductor mutation-proof start --worktree <abs> --base <sha> --host-name <name> [--work-seconds <n>] -- <test command...>
       fleet-v2 conductor mutation-proof run --job <uuid>
       fleet-v2 conductor mutation-proof status --job <uuid>
       fleet-v2 conductor park label <runId> <true-blocker|false-positive|stale-base|no-op|valid-unfixed> --park <parkId>
       fleet-v2 conductor pass-health [--max-age-minutes <n>]
       fleet-v2 conductor ready-units --briefs <abs dir> --checkout <abs dir> [--ref <ref>] [--project <id>] [--lint <abs file>] [--budget-usd <n>] [--merged-days <n>] [--min <n>] [--all] [--json]
       fleet-v2 conductor refresh-seat-plan <runId>
       fleet-v2 conductor release-due [--checkout <abs>] [--min-interval-minutes <n>]
       fleet-v2 conductor release-start --request <file> --tier <1|2> --notes <file> --repository-path <abs dir> [--batch-id <unit>]... [--hold <code>]
       fleet-v2 conductor release-start --drop <workOrderId>
       fleet-v2 conductor review-job run --job <abs dir> --request-id <id> --attempt <id> --head <sha> --kind <kind> --digest <sha256>
       fleet-v2 conductor seat-health list
       fleet-v2 conductor seat-health clear <key>|--all
       fleet-v2 conductor status --summary
       fleet-v2 conductor status --parked-holds
       fleet-v2 conductor stop-after-merge add --id <id> --run-id <runId> --repo <owner/repo> --pr <n>
       fleet-v2 conductor stop-after-merge list
       fleet-v2 conductor stop-after-merge cancel --id <id>
       fleet-v2 conductor stop-after-merge evaluate [--apply]
       fleet-v2 conductor takeover --run <runId> [--yes --handover <abs file>]
       fleet-v2 conductor takeover-close --run <runId> --pr <n> --merge-sha <sha> [--yes]
       fleet-v2 conductor waiting-starts
       fleet-v2 conductor watch <runId> [--once] [--json] [--cursor <n>] [--poll-ms <n>]

conductor agy-job run is the body of one detached agy job, started by the job launcher and
by nothing else: it reads one job request on stdin, refuses unless it is the process the
launcher recorded in the job directory and the request matches the digest and names that
directory, runs the blocking start of the agy host the request names, passes a stop request
to the same runner and records the outcome with the guard checks in the job's result file.
It takes no conductor lock and writes no run record. It exits 0 when a result was written
for an accepted request, 1 when the request or the job directory was refused or no result
could be written, and 2 on a usage error.

conductor close-work-order closes a hand-merged work order as merged against a
pull request the forge confirms, and records a graceful stop for its parked
runs, all under the driver lease (a live driver lease refuses it). With
--bind-external, a pull request merged outside the conductor binds an order that
has no live run: no driver lease is taken, the forge must confirm the merge, the
head branch must carry the lane token and a changed file must lie in the owned
paths, and an intent and a result line go to work-order-close-audit.jsonl. It prints
one JSON document, exits 0 when closed, 1 when refused, not found or a stop
is not recorded, and 2 on a usage error.

conductor drain-check is read-only: it prints one JSON document, exits 0 when the
state is drained, 1 when it is not drained or a store could not be read and
2 on a usage error (it takes no arguments and needs a durable state
directory). It writes nothing and takes no lock.

conductor halt --lift --if-changed-at lifts the halt only while the record still
carries that stamp (the changedAtIso a halt that changed the record reported);
it prints halt-not-ours and exits 1 otherwise, exits 0 when the halt is
lifted or already clear, and 2 on a usage error.

conductor halt --new-work-only starts no new lane, fix round, review or queued
start, and lets collecting, gates, CI reads, merges and lane limits go on. A run
that needs a model waits where it is until halt --lift. A halt already in force
keeps its scope, which the scope field prints; a plain halt over this one makes
it a full halt, unless an older build records it: then lift first and halt again.
conductor land adopt is still refused. An unreadable halt marker is refused and
goes on halting everything. Exit codes: 0 recorded, 1 refused, 2 usage error.

conductor mutation-proof start is started by an operator only: it writes one job folder under the
state directory and starts one background service that runs that job, one at a time. It is a
measurement that decides nothing. Stop it with \`systemctl --user stop fleet-mutation-proof\`.
conductor mutation-proof run runs the shadow mutation proof of one job folder: it claims the job,
so a job runs once, measures its worktree and writes one result into that folder. conductor
mutation-proof status reads the state of one job and writes nothing. No conductor pass, gate,
review or merge train calls them, they take no lease, and the verdict is a measurement that
decides nothing. Exit codes: 0 completed, starting, running or started, 1 refused or unknown, 2 usage error.

conductor park label records the label of a parked run's current park by a
journal append; --park is the parkId of conductor status, and a run that has
parked again since is refused. The run record is not written and no run lease is taken. The
code sets stale-base, no-op and false-positive itself; every other park reads
unlabelled until labelled here. conductor status --live shows it as parkLabel. It
prints one JSON document, exits 0 when labelled, 1 when refused (run not parked,
or not found) and 2 on a usage error.

conductor pass-health is read-only: it reads the recorded pass outcomes and prints
one JSON document, exits 0 when a pass inside the window (default 30 minutes)
succeeded, 1 when every recent pass failed, none is recent or the evidence is missing,
unreadable, stale or dated in the future, and 2 on a usage error. It writes
nothing and takes no lock.

conductor ready-units is read-only: it says which briefs of a folder can be dispatched now
and gives one reason for each of the others, the units that unblock most first. It never
dispatches, writes, fetches or runs brief-lint; --lint names a file of "<unit> <exit code>"
lines, and a unit without a result newer than its brief is lint-not-run. What cannot be
known is unknown, and is counted. Merged units are only counted unless --all is given. It
exits 0 when the list was made, 1 when a source is unreadable or fewer than --min units are
ready ("below <n> ready units" on stderr) and 2 on a usage error.

conductor refresh-seat-plan rebuilds the remaining seats of one parked run's plan from
the installation as it is now: new fix seats are appended, the review list is
rebuilt, and a seat that is barred, removed or of an implementer's model family
is never added. It runs under the driver lease guard (a live driver lease
refuses it), writes the latest attempt once with the plan it replaced and
journals one entry naming both plan digests. It never runs by itself; run
conductor resume afterwards where the park needs it. It prints one JSON
document, exits 0 when refreshed or unchanged, 1 when refused or the run is
not found and 2 on a usage error.

conductor release-due is read-only: it prints one JSON document, exits 0 when a
release is due, 1 when it is not due and 2 on a usage error, and never
releases, restarts or writes a lock. It never fetches; fetch origin/main in
the checkout first.

conductor release-start records a unit whose brief passes admission as a waiting start,
with a frozen copy of its brief request; it starts nothing. --drop drops a waiting start:
a pending drop is settled by the pass, also while auto start is off, and a start already
under way may still produce a run, which is then stopped as any run is. It prints one JSON
document, exits 0 when recorded or dropped, 1 when refused and 2 on a usage error or without
a durable state directory.

conductor review-job run is the body of one detached review job, started by the
conductor: it reads one review request on stdin, refuses unless it matches the
arguments, the digest and the job's record, makes the same review request a
pass makes and records only the outcome kind and fixed codes in the job's exit
file (not a review result; only the receipt decides). It exits 0 when an exit
was recorded, 1 when refused or not recorded and 2 on a usage error.

conductor seat-health list prints the seat keys marked as refused by their provider and writes
nothing. A key is <provider>|<tool>@<host>; quote it for the shell. conductor seat-health clear
removes the mark of one key, or of every key with --all, records when, so older refusals never
mark it again, and resolves its attention item, also when the mark is gone already; --all resolves
the item of every key without a mark. It takes no lease and is safe while the driver runs. It prints
one JSON document, exits 0 when done or with --all when nothing is left to clear, 1 when the key has
neither a mark nor an open item, the store cannot be read or written, or the attention items cannot
be read or stayed open (run it again), and 2 on a usage error or without a durable state directory.

conductor status --summary is read-only: it counts what the unfinished runs are doing now,
in total and per host: coding (a model session is started), checking (collect, gate, review,
acceptance, CI), waiting (queued for a slot or for the merge) and parked, with the slots
held and the configured lane limits. An unfinished run is not a busy lane: only coding
counts as one. The field line holds the same numbers as one sentence. It takes no other argument,
prints one JSON document and exits 0, or 2 on a usage error. conductor status --live lists the
unfinished runs themselves.

conductor status --parked-holds is read-only: it lists the parked runs that others wait for, with
the waiting work orders, the files and the minutes. landed is yes only when a merged pull request
carried exactly the run's last commit, that commit is on the base branch and is still the tip of the
run's branch, locally and on the remote, and the run's worktree has no edits; it is no when the
commit is not on the base branch or the worktree has edits, and unknown when that
cannot be told. Only a yes names the command that closes the run: a stop frees its files and ends its
order as stopped; an order that waits for the merge needs close-work-order instead, which takes only
the run's own pull request or branch. Both are refused while a driver lease is live. The first 20 runs
are checked, the others are unknown. At most 200 journals are read and 50 rows with 20 waiting
orders each are shown; more and unread say how many are left out. It exits 0, 1 when a store cannot be read and 2 on a usage error.

conductor stop-after-merge add, list, cancel and evaluate record "stop this run once
that pull request is merged" as a rule of the state directory. Only an operator with a shell on
the state directory calls it: there is no API route, no web button, no timer and no call from
the conductor pass. evaluate says what it would do and writes nothing; evaluate --apply records
the one graceful stop of a run whose pull request the forge reports as merged, inside the driver
lease guard (a live driver lease refuses it), and marks that rule fired. It never forces, kills,
halts, drains, closes a work order or touches a branch. The driver is no target here: --driver
is refused and a stored driver rule is never applied. It prints one JSON document, exits 0 when
done, 1 for a refusal, an unreadable store or pull request, a spent budget or any failure, and 2
on a usage error.

conductor takeover prints, for a parked run, one JSON document with the
host, clone, last collected commit, takeover branch and worktree path, frozen brief path,
bounded park findings, collected commits per attempt, the run's open pull request, a short
Markdown handover and the next steps. Alone it creates nothing, records nothing and takes no lock.
With --yes and --handover it reads again under the driver lease guard (a live driver lease refuses
it), creates the worktree on the new branch at that commit and writes the handover to the named new
file. The run stays parked and nothing of it changes; dependencies are not installed. A run that
is not parked or changed meanwhile, has no collected commit, host or clone, or needs an unsafe
branch is refused by name; a store that cannot be read is unknown. It needs a durable state directory,
exits 0 for a plan or a prepared takeover, 1 for a refusal, unknown or an unwritten handover and 2 on a usage error.

conductor takeover-close ends a parked run whose work was merged by hand in another pull
request, one step per call. It prints one JSON document with the next step: record-stop,
wait-for-the-pass, close-work-order or nothing-left. The replacing pull request must be merged
with the named commit on the base branch of the work order, and its body must have one
"Work order:" line that names it. Before the stop its branch must carry the lane name and its
changed files must lie in the owned paths, as the close demands later. The replaced pull request, when it is still open, is closed by
hand: the command refuses and prints how. Alone it changes nothing; --yes does the one step:
it records a graceful stop (a live driver lease refuses it) or, once the run has ended, closes the
work order as close-work-order --bind-external does and prints that document. extraFiles lists at
most 20 changed files outside the owned paths. It exits 0 when a step
was done or named or nothing is left, 1 for a refusal and 2 on a usage error.

conductor waiting-starts is read-only: it prints every waiting start record (ids, tier,
status, codes and times) as one JSON document, exits 0, 1 when the store cannot be read and
2 on a usage error or without a durable state directory.

conductor watch is read-only: it prints the redacted output lines of one lane run
as they arrive, until the run ends or the command is interrupted; --once reads one
batch, --cursor starts after a byte position, --poll-ms sets the wait between reads
(50 to 60000, default 1000, never under 501) and --json prints each answer as one JSON document. It
exits 0 at the end of the run or on interrupt, 1 when the stream is refused, not
found, expired, unavailable or over its call budget and 2 on a usage error.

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
start with --from-branch, --from-head and --handover starts a new run from a
stopped run's branch at that exact head. It needs all three flags and
policy.conductor.salvageResume; the brief request must carry the brief text in
proseMarkdown and no handWrittenBriefPath (else invalid-request), and the old
worktree of the branch must be removed first.

Each subcommand prints one JSON document on stdout (conductor run prints one
JSON line per pass; conductor schedule without --json prints text lines and,
with --passes, the recorded passes).

Exit codes: 0 completed (a stop already recorded still exits 0), 1 refused,
not found or blocked, 2 usage error.`;

describe('conductor subcommand table', () => {
  it('keeps CONDUCTOR_HELP byte-identical to its pinned literal', () => {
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

  it('looks up takeover and takeover-close in the subcommand table', () => {
    expect(findConductorSubcommand('takeover')?.name).toBe('takeover');
    expect(findConductorSubcommand('takeover-close')?.name).toBe('takeover-close');
  });

  it('looks up seat-health between review-job and status', () => {
    const names = CONDUCTOR_SUBCOMMANDS.map((entry) => entry.name);
    const at = names.indexOf('seat-health');
    expect(names.slice(at - 1, at + 2)).toEqual(['review-job', 'seat-health', 'status']);
  });

  it('lists the two new subcommands in the help', () => {
    expect(findConductorSubcommand('release-start')?.name).toBe('release-start');
    expect(findConductorSubcommand('waiting-starts')?.name).toBe('waiting-starts');
    expect(CONDUCTOR_HELP).toContain('fleet-v2 conductor release-start --drop <workOrderId>');
    expect(CONDUCTOR_HELP).toContain('fleet-v2 conductor waiting-starts');
    expect(CONDUCTOR_HELP).toContain('a pending drop is settled by the pass, also while auto start is off');
  });

  it('claims halt only when --if-changed-at or --new-work-only is present', () => {
    expect(findConductorSubcommand('halt')).toBeUndefined();
    expect(findConductorSubcommand('halt', ['--lift'])).toBeUndefined();
    expect(findConductorSubcommand('halt', ['--lift', '--if-changed-at', 'x'])?.name).toBe('halt');
    expect(findConductorSubcommand('halt', ['--new-work-only'])?.name).toBe('halt');
    expect(findConductorSubcommand('drain-check', [])?.name).toBe('drain-check');
  });

  it('claims status only when --summary is present', () => {
    expect(findConductorSubcommand('status', [])).toBeUndefined();
    expect(findConductorSubcommand('status', ['--live'])).toBeUndefined();
    expect(findConductorSubcommand('status', ['--summary'])?.name).toBe('status');
  });

  async function route(argv: readonly string[], options: ConductorCliOptions) {
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } as unknown as CliIo;
    const code = await conductorCommand(argv, io, {} as FleetCliRuntime, options);
    return { code, out, err };
  }

  it('routes watch through the subcommand table before the generic help shortcut', async () => {
    expect(findConductorSubcommand('watch', [])?.name).toBe('watch');
    const help = await route(['watch', '--help'], {} as ConductorCliOptions);
    expect(help.code).toBe(0);
    expect(help.out.join('')).not.toBe(`${CONDUCTOR_HELP}\n`);
    expect(help.out.join('')).toContain('conductor watch <runId>');
    const bad = await route(['watch'], {} as ConductorCliOptions);
    expect(bad.code).toBe(2);
  });

  it('routes drain-check through the table: usage error 2 for an argument or no state dir', async () => {
    const withArg = await route(['drain-check', '--zz-unknown'], { stateDir: '/x' } as ConductorCliOptions);
    expect(withArg.code).toBe(2);
    expect(withArg.err.join('')).toContain('conductor drain-check');
    expect(withArg.out).toEqual([]);
    const noDir = await route(['drain-check'], {} as ConductorCliOptions);
    expect(noDir.code).toBe(2);
  });

  it('routes drain-check to exit 0 over a drained state directory and leaves the directory untouched', async () => {
    const { mkdtempSync, mkdirSync, readdirSync, statSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'fleet-condreg2-drain-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir);
    writeFileSync(join(root, 'conductor.lock'), '');
    for (const name of ['lane-runs.json', 'run-journal.json', 'work-orders.json']) {
      writeFileSync(join(stateDir, name), '[]');
    }
    const snapshot = () =>
      [root, stateDir].flatMap((dir) =>
        readdirSync(dir).sort().map((name) => `${dir === root ? '' : 'state/'}${name}:${statSync(join(dir, name)).mtimeMs}:${statSync(join(dir, name)).size}`),
      );
    const before = snapshot();
    const result = await route(['drain-check'], { stateDir } as ConductorCliOptions);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out.join('')).outcome).toBe('drained');
    expect(snapshot()).toEqual(before);
  });

  it('routes drain-check to exit 1 (never drained) when the state directory cannot be read', async () => {
    const result = await route(['drain-check'], { stateDir: '/nonexistent-fleet-state-dir/state' } as ConductorCliOptions);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out.join('')).outcome).toBe('not-drained');
  });

  it('routes halt --if-changed-at through the table: usage error 2 without --lift', async () => {
    const result = await route(['halt', '--if-changed-at', '2026-12-01T10:00:00.000Z'], { stateDir: '/x' } as ConductorCliOptions);
    expect(result.code).toBe(2);
    expect(result.err.join('')).toContain('--if-changed-at');
  });

  it('routes drain-check and halt --if-changed-at to exit 0 over a real state directory', async () => {
    const { mkdtempSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createFleetCliRuntime } = await import('../composition.js');
    const root = mkdtempSync(join(tmpdir(), 'fleet-condreg2-'));
    const stateDir = join(root, 'state');
    mkdirSync(stateDir);
    const runtime = createFleetCliRuntime({ stateDir, runSubprocess: () => { throw new Error('no subprocess expected'); } });
    const stamp = '2026-12-01T10:00:00.000Z';
    await runtime.conductor.halt.set({ halted: true, nowIso: stamp });
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: () => undefined } as unknown as CliIo;
    const options = { stateDir, now: () => stamp } as ConductorCliOptions;
    expect(await conductorCommand(['halt', '--lift', '--if-changed-at', stamp], io, runtime, options)).toBe(0);
    expect(JSON.parse(out.join('')).outcome).toBe('recorded');
    out.length = 0;
    expect(await conductorCommand(['halt', '--lift', '--if-changed-at', stamp], io, runtime, options)).toBe(0);
    expect(JSON.parse(out.join('')).outcome).toBe('already-clear');
    await runtime.conductor.halt.set({ halted: true, nowIso: '2026-12-01T11:00:00.000Z' });
    out.length = 0;
    expect(await conductorCommand(['halt', '--lift', '--if-changed-at', stamp], io, runtime, options)).toBe(1);
    expect(JSON.parse(out.join('')).outcome).toBe('halt-not-ours');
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
