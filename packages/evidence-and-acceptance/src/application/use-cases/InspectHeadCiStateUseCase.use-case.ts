/**
 * InspectHeadCiStateUseCase answers the CI state of one exact head as
 * `pending | passed | failed | unknown` with a reason code, over the existing
 * forge-evidence port. Unknown is never a pass and this use case never throws:
 * an unbound forge, an invalid head, a throwing or mismatched answer, no
 * checks or a not-applicable result all read as `unknown`.
 */

import {
  REQUIRED_CONTEXTS_STATUSES,
  UNREADABLE_REQUIRED_CONTEXTS,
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
  ReadOwnData,
} from '../ports/in/InspectHeadCiStatePort.in-port.js';

export interface InspectHeadCiStateDependencies {
  readonly forgeEvidence?: ForgeEvidencePort;
  /**
   * Reads an own property of a request or answer without running a getter or a Proxy trap, and says when
   * it is an accessor. Absent, a `requiredContexts` list is never read and its presence reads as unreadable
   * (every failing check blocks); other request fields are read plainly, a throwing getter reading as absent.
   */
  readonly readOwnData?: ReadOwnData;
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

function mapReadStatus(status: ForgeCheckStatus, readOwnData: ReadOwnData | undefined): InspectHeadCiStateResult {
  const mapped = STATE_BY_CI.get(status.ciState);
  if (mapped === undefined) {
    // `unknown`, `not-applicable` and anything unrecognised are not a pass.
    return unknownResult(status.candidateHeadSha, UNREADABLE_REASON);
  }
  const nonRequired = readNonRequiredFailingChecks(status, readOwnData);
  const contextsStatus = readContextsStatus(status, readOwnData);
  return {
    candidateHeadSha: status.candidateHeadSha,
    state: mapped,
    reason: READ_REASON,
    ...(nonRequired === undefined ? {} : { nonRequiredFailingChecks: nonRequired }),
    ...(contextsStatus === undefined ? {} : { requiredContextsStatus: contextsStatus }),
  };
}

type SafeRead =
  | { readonly kind: 'data'; readonly value: unknown }
  | { readonly kind: 'absent' }
  | { readonly kind: 'accessor' };

/** One property read that never throws: a throwing getter or trap reads as an accessor, a missing key as absent. */
function safeRead(source: object, key: string, readOwnData: ReadOwnData | undefined): SafeRead {
  try {
    if (readOwnData !== undefined) {
      return readOwnData(source, key);
    }
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      return { kind: 'absent' };
    }
    return { kind: 'data', value: (source as Record<string, unknown>)[key] };
  } catch {
    return { kind: 'accessor' };
  }
}

function dataValue(read: SafeRead): unknown {
  return read.kind === 'data' ? read.value : undefined;
}

/** A dense array of non-empty strings; anything else (a hole, an accessor, a non-array) is omitted. */
function readNonRequiredFailingChecks(status: ForgeCheckStatus, readOwnData: ReadOwnData | undefined): readonly string[] | undefined {
  const field = dataValue(safeRead(status, 'nonRequiredFailingChecks', readOwnData));
  if (!Array.isArray(field)) {
    return undefined;
  }
  const names: string[] = [];
  try {
    const length = field.length;
    for (let index = 0; index < length; index += 1) {
      const entry = dataValue(safeRead(field, String(index), readOwnData));
      if (typeof entry !== 'string' || entry === '') {
        return undefined;
      }
      names.push(entry);
    }
  } catch {
    return undefined;
  }
  return names.length === 0 ? undefined : names;
}

function readContextsStatus(status: ForgeCheckStatus, readOwnData: ReadOwnData | undefined): ForgeCheckStatus['requiredContextsStatus'] {
  const value = dataValue(safeRead(status, 'requiredContextsStatus', readOwnData));
  return REQUIRED_CONTEXTS_STATUSES.some((known) => known === value)
    ? (value as ForgeCheckStatus['requiredContextsStatus'])
    : undefined;
}

/**
 * The request's `requiredContexts`: forwarded when it is an own data property. An accessor (or a read that
 * throws) is forwarded as the shared unreadable marker, which the adapter reports as `unreadable` so every
 * failing check blocks; the getter is never accepted as a value.
 */
function readRequiredContexts(
  request: object,
  readOwnData: ReadOwnData | undefined,
): { readonly forward: boolean; readonly value?: unknown } {
  if (readOwnData === undefined) {
    // No accessor check is available, so a list is never read: its presence alone fails closed.
    return Object.prototype.hasOwnProperty.call(request, 'requiredContexts')
      ? { forward: true, value: UNREADABLE_REQUIRED_CONTEXTS }
      : { forward: false };
  }
  const read = safeRead(request, 'requiredContexts', readOwnData);
  if (read.kind === 'absent') {
    return { forward: false };
  }
  return { forward: true, value: read.kind === 'data' ? read.value : UNREADABLE_REQUIRED_CONTEXTS };
}

export class InspectHeadCiStateUseCase implements InspectHeadCiStatePort {
  constructor(private readonly deps?: InspectHeadCiStateDependencies) {}

  async inspectHeadCiState(request: InspectHeadCiStateRequest): Promise<InspectHeadCiStateResult> {
    let candidateHeadSha: unknown;
    let contexts: { readonly forward: boolean; readonly value?: unknown } = { forward: false };
    let attestation: SafeRead = { kind: 'absent' };
    try {
      candidateHeadSha =
        request === null || typeof request !== 'object' ? undefined : dataValue(safeRead(request, 'candidateHeadSha', this.deps?.readOwnData));
      contexts = request === null || typeof request !== 'object' ? contexts : readRequiredContexts(request, this.deps?.readOwnData);
      attestation = request === null || typeof request !== 'object' ? attestation : safeRead(request, 'attestation', this.deps?.readOwnData);
    } catch {
      candidateHeadSha = undefined;
      attestation = { kind: 'accessor' };
    }
    if (typeof candidateHeadSha !== 'string' || !HEAD_SHA_PATTERN.test(candidateHeadSha)) {
      return unknownResult(typeof candidateHeadSha === 'string' ? candidateHeadSha : '', 'invalid-head');
    }
    // An attestation rule that cannot be read is never dropped: dropping it would loosen the answer.
    if (attestation.kind === 'accessor') {
      return unknownResult(candidateHeadSha, UNREADABLE_REASON);
    }
    const forgeEvidence = this.deps?.forgeEvidence;
    if (forgeEvidence === undefined) {
      return unknownResult(candidateHeadSha, 'not-configured');
    }
    let status: ForgeCheckStatus;
    try {
      const forgeRequest = {
        candidateHeadSha,
        ...(contexts.forward ? { requiredContexts: contexts.value } : {}),
        ...(attestation.kind === 'data' && attestation.value !== undefined ? { attestation: attestation.value } : {}),
      } as ReadForgeCheckStatusRequest;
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
    return mapReadStatus(status, this.deps?.readOwnData);
  }
}
