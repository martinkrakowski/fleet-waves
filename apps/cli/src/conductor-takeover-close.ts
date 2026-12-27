/**
 * `fleet-v2 conductor takeover-close --run <runId> --pr <n> --merge-sha <sha> [--yes]`: end a parked
 * run whose work was finished by hand in another pull request, one safe step per call.
 *
 * Every call reads the run, its work order and the forge, and names the next step. Without `--yes`
 * it changes nothing. With `--yes` it does that one step: it records a graceful stop under the
 * driver lease guard, or closes the work order through `close-work-order --bind-external`, which
 * proves the merge again. The pull request of the run is never closed here; the command to do so is
 * printed. The arguments are decoded once at this boundary; the stores and the forge read adapter
 * own the decoding of their records. A value that cannot be read is a named refusal, never an error.
 */

import { isDeepStrictEqual, types } from 'node:util';

import { createCodec } from '@fleet/shared';
import {
  isTerminalLaneRunState,
  LANE_RUN_ID_PATTERN,
  laneRunJournalState,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  parseForgeRepositoryCoordinates,
  pendingStopIntentKeys,
  resolveWorkOrderBaseBranch,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
  type LaneRunStateValue,
  type PullRequestSnapshot,
  type ReadPullRequestResult,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { closeWorkOrderCommand, recordGracefulStop } from './conductor-close-work-order.js';
import { CONDUCTOR_HELP, recordUnderDriverLeaseGuard, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** The one argument schema; a wrong type, null or missing value is a usage error, never a named error. */
const ARGUMENTS_CODEC = createCodec('cli.conductor.takeover-close.arguments', {
  kind: 'object',
  exact: true,
  fields: {
    run: { kind: 'string', maxLength: 32 },
    pr: { kind: 'string', maxLength: 16 },
    'merge-sha': { kind: 'string', maxLength: 40 },
    yes: { optional: { kind: 'literal', value: true } },
  },
}, { isProxy: types.isProxy });

const VALUE_OPTIONS: ReadonlySet<unknown> = new Set(['--run', '--pr', '--merge-sha']);
const PULL_REQUEST_NUMBER_PATTERN = /^[1-9]\d{0,15}$/;
const MERGE_SHA_PATTERN = /^[0-9a-fA-F]{40}$/;

/** The most changed files outside the owned paths that a document lists. */
export const TAKEOVER_CLOSE_MAX_EXTRA_FILES = 20;

const BODY_LINE_PREFIX = 'Work order:';

export type TakeoverCloseStep =
  | 'close-replaced-pull-request'
  | 'record-stop'
  | 'wait-for-the-pass'
  | 'close-work-order'
  | 'nothing-left';

export type TakeoverCloseRefusal =
  | 'not-found'
  | 'store-unreadable'
  | 'run-not-parked'
  | 'forge-unreadable'
  | 'same-pull-request'
  | 'replacement-not-merged'
  | 'replacement-not-bound'
  | 'replaced-pull-request-open'
  | 'driver-lease-live'
  | 'run-changed'
  | 'stop-not-recorded';

export type TakeoverCloseDecision =
  | { readonly outcome: 'next-step'; readonly step: Exclude<TakeoverCloseStep, 'close-replaced-pull-request'> }
  | {
      readonly outcome: 'refused';
      readonly reason: TakeoverCloseRefusal;
      readonly step?: 'close-replaced-pull-request';
      readonly command?: string;
    };

/** The named pull request and commit that replaced the work of the run. */
export interface TakeoverCloseReference {
  readonly pullRequestNumber: number;
  readonly mergeSha: string;
}

type CloseRunFacts = Pick<LaneRunRecord, 'runId' | 'workOrderId' | 'branchName'>;
type CloseOrderFacts = Pick<WorkOrderRecord, 'id' | 'state' | 'repository' | 'baseBranch' | 'ownedPaths'>;

/** The answers of the forge; null for a body or a file list that could not be read. */
export interface TakeoverCloseForgeFacts {
  readonly replacement: ReadPullRequestResult;
  readonly body: string | null;
  readonly files: readonly string[] | null;
  readonly own: ReadPullRequestResult;
}

export interface TakeoverCloseRunFacts {
  readonly run: CloseRunFacts;
  readonly journal: readonly LaneRunJournalEntryRecord[];
}

/** A run whose stores were read; `forge` is null when the run itself already refuses. */
export interface TakeoverCloseFacts extends TakeoverCloseRunFacts {
  readonly order: CloseOrderFacts;
  readonly forge: TakeoverCloseForgeFacts | null;
}

function refuse(reason: TakeoverCloseRefusal): TakeoverCloseDecision {
  return { outcome: 'refused', reason };
}

/** Quote a command argument without letting shell punctuation become syntax. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function stateOf(facts: TakeoverCloseRunFacts): LaneRunStateValue {
  return laneRunJournalState(facts.journal, facts.run.runId);
}

function isStopPending(facts: TakeoverCloseRunFacts): boolean {
  return pendingStopIntentKeys(facts.journal, facts.run.runId, types.isProxy).length > 0;
}

/** Whether a run in this state can be ended here: it is parked, or it has ended already. */
function isParkedOrEnded(state: LaneRunStateValue): boolean {
  return state === 'parked' || isTerminalLaneRunState(state);
}

/** Exactly one `Work order:` line, and it names this work order. */
function bodyNamesOrder(body: string, workOrderId: string): boolean {
  const lines = body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const bindings = lines.filter((line) => line.startsWith(BODY_LINE_PREFIX));
  return bindings.length === 1 && bindings[0] === `${BODY_LINE_PREFIX} ${workOrderId}`;
}

/** Same repository, no fork, and the base branch of the work order. */
function isOnOrderBase(pullRequest: PullRequestSnapshot, order: CloseOrderFacts): boolean {
  const owner = parseForgeRepositoryCoordinates(order.repository)?.owner.toLowerCase();
  return pullRequest.isCrossRepository === false
    && pullRequest.headRepositoryOwner.toLowerCase() === owner
    && pullRequest.baseRef === resolveWorkOrderBaseBranch(order);
}

/** The refusal of a replacing pull request that is not merged with the named commit or not this order's; null when it is. */
function replacementRefusal(
  order: CloseOrderFacts,
  forge: TakeoverCloseForgeFacts,
  reference: TakeoverCloseReference,
): TakeoverCloseRefusal | null {
  if (forge.replacement.outcome !== 'found') {
    return forge.replacement.outcome === 'not-found' ? 'replacement-not-merged' : 'forge-unreadable';
  }
  const { pullRequest } = forge.replacement;
  if (pullRequest.number !== reference.pullRequestNumber) {
    return 'forge-unreadable';
  }
  if (pullRequest.state !== 'merged') {
    return 'replacement-not-merged';
  }
  if (pullRequest.mergeCommitSha === null) {
    return 'forge-unreadable';
  }
  if (pullRequest.mergeCommitSha.toLowerCase() !== reference.mergeSha.toLowerCase()) {
    return 'replacement-not-merged';
  }
  if (!isOnOrderBase(pullRequest, order)) {
    return 'replacement-not-bound';
  }
  if (forge.body === null || forge.files === null) {
    return 'forge-unreadable';
  }
  return bodyNamesOrder(forge.body, order.id) ? null : 'replacement-not-bound';
}

/** The next step of a run whose replacing pull request is proved and whose own one is not open. */
function stepOf(facts: TakeoverCloseFacts): Exclude<TakeoverCloseStep, 'close-replaced-pull-request'> {
  if (stateOf(facts) === 'parked') {
    return isStopPending(facts) ? 'wait-for-the-pass' : 'record-stop';
  }
  return facts.order.state === 'merged' ? 'nothing-left' : 'close-work-order';
}

/** The pure decision over the facts read: the one next step, or a named refusal. */
export function decideTakeoverClose(
  facts: TakeoverCloseFacts,
  reference: TakeoverCloseReference,
): TakeoverCloseDecision {
  if (!isParkedOrEnded(stateOf(facts))) {
    return refuse('run-not-parked');
  }
  const { forge, order } = facts;
  if (forge === null || forge.own.outcome === 'unavailable') {
    return refuse('forge-unreadable');
  }
  const own = forge.own.outcome === 'found' ? forge.own.pullRequest : null;
  if (own?.number === reference.pullRequestNumber) {
    return {
      outcome: 'refused',
      reason: 'same-pull-request',
      command: `fleet-v2 conductor close-work-order --work-order-id ${shellQuote(order.id)} --pr ${reference.pullRequestNumber} --merge-sha ${reference.mergeSha} --yes`,
    };
  }
  const refusal = replacementRefusal(order, forge, reference);
  if (refusal !== null) {
    return refuse(refusal);
  }
  if (own?.state === 'open') {
    const repository = parseForgeRepositoryCoordinates(order.repository);
    return {
      outcome: 'refused',
      reason: 'replaced-pull-request-open',
      step: 'close-replaced-pull-request',
      command: `gh pr close ${own.number} -R ${shellQuote(`${repository?.owner}/${repository?.repo}`)}`,
    };
  }
  return { outcome: 'next-step', step: stepOf(facts) };
}

function hasPathTraversal(path: string): boolean {
  return path.includes('\\') || path.split('/').includes('..');
}

/** The rule of the close: a changed file is inside when it is an owned path or lies under one. */
function isOwnedFile(file: string, ownedPaths: readonly string[]): boolean {
  return !hasPathTraversal(file)
    && ownedPaths.some((owned) => !hasPathTraversal(owned) && (file === owned || file.startsWith(`${owned}/`)));
}

/** The changed files outside the owned paths, bounded; null when the files were not read. */
function extraFilesOf(facts: TakeoverCloseFacts): readonly string[] | null {
  const files = facts.forge?.files ?? null;
  if (files === null) {
    return null;
  }
  const outside = files.filter((file) => !isOwnedFile(file, facts.order.ownedPaths));
  return [...new Set(outside)].slice(0, TAKEOVER_CLOSE_MAX_EXTRA_FILES);
}

/** Read-only instances of the durable stores, which never move a damaged file; a fake runtime keeps its own ports. */
function runStores(runtime: FleetCliRuntime, stateDir: string): {
  readonly runs: Pick<LaneRunRepositoryAdapter, 'get'>;
  readonly journal: Pick<LaneRunJournalAdapter, 'listForRun'>;
} {
  const { laneRunRepository, laneRunJournal } = runtime.conductor;
  return laneRunRepository instanceof LaneRunRepositoryAdapter
    ? {
        runs: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
        journal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
      }
    : { runs: laneRunRepository, journal: laneRunJournal };
}

/** The run and its journal, or the refusal of a run that is absent or cannot be read. */
async function readRun(
  runtime: FleetCliRuntime,
  stateDir: string,
  runId: string,
): Promise<TakeoverCloseRunFacts | 'not-found' | 'store-unreadable'> {
  try {
    const stores = runStores(runtime, stateDir);
    const run = await stores.runs.get(runId);
    return run === null ? 'not-found' : { run, journal: await stores.journal.listForRun(runId) };
  } catch {
    return 'store-unreadable';
  }
}

async function readForge(
  runtime: FleetCliRuntime,
  run: CloseRunFacts,
  order: CloseOrderFacts,
  pullRequestNumber: number,
): Promise<TakeoverCloseForgeFacts | null> {
  const { forgeRead } = runtime.execution;
  const repository = parseForgeRepositoryCoordinates(order.repository);
  if (repository === null) {
    return null;
  }
  try {
    const [replacement, own, body, files] = await Promise.all([
      forgeRead.readPullRequest({ ref: { kind: 'number', number: pullRequestNumber }, repository }),
      forgeRead.readPullRequest({
        ref: { kind: 'branch', branchName: run.branchName ?? `fleet/${run.runId}` },
        repository,
      }),
      forgeRead.readPullRequestBody({ pullRequestNumber, repository }),
      forgeRead.readPullRequestChangedFiles({ pullRequestNumber, repository }),
    ]);
    const answers: readonly unknown[] = [replacement, own, body, files];
    if (answers.some((answer) => typeof answer !== 'object' || answer === null)) {
      return null;
    }
    return {
      replacement,
      own,
      body: body.outcome === 'found' ? body.body : null,
      files: files.outcome === 'found' && Array.isArray(files.files) ? files.files : null,
    };
  } catch {
    return null;
  }
}

async function readFacts(
  runtime: FleetCliRuntime,
  stateDir: string,
  runId: string,
  pullRequestNumber: number,
): Promise<TakeoverCloseFacts | 'not-found' | 'store-unreadable'> {
  const read = await readRun(runtime, stateDir, runId);
  if (typeof read === 'string') {
    return read;
  }
  let order: CloseOrderFacts | null;
  try {
    order = await runtime.execution.readSeatWorkOrder(read.run.workOrderId);
  } catch {
    return 'store-unreadable';
  }
  if (order === null) {
    return 'store-unreadable';
  }
  // A run that refuses by itself needs no answer of the forge.
  const forge = isParkedOrEnded(stateOf(read))
    ? await readForge(runtime, read.run, order, pullRequestNumber)
    : null;
  return { ...read, order, forge };
}

type StopResult = { readonly outcome: 'stop-recorded' } | TakeoverCloseDecision;

/** Under the guard: read the run again, and record the stop only when nothing of it changed. */
async function stopUnchangedRun(
  runtime: FleetCliRuntime,
  stateDir: string,
  first: TakeoverCloseRunFacts,
  nowIso: string,
): Promise<StopResult> {
  const { runId } = first.run;
  const again = await readRun(runtime, stateDir, runId);
  if (typeof again === 'string') {
    return refuse(again);
  }
  if (stateOf(again) !== 'parked') {
    return refuse('run-changed');
  }
  if (isStopPending(again)) {
    return { outcome: 'next-step', step: 'wait-for-the-pass' };
  }
  // A resume that is only journaled leaves the state parked, so the records are compared too.
  if (!isDeepStrictEqual([again.run, again.journal], [first.run, first.journal])) {
    return refuse('run-changed');
  }
  if (!(await recordGracefulStop(runtime.conductor, nowIso)(runId))) {
    return refuse('stop-not-recorded');
  }
  // An older stop that was already answered counts as requested but would end nothing.
  const recorded = await readRun(runtime, stateDir, runId);
  return typeof recorded !== 'string' && isStopPending(recorded)
    ? { outcome: 'stop-recorded' }
    : refuse('stop-not-recorded');
}

async function recordStop(
  runtime: FleetCliRuntime,
  stateDir: string,
  first: TakeoverCloseRunFacts,
  nowIso: string,
): Promise<StopResult> {
  // Kept outside the guard: a guard that fails after the record must not hide the stop.
  const answers: StopResult[] = [];
  await recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async () => {
    answers.push(await stopUnchangedRun(runtime, stateDir, first, nowIso));
  });
  return answers[0] ?? refuse('driver-lease-live');
}

interface TakeoverCloseArguments extends TakeoverCloseReference {
  readonly run: string;
  readonly yes: boolean;
}

/** The options as one plain record, or null when one is unknown, repeated or lacks its value. */
function optionRecord(argv: readonly string[]): Record<string, unknown> | null {
  const options = new Map<string, unknown>();
  const words = [...argv];
  while (words.length > 0) {
    const word = words.shift() as string;
    const takesValue = VALUE_OPTIONS.has(word);
    if ((!takesValue && word !== '--yes') || options.has(word) || (takesValue && words.length === 0)) {
      return null;
    }
    options.set(word, takesValue ? words.shift() : true);
  }
  return Object.fromEntries([...options].map(([name, value]) => [name.slice(2), value]));
}

/** Decode the arguments once; the number and the commit have the form `close-work-order` takes. */
function closeArguments(argv: readonly string[]): TakeoverCloseArguments | null {
  const decoded = ARGUMENTS_CODEC.decode(optionRecord(argv));
  if (!decoded.ok) {
    return null;
  }
  const { run, pr, 'merge-sha': mergeSha, yes } = decoded.value;
  const pullRequestNumber = Number(pr);
  const wellFormed = LANE_RUN_ID_PATTERN.test(run)
    && PULL_REQUEST_NUMBER_PATTERN.test(pr)
    && Number.isSafeInteger(pullRequestNumber)
    && MERGE_SHA_PATTERN.test(mergeSha);
  return wellFormed ? { run, pullRequestNumber, mergeSha, yes: yes === true } : null;
}

function printed(io: CliIo, document: object, exitCode: number): number {
  io.stdout(`${JSON.stringify(document)}\n`);
  return exitCode;
}

/**
 * `conductor takeover-close`: one JSON document; 0 when a step was done, named or nothing is left,
 * 1 for a refusal, 2 for a usage error. The last step prints the document of `close-work-order`.
 */
export async function takeoverCloseCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const parsed = closeArguments(argv);
  if (parsed === null) {
    io.stderr(`conductor takeover-close: usage: --run <runId> --pr <n> --merge-sha <40 hex> [--yes]\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr(`conductor takeover-close needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const facts = await readFacts(runtime, stateDir, parsed.run, parsed.pullRequestNumber);
  if (typeof facts === 'string') {
    return printed(io, { outcome: 'refused', reason: facts, runId: parsed.run, extraFiles: null }, 1);
  }
  const named = {
    runId: parsed.run,
    workOrderId: facts.order.id,
    runState: stateOf(facts),
    workOrderState: facts.order.state,
    extraFiles: extraFilesOf(facts),
  };
  const decision = decideTakeoverClose(facts, parsed);
  if (parsed.yes && decision.outcome === 'next-step' && decision.step === 'close-work-order') {
    return closeWorkOrderCommand([
      '--work-order-id', facts.order.id,
      '--pr', String(parsed.pullRequestNumber),
      '--merge-sha', parsed.mergeSha,
      '--bind-external',
      '--yes',
    ], io, runtime, options);
  }
  let result: StopResult = decision;
  if (parsed.yes && decision.outcome === 'next-step' && decision.step === 'record-stop') {
    const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
    result = await recordStop(runtime, stateDir, facts, nowIso);
  }
  const step = result.outcome === 'stop-recorded' ? { step: 'wait-for-the-pass' } : {};
  return printed(io, { ...result, ...step, ...named }, result.outcome === 'refused' ? 1 : 0);
}
