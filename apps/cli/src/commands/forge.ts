/** The `forge` command group of the CLI driver; its entries moved verbatim from the command table. */

import { str, CliUsageError } from './payload.js';
import type { CommandHandler, Payload } from './payload.js';
import { forgeThreadsHandler, strictPullRequestNumber } from './forge-threads.js';

/** The keys `forge sync` accepts; every other key of the record is refused. */
const FORGE_SYNC_KEYS: ReadonlySet<string> = new Set(['project', 'pr']);

/** The largest flag value `forge sync` accepts, in UTF-8 bytes. */
const FORGE_SYNC_MAX_VALUE_BYTES = 256;

/** `owner/repo#<number>`: the one pull request a sync reads. */
const FORGE_SYNC_PR_PATTERN = /^([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8})$/;

/** A project id: the same plain shape the lane plans and the profiles use. */
const FORGE_SYNC_PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The one observation request `forge sync` makes; every field is already decoded. */
interface ForgeSyncRequest {
  readonly projectId: string | undefined;
  readonly repository: string | undefined;
  readonly pullRequestNumber: number | undefined;
}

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
function decodeForgeSync(payload: Payload): ForgeSyncRequest {
  for (const key of Object.keys(payload)) {
    if (!FORGE_SYNC_KEYS.has(key)) {
      throw new CliUsageError('forge sync was given an option it does not accept');
    }
  }
  const projectId = forgeSyncValue(payload, 'project');
  if (projectId !== undefined && !FORGE_SYNC_PROJECT_PATTERN.test(projectId)) {
    throw new CliUsageError("forge sync: '--project' must be a plain project id");
  }
  const pr = forgeSyncValue(payload, 'pr');
  if (pr === undefined) {
    if (projectId === undefined) {
      throw new CliUsageError("forge sync needs '--project' or '--pr'");
    }
    return { projectId, repository: undefined, pullRequestNumber: undefined };
  }
  const match = FORGE_SYNC_PR_PATTERN.exec(pr);
  if (match === null) {
    throw new CliUsageError("forge sync: '--pr' must be owner/repo#<number>");
  }
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new CliUsageError("forge sync: '--pr' must be owner/repo#<number>");
  }
  return {
    projectId,
    repository: `${match[1] as string}/${match[2] as string}`,
    pullRequestNumber: number,
  };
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
     * Records one forge observation: the forge is read once for the project or
     * the pull request the operator named, and the observation is stored. A
     * runtime without a forge has no recorder, and the command says so.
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
