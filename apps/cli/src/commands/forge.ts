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
  readForgeSyncJournal,
  withForgeSyncJournalLock,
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
 * The time of a tick's own forge read when its journal write failed, per state
 * directory. The use case remembers its attempt for its own lifetime; a later
 * invocation builds a fresh use case, so the attempt is kept here until a tick
 * writes its journal.
 */
const rememberedForgeSyncAttempts = new Map<string, string>();

/**
 * One tick of the periodic forge sync behind `forge sync --if-due`: reads the
 * forge only when the journal says the interval elapsed and the conductor is
 * clear, and holds the journal lock from before that read until the journal
 * write, so two concurrent ticks cannot both read the forge. A missing state
 * directory or forge recorder is a typed refusal, an unreadable journal is
 * refused by the use case without reading the forge, and a journal lock that
 * cannot be acquired is refused the same way before anything is read.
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
        forgeSync: recorder,
        readHaltState: async () => await readSyncHaltState(runtime),
        readLastRunAtIso: async () => {
          const journalAtIso = (await readForgeSyncJournal(stateDir))?.atIso ?? null;
          const rememberedAtIso = rememberedForgeSyncAttempts.get(stateDir);
          if (
            rememberedAtIso !== undefined &&
            decidePeriodicForgeSync({
              haltState: 'clear',
              nowIso: nowIso(),
              lastRunAtIso: rememberedAtIso,
              intervalMinutes: request.intervalMinutes,
            }).action === 'skip'
          ) {
            return rememberedAtIso;
          }
          return journalAtIso;
        },
        recordSyncJournal: async (entry) => {
          try {
            await writeLocked(entry, { nowIso: nowIso() });
            rememberedForgeSyncAttempts.delete(stateDir);
          } catch (error: unknown) {
            rememberedForgeSyncAttempts.set(stateDir, entry.atIso);
            throw error;
          }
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
