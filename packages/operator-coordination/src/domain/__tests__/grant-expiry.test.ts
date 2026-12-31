import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_GRANT_WARN_DAYS,
  MAX_GRANT_WARN_DAYS,
  evaluateGrantExpiries,
} from '../grant-expiry.js';
import type {
  GrantExpiryStatus,
  GrantStatusRow,
  StandingGrantSummary,
} from '../grant-expiry.js';

const NOW = '2026-12-31T00:00:00.000Z';
const SCOPE = 'forge:merge-pr';
const PROJECT = 'proj-1';

/** A standing grant that expires far in the future, so every test changes one field only. */
function grant(overrides: Partial<StandingGrantSummary> = {}): StandingGrantSummary {
  return {
    grantId: 'g-1',
    scope: SCOPE,
    projectId: PROJECT,
    expiresAtIso: '2027-06-01T00:00:00.000Z',
    revoked: false,
    ...overrides,
  };
}

function rowById(
  rows: readonly GrantStatusRow[],
  grantId: string,
): GrantStatusRow | undefined {
  return rows.find((row) => row.grantId === grantId);
}

describe('evaluateGrantExpiries', () => {
  it('classifies active, expiring, expired, and revoked grants at exact clock boundaries', () => {
    const evaluation = evaluateGrantExpiries(
      [
        grant({ grantId: 'g-active', expiresAtIso: '2027-01-15T00:00:00.000Z' }),
        grant({ grantId: 'g-expiring', expiresAtIso: '2027-01-07T00:00:00.000Z' }),
        grant({ grantId: 'g-outside-window', expiresAtIso: '2027-01-07T00:00:00.001Z' }),
        grant({ grantId: 'g-expired', expiresAtIso: NOW }),
        grant({ grantId: 'g-revoked', revoked: true }),
      ],
      NOW,
    );

    expect(evaluation.problem).toBeNull();
    expect(evaluation.rows).toEqual([
      {
        grantId: 'g-active',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2027-01-15T00:00:00.000Z',
        status: 'active',
        daysRemaining: 15,
      },
      {
        grantId: 'g-expired',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: NOW,
        status: 'expired',
        daysRemaining: 0,
      },
      {
        grantId: 'g-expiring',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2027-01-07T00:00:00.000Z',
        status: 'expiring',
        daysRemaining: DEFAULT_GRANT_WARN_DAYS,
      },
      {
        grantId: 'g-outside-window',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2027-01-07T00:00:00.001Z',
        status: 'active',
        daysRemaining: DEFAULT_GRANT_WARN_DAYS + 1,
      },
      {
        grantId: 'g-revoked',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2027-06-01T00:00:00.000Z',
        status: 'revoked',
        daysRemaining: null,
      },
    ]);
  });

  it('emits stable notice keys, a new key after a renewal, and no notice for grants that lapsed long ago', () => {
    const expiring = grant({ grantId: 'g-expiring', expiresAtIso: '2027-01-05T00:00:00.000Z' });
    const justExpired = grant({ grantId: 'g-just-expired', expiresAtIso: '2026-12-29T00:00:00.000Z' });
    const longLapsed = grant({ grantId: 'g-long-lapsed', expiresAtIso: '2026-12-01T00:00:00.000Z' });

    const first = evaluateGrantExpiries([expiring, justExpired, longLapsed], NOW);

    expect(first.notices).toEqual([
      {
        key: 'grant-expiring:g-expiring:2027-01-05T00:00:00.000Z',
        kind: 'grant-expiring',
        grantId: 'g-expiring',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2027-01-05T00:00:00.000Z',
      },
      {
        key: 'grant-expired:g-just-expired:2026-12-29T00:00:00.000Z',
        kind: 'grant-expired',
        grantId: 'g-just-expired',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: '2026-12-29T00:00:00.000Z',
      },
    ]);

    // A second run of the same tick names the same keys, so no owner item is raised twice.
    const second = evaluateGrantExpiries([expiring, justExpired, longLapsed], NOW);
    expect(second.notices).toEqual(first.notices);

    // A grant that lapsed long ago stays a row and raises nothing: the first run must
    // not raise one item for every grant that ever lapsed.
    expect(rowById(second.rows, 'g-long-lapsed')).toMatchObject({
      status: 'expired',
      daysRemaining: 0,
    });
    expect(second.notices.some((notice) => notice.grantId === 'g-long-lapsed')).toBe(false);

    // A renewal carries a new expiry, so it raises a new notice.
    const renewed = grant({ grantId: 'g-expiring', expiresAtIso: '2027-01-06T00:00:00.000Z' });
    const third = evaluateGrantExpiries([renewed], NOW);
    expect(third.notices).toHaveLength(1);
    expect(third.notices[0]?.key).toBe('grant-expiring:g-expiring:2027-01-06T00:00:00.000Z');
    expect(third.notices[0]?.key).not.toBe(first.notices[0]?.key);
  });

  it('reports an invalid clock as a problem and never shows a revoked duplicate as active', () => {
    const grants = [grant({ grantId: 'g-1' })];

    expect(evaluateGrantExpiries(grants, 'not-a-clock')).toEqual({
      problem: 'invalid-clock',
      unreadableCount: 0,
      rows: [],
      notices: [],
    });
    expect(evaluateGrantExpiries(grants, '')).toEqual({
      problem: 'invalid-clock',
      unreadableCount: 0,
      rows: [],
      notices: [],
    });

    for (const warnDays of [0, -1, MAX_GRANT_WARN_DAYS + 1, 7.5, Number.NaN]) {
      expect(evaluateGrantExpiries(grants, NOW, warnDays)).toEqual({
        problem: 'invalid-warn-days',
        unreadableCount: 0,
        rows: [],
        notices: [],
      });
    }
    expect(evaluateGrantExpiries(grants, NOW, 1).problem).toBeNull();
    expect(evaluateGrantExpiries(grants, NOW, MAX_GRANT_WARN_DAYS).problem).toBeNull();

    // The same grant id twice: the revoked copy wins, so the grant never reads as active.
    const duplicated = evaluateGrantExpiries(
      [
        grant({ grantId: 'g-1', expiresAtIso: '2027-06-01T00:00:00.000Z' }),
        grant({ grantId: 'g-1', revoked: true, expiresAtIso: '2027-06-01T00:00:00.000Z' }),
      ],
      NOW,
    );
    expect(duplicated.rows).toHaveLength(1);
    expect(duplicated.rows[0]?.status).toBe('revoked');
    expect(duplicated.rows[0]?.daysRemaining).toBeNull();
    expect(duplicated.notices).toEqual([]);
  });

  it('prefers the strongest reading when the same grant id arrives twice', () => {
    const active = grant({ expiresAtIso: '2027-06-01T00:00:00.000Z' });
    const expiring = grant({ expiresAtIso: '2027-01-05T00:00:00.000Z' });
    const expired = grant({ expiresAtIso: NOW });
    const invalid = grant({ expiresAtIso: 'whenever' });
    const revoked = grant({ revoked: true });
    const cases: readonly {
      readonly first: StandingGrantSummary;
      readonly second: StandingGrantSummary;
      readonly status: GrantExpiryStatus;
    }[] = [
      { first: active, second: revoked, status: 'revoked' },
      { first: revoked, second: active, status: 'revoked' },
      { first: active, second: invalid, status: 'invalid' },
      { first: invalid, second: revoked, status: 'revoked' },
      { first: expiring, second: expired, status: 'expired' },
      { first: expired, second: expiring, status: 'expired' },
      { first: active, second: expiring, status: 'expiring' },
      { first: expiring, second: active, status: 'expiring' },
    ];

    for (const { first, second, status } of cases) {
      const evaluation = evaluateGrantExpiries([first, second], NOW);
      expect(evaluation.rows).toHaveLength(1);
      expect(evaluation.rows[0]?.status).toBe(status);
    }
  });

  it('raises one notice for one grant id, however often it arrives', () => {
    const expiring = grant({ grantId: 'g-1', expiresAtIso: '2027-01-05T00:00:00.000Z' });
    const evaluation = evaluateGrantExpiries(
      [expiring, expiring, { ...expiring, scope: 'forge:push-and-open-pr' }],
      NOW,
    );

    expect(evaluation.rows).toHaveLength(1);
    expect(evaluation.notices).toHaveLength(1);
  });

  it('classifies an expiry that cannot be read as invalid and raises no notice for it', () => {
    const evaluation = evaluateGrantExpiries(
      [grant({ grantId: 'g-1', expiresAtIso: 'whenever' })],
      NOW,
    );

    expect(evaluation.problem).toBeNull();
    expect(evaluation.rows).toEqual([
      {
        grantId: 'g-1',
        scope: SCOPE,
        projectId: PROJECT,
        expiresAtIso: 'whenever',
        status: 'invalid',
        daysRemaining: null,
      },
    ]);
    expect(evaluation.notices).toEqual([]);
  });

  it('warns only inside the window the caller asked for', () => {
    const grants = [grant({ grantId: 'g-1', expiresAtIso: '2027-01-05T00:00:00.000Z' })];

    expect(evaluateGrantExpiries(grants, NOW, 1).rows[0]?.status).toBe('active');
    expect(evaluateGrantExpiries(grants, NOW, 5).rows[0]?.status).toBe('expiring');
    expect(evaluateGrantExpiries(grants, NOW, 30).rows[0]?.status).toBe('expiring');
  });

  it('raises the expiry notice only inside the warning window', () => {
    const atTheEdge = grant({ grantId: 'g-edge', expiresAtIso: '2026-12-24T00:00:00.000Z' });
    const pastTheEdge = grant({ grantId: 'g-past', expiresAtIso: '2026-12-23T23:59:59.999Z' });

    const evaluation = evaluateGrantExpiries([atTheEdge, pastTheEdge], NOW);

    expect(evaluation.notices.map((notice) => notice.grantId)).toEqual(['g-edge']);
  });

  it('reads no clock of its own: the time comes in through nowIso', () => {
    const grants = [grant({ grantId: 'g-1', expiresAtIso: '2027-01-05T00:00:00.000Z' })];
    const expected = evaluateGrantExpiries(grants, NOW);
    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date('2000-01-01T00:00:00.000Z'));
      expect(evaluateGrantExpiries(grants, NOW)).toEqual(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects timestamps that name no zone instead of reading the host zone', () => {
    const zoned = grant({ grantId: 'g-zoned', expiresAtIso: '2027-01-07T00:00:00Z' });
    const unzoned = grant({ grantId: 'g-unzoned', expiresAtIso: '2027-01-07T00:00:00' });
    const evaluation = evaluateGrantExpiries([zoned, unzoned], NOW);

    expect(evaluation.problem).toBeNull();
    expect(rowById(evaluation.rows, 'g-zoned')?.status).toBe('expiring');
    expect(rowById(evaluation.rows, 'g-unzoned')?.status).toBe('invalid');
    expect(evaluation.notices.map((notice) => notice.grantId)).toEqual(['g-zoned']);
    expect(evaluateGrantExpiries([zoned], '2026-12-31T00:00:00')).toEqual({
      problem: 'invalid-clock',
      unreadableCount: 0,
      rows: [],
      notices: [],
    });
  });

  it('counts records that are no grant instead of leaving them out silently', () => {
    const getter = vi.fn(() => 'g-getter');
    const withGetter: Record<string, unknown> = { ...grant() };
    Object.defineProperty(withGetter, 'grantId', { enumerable: true, get: getter });
    const damaged: readonly unknown[] = [
      null,
      'not-a-grant',
      { ...grant(), grantId: '' },
      { ...grant(), scope: 42 },
      { ...grant(), projectId: 7 },
      { ...grant(), expiresAtIso: 123 },
      { ...grant(), revoked: 'yes' },
      withGetter,
    ];
    const evaluation = evaluateGrantExpiries([grant({ grantId: 'g-intact' }), ...damaged] as readonly StandingGrantSummary[], NOW);

    expect(evaluation.problem).toBeNull();
    expect(evaluation.rows.map((row) => [row.grantId, row.status])).toEqual([['g-intact', 'active']]);
    expect(evaluation.unreadableCount).toBe(damaged.length);
    expect(getter).not.toHaveBeenCalled();
    expect(evaluateGrantExpiries({} as unknown as readonly StandingGrantSummary[], NOW)).toEqual({
      problem: 'invalid-grants',
      unreadableCount: 0,
      rows: [],
      notices: [],
    });
  });

  it('gives the same rows and notices whatever the order of duplicates', () => {
    const copies = [
      grant({ expiresAtIso: '2027-01-06T00:00:00.000Z' }),
      grant({ expiresAtIso: '2027-01-05T00:00:00.000Z', scope: 'forge:z' }),
      grant({ expiresAtIso: '2027-01-05T00:00:00.000Z', scope: 'forge:a' }),
      grant({ expiresAtIso: '2027-01-05T01:00:00.000+02:00', scope: 'forge:zoned' }),
    ];
    const forward = evaluateGrantExpiries(copies, NOW);
    expect(forward.notices.map((notice) => notice.key)).toEqual(['grant-expiring:g-1:2027-01-05T01:00:00.000+02:00']);
    expect(evaluateGrantExpiries([...copies].reverse(), NOW)).toEqual(forward);
    const sameTime = copies.slice(1, 3);
    expect(evaluateGrantExpiries(sameTime, NOW).rows[0]?.scope).toBe('forge:a');
    expect(evaluateGrantExpiries([...sameTime].reverse(), NOW).rows[0]?.scope).toBe('forge:a');
  });

  it('refuses a calendar date that does not exist', () => {
    const evaluation = evaluateGrantExpiries([grant({ expiresAtIso: '2027-02-30T00:00:00Z' })], NOW);
    expect(evaluation.rows[0]?.status).toBe('invalid');
    expect(evaluateGrantExpiries([grant()], '2027-02-30T00:00:00Z').problem).toBe('invalid-clock');
  });

  it('never reads a grant as active when a damaged record names the same id', () => {
    const damaged = { ...grant({ revoked: true }), scope: 42 } as unknown as StandingGrantSummary;
    for (const copies of [[grant(), damaged], [damaged, grant()]]) {
      const evaluation = evaluateGrantExpiries(copies, NOW);
      expect(evaluation.rows.map((row) => row.status)).toEqual(['invalid']);
      expect(evaluation.unreadableCount).toBe(1);
    }
    expect(evaluateGrantExpiries([grant({ revoked: true }), damaged], NOW).rows[0]?.status).toBe('revoked');
  });

  it('carries no key path or key material in a row or a notice', () => {
    const evaluation = evaluateGrantExpiries(
      [grant({ grantId: 'g-1', expiresAtIso: '2027-01-05T00:00:00.000Z' })],
      NOW,
    );

    expect(Object.keys(evaluation.rows[0] ?? {}).sort()).toEqual([
      'daysRemaining',
      'expiresAtIso',
      'grantId',
      'projectId',
      'scope',
      'status',
    ]);
    expect(Object.keys(evaluation.notices[0] ?? {}).sort()).toEqual([
      'expiresAtIso',
      'grantId',
      'key',
      'kind',
      'projectId',
      'scope',
    ]);
  });
});
