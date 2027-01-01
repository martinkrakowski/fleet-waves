/**
 * `fleet-v2 conductor stop-after-merge add|list|cancel|evaluate`: an operator records "stop this
 * run once that pull request is merged". Only an operator with a shell on the state directory calls
 * it: there is no API route, no web button, no timer and no call from the conductor pass.
 *
 * `EvaluateStopWhenUseCase` decides and `StopWhenRepositoryAdapter` owns the rules; this command
 * connects them and maps their answers onto fixed codes. `evaluate` alone writes nothing.
 * `evaluate --apply` records one graceful stop per rule whose pull request the forge reports as
 * merged, inside the driver lease guard of `conductor stop`, which is never held around a forge read.
 *
 * What a late or half result leaves behind. The rule file owns the state of a rule, the run journal
 * owns the stop, and a stop has one key per run, so a repeated request never records a second one.
 *
 * | What happened                                  | Left behind           | The next pass              |
 * | ---------------------------------------------- | --------------------- | -------------------------- |
 * | The stop was recorded and the rule marked      | fired, one stop       | does nothing               |
 * | The forge answered after the time limit        | pending, no stop      | reads again, then stops    |
 * | The forge failed or gave no answer             | pending, no stop      | reads again, then stops    |
 * | The process ended between claim and stop       | claimed, no stop      | stops when the claim ended |
 * | It ended between stop and mark, run unfinished | claimed, one stop     | marks when the claim ended |
 * | The same, and the run finished since           | claimed, one stop     | marks when the claim ended |
 * | The stop was recorded but its answer was lost  | pending, one stop     | marks the rule             |
 * | The mark could not be written                  | claimed, one stop     | marks when the claim ended |
 * | Two processes evaluated at once                | fired, one stop       | does nothing               |
 * | The stop answered after the rule was cancelled | cancelled, one stop   | does nothing               |
 *
 * A pass that meets a claim names the rule as `rule-already-claimed` and exits 1, so it stays visible.
 * A late result may only add the one stop of its own run; it never changes a rule that moved on.
 */

import { types } from 'node:util';

import {
  EvaluateStopWhenUseCase,
  isTerminalLaneRunState,
  LANE_RUN_ID_PATTERN,
  laneRunJournalState,
  pendingStopIntentKeys,
  readStopWhenRecord,
  StopWhenRepositoryAdapter,
  type EvaluateStopWhenDependencies,
  type StopWhenRecord,
  type StopWhenWriteResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, recordUnderDriverLeaseGuard, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const USAGE = {
  add: 'add --id <id> --run-id <runId> --repo <owner/repo> --pr <n>',
  list: 'list',
  cancel: 'cancel --id <id>',
  evaluate: 'evaluate [--apply]',
} as const;

/** The safe id of the stop-when record reader, for `cancel`, which builds no record. */
const RULE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PULL_REQUEST_PATTERN = /^[1-9][0-9]{0,15}$/;

const MAX_CHECKS_PER_PASS = 20;
const PASS_DEADLINE_MS = 2 * 60_000;

type Parsed =
  | { readonly verb: 'add'; readonly record: StopWhenRecord; readonly runId: string }
  | { readonly verb: 'list' }
  | { readonly verb: 'cancel'; readonly id: string }
  | { readonly verb: 'evaluate'; readonly apply: boolean }
  | { readonly verb: 'usage'; readonly message: string };

/** One rule action that did not succeed; `target` is null when no single rule can be named. */
interface Failure {
  readonly target: string | null;
  readonly code:
    | 'driver-lease-live'
    | 'driver-target-not-available'
    | 'journal-not-read-in-full'
    | 'rule-already-claimed'
    | 'rule-not-claimed'
    | 'rule-not-marked'
    | 'run-not-found'
    | 'stop-already-answered'
    | 'stop-not-recorded'
    | 'store-unreadable';
}

/** Every allowed flag exactly once, each with a value; anything else is null. */
function readValueFlags(
  argv: readonly string[],
  flags: readonly string[],
): ReadonlyMap<string, string> | null {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] as string;
    const value = argv[index + 1];
    if (!flags.includes(flag) || values.has(flag) || value === undefined || value.startsWith('--')) {
      return null;
    }
    values.set(flag, value);
  }
  return values.size === flags.length ? values : null;
}

/** The pending rule of one `add`; the record reader of the store decides what is valid. */
function readAdd(argv: readonly string[], nowIso: string): Parsed | null {
  const values = readValueFlags(argv, ['--id', '--run-id', '--repo', '--pr']);
  const runId = values?.get('--run-id') ?? '';
  const pullRequest = values?.get('--pr') ?? '';
  const [owner, repo, ...rest] = (values?.get('--repo') ?? '').split('/');
  if (!LANE_RUN_ID_PATTERN.test(runId) || !PULL_REQUEST_PATTERN.test(pullRequest) || rest.length > 0) {
    return null;
  }
  const read = readStopWhenRecord({
    version: 1,
    id: values?.get('--id'),
    target: { kind: 'run', runId },
    condition: { kind: 'pr-merged', repository: { owner, repo }, pullRequest: Number(pullRequest) },
    state: 'pending',
    createdAtIso: nowIso,
    firedAtIso: null,
  });
  return read.ok ? { verb: 'add', record: read.record, runId } : null;
}

function parseArgs(argv: readonly string[], nowIso: string): Parsed {
  const [verb = '', ...rest] = argv;
  if (rest.includes('--driver')) {
    return {
      verb: 'usage',
      message: 'stopping the driver after a merge is not available: the driver does not read the drain marker yet',
    };
  }
  let parsed: Parsed | null = null;
  if (verb === 'add') {
    parsed = readAdd(rest, nowIso);
  } else if (verb === 'list' && rest.length === 0) {
    parsed = { verb };
  } else if (verb === 'cancel') {
    const id = readValueFlags(rest, ['--id'])?.get('--id') ?? '';
    parsed = RULE_ID_PATTERN.test(id) ? { verb, id } : null;
  } else if (verb === 'evaluate' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--apply'))) {
    parsed = { verb, apply: rest.length === 1 };
  }
  const usage = Object.hasOwn(USAGE, verb) ? USAGE[verb as keyof typeof USAGE] : 'add|list|cancel|evaluate';
  return parsed ?? { verb: 'usage', message: `usage: ${usage}` };
}

function print(io: CliIo, document: Readonly<Record<string, unknown>>, exitCode: number): number {
  io.stdout(`${JSON.stringify(document)}\n`);
  return exitCode;
}

function refuse(io: CliIo, reason: string, extra: Readonly<Record<string, unknown>> = {}): number {
  return print(io, { outcome: 'refused', reason, ...extra }, 1);
}

async function addRule(
  io: CliIo,
  runtime: FleetCliRuntime,
  store: StopWhenRepositoryAdapter,
  record: StopWhenRecord,
  runId: string,
): Promise<number> {
  const { laneRunRepository, laneRunJournal } = runtime.conductor;
  if ((await laneRunRepository.get(runId)) === null) {
    return refuse(io, 'run-not-found');
  }
  if (isTerminalLaneRunState(laneRunJournalState(await laneRunJournal.listForRun(runId), runId))) {
    return refuse(io, 'run-terminal');
  }
  const result = await store.add(record);
  if (result.outcome === 'refused') {
    return refuse(io, result.reason);
  }
  return result.record.state === 'pending'
    ? print(io, { outcome: result.outcome, record: result.record }, 0)
    : refuse(io, 'already-terminal', { record: result.record });
}

async function cancelRule(
  io: CliIo,
  store: StopWhenRepositoryAdapter,
  id: string,
  nowIso: string,
): Promise<number> {
  const result = await store.cancel(id, nowIso);
  return result.outcome === 'refused'
    ? refuse(io, result.reason)
    : print(io, { outcome: 'cancelled', record: result.record }, 0);
}

/**
 * Record the graceful stop of one run under the driver lease guard; null when the run is stopping
 * or finished, else the fixed code of what went wrong.
 */
async function stopRun(
  io: CliIo,
  runtime: FleetCliRuntime,
  stateDir: string,
  runId: string,
  nowIso: string,
): Promise<Failure['code'] | null> {
  const { laneRunJournal, newUlid, requestLaneRunStop } = runtime.conductor;
  const guarded = await recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async () => {
    try {
      // The guard reports an error in here as a live lease, so it is caught and named here.
      return await requestLaneRunStop.requestLaneRunStop({
        runId,
        mode: 'graceful',
        via: 'cli',
        entryId: newUlid(),
        nowIso,
      });
    } catch {
      return null;
    }
  });
  if (guarded.refused) {
    return 'driver-lease-live';
  }
  if (guarded.result === null) {
    return 'stop-not-recorded';
  }
  if (guarded.result.auditGap) {
    io.stderr('warning: the stop authority event was not recorded; run conductor stop for the run to record it\n');
  }
  const { result } = guarded.result;
  switch (result.outcome) {
    case 'stop-recorded':
      return null;
    case 'not-found':
      return 'run-not-found';
    case 'refused':
      return result.reason === 'run-terminal' || result.reason === 'stop-already-forced'
        ? null
        : 'stop-not-recorded';
    case 'already-requested':
      break;
  }
  // An earlier stop that was already answered ends nothing; only an unanswered one still will.
  try {
    const entries = await laneRunJournal.listForRun(runId);
    if (pendingStopIntentKeys(entries, runId, types.isProxy).length > 0) {
      return null;
    }
    // The reader also finds nothing in a journal it refuses, such as one above its limit. The stop is
    // in there, so the same entries with every result left open must show it, or they were not read.
    const open = entries.map((entry) => ({ ...entry, outcome: null }));
    return pendingStopIntentKeys(open, runId, types.isProxy).length > 0
      ? 'stop-already-answered'
      : 'journal-not-read-in-full';
  } catch {
    return 'store-unreadable';
  }
}

type Actions = Omit<EvaluateStopWhenDependencies, 'forge' | 'nowIso'>;

/** The store and the actions of `evaluate` alone: rules are read, every write is only answered. */
function shadowActions(
  reader: StopWhenRepositoryAdapter,
  wouldFire: { readonly id: string; readonly runId: string }[],
  notAvailable: string[],
): Actions {
  let listed: readonly StopWhenRecord[] = [];
  let current = '';
  const answer = async (id: string): Promise<StopWhenWriteResult> => {
    current = id;
    const record = listed.find((entry) => entry.id === id);
    return record === undefined
      ? { outcome: 'refused', reason: 'not-found' }
      : { outcome: 'saved', record, claimToken: 'shadow' };
  };
  return {
    stopWhenRepo: {
      list: async () => (listed = await reader.list()),
      claim: answer,
      renewClaim: answer,
      releaseClaim: answer,
      markFired: answer,
    },
    requestDriverDrain: async () => {
      notAvailable.push(current);
      return 'drained';
    },
    requestRunStop: async (runId) => {
      wouldFire.push({ id: current, runId });
      return 'stopped';
    },
  };
}

/** The real store and the one real action of `--apply`; whatever does not succeed is named in `failures`. */
function applyActions(
  store: StopWhenRepositoryAdapter,
  stop: (runId: string) => Promise<Failure['code'] | null>,
  failures: Failure[],
): Actions {
  let current = '';
  const named = async (
    id: string,
    code: Failure['code'],
    write: () => Promise<StopWhenWriteResult>,
  ): Promise<StopWhenWriteResult> => {
    current = id;
    try {
      const result = await write();
      if (result.outcome === 'refused' && result.reason === 'already-claimed') {
        failures.push({ target: id, code: 'rule-already-claimed' });
      }
      return result;
    } catch (error: unknown) {
      failures.push({ target: id, code });
      throw error;
    }
  };
  return {
    stopWhenRepo: {
      list: () => store.list(),
      claim: (id, nowIso) => named(id, 'rule-not-claimed', () => store.claim(id, nowIso)),
      renewClaim: (id, token, nowIso) =>
        named(id, 'rule-not-claimed', () => store.renewClaim(id, token, nowIso)),
      releaseClaim: (id, token) => store.releaseClaim(id, token),
      markFired: async (id, nowIso) => {
        const result = await named(id, 'rule-not-marked', () => store.markFired(id, nowIso));
        if (result.outcome === 'refused') {
          failures.push({ target: id, code: 'rule-not-marked' });
        }
        return result;
      },
    },
    requestDriverDrain: async () => {
      failures.push({ target: current, code: 'driver-target-not-available' });
      return 'refused';
    },
    requestRunStop: async (runId) => {
      const code = await stop(runId);
      if (code !== null) {
        failures.push({ target: current, code });
      }
      return code === null ? 'stopped' : 'refused';
    },
  };
}

async function evaluateRules(
  io: CliIo,
  runtime: FleetCliRuntime,
  stateDir: string,
  nowIso: () => string,
  apply: boolean,
): Promise<number> {
  const forge = runtime.execution.mergeForgeRead;
  if (!forge.isConfigured()) {
    return refuse(io, 'forge-not-configured');
  }
  const wouldFire: { readonly id: string; readonly runId: string }[] = [];
  const notAvailable: string[] = [];
  const failures: Failure[] = [];
  const store = new StopWhenRepositoryAdapter({ stateDir, readOnly: !apply });
  const actions = apply
    ? applyActions(store, (runId) => stopRun(io, runtime, stateDir, runId, nowIso()), failures)
    : shadowActions(store, wouldFire, notAvailable);
  let unknown = 0;
  const result = await new EvaluateStopWhenUseCase({
    ...actions,
    forge: {
      readForgeMerge: async (request) => {
        // Counted before the read and taken back on an answer, so a throw counts as unknown too.
        unknown += 1;
        const read = await forge.readForgeMerge(request);
        unknown -= read.outcome === 'ok' ? 1 : 0;
        return read;
      },
    },
    nowIso,
  }).evaluate({
    deadlineIso: new Date(Date.parse(nowIso()) + PASS_DEADLINE_MS).toISOString(),
    maxChecksPerPass: MAX_CHECKS_PER_PASS,
  });
  if (result.outcome === 'refused') {
    return refuse(io, result.reasonCode ?? 'store-unreadable');
  }
  if (result.rereadUnreadable > 0) {
    failures.push({ target: null, code: 'store-unreadable' });
  }
  const { checked, fired, keptPending } = result;
  // A pull request whose state is not known is no success: the operator has to see it.
  const clean =
    result.outcome === 'completed' && result.actionFailures === 0 && failures.length === 0 && unknown === 0;
  return print(
    io,
    {
      outcome: result.outcome === 'completed' ? 'evaluated' : result.outcome,
      mode: apply ? 'apply' : 'shadow',
      ...(apply ? { fired } : { wouldFire, notAvailable }),
      checked,
      keptPending,
      unknown,
      ...(apply ? { failures } : {}),
    },
    clean ? 0 : 1,
  );
}

/** `fleet-v2 conductor stop-after-merge <verb> ...`. */
export async function stopAfterMergeCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const nowIso = (): string => options.now?.() ?? new Date().toISOString();
  const parsed = parseArgs(argv, nowIso());
  if (parsed.verb === 'usage') {
    io.stderr(`conductor stop-after-merge: ${parsed.message}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr('conductor stop-after-merge needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n');
    return 2;
  }
  try {
    switch (parsed.verb) {
      case 'add':
        return await addRule(io, runtime, new StopWhenRepositoryAdapter({ stateDir }), parsed.record, parsed.runId);
      case 'list': {
        const records = await new StopWhenRepositoryAdapter({ stateDir, readOnly: true }).list();
        return print(io, { outcome: 'listed', records }, 0);
      }
      case 'cancel':
        return await cancelRule(io, new StopWhenRepositoryAdapter({ stateDir }), parsed.id, nowIso());
      case 'evaluate':
        return await evaluateRules(io, runtime, stateDir, nowIso, parsed.apply);
    }
  } catch {
    return refuse(io, 'store-unreadable');
  }
}
