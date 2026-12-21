// STRAND-4: the remedy for a stranded unit.
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { chooseStrandedRemedy } from '../stranded-remedy.js';

vi.mock('@fleet/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/shared')>();
  return {
    ...actual,
    snapshotPlainData: vi.fn(actual.snapshotPlainData),
  };
});

/** The production Proxy detector, as the caller passes it. */
const isProxy = types.isProxy as unknown as IsProxy;

/** The decision for a case whose two fields are well formed. */
function decide(cause: unknown, requeuedBefore: unknown, applyEnabled: unknown) {
  return chooseStrandedRemedy({ cause, requeuedBefore }, applyEnabled, isProxy);
}

/** The refusal every malformed or hostile case reads as. */
const ASK_OPERATOR = { remedy: 'ask-operator', mode: 'suggest' } as const;

describe('chooseStrandedRemedy (STRAND-4)', () => {
  it('requeues once after a lost process', () => {
    // A lost process and a refused seat both put the unit back to the queue.
    expect(decide('process-lost', false, true)).toEqual({ remedy: 'requeue', mode: 'apply' });
    expect(decide('no-seat', false, true)).toEqual({ remedy: 'requeue', mode: 'apply' });
  });

  it('asks the operator when it was already requeued', () => {
    // A unit that already went back to the queue goes back once, never twice.
    expect(decide('process-lost', true, true)).toEqual(ASK_OPERATOR);
    expect(decide('no-seat', true, true)).toEqual(ASK_OPERATOR);
    expect(decide('never-started', true, true)).toEqual(ASK_OPERATOR);
  });

  it('never applies after a review blocker, an owner stop or a security finding', () => {
    for (const cause of ['review-blocker', 'owner-stop', 'security-finding'] as const) {
      expect(decide(cause, false, true)).toEqual(ASK_OPERATOR);
    }
  });

  it('only suggests unless apply is exactly true', () => {
    expect(decide('no-seat', false, true)).toEqual({ remedy: 'requeue', mode: 'apply' });
    // Off by default: every other value of the flag only suggests.
    for (const flag of [false, 'true', 1, 0, null, undefined, {}, []]) {
      expect(decide('no-seat', false, flag)).toEqual({ remedy: 'requeue', mode: 'suggest' });
    }
  });

  it('asks the operator for an unrecognised cause', () => {
    // A cause the module does not know is never requeued and never applied.
    expect(decide('seat-lost', false, true)).toEqual(ASK_OPERATOR);
    // A cause that is not a string at all reads the same way.
    expect(decide(42, false, true)).toEqual(ASK_OPERATOR);
    expect(decide({ cause: 'no-seat' }, false, true)).toEqual(ASK_OPERATOR);
  });

  it('requeues a unit that never started', () => {
    expect(decide('never-started', false, true)).toEqual({ remedy: 'requeue', mode: 'apply' });
  });

  it('marks the prerequisite satisfied when the unit was merged elsewhere', () => {
    expect(decide('merged-elsewhere', false, true)).toEqual({
      remedy: 'mark-prerequisite-satisfied',
      mode: 'apply',
    });
    expect(decide('merged-elsewhere', false, false)).toEqual({
      remedy: 'mark-prerequisite-satisfied',
      mode: 'suggest',
    });
  });

  it('asks the operator for a dead prerequisite', () => {
    expect(decide('dead-prerequisite', false, true)).toEqual(ASK_OPERATOR);
  });

  it('asks the operator for an undetermined cause', () => {
    expect(decide('unknown', false, true)).toEqual(ASK_OPERATOR);
  });

  it('refuses a null case', () => {
    expect(chooseStrandedRemedy(null, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses an undefined case', () => {
    expect(chooseStrandedRemedy(undefined, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a case that is a wrong primitive', () => {
    for (const value of [42, 'no-seat', true, 1n, Symbol('cause')]) {
      expect(chooseStrandedRemedy(value, true, isProxy)).toEqual(ASK_OPERATOR);
    }
  });

  it('refuses an array case', () => {
    expect(chooseStrandedRemedy([], true, isProxy)).toEqual(ASK_OPERATOR);
    expect(chooseStrandedRemedy([{ cause: 'no-seat', requeuedBefore: false }], true, isProxy)).toEqual(ASK_OPERATOR);
    // An array-like record is no case either.
    expect(chooseStrandedRemedy({ length: 1, 0: { cause: 'no-seat', requeuedBefore: false } }, true, isProxy)).toEqual(
      ASK_OPERATOR,
    );
  });

  it('refuses a sparse array case', () => {
    const sparse = new Array(2);
    sparse[1] = { cause: 'no-seat', requeuedBefore: false };
    expect(chooseStrandedRemedy(sparse, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a case with an enormous length', () => {
    // The length is bounded before any loop over it, so this never walks 50 million slots.
    expect(chooseStrandedRemedy(new Array(50_000_000), true, isProxy)).toEqual(ASK_OPERATOR);
    // The same for a record with more keys than the bound allows.
    const wide: Record<string, unknown> = { cause: 'no-seat', requeuedBefore: false };
    for (let index = 0; index < 100; index += 1) {
      wide[`key-${index}`] = index;
    }
    expect(chooseStrandedRemedy(wide, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a case with an unexpected key', () => {
    expect(chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: false, extra: 1 }, true, isProxy)).toEqual(
      ASK_OPERATOR,
    );
  });

  it('refuses a case carrying a prototype-polluting key', () => {
    const polluted: Record<string, unknown> = { cause: 'no-seat', requeuedBefore: false };
    Object.defineProperty(polluted, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(chooseStrandedRemedy(polluted, true, isProxy)).toEqual(ASK_OPERATOR);
    expect(chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: false, constructor: 1 }, true, isProxy)).toEqual(
      ASK_OPERATOR,
    );
    expect(chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: false, prototype: 1 }, true, isProxy)).toEqual(
      ASK_OPERATOR,
    );
    // Nothing was written to a prototype.
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect((Object.prototype as unknown as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('refuses a case that is missing its cause', () => {
    expect(chooseStrandedRemedy({ requeuedBefore: false }, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a case that is missing requeuedBefore', () => {
    expect(chooseStrandedRemedy({ cause: 'no-seat' }, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a getter and never runs it', () => {
    let ran = false;
    const withGetter = {
      get cause(): string {
        ran = true;
        return 'no-seat';
      },
      requeuedBefore: false,
    };
    expect(chooseStrandedRemedy(withGetter, true, isProxy)).toEqual(ASK_OPERATOR);
    expect(ran).toBe(false);
  });

  it('refuses a Proxy before any other operation', () => {
    let traps = 0;
    const proxy = new Proxy(
      { cause: 'no-seat', requeuedBefore: false },
      {
        get: () => {
          traps += 1;
          return undefined;
        },
        getOwnPropertyDescriptor: () => {
          traps += 1;
          return undefined;
        },
        ownKeys: () => {
          traps += 1;
          return [];
        },
        getPrototypeOf: () => {
          traps += 1;
          return Object.prototype;
        },
      },
    );
    expect(chooseStrandedRemedy(proxy, true, isProxy)).toEqual(ASK_OPERATOR);
    // The detector ran first: no trap of the hostile object was ever invoked.
    expect(traps).toBe(0);
  });

  it('refuses a case whose requeuedBefore is not a boolean', () => {
    expect(chooseStrandedRemedy({ cause: 'merged-elsewhere', requeuedBefore: 'no' }, true, isProxy)).toEqual(
      ASK_OPERATOR,
    );
    expect(chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: 'no' }, true, isProxy)).toEqual(ASK_OPERATOR);
    expect(chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: 0 }, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a cause longer than the bound', () => {
    expect(chooseStrandedRemedy({ cause: 'x'.repeat(200), requeuedBefore: false }, true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('refuses a case whose prototype is not the plain one', () => {
    class Case {
      public readonly cause = 'no-seat';
      public readonly requeuedBefore = false;
    }
    expect(chooseStrandedRemedy(new Case(), true, isProxy)).toEqual(ASK_OPERATOR);
  });

  it('snapshots the case and flag once each without a later enumeration', () => {
    const strandedCase = { cause: 'no-seat', requeuedBefore: false };
    const snapshot = vi.mocked(snapshotPlainData);
    snapshot.mockClear();
    const ownKeys = vi.spyOn(Reflect, 'ownKeys');
    const objectKeys = vi.spyOn(Object, 'keys');
    try {
      const result = chooseStrandedRemedy(strandedCase, true, isProxy);

      expect(result).toEqual({ remedy: 'requeue', mode: 'apply' });
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(snapshot.mock.calls[0]?.[0]).toBe(strandedCase);
      expect(snapshot.mock.calls[1]?.[0]).toBe(true);
      expect(ownKeys.mock.calls.filter(([target]) => target === strandedCase)).toHaveLength(1);
      expect(objectKeys).not.toHaveBeenCalled();
    } finally {
      ownKeys.mockRestore();
      objectKeys.mockRestore();
    }
  });

  it('snapshots both untrusted inputs when the case is malformed', () => {
    const strandedCase = { cause: 'no-seat' };
    const applyEnabled = 'not-a-boolean';
    const snapshot = vi.mocked(snapshotPlainData);
    snapshot.mockClear();

    expect(chooseStrandedRemedy(strandedCase, applyEnabled, isProxy)).toEqual(ASK_OPERATOR);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(snapshot.mock.calls[0]?.[0]).toBe(strandedCase);
    expect(snapshot.mock.calls[1]?.[0]).toBe(applyEnabled);
  });

  it('refuses a detector that is not a function', () => {
    expect(
      chooseStrandedRemedy({ cause: 'no-seat', requeuedBefore: false }, true, undefined as unknown as IsProxy),
    ).toEqual(ASK_OPERATOR);
  });
});
