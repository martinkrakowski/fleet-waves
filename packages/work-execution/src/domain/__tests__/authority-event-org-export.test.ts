import { describe, expect, it } from 'vitest';
import { types } from 'node:util';
const isProxy = types.isProxy as (value: unknown) => boolean;
import {
  exportAuthorityEventsForOrg,
  MAX_AUTHORITY_ORG_EXPORT_EVENTS,
  MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH,
  MAX_AUTHORITY_ORG_EXPORT_LINE_BYTES,
} from '../authority-event-org-export.js';

const OK_AT = '2026-11-27T10:00:00.000Z';

/** One valid event; every field overridable. */
function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventId: 'e1',
    kind: 'dispatch',
    actor: 'agent-1',
    organizationId: 'org-a',
    atIso: OK_AT,
    ...overrides,
  };
}

/** A valid export request; every part overridable. */
function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    events: [event()],
    organizationId: 'org-a',
    afterCursor: null,
    limit: 10,
    ...overrides,
  };
}

function okLines(overrides: Record<string, unknown> = {}): readonly string[] {
  const result = exportAuthorityEventsForOrg(request(overrides), isProxy);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error('expected ok');
  }
  return result.lines;
}

function refusalOf(input: unknown, detector: (value: unknown) => boolean = isProxy): string | null {
  const result = exportAuthorityEventsForOrg(input, detector);
  return result.ok ? null : result.reason;
}

describe('exportAuthorityEventsForOrg', () => {
  it('refuses null, undefined, wrong primitives, non-iterables, array-likes, sparse holes, and enormous length as invalid-input', () => {
    expect(refusalOf(null)).toBe('invalid-input');
    expect(refusalOf(undefined)).toBe('invalid-input');
    expect(refusalOf(42)).toBe('invalid-input');
    expect(refusalOf(true)).toBe('invalid-input');
    expect(refusalOf('events')).toBe('invalid-input');
    expect(refusalOf(Symbol.iterator)).toBe('invalid-input');
    expect(refusalOf(10n)).toBe('invalid-input');
    // A non-iterable non-array object standing in for the events array.
    expect(refusalOf(request({ events: { 0: event(), length: 1 } }))).toBe('invalid-input');
    // An array-like: `length` and the index keys are extra own keys.
    expect(refusalOf(request({ events: Object.assign([event()], { length: 2 }) }))).toBe('invalid-input');
    // A sparse hole.
    const hole: unknown[] = [event()];
    hole[2] = event();
    expect(refusalOf(request({ events: hole }))).toBe('invalid-input');
    // An enormous length past the exported cap.
    const huge: unknown[] = new Array(MAX_AUTHORITY_ORG_EXPORT_EVENTS + 1).fill(event());
    expect(refusalOf(request({ events: huge }))).toBe('invalid-input');
  });

  it('refuses Proxy, getter without invoking it, and sparse hole inputs as invalid-input', () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'events', {
      get() {
        throw new Error('getter must never run');
      },
      enumerable: true,
    });
    hostile['organizationId'] = 'org-a';
    hostile['afterCursor'] = null;
    hostile['limit'] = 10;
    expect(refusalOf(hostile)).toBe('invalid-input');
    // A Proxy is refused through the detector, and a Proxy whose trap throws
    // (a revoked proxy) is still a typed refusal.
    const proxy = new Proxy(request(), {});
    expect(refusalOf(proxy)).toBe('invalid-input');
    const revoked = Proxy.revocable(request(), {});
    revoked.revoke();
    expect(refusalOf(revoked.proxy)).toBe('invalid-input');
  });

  it('refuses arrays carrying own symbol keys, non-enumerable own keys, or extra properties as invalid-input', () => {
    const symbolKeyed: unknown[] = [event()];
    Object.defineProperty(symbolKeyed, 'extra', { value: 1, enumerable: true });
    expect(refusalOf(request({ events: symbolKeyed }))).toBe('invalid-input');
    const sym = Symbol('tag');
    const withSymbol: unknown[] = [event()];
    Object.defineProperty(withSymbol, sym, { value: 1, enumerable: true });
    expect(refusalOf(request({ events: withSymbol }))).toBe('invalid-input');
    const nonEnumerable: unknown[] = [event()];
    Object.defineProperty(nonEnumerable, 0, { value: event(), enumerable: false });
    expect(refusalOf(request({ events: nonEnumerable }))).toBe('invalid-input');
  });

  it('refuses prototype-polluting keys including constructor, prototype, and own __proto__ on root and event objects as invalid-input', () => {
    const ownProto = JSON.parse('{"__proto__":1}') as Record<string, unknown>;
    ownProto['events'] = [event()];
    ownProto['organizationId'] = 'org-a';
    ownProto['afterCursor'] = null;
    ownProto['limit'] = 10;
    expect(refusalOf(ownProto)).toBe('invalid-input');
    const constructorRoot = request();
    constructorRoot['constructor'] = 1;
    expect(refusalOf(constructorRoot)).toBe('invalid-input');
    const prototypeRoot = request();
    prototypeRoot['prototype'] = 1;
    expect(refusalOf(prototypeRoot)).toBe('invalid-input');
    const protoEvent = JSON.parse('{"__proto__":1}') as Record<string, unknown>;
    protoEvent['eventId'] = 'e1';
    protoEvent['kind'] = 'dispatch';
    protoEvent['actor'] = 'agent-1';
    protoEvent['atIso'] = OK_AT;
    expect(refusalOf(request({ events: [protoEvent] }))).toBe('invalid-input');
    const constructorEvent = event();
    constructorEvent['constructor'] = 1;
    expect(refusalOf(request({ events: [constructorEvent] }))).toBe('invalid-input');
    const prototypeEvent = event();
    prototypeEvent['prototype'] = 1;
    expect(refusalOf(request({ events: [prototypeEvent] }))).toBe('invalid-input');
  });

  it('refuses invalid request fields and malformed event kind, atIso, actor, and revision values without echoing input', () => {
    expect(refusalOf(request({ organizationId: '' }))).toBe('invalid-input');
    expect(refusalOf(request({ organizationId: null }))).toBe('invalid-input');
    expect(refusalOf(request({ organizationId: 'a'.repeat(129) }))).toBe('invalid-input');
    expect(refusalOf(request({ organizationId: 'org\na' }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: '' }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: 'cur\nsor' }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: 'c'.repeat(129) }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: 0 }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: 1001 }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: 1.5 }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: Number.NaN }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: Number.POSITIVE_INFINITY }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: '10' }))).toBe('invalid-input');
    // `-0` snapshots as `negative-zero` and is refused even though `Object.is(-0, 0)`.
    expect(refusalOf(request({ limit: -0 }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: 7 }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: false }))).toBe('invalid-input');
    expect(refusalOf(request({ afterCursor: ['c'] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: 'events' }))).toBe('invalid-input');
    // An own `undefined` on the root is refused by the snapshot as unsupported-type.
    const undefinedRoot = request();
    undefinedRoot['afterCursor'] = undefined;
    expect(refusalOf(undefinedRoot)).toBe('invalid-input');
    // An empty events array is a valid (empty) log.
    expect(refusalOf(request({ events: [] }))).toBe(null);
    // Malformed event fields, including on events that belong to another org.
    expect(refusalOf(request({ events: [event({ eventId: '' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ eventId: 'e'.repeat(129) })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ eventId: 'e\n1' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ kind: 'unknown-kind' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ actor: 'agent 1' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ atIso: 'not-a-date' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ atIso: '2026-11-27T10:00:00' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ atIso: '2026-02-30T10:00:00.000Z' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ atIso: `${'2'.repeat(60)}Z` })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ organizationId: 'o'.repeat(129) })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ organizationId: 7 })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ beforeRevision: '' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ afterRevision: 'r'.repeat(129) })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ afterRevision: 'rev\n1' })] }))).toBe('invalid-input');
    // An own `undefined` property is refused by the snapshot as unsupported-type.
    const undefinedEvent = event();
    undefinedEvent['beforeRevision'] = undefined;
    expect(refusalOf(request({ events: [undefinedEvent] }))).toBe('invalid-input');
    // More invalid event organizationId and revision values, including on
    // events belonging to another org (every event of the log is validated).
    expect(refusalOf(request({ events: [event({ organizationId: {} })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ organizationId: [] })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ organizationId: true })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ organizationId: 'or\x01g' })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ beforeRevision: null })] }))).toBe(null);
    expect(refusalOf(request({ events: [event({ beforeRevision: 7 })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ afterRevision: {} })] }))).toBe('invalid-input');
    expect(refusalOf(request({ events: [event({ afterRevision: 'r\x7f1' })] }))).toBe('invalid-input');
    const foreignOrgEvent = event({ eventId: 'f1', organizationId: 'org-b' });
    foreignOrgEvent['afterRevision'] = 7;
    expect(refusalOf(request({ events: [foreignOrgEvent] }))).toBe('invalid-input');
    const foreignKind = event({ eventId: 'f2', organizationId: 'org-b' });
    foreignKind['kind'] = 'unknown-kind';
    expect(refusalOf(request({ events: [foreignKind] }))).toBe('invalid-input');
    const foreignAtIso = event({ eventId: 'f3', organizationId: 'org-b' });
    foreignAtIso['atIso'] = 'not-a-date';
    expect(refusalOf(request({ events: [foreignAtIso] }))).toBe('invalid-input');
    const foreignActor = event({ eventId: 'f4', organizationId: 'org-b' });
    foreignActor['actor'] = 'agent 1';
    expect(refusalOf(request({ events: [foreignActor] }))).toBe('invalid-input');
    // No refusal ever echoes the rejected value.
    const secret = 'SECRET-VALUE-12345';
    const refused = exportAuthorityEventsForOrg(request({ organizationId: `${secret}\n${secret}` }), isProxy);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused).includes(secret)).toBe(false);
  });

  it('refuses missing and extra keys on root and event objects as invalid-input', () => {
    const missing = { events: [event()], organizationId: 'org-a', afterCursor: null };
    expect(refusalOf(missing)).toBe('invalid-input');
    const extra = request();
    extra['bogus'] = 1;
    expect(refusalOf(extra)).toBe('invalid-input');
    const missingEventField = { eventId: 'e1', kind: 'dispatch', actor: 'agent-1' };
    expect(refusalOf(request({ events: [missingEventField] }))).toBe('invalid-input');
    const extraEventField = event();
    extraEventField['bogus'] = 1;
    expect(refusalOf(request({ events: [extraEventField] }))).toBe('invalid-input');
  });

  it('refuses duplicate eventId within the requested organisation stream as invalid-input', () => {
    expect(
      refusalOf(request({ events: [event({ eventId: 'e1' }), event({ eventId: 'e1', atIso: '2026-11-27T11:00:00.000Z' })] })),
    ).toBe('invalid-input');
    // The same id in a *different* organisation's stream is not a duplicate of
    // the requested one and must not refuse.
    expect(
      okLines({ events: [event({ eventId: 'e1' }), event({ eventId: 'e1', organizationId: 'org-b' })] }).length,
    ).toBe(1);
  });

  it('refuses non-function or throwing isProxy detector as invalid-input', () => {
    expect(refusalOf(request(), 42 as unknown as (value: unknown) => boolean)).toBe('invalid-input');
    expect(refusalOf(request(), null as unknown as (value: unknown) => boolean)).toBe('invalid-input');
    const throwing = () => {
      throw new Error('detector-threw');
    };
    expect(refusalOf(request(), throwing)).toBe('invalid-input');
  });

  it('refuses an unknown cursor as unknown-cursor', () => {
    expect(refusalOf(request({ afterCursor: 'missing' }))).toBe('unknown-cursor');
  });

  it('refuses a cursor naming another organisation event as unknown-cursor', () => {
    expect(
      refusalOf(request({ events: [event({ eventId: 'a1', organizationId: 'org-b' }), event({ eventId: 'a2' })], afterCursor: 'a1' })),
    ).toBe('unknown-cursor');
  });

  it('refuses the whole export as foreign-event-leak when the injected selector leaks another organisation event', () => {
    const leaked = request({ events: [event({ eventId: 'a1' }), event({ eventId: 'b1', organizationId: 'org-b' })] });
    const result = exportAuthorityEventsForOrg(leaked, isProxy, (events) => events);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('foreign-event-leak');
    }
  });

  it('refuses the whole export as foreign-event-leak when the injected selector throws instead of propagating the exception', () => {
    const result = exportAuthorityEventsForOrg(request(), isProxy, () => {
      throw new Error('selector exploded');
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('foreign-event-leak');
    }
  });

  it('refuses a selector returning a hostile iterator, Proxy, forbidden own array keys, or length exceeding 50_000 as foreign-event-leak in bounded time', () => {
    const leak = () => 'foreign-event-leak' as const;
    // A hostile `[Symbol.iterator]` that would yield forever must never run.
    const hostileIterator = [event({ organizationId: null })];
    Object.defineProperty(hostileIterator, Symbol.iterator, {
      get() {
        throw new Error('Symbol.iterator must never be read');
      },
    });
    expect(
      (() => {
        const result = exportAuthorityEventsForOrg(request({ organizationId: 'default' }), isProxy, () => hostileIterator);
        return result.ok ? 'unexpected-ok' : result.reason;
      })(),
    ).toBe(leak());
    const proxy = new Proxy([event({ organizationId: null })], {});
    expect(
      (() => {
        const result = exportAuthorityEventsForOrg(request({ organizationId: 'default' }), isProxy, () => proxy);
        return result.ok ? 'unexpected-ok' : result.reason;
      })(),
    ).toBe(leak());
    const extraKeys = [event({ organizationId: null })];
    (extraKeys as unknown as Record<string, unknown>)['extra'] = 1;
    expect(
      (() => {
        const result = exportAuthorityEventsForOrg(request({ organizationId: 'default' }), isProxy, () => extraKeys);
        return result.ok ? 'unexpected-ok' : result.reason;
      })(),
    ).toBe(leak());
    const huge: unknown[] = new Array(MAX_AUTHORITY_ORG_EXPORT_EVENTS + 1).fill(event({ organizationId: 'org-a' }));
    expect(
      (() => {
        const result = exportAuthorityEventsForOrg(request(), isProxy, () => huge);
        return result.ok ? 'unexpected-ok' : result.reason;
      })(),
    ).toBe(leak());
    // A leaked foreign event among correct ones is refused too, with no
    // partial lines.
    const mixed = [event({ organizationId: 'org-a' }), event({ eventId: 'b1', organizationId: 'org-b' })];
    const result = exportAuthorityEventsForOrg(request(), isProxy, () => mixed);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('foreign-event-leak');
    }
  });

  it('exports the largest valid event whose serialized line exceeds 3000 UTF-8 bytes and stays under 4096', () => {
    const surrogate = String.fromCharCode(0xd800).repeat(MAX_AUTHORITY_ORG_EXPORT_FIELD_LENGTH);
    const lines = okLines({
      organizationId: surrogate,
      events: [event({ eventId: surrogate, organizationId: surrogate, beforeRevision: surrogate, afterRevision: surrogate })],
    });
    expect(lines.length).toBe(1);
    const bytes = new TextEncoder().encode(lines[0]).length;
    expect(bytes).toBeGreaterThan(3000);
    expect(bytes).toBeLessThan(MAX_AUTHORITY_ORG_EXPORT_LINE_BYTES);
  });

  it('never includes org B events when exporting org A from an interleaved log', () => {
    const lines = okLines({
      events: [
        event({ eventId: 'a1' }),
        event({ eventId: 'b1', organizationId: 'org-b' }),
        event({ eventId: 'a2', atIso: '2026-11-27T11:00:00.000Z' }),
        event({ eventId: 'b2', organizationId: 'org-b', atIso: '2026-11-27T11:00:00.000Z' }),
      ],
    });
    expect(lines.length).toBe(2);
    expect(lines.every((line) => line.includes('"organizationId":"org-a"'))).toBe(true);
    expect(lines.some((line) => line.includes('org-b'))).toBe(false);
  });

  it('reconstructs the full org stream via cursor paging with no duplicate and no gap', () => {
    const events = [
      event({ eventId: 'a1' }),
      event({ eventId: 'b1', organizationId: 'org-b' }),
      event({ eventId: 'a2', atIso: '2026-11-27T11:00:00.000Z' }),
      event({ eventId: 'a3', atIso: '2026-11-27T12:00:00.000Z' }),
    ];
    const page1 = exportAuthorityEventsForOrg(request({ events, limit: 1 }), isProxy);
    expect(page1.ok).toBe(true);
    if (!page1.ok) {
      throw new Error('page 1 refused');
    }
    expect(page1.lines.length).toBe(1);
    expect(page1.nextCursor).toBe('a1');
    const page2 = exportAuthorityEventsForOrg(request({ events, limit: 1, afterCursor: 'a1' }), isProxy);
    expect(page2.ok).toBe(true);
    if (!page2.ok) {
      throw new Error('page 2 refused');
    }
    expect(page2.nextCursor).toBe('a2');
    const page3 = exportAuthorityEventsForOrg(request({ events, limit: 1, afterCursor: 'a2' }), isProxy);
    expect(page3.ok).toBe(true);
    if (!page3.ok) {
      throw new Error('page 3 refused');
    }
    expect(page3.nextCursor).toBe('a3');
    const page4 = exportAuthorityEventsForOrg(request({ events, limit: 1, afterCursor: 'a3' }), isProxy);
    expect(page4.ok).toBe(true);
    if (!page4.ok) {
      throw new Error('page 4 refused');
    }
    expect(page4.lines.length).toBe(0);
    expect(page4.nextCursor).toBe(null);
    // No duplicate and no gap across pages.
    const all = [
      ...page1.lines,
      ...page2.lines,
      ...page3.lines,
      ...page4.lines,
    ];
    const ids = all.map((line) => JSON.parse(line) as { eventId: string }).map((parsed) => parsed.eventId);
    expect(ids).toEqual(['a1', 'a2', 'a3']);
  });

  it('accepts limit boundaries 1 and 1000 and refuses 0 and 1001', () => {
    expect(okLines({ limit: 1 }).length).toBe(1);
    expect(refusalOf(request({ limit: 0 }))).toBe('invalid-input');
    expect(refusalOf(request({ limit: 1001 }))).toBe('invalid-input');
    const many = Array.from({ length: 1000 }, (_, index) =>
      event({ eventId: `e${index}`, atIso: `2026-11-27T10:00:${String(index % 60).padStart(2, '0')}.000Z` }));
    const result = exportAuthorityEventsForOrg(request({ events: many, limit: 1000 }), isProxy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lines.length).toBe(1000);
    }
  });

  it('treats events with omitted organizationId key or null organizationId as belonging to default', () => {
    const omitted: Record<string, unknown> = {
      eventId: 'd1',
      kind: 'dispatch',
      actor: 'agent-1',
      atIso: OK_AT,
    };
    const lines = okLines({
      organizationId: 'default',
      events: [omitted, event({ eventId: 'd2', organizationId: null, atIso: '2026-11-27T11:00:00.000Z' }), event({ eventId: 'x1', organizationId: 'other' })],
    });
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain('"organizationId":null');
    expect(lines[1]).toContain('"organizationId":null');
    expect(lines.every((line) => line.includes('"default"') === false)).toBe(true);
  });

  it('returns zero lines and null nextCursor for an empty log or exhausted cursor', () => {
    const empty = exportAuthorityEventsForOrg(request({ events: [] }), isProxy);
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.lines).toEqual([]);
      expect(empty.nextCursor).toBe(null);
    }
    const exhausted = exportAuthorityEventsForOrg(request({ afterCursor: 'e1' }), isProxy);
    expect(exhausted.ok).toBe(true);
    if (exhausted.ok) {
      expect(exhausted.lines).toEqual([]);
      expect(exhausted.nextCursor).toBe(null);
    }
  });

  it('escapes U+2028 and U+2029 in serialized JSONL lines so every output line contains no raw line separators', () => {
    const lines = okLines({
      events: [event({ eventId: 'sep\u2028mid\u2029end' })],
    });
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('\\u2028');
    expect(lines[0]).toContain('\\u2029');
    expect(lines[0]).not.toContain('\u2028');
    expect(lines[0]).not.toContain('\u2029');
  });
});
