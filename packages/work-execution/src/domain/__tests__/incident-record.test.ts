/**
 * DD1 tests for the incident-record schema and validator: every refusal is a
 * typed reason asserted exactly, every accepted record is asserted field by
 * field on `result.record` (so a constant or identity implementation fails),
 * and free text is length-capped and screened through the injected hook.
 */

import { types } from 'node:util';

import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { describe, expect, it } from 'vitest';

import {
  CONFIRMED_CAUSES,
  DIAGNOSIS_CORRECT_VALUES,
  INCIDENT_PLAYBOOK_RESULT_CODES,
  INCIDENT_REASON_CODES,
  INCIDENT_TRANSITION_STATES,
  INCIDENT_COUNT_KEYS,
  LABEL_SOURCES,
  MAX_COUNT_VALUE,
  MAX_DIAGNOSIS_TEXT_LENGTH,
  MAX_INCIDENT_ID_LENGTH,
  MAX_LABEL_NOTE_LENGTH,
  MAX_RETRIEVED_INCIDENT_IDS,
  MAX_TRANSITIONS,
  validateIncidentRecord,
  type ScreenTextFn,
} from '../incident-record.js';

const isProxy = types.isProxy;
const OPENED = '2026-12-17T08:00:00.000Z';
const CLOSED = '2026-12-17T09:30:00.000Z';
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

/** The screen hook production wires: the lane-diff secret patterns, rule names only. */
function laneDiffScreen(text: string): { ok: true; text: string } | { ok: false; patternName: string } {
  const squeezed = text.replace(/\s+/g, '');
  for (const rule of LANE_DIFF_SECRET_PATTERNS) {
    if (rule.regex.test(text) || rule.regex.test(squeezed)) {
      return { ok: false, patternName: rule.name };
    }
  }
  return { ok: true, text };
}

const identityScreen: ScreenTextFn = (text) => ({ ok: true, text });

interface RecordInput {
  readonly incidentId?: unknown;
  readonly schemaVersion?: unknown;
  readonly projectId?: unknown;
  readonly invariantId?: unknown;
  readonly reasonCode?: unknown;
  readonly probeCounts?: unknown;
  readonly openedAt?: unknown;
  readonly closedAt?: unknown;
  readonly transitions?: unknown;
  readonly evidence?: unknown;
  readonly diagnosis?: unknown;
  readonly playbook?: unknown;
  readonly label?: unknown;
  readonly [key: string]: unknown;
}

function recordInput(overrides: RecordInput = {}): unknown {
  return {
    incidentId: 'INC-2026-0007',
    schemaVersion: 1,
    projectId: 'fleet',
    invariantId: 'INV3',
    reasonCode: 'disk-pressure',
    probeCounts: { activeRuns: 2, failedChecks: 1 },
    openedAt: OPENED,
    closedAt: CLOSED,
    transitions: [
      { state: 'open', at: OPENED },
      { state: 'acknowledged', at: '2026-12-17T08:05:00.000Z' },
    ],
    evidence: { freeBytes: 536870912, worktrees: 9 },
    diagnosis: {
      modelId: 'model-x',
      promptTemplateVersion: 'v3',
      retrievedIncidentIds: ['INC-2026-0001'],
      text: 'Disk below minimum; build artefacts filled the volume.',
      suggestedAction: 'DA-gc',
    },
    playbook: { id: 'pb-disk', resultCode: 'suggested', counts: { attempts: 1 } },
    label: {
      confirmedCause: 'infra-disk',
      labelSource: 'owner',
      linkedBug: 'BUG-42',
      diagnosisCorrect: 'yes',
      note: 'Confirmed after reaping.',
    },
    ...overrides,
  };
}

function validate(input: unknown, screenText: ScreenTextFn = identityScreen) {
  return validateIncidentRecord(input, { isProxy, screenText });
}

function throwingGetter(): unknown {
  const obj: Record<string, unknown> = recordInput() as Record<string, unknown>;
  Object.defineProperty(obj, 'incidentId', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKey(key: string): unknown {
  const obj: Record<string, unknown> = recordInput() as Record<string, unknown>;
  Object.defineProperty(obj, key, { enumerable: true, value: 'x', configurable: true, writable: true });
  return obj;
}

describe('validateIncidentRecord', () => {
  it('valid record accepted', () => {
    const result = validate(recordInput(), laneDiffScreen);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.record.incidentId).toBe('INC-2026-0007');
    expect(result.record.schemaVersion).toBe(1);
    expect(result.record.projectId).toBe('fleet');
    expect(result.record.invariantId).toBe('INV3');
    expect(result.record.reasonCode).toBe('disk-pressure');
    expect(result.record.probeCounts).toEqual({ activeRuns: 2, failedChecks: 1 });
    expect(result.record.openedAt).toBe(OPENED);
    expect(result.record.closedAt).toBe(CLOSED);
    expect(result.record.transitions).toEqual([
      { state: 'open', at: OPENED },
      { state: 'acknowledged', at: '2026-12-17T08:05:00.000Z' },
    ]);
    expect(result.record.evidence).toEqual({ freeBytes: 536870912, worktrees: 9 });
    expect(result.record.diagnosis).toEqual({
      modelId: 'model-x',
      promptTemplateVersion: 'v3',
      retrievedIncidentIds: ['INC-2026-0001'],
      text: 'Disk below minimum; build artefacts filled the volume.',
      suggestedAction: 'DA-gc',
    });
    expect(result.record.playbook).toEqual({ id: 'pb-disk', resultCode: 'suggested', counts: { attempts: 1 } });
    expect(result.record.label).toEqual({
      confirmedCause: 'infra-disk',
      labelSource: 'owner',
      linkedBug: 'BUG-42',
      diagnosisCorrect: 'yes',
      note: 'Confirmed after reaping.',
    });
  });

  it('validated record is deeply frozen so screened text cannot be replaced', () => {
    const result = validate(recordInput(), laneDiffScreen);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const { record } = result;
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.diagnosis)).toBe(true);
    expect(Object.isFrozen(record.label)).toBe(true);
    expect(Object.isFrozen(record.playbook)).toBe(true);
    expect(Object.isFrozen(record.probeCounts)).toBe(true);
    expect(Object.isFrozen(record.evidence)).toBe(true);
    expect(Object.isFrozen(record.transitions)).toBe(true);
    expect(Object.isFrozen(record.transitions[0])).toBe(true);
    expect(Object.isFrozen(record.diagnosis?.retrievedIncidentIds)).toBe(true);

    const writable = record as unknown as {
      diagnosis: { text: string };
      label: { note: string | null };
      incidentId: string;
    };
    expect(() => {
      writable.diagnosis.text = FAKE_KEY;
    }).toThrow(TypeError);
    expect(() => {
      writable.label.note = FAKE_KEY;
    }).toThrow(TypeError);
    expect(() => {
      writable.incidentId = FAKE_KEY;
    }).toThrow(TypeError);
    expect(record.diagnosis?.text).toBe('Disk below minimum; build artefacts filled the volume.');
    expect(record.label?.note).toBe('Confirmed after reaping.');
    expect(record.incidentId).toBe('INC-2026-0007');
  });

  it('refuses null, undefined, and non-object inputs as malformed', () => {
    expect(validate(null)).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(undefined)).toEqual({ ok: false, reason: 'malformed' });
    expect(validate('INC-2026-0007')).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(42)).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(true)).toEqual({ ok: false, reason: 'malformed' });
    expect(validate([])).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses non-array, sparse array, and lying-length array-like inputs', () => {
    const sparse: unknown[] = new Array(2);
    sparse[0] = { state: 'open', at: OPENED };
    const lyingLength = { length: 5, 0: { state: 'open', at: OPENED }, 1: { state: 'open', at: OPENED } };
    const enormous = { length: 2 ** 31, 0: { state: 'open', at: OPENED } };
    expect(validate(recordInput({ transitions: 'open' })).ok).toBe(false);
    expect(validate(recordInput({ transitions: 'open' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ transitions: sparse }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ transitions: lyingLength }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ transitions: enormous }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ transitions: 42 }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses Proxy, throwing getter, and prototype-polluting keys as hostile-input', () => {
    const proxy = new Proxy(recordInput() as object, {});
    expect(validate(proxy)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(validate(throwingGetter())).toEqual({ ok: false, reason: 'hostile-input' });
    expect(validate(pollutedKey('__proto__'))).toEqual({ ok: false, reason: 'hostile-input' });
    expect(validate(pollutedKey('constructor'))).toEqual({ ok: false, reason: 'hostile-input' });
    expect(validate(pollutedKey('prototype'))).toEqual({ ok: false, reason: 'hostile-input' });
    const nestedPollution = recordInput() as Record<string, unknown>;
    const diagnosis: Record<string, unknown> = { ...(nestedPollution.diagnosis as Record<string, unknown>) };
    Object.defineProperty(diagnosis, 'constructor', { enumerable: true, value: 'x', configurable: true, writable: true });
    expect(validate(recordInput({ diagnosis }))).toEqual({ ok: false, reason: 'hostile-input' });
  });

  it('refuses missing fields, unknown keys, and wrong primitive types', () => {
    const missingEvidence = { ...(recordInput() as Record<string, unknown>) };
    delete missingEvidence.evidence;
    expect(validate(missingEvidence)).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ label: undefined }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ extra: 1 }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ incidentId: 42 }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ openedAt: 42 }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ schemaVersion: '1' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(validate(recordInput({ incidentId: null }))).toEqual({ ok: false, reason: 'malformed' });
    const numberInCountMap = recordInput({ evidence: { freeBytes: 'many' } });
    expect(validate(numberInCountMap)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses unknown schemaVersion', () => {
    expect(validate(recordInput({ schemaVersion: 2 }))).toEqual({ ok: false, reason: 'unknown-schema-version' });
    expect(validate(recordInput({ schemaVersion: 0 }))).toEqual({ ok: false, reason: 'unknown-schema-version' });
  });

  it('refuses unknown enum values', () => {
    expect(validate(recordInput({ transitions: [{ state: 'done', at: OPENED }] })))
      .toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({
      label: {
        confirmedCause: 'aliens',
        labelSource: 'owner',
        linkedBug: null,
        diagnosisCorrect: 'yes',
        note: null,
      },
    }))).toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({
      label: {
        confirmedCause: 'infra-disk',
        labelSource: 'gpt',
        linkedBug: null,
        diagnosisCorrect: 'yes',
        note: null,
      },
    }))).toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({
      label: {
        confirmedCause: 'infra-disk',
        labelSource: 'owner',
        linkedBug: null,
        diagnosisCorrect: 'maybe',
        note: null,
      },
    }))).toEqual({ ok: false, reason: 'unknown-enum' });
  });

  it('refuses unlisted reasonCode, playbook.resultCode, and count-map keys as unknown-enum', () => {
    expect(validate(recordInput({ reasonCode: 'probe-failed?' }))).toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({ playbook: { id: 'pb', resultCode: 'maybe', counts: {} } })))
      .toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({ probeCounts: { 'failed-grep-secret': 1 } })))
      .toEqual({ ok: false, reason: 'unknown-enum' });
    const hexKey = `failed${'a1b2c3d4e5'.repeat(4)}`;
    expect(hexKey).toMatch(/^[a-z0-9]{46}$/);
    expect(validate(recordInput({ probeCounts: { [hexKey]: 1 } }))).toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({ evidence: { 'active-runs': 1 } }))).toEqual({ ok: false, reason: 'unknown-enum' });
    expect(validate(recordInput({ playbook: { id: 'pb', resultCode: 'noop', counts: { mystery: 1 } } })))
      .toEqual({ ok: false, reason: 'unknown-enum' });
  });

  it('refuses non-finite, negative, and out-of-bounds numeric counts', () => {
    expect(validate(recordInput({ evidence: { attempts: Number.NaN } })))
      .toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ evidence: { attempts: Number.POSITIVE_INFINITY } })))
      .toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ evidence: { attempts: Number.NEGATIVE_INFINITY } })))
      .toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ evidence: { attempts: -0 } }))).toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ evidence: { attempts: -1 } }))).toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ probeCounts: { activeRuns: MAX_COUNT_VALUE + 1 } })))
      .toEqual({ ok: false, reason: 'invalid-number' });
    expect(validate(recordInput({ playbook: { id: 'pb', resultCode: 'noop', counts: { attempts: -5 } } })))
      .toEqual({ ok: false, reason: 'invalid-number' });
    const boundary = validate(recordInput({ evidence: { attempts: MAX_COUNT_VALUE } }));
    expect(boundary.ok).toBe(true);
  });

  it('refuses oversize identifier and array fields', () => {
    expect(validate(recordInput({ incidentId: 'a'.repeat(MAX_INCIDENT_ID_LENGTH + 1) })))
      .toEqual({ ok: false, reason: 'oversize-field' });
    expect(validate(recordInput({ projectId: 'p'.repeat(MAX_INCIDENT_ID_LENGTH + 1) })))
      .toEqual({ ok: false, reason: 'oversize-field' });
    expect(validate(recordInput({ transitions: Array.from({ length: MAX_TRANSITIONS + 1 }, () => ({ state: 'open', at: OPENED })) })))
      .toEqual({ ok: false, reason: 'oversize-field' });
    expect(validate(recordInput({
      diagnosis: {
        modelId: 'm',
        promptTemplateVersion: 'v1',
        retrievedIncidentIds: Array.from({ length: MAX_RETRIEVED_INCIDENT_IDS + 1 }, () => 'INC-1'),
        text: 'ok',
        suggestedAction: 'none',
      },
    }))).toEqual({ ok: false, reason: 'oversize-field' });
    expect(validate(recordInput({
      diagnosis: {
        modelId: 'm'.repeat(65),
        promptTemplateVersion: 'v1',
        retrievedIncidentIds: [],
        text: 'ok',
        suggestedAction: 'none',
      },
    }))).toEqual({ ok: false, reason: 'oversize-field' });
    expect(validate(recordInput({
      diagnosis: {
        modelId: 'm',
        promptTemplateVersion: 'v1',
        retrievedIncidentIds: ['a'.repeat(MAX_INCIDENT_ID_LENGTH + 1)],
        text: 'ok',
        suggestedAction: 'none',
      },
    }))).toEqual({ ok: false, reason: 'oversize-field' });
  });

  it('refuses missing or throwing screenText hook', () => {
    const input = recordInput();
    const missing = validateIncidentRecord(input, { isProxy, screenText: undefined as unknown as ScreenTextFn });
    expect(missing).toEqual({ ok: false, reason: 'screen-failed' });
    const throwing = validateIncidentRecord(input, {
      isProxy,
      screenText: () => {
        throw new Error('screen down');
      },
    });
    expect(throwing).toEqual({ ok: false, reason: 'screen-failed' });
  });

  it('screen hit gives redacted:<pattern-name>', () => {
    const result = validate(recordInput({
      diagnosis: {
        modelId: 'model-x',
        promptTemplateVersion: 'v3',
        retrievedIncidentIds: [],
        text: `Diagnosis mentioning ${FAKE_KEY} in passing.`,
        suggestedAction: 'none',
      },
      label: {
        confirmedCause: 'infra-disk',
        labelSource: 'owner',
        linkedBug: null,
        diagnosisCorrect: 'yes',
        note: `note carrying ghp_${'a1B2c3D4e5'.repeat(3)} too`,
      },
    }), laneDiffScreen);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.record.diagnosis?.text).toBe('redacted:openai-style-key');
    expect(result.record.label?.note).toBe('redacted:github-token');
    expect(JSON.stringify(result.record)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(result.record)).not.toContain(`ghp_${'a1B2c3D4e5'.repeat(3)}`);
  });

  it('oversize text capped', () => {
    const longText = 'x'.repeat(MAX_DIAGNOSIS_TEXT_LENGTH + 100);
    const longNote = 'y'.repeat(MAX_LABEL_NOTE_LENGTH + 100);
    const result = validate(recordInput({
      diagnosis: {
        modelId: 'model-x',
        promptTemplateVersion: 'v3',
        retrievedIncidentIds: [],
        text: longText,
        suggestedAction: 'none',
      },
      label: {
        confirmedCause: 'infra-disk',
        labelSource: 'owner',
        linkedBug: null,
        diagnosisCorrect: 'yes',
        note: longNote,
      },
    }), laneDiffScreen);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.record.diagnosis?.text).toBe('x'.repeat(MAX_DIAGNOSIS_TEXT_LENGTH));
    expect(result.record.diagnosis?.text).toHaveLength(MAX_DIAGNOSIS_TEXT_LENGTH);
    expect(result.record.label?.note).toBe('y'.repeat(MAX_LABEL_NOTE_LENGTH));
    expect(result.record.label?.note).toHaveLength(MAX_LABEL_NOTE_LENGTH);
  });

  it('exposes exactly the closed enum sets the contract declares', () => {
    expect(INCIDENT_TRANSITION_STATES).toEqual(['open', 'acknowledged', 'acting', 'recovered', 'stale']);
    expect(CONFIRMED_CAUSES).toEqual([
      'seat-quality',
      'review-nonconvergence',
      'collect-dead-end',
      'stuck-intent',
      'reviewer-unavailable',
      'flaky-test',
      'gate-false-positive',
      'infra-disk',
      'infra-server',
      'config',
      'other',
    ]);
    expect(LABEL_SOURCES).toEqual(['owner', 'claude', 'agy']);
    expect(DIAGNOSIS_CORRECT_VALUES).toEqual(['yes', 'partial', 'no']);
    expect(INCIDENT_REASON_CODES).toEqual([
      'probe-failed',
      'probe-timeout',
      'probe-unconfigured',
      'threshold-exceeded',
      'lease-lapsed',
      'lock-busy',
      'credit-low',
      'disk-pressure',
      'worktree-pressure',
      'seat-exhausted',
      'review-stalled',
      'collect-stalled',
      'gate-failed',
      'other',
    ]);
    expect(INCIDENT_PLAYBOOK_RESULT_CODES).toEqual(['suggested', 'skipped', 'debounced', 'notified', 'refused', 'noop']);
    expect(INCIDENT_COUNT_KEYS).toEqual([
      'activeRuns',
      'parkedRuns',
      'failedChecks',
      'unknownChecks',
      'okChecks',
      'worktrees',
      'worktreeLimit',
      'freeBytes',
      'usedPct',
      'attempts',
      'findings',
      'blockers',
      'ageMinutes',
      'retries',
      'other',
    ]);
  });
});
