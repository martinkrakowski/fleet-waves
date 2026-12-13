import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { LandAdoptionRecord } from '../../../domain/land-adoption.js';
import type { AdoptLandingRequest } from '../../ports/in/AdoptLandingPort.in-port.js';
import type { LandAdoptionKey, LandAdoptionPutResult, LandAdoptionReadResult } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import { AdoptLandingUseCase, type AdoptLandingDeps } from '../AdoptLandingUseCase.use-case.js';

const isProxy = (value: unknown): boolean => types.isProxy(value);
const DIGEST = 'b'.repeat(64);
const HEAD = 'a'.repeat(40);
const REQUEST: AdoptLandingRequest = {
  repositoryDigest: DIGEST, pullRequest: 12, mode: 'shadow', tier: 2, ownerOk: [], adopter: 'orchestrator',
  nowIso: '2026-12-12T11:00:00.000Z', deadlineIso: '2026-12-12T12:00:00.000Z',
};
const META = { labels: ['tier:2'], isDraft: false, headBranch: 'helper/x', baseBranch: 'main', isForkPullRequest: false };
const CARRY = { outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: ['src/a.ts'] };
const RECEIPT = { outcome: 'found', headLinePresent: true, receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x' };

interface Overrides {
  meta?: () => unknown;
  carry?: () => unknown;
  receipt?: () => unknown;
  halt?: () => unknown;
  pause?: () => unknown;
  restricted?: () => Promise<readonly string[]>;
  read?: (key: LandAdoptionKey) => Promise<LandAdoptionReadResult>;
  put?: (record: LandAdoptionRecord) => Promise<LandAdoptionPutResult>;
}

function build(over: Overrides = {}) {
  const store = new Map<number, LandAdoptionRecord>();
  const spies = {
    meta: vi.fn(async () => (over.meta ? over.meta() : { outcome: 'found', meta: META })),
    carry: vi.fn(async () => (over.carry ? over.carry() : CARRY)),
    receipt: vi.fn(async () => (over.receipt ? over.receipt() : RECEIPT)),
    halt: vi.fn(async () => (over.halt ? over.halt() : { state: 'clear', record: null })),
    pause: vi.fn(async () => (over.pause ? over.pause() : { status: 'clear' })),
    restricted: vi.fn(over.restricted ?? (async () => ['restricted-root'])),
    read: vi.fn(over.read ?? (async (key: LandAdoptionKey): Promise<LandAdoptionReadResult> => {
      const record = store.get(key.pullRequest);
      return record === undefined ? { status: 'missing' } : { status: 'ok', record };
    })),
    put: vi.fn(over.put ?? (async (record: LandAdoptionRecord): Promise<LandAdoptionPutResult> => {
      const existing = store.get(record.pullRequest);
      if (existing !== undefined) return { outcome: 'exists', record: existing };
      store.set(record.pullRequest, record);
      return { outcome: 'saved', record };
    })),
  };
  const deps = {
    meta: { read: spies.meta },
    carry: { read: spies.carry },
    receipt: { read: spies.receipt },
    halt: { read: spies.halt },
    killallTrainPause: { read: spies.pause },
    repository: {
      read: spies.read,
      put: (request: { record: LandAdoptionRecord }) => spies.put(request.record),
    },
    readRestrictedPaths: spies.restricted,
    isProxy,
  } as unknown as AdoptLandingDeps;
  return { useCase: new AdoptLandingUseCase(deps), spies, store };
}

const asRequest = (over: Record<string, unknown>): AdoptLandingRequest => ({ ...REQUEST, ...over }) as AdoptLandingRequest;

describe('AdoptLandingUseCase refusals', () => {
  const cases: ReadonlyArray<[string, Overrides]> = [
    ['fork-pr', { meta: () => ({ outcome: 'found', meta: { ...META, isForkPullRequest: true } }) }],
    ['tier-unlabelled', { meta: () => ({ outcome: 'found', meta: { ...META, labels: [] } }) }],
    ['tier-ambiguous', { meta: () => ({ outcome: 'found', meta: { ...META, labels: ['tier:1', 'tier:2'] } }) }],
    ['tier-mismatch', { meta: () => ({ outcome: 'found', meta: { ...META, labels: ['tier:1'] } }) }],
    ['conducted-branch', { meta: () => ({ outcome: 'found', meta: { ...META, headBranch: 'fleet/run-abc' } }) }],
    ['draft', { meta: () => ({ outcome: 'found', meta: { ...META, isDraft: true } }) }],
    ['base-not-main', { meta: () => ({ outcome: 'found', meta: { ...META, baseBranch: 'dev' } }) }],
    ['halted', { halt: () => ({ state: 'unreadable' }) }],
    ['already-adopted', { read: async () => ({ status: 'ok', record: {} as LandAdoptionRecord }) }],
    ['receipt-head-missing', { receipt: () => ({ ...RECEIPT, headLinePresent: false }) }],
    ['owner-ok-missing', { carry: () => ({ ...CARRY, reviewedPaths: ['restricted-root/x.ts'] }) }],
    ['head-not-carryable', { carry: () => ({ ...CARRY, carry: 'not-carryable' }) }],
  ];

  it.each(cases)('dry-run reports %s alone and writes nothing', async (code, over) => {
    const { useCase, spies } = build(over);
    expect(await useCase.adopt({ ...REQUEST, mode: 'dry-run' })).toEqual({
      outcome: 'verdict', verdict: { ok: false, reasons: [code] }, wrote: false,
    });
    expect(spies.put).not.toHaveBeenCalled();
  });

  it.each(cases)('shadow refusal %s writes nothing', async (code, over) => {
    const { useCase, spies } = build(over);
    const result = await useCase.adopt(REQUEST);
    expect(result).toEqual({ outcome: 'verdict', verdict: { ok: false, reasons: [code] }, wrote: false });
    expect(spies.put).not.toHaveBeenCalled();
  });
});

describe('AdoptLandingUseCase fails closed', () => {
  const unavailable = { outcome: 'unavailable', reason: 'down' };
  const cases: ReadonlyArray<[string, Overrides]> = [
    ['meta unavailable', { meta: () => unavailable }],
    ['meta not found', { meta: () => ({ outcome: 'not-found' }) }],
    ['meta throws', { meta: () => { throw new Error('x'); } }],
    ['meta with an extra key', { meta: () => ({ outcome: 'found', meta: { ...META, extra: 1 } }) }],
    ['meta with too many labels', { meta: () => ({ outcome: 'found', meta: { ...META, labels: Array.from({ length: 40 }, () => 'tier:2') } }) }],
    ['carry unavailable', { carry: () => unavailable }],
    ['carry with a short oid', { carry: () => ({ ...CARRY, reviewedHeadOid: 'abc' }) }],
    ['carry unknown', { carry: () => ({ ...CARRY, carry: 'unknown' }) }],
    ['receipt unavailable', { receipt: () => unavailable }],
    ['receipt throws', { receipt: () => { throw new Error('x'); } }],
    ['receipt without a digest at tier 2', { receipt: () => ({ ...RECEIPT, receiptDigest: null }) }],
    ['halt throws', { halt: () => { throw new Error('x'); } }],
    ['pause unreadable', { pause: () => ({ status: 'unreadable' }) }],
    ['pause paused', { pause: () => ({ status: 'paused' }) }],
    ['adoption store unreadable', { read: async () => ({ status: 'unreadable' }) }],
    ['adoption store unknown version', { read: async () => ({ status: 'unknown-version' }) }],
    ['adoption store throws', { read: async () => { throw new Error('x'); } }],
  ];

  it.each(cases)('%s is refused, never adopted', async (_label, over) => {
    for (const mode of ['dry-run', 'shadow'] as const) {
      const { useCase, spies } = build(over);
      const result = await useCase.adopt({ ...REQUEST, mode });
      expect(result.outcome).toBe('verdict');
      expect(result.outcome === 'verdict' && result.verdict.ok).toBe(false);
      expect(spies.put).not.toHaveBeenCalled();
    }
  });

  it('an unreadable adoption store reads as already-adopted unknown, not as missing', async () => {
    const { useCase } = build({ read: async () => ({ status: 'unreadable' }) });
    const result = await useCase.adopt({ ...REQUEST, mode: 'dry-run' });
    expect(result).toEqual({ outcome: 'verdict', verdict: { ok: false, reasons: ['already-adopted'] }, wrote: false });
  });

  it('a restricted-path reader that fails or answers off-contract refuses invalid-input before any port', async () => {
    for (const restricted of [async () => { throw new Error('x'); }, async () => 'nope' as never, async () => [1] as never]) {
      const { useCase, spies } = build({ restricted });
      expect(await useCase.adopt(REQUEST)).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
      expect(spies.meta).not.toHaveBeenCalled();
      expect(spies.put).not.toHaveBeenCalled();
    }
  });
});

describe('AdoptLandingUseCase dry-run and shadow', () => {
  it('a dry-run that would adopt returns the verdict and writes nothing', async () => {
    const { useCase, spies } = build();
    expect(await useCase.adopt({ ...REQUEST, mode: 'dry-run' })).toEqual({ outcome: 'verdict', verdict: { ok: true }, wrote: false });
    expect(spies.put).not.toHaveBeenCalled();
  });

  it('a shadow adoption writes exactly one record marked shadow, matching the facts', async () => {
    const { useCase, spies } = build();
    const result = await useCase.adopt(REQUEST);
    expect(result.outcome).toBe('saved');
    expect(spies.put).toHaveBeenCalledTimes(1);
    expect(spies.put.mock.calls[0]?.[0]).toEqual({
      schemaVersion: 1, repositoryDigest: DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2, reviewedHeadOid: HEAD,
      receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['src/a.ts'],
      ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T11:00:00.000Z', status: 'adopted', mode: 'shadow',
    });
  });

  it('the receipt family is a membership check only: the same family on two adoptions is stored as given and refuses nothing', async () => {
    for (let round = 0; round < 2; round += 1) {
      const { useCase, spies } = build();
      expect((await useCase.adopt(REQUEST)).outcome).toBe('saved');
      expect(spies.put.mock.calls[0]?.[0]).toMatchObject({ receiptModelFamily: 'family-x' });
    }
  });

  it('a Tier 1 shadow adoption without a receipt stores no receipt fields', async () => {
    const { useCase, spies } = build({
      meta: () => ({ outcome: 'found', meta: { ...META, labels: ['tier:1'] } }),
      receipt: () => ({ outcome: 'found', headLinePresent: false, receiptDigest: null, receiptKind: null, receiptModelFamily: null }),
    });
    const result = await useCase.adopt({ ...REQUEST, tier: 1 });
    expect(result.outcome).toBe('saved');
    expect(spies.put.mock.calls[0]?.[0]).toMatchObject({ tier: 1, receiptDigest: null, receiptKind: null, receiptModelFamily: null });
  });

  it('a repeat shadow adoption reports already-adopted and puts nothing more', async () => {
    const { useCase, spies } = build();
    expect((await useCase.adopt(REQUEST)).outcome).toBe('saved');
    expect(await useCase.adopt(REQUEST)).toEqual({ outcome: 'verdict', verdict: { ok: false, reasons: ['already-adopted'] }, wrote: false });
    expect(spies.put).toHaveBeenCalledTimes(1);
  });

  it('a racing writer is reported as exists, the stored record is returned and nothing is overwritten', async () => {
    const first = build();
    await first.useCase.adopt(REQUEST);
    const stored = first.spies.put.mock.calls[0]![0];
    const { useCase } = build({ put: async () => ({ outcome: 'exists', record: stored }) });
    expect(await useCase.adopt(REQUEST)).toEqual({ outcome: 'exists', record: stored, wrote: false });
  });

  it('a refused put and a throwing put are typed refusals', async () => {
    const refused = build({ put: async () => ({ outcome: 'refused', reason: 'lock-timeout' }) });
    expect(await refused.useCase.adopt(REQUEST)).toEqual({ outcome: 'refused', reason: 'lock-timeout', wrote: false });
    const throwing = build({ put: async () => { throw new Error('x'); } });
    expect(await throwing.useCase.adopt(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable', wrote: false });
  });
});

describe('AdoptLandingUseCase hostile port answers', () => {
  const proxied = <T extends object>(value: T): T => new Proxy(value, {});
  const portCases: ReadonlyArray<[string, Overrides]> = [
    ['meta answer a Proxy', { meta: () => proxied({ outcome: 'found', meta: META }) }],
    ['meta record a Proxy', { meta: () => ({ outcome: 'found', meta: proxied({ ...META }) }) }],
    ['meta answer with a getter', { meta: () => ({ outcome: 'found', get meta() { return META; } }) }],
    ['carry answer a Proxy', { carry: () => proxied({ ...CARRY }) }],
    ['carry answer with a getter', { carry: () => ({ ...CARRY, get carry() { return 'reviewed-head'; } }) }],
    ['carry paths a Proxy', { carry: () => ({ ...CARRY, reviewedPaths: proxied(['src/a.ts']) }) }],
    ['receipt answer a Proxy', { receipt: () => proxied({ ...RECEIPT }) }],
    ['receipt answer with a getter', { receipt: () => ({ ...RECEIPT, get headLinePresent() { return true; } }) }],
    ['store read a Proxy saying missing', { read: async () => proxied({ status: 'missing' }) as never }],
    ['store read with a getter saying missing', { read: async () => ({ get status() { return 'missing'; } }) as never }],
    ['store read off-contract', { read: async () => ({ status: 'perhaps' }) as never }],
    ['store read ok with a bad record', { read: async () => ({ status: 'ok', record: { nope: 1 } }) as never }],
  ];

  it.each(portCases)('%s is refused and never adopted', async (_label, over) => {
    const { useCase, spies } = build(over);
    const result = await useCase.adopt(REQUEST);
    expect(result.outcome === 'verdict' && !result.verdict.ok).toBe(true);
    expect(spies.put).not.toHaveBeenCalled();
  });

  it('a restricted list that is a Proxy or has a getter refuses invalid-input', async () => {
    for (const restricted of [async () => proxied(['restricted-root']), async () => ({ get 0() { return 'x'; }, length: 1 }) as never]) {
      const { useCase, spies } = build({ restricted });
      expect(await useCase.adopt(REQUEST)).toEqual({ outcome: 'refused', reason: 'invalid-input', wrote: false });
      expect(spies.meta).not.toHaveBeenCalled();
    }
  });

  it('an off-contract, Proxy or mismatched put answer is refused unreadable, never saved', async () => {
    const good = build();
    await good.useCase.adopt(REQUEST);
    const record = good.spies.put.mock.calls[0]![0];
    const answers: unknown[] = [
      { outcome: 'adopted-somehow' },
      { outcome: 'saved' },
      { outcome: 'saved', record: { nope: 1 } },
      { outcome: 'saved', record: { ...record, pullRequest: 99 } },
      { outcome: 'refused', reason: 'made-up' },
      proxied({ outcome: 'saved', record }),
      { outcome: 'saved', get record() { return record; } },
      null,
    ];
    for (const answer of answers) {
      const { useCase } = build({ put: async () => answer as never });
      expect(await useCase.adopt(REQUEST)).toEqual({ outcome: 'refused', reason: 'unreadable', wrote: false });
    }
  });

  it('below Tier 2 receipt fields are stored only when the receipt holds the head line', async () => {
    const tier1 = { meta: () => ({ outcome: 'found', meta: { ...META, labels: ['tier:1'] } }) };
    const without = build({ ...tier1, receipt: () => ({ ...RECEIPT, headLinePresent: false }) });
    await without.useCase.adopt({ ...REQUEST, tier: 1 });
    expect(without.spies.put.mock.calls[0]?.[0]).toMatchObject({ receiptDigest: null, receiptKind: null, receiptModelFamily: null });
    const withHead = build(tier1);
    await withHead.useCase.adopt({ ...REQUEST, tier: 1 });
    expect(withHead.spies.put.mock.calls[0]?.[0]).toMatchObject({ receiptDigest: 'c'.repeat(64) });
  });
});

describe('AdoptLandingUseCase hostile requests', () => {
  const bad: ReadonlyArray<[string, unknown]> = [
    ['a Proxy', new Proxy({ ...REQUEST }, {})],
    ['a getter', { ...REQUEST, get adopter() { return 'x'; } }],
    ['an extra key', { ...REQUEST, extra: 1 }],
    ['a missing key', (() => { const rest: Record<string, unknown> = { ...REQUEST }; delete rest.adopter; return rest; })()],
    ['null', null],
    ['an array', []],
    ['NaN pull request', asRequest({ pullRequest: Number.NaN })],
    ['negative pull request', asRequest({ pullRequest: -1 })],
    ['zero pull request', asRequest({ pullRequest: 0 })],
    ['fractional pull request', asRequest({ pullRequest: 1.5 })],
    ['a bad digest', asRequest({ repositoryDigest: '../x' })],
    ['mode live', asRequest({ mode: 'live' })],
    ['tier 3', asRequest({ tier: 3 })],
    ['a bad owner-ok entry', asRequest({ ownerOk: [{ flag: 'nope', reference: 'r', dateIso: '2026-12-12T00:00:00.000Z' }] })],
    ['a bad time', asRequest({ nowIso: 'yesterday' })],
    ['a bad owner-ok date', asRequest({ ownerOk: [{ flag: 'one-way-door', reference: 'r', dateIso: '2026-12-12' }] })],
  ];

  it.each(bad)('%s is refused invalid-request and no port is called', async (_label, request) => {
    const { useCase, spies } = build();
    expect(await useCase.adopt(request as AdoptLandingRequest)).toEqual({ outcome: 'refused', reason: 'invalid-request', wrote: false });
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  });

  it('a deadline already reached is refused before any port', async () => {
    const { useCase, spies } = build();
    expect(await useCase.adopt(asRequest({ deadlineIso: REQUEST.nowIso }))).toEqual({ outcome: 'refused', reason: 'deadline-exceeded', wrote: false });
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  });
});

describe('AdoptLandingUseCase dependencies', () => {
  it('can read the halt and the pause but not set them, cannot update the repository, and holds no forge write port', () => {
    const probe = (deps: AdoptLandingDeps): void => {
      // @ts-expect-error the halt dependency is read-only here
      void deps.halt.set;
      // @ts-expect-error the pause dependency is read-only here
      void deps.killallTrainPause.set;
      // @ts-expect-error the repository dependency has no update here
      void deps.repository.update;
    };
    const exactly: Record<keyof AdoptLandingDeps, true> = {
      meta: true, receipt: true, carry: true, halt: true, killallTrainPause: true, repository: true,
      readRestrictedPaths: true, isProxy: true,
    };
    expect(typeof probe).toBe('function');
    expect(Object.keys(exactly)).toHaveLength(8);
  });
});

