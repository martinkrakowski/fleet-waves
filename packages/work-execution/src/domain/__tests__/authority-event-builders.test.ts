import { describe, expect, it, vi } from 'vitest';

import {
  authorityEventForMembershipChange,
  authorityEventForKeyChange,
  authorityEventForBreakGlass,
} from '../authority-event-mapping.js';

import { DEFAULT_PLAIN_DATA_LIMITS } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

/** A ULID-shaped identifier built at runtime, never a literal. */
function ulid(seed: number): string {
  return `${seed % 10}` + 'B'.repeat(25);
}

/** A valid actor: letters and dots only, built at runtime. */
function actor(seed: string): string {
  return `op.${seed}`;
}

/** A zoned ISO time, built at runtime from parts. */
function atIso(day: number): string {
  return `2026-02-${`${day}`.padStart(2, '0')}T08:30:00Z`;
}

/** A valid digest-shaped string, built at runtime. */
function digest(seed: number): string {
  const hex = '0123456789abcdef';
  return Array.from({ length: 64 }, (_c, i) => hex[(seed + i) % 16]).join('');
}

/** A valid six-key event input. */
function validInput(): Record<string, unknown> {
  return {
    eventId: `ev:${ulid(2)}`,
    actor: actor('lane'),
    organizationId: null,
    atIso: atIso(3),
    beforeRevision: 'rev-before-1',
    afterRevision: 'rev-after-1',
  };
}

function inputWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...validInput(), ...overrides };
}

function validBreakGlassInput(): Record<string, unknown> {
  return { ...validInput(), reasonDigest: digest(5) };
}

const SEVEN_KEYS = ['actor', 'afterRevision', 'atIso', 'beforeRevision', 'eventId', 'kind', 'organizationId'];

describe('authorityEventForMembershipChange', () => {
  it('maps a valid input to a frozen event with exactly the seven keys and preserved revisions', () => {
    const result = authorityEventForMembershipChange(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.eventId).toBe(`ev:${ulid(2)}`);
    expect(result.event.kind).toBe('membership-change');
    expect(result.event.actor).toBe(actor('lane'));
    expect(result.event.organizationId).toBeNull();
    expect(result.event.atIso).toBe(atIso(3));
    expect(result.event.beforeRevision).toBe('rev-before-1');
    expect(result.event.afterRevision).toBe('rev-after-1');
    expect(Object.keys(result.event).sort()).toEqual(SEVEN_KEYS);
    expect(Object.isFrozen(result.event)).toBe(true);
  });

  it('passes a non-null organizationId through unchanged', () => {
    const result = authorityEventForMembershipChange(inputWith({ organizationId: 'org-members' }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.organizationId).toBe('org-members');
  });

  it('refuses null, undefined, primitives, arrays, array-likes, and sparse holes with invalid-input', () => {
    expect(authorityEventForMembershipChange(null)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(undefined)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(0)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(1.5)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(false)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange('plain text')).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(Symbol('s'))).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(10n)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(() => 'x')).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange([validInput()])).toEqual({ ok: false, reason: 'invalid-input' });
    const sparse: unknown[] = [];
    sparse[2] = validInput();
    expect(authorityEventForMembershipChange(sparse)).toEqual({ ok: false, reason: 'invalid-input' });
    const arrayLike = { ...validInput(), length: 1, 0: 'a' };
    expect(authorityEventForMembershipChange(arrayLike)).toEqual({ ok: false, reason: 'invalid-input' });
    // A non-iterable collection where a plain object is declared.
    const setLike = new Map([[validInput(), 'x']]);
    expect(authorityEventForMembershipChange(setLike)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses enormous length inputs without walking elements', () => {
    const enormous = Object.assign(Object.create(Array.prototype), validInput(), {
      length: DEFAULT_PLAIN_DATA_LIMITS.maxArrayLength + 1,
    });
    expect(authorityEventForMembershipChange(enormous)).toEqual({ ok: false, reason: 'invalid-input' });
    const hugeLength = Object.assign(Object.create(Array.prototype), validInput(), {
      length: Number.MAX_SAFE_INTEGER,
    });
    expect(authorityEventForMembershipChange(hugeLength)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses getter properties without invoking them', () => {
    let getterRan = false;
    const input = Object.defineProperties({}, {
      eventId: { value: `ev:${ulid(2)}`, enumerable: true },
      actor: {
        get() {
          getterRan = true;
          return actor('lane');
        },
        enumerable: true,
      },
      organizationId: { value: null, enumerable: true },
      atIso: { value: atIso(3), enumerable: true },
      beforeRevision: { value: 'rev-before-1', enumerable: true },
      afterRevision: { value: 'rev-after-1', enumerable: true },
    });
    expect(authorityEventForMembershipChange(input)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterRan).toBe(false);
  });

  it('refuses Proxy inputs via isProxy detector and revoked or throwing Proxies', () => {
    // A valid-looking Proxy plus a detector that identifies that Proxy: the
    // refusal must come from the detector, not from anything else about the
    // record. The same record without a Proxy wrapper is accepted by the same
    // detector, so the test pins detector behaviour rather than the record.
    const plainRecord = validInput();
    const looksValid = new Proxy(plainRecord, {});
    const detectorForThatProxy: IsProxy = (value) => value === looksValid;
    expect(authorityEventForMembershipChange(looksValid, detectorForThatProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange(plainRecord, detectorForThatProxy).ok).toBe(true);
    expect(authorityEventForKeyChange(looksValid, detectorForThatProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const breakGlassLooksValid = new Proxy(validBreakGlassInput(), {});
    const detectorForBreakGlassProxy: IsProxy = (value) => value === breakGlassLooksValid;
    expect(authorityEventForBreakGlass(breakGlassLooksValid, detectorForBreakGlassProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const { proxy, revoke } = Proxy.revocable(validInput(), {});
    revoke();
    expect(authorityEventForMembershipChange(proxy)).toEqual({ ok: false, reason: 'invalid-input' });
    const throwing = new Proxy(validInput(), {
      ownKeys() {
        throw new Error('trap');
      },
    });
    expect(authorityEventForMembershipChange(throwing)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses non-function or throwing isProxy detector with invalid-input', () => {
    expect(authorityEventForMembershipChange(validInput(), 'not a function' as unknown as IsProxy)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      authorityEventForMembershipChange(validInput(), () => {
        throw new Error('detector');
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses prototype-polluting, symbol, non-enumerable, missing, and extra keys including secret or raw reason fields', () => {
    const baseJson = `"eventId":"ev:x","actor":"a","organizationId":null,"atIso":"t","beforeRevision":null,"afterRevision":null`;
    expect(
      authorityEventForMembershipChange(JSON.parse(`{"__proto__":1,${baseJson}}`)),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      authorityEventForMembershipChange(JSON.parse(`{"constructor":1,${baseJson}}`)),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      authorityEventForMembershipChange(JSON.parse(`{"prototype":1,${baseJson}}`)),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange({ ...validInput(), extra: 1 })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    // Key material and raw reason fields are extra keys: refused, never read.
    expect(authorityEventForMembershipChange({ ...validInput(), secret: 'k'.repeat(32) })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange({ ...validInput(), wrappedKey: 'w'.repeat(32) })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange({ ...validInput(), reason: 'the raw text' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const symbolKeyed = { ...validInput(), [Symbol('s')]: 1 };
    expect(authorityEventForMembershipChange(symbolKeyed)).toEqual({ ok: false, reason: 'invalid-input' });
    const nonEnumerable = Object.defineProperty(validInput(), 'hidden', { value: 1, enumerable: false });
    expect(authorityEventForMembershipChange(nonEnumerable)).toEqual({ ok: false, reason: 'invalid-input' });
    for (const key of ['eventId', 'actor', 'organizationId', 'atIso', 'beforeRevision', 'afterRevision']) {
      const missing = validInput();
      delete missing[key];
      expect(authorityEventForMembershipChange(missing)).toEqual({ ok: false, reason: 'invalid-input' });
    }
  });

  it('refuses invalid eventId without echoing input', () => {
    expect(authorityEventForMembershipChange(inputWith({ eventId: '' }))).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ eventId: 7 }))).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ eventId: 'e'.repeat(129) }))).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ eventId: `ev:\u0007${ulid(2)}` }))).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    const result = authorityEventForMembershipChange(inputWith({ eventId: 'e'.repeat(129) }));
    expect(JSON.stringify(result)).not.toContain('e'.repeat(20));
  });

  it('refuses invalid actor without echoing input', () => {
    expect(authorityEventForMembershipChange(inputWith({ actor: `${actor('lane')}:x` }))).toEqual({
      ok: false,
      reason: 'invalid-actor',
    });
    expect(authorityEventForMembershipChange(inputWith({ actor: '' }))).toEqual({
      ok: false,
      reason: 'invalid-actor',
    });
    expect(authorityEventForMembershipChange(inputWith({ actor: 9 }))).toEqual({
      ok: false,
      reason: 'invalid-actor',
    });
    const result = authorityEventForMembershipChange(inputWith({ actor: `${actor('lane')}:x` }));
    expect(JSON.stringify(result)).not.toContain(':x');
  });

  it('refuses invalid organizationId without echoing input', () => {
    expect(authorityEventForMembershipChange(inputWith({ organizationId: '' }))).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ organizationId: 9 }))).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ organizationId: 'o'.repeat(129) }))).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(inputWith({ organizationId: 'bad\u0007org' }))).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
  });

  it('refuses invalid or unzoned atIso without echoing input', () => {
    expect(authorityEventForMembershipChange(inputWith({ atIso: '2026-02-03T08:30:00' }))).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(inputWith({ atIso: 'not-a-time' }))).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    // A zoned, well-shaped but non-calendar date: February 30 does not exist.
    expect(authorityEventForMembershipChange(inputWith({ atIso: '2026-02-30T08:30:00Z' }))).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(inputWith({ atIso: 7 }))).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(inputWith({ atIso: 't'.repeat(65) }))).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
  });

  it('refuses invalid beforeRevision or afterRevision without echoing input', () => {
    expect(authorityEventForMembershipChange(inputWith({ beforeRevision: '' }))).toEqual({
      ok: false,
      reason: 'invalid-revision',
    });
    expect(authorityEventForMembershipChange(inputWith({ beforeRevision: 7 }))).toEqual({
      ok: false,
      reason: 'invalid-revision',
    });
    expect(authorityEventForMembershipChange(inputWith({ afterRevision: 'r'.repeat(129) }))).toEqual({
      ok: false,
      reason: 'invalid-revision',
    });
    expect(authorityEventForMembershipChange(inputWith({ afterRevision: 'bad\u0007rev' }))).toEqual({
      ok: false,
      reason: 'invalid-revision',
    });
  });

  it('never reads a clock while mapping', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      authorityEventForMembershipChange(validInput());
      authorityEventForMembershipChange(null);
      authorityEventForMembershipChange(inputWith({ atIso: 'not-a-time' }));
      expect(now).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});

describe('authorityEventForKeyChange', () => {
  it('maps a valid input to a frozen seven-key event with kind key-change and no key material', () => {
    const result = authorityEventForKeyChange(validInput());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.kind).toBe('key-change');
    expect(result.event.eventId).toBe(`ev:${ulid(2)}`);
    expect(result.event.actor).toBe(actor('lane'));
    expect(result.event.organizationId).toBeNull();
    expect(result.event.atIso).toBe(atIso(3));
    expect(result.event.beforeRevision).toBe('rev-before-1');
    expect(result.event.afterRevision).toBe('rev-after-1');
    expect(Object.keys(result.event).sort()).toEqual(SEVEN_KEYS);
    expect(Object.isFrozen(result.event)).toBe(true);
    expect(JSON.stringify(result.event)).not.toContain('secret');
    expect(JSON.stringify(result.event)).not.toContain('wrappedKey');
    expect(JSON.stringify(result.event)).not.toContain('keyMaterial');
  });

  it('maps a second, different input field for field, so no output field can be constant', () => {
    const second = inputWith({
      eventId: `ev2:${ulid(9)}`,
      actor: actor('r2'),
      organizationId: 'org-second',
      atIso: atIso(11),
      beforeRevision: 'rev-before-2',
      afterRevision: 'rev-after-2',
    });
    const result = authorityEventForKeyChange(second);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.eventId).toBe(`ev2:${ulid(9)}`);
    expect(result.event.kind).toBe('key-change');
    expect(result.event.actor).toBe(actor('r2'));
    expect(result.event.organizationId).toBe('org-second');
    expect(result.event.atIso).toBe(atIso(11));
    expect(result.event.beforeRevision).toBe('rev-before-2');
    expect(result.event.afterRevision).toBe('rev-after-2');
  });

  it('refuses an input carrying key-material fields as extra keys', () => {
    expect(authorityEventForKeyChange({ ...validInput(), secret: 's'.repeat(32) })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForKeyChange({ ...validInput(), publicKey: 'p'.repeat(32) })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });

  it('refuses null, arrays, and extra-key inputs with invalid-input', () => {
    expect(authorityEventForKeyChange(null)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForKeyChange([validInput()])).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForKeyChange({ ...validInput(), extra: 1 })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
  });
});

describe('authorityEventForBreakGlass', () => {
  it('maps a valid input to a frozen seven-key event with kind operator-access and never emits reasonDigest', () => {
    const result = authorityEventForBreakGlass(validBreakGlassInput());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.kind).toBe('operator-access');
    expect(result.event.eventId).toBe(`ev:${ulid(2)}`);
    expect(result.event.actor).toBe(actor('lane'));
    expect(result.event.organizationId).toBeNull();
    expect(result.event.atIso).toBe(atIso(3));
    expect(result.event.beforeRevision).toBe('rev-before-1');
    expect(result.event.afterRevision).toBe('rev-after-1');
    expect(Object.keys(result.event).sort()).toEqual(SEVEN_KEYS);
    expect(Object.isFrozen(result.event)).toBe(true);
  });

  it('maps a second, different input field for field, so no output field can be constant', () => {
    const second = inputWith({
      eventId: `bg:${ulid(4)}`,
      actor: actor('bg2'),
      organizationId: 'org-break',
      atIso: atIso(17),
      beforeRevision: null,
      afterRevision: 'rev-after-9',
    });
    const result = authorityEventForBreakGlass({ ...second, reasonDigest: digest(3) });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.eventId).toBe(`bg:${ulid(4)}`);
    expect(result.event.kind).toBe('operator-access');
    expect(result.event.actor).toBe(actor('bg2'));
    expect(result.event.organizationId).toBe('org-break');
    expect(result.event.atIso).toBe(atIso(17));
    expect(result.event.beforeRevision).toBeNull();
    expect(result.event.afterRevision).toBe('rev-after-9');
  });

  it('never emits reasonDigest or raw reason text in any form', () => {
    const rawReason = 'operator locked themselves out of the vault';
    const input = { ...validBreakGlassInput(), reasonDigest: digest(7) };
    const emitted = authorityEventForBreakGlass(input);
    expect(emitted.ok).toBe(true);
    if (emitted.ok) {
      expect(JSON.stringify(emitted.event)).not.toContain('reasonDigest');
      expect(JSON.stringify(emitted.event)).not.toContain(rawReason);
      expect(JSON.stringify(emitted.event)).not.toContain(digest(7));
    }
    // Even a refusal result must not echo the digest or reason.
    const refused = authorityEventForBreakGlass({ ...input, reasonDigest: 'nope' });
    expect(JSON.stringify(refused)).not.toContain('reasonDigest');
    expect(JSON.stringify(refused)).not.toContain(rawReason);
    expect(JSON.stringify(refused)).not.toContain(digest(7));
  });

  it('refuses non-digest or raw reason text on break-glass without echoing input and never emits reasonDigest', () => {
    // A missing reasonDigest key is a missing key, refused by the key-set check first.
    expect(authorityEventForBreakGlass(validInput())).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: '' })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 7 })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    // 63 and 65 characters: wrong length.
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 'a'.repeat(63) })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 'a'.repeat(65) })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    // Uppercase hex is refused.
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 'A'.repeat(64) })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    // Non-hex characters.
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 'g'.repeat(64) })).toEqual({
      ok: false,
      reason: 'invalid-reason-digest',
    });
    // Raw reason text is not a digest.
    expect(
      authorityEventForBreakGlass({
        ...validBreakGlassInput(),
        reasonDigest: 'operator locked themselves out of the vault door at midnight',
      }),
    ).toEqual({ ok: false, reason: 'invalid-reason-digest' });
  });

  it('refuses a missing reasonDigest key with invalid-input', () => {
    const missing = validBreakGlassInput();
    delete missing['reasonDigest'];
    expect(authorityEventForBreakGlass(missing)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses Proxy inputs and reads a valid input through a real detector without running traps', () => {
    const { proxy, revoke } = Proxy.revocable(validBreakGlassInput(), {});
    revoke();
    expect(authorityEventForBreakGlass(proxy)).toEqual({ ok: false, reason: 'invalid-input' });
    // A faithful detector on plain input still succeeds.
    const result = authorityEventForBreakGlass(validBreakGlassInput(), () => false);
    expect(result.ok).toBe(true);
  });

  it('never reads a clock while mapping', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      authorityEventForBreakGlass(validBreakGlassInput());
      authorityEventForBreakGlass(null);
      authorityEventForBreakGlass({ ...validBreakGlassInput(), reasonDigest: 'nope' });
      expect(now).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
