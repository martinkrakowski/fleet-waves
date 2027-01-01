/**
 * Registry of table-driven `fleet-v2 conductor <subcommand>` entries.
 *
 * A subcommand that validates its own arguments (and so must be reached
 * before the generic help shortcut) is added here as one entry instead of at
 * three separate sites in conductor.ts. Entries stay alphabetical by name.
 */
import type { FleetCliRuntime } from './composition.js';
import type { ConductorCliOptions } from './conductor.js';
import { agyJobRunCommand } from './conductor-agy-job.js';
import { closeWorkOrderCommand } from './conductor-close-work-order.js';
import { drainCheckCommand } from './conductor-drain-check.js';
import { haltLiftIfCommand } from './conductor-halt-lift.js';
import { NEW_WORK_ONLY_FLAG, haltNewWorkCommand } from './conductor-halt-new-work.js';
import { mutationProofCommand } from './conductor-mutation-proof.js';
import { parkLabelCommand } from './conductor-park-label.js';
import { parkedHoldsCommand } from './conductor-parked-holds.js';
import { passHealthCommand } from './conductor-pass-health.js';
import { readyUnitsCommand } from './conductor-ready-units.js';
import { refreshSeatPlanCommand } from './conductor-refresh-seat-plan.js';
import { releaseDueCommand } from './conductor-release-due.js';
import { reviewJobRunCommand } from './conductor-review-job.js';
import { seatHealthCommand } from './conductor-seat-health.js';
import { statusSummaryCommand } from './conductor-status-summary.js';
import { stopAfterMergeCommand } from './conductor-stop-after-merge.js';
import { takeoverCommand } from './conductor-takeover.js';
import { takeoverCloseCommand } from './conductor-takeover-close.js';
import { releaseStartCommand, waitingStartsCommand } from './conductor-waiting-starts.js';
import { watchCommand } from './conductor-watch.js';
import type { CliIo } from './index.js';

export interface ConductorSubcommand {
  readonly name: string;
  /** Usage lines for CONDUCTOR_HELP, without the leading `fleet-v2 conductor ` indent. */
  readonly usage: readonly string[];
  /** Explanatory paragraph(s) for CONDUCTOR_HELP, without surrounding blank lines. */
  readonly help: string;
  /**
   * Optional: when set, the entry takes a call only when this accepts the arguments after the subcommand;
   * otherwise the name falls through to the built-in handler (the plain `halt` and `halt --lift`).
   */
  readonly claims?: (argv: readonly string[]) => boolean;
  readonly run: (
    argv: readonly string[],
    io: CliIo,
    runtime: FleetCliRuntime,
    options: ConductorCliOptions,
  ) => Promise<number>;
}

export const CONDUCTOR_SUBCOMMANDS: readonly ConductorSubcommand[] = [
  {
    name: 'agy-job',
    usage: ['fleet-v2 conductor agy-job run --job <abs dir> --digest <sha256>'],
    help: `conductor agy-job run is the body of one detached agy job, started by the job launcher and
by nothing else: it reads one job request on stdin, refuses unless it is the process the
launcher recorded in the job directory and the request matches the digest and names that
directory, runs the blocking start of the agy host the request names, passes a stop request
to the same runner and records the outcome with the guard checks in the job's result file.
It takes no conductor lock and writes no run record. It exits 0 when a result was written
for an accepted request, 1 when the request or the job directory was refused or no result
could be written, and 2 on a usage error.`,
    run: (argv, io, runtime, options) => agyJobRunCommand(argv, io, runtime, options),
  },
  {
    name: 'close-work-order',
    usage: ['fleet-v2 conductor close-work-order --work-order-id <id> --pr <n> --merge-sha <sha> [--bind-external] --yes'],
    help: `conductor close-work-order closes a hand-merged work order as merged against a
pull request the forge confirms, and records a graceful stop for its parked
runs, all under the driver lease (a live driver lease refuses it). With
--bind-external, a pull request merged outside the conductor binds an order that
has no live run: no driver lease is taken, the forge must confirm the merge, the
head branch must carry the lane token and a changed file must lie in the owned
paths, and an intent and a result line go to work-order-close-audit.jsonl. It prints
one JSON document, exits 0 when closed, 1 when refused, not found or a stop
is not recorded, and 2 on a usage error.`,
    run: (argv, io, runtime, options) => closeWorkOrderCommand(argv, io, runtime, options),
  },
  {
    name: 'drain-check',
    usage: ['fleet-v2 conductor drain-check'],
    help: `conductor drain-check is read-only: it prints one JSON document, exits 0 when the
state is drained, 1 when it is not drained or a store could not be read and
2 on a usage error (it takes no arguments and needs a durable state
directory). It writes nothing and takes no lock.`,
    run: (argv, io, _runtime, options) =>
      drainCheckCommand(argv, io, {
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
  },
  {
    name: 'halt',
    usage: ['fleet-v2 conductor halt --lift --if-changed-at <iso>', `fleet-v2 conductor halt ${NEW_WORK_ONLY_FLAG}`],
    help: `conductor halt --lift --if-changed-at lifts the halt only while the record still
carries that stamp (the changedAtIso a halt that changed the record reported);
it prints halt-not-ours and exits 1 otherwise, exits 0 when the halt is
lifted or already clear, and 2 on a usage error.

conductor halt --new-work-only starts no new lane, fix round, review or queued
start, and lets collecting, gates, CI reads, merges and lane limits go on. A run
that needs a model waits where it is until halt --lift. A halt already in force
keeps its scope, which the scope field prints; a plain halt over this one makes
it a full halt, unless an older build records it: then lift first and halt again.
conductor land adopt is still refused. An unreadable halt marker is refused and
goes on halting everything. Exit codes: 0 recorded, 1 refused, 2 usage error.`,
    claims: (argv) => argv.includes('--if-changed-at') || argv.includes(NEW_WORK_ONLY_FLAG),
    run: (argv, io, runtime, options) =>
      argv.includes('--if-changed-at')
        ? haltLiftIfCommand(argv, io, runtime, options)
        : haltNewWorkCommand(argv, io, runtime, options),
  },
  {
    name: 'mutation-proof',
    usage: [
      'fleet-v2 conductor mutation-proof start --worktree <abs> --base <sha> --host-name <name> [--work-seconds <n>] -- <test command...>',
      'fleet-v2 conductor mutation-proof run --job <uuid>',
      'fleet-v2 conductor mutation-proof status --job <uuid>',
    ],
    help: `conductor mutation-proof start is started by an operator only: it writes one job folder under the
state directory and starts one background service that runs that job, one at a time. It is a
measurement that decides nothing. Stop it with \`systemctl --user stop fleet-mutation-proof\`.
conductor mutation-proof run runs the shadow mutation proof of one job folder: it claims the job,
so a job runs once, measures its worktree and writes one result into that folder. conductor
mutation-proof status reads the state of one job and writes nothing. No conductor pass, gate,
review or merge train calls them, they take no lease, and the verdict is a measurement that
decides nothing. Exit codes: 0 completed, starting, running or started, 1 refused or unknown, 2 usage error.`,
    run: (argv, io, runtime, options) => mutationProofCommand(argv, io, runtime, options),
  },
  {
    name: 'park',
    usage: ['fleet-v2 conductor park label <runId> <true-blocker|false-positive|stale-base|no-op|valid-unfixed> --park <parkId>'],
    help: `conductor park label records the label of a parked run's current park by a
journal append; --park is the parkId of conductor status, and a run that has
parked again since is refused. The run record is not written and no run lease is taken. The
code sets stale-base, no-op and false-positive itself; every other park reads
unlabelled until labelled here. conductor status --live shows it as parkLabel. It
prints one JSON document, exits 0 when labelled, 1 when refused (run not parked,
or not found) and 2 on a usage error.`,
    run: (argv, io, runtime, options) => parkLabelCommand(argv, io, runtime, options),
  },
  {
    name: 'pass-health',
    usage: ['fleet-v2 conductor pass-health [--max-age-minutes <n>]'],
    help: `conductor pass-health is read-only: it reads the recorded pass outcomes and prints
one JSON document, exits 0 when a pass inside the window (default 30 minutes)
succeeded, 1 when every recent pass failed, none is recent or the evidence is missing,
unreadable, stale or dated in the future, and 2 on a usage error. It writes
nothing and takes no lock.`,
    run: (argv, io, runtime, options) => passHealthCommand(argv, io, runtime, options),
  },
  {
    name: 'ready-units',
    usage: ['fleet-v2 conductor ready-units --briefs <abs dir> --checkout <abs dir> [--ref <ref>] [--project <id>] [--lint <abs file>] [--budget-usd <n>] [--merged-days <n>] [--min <n>] [--all] [--json]'],
    help: `conductor ready-units is read-only: it says which briefs of a folder can be dispatched now
and gives one reason for each of the others, the units that unblock most first. It never
dispatches, writes, fetches or runs brief-lint; --lint names a file of "<unit> <exit code>"
lines, and a unit without a result newer than its brief is lint-not-run. What cannot be
known is unknown, and is counted. Merged units are only counted unless --all is given. It
exits 0 when the list was made, 1 when a source is unreadable or fewer than --min units are
ready ("below <n> ready units" on stderr) and 2 on a usage error.`,
    run: (argv, io, runtime, options) => readyUnitsCommand(argv, io, runtime, options),
  },
  {
    name: 'refresh-seat-plan',
    usage: ['fleet-v2 conductor refresh-seat-plan <runId>'],
    help: `conductor refresh-seat-plan rebuilds the remaining seats of one parked run's plan from
the installation as it is now: new fix seats are appended, the review list is
rebuilt, and a seat that is barred, removed or of an implementer's model family
is never added. It runs under the driver lease guard (a live driver lease
refuses it), writes the latest attempt once with the plan it replaced and
journals one entry naming both plan digests. It never runs by itself; run
conductor resume afterwards where the park needs it. It prints one JSON
document, exits 0 when refreshed or unchanged, 1 when refused or the run is
not found and 2 on a usage error.`,
    run: (argv, io, runtime, options) => refreshSeatPlanCommand(argv, io, runtime, options),
  },
  {
    name: 'release-due',
    usage: ['fleet-v2 conductor release-due [--checkout <abs>] [--min-interval-minutes <n>]'],
    help: `conductor release-due is read-only: it prints one JSON document, exits 0 when a
release is due, 1 when it is not due and 2 on a usage error, and never
releases, restarts or writes a lock. It never fetches; fetch origin/main in
the checkout first.`,
    run: (argv, io, runtime, options) => releaseDueCommand(argv, io, runtime, options),
  },
  {
    name: 'release-start',
    usage: [
      'fleet-v2 conductor release-start --request <file> --tier <1|2> --notes <file> --repository-path <abs dir> [--batch-id <unit>]... [--hold <code>]',
      'fleet-v2 conductor release-start --drop <workOrderId>',
    ],
    help: `conductor release-start records a unit whose brief passes admission as a waiting start,
with a frozen copy of its brief request; it starts nothing. --drop drops a waiting start:
a pending drop is settled by the pass, also while auto start is off, and a start already
under way may still produce a run, which is then stopped as any run is. It prints one JSON
document, exits 0 when recorded or dropped, 1 when refused and 2 on a usage error or without
a durable state directory.`,
    run: (argv, io, runtime, options) => releaseStartCommand(argv, io, runtime, options),
  },
  {
    name: 'review-job',
    usage: ['fleet-v2 conductor review-job run --job <abs dir> --request-id <id> --attempt <id> --head <sha> --kind <kind> --digest <sha256>'],
    help: `conductor review-job run is the body of one detached review job, started by the
conductor: it reads one review request on stdin, refuses unless it matches the
arguments, the digest and the job's record, makes the same review request a
pass makes and records only the outcome kind and fixed codes in the job's exit
file (not a review result; only the receipt decides). It exits 0 when an exit
was recorded, 1 when refused or not recorded and 2 on a usage error.`,
    run: (argv, io, runtime, options) => reviewJobRunCommand(argv, io, runtime, options),
  },
  {
    name: 'seat-health',
    usage: ['fleet-v2 conductor seat-health list', 'fleet-v2 conductor seat-health clear <key>|--all'],
    help: `conductor seat-health list prints the seat keys marked as refused by their provider and writes
nothing. A key is <provider>|<tool>@<host>; quote it for the shell. conductor seat-health clear
removes the mark of one key, or of every key with --all, records when, so older refusals never
mark it again, and resolves its attention item, also when the mark is gone already; --all resolves
the item of every key without a mark. It takes no lease and is safe while the driver runs. It prints
one JSON document, exits 0 when done or with --all when nothing is left to clear, 1 when the key has
neither a mark nor an open item, the store cannot be read or written, or the attention items cannot
be read or stayed open (run it again), and 2 on a usage error or without a durable state directory.`,
    run: (argv, io, runtime, options) => seatHealthCommand(argv, io, runtime, options),
  },
  {
    name: 'status',
    usage: ['fleet-v2 conductor status --summary', 'fleet-v2 conductor status --parked-holds'],
    help: `conductor status --summary is read-only: it counts what the unfinished runs are doing now,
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
orders each are shown; more and unread say how many are left out. It exits 0, 1 when a store cannot be read and 2 on a usage error.`,
    claims: (argv) => argv.includes('--summary') || argv.includes('--parked-holds'),
    run: (argv, io, runtime, options) =>
      argv.includes('--summary')
        ? statusSummaryCommand(argv, io, runtime, options)
        : parkedHoldsCommand(argv, io, runtime, options),
  },
  {
    name: 'stop-after-merge',
    usage: [
      'fleet-v2 conductor stop-after-merge add --id <id> --run-id <runId> --repo <owner/repo> --pr <n>',
      'fleet-v2 conductor stop-after-merge list',
      'fleet-v2 conductor stop-after-merge cancel --id <id>',
      'fleet-v2 conductor stop-after-merge evaluate [--apply]',
    ],
    help: `conductor stop-after-merge add, list, cancel and evaluate record "stop this run once
that pull request is merged" as a rule of the state directory. Only an operator with a shell on
the state directory calls it: there is no API route, no web button, no timer and no call from
the conductor pass. evaluate says what it would do and writes nothing; evaluate --apply records
the one graceful stop of a run whose pull request the forge reports as merged, inside the driver
lease guard (a live driver lease refuses it), and marks that rule fired. It never forces, kills,
halts, drains, closes a work order or touches a branch. The driver is no target here: --driver
is refused and a stored driver rule is never applied. It prints one JSON document, exits 0 when
done, 1 for a refusal, an unreadable store or pull request, a spent budget or any failure, and 2
on a usage error.`,
    run: (argv, io, runtime, options) => stopAfterMergeCommand(argv, io, runtime, options),
  },
  {
    name: 'takeover',
    usage: ['fleet-v2 conductor takeover --run <runId> [--yes --handover <abs file>]'],
    help: `conductor takeover prints, for a parked run, one JSON document with the
host, clone, last collected commit, takeover branch and worktree path, frozen brief path,
bounded park findings, collected commits per attempt, the run's open pull request, a short
Markdown handover and the next steps. Alone it creates nothing, records nothing and takes no lock.
With --yes and --handover it reads again under the driver lease guard (a live driver lease refuses
it), creates the worktree on the new branch at that commit and writes the handover to the named new
file. The run stays parked and nothing of it changes; dependencies are not installed. A run that
is not parked or changed meanwhile, has no collected commit, host or clone, or needs an unsafe
branch is refused by name; a store that cannot be read is unknown. It needs a durable state directory,
exits 0 for a plan or a prepared takeover, 1 for a refusal, unknown or an unwritten handover and 2 on a usage error.`,
    run: (argv, io, runtime, options) => takeoverCommand(argv, io, runtime, options),
  },
  {
    name: 'takeover-close',
    usage: ['fleet-v2 conductor takeover-close --run <runId> --pr <n> --merge-sha <sha> [--yes]'],
    help: `conductor takeover-close ends a parked run whose work was merged by hand in another pull
request, one step per call. It prints one JSON document with the next step: record-stop,
wait-for-the-pass, close-work-order or nothing-left. The replacing pull request must be merged
with the named commit on the base branch of the work order, and its body must have one
"Work order:" line that names it. Before the stop its branch must carry the lane name and its
changed files must lie in the owned paths, as the close demands later. The replaced pull request, when it is still open, is closed by
hand: the command refuses and prints how. Alone it changes nothing; --yes does the one step:
it records a graceful stop (a live driver lease refuses it) or, once the run has ended, closes the
work order as close-work-order --bind-external does and prints that document. extraFiles lists at
most 20 changed files outside the owned paths. It exits 0 when a step
was done or named or nothing is left, 1 for a refusal and 2 on a usage error.`,
    run: (argv, io, runtime, options) => takeoverCloseCommand(argv, io, runtime, options),
  },
  {
    name: 'waiting-starts',
    usage: ['fleet-v2 conductor waiting-starts'],
    help: `conductor waiting-starts is read-only: it prints every waiting start record (ids, tier,
status, codes and times) as one JSON document, exits 0, 1 when the store cannot be read and
2 on a usage error or without a durable state directory.`,
    run: (argv, io, _runtime, options) => waitingStartsCommand(argv, io, options),
  },
  {
    name: 'watch',
    usage: ['fleet-v2 conductor watch <runId> [--once] [--json] [--cursor <n>] [--poll-ms <n>]'],
    help: `conductor watch is read-only: it prints the redacted output lines of one lane run
as they arrive, until the run ends or the command is interrupted; --once reads one
batch, --cursor starts after a byte position, --poll-ms sets the wait between reads
(50 to 60000, default 1000, never under 501) and --json prints each answer as one JSON document. It
exits 0 at the end of the run or on interrupt, 1 when the stream is refused, not
found, expired, unavailable or over its call budget and 2 on a usage error.`,
    run: (argv, io, runtime, options) => watchCommand(argv, io, runtime, options),
  },
];

export function findConductorSubcommand(name: string, argv?: readonly string[]): ConductorSubcommand | undefined {
  return CONDUCTOR_SUBCOMMANDS.find(
    (entry) => entry.name === name && (entry.claims === undefined || (argv !== undefined && entry.claims(argv))),
  );
}

/** The table's usage lines, each prefixed with the help block's continuation indent. */
export function conductorSubcommandUsageLines(): string {
  return CONDUCTOR_SUBCOMMANDS.flatMap((entry) => entry.usage.map((line) => `       ${line}`)).join('\n');
}

export function conductorSubcommandHelpText(): string {
  return CONDUCTOR_SUBCOMMANDS.map((entry) => entry.help).join('\n\n');
}
