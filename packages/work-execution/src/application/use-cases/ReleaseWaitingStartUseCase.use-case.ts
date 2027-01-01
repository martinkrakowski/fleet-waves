/**
 * Releases one unit as a waiting start: checks the brief request against its work order, asks brief admission, and
 * records the start with a frozen copy of the request. It starts nothing. A refusal writes no waiting start and it
 * echoes no input text.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
import type { WorkOrderRecord } from '../../domain/execution-records.js';
import type { AdmitBriefRequest, AdmitBriefResult } from '../ports/in/AdmitBriefPort.in-port.js';
import type {
  WaitingStartRecord,
  WaitingStartReleaseResult,
  WaitingStartStorePort,
} from '../ports/out/WaitingStartStorePort.out-port.js';

export interface ReleaseWaitingStartInput {
  /** The parsed brief request; read as untrusted data. */
  readonly request: unknown;
  readonly tier: 1 | 2;
  readonly notes: string;
  readonly repositoryPath: string;
  readonly batchIds: readonly string[];
  readonly holdCode: string | null;
}

export type ReadBriefFileResult =
  | { readonly outcome: 'ok'; readonly text: string }
  | { readonly outcome: 'refused'; readonly reason: 'file-is-link' | 'invalid-request' | 'brief-missing' };

export interface ReleaseWaitingStartDependencies {
  readonly store: Pick<WaitingStartStorePort, 'release'>;
  readonly isProxy: IsProxy;
  readonly findWorkOrder: (workOrderId: string) => Promise<WorkOrderRecord | null>;
  readonly admit: (request: AdmitBriefRequest) => Promise<AdmitBriefResult>;
  /** Reads the file a request names as its hand written brief, bounded. */
  readonly readBriefFile: (path: string) => Promise<ReadBriefFileResult>;
  readonly newUlid: () => string;
  readonly nowIso: () => string;
  /** The sha256 hex of a string's UTF-8 bytes. */
  readonly sha256: (text: string) => string;
}

type StoredOutcome = 'released' | 'replaced' | 'hold-cleared' | 'unchanged';

export type ReleaseWaitingStartRefusal =
  | Exclude<WaitingStartReleaseResult['outcome'], StoredOutcome | 'unreadable' | 'unavailable'>
  | 'file-is-link'
  | 'invalid-request'
  | 'brief-missing'
  | 'brief-path-not-absolute'
  | 'work-order-mismatch'
  | 'base-commit-mismatch'
  | 'prerequisite-missing'
  | 'brief-not-ready'
  | 'store-unavailable';

export type ReleaseWaitingStartResult =
  | { readonly outcome: StoredOutcome; readonly record: WaitingStartRecord; readonly warnings?: readonly string[] }
  | { readonly outcome: 'refused'; readonly reason: ReleaseWaitingStartRefusal };

const MAX_PROSE_BYTES = 64 * 1024;
const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 16,
  maxKeys: 128,
  maxArrayLength: 1024,
  maxNodes: 8192,
  maxStringLength: 256 * 1024,
});
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
/** The ids a work order, or a unit of a batch, may be named by. */
export const WORK_ORDER_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const MAX_TEXT_LENGTH = 256;

interface BriefRequest {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly workOrderId: string;
  readonly projectId: string;
  readonly ownedPaths: readonly string[];
  readonly baseCommit: string;
}

type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ReleaseWaitingStartRefusal };

const fail = (reason: ReleaseWaitingStartRefusal): { readonly ok: false; readonly reason: ReleaseWaitingStartRefusal } => ({
  ok: false,
  reason,
});

const refused = (reason: ReleaseWaitingStartRefusal): ReleaseWaitingStartResult => ({ outcome: 'refused', reason });

/** The admission's warnings when it carried a non-empty list of texts; any other or unreadable value is left out. */
function warningsOf(admission: AdmitBriefResult): readonly string[] | undefined {
  try {
    const { warnings } = admission;
    if (!Array.isArray(warnings) || warnings.length === 0 || !warnings.every((text) => typeof text === 'string')) {
      return undefined;
    }
    return Object.freeze([...warnings]);
  } catch {
    return undefined;
  }
}

function hasReservedKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, child]) => RESERVED_KEYS.has(key) || hasReservedKey(child));
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** `fields.name` is absent, or passes `check`. */
function optional(fields: Readonly<Record<string, unknown>>, name: string, check: (value: unknown) => boolean): boolean {
  return !Object.hasOwn(fields, name) || check(fields[name]);
}

const isProse = (value: unknown): boolean =>
  typeof value === 'string' && new TextEncoder().encode(value).length <= MAX_PROSE_BYTES;

function parseRequest(raw: unknown, isProxy: IsProxy): BriefRequest | null {
  const snapshot = snapshotPlainData(raw, isProxy, REQUEST_LIMITS);
  if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
    return null;
  }
  const fields = snapshot.value as Readonly<Record<string, unknown>>;
  const { workOrderId, projectId, ownedPaths, baseCommit } = fields;
  const valid =
    !hasReservedKey(fields) &&
    !Object.hasOwn(fields, 'worktreePath') &&
    !Object.hasOwn(fields, 'attemptId') &&
    typeof workOrderId === 'string' &&
    WORK_ORDER_ID.test(workOrderId) &&
    isText(projectId) &&
    projectId.length <= MAX_TEXT_LENGTH &&
    Array.isArray(ownedPaths) &&
    ownedPaths.every(isText) &&
    isText(baseCommit) &&
    optional(fields, 'proseMarkdown', isProse) &&
    optional(fields, 'handWrittenBriefPath', isText);
  return valid
    ? { fields, workOrderId, projectId, ownedPaths: ownedPaths as readonly string[], baseCommit }
    : null;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((item) => b.has(item));
}

export class ReleaseWaitingStartUseCase {
  constructor(private readonly deps: ReleaseWaitingStartDependencies) {}

  /** Releases one unit; a throwing store read is a refusal, never an error to the caller. */
  async execute(input: ReleaseWaitingStartInput): Promise<ReleaseWaitingStartResult> {
    try {
      const request = parseRequest(input.request, this.deps.isProxy);
      if (request === null) return refused('invalid-request');
      const brief = await this.briefText(request);
      if (!brief.ok) return refused(brief.reason);
      const order = await this.checkWorkOrder(request, input.batchIds);
      if (!order.ok) return refused(order.reason);
      const admission = await this.admitted(request, input, brief.value, order.value);
      if (admission === null) return refused('brief-not-ready');
      return await this.record(request, input, brief.value, admission);
    } catch {
      return refused('store-unavailable');
    }
  }

  private async briefText(request: BriefRequest): Promise<Step<string>> {
    const { proseMarkdown, handWrittenBriefPath } = request.fields;
    let text = proseMarkdown as string | undefined;
    if (text === undefined && handWrittenBriefPath !== undefined) {
      // A relative path would be read against whatever folder the caller happens to be in.
      if (!(handWrittenBriefPath as string).startsWith('/')) return fail('brief-path-not-absolute');
      const read = await this.deps.readBriefFile(handWrittenBriefPath as string);
      if (read.outcome === 'refused') return fail(read.reason);
      text = read.text;
    }
    return text === undefined || text.trim() === '' ? fail('brief-missing') : { ok: true, value: text };
  }

  private async checkWorkOrder(
    request: BriefRequest,
    batchIds: readonly string[],
  ): Promise<Step<WorkOrderRecord>> {
    const order = await this.deps.findWorkOrder(request.workOrderId);
    const matches =
      order?.state === 'approved' &&
      order.projectId === request.projectId &&
      sameSet(order.ownedPaths, request.ownedPaths);
    if (!matches) return fail('work-order-mismatch');
    if (order.baseCommit !== request.baseCommit) return fail('base-commit-mismatch');
    if (batchIds.length === 0) return { ok: true, value: order };
    const taskIds = new Set<string>();
    for (const id of order.prerequisiteWorkOrderIds) {
      const prerequisite = await this.deps.findWorkOrder(id);
      if (prerequisite !== null) taskIds.add(prerequisite.taskId.toLowerCase());
    }
    return batchIds.every((id) => taskIds.has(`task-${id}`.toLowerCase()))
      ? { ok: true, value: order }
      : fail('prerequisite-missing');
  }

  /** The admission when it called the brief ready, else null; a refusal carries no warnings. */
  private async admitted(
    request: BriefRequest,
    input: ReleaseWaitingStartInput,
    brief: string,
    order: WorkOrderRecord,
  ): Promise<AdmitBriefResult | null> {
    try {
      const result = await this.deps.admit({
        workOrderId: request.workOrderId,
        repositoryPath: input.repositoryPath,
        baseCommit: request.baseCommit,
        dispatch: brief,
        notes: input.notes,
        batchIds: input.batchIds,
        ...(isPlatformRepository(order.repository) ? { platformGate: true } : {}),
      });
      return result.outcome === 'ready' ? result : null;
    } catch {
      return null;
    }
  }

  private async record(
    request: BriefRequest,
    input: ReleaseWaitingStartInput,
    brief: string,
    admission: AdmitBriefResult,
  ): Promise<ReleaseWaitingStartResult> {
    const fields = Object.entries(request.fields).filter(([key]) => key !== 'handWrittenBriefPath');
    const payload = JSON.stringify({ ...Object.fromEntries(fields), proseMarkdown: brief });
    // Read before the write: once the start is stored, nothing may turn the answer into a refusal.
    const warnings = warningsOf(admission);
    const result = await this.deps.store.release(
      {
        workOrderId: request.workOrderId,
        projectId: request.projectId,
        tier: input.tier,
        runId: `run-${this.deps.newUlid()}`,
        attemptId: `attempt-${this.deps.newUlid()}`,
        holdCode: input.holdCode,
        releasedAtIso: this.deps.nowIso(),
        payloadSha256: this.deps.sha256(payload),
        status: 'waiting',
        lastCode: null,
        lastCheckedAtIso: null,
        startCalledAtIso: null,
        settledAtIso: null,
        noticedAtIso: null,
      },
      payload,
    );
    if ('record' in result) {
      return warnings === undefined
        ? { outcome: result.outcome, record: result.record }
        : { outcome: result.outcome, record: result.record, warnings };
    }
    const { outcome } = result;
    return refused(outcome === 'unreadable' || outcome === 'unavailable' ? 'store-unavailable' : outcome);
  }
}
