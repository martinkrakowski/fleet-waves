import { DEFAULT_PLAIN_DATA_LIMITS } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { describe, expect, it, vi } from 'vitest';

import {
  authorityEventForBreakGlass,
  authorityEventForKeyChange,
  authorityEventForMembershipChange,
} from '../authority-event-mapping.js';

/**
 * The trusted detector every builder call passes: no test input is a Proxy.
 * The builders require a detector — there is no default that fails open.
 */
const detectNothing: IsProxy = () => false;

/** An event id built at runtime, never a literal. */
function eventId(seed: number): string {
  return `membership:${`${seed % 10}`.repeat(8)}`;
}

/** A valid actor: letters, dots and digits, built at runtime. */
function actor(seed: string): string {
  return `op.${seed}`;
}

/** A zoned ISO time, built at runtime from parts. */
function atIso(day: number): string {
  return `2026-01-${`${day}`.padStart(2, '0')}T12:00:00Z`;
}

/** A 64-character lowercase-hex digest, built at runtime. */
function digest(): string {
  return 'ab'.repeat(32);
}

/** A raw break-glass reason, which must never reach an emitted event. */
const RAW_REASON = 'Escalation for client account ref 7741: urgent production access';

const MEMBERSHIP_KEYS = ['actor', 'afterRevision', 'atIso', 'beforeRevision', 'eventId', 'kind', 'organizationId'];

function validMembershipInput(): Record<string, unknown> {
  return {
    eventId: eventId(1),
    actor: actor('lane'),
    organizationId: null,
    atIso: atIso(2),
    beforeRevision: 'rev-1',
    afterRevision: 'rev-2',
  };
}

function validBreakGlassInput(): Record<string, unknown> {
  return { ...validMembershipInput(), reasonDigest: digest() };
}

/** An input whose six event fields are all distinct, so a fixed-output builder cannot match it. */
function distinctMembershipInput(tag: string): {
  eventId: string;
  actor: string;
  organizationId: string;
  atIso: string;
  beforeRevision: string;
  afterRevision: string;
} {
  return {
    eventId: `evt-${tag}-7f3a`,
    actor: `ops.${tag}-lead`,
    organizationId: `org-${tag}-42`,
    atIso: '2026-03-04T05:06:07Z',
    beforeRevision: `before-${tag}-11`,
    afterRevision: `after-${tag}-22`,
  };
}

/** A 64-character lowercase-hex digest distinct from {@link digest}, built at runtime. */
function distinctDigest(): string {
  return '5c'.repeat(32);
}

function membershipWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...validMembershipInput(), ...overrides };
}

function breakGlassWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...validBreakGlassInput(), ...overrides };
}

describe('authority event builders', () => {
  it('builds a frozen seven-key membership-change event carrying both revisions', () => {
    const result = authorityEventForMembershipChange(validMembershipInput(), detectNothing);
    expect(result).toEqual({
      ok: true,
      event: {
        eventId: eventId(1),
        kind: 'membership-change',
        actor: actor('lane'),
        organizationId: null,
        atIso: atIso(2),
        beforeRevision: 'rev-1',
        afterRevision: 'rev-2',
      },
    });
    if (!result.ok) {
      return;
    }
    expect(Object.keys(result.event).sort()).toEqual(MEMBERSHIP_KEYS);
    expect(Object.isFrozen(result.event)).toBe(true);
  });

  it('builds a frozen seven-key key-change event with no key-material field', () => {
    const input = distinctMembershipInput('key');
    const result = authorityEventForKeyChange(input, detectNothing);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.event.kind).toBe('key-change');
    expect(Object.keys(result.event).sort()).toEqual(MEMBERSHIP_KEYS);
    expect(result.event.eventId).toBe(input.eventId);
    expect(result.event.actor).toBe(input.actor);
    expect(result.event.organizationId).toBe(input.organizationId);
    expect(result.event.atIso).toBe(input.atIso);
    expect(result.event.beforeRevision).toBe(input.beforeRevision);
    expect(result.event.afterRevision).toBe(input.afterRevision);
    expect(Object.isFrozen(result.event)).toBe(true);
    // A key-change input carrying key material is refused, and the sentinel
    // secret never appears in the serialized refusal or the accepted event.
    const secretSentinel = ['fixture', 'value', 'not', 'real', '7741'].join('-');
    const withSecret = authorityEventForKeyChange({ ...input, wrappedKey: secretSentinel }, detectNothing);
    expect(withSecret).toEqual({ ok: false, reason: 'invalid-input' });
    expect(JSON.stringify(withSecret)).not.toContain(secretSentinel);
    expect(JSON.stringify(result)).not.toContain(secretSentinel);
  });

  it('builds a frozen seven-key operator-access event that never emits reasonDigest or reason text', () => {
    expect(authorityEventForBreakGlass({ ...validBreakGlassInput(), reason: RAW_REASON }, detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const input = { ...distinctMembershipInput('access'), reasonDigest: distinctDigest() };
    const accepted = authorityEventForBreakGlass(input, detectNothing);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) {
      return;
    }
    expect(accepted.event.kind).toBe('operator-access');
    expect(Object.keys(accepted.event).sort()).toEqual(MEMBERSHIP_KEYS);
    expect(accepted.event.eventId).toBe(input.eventId);
    expect(accepted.event.actor).toBe(input.actor);
    expect(accepted.event.organizationId).toBe(input.organizationId);
    expect(accepted.event.atIso).toBe(input.atIso);
    expect(accepted.event.beforeRevision).toBe(input.beforeRevision);
    expect(accepted.event.afterRevision).toBe(input.afterRevision);
    expect(Object.isFrozen(accepted.event)).toBe(true);
    const serialized = JSON.stringify(accepted);
    expect(serialized).not.toContain('reasonDigest');
    expect(serialized).not.toContain(input.reasonDigest);
  });

  it('preserves beforeRevision and afterRevision, including null on either side', () => {
    const created = authorityEventForMembershipChange(membershipWith({ beforeRevision: null, afterRevision: 'rev-9' }), detectNothing);
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.event.beforeRevision).toBeNull();
      expect(created.event.afterRevision).toBe('rev-9');
    }
    const removed = authorityEventForKeyChange(membershipWith({ beforeRevision: 'rev-3', afterRevision: null }), detectNothing);
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.event.beforeRevision).toBe('rev-3');
      expect(removed.event.afterRevision).toBeNull();
    }
  });

  it('never reads a clock while building', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      authorityEventForMembershipChange(validMembershipInput(), detectNothing);
      authorityEventForKeyChange(validMembershipInput(), detectNothing);
      authorityEventForBreakGlass(validBreakGlassInput(), detectNothing);
      authorityEventForMembershipChange(null, detectNothing);
      authorityEventForBreakGlass(breakGlassWith({ atIso: 'not-a-time' }), detectNothing);
      expect(now).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('refuses null, undefined, primitives, arrays, array-likes, and sparse holes with invalid-input', () => {
    const sparse: unknown[] = [];
    sparse[2] = validMembershipInput();
    const arrayLike = { ...validMembershipInput(), length: 1, 0: 'a' };
    const inputs: unknown[] = [null, undefined, 0, 1.5, false, 'plain text', Symbol('s'), 10n, [validMembershipInput()], sparse, arrayLike];
    for (const input of inputs) {
      expect(authorityEventForMembershipChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(authorityEventForKeyChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(authorityEventForBreakGlass(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses a sparse array nested inside a field with invalid-input', () => {
    const nestedSparse: unknown[] = [];
    nestedSparse[1] = 'op.alice';
    for (const field of ['actor', 'organizationId', 'beforeRevision']) {
      const input = { ...validMembershipInput(), [field]: nestedSparse };
      expect(authorityEventForMembershipChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(authorityEventForKeyChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    const digestInput = { ...validBreakGlassInput(), actor: nestedSparse };
    expect(authorityEventForBreakGlass(digestInput, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('refuses functions, Maps, Sets, Dates and other non-plain objects with invalid-input', () => {
    const inputs: unknown[] = [() => validMembershipInput(), new Map(), new Set(), new Date(0), Object.create(validMembershipInput())];
    for (const input of inputs) {
      expect(authorityEventForKeyChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(authorityEventForBreakGlass(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    expect(authorityEventForKeyChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses enormous length inputs without walking elements', () => {
    const wide: unknown[] = [];
    wide.length = DEFAULT_PLAIN_DATA_LIMITS.maxArrayLength + 1;
    expect(authorityEventForMembershipChange(wide, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    let elementReads = 0;
    const lying = Object.assign(Object.create(Array.prototype), validMembershipInput(), {
      length: Number.MAX_SAFE_INTEGER,
    });
    Object.defineProperty(lying, 0, {
      get() {
        elementReads += 1;
        return 'a';
      },
      enumerable: true,
    });
    expect(authorityEventForKeyChange(lying, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(elementReads).toBe(0);
    expect(authorityEventForKeyChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses getter properties without invoking them', () => {
    let getterRan = false;
    const input = Object.defineProperties({}, {
      eventId: { value: eventId(1), enumerable: true },
      actor: {
        get() {
          getterRan = true;
          return actor('lane');
        },
        enumerable: true,
      },
      organizationId: { value: null, enumerable: true },
      atIso: { value: atIso(2), enumerable: true },
      beforeRevision: { value: null, enumerable: true },
      afterRevision: { value: null, enumerable: true },
    });
    expect(authorityEventForMembershipChange(input, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(getterRan).toBe(false);
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses Proxy inputs via isProxy detector and revoked or throwing Proxies', () => {
    const live = new Proxy(validBreakGlassInput(), {});
    const detectsProxy: IsProxy = (value) => value === live;
    expect(authorityEventForBreakGlass(live, detectsProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForBreakGlass(validBreakGlassInput(), detectsProxy).ok).toBe(true);

    const { proxy, revoke } = Proxy.revocable(validMembershipInput(), {});
    revoke();
    expect(authorityEventForMembershipChange(proxy, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    const throwing = new Proxy(validMembershipInput(), {
      ownKeys() {
        throw new Error('trap');
      },
    });
    expect(authorityEventForMembershipChange(throwing, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses non-function or throwing isProxy detector with invalid-input and defaults an omitted detector to () => false', () => {
    // The domain boundary default: omitting the detector behaves as `() => false`.
    expect(authorityEventForMembershipChange(validMembershipInput()).ok).toBe(true);
    expect(authorityEventForKeyChange(validMembershipInput()).ok).toBe(true);
    expect(authorityEventForBreakGlass(validBreakGlassInput()).ok).toBe(true);

    const notAFunction = 'detector' as unknown as IsProxy;
    expect(authorityEventForKeyChange(validMembershipInput(), notAFunction)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    const throwing: IsProxy = () => {
      throw new Error('detector');
    };
    expect(authorityEventForKeyChange(validMembershipInput(), throwing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForKeyChange(validMembershipInput(), () => false).ok).toBe(true);
  });

  it('refuses prototype-polluting, symbol, non-enumerable, missing, and extra keys including secret or raw reason fields', () => {
    // JSON.parse is the one way an own `__proto__` key reaches an object.
    const protoKey = JSON.parse(`{"__proto__":1,"eventId":"x","actor":"y","organizationId":null,"atIso":"z","beforeRevision":null,"afterRevision":null}`);
    expect(authorityEventForMembershipChange(protoKey, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    const constructorKey = JSON.parse(`{"constructor":1,"eventId":"x","actor":"y","organizationId":null,"atIso":"z","beforeRevision":null,"afterRevision":null}`);
    expect(authorityEventForMembershipChange(constructorKey, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    const prototypeKey = JSON.parse(`{"prototype":1,"eventId":"x","actor":"y","organizationId":null,"atIso":"z","beforeRevision":null,"afterRevision":null}`);
    expect(authorityEventForMembershipChange(prototypeKey, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    const symbolKeyed = { ...validMembershipInput(), [Symbol('s')]: 1 };
    expect(authorityEventForMembershipChange(symbolKeyed, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    const hidden = validMembershipInput();
    Object.defineProperty(hidden, 'actor', { value: actor('lane'), enumerable: false });
    expect(authorityEventForMembershipChange(hidden, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    for (const key of ['eventId', 'actor', 'organizationId', 'atIso', 'beforeRevision', 'afterRevision']) {
      const missing = validMembershipInput();
      delete missing[key];
      expect(authorityEventForMembershipChange(missing, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    const missingDigest = validBreakGlassInput();
    delete missingDigest.reasonDigest;
    expect(authorityEventForBreakGlass(missingDigest, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });

    expect(authorityEventForKeyChange(membershipWith({ secret: 'x'.repeat(8) }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForKeyChange(membershipWith({ wrappedKey: 'x'.repeat(8) }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange(membershipWith({ reason: RAW_REASON }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange(membershipWith({ reasonDigest: digest() }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses over-wide inputs beyond the key bound with invalid-input', () => {
    const wide = validMembershipInput();
    for (let index = 0; index <= DEFAULT_PLAIN_DATA_LIMITS.maxKeys; index += 1) {
      wide[`extra${index}`] = index;
    }
    expect(authorityEventForMembershipChange(wide, detectNothing)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses invalid eventId without echoing input', () => {
    expect(authorityEventForMembershipChange(membershipWith({ eventId: '' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ eventId: 7 }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ eventId: 'e'.repeat(129) }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ eventId: 'bad\u0007id' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-event-id',
    });
    // An eventId past the snapshot's string bound is refused on its field path.
    const oversizedText = 'x'.repeat(DEFAULT_PLAIN_DATA_LIMITS.maxStringLength + 1);
    const oversized = authorityEventForMembershipChange(membershipWith({ eventId: oversizedText }), detectNothing);
    expect(oversized).toEqual({ ok: false, reason: 'invalid-event-id' });
    expect(JSON.stringify(oversized)).not.toContain('xxxxxxxx');
    const echoed = authorityEventForMembershipChange(membershipWith({ eventId: `bad\u0007${'k'.repeat(40)}` }), detectNothing);
    expect(JSON.stringify(echoed)).not.toContain('k'.repeat(40));
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses invalid actor without echoing input', () => {
    expect(authorityEventForKeyChange(membershipWith({ actor: '' }), detectNothing)).toEqual({ ok: false, reason: 'invalid-actor' });
    expect(authorityEventForKeyChange(membershipWith({ actor: 7 }), detectNothing)).toEqual({ ok: false, reason: 'invalid-actor' });
    expect(authorityEventForKeyChange(membershipWith({ actor: 'a'.repeat(129) }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-actor',
    });
    const colonRejected = authorityEventForKeyChange(membershipWith({ actor: 'op:leaked-actor-text' }), detectNothing);
    expect(colonRejected).toEqual({ ok: false, reason: 'invalid-actor' });
    expect(JSON.stringify(colonRejected)).not.toContain('leaked-actor-text');
    expect(authorityEventForKeyChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses invalid organizationId without echoing input', () => {
    expect(authorityEventForMembershipChange(membershipWith({ organizationId: '' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ organizationId: 7 }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ organizationId: undefined }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    expect(authorityEventForMembershipChange(membershipWith({ organizationId: 'o'.repeat(129) }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-organization-id',
    });
    const controlled = authorityEventForMembershipChange(membershipWith({ organizationId: 'bad\u0007org-secretname' }), detectNothing);
    expect(controlled).toEqual({ ok: false, reason: 'invalid-organization-id' });
    expect(JSON.stringify(controlled)).not.toContain('secretname');
    expect(authorityEventForMembershipChange(membershipWith({ organizationId: 'org-x' }), detectNothing).ok).toBe(true);
  });

  it('refuses invalid or unzoned atIso without echoing input', () => {
    expect(authorityEventForMembershipChange(membershipWith({ atIso: '2026-01-02T12:00:00' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(membershipWith({ atIso: 'not-a-time' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(membershipWith({ atIso: 7 }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(membershipWith({ atIso: `${atIso(2)}${'0'.repeat(60)}` }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(membershipWith({ atIso: '2026-02-30T12:00:00Z' }), detectNothing)).toEqual({
      ok: false,
      reason: 'invalid-at-iso',
    });
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses invalid beforeRevision or afterRevision without echoing input', () => {
    for (const field of ['beforeRevision', 'afterRevision']) {
      expect(authorityEventForMembershipChange(membershipWith({ [field]: '' }), detectNothing)).toEqual({
        ok: false,
        reason: 'invalid-revision',
      });
      expect(authorityEventForMembershipChange(membershipWith({ [field]: 7 }), detectNothing)).toEqual({
        ok: false,
        reason: 'invalid-revision',
      });
      expect(authorityEventForMembershipChange(membershipWith({ [field]: undefined }), detectNothing)).toEqual({
        ok: false,
        reason: 'invalid-revision',
      });
      expect(authorityEventForMembershipChange(membershipWith({ [field]: 'r'.repeat(129) }), detectNothing)).toEqual({
        ok: false,
        reason: 'invalid-revision',
      });
      const controlled = authorityEventForMembershipChange(membershipWith({ [field]: 'bad\nrev-leaked-token' }), detectNothing);
      expect(controlled).toEqual({ ok: false, reason: 'invalid-revision' });
      expect(JSON.stringify(controlled)).not.toContain('leaked-token');
    }
    expect(authorityEventForMembershipChange(validMembershipInput(), detectNothing).ok).toBe(true);
  });

  it('refuses non-digest or raw reason text on break-glass without echoing input and never emits reasonDigest', () => {
    const rejected = [
      'AB'.repeat(32),
      'zz'.repeat(32),
      'ab'.repeat(31),
      'ab'.repeat(33),
      7,
      RAW_REASON,
    ];
    for (const reasonDigest of rejected) {
      const result = authorityEventForBreakGlass(breakGlassWith({ reasonDigest }), detectNothing);
      expect(result).toEqual({ ok: false, reason: 'invalid-reason-digest' });
      expect(JSON.stringify(result)).not.toContain('client account ref');
    }
    const accepted = authorityEventForBreakGlass(breakGlassWith({ reasonDigest: digest() }), detectNothing);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(JSON.stringify(accepted)).not.toContain(digest());
      expect('reasonDigest' in accepted.event).toBe(false);
    }
  });
});
