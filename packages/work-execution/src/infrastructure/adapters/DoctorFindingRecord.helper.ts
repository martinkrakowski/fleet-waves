/**
 * The one validator for a Lane Doctor finding record, shared by the findings-log adapter's append
 * and read paths. Strict: the nine original keys plus the optional `model` and `promptVersion` (rows written
 * before those existed stay readable, with both null), every value bounded, no secret shape in any
 * text. Pure; never throws and never echoes the value.
 */

import { containsSecretShape } from '@fleet/shared';

import type { DoctorFindingRecord } from '../../application/ports/out/FindingsLogPort.out-port.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { INVARIANT_IDS } from '../../domain/invariant-checks.js';
import { DOCTOR_ACTION_MENU, MAX_CATEGORY_LENGTH } from '../../domain/invariant-doctor.js';

export const FINDING_RECORD_KEYS: readonly string[] = [
  'invariantId',
  'evidenceDigest',
  'recordedAtIso',
  'category',
  'confidence',
  'action',
  'summary',
  'escalated',
  'reasonCode',
];

/** Keys a row may add; an older row lacks them and reads back with both null. */
export const FINDING_OPTIONAL_KEYS: readonly string[] = ['model', 'promptVersion'];
const IDENTITY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export const FINDING_SUMMARY_MAX = 600;

// eslint-disable-next-line no-control-regex -- detecting control characters is the point
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const REASON_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function cleanText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !HAS_CONTROL.test(value) && !containsSecretShape(value);
}

/** The record as a fresh plain object in key order, or null when it is not a valid finding. */
export function parseFindingRecord(value: unknown): DoctorFindingRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    !FINDING_RECORD_KEYS.every((key) => keys.includes(key)) ||
    keys.some((key) => !FINDING_RECORD_KEYS.includes(key) && !FINDING_OPTIONAL_KEYS.includes(key))
  ) {
    return null;
  }
  const { invariantId, evidenceDigest, recordedAtIso, category, confidence, action, summary, escalated, reasonCode } = record;
  const model = Object.hasOwn(record, 'model') ? record.model : null;
  const promptVersion = Object.hasOwn(record, 'promptVersion') ? record.promptVersion : null;
  for (const identity of [model, promptVersion]) {
    if (identity !== null && (typeof identity !== 'string' || !IDENTITY_PATTERN.test(identity))) {
      return null;
    }
  }
  if (typeof invariantId !== 'string' || !(INVARIANT_IDS as readonly string[]).includes(invariantId)) {
    return null;
  }
  if (typeof evidenceDigest !== 'string' || !/^[0-9a-f]{16}$/.test(evidenceDigest)) {
    return null;
  }
  if (!isZonedIsoDateTime(recordedAtIso)) {
    return null;
  }
  if (!cleanText(category, MAX_CATEGORY_LENGTH) || !cleanText(summary, FINDING_SUMMARY_MAX)) {
    return null;
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return null;
  }
  if (typeof action !== 'string' || !(DOCTOR_ACTION_MENU as readonly string[]).includes(action)) {
    return null;
  }
  if (typeof escalated !== 'boolean') {
    return null;
  }
  if (reasonCode !== null && (typeof reasonCode !== 'string' || !REASON_CODE.test(reasonCode))) {
    return null;
  }
  return {
    invariantId: invariantId as DoctorFindingRecord['invariantId'],
    evidenceDigest,
    recordedAtIso,
    category,
    confidence,
    action: action as DoctorFindingRecord['action'],
    summary,
    escalated,
    reasonCode,
    model: model as string | null,
    promptVersion: promptVersion as string | null,
  };
}
