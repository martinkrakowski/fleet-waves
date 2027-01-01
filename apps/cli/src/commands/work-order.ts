/** The `work-order` command group of the CLI driver; its entries moved verbatim from the command table. */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import {
  CLOSE_WORK_ORDER_STATES,
  WORK_ORDER_RISKS,
  parseBaseBranch,
  resolveWorkOrderRisk,
  startBriefRefusal,
  type PrepareBriefPackageRequest,
} from '@fleet/work-execution';
import { CliUsageError, str, optStr, optNum, strArr, enumOf } from './payload.js';
import type {
  CommandHandler,
  Payload,
} from './payload.js';
import type { FleetCliRuntime } from '../composition.js';

const MAX_BRIEF_FILE_BYTES = 65_536;

const MAX_BRIEF_REQUEST_BYTES = 262_144;

function readBriefFile(path: string): string {
  const text = readBoundedFile(path, MAX_BRIEF_FILE_BYTES);
  if (text === null) {
    throw new CliUsageError('work-order size --brief must be a readable regular file of at most 64 KiB');
  }
  return text;
}

/**
 * The reason a start would refuse the brief request a registration names with `--brief-request`, or null. A project
 * without an active profile answers null: the registration refuses that itself.
 */
async function briefRequestRefusal(payload: Payload, rt: FleetCliRuntime): Promise<string | null> {
  const path = payload.briefRequest;
  if (typeof path !== 'string' || path.trim() === '') {
    throw new CliUsageError('work-order register --brief-request needs a file');
  }
  let brief: unknown;
  try {
    brief = JSON.parse(readBoundedFile(path, MAX_BRIEF_REQUEST_BYTES) ?? '');
  } catch {
    brief = null;
  }
  if (typeof brief !== 'object' || brief === null || Array.isArray(brief)) {
    throw new CliUsageError('work-order register --brief-request must be a readable JSON object file of at most 256 KiB');
  }
  const request = brief as PrepareBriefPackageRequest;
  if (request.workOrderId !== str(payload, 'workOrderId') || request.projectId !== str(payload, 'projectId')) {
    throw new CliUsageError('work-order register --brief-request names another work order or project');
  }
  const profile = await rt.conductor.profileRead.readProjectProfile(request.projectId);
  return profile === null || profile.status === 'retired' ? null : startBriefRefusal(request, profile);
}

/** Opened once and read to one byte past the limit, so a file that grows meanwhile is refused, not read whole. */
function readBoundedFile(path: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (fstatSync(fd).isFile()) {
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) {
        read = readSync(fd, bytes, length, bytes.length - length, null);
      }
      if (length <= maxBytes) {
        return bytes.toString('utf8', 0, length);
      }
    }
  } catch {
    // Reported by the caller, without the system's text.
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
  return null;
}

/** Only the numbers or their exact text: a bare flag parses as `true` and must not read as Tier 1. */
function sizeTier(payload: Payload): 1 | 2 {
  const tier = payload.tier;
  if (tier === 1 || tier === '1') {
    return 1;
  }
  if (tier === 2 || tier === '2') {
    return 2;
  }
  throw new CliUsageError('work-order size --tier must be 1 or 2');
}

function positiveInteger(payload: Payload, key: string, flag: string): number | undefined {
  if (!Object.hasOwn(payload, key)) {
    return undefined;
  }
  const value = optNum(payload, key);
  if (value === undefined || !Number.isSafeInteger(value) || value < 1) {
    throw new CliUsageError(`work-order size ${flag} needs a positive whole number`);
  }
  return value;
}

const SIZE_KEYS: ReadonlySet<string> = new Set(['tier', 'model', 'ownedPaths', 'changedLines', 'brief', 'readTokens']);

/** The number of owned paths: a comma-separated text, or a JSON array of texts. */
function sizeOwnedFiles(payload: Payload): number {
  if (!Object.hasOwn(payload, 'ownedPaths')) {
    return 0;
  }
  const value = payload.ownedPaths;
  const entries: readonly unknown[] = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  if (entries.length === 0 || entries.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new CliUsageError('work-order size --owned-paths needs one or more paths, separated by commas');
  }
  return entries.length;
}

/** A given text flag must carry a value: a bare flag parses as `true`. */
function sizeText(payload: Payload, key: string, flag: string): string | undefined {
  const value = payload[key];
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
    throw new CliUsageError(`work-order size ${flag} needs a value`);
  }
  return value;
}

export const workOrderCommands: Readonly<Record<string, CommandHandler>> = {
    register: async (p, rt) => {
      // A given --supersedes-work-order-id must carry a value: a bare flag parses as `true`
      // and an empty value would name nothing to supersede, so both are usage errors.
      if (
        Object.hasOwn(p, 'supersedesWorkOrderId') &&
        (typeof p.supersedesWorkOrderId !== 'string' || p.supersedesWorkOrderId.trim() === '')
      ) {
        throw new CliUsageError('work-order register --supersedes-work-order-id needs a work order id');
      }
      // A given --base-branch must carry a value the same way; a bad string
      // (an unparsable branch name) is the use case's refusal, not a usage error.
      if (
        Object.hasOwn(p, 'baseBranch') &&
        (typeof p.baseBranch !== 'string' || p.baseBranch.trim() === '')
      ) {
        throw new CliUsageError('work-order register --base-branch needs a branch');
      }
      // A given --pull-request-title must carry a value the same way; a bad string
      // (over-long, secret-shaped or padded) is the use case's refusal, not a usage error.
      if (
        Object.hasOwn(p, 'pullRequestTitle') &&
        (typeof p.pullRequestTitle !== 'string' || p.pullRequestTitle.trim() === '')
      ) {
        throw new CliUsageError('work-order register --pull-request-title needs a title');
      }
      // A given --brief-request-ref or --intent-id must carry a value the same way.
      if (
        Object.hasOwn(p, 'briefRequestRef') &&
        (typeof p.briefRequestRef !== 'string' || p.briefRequestRef.trim() === '')
      ) {
        throw new CliUsageError('work-order register --brief-request-ref needs a brief request reference');
      }
      if (Object.hasOwn(p, 'depends') && (typeof p.depends !== 'string' || p.depends.trim() === '')) {
        throw new CliUsageError('work-order register --depends needs a DEPENDS value');
      }
      if (Object.hasOwn(p, 'intentId') && (typeof p.intentId !== 'string' || p.intentId.trim() === '')) {
        throw new CliUsageError('work-order register --intent-id needs an intent id');
      }
      // A given --split-waiver must carry a reason; a bad string (over-long,
      // secret-shaped or padded) is the use case's refusal, not a usage error.
      if (
        Object.hasOwn(p, 'splitWaiver') &&
        (typeof p.splitWaiver !== 'string' || p.splitWaiver.trim() === '')
      ) {
        throw new CliUsageError('work-order register --split-waiver needs a reason');
      }
      // A flag, not a value: anything but a boolean is a usage error.
      if (Object.hasOwn(p, 'retirePredecessor') && typeof p.retirePredecessor !== 'boolean') {
        throw new CliUsageError('work-order register --retire-predecessor takes no value');
      }
      const pullRequestTitle =
        Object.hasOwn(p, 'pullRequestTitle') && typeof p.pullRequestTitle === 'string'
          ? p.pullRequestTitle
          : undefined;
      // A brief the start would refuse is refused here, before the order takes its paths or is held.
      if (Object.hasOwn(p, 'briefRequest')) {
        const reason = await briefRequestRefusal(p, rt);
        if (reason !== null) {
          return { outcome: 'refused' as const, reason };
        }
      }
      return rt.execution.registerWorkOrder.registerWorkOrder({
        ...(p.retirePredecessor === true ? { retirePredecessor: true } : {}),
        workOrderId: str(p, 'workOrderId'),
        projectId: str(p, 'projectId'),
        taskId: str(p, 'taskId'),
        laneId: str(p, 'laneId'),
        repository: str(p, 'repository'),
        baseCommit: str(p, 'baseCommit'),
        ownedPaths: strArr(p, 'ownedPaths'),
        policyRevision: str(p, 'policyRevision'),
        prerequisiteWorkOrderIds: strArr(p, 'prerequisiteWorkOrderIds'),
        depends: optStr(p, 'depends'),
        baseBranch: optStr(p, 'baseBranch'),
        risk:
          p.risk === undefined
            ? undefined
            : enumOf(p, 'risk', WORK_ORDER_RISKS, 'work-order register --risk'),
        supersedesWorkOrderId: optStr(p, 'supersedesWorkOrderId'),
        briefRequestRef: optStr(p, 'briefRequestRef'),
        intentId: optStr(p, 'intentId'),
        pullRequestTitle,
        splitWaiver: optStr(p, 'splitWaiver'),
        nowIso: optStr(p, 'nowIso'),
      });
    },
    size: async (p, rt) => {
      for (const key of Object.keys(p)) {
        if (!SIZE_KEYS.has(key)) {
          throw new CliUsageError(`Unknown option for work-order size: ${key}.`);
        }
      }
      const tier = sizeTier(p);
      const model = sizeText(p, 'model', '--model')?.trim();
      const brief = sizeText(p, 'brief', '--brief');
      const changedLines = positiveInteger(p, 'changedLines', '--changed-lines');
      const readTokens = positiveInteger(p, 'readTokens', '--read-tokens');
      return rt.execution.recommendUnitSize.recommendUnitSize({
        tier,
        ownedFiles: sizeOwnedFiles(p),
        ...(model === undefined ? {} : { model }),
        ...(brief === undefined ? {} : { briefMarkdown: readBriefFile(brief) }),
        ...(changedLines === undefined ? {} : { changedLines }),
        ...(readTokens === undefined ? {} : { readTokens }),
      });
    },
    held: async (p, rt) => {
      if (Object.hasOwn(p, 'projectId')) {
        throw new CliUsageError('work-order held does not accept --project-id');
      }
      if (Object.hasOwn(p, 'nowIso') && (typeof p.nowIso !== 'string' || p.nowIso.trim() === '')) {
        throw new CliUsageError('work-order held --now-iso needs an ISO timestamp');
      }
      return rt.execution.listHeldWorkOrders.listHeldWorkOrders({
        nowIso: optStr(p, 'nowIso'),
      });
    },
    'drop-held': async (p, rt) => {
      // A bare `--work-order-id` parses as `true`: a missing id, not the id "true".
      if (typeof p.workOrderId !== 'string' || p.workOrderId.trim() === '') {
        throw new CliUsageError('work-order drop-held requires --work-order-id');
      }
      if (p.yes !== true) {
        throw new CliUsageError(
          'work-order drop-held needs --yes: it withdraws one held registration, so the conductor will not register it later; it changes no registered work order, run, branch or pull request, and cannot be undone. A release pass already under way can still register or hold the work order again: check "fleet-v2 work-order inspect" and "work-order held" afterwards.',
        );
      }
      return rt.execution.dropHeldWorkOrder.dropHeldWorkOrder({ workOrderId: p.workOrderId });
    },
    inspect: async (p, rt) =>
      rt.execution.inspectWorkOrder.inspectWorkOrder({ workOrderId: str(p, 'workOrderId') }),
    close: async (p, rt) => {
      // A bare `--work-order-id` followed by another flag parses as `true`; that is a missing id, not the id "true".
      if (typeof p.workOrderId !== 'string' || p.workOrderId.trim() === '') {
        throw new CliUsageError('work-order close requires --work-order-id');
      }
      const workOrderId = str(p, 'workOrderId');
      if (workOrderId.trim() === '') {
        throw new CliUsageError('work-order close requires --work-order-id');
      }
      const state = enumOf(p, 'state', CLOSE_WORK_ORDER_STATES, 'work-order close --state');
      // A pull-request reference closes a hand-merged work order: both flags, `merged` only.
      const hasPr = Object.hasOwn(p, 'pr');
      const hasSha = Object.hasOwn(p, 'mergeSha');
      let pullRequest: { readonly pullRequestNumber: number; readonly mergeCommitSha: string } | undefined;
      if (hasPr || hasSha) {
        const number = optNum(p, 'pr');
        const sha = optStr(p, 'mergeSha');
        if (!hasPr || !hasSha || number === undefined || !Number.isSafeInteger(number) || number <= 0 || sha === undefined) {
          throw new CliUsageError('work-order close --pr needs a pull request number and --merge-sha the merge commit sha, together');
        }
        if (state !== 'merged') {
          throw new CliUsageError('work-order close --pr and --merge-sha apply to --state merged only');
        }
        pullRequest = { pullRequestNumber: number, mergeCommitSha: sha };
      }
      if (p.yes !== true) {
        throw new CliUsageError(
          `work-order close needs --yes: it marks the work order ${state} and releases its owned paths to new work orders; --state merged needs a run that ended merged, or --pr and --merge-sha naming a merged pull request the forge confirms (that form refuses here: use "fleet-v2 conductor close-work-order", the one command that also closes the work order's parked runs, under the driver lease); it changes no branch or pull request, and cannot be undone.`,
        );
      }
      return rt.execution.closeWorkOrder.closeWorkOrder({ workOrderId, state, ...pullRequest });
    },
    stale: async (p, rt) => {
      // A given --project-id must carry a value: a bare flag parses as `true` and an empty value would widen the
      // listing to every project, so both are usage errors rather than a silent fleet-wide answer.
      if (Object.hasOwn(p, 'projectId') && (typeof p.projectId !== 'string' || p.projectId.trim() === '')) {
        throw new CliUsageError('work-order stale --project-id needs a project id');
      }
      return rt.execution.listStaleWorkOrders.listStaleWorkOrders({
        projectId: optStr(p, 'projectId'),
      });
    },
    rerun: async (p, rt) => {
      // Usage checks, in order, before any read. A bare flag parses as `true`, so it is a missing value.
      if (typeof p.from !== 'string' || p.from.trim() === '') {
        throw new CliUsageError('work-order rerun --from needs the stopped work order id');
      }
      if (typeof p.workOrderId !== 'string' || p.workOrderId.trim() === '') {
        throw new CliUsageError('work-order rerun --work-order-id needs the new work order id');
      }
      // An explicit --base-commit must be a full sha; a base commit copied from the source is not
      // re-validated, because registration accepts any. That asymmetry is intentional.
      if (Object.hasOwn(p, 'baseCommit') && (typeof p.baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(p.baseCommit))) {
        throw new CliUsageError('work-order rerun --base-commit needs a full commit sha (40 hex characters)');
      }
      // A given --split-waiver must carry a reason: a rerun of an oversized brief needs the
      // waiver again, because the waiver is not kept on the work order record.
      if (
        Object.hasOwn(p, 'splitWaiver') &&
        (typeof p.splitWaiver !== 'string' || p.splitWaiver.trim() === '')
      ) {
        throw new CliUsageError('work-order rerun --split-waiver needs a reason');
      }
      const from = str(p, 'from');
      const newId = str(p, 'workOrderId');
      if (p.yes !== true) {
        throw new CliUsageError(
          `work-order rerun needs --yes: it registers ${newId} as a new work order copying ${from}'s project, task, lane, repository, owned paths, policy revision, risk and base branch, superseding ${from}; it starts no run, changes nothing on ${from}, and the brief is frozen again by conductor start.`,
        );
      }
      const inspected = await rt.execution.inspectWorkOrder.inspectWorkOrder({ workOrderId: from });
      if (inspected.outcome !== 'found') {
        return inspected;
      }
      const source = inspected.workOrder;
      if (source.state !== 'stopped') {
        return { outcome: 'refused' as const, reason: 'source-not-stopped', workOrderId: from, state: source.state };
      }
      // A tampered on-disk title (a present key with a non-string value) is
      // refused before registering; a valid or absent title copies through.
      if (Object.hasOwn(source, 'pullRequestTitle') && typeof source.pullRequestTitle !== 'string') {
        return { outcome: 'refused', reason: 'invalid-pull-request-title' };
      }
      // A stored base branch is copied through only when it is `main` or
      // `chain/<name>`. A present value that is anything else (for example
      // `staging`, a wrong primitive or an accessor, which is never invoked) is
      // refused and nothing is registered. A throwing own-descriptor trap is
      // that same typed refusal, not a generic error. An absent, inherited or
      // `undefined` base means `main` and is passed explicitly, so registration
      // does not apply the active profile's default. Cost: one own-descriptor
      // read (caught) and a bounded match.
      const unsupportedStoredBase = {
        outcome: 'refused' as const,
        reason: 'unsupported-base-branch' as const,
        message: 'work-order rerun refused: stored baseBranch must be main or chain/<lowercase-dashes>',
      };
      let baseDescriptor: PropertyDescriptor | undefined;
      try {
        baseDescriptor = Object.getOwnPropertyDescriptor(source, 'baseBranch');
      } catch {
        return unsupportedStoredBase;
      }
      const baseIsAccessor = baseDescriptor !== undefined && !('value' in baseDescriptor);
      const hasStoredBase =
        baseDescriptor !== undefined && (baseIsAccessor || baseDescriptor.value !== undefined);
      const parsedBase =
        hasStoredBase && !baseIsAccessor ? parseBaseBranch(baseDescriptor?.value) : undefined;
      if (hasStoredBase && parsedBase === undefined) {
        return unsupportedStoredBase;
      }
      return rt.execution.registerWorkOrder.registerWorkOrder({
        workOrderId: newId,
        projectId: source.projectId,
        taskId: source.taskId,
        laneId: source.laneId,
        repository: source.repository,
        ownedPaths: source.ownedPaths,
        policyRevision: source.policyRevision,
        risk: resolveWorkOrderRisk(source),
        baseBranch: parsedBase ?? 'main',
        baseCommit: p.baseCommit !== undefined ? String(p.baseCommit) : source.baseCommit,
        prerequisiteWorkOrderIds: [],
        supersedesWorkOrderId: from,
        ...(typeof source.pullRequestTitle === 'string' ? { pullRequestTitle: source.pullRequestTitle } : {}),
        splitWaiver: optStr(p, 'splitWaiver'),
        nowIso: optStr(p, 'nowIso'),
      });
    },
};
