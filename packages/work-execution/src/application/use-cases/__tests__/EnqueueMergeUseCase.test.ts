// KA3-1: the enqueue guard — a halted conductor, a halted killall marker or a
// paused killall train refuses before the queue is touched; a clear trio
// delegates; an invalid request refuses before any halt or pause read.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { EnqueueMergeUseCase } from '../EnqueueMergeUseCase.use-case.js';
import type { MergeQueueEnqueueCommand, MergeQueueRepositoryPort } from '../../ports/out/MergeQueueRepositoryPort.out-port.js';
import type { LandAdoptionKey, LandAdoptionReadResult } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../../ports/out/KillallTrainPausePort.out-port.js';

const command: MergeQueueEnqueueCommand = {
  repository: { owner: 'fleet', repo: 'v2' },
  pullRequest: 7,
  headOid: 'a'.repeat(40),
  tier: 0,
  enqueuedBy: 'cli',
  runId: null,
  entryId: '01JB0000000000000000000000',
  successorEntryId: '01JB0000000000000000000001',
  enqueuedAtIso: '2026-11-01T12:00:00.000Z',
  deadlineIso: '2026-11-01T12:10:00.000Z',
};

const clearHalt = { read: async () => ({ state: 'clear', record: null }) } as Pick<ConductorHaltPort, 'read'>;
const clearMarker = { read: async () => ({ state: 'clear' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>;
const clearPause = { read: async () => ({ status: 'clear' }) } as unknown as Pick<KillallTrainPausePort, 'read'>;

function makeQueue(): MergeQueueRepositoryPort & { calls: number } {
  const queue = {
    calls: 0,
    async enqueueMergeEntry(): Promise<never> {
      queue.calls += 1;
      throw new Error('queue must not be reached by these tests');
    },
  };
  return queue as unknown as MergeQueueRepositoryPort & { calls: number };
}

describe('EnqueueMergeUseCase (KA3-1 halt and pause guards)', () => {
  it('enqueue refuses with halted without calling queue when killallHalt is halted', async () => {
    // Guard: `isKillallHalted` under a 'halted' marker blocks the enqueue
    // before `queue.enqueueMergeEntry`; a queue spy proves it is untouched.
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: clearHalt,
      killallHalt: { read: async () => ({ state: 'halted' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
      killallTrainPause: clearPause,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue refuses with halted without calling queue for a Proxy killallHalt whose traps hide the read method', async () => {
    // Guard: fix round 2, item 1 — the use case threads the trusted detector
    // (`types.isProxy`) into the halt read, so a Proxy port that hides `read`
    // and reports a null prototype is refused fail-closed (halted) instead of
    // reading as an absent method (not halted, guard bypassed).
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({
      queue,
      halt: clearHalt,
      killallHalt: new Proxy(
        { read: async () => ({ state: 'clear' }) },
        {
          getOwnPropertyDescriptor(): undefined {
            return undefined;
          },
          getPrototypeOf(): null {
            return null;
          },
        },
      ) as unknown as Pick<KillallHaltMarkerPort, 'read'>,
      killallTrainPause: clearPause,
      isProxy: types.isProxy,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue refuses with halted without calling queue when killallHalt is unreadable', async () => {
    // Guard: `isKillallHalted` fails closed on an unreadable marker answer.
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: clearHalt,
      killallHalt: { read: async () => ({ state: 'unreadable' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
      killallTrainPause: clearPause,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue refuses with halted without calling queue when killallTrainPause is paused', async () => {
    // Guard: `isKillallTrainPaused` under a 'paused' status blocks the enqueue.
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: clearHalt,
      killallHalt: clearMarker,
      killallTrainPause: { read: async () => ({ status: 'paused' }) } as unknown as Pick<KillallTrainPausePort, 'read'>,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue refuses with halted without calling queue when killallTrainPause is unreadable', async () => {
    // Guard: `isKillallTrainPaused` fails closed on an unreadable pause.
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: clearHalt,
      killallHalt: clearMarker,
      killallTrainPause: { read: async () => ({ status: 'unreadable' }) } as unknown as Pick<KillallTrainPausePort, 'read'>,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue refuses with halted without calling queue when conductor halt is halted', async () => {
    // Guard: the conductor halt arm of `isTrainStepBlocked` (read here with
    // `requireConductorHalt: false`, so a clear-with-agreeing-record answer
    // is the only non-halt).
    const queue = makeQueue();
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: {
        read: async () => ({
          state: 'halted',
          record: { version: 1, halted: true, changedAtIso: '2026-11-01T12:00:00.000Z' },
        }),
      } as unknown as Pick<ConductorHaltPort, 'read'>,
      killallHalt: clearMarker,
      killallTrainPause: clearPause,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(queue.calls).toBe(0);
  });

  it('enqueue delegates to queue when halt, killallHalt, and killallTrainPause are all clear', async () => {
    // Guard: the three clear reads leave the enqueue untouched, so a
    // constant-halted implementation fails here while the four refusal cases
    // above rule out a constant-clear one.
    const queue = makeQueue();
    let delegateCalls = 0;
    queue.enqueueMergeEntry = async () => {
      delegateCalls += 1;
      return { outcome: 'created', entries: [], record: {} as never };
    };
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: clearHalt,
      killallHalt: clearMarker,
      killallTrainPause: clearPause,
    });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'created', entries: [], record: {} });
    expect(delegateCalls).toBe(1);
  });

  it('enqueue refuses with invalid-repository before reading halt or pause when repository is invalid', async () => {
    // Guard: the `isValidRequest` short-circuit — the halt and pause reads
    // are spies, and a zero read count proves the request envelope is
    // validated before any guard port is touched.
    const queue = makeQueue();
    const haltRead = vi.fn(async () => ({ state: 'halted', record: null }) as never);
    const killallRead = vi.fn(async () => ({ state: 'halted' }) as never);
    const pauseRead = vi.fn(async () => ({ status: 'paused' }) as never);
    const useCase = new EnqueueMergeUseCase({ isProxy: types.isProxy,
      queue,
      halt: { read: haltRead } as unknown as Pick<ConductorHaltPort, 'read'>,
      killallHalt: { read: killallRead } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
      killallTrainPause: { read: pauseRead } as unknown as Pick<KillallTrainPausePort, 'read'>,
    });
    await expect(
      useCase.enqueue({ ...command, repository: { owner: '..', repo: 'v2' } }),
    ).resolves.toEqual({ outcome: 'refused', reason: 'invalid-repository' });
    expect(haltRead).not.toHaveBeenCalled();
    expect(killallRead).not.toHaveBeenCalled();
    expect(pauseRead).not.toHaveBeenCalled();
    expect(queue.calls).toBe(0);
  });
});

const HEAD = 'a'.repeat(40);
const SLUG = `${command.repository.owner}/${command.repository.repo}`;

function digestOf(spelling: string): string {
  return createHash('sha256').update(spelling).digest('hex');
}

function adoptionRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    repositoryDigest: 'b'.repeat(64),
    pullRequest: 7,
    baseBranch: 'main',
    tier: 0,
    reviewedHeadOid: HEAD,
    receiptDigest: null,
    receiptKind: null,
    receiptModelFamily: null,
    reviewedPaths: ['src/a.ts'],
    ownerOk: [],
    adopter: 'orchestrator',
    adoptedAtIso: '2026-12-12T11:00:00.000Z',
    status: 'adopted',
    ...overrides,
  };
}

function makeRecordingQueue(): MergeQueueRepositoryPort & { calls: MergeQueueEnqueueCommand[] } {
  const calls: MergeQueueEnqueueCommand[] = [];
  return {
    calls,
    async enqueueMergeEntry(cmd: MergeQueueEnqueueCommand) {
      calls.push(cmd);
      return { outcome: 'created', entries: [], record: {} as never };
    },
  } as unknown as MergeQueueRepositoryPort & { calls: MergeQueueEnqueueCommand[] };
}

type AdoptionsDep = ConstructorParameters<typeof EnqueueMergeUseCase>[0]['adoptions'];

function makeAdoptions(
  answersBySpelling: Readonly<Record<string, unknown>> = {},
  digestFn: (spelling: string) => string = digestOf,
): { readonly adoptions: AdoptionsDep; readonly read: ReturnType<typeof vi.fn>; readonly digest: ReturnType<typeof vi.fn> } {
  const read = vi.fn(async (key: LandAdoptionKey): Promise<LandAdoptionReadResult> => {
    const answer = Object.entries(answersBySpelling)
      .find(([spelling]) => digestFn(spelling) === key.repositoryDigest)?.[1];
    return (answer === undefined ? { status: 'missing' } : answer) as LandAdoptionReadResult;
  });
  const digest = vi.fn(digestFn);
  return { adoptions: { store: { read }, repositoryDigest: digest }, read, digest };
}

function makeUseCase(
  queue: MergeQueueRepositoryPort,
  adoptions?: AdoptionsDep,
  haltPorts?: {
    readonly halt?: Pick<ConductorHaltPort, 'read'>;
    readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'>;
    readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'>;
  },
): EnqueueMergeUseCase {
  return new EnqueueMergeUseCase({
    queue,
    halt: haltPorts?.halt ?? clearHalt,
    killallHalt: haltPorts?.killallHalt ?? clearMarker,
    killallTrainPause: haltPorts?.killallTrainPause ?? clearPause,
    isProxy: types.isProxy,
    ...(adoptions === undefined ? {} : { adoptions }),
  });
}

describe('EnqueueMergeUseCase (live adoption guard)', () => {
  it('enqueue is unchanged without the adoptions dependency', async () => {
    const queue = makeRecordingQueue();
    const useCase = makeUseCase(queue);
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'created', entries: [], record: {} });
    expect(queue.calls).toEqual([command]);

    const halted = makeUseCase(queue, undefined, {
      killallHalt: { read: async () => ({ state: 'halted' }) } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
    });
    await expect(halted.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    await expect(halted.enqueue({ ...command, repository: { owner: '..', repo: 'v2' } }))
      .resolves.toEqual({ outcome: 'refused', reason: 'invalid-repository' });
    expect(queue.calls).toHaveLength(1);
  });

  it('refuses a pull request adopted live', async () => {
    const live = { status: 'ok', record: adoptionRecord({ mode: 'live' }) };
    for (const enqueuedBy of ['cli', 'conductor'] as const) {
      const queue = makeRecordingQueue();
      const { adoptions, read } = makeAdoptions({ [SLUG]: live });
      const useCase = makeUseCase(queue, adoptions);
      await expect(useCase.enqueue({ ...command, enqueuedBy }), enqueuedBy)
        .resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
      expect(queue.calls, enqueuedBy).toHaveLength(0);
      expect(read, enqueuedBy).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses when the adoption cannot be read', async () => {
    const cases: readonly [string, unknown, (spelling: string) => string][] = [
      ['unreadable', { status: 'unreadable' }, digestOf],
      ['unknown-version', { status: 'unknown-version' }, digestOf],
      ['an unknown status', { status: 'other' }, digestOf],
      ['a throwing read', new Error('read-boom'), digestOf],
      ['a null record', { status: 'ok', record: null }, digestOf],
      ['a malformed record', { status: 'ok', record: { mode: 'live' } }, digestOf],
      ['a wrong-typed field', { status: 'ok', record: adoptionRecord({ mode: 7 }) }, digestOf],
      ['an extra key in the record', { status: 'ok', record: adoptionRecord({ extra: 1 }) }, digestOf],
      ['a reserved key in the record', { status: 'ok', record: adoptionRecord({ prototype: 1 }) }, digestOf],
      ['a digest that is not 64 hex', { status: 'missing' }, () => 'not-a-digest'],
      ['a 63-hex digest', { status: 'missing' }, () => 'a'.repeat(63)],
    ];
    for (const [label, answer, digestFn] of cases) {
      const queue = makeRecordingQueue();
      const store = answer instanceof Error
        ? { read: vi.fn(async () => { throw answer; }) }
        : { read: vi.fn(async () => answer as LandAdoptionReadResult) };
      const useCase = makeUseCase(queue, { store, repositoryDigest: vi.fn(digestFn) });
      await expect(useCase.enqueue(command), label).resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
      expect(queue.calls, label).toHaveLength(0);
    }
  });

  it('admits adopt, a missing record and a shadow record', async () => {
    const live = { status: 'ok', record: adoptionRecord({ mode: 'live' }) };
    const cases: readonly [string, MergeQueueEnqueueCommand, Record<string, unknown>, number][] = [
      ['adopt', { ...command, enqueuedBy: 'adopt' }, { [SLUG]: live }, 0],
      ['missing', command, {}, 1],
      ['shadow', { ...command, enqueuedBy: 'conductor' }, { [SLUG]: { status: 'ok', record: adoptionRecord({ mode: 'shadow' }) } }, 1],
      ['absent mode', command, { [SLUG]: { status: 'ok', record: adoptionRecord() } }, 1],
    ];
    for (const [label, request, answers, reads] of cases) {
      const queue = makeRecordingQueue();
      const { adoptions, read, digest } = makeAdoptions(answers);
      const useCase = makeUseCase(queue, adoptions);
      await expect(useCase.enqueue(request), label).resolves.toEqual({ outcome: 'created', entries: [], record: {} });
      expect(queue.calls, label).toEqual([request]);
      expect(read, label).toHaveBeenCalledTimes(reads);
      expect(digest, label).toHaveBeenCalledTimes(reads);
      if (reads > 0) expect(digest, label).toHaveBeenCalledWith(SLUG);
    }
  });

  it('refuses a hostile request before any read', async () => {
    const hostileGetter = { ...command };
    Object.defineProperty(hostileGetter, 'headOid', {
      enumerable: true,
      get() { throw new Error('getter-boom'); },
    });
    const withOwnKey = (key: string, value: unknown): MergeQueueEnqueueCommand => {
      const record = { ...command };
      Object.defineProperty(record, key, { enumerable: true, configurable: true, value });
      return record;
    };
    const wide: Record<string, unknown> = { ...command };
    for (let i = 0; i < 300; i += 1) wide[`extra-${i}`] = 'x';
    const sparseWithItem = new Array<unknown>(2);
    sparseWithItem[1] = 'x';
    const hostile: readonly [string, unknown][] = [
      ['null', null],
      ['undefined', undefined],
      ['an array where the repository is declared', { ...command, repository: [] }],
      ['a sparse array in an extra field', { ...command, extra: new Array(3) }],
      ['a sparse array with an item', { ...command, extra: sparseWithItem }],
      ['a non-iterable array-like object', { ...command, extra: { length: 1, 0: 'x' } }],
      ['an array-like object with an enormous length', { ...command, extra: { length: Number.MAX_SAFE_INTEGER, 0: 'x' } }],
      ['an array-like object in place of the repository', { ...command, repository: { length: 2, 0: 'fleet', 1: 'v2' } }],
      ['a number where a string is declared', { ...command, repository: { owner: 7, repo: 'v2' } }],
      ['a string where a number is declared', { ...command, pullRequest: '7' }],
      ['a throwing getter', hostileGetter],
      ['a Proxy over a valid-looking record', new Proxy({ ...command }, {})],
      ['a __proto__ key', withOwnKey('__proto__', { polluted: true })],
      ['a constructor key', withOwnKey('constructor', 'x')],
      ['a prototype key', withOwnKey('prototype', 'x')],
      ['an over-long string', { ...command, headOid: 'a'.repeat(100_000) }],
      ['an over-wide object', wide],
    ];
    const queue = makeRecordingQueue();
    const haltRead = vi.fn(async () => ({ state: 'halted', record: null }) as never);
    const markerRead = vi.fn(async () => ({ state: 'halted' }) as never);
    const pauseRead = vi.fn(async () => ({ status: 'paused' }) as never);
    const { adoptions, read, digest } = makeAdoptions({ [SLUG]: { status: 'ok', record: adoptionRecord({ mode: 'live' }) } });
    const useCase = new EnqueueMergeUseCase({
      queue,
      halt: { read: haltRead } as unknown as Pick<ConductorHaltPort, 'read'>,
      killallHalt: { read: markerRead } as unknown as Pick<KillallHaltMarkerPort, 'read'>,
      killallTrainPause: { read: pauseRead } as unknown as Pick<KillallTrainPausePort, 'read'>,
      isProxy: types.isProxy,
      adoptions,
    });
    for (const [label, input] of hostile) {
      await expect(useCase.enqueue(input as MergeQueueEnqueueCommand), label)
        .resolves.toEqual({ outcome: 'refused', reason: 'invalid-repository' });
      expect(haltRead, label).not.toHaveBeenCalled();
      expect(markerRead, label).not.toHaveBeenCalled();
      expect(pauseRead, label).not.toHaveBeenCalled();
      expect(read, label).not.toHaveBeenCalled();
      expect(digest, label).not.toHaveBeenCalled();
      expect(queue.calls, label).toHaveLength(0);
    }
  });

  it('judges and queues one copy of the request', async () => {
    const caller: { -readonly [K in keyof MergeQueueEnqueueCommand]: MergeQueueEnqueueCommand[K] } = {
      ...command, headOid: HEAD, pullRequest: 7,
    };
    const queue = makeRecordingQueue();
    const read = vi.fn(async (): Promise<LandAdoptionReadResult> => {
      // Mutate the caller's object during the adoption check; the copy taken at
      // the start must still be what the guard judged and the queue receives.
      caller.headOid = 'd'.repeat(40);
      caller.pullRequest = 99;
      return { status: 'missing' };
    });
    const useCase = makeUseCase(queue, { store: { read }, repositoryDigest: digestOf });
    await expect(useCase.enqueue(caller)).resolves.toEqual({ outcome: 'created', entries: [], record: {} });
    expect(read).toHaveBeenCalledTimes(1);
    expect(queue.calls).toHaveLength(1);
    expect(queue.calls[0]).not.toBe(caller);
    expect(queue.calls[0]).toMatchObject({ headOid: HEAD, pullRequest: 7, repository: { owner: 'fleet', repo: 'v2' } });
    expect(Object.isFrozen(queue.calls[0])).toBe(true);
  });

  it('refuses a live adoption stored under the other repository name', async () => {
    const current = 'martinkrakowski/fleet-waves';
    const earlier = 'martinkrakowski/fleet-v2';
    for (const [slug, other] of [[current, earlier], [earlier, current]] as const) {
      const [owner, repo] = slug.split('/');
      const request: MergeQueueEnqueueCommand = { ...command, repository: { owner, repo } };
      const queue = makeRecordingQueue();
      const { adoptions, read } = makeAdoptions({
        [other]: { status: 'ok', record: adoptionRecord({ repositoryDigest: digestOf(other), mode: 'live' }) },
      });
      const useCase = makeUseCase(queue, adoptions);
      await expect(useCase.enqueue(request), `${slug} / ${other}`)
        .resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
      expect(queue.calls, `${slug} / ${other}`).toHaveLength(0);
      expect(read, `${slug} / ${other}`).toHaveBeenCalledTimes(2);
      expect(read.mock.calls.map(([key]) => key.repositoryDigest), `${slug} / ${other}`)
        .toEqual([digestOf(slug), digestOf(other)]);
    }
  });

  it('checks the invalid request, then the halt, then the adoption, then the queue', async () => {
    const live = { status: 'ok', record: adoptionRecord({ mode: 'live' }) };
    const { adoptions, read } = makeAdoptions({ [SLUG]: live });
    const halted = { read: vi.fn(async () => ({ state: 'halted' }) as never) };
    const queue = makeRecordingQueue();
    const useCase = makeUseCase(queue, adoptions, {
      killallHalt: halted as unknown as Pick<KillallHaltMarkerPort, 'read'>,
    });
    await expect(useCase.enqueue({ ...command, repository: { owner: '..', repo: 'v2' } }))
      .resolves.toEqual({ outcome: 'refused', reason: 'invalid-repository' });
    await expect(useCase.enqueue(command)).resolves.toEqual({ outcome: 'refused', reason: 'halted' });
    expect(halted.read).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(queue.calls).toHaveLength(0);
  });

  it('passes a well-typed but malformed head, tier and id to the queue', async () => {
    const malformed: MergeQueueEnqueueCommand = {
      ...command,
      headOid: 'not-a-head',
      tier: 99,
      entryId: 'bad-id',
      successorEntryId: 'bad-successor',
      enqueuedAtIso: 'not-a-date',
      deadlineIso: 'not-a-date',
    };
    const queue: MergeQueueRepositoryPort = {
      enqueueMergeEntry: vi.fn(async () => ({ outcome: 'refused', reason: 'invalid-head' } as const)),
      dropMergeEntry: vi.fn(async () => ({ outcome: 'refused', reason: 'unknown-entry' } as const)),
      retryMergeEntry: vi.fn(async () => ({ outcome: 'refused', reason: 'unknown-entry' } as const)),
      listMergeEntries: vi.fn(async () => []),
      applyMergeTransition: vi.fn(async () => ({ outcome: 'refused', reason: 'invalid-transition' } as never)),
    };
    const { adoptions } = makeAdoptions();
    const useCase = makeUseCase(queue, adoptions);
    await expect(useCase.enqueue(malformed)).resolves.toEqual({ outcome: 'refused', reason: 'invalid-head' });
    expect(queue.enqueueMergeEntry).toHaveBeenCalledWith(malformed);
  });
});
