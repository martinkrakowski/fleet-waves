/**
 * `fleet-v2 seats`: list the installation file's seats, check them with the
 * loader and the doctor's seat probes, and show or change
 * `policy.useFreeSeats` (`seats free-tier`, free-seat plan FS4, F1 and F8).
 * The flag's rules come from the onboarding engine's `draftFreeTier`; this
 * module owns only argument handling and output, and every write goes
 * through the shared compare-and-swap `confirmAndWrite`. There is no
 * `--force`.
 */

import {
  createNodeDoctorProbes,
  doctorExitCode,
  draftFreeTier,
  renderFreeTierImpact,
  renderFreeTierStatus,
  runDoctor,
  summariseFreeTier,
  type DoctorLine,
  type DoctorProbes,
  type FreeTierAction,
  type FreeTierDraft,
} from "@fleet/onboarding";
import {
  loadInstallation,
  resolveInstallationFile,
  type LoadResult,
  type SeatSection,
} from "@fleet/installation";
import {
  confirmAndWrite,
  printDiff,
  printErrors,
  readInstallationState,
  type InstallationState,
} from "./hosts.js";
import { formatDoctorLine, type CliIo } from "./index.js";
import {
  PREVIEW_SEAT_REVIEW_KINDS,
  type CommitSeatSelectionPort,
  type PreviewSeatSelectionPort,
  type ReadSeatCatalogPort,
  type RecordSeatObservationPort,
  type WorkOrderRepositoryPort,
} from "@fleet/work-execution";

/** What `seats show`, `next` and `take` answer through; the composed runtime supplies it. */
export interface SeatSelectionPorts {
  readonly readSeatCatalog: Pick<ReadSeatCatalogPort, "execute">;
  readonly previewSeatSelection: Pick<PreviewSeatSelectionPort, "execute">;
  readonly commitSeatSelection: CommitSeatSelectionPort;
  readonly workOrderRepository: Pick<WorkOrderRepositoryPort, "findWorkOrderById">;
}

/** Options the driver and tests inject; every default composes the real thing. */
export interface SeatsCliOptions {
  /** Installation file; the loader's own resolution applies when omitted. */
  readonly installationFile?: string;
  /**
   * The confirmation gate for a write. The default reads one line from
   * stdin and accepts only an explicit y/yes; a declined or closed stdin
   * refuses the write.
   */
  readonly confirm?: (question: string) => Promise<boolean>;
  /** Probe implementation for `seats check`; the node probes compose when omitted. */
  readonly probes?: DoctorProbes;
  /**
   * SR6: the observation recorder behind `seats observe`; the composed
   * runtime supplies it, and tests inject their own. Help needs none.
   */
  readonly recordSeatObservation?: RecordSeatObservationPort;
  /** Behind `seats show`, `next` and `take`; a usage error or help needs none. */
  readonly selection?: SeatSelectionPorts;
}

const SEATS_HELP = `Usage: fleet-v2 seats free-tier [status|on|off] [--yes]

Show or change policy.useFreeSeats in the v2 installation file. Absent means
on. off writes useFreeSeats: false; on removes it. Every change prints which
seats are enabled or disabled and how many seats each role keeps, shows the
file diff, asks y/N (unless --yes) and writes with compare-and-swap. A change
that would leave a role with no seat is refused. Schema version 1 files have
no policy: migrate to v2 first.

  status   print the setting, the free seats and each role's seats in use
  on       use free seats (removes useFreeSeats: false)
  off      do not use free seats (writes useFreeSeats: false)

off then on restores a file byte for byte only when the file was already in
the writer's canonical form (the first write normalises formatting).

The API reads the file once at start: a change takes effect for the API after
it restarts; CLI dispatches use it at once.

Exit codes: 0 shown, written or already so, 1 refused, 2 usage error.
There is no --force.`;

type ParsedSeatsArgs =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly action: FreeTierAction | "status";
      readonly yes: boolean;
    }
  | { readonly ok: false; readonly error: string };

const SEATS_GROUP_HELP = `Usage: fleet-v2 seats list | check | free-tier [status|on|off] [--yes]
                | observe --seat <seatId> --outcome <outcome>
                          (--attempt <attemptId> | --review-request <reviewRequestId>)
                          [--observation-id <id>] [--observed-at <iso>] [--dry-run]
                | show [--json]
                | next --projectId <id> --role <first-pass|fix|review> [...]
                | take --role <review|pre-merge> --workOrder <id> --kind <kind>

  list       print every seat declared in the installation file
  check      run the loader and the doctor's seat probes over each seat
  free-tier  show or change policy.useFreeSeats (see 'fleet-v2 seats free-tier --help')
  observe    record one seat observation from outside the runner (SR6; see
             'fleet-v2 seats observe --help')
  show       print the seat catalogue and the seat plan; writes nothing
  next       print the seat the next selection would take; writes nothing
  take       take one rotation ticket and print the seat for a review (see
             'fleet-v2 seats take --help')

Exit codes: 0 shown, recorded or healthy, 1 refused or failing, 2 usage error.`;

/** The `observe` flags, with whether each takes a value. */
const OBSERVE_FLAGS: Readonly<Record<string, boolean>> = {
  seat: true,
  outcome: true,
  attempt: true,
  "review-request": true,
  "observation-id": true,
  "observed-at": true,
  "dry-run": false,
};

const OBSERVE_HELP = `Usage: fleet-v2 seats observe --seat <seatId> --outcome <outcome>
                              (--attempt <attemptId> | --review-request <reviewRequestId>)
                              [--observation-id <id>] [--observed-at <iso>] [--dry-run]

Record one observation of a seat refusal seen outside fleet's runner (plan
§3.5.5). Exactly one subject is required: --attempt names a running attempt
whose committed seat is --seat, or --review-request names a brief-check,
code-review or pre-merge review request whose committed seat is --seat.
--outcome is one of: rate-limited, payment, timeout, model-missing, no-route,
empty-response. --observed-at defaults to now; --observation-id defaults to a
fresh id. A subject that already carries a result or receipt, a seat
mismatch or an unknown id is refused; nothing is written and no attempt or
installation health is ever changed. --dry-run validates and writes nothing.

Exit codes: 0 recorded, duplicate or dry run, 1 refused, 2 usage error.`;

type ParsedObserveArgs =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly seatId: string;
      readonly outcome: string;
      readonly attemptId?: string;
      readonly reviewRequestId?: string;
      readonly observationId?: string;
      readonly observedAt?: string;
      readonly dryRun: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** The mutable accumulator the `observe` flag tokens fill in. */
interface ObserveFlagValues {
  seatId?: string;
  outcome?: string;
  attemptId?: string;
  reviewRequestId?: string;
  observationId?: string;
  observedAt?: string;
  dryRun: boolean;
}

/** Maps each value-taking `observe` flag to its field in `ObserveFlagValues`. */
const OBSERVE_VALUE_KEYS: Readonly<
  Record<string, keyof Omit<ObserveFlagValues, "dryRun">>
> = {
  seat: "seatId",
  outcome: "outcome",
  attempt: "attemptId",
  "review-request": "reviewRequestId",
  "observation-id": "observationId",
  "observed-at": "observedAt",
};

/**
 * Record one `--flag value` pair in the accumulator; the flag's own name
 * when it was already given, `null` when the value was stored.
 */
function setObserveValue(
  values: ObserveFlagValues,
  flag: string,
  value: string,
): string | null {
  // The lookup must be own-property only: a plain object would resolve an
  // inherited name such as `toString` instead of leaving the flag unmapped,
  // and an unmapped flag falls through to `observedAt` exactly as `set`
  // always did.
  const key = Object.hasOwn(OBSERVE_VALUE_KEYS, flag)
    ? OBSERVE_VALUE_KEYS[flag]
    : "observedAt";
  if (values[key] !== undefined) {
    return key === "observedAt" ? "observed-at" : flag;
  }
  values[key] = value;
  return null;
}

/** The outcome of parsing one `observe` token. */
type ObserveFlagTokenResult =
  | { readonly ok: true; readonly help?: true; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string };

/**
 * Parse one `observe` token against the accumulator: `--help` (in any of
 * its spellings), a positional or bare `--`, an unknown flag, `--flag=value`
 * for a value flag, `--dry-run` (which takes no value), and a value taken
 * from the next token. `nextIndex` is the last consumed token's index.
 */
function parseObserveFlagToken(
  token: string,
  tokens: readonly string[],
  index: number,
  values: ObserveFlagValues,
): ObserveFlagTokenResult {
  if (isHelpToken(token)) {
    return { ok: true, help: true, nextIndex: index };
  }
  if (!token.startsWith("--") || token === "--") {
    return { ok: false, error: `Unexpected argument: ${token}\n${OBSERVE_HELP}` };
  }
  const body = token.slice(2);
  const separator = body.indexOf("=");
  const flag = separator === -1 ? body : body.slice(0, separator);
  const inlineValue = separator === -1 ? undefined : body.slice(separator + 1);
  if (!(flag in OBSERVE_FLAGS)) {
    return { ok: false, error: `Unknown seats observe option: --${flag}\n${OBSERVE_HELP}` };
  }
  if (!OBSERVE_FLAGS[flag]) {
    if (inlineValue !== undefined) {
      return { ok: false, error: `--${flag} takes no value\n${OBSERVE_HELP}` };
    }
    values.dryRun = true;
    return { ok: true, nextIndex: index };
  }
  let value: string;
  if (inlineValue !== undefined) {
    value = inlineValue;
  } else {
    index += 1;
    const next = tokens[index];
    if (next === undefined || next.startsWith("--")) {
      return { ok: false, error: `--${flag} requires a value\n${OBSERVE_HELP}` };
    }
    value = next;
  }
  const repeated = setObserveValue(values, flag, value);
  if (repeated !== null) {
    return { ok: false, error: `--${repeated} was given twice\n${OBSERVE_HELP}` };
  }
  return { ok: true, nextIndex: index };
}

/** Apply the `observe` required/mutually-exclusive rules to the accumulator. */
function validateObserveValues(values: ObserveFlagValues): ParsedObserveArgs {
  if (values.seatId === undefined) {
    return { ok: false, error: `--seat is required\n${OBSERVE_HELP}` };
  }
  if (values.outcome === undefined) {
    return { ok: false, error: `--outcome is required\n${OBSERVE_HELP}` };
  }
  if (values.attemptId !== undefined && values.reviewRequestId !== undefined) {
    return {
      ok: false,
      error: `--attempt and --review-request are mutually exclusive\n${OBSERVE_HELP}`,
    };
  }
  if (values.attemptId === undefined && values.reviewRequestId === undefined) {
    return {
      ok: false,
      error: `exactly one of --attempt or --review-request is required\n${OBSERVE_HELP}`,
    };
  }
  return {
    ok: true,
    help: false,
    seatId: values.seatId,
    outcome: values.outcome,
    ...(values.attemptId !== undefined ? { attemptId: values.attemptId } : {}),
    ...(values.reviewRequestId !== undefined ? { reviewRequestId: values.reviewRequestId } : {}),
    ...(values.observationId !== undefined ? { observationId: values.observationId } : {}),
    ...(values.observedAt !== undefined ? { observedAt: values.observedAt } : {}),
    dryRun: values.dryRun,
  };
}

/** Parse one `seats observe` invocation; every problem is a usage message. */
function parseObserveArgs(tokens: readonly string[]): ParsedObserveArgs {
  const values: ObserveFlagValues = { dryRun: false };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const parsed = parseObserveFlagToken(token, tokens, index, values);
    if (!parsed.ok) {
      return parsed;
    }
    if (parsed.help === true) {
      return { ok: true, help: true };
    }
    index = parsed.nextIndex;
  }
  return validateObserveValues(values);
}

/** `seats observe`: record one observation through the execution stack (SR6). */
async function observeSeat(
  argv: readonly string[],
  io: CliIo,
  options: SeatsCliOptions,
): Promise<number> {
  const parsed = parseObserveArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(`${OBSERVE_HELP}\n`);
    return 0;
  }
  const recorder = options.recordSeatObservation;
  if (recorder === undefined) {
    io.stderr("seat observation recording is not wired; this build composes no runtime\n");
    return 1;
  }
  const result = await recorder.execute(
    {
      seatId: parsed.seatId,
      outcome: parsed.outcome,
      ...(parsed.attemptId !== undefined
        ? { subject: { attemptId: parsed.attemptId } }
        : { subject: { reviewRequestId: parsed.reviewRequestId as string } }),
      ...(parsed.observationId !== undefined ? { observationId: parsed.observationId } : {}),
      ...(parsed.observedAt !== undefined ? { observedAtIso: parsed.observedAt } : {}),
    },
    "cli",
    { dryRun: parsed.dryRun },
  );
  io.stdout(`${JSON.stringify(result)}\n`);
  return result.outcome === "refused" ? 1 : 0;
}

function isHelpToken(token: string): boolean {
  return token === "help" || token === "--help" || token === "-h";
}

/** The outcome of validating one `free-tier` positional token. */
type FreeTierPositionalResult =
  | { readonly ok: true; readonly action: FreeTierAction | "status" }
  | { readonly ok: false; readonly error: string };

/**
 * Validate one `free-tier` positional token against the action already
 * given: a second positional is an unexpected argument, anything but
 * `status`, `on` or `off` is an unknown action.
 */
function parseFreeTierAction(
  token: string,
  actionGiven: boolean,
): FreeTierPositionalResult {
  if (actionGiven) {
    return {
      ok: false,
      error: `Unexpected argument: ${token}\n${SEATS_HELP}`,
    };
  }
  if (token !== "status" && token !== "on" && token !== "off") {
    return {
      ok: false,
      error: `Unknown free-tier action: ${token}\n${SEATS_HELP}`,
    };
  }
  return { ok: true, action: token };
}

/** Validate one `free-tier` `--flag` token: `--yes` only, no inline value. */
function parseFreeTierFlag(
  token: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const body = token.slice(2);
  const separator = body.indexOf("=");
  const flag = separator === -1 ? body : body.slice(0, separator);
  const inlineValue =
    separator === -1 ? undefined : body.slice(separator + 1);
  if (flag !== "yes") {
    return {
      ok: false,
      error: `Unknown seats free-tier option: --${flag}\n${SEATS_HELP}`,
    };
  }
  if (inlineValue !== undefined) {
    return { ok: false, error: `--yes takes no value\n${SEATS_HELP}` };
  }
  return { ok: true };
}

/** Parse one seats invocation; every problem is a usage message, never a guess. */
function parseSeatsArgs(tokens: readonly string[]): ParsedSeatsArgs {
  if (tokens.some(isHelpToken)) {
    return { ok: true, help: true, action: "status", yes: false };
  }
  if (tokens[0] !== "free-tier") {
    return {
      ok: false,
      error: `Unknown seats subcommand: ${tokens[0] ?? "(none)"}\n${SEATS_HELP}`,
    };
  }
  let action: FreeTierAction | "status" = "status";
  let actionGiven = false;
  let yes = false;
  for (const token of tokens.slice(1)) {
    if (!token.startsWith("--") || token === "--") {
      const positional = parseFreeTierAction(token, actionGiven);
      if (!positional.ok) {
        return positional;
      }
      action = positional.action;
      actionGiven = true;
      continue;
    }
    const flag = parseFreeTierFlag(token);
    if (!flag.ok) {
      return flag;
    }
    yes = true;
  }
  if (yes && action === "status") {
    return {
      ok: false,
      error: `--yes applies to on and off only\n${SEATS_HELP}`,
    };
  }
  return { ok: true, help: false, action, yes };
}

/** `seats free-tier status`: print the setting, free seats and role counts. */
async function showFreeTierStatus(file: string, io: CliIo): Promise<number> {
  const state = await readInstallationState(file);
  if (state.status === "unreadable") {
    io.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "invalid") {
    io.stderr("the installation file is invalid; fix it by hand:\n");
    printErrors(io, state.errors);
    return 1;
  }
  if (state.status === "absent") {
    io.stdout("no installation file; free-tier: on (the default)\n");
    return 0;
  }
  if (state.status === "v1") {
    io.stdout(
      "free-tier: on (schema version 1 has no policy section; migrate to v2 to change it)\n",
    );
    return 0;
  }
  for (const line of renderFreeTierStatus(summariseFreeTier(state.installation))) {
    io.stdout(`${line}\n`);
  }
  return 0;
}

/** Every state `readInstallationState` can report but a v2 file. */
type NonV2InstallationState = Exclude<InstallationState, { status: "v2" }>;

/**
 * Handle every non-v2 installation state for `free-tier on|off`: the exit
 * code and output when the state already settles the change. A v2 state
 * never reaches this helper, so no exit code is outstanding on return.
 */
function handleNonV2FreeTierState(
  file: string,
  state: NonV2InstallationState,
  action: FreeTierAction,
  io: CliIo,
): number {
  if (state.status === "unreadable") {
    io.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "invalid") {
    io.stderr(
      "the installation file is invalid; fix it by hand before changing free-tier:\n",
    );
    printErrors(io, state.errors);
    return 1;
  }
  if (state.status === "absent") {
    if (action === "off") {
      io.stderr("no installation file; run fleet-v2 init first\n");
      return 1;
    }
    io.stdout(
      "free-tier is already on (no installation file); nothing was written\n",
    );
    return 0;
  }
  if (action === "off") {
    io.stderr(
      "the installation file is schema version 1, which has no policy section; migrate to v2 before turning free seats off\n",
    );
    return 1;
  }
  io.stdout("free-tier is already on (schema version 1); nothing was written\n");
  return 0;
}

/**
 * Handle the draft of `free-tier on|off` on a v2 file: invalid draft,
 * nothing to change, impact rendering and the refusal when the candidate
 * would be invalid. The exit code when finished or refused, `null` when the
 * caller should go on to `confirmAndWrite`.
 */
function handleFreeTierDraft(
  stateRead: InstallationState["read"],
  action: FreeTierAction,
  draft: FreeTierDraft,
  io: CliIo,
): number | null {
  if (draft.status === "invalid") {
    io.stderr(
      "the installation file is invalid; fix it by hand before changing free-tier:\n",
    );
    printErrors(io, draft.errors);
    return 1;
  }
  if (draft.status === "unchanged") {
    io.stdout(`free-tier is already ${action}; nothing was written\n`);
    return 0;
  }

  if (draft.after !== undefined) {
    for (const line of renderFreeTierImpact(draft.before, draft.after)) {
      io.stdout(`${line}\n`);
    }
  }
  if (draft.errors.length > 0) {
    io.stderr("refused: the installation would be invalid with this change:\n");
    printErrors(io, draft.errors);
    printDiff(
      io,
      stateRead.status === "read" ? stateRead.text : "",
      draft.candidate,
    );
    io.stderr("nothing was written\n");
    return 1;
  }
  return null;
}

/** `seats free-tier on|off`: draft, diff, confirm and compare-and-swap write. */
async function changeFreeTier(
  file: string,
  action: FreeTierAction,
  yes: boolean,
  io: CliIo,
  options: SeatsCliOptions,
): Promise<number> {
  const state = await readInstallationState(file);
  if (state.status !== "v2") {
    return handleNonV2FreeTierState(file, state, action, io);
  }
  const draft = draftFreeTier(state.value, action);
  const draftCode = handleFreeTierDraft(state.read, action, draft, io);
  if (draftCode !== null) {
    return draftCode;
  }
  // The helper returned null only for a usable draft, so the candidate is
  // the draft variant's; the assertion recovers that fact for the compiler.
  const ready = draft as Extract<FreeTierDraft, { status: "draft" }>;
  const code = await confirmAndWrite(
    file,
    state.read,
    ready.candidate,
    { yes },
    io,
    { confirm: options.confirm },
  );
  if (code === 0) {
    io.stdout(
      "takes effect for the API after it restarts; CLI dispatches use it at once\n",
    );
  }
  return code;
}

/** One line of `seats list`: the seat's identity, routing and health. */
function renderSeatLine(seat: SeatSection): string {
  const model =
    seat.variant === undefined ? seat.model : `${seat.model}#${seat.variant}`;
  const agent = seat.agent === undefined ? "" : ` agent=${seat.agent}`;
  return `${seat.id}  tool=${seat.tool} model=${model}${agent} roles=${seat.roles.join(",")} cost=${seat.costClass} health=${seat.health ?? "healthy"}`;
}

/** `seats list`: one line per seat of the installation file, in file order. */
async function listSeats(file: string, io: CliIo): Promise<number> {
  const state = await readInstallationState(file);
  if (state.status === "unreadable") {
    io.stderr(`${file}: could not be read (${state.reason})\n`);
    return 1;
  }
  if (state.status === "invalid") {
    io.stderr("the installation file is invalid; fix it by hand:\n");
    printErrors(io, state.errors);
    return 1;
  }
  if (state.status === "absent") {
    io.stderr("no installation file; run fleet-v2 init first\n");
    return 1;
  }
  if (state.status === "v1") {
    io.stdout("schema version 1 has no seats section; migrate to v2\n");
    return 0;
  }
  const seats = state.installation.seats ?? [];
  if (seats.length === 0) {
    io.stdout("no seats declared\n");
    return 0;
  }
  for (const seat of seats) {
    io.stdout(`${renderSeatLine(seat)}\n`);
  }
  return 0;
}

/** `seats check`: the loader's verdict plus the doctor's seat probes. */
async function checkSeats(
  file: string,
  io: CliIo,
  options: SeatsCliOptions,
): Promise<number> {
  const loadResult: LoadResult = loadInstallation({ file });
  if (loadResult.status === "invalid") {
    io.stderr(`installation invalid (${file}):\n`);
    printErrors(io, loadResult.errors);
    return 1;
  }
  if (loadResult.status === "absent") {
    io.stderr("no installation file; run fleet-v2 init first\n");
    return 1;
  }
  const probes = options.probes ?? createNodeDoctorProbes();
  const seatLines: DoctorLine[] = [];
  for await (const doctorLine of runDoctor(loadResult, probes, {
    probeSeats: true,
    probeServers: false,
    env: process.env,
  })) {
    if (doctorLine.scope !== "seat") {
      continue;
    }
    seatLines.push(doctorLine);
    io.stdout(`${formatDoctorLine(doctorLine)}\n`);
  }
  if (seatLines.length === 0) {
    io.stdout("no seats declared\n");
    return 0;
  }
  return doctorExitCode(seatLines);
}

/** `seats free-tier`: the pre-existing subcommand, unchanged. */
async function freeTierCommand(
  argv: readonly string[],
  io: CliIo,
  options: SeatsCliOptions,
): Promise<number> {
  const parsed = parseSeatsArgs(argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(`${SEATS_HELP}\n`);
    return 0;
  }
  const file =
    options.installationFile ??
    resolveInstallationFile(undefined, process.env, process.cwd());
  return parsed.action === "status"
    ? showFreeTierStatus(file, io)
    : changeFreeTier(file, parsed.action, parsed.yes, io, options);
}

const SELECTION_HELP = `Usage: fleet-v2 seats show [--json]
       fleet-v2 seats next --projectId <id> --role <first-pass|fix|review>
                           [--kind <brief-check|code-review|pre-merge>]
                           [--workOrderId <id>] [--attemptId <id>] [--round <n>] [--json]
       fleet-v2 seats take --role <review|pre-merge> --workOrder <id>
                           --kind <brief-check|code-review|pre-merge> [--json]

show prints the seat catalogue and the seat plan. next prints the seat the next
selection would take. Neither writes anything. take takes one rotation ticket
for the project of the work order and prints the seat; the ticket stays taken
when no seat is available. --role pre-merge takes --kind pre-merge only.

Exit codes: 0 ok, selected or pinned, 1 absent, unknown, exhausted or refused,
2 usage error.`;

type SelectionCommand = "show" | "next" | "take";

/** The flags of each selection subcommand, with whether each takes a value. */
const SELECTION_FLAGS: ReadonlyMap<string, ReadonlyMap<string, boolean>> = new Map([
  ["show", new Map([["json", false]])],
  [
    "next",
    new Map([
      ["projectId", true],
      ["role", true],
      ["kind", true],
      ["workOrderId", true],
      ["attemptId", true],
      ["round", true],
      ["json", false],
    ]),
  ],
  [
    "take",
    new Map([
      ["role", true],
      ["workOrder", true],
      ["kind", true],
      ["json", false],
    ]),
  ],
]);

const REQUIRED_FLAGS: Readonly<Record<SelectionCommand, readonly string[]>> = {
  show: [],
  next: ["projectId", "role"],
  take: ["role", "workOrder", "kind"],
};

const ROLES: Readonly<Record<"next" | "take", readonly string[]>> = {
  next: ["first-pass", "fix", "review"],
  take: ["review", "pre-merge"],
};

const RESERVED_VALUES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type ParsedSelectionArgs =
  | { readonly ok: true; readonly help: true }
  | {
      readonly ok: true;
      readonly help: false;
      readonly command: SelectionCommand;
      readonly values: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly error: string };

function isSelectionCommand(head: string | undefined): head is SelectionCommand {
  return head === "show" || head === "next" || head === "take";
}

/** Read one flag into `values`; the index of the last token used, or why it is wrong. */
function readSelectionFlag(
  tokens: readonly string[],
  index: number,
  flags: ReadonlyMap<string, boolean>,
  values: Map<string, string>,
): number | string {
  const token = tokens[index];
  if (!token.startsWith("--") || token === "--") {
    return `Unexpected argument: ${token}`;
  }
  const separator = token.indexOf("=");
  const flag = token.slice(2, separator === -1 ? undefined : separator);
  const takesValue = flags.get(flag);
  if (takesValue === undefined) {
    return `Unknown option: --${flag}`;
  }
  if (values.has(flag)) {
    return `--${flag} was given twice`;
  }
  if (!takesValue) {
    values.set(flag, "");
    return separator === -1 ? index : `--${flag} takes no value`;
  }
  const last = separator === -1 ? index + 1 : index;
  const value = separator === -1 ? tokens[last] : token.slice(separator + 1);
  if (value === undefined || value === "" || value.startsWith("--")) {
    return `--${flag} requires a value`;
  }
  if (RESERVED_VALUES.has(value)) {
    return `Invalid value for --${flag}`;
  }
  values.set(flag, value);
  return last;
}

/** Why a given `--round` or `--kind` value cannot be read, or null. */
function optionValueError(values: ReadonlyMap<string, string>): string | null {
  const round = values.get("round");
  if (round !== undefined && !(/^\d+$/.test(round) && Number.isSafeInteger(Number(round)))) {
    return "--round must be a non-negative integer";
  }
  const kind = values.get("kind");
  const kinds: readonly string[] = PREVIEW_SEAT_REVIEW_KINDS;
  if (kind !== undefined && !kinds.includes(kind)) {
    return `--kind must be one of ${kinds.join(", ")}`;
  }
  return null;
}

/** The required flags and the value rules of one selection subcommand. */
function selectionValueError(
  command: SelectionCommand,
  values: ReadonlyMap<string, string>,
): string | null {
  const missing = REQUIRED_FLAGS[command].find((flag) => !values.has(flag));
  if (missing !== undefined) {
    return `--${missing} is required`;
  }
  if (command === "show") {
    return null;
  }
  const role = values.get("role") as string;
  if (!ROLES[command].includes(role)) {
    return `--role must be one of ${ROLES[command].join(", ")}`;
  }
  if (command === "take" && role === "pre-merge" && values.get("kind") !== "pre-merge") {
    return "--role pre-merge takes --kind pre-merge only";
  }
  return optionValueError(values);
}

function parseSelectionArgs(
  command: SelectionCommand,
  tokens: readonly string[],
): ParsedSelectionArgs {
  const flags = SELECTION_FLAGS.get(command) as ReadonlyMap<string, boolean>;
  const values = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    if (isHelpToken(tokens[index])) {
      return { ok: true, help: true };
    }
    const read = readSelectionFlag(tokens, index, flags, values);
    if (typeof read === "string") {
      return { ok: false, error: `${read}\n${SELECTION_HELP}` };
    }
    index = read;
  }
  const error = selectionValueError(command, values);
  return error === null
    ? { ok: true, help: false, command, values }
    : { ok: false, error: `${error}\n${SELECTION_HELP}` };
}

/** True when the invocation is a `show`, `next` or `take` that will ask the runtime. */
export function seatsSelectionNeedsRuntime(
  argv: readonly string[],
  options: SeatsCliOptions = {},
): boolean {
  const [head, ...rest] = argv;
  if (!isSelectionCommand(head) || options.selection !== undefined) {
    return false;
  }
  const parsed = parseSelectionArgs(head, rest);
  return parsed.ok && !parsed.help;
}

/** The value as a record, or null when it is anything else. */
function recordOf(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

/** `id (model on tool)`, or null when the value is not a seat. */
function seatText(value: unknown): string | null {
  const seat = recordOf(value);
  if (seat === null || typeof seat.id !== "string" || typeof seat.model !== "string") {
    return null;
  }
  const tool = typeof seat.tool === "string" ? seat.tool : "opencode";
  return `${seat.id} (${seat.model} on ${tool})`;
}

/** The text of an `ok`, `selected` or `pinned` answer, or null when it cannot be read. */
function answerText(answer: Readonly<Record<string, unknown>>): string | null {
  if (answer.outcome === "ok") {
    const plan = recordOf(answer.plan);
    if (plan === null) {
      return null;
    }
    const lines: string[] = [];
    for (const role of ROLES.next) {
      const seats = plan[role];
      for (const seat of Array.isArray(seats) ? seats : []) {
        lines.push(`${role}: ${seatText(seat)}\n`);
      }
    }
    return lines.join("");
  }
  const seat = seatText(answer.seat);
  if (seat === null) {
    return null;
  }
  const ticket = typeof answer.ticket === "number" ? ` ticket ${answer.ticket}` : "";
  return `${String(answer.outcome)}: ${seat}${ticket}\n`;
}

const ANSWERED_OUTCOMES: ReadonlySet<unknown> = new Set(["ok", "selected", "pinned"]);
const UNANSWERED_OUTCOMES: ReadonlySet<unknown> = new Set([
  "absent",
  "unknown",
  "exhausted",
  "refused",
]);

/** Print one use-case answer and give its exit code. */
function printAnswer(result: unknown, json: boolean, io: CliIo): number {
  const answer = recordOf(result);
  const answered = answer !== null && ANSWERED_OUTCOMES.has(answer.outcome);
  const text = answer !== null && answered ? answerText(answer) : null;
  const known = answered ? text !== null : UNANSWERED_OUTCOMES.has(answer?.outcome);
  if (answer === null || !known) {
    io.stderr("refused: unreadable-answer\n");
    return 1;
  }
  if (json) {
    io.stdout(`${JSON.stringify(answer)}\n`);
  } else if (text !== null) {
    io.stdout(text);
  } else {
    io.stderr(`${String(answer.outcome)}: ${String(answer.reason)}\n`);
  }
  return answered ? 0 : 1;
}

/** `seats take`: the project comes from the work order; an unknown one takes no ticket. */
async function takeSeat(
  values: ReadonlyMap<string, string>,
  ports: SeatSelectionPorts,
): Promise<unknown> {
  const workOrderId = values.get("workOrder") as string;
  let projectId: string;
  try {
    const workOrder = await ports.workOrderRepository.findWorkOrderById(workOrderId);
    if (workOrder === null) {
      return { outcome: "refused", reason: "work-order-not-found" };
    }
    projectId = workOrder.projectId;
  } catch {
    return { outcome: "refused", reason: "store-unreadable" };
  }
  const role = values.get("role") as "review" | "pre-merge";
  return ports.commitSeatSelection.commitSeatSelection({
    projectId,
    role,
    workOrderId,
    // Only the review role names a kind; the pre-merge role is its own.
    ...(role === "review" ? { kind: values.get("kind") as "brief-check" } : {}),
  });
}

/** The use case's answer to one parsed selection subcommand. */
function askSelection(
  command: SelectionCommand,
  values: ReadonlyMap<string, string>,
  ports: SeatSelectionPorts,
): Promise<unknown> {
  if (command === "show") {
    return ports.readSeatCatalog.execute();
  }
  if (command === "take") {
    return takeSeat(values, ports);
  }
  const request = new Map<string, unknown>(values);
  request.delete("json");
  if (values.has("round")) {
    request.set("round", Number(values.get("round")));
  }
  return ports.previewSeatSelection.execute(Object.fromEntries(request));
}

/** `seats show | next | take`. */
async function selectionCommand(
  command: SelectionCommand,
  argv: readonly string[],
  io: CliIo,
  options: SeatsCliOptions,
): Promise<number> {
  const parsed = parseSelectionArgs(command, argv);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    io.stdout(`${SELECTION_HELP}\n`);
    return 0;
  }
  if (options.selection === undefined) {
    io.stderr("seat selection is not wired; this build composes no runtime\n");
    return 1;
  }
  const result = await askSelection(parsed.command, parsed.values, options.selection);
  return printAnswer(result, parsed.values.has("json"), io);
}

/** `fleet-v2 seats <subcommand>`; exit codes: 0 shown/written, 1 refused, 2 usage. */
export async function seatsCommand(
  argv: readonly string[],
  io: CliIo,
  options: SeatsCliOptions = {},
): Promise<number> {
  const [head, ...rest] = argv;
  if (head === undefined) {
    io.stderr(`no seats subcommand\n${SEATS_GROUP_HELP}\n`);
    return 2;
  }
  if (isHelpToken(head)) {
    io.stdout(`${SEATS_GROUP_HELP}\n`);
    return 0;
  }
  if (head === "free-tier") {
    return freeTierCommand(argv, io, options);
  }
  if (head === "observe") {
    return observeSeat(rest, io, options);
  }
  if (isSelectionCommand(head)) {
    return selectionCommand(head, rest, io, options);
  }
  if (head !== "list" && head !== "check") {
    io.stderr(`Unknown seats subcommand: ${head}\n${SEATS_GROUP_HELP}\n`);
    return 2;
  }
  if (rest.some((token) => !isHelpToken(token))) {
    io.stderr(`Unexpected argument for seats ${head}\n${SEATS_GROUP_HELP}\n`);
    return 2;
  }
  if (rest.length > 0) {
    io.stdout(`${SEATS_GROUP_HELP}\n`);
    return 0;
  }
  const file =
    options.installationFile ??
    resolveInstallationFile(undefined, process.env, process.cwd());
  return head === "list" ? listSeats(file, io) : checkSeats(file, io, options);
}
