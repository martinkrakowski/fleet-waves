/** The answer of `GET /v1/runners`: each runner with the age of its last authenticated pull. */

import { types } from 'node:util';

const MAX_HEARTBEAT_ENTRIES = 256;
const RUNNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type RunnerHeartbeat = { readonly runnerId: string; readonly ageMs: number };

export type RunnerHeartbeatFailure = 'unreachable' | 'http-error' | 'invalid-response';

export type RunnerHeartbeatResult =
  | { readonly ok: true; readonly heartbeats: readonly RunnerHeartbeat[] }
  | { readonly ok: false; readonly reason: RunnerHeartbeatFailure };

function ownData(record: object, key: string): { readonly present: boolean; readonly value?: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return { present: false };
    return { present: true, value: descriptor.value };
  } catch {
    return { present: false };
  }
}

function isPlainRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !types.isProxy(value);
}

/** Parses the decoded `GET /v1/runners` envelope without invoking a getter or a proxy trap. Never throws. */
export function parseRunnerHeartbeatEnvelope(raw: unknown): RunnerHeartbeatResult {
  const invalid: RunnerHeartbeatResult = { ok: false, reason: 'invalid-response' };
  try {
    if (!isPlainRecord(raw)) return invalid;
    const code = ownData(raw, 'code');
    if (!code.present || code.value !== 'OK') return invalid;
    const result = ownData(raw, 'result');
    if (!result.present) return invalid;
    const list = result.value;
    if (!Array.isArray(list) || types.isProxy(list)) return invalid;
    const length = ownData(list, 'length');
    if (!length.present || typeof length.value !== 'number' || !Number.isSafeInteger(length.value)) return invalid;
    if (length.value < 0 || length.value > MAX_HEARTBEAT_ENTRIES) return invalid;
    const heartbeats: RunnerHeartbeat[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < length.value; index += 1) {
      const slot = ownData(list, String(index));
      if (!slot.present || !isPlainRecord(slot.value)) return invalid;
      const runnerId = ownData(slot.value, 'runnerId');
      const ageMs = ownData(slot.value, 'ageMs');
      if (!runnerId.present || typeof runnerId.value !== 'string' || !RUNNER_ID_PATTERN.test(runnerId.value)) return invalid;
      if (!ageMs.present || typeof ageMs.value !== 'number' || !Number.isFinite(ageMs.value) || ageMs.value < 0) return invalid;
      if (seen.has(runnerId.value)) return invalid;
      seen.add(runnerId.value);
      heartbeats.push({ runnerId: runnerId.value, ageMs: ageMs.value });
    }
    return { ok: true, heartbeats };
  } catch {
    return invalid;
  }
}
