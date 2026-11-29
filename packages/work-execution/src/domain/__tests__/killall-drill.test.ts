// Lane KA3a: the killall drill record contract and status derivation. Every
// hostile shape is a typed refusal; nothing is echoed. `types.isProxy` is the
// trusted detector every read passes.

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import {
  KILLALL_DRILL_LIMITS,
  KILLALL_DRILL_RECORD_VERSION,
  KILLALL_DRILL_SCENARIOS,
  MAX_DRILL_SCENARIOS,
  MAX_STOP_PATH_VERSION_LENGTH,
  type KillallDrillRecord,
  type KillallDrillStatus,
  type VersionedRecordRead,
} from '@fleet/work-execution';
import { deriveKillallDrillStatus, readKillallDrillRecord } from '../killall-drill.js';

const isProxy: IsProxy = types.isProxy;

const TIME = '2026-11-01T10:00:00.000Z';
const OTHER_TIME = '2026-11-01T11:00:00.000Z';
const VERSION = 'v1';

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: KILLALL_DRILL_RECORD_VERSION,
    passed: true,
    drilledAtIso: TIME,
    stopPathVersion: VERSION,
    scenariosPassed: [...KILLALL_DRILL_SCENARIOS],
    failedScenario: null,
    reasonCode: null,
    ...overrides,
  };
}

function readOf(input: unknown, detector: IsProxy = isProxy): VersionedRecordRead<KillallDrillRecord> {
  return readKillallDrillRecord(input, detector);
}

function okRecord(input: unknown): KillallDrillRecord {
  const result = readOf(input);
  if (!result.ok) {
    throw new Error(`expected ok, got reason: ${result.reason}`);
  }
  return result.record;
}

// ---------------------------------------------------------------------------
// Limits and scenario list
// ---------------------------------------------------------------------------

describe('killall-drill limits', () => {
  it('exposes KILLALL_DRILL_SCENARIOS with exactly the seven plan §6 scenarios', () => {
    expect([...KILLALL_DRILL_SCENARIOS]).toEqual([
      'partial-failure',
      'late-start',
      'two-clean-sweeps',
      'unreadable-marker',
      'merge-raced-against-marker',
      'lift',
      'notification-delivery',
    ]);
  });

  it('bounds the snapshot with KILLALL_DRILL_LIMITS matching MAX_DRILL_SCENARIOS and MAX_STOP_PATH_VERSION_LENGTH', () => {
    expect(KILLALL_DRILL_LIMITS).toEqual({
      maxDepth: 3,
      maxKeys: 16,
      maxArrayLength: MAX_DRILL_SCENARIOS,
      maxNodes: 64,
      maxStringLength: MAX_STOP_PATH_VERSION_LENGTH,
    });
    expect(MAX_DRILL_SCENARIOS).toBe(16);
    expect(MAX_STOP_PATH_VERSION_LENGTH).toBe(128);
  });
});

// ---------------------------------------------------------------------------
// readKillallDrillRecord: accepted shapes
// ---------------------------------------------------------------------------

describe('readKillallDrillRecord', () => {
  it('reads a passing record with every scenario and preserves each field', () => {
    const record = okRecord(validInput());
    expect(record).toEqual({
      schemaVersion: 1,
      passed: true,
      drilledAtIso: TIME,
      stopPathVersion: VERSION,
      scenariosPassed: [...KILLALL_DRILL_SCENARIOS],
      failedScenario: null,
      reasonCode: null,
    });
  });

  it('reads a failed record with one failed scenario and a bounded reason code', () => {
    const record = okRecord(validInput({
      passed: false,
      scenariosPassed: ['partial-failure'],
      failedScenario: 'late-start',
      reasonCode: 'sweep-unreachable',
    }));
    expect(record.passed).toBe(false);
    expect(record.failedScenario).toBe('late-start');
    expect(record.reasonCode).toBe('sweep-unreachable');
  });

  it('refuses a record without an explicit schemaVersion key', () => {
    const input = validInput();
    delete input['schemaVersion'];
    expect(readOf(input)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an unknown schemaVersion with unknown-schema-version', () => {
    expect(readOf(validInput({ schemaVersion: 2 }))).toEqual({ ok: false, reason: 'unknown-schema-version' });
    expect(readOf(validInput({ schemaVersion: 0 }))).toEqual({ ok: false, reason: 'unknown-schema-version' });
  });

  // -------------------------------------------------------------------------
  // Field validation
  // -------------------------------------------------------------------------

  it('refuses a wrong or over-long stopPathVersion and a wrong drilledAtIso', () => {
    expect(readOf(validInput({ stopPathVersion: 'v 1' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ stopPathVersion: '' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ stopPathVersion: 'x'.repeat(MAX_STOP_PATH_VERSION_LENGTH + 1) }))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readOf(validInput({ drilledAtIso: '2026-11-01' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ drilledAtIso: 'not-a-time' }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an unknown, duplicate or non-scenario scenariosPassed entry', () => {
    expect(readOf(validInput({ scenariosPassed: ['not-a-scenario'] }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ scenariosPassed: ['lift', 'lift'] }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ scenariosPassed: 'lift' }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses failedScenario or reasonCode that is not null and not a valid value', () => {
    expect(readOf(validInput({ failedScenario: 'not-a-scenario' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ failedScenario: 'lift' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ reasonCode: 'free text!' }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a failed record whose reasonCode is free text or longer than the bound', () => {
    const failed = { passed: false, scenariosPassed: ['partial-failure'], failedScenario: 'late-start' };
    expect(readOf(validInput({ ...failed, reasonCode: 'free text!' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ ...failed, reasonCode: 'a'.repeat(129) }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ ...failed, reasonCode: 7 }))).toEqual({ ok: false, reason: 'malformed' });
    expect(okRecord(validInput({ ...failed, reasonCode: 'sweep-unreachable' })).reasonCode).toBe('sweep-unreachable');
  });

  it('refuses inconsistent records: passed true with a failed scenario or reason, passed false with neither', () => {
    expect(readOf(validInput({ failedScenario: 'lift' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({ reasonCode: 'sweep-unreachable' }))).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf(validInput({
      passed: false,
      scenariosPassed: [],
      failedScenario: null,
      reasonCode: null,
    }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses records with missing or extra keys', () => {
    const missing = validInput();
    delete missing['reasonCode'];
    expect(readOf(missing)).toEqual({ ok: false, reason: 'malformed' });
    expect(readOf({ ...validInput(), extra: 1 })).toEqual({ ok: false, reason: 'malformed' });
  });

  // -------------------------------------------------------------------------
  // Hostile inputs
  // -------------------------------------------------------------------------

  it('refuses null, undefined, wrong primitives, and array-like inputs with malformed', () => {
    for (const input of [null, undefined, 42, 'record', true, { 0: 'x', length: 1 }]) {
      expect(readOf(input)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses getters, proxies, array holes, and prototype-polluting keys without invoking accessors', () => {
    let getterRan = false;
    const getterInput = {
      get passed() {
        getterRan = true;
        return true;
      },
      schemaVersion: 1,
      drilledAtIso: TIME,
      stopPathVersion: VERSION,
      scenariosPassed: [],
      failedScenario: null,
      reasonCode: null,
    };
    expect(readOf(getterInput)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterRan).toBe(false);

    let trapRan = false;
    const hostile = new Proxy(validInput(), {
      get() {
        trapRan = true;
        return true;
      },
    });
    expect(readOf(hostile)).toEqual({ ok: false, reason: 'malformed' });
    expect(trapRan).toBe(false);

    const { proxy: revoked, revoke } = Proxy.revocable(validInput(), {});
    revoke();
    expect(readOf(revoked)).toEqual({ ok: false, reason: 'malformed' });

    const sparse: unknown[] = new Array(3);
    sparse[0] = 'lift';
    sparse[2] = 'lift';
    expect(readOf(validInput({ scenariosPassed: sparse }))).toEqual({ ok: false, reason: 'malformed' });

    const hole = validInput();
    Object.defineProperty(hole, 'passed', { enumerable: true, get() { getterRan = true; return true; } });
    expect(readOf(hole)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterRan).toBe(false);

    expect(readOf(JSON.parse('{"__proto__": {}, "schemaVersion": 1, "passed": true, "drilledAtIso": "2026-11-01T10:00:00.000Z", "stopPathVersion": "v1", "scenariosPassed": [], "failedScenario": null, "reasonCode": null}'))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readOf(JSON.parse('{"constructor": 1, "schemaVersion": 1, "passed": true, "drilledAtIso": "2026-11-01T10:00:00.000Z", "stopPathVersion": "v1", "scenariosPassed": [], "failedScenario": null, "reasonCode": null}'))).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(readOf(JSON.parse('{"prototype": 1, "schemaVersion": 1, "passed": true, "drilledAtIso": "2026-11-01T10:00:00.000Z", "stopPathVersion": "v1", "scenariosPassed": [], "failedScenario": null, "reasonCode": null}'))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('refuses an oversized scenariosPassed array above MAX_DRILL_SCENARIOS', () => {
    const oversized: string[] = new Array(MAX_DRILL_SCENARIOS + 1).fill('lift');
    expect(readOf(validInput({ scenariosPassed: oversized }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses input when the isProxy detector throws or is not a function', () => {
    const throwing: IsProxy = () => {
      throw new Error('detector failure');
    };
    expect(readOf(validInput(), throwing)).toEqual({ ok: false, reason: 'malformed' });
    const notAFunction = 42 as unknown as IsProxy;
    expect(readOf(validInput(), notAFunction)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('never echoes an input value into a refusal', () => {
    const refusals = [
      readOf(null),
      readOf(42),
      readOf(validInput({ stopPathVersion: 'secret-token!' })),
      readOf(validInput({ passed: false, failedScenario: 'late-start', reasonCode: 'secret-reason!' })),
      readOf(validInput({ scenariosPassed: ['secret-token'] })),
      readOf(validInput({ stopPathVersion: 42 })),
    ];
    for (const refusal of refusals) {
      const text = JSON.stringify(refusal);
      expect(text).not.toContain('secret-token');
      expect(text).not.toContain('secret-reason');
    }
  });
});

// ---------------------------------------------------------------------------
// deriveKillallDrillStatus
// ---------------------------------------------------------------------------

describe('deriveKillallDrillStatus', () => {
  const passing: KillallDrillRecord = {
    schemaVersion: 1,
    passed: true,
    drilledAtIso: TIME,
    stopPathVersion: VERSION,
    scenariosPassed: [...KILLALL_DRILL_SCENARIOS],
    failedScenario: null,
    reasonCode: null,
  };
  const failed: KillallDrillRecord = {
    schemaVersion: 1,
    passed: false,
    drilledAtIso: OTHER_TIME,
    stopPathVersion: VERSION,
    scenariosPassed: ['partial-failure'],
    failedScenario: 'late-start',
    reasonCode: 'sweep-unreachable',
  };

  function statusOf(
    record: KillallDrillRecord | null | 'unreadable',
    currentVersion = VERSION,
  ): KillallDrillStatus {
    return deriveKillallDrillStatus(record, currentVersion);
  }

  it('returns drilled with drilledAtIso and stopPathVersion for a passing matching record', () => {
    expect(statusOf(passing)).toEqual({
      status: 'drilled',
      label: 'drilled',
      drilledAtIso: TIME,
      stopPathVersion: VERSION,
    });
  });

  it('returns stop-not-drilled for a missing record', () => {
    expect(statusOf(null)).toEqual({
      status: 'stop-not-drilled',
      label: 'stop not drilled',
      reason: 'no-record',
    });
  });

  it('returns stop-not-drilled for an unreadable record', () => {
    expect(statusOf('unreadable')).toEqual({
      status: 'stop-not-drilled',
      label: 'stop not drilled',
      reason: 'unreadable',
    });
  });

  it('returns stop-not-drilled for a failed record', () => {
    expect(statusOf(failed)).toEqual({
      status: 'stop-not-drilled',
      label: 'stop not drilled',
      reason: 'failed-drill',
    });
  });

  it('returns stop-not-drilled for a passing record whose stopPathVersion does not match the current version', () => {
    expect(statusOf(passing, 'v2')).toEqual({
      status: 'stop-not-drilled',
      label: 'stop not drilled',
      reason: 'version-mismatch',
    });
  });
});
