/**
 * DoctorAttentionAdapter implements AttentionRecordPort by delegating in-process to
 * operator-coordination's `recordAttentionItem` with the fixed actor `invariant-doctor`, and
 * clearing one item through `clearAttentionItem` as the same actor over the `machine` channel.
 * The body is read once through the shared snapshot and must carry exactly the closed fields;
 * the delegate's answer is mapped strictly from its own data properties, and any refusal, unknown
 * outcome, hostile answer or thrown error is a typed refusal. The adapter keeps no state, never
 * throws and echoes neither the body nor the delegate's text.
 */

import { types } from 'node:util';

import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isDoctorClearAttentionKind } from '../../application/ports/out/AttentionRecordPort.out-port.js';
import type {
  AttentionRecordPort,
  DoctorAttentionBody,
  DoctorAttentionResult,
  DoctorClearAttentionBody,
  DoctorClearAttentionResult,
} from '../../application/ports/out/AttentionRecordPort.out-port.js';

/** The actor the doctor's attention items are raised as. */
export const DOCTOR_ATTENTION_ACTOR = 'invariant-doctor';

export interface DoctorAttentionDelegate {
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem?: (request: unknown, via: string, actor: string) => Promise<unknown>;
}

const BODY_LIMITS = { maxDepth: 3, maxKeys: 8, maxArrayLength: 4, maxNodes: 32, maxStringLength: 2048 } as const;
const BODY_KEYS = ['projectId', 'kind', 'subject', 'workOrderId', 'summary'];
const CLEAR_BODY_KEYS = ['projectId', 'kind', 'subject'];
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUMMARY_MAX = 1024;
const SUCCESS = ['raised', 'refreshed', 'reopened'] as const;
const CLEAR_SUCCESS = ['cleared', 'unchanged', 'not-found'] as const;
const REASON_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OTHER_KINDS = /^(?:scheduled-job-[0-9a-f]{12}|landing-review-stale-[0-9a-f]{12}-[1-9][0-9]{0,8})$/;
// eslint-disable-next-line no-control-regex -- detecting control characters is the point
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const refused = (reasonCode: string): DoctorAttentionResult => ({ outcome: 'refused', reasonCode });
const clearRefused = (reasonCode: string): DoctorClearAttentionResult => ({ outcome: 'refused', reasonCode });

/** An own data property only: an accessor reads as undefined and never runs. */
function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(source, key)?.value;
}

export class DoctorAttentionAdapter implements AttentionRecordPort {
  private readonly isProxy: IsProxy;

  constructor(
    private readonly delegate: DoctorAttentionDelegate | undefined,
    isProxy?: IsProxy,
  ) {
    this.isProxy = isProxy ?? types.isProxy;
  }

  async recordAttention(body: DoctorAttentionBody): Promise<DoctorAttentionResult> {
    try {
      const mapped = this.readBody(body);
      if (typeof mapped === 'string') {
        return refused(mapped);
      }
      const record = ownValue(this.delegate, 'recordAttentionItem');
      if (typeof record !== 'function') {
        return refused('not-configured');
      }
      let answer: unknown;
      try {
        answer = await (record as (b: unknown, actor: string) => Promise<unknown>).call(this.delegate, mapped, DOCTOR_ATTENTION_ACTOR);
      } catch {
        return refused('delegate-failed');
      }
      return this.mapAnswer(answer);
    } catch {
      return refused('delegate-failed');
    }
  }

  async clearAttention(body: DoctorClearAttentionBody): Promise<DoctorClearAttentionResult> {
    try {
      const mapped = this.readClearBody(body);
      if (typeof mapped === 'string') {
        return clearRefused(mapped);
      }
      const clear = ownValue(this.delegate, 'clearAttentionItem');
      if (typeof clear !== 'function') {
        return clearRefused('not-configured');
      }
      let answer: unknown;
      try {
        answer = await (clear as (request: unknown, via: string, actor: string) => Promise<unknown>).call(
          this.delegate,
          {
            action: 'resolve',
            projectId: mapped.projectId,
            kind: mapped.kind,
            subject: mapped.subject,
            reason: 'resolved',
          },
          'machine',
          DOCTOR_ATTENTION_ACTOR,
        );
      } catch {
        return clearRefused('delegate-failed');
      }
      return this.mapClearAnswer(answer);
    } catch {
      return clearRefused('delegate-failed');
    }
  }

  private readBody(body: unknown): DoctorAttentionBody | string {
    if (body === null || body === undefined) {
      return 'invalid-input';
    }
    const snapshot = snapshotPlainData(body, this.isProxy, BODY_LIMITS);
    if (!snapshot.ok) {
      return ['proxy', 'accessor', 'hostile', 'detector-threw', 'symbol-key', 'not-enumerable', 'cycle'].includes(snapshot.reason)
        ? 'hostile-input'
        : 'invalid-input';
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return 'invalid-input';
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key))) {
      return 'hostile-input';
    }
    if (keys.length !== BODY_KEYS.length || !BODY_KEYS.every((key) => keys.includes(key))) {
      return 'invalid-input';
    }
    const { projectId, kind, subject, workOrderId, summary } = record;
    if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId) || containsSecretShape(projectId)) {
      return 'invalid-input';
    }
    if (typeof kind !== 'string' || (!isDoctorClearAttentionKind(kind) && !OTHER_KINDS.test(kind)) || workOrderId !== null) {
      return 'invalid-input';
    }
    if (typeof subject !== 'object' || subject === null || Array.isArray(subject)) {
      return 'invalid-input';
    }
    const subjectRecord = subject as Record<string, unknown>;
    if (Object.keys(subjectRecord).length !== 2 || subjectRecord.kind !== 'project' || subjectRecord.ref !== projectId) {
      return 'invalid-input';
    }
    if (
      typeof summary !== 'string' ||
      summary.length === 0 ||
      summary.length > SUMMARY_MAX ||
      HAS_CONTROL.test(summary) ||
      containsSecretShape(summary)
    ) {
      return 'invalid-input';
    }
    return { projectId, kind: kind as DoctorAttentionBody['kind'], subject: { kind: 'project', ref: projectId }, workOrderId: null, summary };
  }

  private readClearBody(body: unknown): DoctorClearAttentionBody | string {
    if (body === null || body === undefined) {
      return 'invalid-input';
    }
    const snapshot = snapshotPlainData(body, this.isProxy, BODY_LIMITS);
    if (!snapshot.ok) {
      return ['proxy', 'accessor', 'hostile', 'detector-threw', 'symbol-key', 'not-enumerable', 'cycle'].includes(snapshot.reason)
        ? 'hostile-input'
        : 'invalid-input';
    }
    const value = snapshot.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return 'invalid-input';
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key))) {
      return 'hostile-input';
    }
    if (keys.length !== CLEAR_BODY_KEYS.length || !CLEAR_BODY_KEYS.every((key) => keys.includes(key))) {
      return 'invalid-input';
    }
    const { projectId, kind, subject } = record;
    if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId) || containsSecretShape(projectId)) {
      return 'invalid-input';
    }
    if (!isDoctorClearAttentionKind(kind)) {
      return 'invalid-input';
    }
    if (typeof subject !== 'object' || subject === null || Array.isArray(subject)) {
      return 'invalid-input';
    }
    const subjectRecord = subject as Record<string, unknown>;
    if (Object.keys(subjectRecord).length !== 2 || subjectRecord.kind !== 'project' || subjectRecord.ref !== projectId) {
      return 'invalid-input';
    }
    return { projectId, kind: kind as DoctorClearAttentionBody['kind'], subject: { kind: 'project', ref: projectId } };
  }

  private mapClearAnswer(answer: unknown): DoctorClearAttentionResult {
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer) || this.isProxy(answer)) {
      return clearRefused('invalid-response');
    }
    const outcome = ownValue(answer, 'outcome');
    if (typeof outcome === 'string' && (CLEAR_SUCCESS as readonly string[]).includes(outcome)) {
      return { outcome: outcome as (typeof CLEAR_SUCCESS)[number] };
    }
    if (outcome === 'refused') {
      const code = ownValue(answer, 'code');
      return clearRefused(typeof code === 'string' && REASON_CODE.test(code) ? code : 'refused');
    }
    return clearRefused('invalid-response');
  }

  private mapAnswer(answer: unknown): DoctorAttentionResult {
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer) || this.isProxy(answer)) {
      return refused('invalid-response');
    }
    const outcome = ownValue(answer, 'outcome');
    if (typeof outcome === 'string' && (SUCCESS as readonly string[]).includes(outcome)) {
      return { outcome: outcome as (typeof SUCCESS)[number] };
    }
    if (outcome === 'refused') {
      const code = ownValue(answer, 'code');
      return refused(typeof code === 'string' && REASON_CODE.test(code) ? code : 'refused');
    }
    return refused('invalid-response');
  }
}
