/**
 * Tests for CreateOrganizationUseCase (FC3L).
 *
 * Every test title states what it asserts and its body proves it: the
 * repository double is a spy set whose `findOrganization`,
 * `listOrganizations`, `createOrganization` and `saveOrganization` methods
 * are all `vi.fn()`, so every zero-repository-calls assertion fails against
 * an implementation that talks to the store on a refusal path; the constant
 * `{ status: 'refused' }`-only implementation fails the created outcomes and
 * an identity implementation fails the reason checks. No network, no clock
 * reads and no randomness: every instant and id is a literal string.
 */

import { types } from 'node:util';
import { runInNewContext } from 'node:vm';

import { type Mock, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_ORGANIZATION_ID,
  type OrganizationRecord,
} from '../../domain/entities/Organization.js';
import type { ProjectRecord } from '../../domain/entities/Project.js';
import type {
  OrganizationRepositoryPort,
  StoredOrganization,
} from '../ports/out/OrganizationRepositoryPort.out-port.js';
import type { AdmissionGateReaderPort } from '../ports/out/AdmissionGateReaderPort.out-port.js';
import type { CreateOrganizationOutcome } from '../ports/in/CreateOrganizationPort.in-port.js';
import { CreateOrganizationUseCase } from '../use-cases/CreateOrganizationUseCase.use-case.js';

const isProxy = (value: unknown): boolean => types.isProxy(value as object);

/** The open five-key FC3K gate fixture: valid entry and receipts. */
const openGate = Object.freeze({
  state: 'open',
  recordedBy: 'operator',
  recordedAtIso: '2026-05-04T12:00:00Z',
  entryId: 'entry-1',
  blockerReceiptIds: ['receipt-1'],
});

const closedGate: Record<string, unknown> = { ...openGate, state: 'closed' };

/** A valid, non-default organisation record; every instant is a literal string. */
const validRecord: OrganizationRecord = Object.freeze({
  schemaVersion: 1,
  organizationId: 'other-org',
  displayName: 'Other Org',
  status: 'active',
  createdAtIso: '2026-05-01T00:00:00Z',
  retiredAtIso: null,
});

const defaultRecord: OrganizationRecord = Object.freeze({
  ...validRecord,
  organizationId: DEFAULT_ORGANIZATION_ID,
});

interface RepoSpies {
  readonly findOrganization: Mock;
  readonly listOrganizations: Mock;
  readonly createOrganization: Mock;
  readonly saveOrganization: Mock;
  readonly port: OrganizationRepositoryPort;
}

/**
 * A pure in-memory OrganizationRepositoryPort double. Every method is a spy;
 * `holding` seeds the store (a stored record can be saved at revision 1).
 */
function makeRepo(holding: ReadonlyArray<StoredOrganization> = []): RepoSpies {
  const store = new Map<string, StoredOrganization>(holding.map((s) => [s.record.organizationId, s]));
  const emptyProjectOutcome = {
    status: 'refused',
    reason: 'not-found',
  } as const;
  const findOrganization = vi.fn(async (id: string) => store.get(id) ?? null);
  const listOrganizations = vi.fn(async () => [...store.values()]);
  const findProject = vi.fn(async () => null);
  const listProjects = vi.fn(async () => []);
  const createProject = vi.fn(async (_record: ProjectRecord) => emptyProjectOutcome);
  const saveProject = vi.fn(
    async (_record: ProjectRecord, _expectedRevision: number) => emptyProjectOutcome,
  );
  const createOrganization = vi.fn(async (record: OrganizationRecord) => {
    if (store.has(record.organizationId)) {
      return { status: 'refused', reason: 'already-exists' } as const;
    }
    const stored: StoredOrganization = { record, revision: 0 };
    store.set(record.organizationId, stored);
    return { status: 'saved', record, revision: 0 } as const;
  });
  const saveOrganization = vi.fn(
    async (record: OrganizationRecord, expectedRevision: number) => {
      const stored = store.get(record.organizationId);
      if (stored === undefined) {
        return { status: 'refused', reason: 'not-found' } as const;
      }
      if (stored.revision !== expectedRevision) {
        return { status: 'refused', reason: 'stale-revision' } as const;
      }
      const next: StoredOrganization = { record, revision: expectedRevision + 1 };
      store.set(record.organizationId, next);
      return { status: 'saved', record, revision: next.revision } as const;
    },
  );
  return {
    findOrganization,
    listOrganizations,
    createOrganization,
    saveOrganization,
    port: {
      findOrganization,
      listOrganizations,
      createOrganization,
      saveOrganization,
      findProject,
      listProjects,
      createProject,
      saveProject,
    },
  };
}

type GateReader = Mock<(...args: never[]) => unknown>;

/** A gate reader spy answering a fixed (possibly rejecting) gate. */
function gateReader(answer: unknown): GateReader {
  return vi.fn<(...args: never[]) => unknown>(async () => answer);
}

/** Assert an outcome is a refusal and return its reason. */
function reasonOf(outcome: CreateOrganizationOutcome): string {
  expect(outcome.status).toBe('refused');
  return outcome.status === 'refused' ? outcome.reason : '';
}

async function runWith(
  repo: RepoSpies,
  gateReader: GateReader,
): Promise<{ run: (input: unknown) => Promise<CreateOrganizationOutcome> }> {
  const useCase = new CreateOrganizationUseCase({
    organizationRepository: repo.port,
    admissionGateReader: { read: gateReader } as AdmissionGateReaderPort,
    isProxy,
  });
  return { run: (input) => useCase.createOrganization(input) };
}

describe('CreateOrganizationUseCase', () => {
  it('refuses non-default organization creation with gate-closed and makes zero repository calls when the gate is closed', async () => {
    const repo = makeRepo();
    const reader = gateReader(closedGate);
    const { run } = await runWith(repo, reader);
    const outcome = await run(validRecord);
    expect(outcome).toEqual({ status: 'refused', reason: 'gate-closed' });
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('creates non-default organization at revision 0 and saves through OrganizationRepositoryPort when the gate is open with valid entry and receipts', async () => {
    const repo = makeRepo();
    const reader = gateReader(openGate);
    const { run } = await runWith(repo, reader);
    const outcome = await run(validRecord);
    expect(outcome).toEqual({ status: 'created', record: validRecord, revision: 0 });
    expect(repo.createOrganization).toHaveBeenCalledTimes(1);
    expect(repo.createOrganization).toHaveBeenCalledWith(validRecord);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort returns null', async () => {
    const repo = makeRepo();
    const reader = gateReader(null);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort returns undefined', async () => {
    const repo = makeRepo();
    const reader = gateReader(undefined);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort throws synchronously', async () => {
    const repo = makeRepo();
    const reader = vi.fn(() => {
      throw new Error('gate reader down');
    });
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort rejects', async () => {
    const repo = makeRepo();
    const reader = vi.fn(async () => {
      throw new Error('gate reader rejected');
    });
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort returns a rejected promise from another realm', async () => {
    const repo = makeRepo();
    const foreignPromise = runInNewContext('Promise') as typeof Promise;
    const reader = vi.fn(() => foreignPromise.reject(new Error('cross-realm rejection')));
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('creates the organization when AdmissionGateReaderPort returns a fulfilled cross-realm promise holding an open gate', async () => {
    const repo = makeRepo();
    const foreignPromise = runInNewContext('Promise') as typeof Promise;
    const reader = vi.fn(() => foreignPromise.resolve(openGate));
    const { run } = await runWith(repo, reader);
    expect(await run(validRecord)).toEqual({
      status: 'created',
      record: validRecord,
      revision: 0,
    });
    expect(repo.createOrganization).toHaveBeenCalledTimes(1);
    expect(repo.createOrganization).toHaveBeenCalledWith(validRecord);
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort returns a rejected promise-like with an own then method', async () => {
    const repo = makeRepo();
    const rejectingLike = {
      then: (onFulfilled: unknown, onRejected: unknown): void => {
        (onRejected as (error: Error) => void)(new Error('promise-like rejection'));
      },
    };
    const reader = vi.fn(() => rejectingLike);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-unreadable and makes zero repository calls when AdmissionGateReaderPort returns a rejected callable thenable', async () => {
    const repo = makeRepo();
    // JavaScript promise assimilation accepts functions with a `then`
    // method, so this callable thenable must be awaited: its rejection is a
    // gate-unreadable refusal, never a gate leaking into the decider.
    const rejectingCallableThenable = Object.assign(
      (): void => {},
      {
        then: (onFulfilled: unknown, onRejected: unknown): void => {
          (onRejected as (error: Error) => void)(new Error('callable thenable rejection'));
        },
      },
    );
    const reader = vi.fn(() => rejectingCallableThenable);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-unreadable');
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-invalid without invoking the getPrototypeOf trap when AdmissionGateReaderPort returns a Proxy gate', async () => {
    const repo = makeRepo();
    const trap = vi.fn();
    const hostileGate = new Proxy(
      { ...openGate },
      {
        getPrototypeOf: (target) => {
          trap();
          return Reflect.getPrototypeOf(target);
        },
      },
    );
    // A plain reader spy, not `vi.fn()`: the vitest spy wrapper runs
    // `instanceof Error` on every recorded return value, which would itself
    // invoke the Proxy's `getPrototypeOf` trap — harness noise, not the
    // code under test. A synchronous return: resolving an async result with
    // the Proxy would itself run a `then` trap during promise resolution,
    // which is the promise machinery, not the gate read.
    let readerCalls = 0;
    const reader = (): unknown => {
      readerCalls += 1;
      return hostileGate;
    };
    const useCase = new CreateOrganizationUseCase({
      organizationRepository: repo.port,
      admissionGateReader: { read: reader } as AdmissionGateReaderPort,
      isProxy,
    });
    const outcome = await useCase.createOrganization(validRecord);
    expect(outcome.status).toBe('refused');
    expect(reasonOf(outcome)).toBe('gate-invalid');
    // `instanceof Promise` would run this trap, so the awaitable check must
    // consult the detector first and the trap must stay unrun.
    expect(trap).not.toHaveBeenCalled();
    expect(readerCalls).toBe(1);
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-invalid without running any trap when the gate returned by AdmissionGateReaderPort has a Proxy prototype', async () => {
    const repo = makeRepo();
    const trap = vi.fn();
    const hostileProto = new Proxy(
      {},
      {
        getOwnPropertyDescriptor: (target, key) => {
          trap();
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf: (target) => {
          trap();
          return Reflect.getPrototypeOf(target);
        },
      },
    );
    const hostileGate = Object.create(hostileProto) as Record<string, unknown>;
    Object.assign(hostileGate, openGate);
    let readerCalls = 0;
    const reader = (): unknown => {
      readerCalls += 1;
      return hostileGate;
    };
    const useCase = new CreateOrganizationUseCase({
      organizationRepository: repo.port,
      admissionGateReader: { read: reader } as AdmissionGateReaderPort,
      isProxy,
    });
    const outcome = await useCase.createOrganization(validRecord);
    expect(reasonOf(outcome)).toBe('gate-invalid');
    expect(trap).not.toHaveBeenCalled();
    expect(readerCalls).toBe(1);
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-invalid without awaiting when the gate has a prototype chain longer than the fixed bound', async () => {
    const repo = makeRepo();
    // The `then` slot sits beyond the bound, so it is never reached; were it
    // reached the never-settling thenable would hang the gate read.
    const farLink = Object.create(Object.prototype) as object;
    Object.defineProperty(farLink, 'then', { value: () => undefined, configurable: true });
    let proto: object = farLink;
    for (let i = 0; i < 20; i += 1) {
      proto = Object.create(proto) as object;
    }
    const hostileGate = Object.create(proto) as Record<string, unknown>;
    Object.assign(hostileGate, openGate);
    const useCase = new CreateOrganizationUseCase({
      organizationRepository: repo.port,
      admissionGateReader: { read: () => hostileGate } as unknown as AdmissionGateReaderPort,
      isProxy,
    });
    const outcome = await useCase.createOrganization(validRecord);
    expect(reasonOf(outcome)).toBe('gate-invalid');
    expect(repo.createOrganization).not.toHaveBeenCalled();
  });

  it('propagates a repository write failure instead of reporting an invalid organization', async () => {
    const repo = makeRepo();
    repo.createOrganization.mockRejectedValueOnce(new Error('store down'));
    const useCase = new CreateOrganizationUseCase({
      organizationRepository: repo.port,
      admissionGateReader: { read: async () => openGate } as AdmissionGateReaderPort,
      isProxy,
    });
    await expect(useCase.createOrganization(validRecord)).rejects.toThrow('store down');
  });

  it('refuses with gate-invalid without awaiting when the gate has an accessor then whose getter is never invoked', async () => {
    const repo = makeRepo();
    const thenGetter = vi.fn(() => () => {});
    const accessorThenGate = {
      ...openGate,
      get then(): unknown {
        return thenGetter();
      },
    };
    const reader = vi.fn(() => accessorThenGate);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('gate-invalid');
    expect(thenGetter).not.toHaveBeenCalled();
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-invalid and makes zero repository calls when AdmissionGateReaderPort returns a hostile Proxy gate without invoking traps', async () => {
    const repo = makeRepo();
    const trap = vi.fn();
    const hostileGate = new Proxy(
      { ...openGate },
      {
        get: (target, prop, receiver) => {
          trap(prop);
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    // A synchronous return: resolving an async result with the Proxy would
    // itself run a `then` trap during promise resolution, which is the
    // promise machinery, not the gate read.
    const reader = vi.fn(() => hostileGate);
    const { run } = await runWith(repo, reader);
    const outcome = await run(validRecord);
    expect(outcome.status).toBe('refused');
    expect(reasonOf(outcome)).toBe('gate-invalid');
    expect(trap).not.toHaveBeenCalled();
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses with gate-invalid and passes through the decider reason when the gate has invalid-recorded-by, invalid-recorded-at, invalid-gate-state, or a getter (never invoked)', async () => {
    const repo = makeRepo();
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ['invalid-recorded-by', { ...openGate, recordedBy: '   ' }, 'invalid-recorded-by'],
      ['invalid-recorded-at', { ...openGate, recordedAtIso: 'not-a-time' }, 'invalid-recorded-at'],
      ['invalid-gate-state', { ...openGate, state: 'ajar' }, 'invalid-gate-state'],
    ];
    for (const [label, gate, expectedReason] of cases) {
      const reader = gateReader(gate);
      const { run } = await runWith(repo, reader);
      const outcome = await run(validRecord);
      expect(outcome).toEqual({ status: 'refused', reason: 'gate-invalid', gateReason: expectedReason });
      expect(outcome, label).toEqual({
        status: 'refused',
        reason: 'gate-invalid',
        gateReason: expectedReason,
      });
      expect(repo.findOrganization).not.toHaveBeenCalled();
      expect(repo.listOrganizations).not.toHaveBeenCalled();
      expect(repo.createOrganization).not.toHaveBeenCalled();
      expect(repo.saveOrganization).not.toHaveBeenCalled();
    }
    // A getter that would answer any read is never invoked: the snapshot
    // refuses accessors by descriptor.
    const getter = vi.fn(() => 'open');
    const getterGate = {
      ...openGate,
      get state(): unknown {
        return getter();
      },
    };
    const getterReader = gateReader(getterGate);
    const { run: runGetter } = await runWith(repo, getterReader);
    const getterOutcome = await runGetter(validRecord);
    expect(getterOutcome.status).toBe('refused');
    expect(reasonOf(getterOutcome)).toBe('gate-invalid');
    expect(getter).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
  });

  it('creates DEFAULT_ORGANIZATION_ID even when the gate is closed and never calls AdmissionGateReaderPort', async () => {
    const repo = makeRepo();
    const reader = vi.fn(async () => closedGate);
    const { run } = await runWith(repo, reader);
    const outcome = await run(defaultRecord);
    expect(outcome).toEqual({ status: 'created', record: defaultRecord, revision: 0 });
    expect(reader).not.toHaveBeenCalled();
  });

  it('calls AdmissionGateReaderPort once per non-default create and refuses the second create with gate-closed after the gate closes (no caching)', async () => {
    const repo = makeRepo();
    const reader = gateReader(openGate);
    const { run } = await runWith(repo, reader);
    expect(await run(validRecord)).toEqual({
      status: 'created',
      record: validRecord,
      revision: 0,
    });
    const secondRecord: OrganizationRecord = Object.freeze({
      ...validRecord,
      organizationId: 'third-org',
    });
    reader.mockImplementation(async () => closedGate);    expect(reasonOf(await run(secondRecord))).toBe('gate-closed');
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('refuses hostile organization inputs (null, undefined, primitive, array, array-like, non-iterable, array hole, getter never invoked, Proxy, enormous string/length, prototype-polluting key) with invalid-organization and zero gate or repository calls', async () => {
    const repo = makeRepo();
    const reader = vi.fn(async () => openGate);
    const { run } = await runWith(repo, reader);
    const enormous: Record<string, unknown> = {
      ...validRecord,
      displayName: 'a'.repeat(4097),
    };
    const polluting: Record<string, unknown> = {
      ...validRecord,
      ['__proto__']: { admin: true },
    };
    const getter = vi.fn(() => 'x');
    const getterInput = {
      ...validRecord,
      get displayName(): unknown {
        return getter();
      },
    };
    const arrayLike: Record<number, unknown> & { length: number } = {
      0: 'a',
      length: 1,
    };
    const hostiles: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['primitive', 7],
      ['array', [validRecord]],
      ['array-like', arrayLike],
      ['array hole', Array(2)],
      ['non-iterable prototype', Object.create({ nested: true })],
      ['getter never invoked', getterInput],
      ['Proxy', new Proxy({ ...validRecord }, {})],
      ['enormous string/length', enormous],
      ['prototype-polluting key', polluting],
    ];
    for (const [label, value] of hostiles) {
      const outcome = await run(value);
      expect(outcome, label).toEqual({ status: 'refused', reason: 'invalid-organization' });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(repo.findOrganization).not.toHaveBeenCalled();
    expect(repo.listOrganizations).not.toHaveBeenCalled();
    expect(repo.createOrganization).not.toHaveBeenCalled();
    expect(repo.saveOrganization).not.toHaveBeenCalled();
  });

  it('refuses duplicate non-default organization creation with already-exists when the repository already holds the organizationId', async () => {
    const repo = makeRepo([{ record: validRecord, revision: 1 }]);
    const reader = gateReader(openGate);
    const { run } = await runWith(repo, reader);
    expect(reasonOf(await run(validRecord))).toBe('already-exists');
  });
});
