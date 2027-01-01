/** The `forge` command group of the CLI driver; its entries moved verbatim from the command table. */

import {
  DEFAULT_FORGE_SYNC_MINUTES,
  MAX_FORGE_SYNC_MINUTES,
  PLAN_PROJECT_ID_PATTERN,
  RunPeriodicForgeSyncUseCase,
  decidePeriodicForgeSync,
  pullRequestRefError,
  type PeriodicForgeSyncHaltState,
  type RecordForgeObservationRequest,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import {
  clearForgeSyncAttempt,
  readForgeSyncAttempt,
  readForgeSyncJournal,
  withForgeSyncJournalLock,
  writeForgeSyncAttempt,
} from '../forge-sync-journal.js';
import { str, CliUsageError } from './payload.js';
import type { CommandHandler, Payload } from './payload.js';
import { forgeThreadsHandler, strictPullRequestNumber } from './forge-threads.js';

/** The keys `forge sync` accepts; every other key of the record is refused. */
const FORGE_SYNC_KEYS: ReadonlySet<string> = new Set(['project', 'pr']);

/** The largest flag value `forge sync` accepts, in UTF-8 bytes. */
const FORGE_SYNC_MAX_VALUE_BYTES = 256;

/**
 * One flag value, decoded once: a text value of at most 256 UTF-8 bytes.
 * A bare flag, a number, a null, an array and an array-like object are all
 * refused, and the bound is checked before the value is matched, so an
 * over-long value is never parsed.
 */
function forgeSyncValue(payload: Payload, key: string): string | undefined {
  const value = payload[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new CliUsageError(`forge sync: '--${key}' must be a text value`);
  }
  if (Buffer.byteLength(value, 'utf8') > FORGE_SYNC_MAX_VALUE_BYTES) {
    throw new CliUsageError(`forge sync: '--${key}' is longer than ${FORGE_SYNC_MAX_VALUE_BYTES} bytes`);
  }
  return value;
}

/**
 * The closed record `forge sync` reads: the two keys it accepts, each decoded
 * once, and nothing else. The record is parsed text, so it can hold no
 * accessor and no trap; every later read uses the decoded value.
 */
function decodeForgeSync(payload: Payload): RecordForgeObservationRequest {
  for (const key of Object.keys(payload)) {
    if (!FORGE_SYNC_KEYS.has(key)) {
      throw new CliUsageError('forge sync was given an option it does not accept');
    }
  }
  const projectId = forgeSyncValue(payload, 'project');
  if (projectId !== undefined && !PLAN_PROJECT_ID_PATTERN.test(projectId)) {
    throw new CliUsageError("forge sync: '--project' must be a plain project id");
  }
  const pr = forgeSyncValue(payload, 'pr');
  return {
    ...(projectId === undefined ? {} : { projectId }),
    ...(pr === undefined ? {} : { pr: decodePullRequest(pr) }),
  };
}

/** `owner/repo#<number>`, checked by the rules the stored pull request references and `forge threads` use. */
function decodePullRequest(value: string): { readonly repository: string; readonly number: number } {
  const [repository = '', digits = '', ...rest] = value.split('#');
  const number = strictPullRequestNumber({ pullRequestNumber: digits });
  if (
    number === undefined ||
    rest.length > 0 ||
    !repository.includes('/') ||
    pullRequestRefError('pr', { repository, number }) !== null
  ) {
    throw new CliUsageError("forge sync: '--pr' must be owner/repo#<number>");
  }
  return { repository, number };
}

/** The keys the periodic tick accepts; project and pr are refused together with --if-due. */
const FORGE_SYNC_IF_DUE_KEYS: ReadonlySet<string> = new Set([
  'project',
  'pr',
  'ifDue',
  'intervalMinutes',
]);

const FORGE_SYNC_INTERVAL_PATTERN = /^[0-9]{1,4}$/;

/** Decode the periodic tick's closed payload: a bare --if-due and an optional bounded interval. */
export function decodeForgeSyncIfDue(payload: Payload): { readonly intervalMinutes: number } {
  for (const key of Object.keys(payload)) {
    if (!FORGE_SYNC_IF_DUE_KEYS.has(key)) {
      throw new CliUsageError('forge sync was given an option it does not accept');
    }
  }
  if (Object.hasOwn(payload, 'project') || Object.hasOwn(payload, 'pr')) {
    throw new CliUsageError("forge sync: '--if-due' is not accepted with '--project' or '--pr'");
  }
  if (payload['ifDue'] !== true) {
    throw new CliUsageError("forge sync: '--if-due' must be a bare flag");
  }
  const rawInterval = payload['intervalMinutes'];
  if (rawInterval === undefined) {
    return { intervalMinutes: DEFAULT_FORGE_SYNC_MINUTES };
  }
  const invalid = new CliUsageError(
    `forge sync: '--interval-minutes' must be a decimal from 1 to ${MAX_FORGE_SYNC_MINUTES}`,
  );
  if (typeof rawInterval !== 'string' || !FORGE_SYNC_INTERVAL_PATTERN.test(rawInterval)) {
    throw invalid;
  }
  const intervalMinutes = Number(rawInterval);
  if (intervalMinutes < 1 || intervalMinutes > MAX_FORGE_SYNC_MINUTES) {
    throw invalid;
  }
  return { intervalMinutes };
}

async function readSyncHaltState(runtime: FleetCliRuntime): Promise<PeriodicForgeSyncHaltState> {
  try {
    const state = await runtime.conductor.halt.read();
    if (state.state === 'clear' || state.state === 'halted') {
      return state.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface ForgeSyncIfDueOptions {
  readonly stateDir?: string;
  readonly nowIso?: string;
}

/**
 * One tick of the periodic forge sync behind `forge sync --if-due`: reads the
 * forge only when the journal says the interval elapsed and the conductor is
 * clear, and holds the journal lock from before that read until the journal
 * write, so two concurrent ticks cannot both read the forge. The attempt is
 * recorded beside the journal before the forge is read, so a journal write
 * that fails, or a process that dies mid-read, still leaves a durable trace
 * of the attempt: the next invocation is a new process, and it skips the
 * interval instead of reading the forge again. A missing state directory or
 * forge recorder is a typed refusal, an unreadable journal is refused by the
 * use case without reading the forge, and a journal lock that cannot be
 * acquired is refused the same way before anything is read.
 */
export async function forgeSyncIfDue(
  payload: Payload,
  runtime: FleetCliRuntime,
  options: ForgeSyncIfDueOptions = {},
): Promise<unknown> {
  const request = decodeForgeSyncIfDue(payload);
  const { stateDir } = options;
  if (stateDir === undefined) {
    return { outcome: 'refused', reason: 'state-dir-missing' };
  }
  const recorder = runtime.execution.recordForgeObservation;
  if (recorder === undefined) {
    return { outcome: 'unavailable', reason: 'forge-sync-not-configured' };
  }
  const nowIso = (): string => options.nowIso ?? new Date().toISOString();
  // Only a failure before the work started (the lock could not be acquired,
  // so nothing was read) answers `journal-unreadable`; an error thrown once
  // the work has begun is rethrown unchanged, never reported as a lock failure.
  let workStarted = false;
  try {
    return await withForgeSyncJournalLock(stateDir, async (writeLocked) => {
      workStarted = true;
      const useCase = new RunPeriodicForgeSyncUseCase({
        forgeSync: {
          recordForgeObservation: async (observation) => {
            // The attempt is recorded before the forge is read, so a journal
            // write that fails later, or a process that dies here, still
            // leaves a durable trace of the attempt. A record that cannot be
            // written stops the tick before the forge is read.
            await writeForgeSyncAttempt(stateDir, nowIso());
            return await recorder.recordForgeObservation(observation);
          },
        },
        readHaltState: async () => await readSyncHaltState(runtime),
        readLastRunAtIso: async () => {
          const journalAtIso = (await readForgeSyncJournal(stateDir))?.atIso ?? null;
          // The attempt stands in for the journal while the journal does not
          // hold that run: when the attempt alone says the interval has not
          // elapsed, it is the time that decides the schedule.
          const attemptAtIso = await readForgeSyncAttempt(stateDir);
          if (
            attemptAtIso !== null &&
            decidePeriodicForgeSync({
              haltState: 'clear',
              nowIso: nowIso(),
              lastRunAtIso: attemptAtIso,
              intervalMinutes: request.intervalMinutes,
            }).action === 'skip'
          ) {
            return attemptAtIso;
          }
          return journalAtIso;
        },
        recordSyncJournal: async (entry) => {
          await writeLocked(entry, { nowIso: nowIso() });
          // The journal holds the run now, so the attempt record has done its
          // work; a record that stays behind says the same time as the
          // journal, so the next tick skips for the same reason.
          await clearForgeSyncAttempt(stateDir).catch(() => undefined);
        },
        nowIso,
      });
      return await useCase.execute({ intervalMinutes: request.intervalMinutes });
    });
  } catch (error: unknown) {
    if (!workStarted) {
      return { outcome: 'refused', reason: 'journal-unreadable' };
    }
    throw error;
  }
}

export const forgeCommands: Readonly<Record<string, CommandHandler>> = {
    execute: async (p, rt) => {
      const kind = str(p, 'kind');
      if (kind !== 'push-and-open-pr' && kind !== 'merge-pr' && kind !== 'push-to-pr') {
        throw new CliUsageError(
          "forge kind must be 'push-and-open-pr' or 'merge-pr', or 'push-to-pr' for an existing pull request",
        );
      }
      const pullRequestNumber = strictPullRequestNumber(p);
      const attemptId = str(p, 'attemptId');
      const attempt = await rt.execution.attemptRepository.findAttemptById(attemptId);
      return rt.execution.executeAuthorizedForgeAction.executeAuthorizedForgeAction({
        actionId: str(p, 'actionId') || `forge-${attemptId}`,
        attemptId,
        workOrderId: str(p, 'workOrderId') || attempt?.workOrderId || '',
        kind,
        expectedHeadSha: str(p, 'expectedHeadSha') || attempt?.artifacts?.headCommit || '',
        authorizationGrantId: str(p, 'authorizationGrantId'),
        // A merge names its pull request unless the attempt's journal already
        // holds the typed reference from the action that opened it (WB5b).
        ...(pullRequestNumber !== undefined ? { pullRequestNumber } : {}),
      });
    },
    threads: forgeThreadsHandler,
    /**
     * Reads the forge once for the project or pull request the operator named, or for every active
     * project, and records what it saw. A runtime without a forge has no recorder and says so.
     */
    sync: async (p, rt) => {
      const request = decodeForgeSync(p);
      const recorder = rt.execution.recordForgeObservation;
      if (recorder === undefined) {
        return { outcome: 'unavailable', reason: 'forge-sync-not-configured' };
      }
      return recorder.recordForgeObservation(request);
    },
};
