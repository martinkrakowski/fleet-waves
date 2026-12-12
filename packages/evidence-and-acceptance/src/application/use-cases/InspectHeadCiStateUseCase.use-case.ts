/**
 * InspectHeadCiStateUseCase answers the CI state of one exact head as
 * `pending | passed | failed | unknown` with a reason code, over the existing
 * forge-evidence port. Unknown is never a pass and this use case never throws:
 * an unbound forge, an invalid head, a throwing or mismatched answer, no
 * checks or a not-applicable result all read as `unknown`.
 */

import {
  REQUIRED_CONTEXTS_STATUSES,
  type ForgeEvidencePort,
  type ForgeCheckStatus,
  type ReadForgeCheckStatusRequest,
} from '../ports/out/ForgeEvidencePort.out-port.js';
import type {
  HeadCiReason,
  HeadCiState,
  InspectHeadCiStatePort,
  InspectHeadCiStateRequest,
  InspectHeadCiStateResult,
} from '../ports/in/InspectHeadCiStatePort.in-port.js';

export interface InspectHeadCiStateDependencies {
  readonly forgeEvidence?: ForgeEvidencePort;
}

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

const STATE_BY_CI: ReadonlyMap<string, HeadCiState> = new Map([
  ['pass', 'passed'],
  ['fail', 'failed'],
  ['pending', 'pending'],
]);

const READ_REASON: HeadCiReason = 'read';
const UNREADABLE_REASON: HeadCiReason = 'unreadable';
const HEAD_MOVED_REASON: HeadCiReason = 'head-moved';

function unknownResult(candidateHeadSha: string, reason: HeadCiReason): InspectHeadCiStateResult {
  return { candidateHeadSha, state: 'unknown', reason };
}

function mapReadStatus(status: ForgeCheckStatus): InspectHeadCiStateResult {
  const mapped = STATE_BY_CI.get(status.ciState);
  if (mapped === undefined) {
    // `unknown`, `not-applicable` and anything unrecognised are not a pass.
    return unknownResult(status.candidateHeadSha, UNREADABLE_REASON);
  }
  const nonRequired = readNonRequiredFailingChecks(status);
  const contextsStatus = readContextsStatus(status);
  return {
    candidateHeadSha: status.candidateHeadSha,
    state: mapped,
    reason: READ_REASON,
    ...(nonRequired === undefined ? {} : { nonRequiredFailingChecks: nonRequired }),
    ...(contextsStatus === undefined ? {} : { requiredContextsStatus: contextsStatus }),
  };
}

function ownValue(source: object, key: string): { readonly present: boolean; readonly value?: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      return { present: false };
    }
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

/** A dense array of non-empty strings, read through own data descriptors; anything else is omitted. */
function readNonRequiredFailingChecks(status: ForgeCheckStatus): readonly string[] | undefined {
  const field = ownValue(status, 'nonRequiredFailingChecks');
  if (!field.present || !Array.isArray(field.value)) {
    return undefined;
  }
  const names: string[] = [];
  try {
    const length = field.value.length;
    for (let index = 0; index < length; index += 1) {
      const entry = ownValue(field.value, String(index));
      if (!entry.present || typeof entry.value !== 'string' || entry.value === '') {
        return undefined;
      }
      names.push(entry.value);
    }
  } catch {
    return undefined;
  }
  return names.length === 0 ? undefined : names;
}

function readContextsStatus(status: ForgeCheckStatus): ForgeCheckStatus['requiredContextsStatus'] {
  const field = ownValue(status, 'requiredContextsStatus');
  return field.present && REQUIRED_CONTEXTS_STATUSES.some((known) => known === field.value)
    ? (field.value as ForgeCheckStatus['requiredContextsStatus'])
    : undefined;
}

/**
 * The request's `requiredContexts` when present as an own data property. A throwing getter is
 * `unreadable` (forwarded as a marker the adapter treats as unreadable, so every failing check blocks).
 */
function readRequiredContexts(request: object): { readonly forward: boolean; readonly value?: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(request, 'requiredContexts');
    if (descriptor === undefined) {
      return { forward: false };
    }
    return 'value' in descriptor ? { forward: true, value: descriptor.value } : { forward: true, value: UNREADABLE_CONTEXTS };
  } catch {
    return { forward: true, value: UNREADABLE_CONTEXTS };
  }
}

/** Never a valid list: a Proxy-free sentinel object the adapter refuses as `malformed`. */
const UNREADABLE_CONTEXTS: unknown = Object.freeze({ unreadable: true });

export class InspectHeadCiStateUseCase implements InspectHeadCiStatePort {
  constructor(private readonly deps?: InspectHeadCiStateDependencies) {}

  async inspectHeadCiState(request: InspectHeadCiStateRequest): Promise<InspectHeadCiStateResult> {
    let candidateHeadSha: unknown;
    let contexts: { readonly forward: boolean; readonly value?: unknown } = { forward: false };
    try {
      candidateHeadSha =
        request === null || typeof request !== 'object' ? undefined : ownValue(request, 'candidateHeadSha').value;
      contexts = request === null || typeof request !== 'object' ? contexts : readRequiredContexts(request);
    } catch {
      candidateHeadSha = undefined;
    }
    if (typeof candidateHeadSha !== 'string' || !HEAD_SHA_PATTERN.test(candidateHeadSha)) {
      return unknownResult(typeof candidateHeadSha === 'string' ? candidateHeadSha : '', 'invalid-head');
    }
    const forgeEvidence = this.deps?.forgeEvidence;
    if (forgeEvidence === undefined) {
      return unknownResult(candidateHeadSha, 'not-configured');
    }
    let status: ForgeCheckStatus;
    try {
      const forgeRequest = (
        contexts.forward
          ? { candidateHeadSha, requiredContexts: contexts.value }
          : { candidateHeadSha }
      ) as ReadForgeCheckStatusRequest;
      status = await forgeEvidence.readForgeCheckStatus(forgeRequest);
    } catch {
      return unknownResult(candidateHeadSha, UNREADABLE_REASON);
    }
    // The evidence must be shown to be for the asked head; an answer read for
    // another head (wrong-head race) is unreadable, never a pass.
    if (status.candidateHeadSha !== candidateHeadSha) {
      return unknownResult(candidateHeadSha, UNREADABLE_REASON);
    }
    // The head the adapter observed after reading the checks must be exactly
    // the asked head; an unreadable observation is unreadable, and a moved
    // head is a head-moved race, never a pass.
    if (status.observedHeadSha === null) {
      return unknownResult(candidateHeadSha, UNREADABLE_REASON);
    }
    if (status.observedHeadSha !== candidateHeadSha) {
      return unknownResult(candidateHeadSha, HEAD_MOVED_REASON);
    }
    return mapReadStatus(status);
  }
}
