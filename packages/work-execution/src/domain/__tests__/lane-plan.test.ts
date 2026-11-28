import { describe, expect, it } from 'vitest';

import { LanePlan } from '../entities/LanePlan.js';
import { PlannedLane } from '../entities/PlannedLane.js';
import type { LanePlanRecord, LanePlanSidecar } from '../lane-plan-records.js';
import { parseLanePlanSidecar } from '../lane-plan-sidecar.js';

/**
 * Secret-shaped fakes are assembled at runtime from inert pieces so this file
 * never contains a credential-shaped literal.
 */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

const VALID = {
  schemaVersion: 1,
  projectId: 'example-project',
  planId: '2026-10-27_example',
  revision: 3,
  doc: 'docs/planning/2026-10-27_example-plan.md',
  lanes: [
    {
      laneId: 'A1',
      scope: 'Records',
      packages: ['work-execution'],
      sharedFiles: ['.architecture/manifest.yaml'],
      tier: 2,
      after: [],
      decisions: ['D1'],
    },
    {
      laneId: 'A2',
      renamedFrom: 'A-two',
      scope: 'Stores',
      packages: ['work-execution'],
      tier: 2,
      after: ['A1', 'other-plan/B1', 'other-project/third-plan/C1'],
      brief: '.lane/brief-a2.md',
    },
    {
      laneId: 'A3',
      scope: 'Docs',
      packages: ['docs'],
      tier: 0,
      after: [],
      status: 'dropped',
      mergedPr: { repository: 'example-org/example-repo', number: 251 },
    },
  ],
  decisions: [{ id: 'D1', question: 'Which store?', default: 'A file store', state: 'open' }],
  exclusiveOrder: [{ file: '.architecture/manifest.yaml', lanes: ['A1', 'A2'] }],
};

function storedRecord(): LanePlanRecord {
  const result = parseLanePlanSidecar(VALID);
  if (!result.ok) {
    throw new Error('fixture sidecar must parse');
  }
  const lanePlan = LanePlan.fromSidecar(result.sidecar, {
    digest: 'a'.repeat(64),
    importedAtIso: '2026-10-27T12:00:00.000Z',
  });
  if (!lanePlan.success) {
    throw new Error(`fixture sidecar must store: ${lanePlan.error.message}`);
  }
  return lanePlan.value.toRecord();
}

function createError(input: unknown): string {
  const result = LanePlan.create(input);
  if (result.success) {
    throw new Error('expected create failure');
  }
  return result.error.message;
}

function patched(patch: (record: Record<string, unknown>) => void): LanePlanRecord {
  const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
  patch(record);
  return record as unknown as LanePlanRecord;
}

function lane0(record: Record<string, unknown>): Record<string, unknown> {
  return (record.lanes as Record<string, unknown>[])[0];
}

describe('LanePlan.fromSidecar', () => {
  it('builds a stored record from a validated sidecar', () => {
    const result = parseLanePlanSidecar(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const plan = LanePlan.fromSidecar(result.sidecar, {
      digest: 'a'.repeat(64),
      importedAtIso: '2026-10-27T12:00:00.000Z',
    });
    expect(plan.success).toBe(true);
    if (!plan.success) return;
    const record = plan.value.toRecord();
    expect(record.version).toBe(1);
    expect(record.projectId).toBe('example-project');
    expect(record.planId).toBe('2026-10-27_example');
    expect(record.revision).toBe(3);
    expect(record.digest).toBe('a'.repeat(64));
    expect(record.importedAtIso).toBe('2026-10-27T12:00:00.000Z');
    const a1 = record.lanes.find((lane) => lane.laneId === 'A1');
    const a2 = record.lanes.find((lane) => lane.laneId === 'A2');
    expect(a1?.aliases).toEqual([]);
    expect(a2?.aliases).toEqual(['A-two']);
    for (const lane of record.lanes) {
      expect(Object.keys(lane)).not.toContain('renamedFrom');
    }
    // `LanePlan.create` round-trips the stored record.
    const roundTrip = LanePlan.create(record);
    expect(roundTrip.success).toBe(true);
    if (!roundTrip.success) return;
    expect(roundTrip.value.toRecord()).toEqual(record);
    // `toRecord` lists are fresh copies.
    const first = plan.value.toRecord();
    (first.lanes as unknown[]).push({ laneId: 'extra' });
    (first.decisions as unknown[]).push({ id: 'extra' });
    const second = plan.value.toRecord();
    expect(second.lanes).toHaveLength(3);
    expect(second.decisions).toHaveLength(1);
  });

  it('keeps a dropped lane in the record', () => {
    const plan = LanePlan.create(storedRecord());
    expect(plan.success).toBe(true);
    if (!plan.success) return;
    const a3 = plan.value.findLane('A3');
    expect(a3).not.toBeNull();
    expect(a3?.status).toBe('dropped');
  });

  it('resolves aliases to their current lane', () => {
    const plan = LanePlan.create(storedRecord());
    expect(plan.success).toBe(true);
    if (!plan.success) return;
    const byAlias = plan.value.findLane('A-two');
    expect(byAlias?.laneId).toBe('A2');
    expect(plan.value.resolveLaneId('A-two')).toBe('A2');
    expect(plan.value.resolveLaneId('A1')).toBe('A1');
    expect(plan.value.resolveLaneId('nope')).toBeNull();
  });

  it('refuses an alias equal to another lane id, a repeated alias, an alias naming its own lane, and 17 aliases', () => {
    expect(
      createError(patched((record) => { (lane0(record).aliases as string[]).push('A3'); })),
    ).toBe('LanePlan lanes[0].aliases[0]: is a duplicate');
    expect(
      createError(patched((record) => { (lane0(record).aliases as string[]).push('X', 'X'); })),
    ).toBe('PlannedLane lanes[0].aliases[1]: is a duplicate');
    expect(
      createError(patched((record) => { (lane0(record).aliases as string[]).push('A1'); })),
    ).toBe('PlannedLane lanes[0].aliases[0]: names its own lane');
    expect(
      createError(patched((record) => {
        (lane0(record).aliases as string[]) = [];
        for (let index = 0; index < 17; index += 1) {
          (lane0(record).aliases as string[]).push(`alias-${index}`);
        }
      })),
    ).toBe('PlannedLane lanes[0].aliases: has too many entries');
  });
});

describe('LanePlan.create exact keys and fixed fields', () => {
  it('refuses a stored record that still carries renamedFrom', () => {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    lane0(record).renamedFrom = null;
    // `renamedFrom` is an unknown key of a stored lane record.
    const result = LanePlan.create(record);
    expect(result.success).toBe(false);
    expect(() => LanePlan.create(record)).not.toThrow();
  });

  it('refuses a missing importedAtIso, an extra root key, and keeps values unread', () => {
    const missing = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    delete missing.importedAtIso;
    const missingResult = LanePlan.create(missing);
    expect(missingResult.success).toBe(false);
    expect(() => LanePlan.create(missing)).not.toThrow();

    const extra = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    extra.unexpected = 1;
    const extraResult = LanePlan.create(extra);
    expect(extraResult.success).toBe(false);
    expect(() => LanePlan.create(extra)).not.toThrow();
  });

  it('refuses a wrong version, digest and non-canonical importedAtIso with their exact messages', () => {
    expect(createError(patched((record) => { record.version = 2; })))
      .toBe('LanePlan version must be 1');
    expect(createError(patched((record) => { record.digest = 'A'.repeat(64); })))
      .toBe('LanePlan digest must be a sha256 hex digest');
    expect(createError(patched((record) => { record.importedAtIso = '2026-02-31T00:00:00.000Z'; })))
      .toBe('LanePlan importedAtIso must be a canonical UTC timestamp');
    expect(createError(patched((record) => { record.importedAtIso = '2026-10-27T12:00:00Z'; })))
      .toBe('LanePlan importedAtIso must be a canonical UTC timestamp');
  });
});

describe('LanePlan.create cross references', () => {
  it('refuses a same-plan after naming an alias and accepts one naming a dropped lane', () => {
    expect(
      createError(patched((record) => {
        (lane0(record).after as unknown[]).push({
          projectId: 'example-project',
          planId: '2026-10-27_example',
          laneId: 'A-two',
        });
      })),
    ).toBe('LanePlan lanes[0].after[0]: names no lane in this plan');

    const namingDropped = patched((record) => {
      (lane0(record).after as unknown[]).push({
        projectId: 'example-project',
        planId: '2026-10-27_example',
        laneId: 'A3',
      });
    });
    expect(LanePlan.create(namingDropped).success).toBe(true);
  });

  it('refuses two lanes sharing one merged pull request', () => {
    expect(
      createError(patched((record) => {
        lane0(record).mergedPr = {
          repository: 'example-org/example-repo',
          number: 251,
        };
      })),
    ).toBe('LanePlan lanes[2].mergedPr: is a duplicate');
  });

  it('refuses a secret-shaped scope and never echoes an input value', () => {
    const secret = fakeSecretShape();
    const message = createError(patched((record) => { lane0(record).scope = secret; }));
    expect(message).toBe('PlannedLane lanes[0].scope: contains a secret-shaped value and was refused');
    expect(message).not.toContain(secret);
  });
});

describe('LanePlan.create hostile input', () => {
  it('returns a failure result without throwing for a throwing getter and a throwing ownKeys proxy', () => {
    const getterHostile = new Proxy({} as Record<string, unknown>, {
      get() {
        throw new Error('hostile get');
      },
      getOwnPropertyDescriptor() {
        throw new Error('hostile descriptor');
      },
    });
    const getterResult = LanePlan.create(getterHostile);
    expect(getterResult.success).toBe(false);

    const keysHostile = new Proxy({} as Record<string, unknown>, {
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
    });
    const keysResult = LanePlan.create(keysHostile);
    expect(keysResult.success).toBe(false);
  });
});

describe('LanePlan.create mergedPr snapshot', () => {
  it('refuses a mergedPr whose number is read through an accessor', () => {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    const lane = (record.lanes as unknown as Record<string, unknown>[])[0];
    let reads = 0;
    const pr = { repository: 'example-org/example-repo' };
    Object.defineProperty(pr, 'number', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? 7 : 8;
      },
    });
    lane.mergedPr = pr;
    const result = LanePlan.create(record);
    expect(result.success).toBe(false);
    expect(reads).toBe(0);
  });
});

describe('LanePlan.fromSidecar hostile input', () => {
  it('returns a failure result without throwing for a throwing accessor', () => {
    const result = parseLanePlanSidecar(VALID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sidecar = structuredClone(result.sidecar) as unknown as Record<string, unknown>;
    Object.defineProperty(sidecar, 'projectId', {
      enumerable: true,
      get: () => {
        throw new Error('hostile accessor');
      },
    });
    const plan = LanePlan.fromSidecar(sidecar as unknown as LanePlanSidecar, {
      digest: 'a'.repeat(64),
      importedAtIso: '2026-10-27T12:00:00.000Z',
    });
    expect(plan.success).toBe(false);
  });
});

describe('LanePlan deep freeze', () => {
  it('deep-freezes the lanes inside the aggregate record', () => {
    const plan = LanePlan.create(storedRecord());
    if (!plan.success) throw new Error('fixture must store');
    const record = (plan.value as unknown as { record: LanePlanRecord }).record;
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.lanes)).toBe(true);
    const lane = record.lanes[1];
    expect(Object.isFrozen(lane)).toBe(true);
    expect(Object.isFrozen(lane.after[0])).toBe(true);
    expect(Object.isFrozen(record.lanes[2].mergedPr)).toBe(true);
  });
});

describe('LanePlan and PlannedLane featureSet and rollupOf (PV1)', () => {
  function sidecarWith(patch: (root: Record<string, unknown>) => void): LanePlanSidecar {
    const input = structuredClone(VALID) as unknown as Record<string, unknown>;
    patch(input);
    const parsed = parseLanePlanSidecar(input);
    if (!parsed.ok) throw new Error(`fixture sidecar must parse: ${parsed.errors.join('; ')}`);
    return parsed.sidecar;
  }

  it('fromSidecar carries the featureSet and the lane rollupOf flags into the stored record', () => {
    const sidecar = sidecarWith((root) => {
      root.featureSet = { id: 'fs.login', title: 'Login flow' };
      ((root.lanes as Record<string, unknown>[])[0] as Record<string, unknown>).rollupOf = true;
    });
    const plan = LanePlan.fromSidecar(sidecar, { digest: 'a'.repeat(64), importedAtIso: '2026-10-27T12:00:00.000Z' });
    expect(plan.success).toBe(true);
    if (!plan.success) return;
    const record = plan.value.toRecord();
    expect(record.featureSet).toEqual({ id: 'fs.login', title: 'Login flow' });
    expect(record.lanes[0].rollupOf).toBe(true);
    expect(record.lanes[1].rollupOf).toBe(false);
    const rollupLane = plan.value.findLane('A1');
    expect(rollupLane?.rollupOf).toBe(true);
    // Round-trips through create.
    const roundTrip = LanePlan.create(record);
    expect(roundTrip.success).toBe(true);
    if (!roundTrip.success) return;
    expect(roundTrip.value.toRecord()).toEqual(record);
  });

  it('toRecord always emits featureSet and rollupOf; a pre-PV1 record without them still stores and reads as null/false', () => {
    const legacy = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    delete legacy.featureSet;
    for (const lane of legacy.lanes as Record<string, unknown>[]) {
      delete lane.rollupOf;
    }
    const plan = LanePlan.create(legacy);
    expect(plan.success).toBe(true);
    if (!plan.success) return;
    expect(plan.value.getFeatureSet()).toBeNull();
    expect(plan.value.findLane('A1')?.rollupOf).toBe(false);
    const record = plan.value.toRecord();
    expect(record.featureSet).toBeNull();
    for (const lane of record.lanes) {
      expect(lane.rollupOf).toBe(false);
    }
    expect(LanePlan.create(record).success).toBe(true);
  });

  it('getFeatureSet returns a fresh copy; the stored featureSet is deep-frozen', () => {
    const sidecar = sidecarWith((root) => { root.featureSet = { id: 'fs.login', title: 'Login flow' }; });
    const plan = LanePlan.fromSidecar(sidecar, { digest: 'a'.repeat(64), importedAtIso: '2026-10-27T12:00:00.000Z' });
    if (!plan.success) throw new Error('fixture must store');
    const first = plan.value.getFeatureSet();
    expect(first).toEqual({ id: 'fs.login', title: 'Login flow' });
    // Mutating the returned copy must not touch the stored, frozen feature set.
    (first as { title: string }).title = 'mutated';
    expect(plan.value.getFeatureSet()).toEqual({ id: 'fs.login', title: 'Login flow' });
    const record = (plan.value as unknown as { record: LanePlanRecord }).record;
    expect(Object.isFrozen(record.featureSet)).toBe(true);
    expect(record.featureSet?.title).toBe('Login flow');
  });

  it('toRecord returns a fresh featureSet copy; mutating it leaves the stored value unchanged', () => {
    const sidecar = sidecarWith((root) => { root.featureSet = { id: 'fs.login', title: 'Login flow' }; });
    const plan = LanePlan.fromSidecar(sidecar, { digest: 'a'.repeat(64), importedAtIso: '2026-10-27T12:00:00.000Z' });
    if (!plan.success) throw new Error('fixture must store');
    const firstRecord = plan.value.toRecord();
    expect(firstRecord.featureSet).toEqual({ id: 'fs.login', title: 'Login flow' });
    (firstRecord.featureSet as { title: string }).title = 'mutated';
    (firstRecord.featureSet as { id: string }).id = 'mutated.id';
    // The stored aggregate keeps the original values.
    expect(plan.value.getFeatureSet()).toEqual({ id: 'fs.login', title: 'Login flow' });
    const secondRecord = plan.value.toRecord();
    expect(secondRecord.featureSet).toEqual({ id: 'fs.login', title: 'Login flow' });
    expect(secondRecord.featureSet).not.toBe(firstRecord.featureSet);
  });

  it('PlannedLane.isRollup is true exactly when rollupOf is true', () => {
    const record = structuredClone(storedRecord());
    const laneRecord = record.lanes[0];
    const plain = PlannedLane.create(laneRecord);
    expect(plain.success).toBe(true);
    const flagged = structuredClone(laneRecord) as typeof laneRecord;
    const flaggedRecord: typeof laneRecord = { ...flagged, rollupOf: true };
    const rolled = PlannedLane.create(flaggedRecord);
    expect(rolled.success).toBe(true);
    if (!plain.success || !rolled.success) return;
    expect(plain.value.isRollup()).toBe(false);
    expect(rolled.value.isRollup()).toBe(true);
  });

  it.each([
    ['x', 'LanePlan featureSet: must be an object'],
    [123, 'LanePlan featureSet: must be an object'],
    [[], 'LanePlan featureSet: must be an object'],
    [undefined, 'LanePlan featureSet: must be an object'],
    [{ id: 'fs', title: 'T', extra: 1 }, 'LanePlan featureSet: must have exactly id and title'],
    [{ id: 'fs' }, 'LanePlan featureSet: must have exactly id and title'],
    [{ title: 'T' }, 'LanePlan featureSet: must have exactly id and title'],
    [{}, 'LanePlan featureSet: must have exactly id and title'],
    [{ id: '-fs', title: 'T' }, 'LanePlan featureSet.id: must be a feature set id'],
    [{ id: 'x'.repeat(65), title: 'T' }, 'LanePlan featureSet.id: must be a feature set id'],
    [{ id: 42, title: 'T' }, 'LanePlan featureSet.id: must be a string'],
    [{ id: null, title: 'T' }, 'LanePlan featureSet.id: must be a string'],
    [{ id: 'fs', title: '' }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: '   ' }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: 'line\nbreak' }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: 'bell\u0007' }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: 'x'.repeat(121) }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: 'bidi\u202e' }, 'LanePlan featureSet.title: must be plain text of at most 120 bytes'],
    [{ id: 'fs', title: 42 }, 'LanePlan featureSet.title: must be a string'],
  ])('refuses a stored featureSet %j with its exact message', (featureSet, expected) => {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    record.featureSet = featureSet;
    expect(createError(record)).toBe(expected);
  });

  it('refuses a stored featureSet with a non-plain prototype as a non-object, and a symbol key or an own __proto__ key as a wrong key set', () => {
    const nonPlain = Object.create({ id: 'fs', title: 'T' }) as Record<string, unknown>;
    expect(createError(withFeatureSet(nonPlain))).toBe('LanePlan featureSet: must be an object');

    const symbolKeyed = { id: 'fs', title: 'T' } as Record<string, unknown>;
    (symbolKeyed as Record<PropertyKey, unknown>)[Symbol('extra')] = 1;
    expect(createError(withFeatureSet(symbolKeyed))).toBe('LanePlan featureSet: must have exactly id and title');

    const protoKeyed = { id: 'fs', title: 'T' } as Record<string, unknown>;
    Object.defineProperty(protoKeyed, '__proto__', { enumerable: true, value: { polluted: true } });
    expect(createError(withFeatureSet(protoKeyed))).toBe('LanePlan featureSet: must have exactly id and title');
  });

  it('refuses a revoked Proxy featureSet with the fixed unreadable error and never throws', () => {
    const revokedProxy = (() => {
      const { proxy, revoke } = Proxy.revocable({ id: 'fs', title: 'T' }, {});
      revoke();
      return proxy;
    })();
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    record.featureSet = revokedProxy;
    expect(createError(record)).toBe('LanePlan input could not be read');
  });

  function withFeatureSet(featureSet: unknown): Record<string, unknown> {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    record.featureSet = featureSet;
    return record;
  }

  it('refuses a secret-shaped featureSet id or title without echoing it', () => {
    const secret = fakeSecretShape();
    const idRecord = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    idRecord.featureSet = { id: secret, title: 'T' };
    const idError = createError(idRecord);
    expect(idError).toBe('LanePlan featureSet.id: contains a secret-shaped value and was refused');
    expect(idError).not.toContain(secret);
    const titleRecord = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    titleRecord.featureSet = { id: 'fs', title: secret };
    const titleError = createError(titleRecord);
    expect(titleError).toBe('LanePlan featureSet.title: contains a secret-shaped value and was refused');
    expect(titleError).not.toContain(secret);
  });

  it('refuses a featureSet read through an accessor without ever running the getter', () => {
    let getterCalls = 0;
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    const featureSet = {} as Record<string, unknown>;
    Object.defineProperty(featureSet, 'id', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'fs';
      },
    });
    featureSet.title = 'T';
    record.featureSet = featureSet;
    expect(createError(record)).toBe('LanePlan featureSet: must be an object');
    expect(getterCalls).toBe(0);
  });

  it('refuses a featureSet read through an accessor on the record root featureSet property itself without ever running the getter', () => {
    let getterCalls = 0;
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    Object.defineProperty(record, 'featureSet', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return { id: 'fs', title: 'T' };
      },
    });
    expect(createError(record)).toBe('LanePlan featureSet: must be an object');
    expect(getterCalls).toBe(0);
  });

  it('refuses a throwing Proxy featureSet with the fixed unreadable error', () => {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    record.featureSet = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
    const result = LanePlan.create(record);
    expect(result.success).toBe(false);
    expect(result.success === false ? result.error.message : '').toBe('LanePlan input could not be read');
  });

  it.each([
    ['true'],
    [1],
    [null],
    [{}],
  ])('refuses a lane rollupOf that is %j', (rollupOf) => {
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    ((record.lanes as Record<string, unknown>[])[0] as Record<string, unknown>).rollupOf = rollupOf;
    expect(createError(record)).toBe('PlannedLane lanes[0].rollupOf: must be a boolean');
  });

  it('refuses a lane rollupOf read through an accessor without ever running the getter', () => {
    let getterCalls = 0;
    const record = structuredClone(storedRecord()) as unknown as Record<string, unknown>;
    const lane = (record.lanes as Record<string, unknown>[])[0];
    Object.defineProperty(lane, 'rollupOf', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return true;
      },
    });
    const result = LanePlan.create(record);
    expect(result.success).toBe(false);
    expect(getterCalls).toBe(0);
  });
});
