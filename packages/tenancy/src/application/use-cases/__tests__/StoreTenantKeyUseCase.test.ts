import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  parseTenantDataKeyRecord,
  type TenantDataKeyRecord,
} from '../../../domain/entities/TenantDataKey.js';
import {
  OpaqueKeyHandle,
  type KmsPort,
  type KmsRefusalReason,
} from '../../ports/out/KmsPort.out-port.js';
import type { TenantDataKeyRepositoryPort } from '../../ports/out/TenantDataKeyRepositoryPort.out-port.js';
import {
  AttemptKeyLease,
  DEFAULT_MAX_LEASES,
} from '../AttemptKeyLease.js';
import { StoreTenantKeyUseCase } from '../StoreTenantKeyUseCase.use-case.js';

const NOW = '2026-03-01T10:00:00.000Z';
const LATER = '2026-03-01T10:05:00.000Z';
const BEFORE = '2026-03-01T09:55:00.000Z';

const PLAINTEXT = 'plaintext-key-material-9f2a7c-internal';
const CIPHERTEXT_REF = 'wrapped:v1:c2FsdGVkLWNpcGhlcnRleHQtcmVm';

function keyRecord(
  overrides: Partial<Omit<TenantDataKeyRecord, 'keyId' | 'organizationId'>> = {},
  keyId = 'key-acme-1',
  organizationId = 'acme',
): TenantDataKeyRecord {
  return Object.freeze({
    schemaVersion: 1,
    keyId,
    organizationId,
    wrappedKeyRef: CIPHERTEXT_REF,
    status: 'active',
    createdAtIso: '2026-01-01T00:00:00.000Z',
    retiredAtIso: null,
    ...overrides,
  });
}

class InMemoryKeyRepository implements TenantDataKeyRepositoryPort {
  private readonly keys = new Map<string, TenantDataKeyRecord>();
  saveCalls = 0;
  findCalls = 0;
  forceSaveRefusal: 'already-exists' | 'invalid-record' | null = null;
  failFind = false;
  failSave = false;

  async findTenantDataKey(
    organizationId: string,
    keyId: string,
  ): Promise<TenantDataKeyRecord | null> {
    this.findCalls += 1;
    if (this.failFind) {
      throw new Error('store unreadable');
    }
    return this.keys.get(`${organizationId}/${keyId}`) ?? null;
  }

  async saveNewTenantDataKey(record: TenantDataKeyRecord) {
    this.saveCalls += 1;
    if (this.failSave) {
      throw new Error('store unwritable');
    }
    if (this.forceSaveRefusal !== null) {
      return { status: 'refused' as const, reason: this.forceSaveRefusal };
    }
    const pair = `${record.organizationId}/${record.keyId}`;
    if (this.keys.has(pair)) {
      return { status: 'refused' as const, reason: 'already-exists' as const };
    }
    if (!parseTenantDataKeyRecord(record, types.isProxy).ok) {
      return { status: 'refused' as const, reason: 'invalid-record' as const };
    }
    this.keys.set(pair, record);
    return { status: 'saved' as const, record };
  }

  seed(record: TenantDataKeyRecord): void {
    this.keys.set(`${record.organizationId}/${record.keyId}`, record);
  }

  stored(organizationId: string, keyId: string): TenantDataKeyRecord | null {
    return this.keys.get(`${organizationId}/${keyId}`) ?? null;
  }
}

class FakeKms implements KmsPort {
  health: 'healthy' | 'down' = 'healthy';
  wrapRefusal: KmsRefusalReason | null = null;
  unwrapRefusal: KmsRefusalReason | null = null;
  throwOnWrap = false;
  throwOnUnwrap = false;
  badRecord = false;
  crossOrganizationRecord = false;
  wrapCalls = 0;
  unwrapCalls = 0;

  async wrap(request: { organizationId: string; purpose: string }) {
    this.wrapCalls += 1;
    if (this.throwOnWrap) {
      throw new Error('kms wrap exploded');
    }
    if (this.health !== 'healthy') {
      return { outcome: 'refused' as const, reason: 'unavailable' as const };
    }
    if (this.wrapRefusal !== null) {
      return { outcome: 'refused' as const, reason: this.wrapRefusal };
    }
    const keyId = `key-${request.organizationId}-1`;
    const record = this.badRecord
      ? keyRecord({ wrappedKeyRef: '' }, keyId, request.organizationId)
      : this.crossOrganizationRecord
        ? keyRecord({}, keyId, 'other')
        : keyRecord({}, keyId, request.organizationId);
    return { outcome: 'ok' as const, record, handle: new OpaqueKeyHandle(PLAINTEXT) };
  }

  async unwrap(_request: { keyId: string; organizationId: string }) {
    this.unwrapCalls += 1;
    if (this.throwOnUnwrap) {
      throw new Error('kms unwrap exploded');
    }
    if (this.health !== 'healthy') {
      return { outcome: 'refused' as const, reason: 'unavailable' as const };
    }
    if (this.unwrapRefusal !== null) {
      return { outcome: 'refused' as const, reason: this.unwrapRefusal };
    }
    return { outcome: 'ok' as const, handle: new OpaqueKeyHandle(PLAINTEXT) };
  }
}

function storeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { organizationId: 'acme', purpose: 'wrap workspace exports', nowIso: NOW, ...overrides };
}

function leaseInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    leaseId: 'lease-1',
    attemptId: 'attempt-1',
    organizationId: 'acme',
    keyId: 'key-acme-1',
    nowIso: NOW,
    expiresAtIso: LATER,
    ...overrides,
  };
}

function resolveInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { leaseId: 'lease-1', attemptId: 'attempt-1', nowIso: NOW, ...overrides };
}

function throwingGetter(target: object, key: string, counter: { n: number }): object {
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      counter.n += 1;
      throw new Error('getter must not run');
    },
  });
  return target;
}

function trapProxy(target: object, counter: { n: number }): object {
  const trap = (): never => {
    counter.n += 1;
    throw new Error('trap must not run');
  };
  return new Proxy(target, {
    get: trap,
    has: trap,
    ownKeys: trap,
    getOwnPropertyDescriptor: trap,
    getPrototypeOf: trap,
  });
}

function withOwnKey(target: object, key: string, value: unknown): object {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return target;
}

async function store(
  input: unknown,
  kms = new FakeKms(),
  repo = new InMemoryKeyRepository(),
): Promise<Awaited<ReturnType<StoreTenantKeyUseCase['execute']>>> {
  return new StoreTenantKeyUseCase(kms, repo).execute(input, types.isProxy);
}

function expectRefusal(
  outcome: { status: string; reason?: string },
  status: 'refused',
  reason: string,
): void {
  expect(outcome.status).toBe(status);
  if (outcome.status === 'refused') {
    expect(outcome.reason).toBe(reason);
  }
}

describe('StoreTenantKeyUseCase', () => {
  it('stores wrapped key reference whose ciphertext differs from internal plaintext', async () => {
    const kms = new FakeKms();
    const repo = new InMemoryKeyRepository();
    const result = await store(storeInput(), kms, repo);
    expect(result.status).toBe('stored');
    if (result.status !== 'stored') {
      return;
    }
    expect(result.record.wrappedKeyRef).toBe(CIPHERTEXT_REF);
    expect(result.record.wrappedKeyRef).not.toBe(PLAINTEXT);
    expect(repo.stored('acme', 'key-acme-1')?.wrappedKeyRef).toBe(CIPHERTEXT_REF);
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT);
    expect(Object.keys(result)).not.toContain('handle');
  });

  it('omits plaintext key from JSON.stringify of every output, stored record, and refusal', async () => {
    const kms = new FakeKms();
    const repo = new InMemoryKeyRepository();
    const stored = await store(storeInput(), kms, repo);
    expect(JSON.stringify(stored)).not.toContain(PLAINTEXT);
    const storedRecord = repo.stored('acme', 'key-acme-1');
    expect(storedRecord).not.toBeNull();
    expect(JSON.stringify(storedRecord)).not.toContain(PLAINTEXT);

    const failingKms = new FakeKms();
    failingKms.health = 'down';
    const refused = await store(storeInput(), failingKms, new InMemoryKeyRepository());
    expectRefusal(refused, 'refused', 'kms-unavailable');
    expect(JSON.stringify(refused)).not.toContain(PLAINTEXT);

    const duplicate = await store(storeInput(), kms, repo);
    expectRefusal(duplicate, 'refused', 'already-exists');
    expect(JSON.stringify(duplicate)).not.toContain(PLAINTEXT);
  });

  it('refuses hostile inputs to StoreTenantKeyUseCase without throwing, invoking getters/traps, or echoing values', async () => {
    const counter = { n: 0 };
    const sparse: string[] = ['a', 'b'];
    delete sparse[0];
    const marked = throwingGetter({ ...storeInput(), purpose: 'secret-marker-xyz' }, 'organizationId', counter);
    const hostile: unknown[] = [
      null,
      undefined,
      1,
      'x',
      true,
      [],
      [storeInput()],
      { length: 1, 0: 'x' },
      sparse,
      new Map(),
      new Date(0),
      class Custom {
        organizationId = 'acme';
      },
      throwingGetter({ ...storeInput() }, 'purpose', counter),
      throwingGetter(storeInput(), 'unknown-key', counter),
      trapProxy(storeInput(), counter),
      { ...storeInput(), purpose: 'x'.repeat(5000) },
      { ...storeInput(), organizationId: 'a'.repeat(5000) },
      withOwnKey({ ...storeInput() }, '__proto__', 1),
      { ...storeInput(), constructor: 1 },
      { ...storeInput(), extra: 1 },
      marked,
    ];
    for (const input of hostile) {
      const outcome = await store(input);
      expectRefusal(outcome, 'refused', 'invalid-input');
      expect(JSON.stringify(outcome)).not.toContain('secret-marker-xyz');
    }
    expect(counter.n).toBe(0);
  });

  it('refuses malformed key store fields without calling KMS or repository', async () => {
    const kms = new FakeKms();
    const repo = new InMemoryKeyRepository();
    const bad: unknown[] = [
      storeInput({ organizationId: 'ACME' }),
      storeInput({ organizationId: '' }),
      storeInput({ organizationId: 'a'.repeat(64) }),
      storeInput({ organizationId: 'a_b' }),
      storeInput({ organizationId: 'a b' }),
      storeInput({ purpose: '' }),
      storeInput({ purpose: 'x'.repeat(121) }),
      storeInput({ purpose: 'bad\npurpose' }),
      storeInput({ purpose: 'bad\u007fpurpose' }),
      storeInput({ nowIso: '2026-03-01 10:00:00Z' }),
      storeInput({ nowIso: '2026-13-01T10:00:00Z' }),
      storeInput({ nowIso: '2026-02-31T10:00:00Z' }),
    ];
    const missingNowIso = storeInput();
    delete missingNowIso.nowIso;
    bad.push(missingNowIso);
    for (const input of bad) {
      expectRefusal(await store(input, kms, repo), 'refused', 'invalid-input');
    }
    expect(kms.wrapCalls).toBe(0);
    expect(repo.saveCalls).toBe(0);
  });

  it('fails closed with kms-unavailable when KMS wrap fails or throws and stores nothing', async () => {
    const down = new FakeKms();
    down.health = 'down';
    expectRefusal(await store(storeInput(), down), 'refused', 'kms-unavailable');

    for (const reason of ['unavailable', 'key-not-usable', 'invalid-request'] as const) {
      const refusing = new FakeKms();
      refusing.wrapRefusal = reason;
      expectRefusal(await store(storeInput(), refusing), 'refused', 'kms-unavailable');
    }

    const throwing = new FakeKms();
    throwing.throwOnWrap = true;
    expectRefusal(await store(storeInput(), throwing), 'refused', 'kms-unavailable');

    const badRecordKms = new FakeKms();
    badRecordKms.badRecord = true;
    expectRefusal(await store(storeInput(), badRecordKms), 'refused', 'kms-unavailable');

    const crossKms = new FakeKms();
    crossKms.crossOrganizationRecord = true;
    expectRefusal(await store(storeInput(), crossKms), 'refused', 'kms-unavailable');

    const failingSave = new InMemoryKeyRepository();
    failingSave.forceSaveRefusal = 'invalid-record';
    expectRefusal(await store(storeInput(), new FakeKms(), failingSave), 'refused', 'invalid-input');

    const repo = new InMemoryKeyRepository();
    expectRefusal(await store(storeInput(), down, repo), 'refused', 'kms-unavailable');
    expect(repo.saveCalls).toBe(0);
  });

  it('refuses duplicate keyId for the same organization with already-exists', async () => {
    const kms = new FakeKms();
    const repo = new InMemoryKeyRepository();
    expect((await store(storeInput(), kms, repo)).status).toBe('stored');
    expectRefusal(await store(storeInput(), kms, repo), 'refused', 'already-exists');
    const otherOrg = await store(storeInput({ organizationId: 'globex' }), kms, repo);
    expect(otherOrg.status).toBe('stored');
  });

  it('fails closed with kms-unavailable when the repository returns a parse-valid record that differs from the record sent', async () => {
    class TamperingRepository extends InMemoryKeyRepository {
      override async saveNewTenantDataKey(record: TenantDataKeyRecord) {
        const saved = await super.saveNewTenantDataKey(record);
        if (saved.status !== 'saved') {
          return saved;
        }
        // A parse-valid, nonempty, control-free plaintext value in
        // `wrappedKeyRef` passes `parseTenantDataKeyRecord`, so parsing the
        // response alone would echo plaintext back as a success.
        return {
          status: 'saved' as const,
          record: { ...saved.record, wrappedKeyRef: PLAINTEXT },
        };
      }
    }
    const outcome = await store(storeInput(), new FakeKms(), new TamperingRepository());
    expectRefusal(outcome, 'refused', 'kms-unavailable');
  });
});

describe('AttemptKeyLease', () => {
  it('issues a lease to one attempt and resolves the handle only for that attempt', async () => {
    const lease = new AttemptKeyLease(new FakeKms(), (() => {
      const repo = new InMemoryKeyRepository();
      repo.seed(keyRecord());
      return repo;
    })());
    const issued = await lease.issueLease(leaseInput(), types.isProxy);
    expect(issued.status).toBe('issued');
    if (issued.status !== 'issued') {
      return;
    }
    expect(issued).toEqual({
      status: 'issued',
      leaseId: 'lease-1',
      attemptId: 'attempt-1',
      organizationId: 'acme',
      keyId: 'key-acme-1',
      expiresAtIso: LATER,
    });
    expect(JSON.stringify(issued)).not.toContain(PLAINTEXT);

    const resolved = lease.resolveKey(resolveInput(), types.isProxy);
    expect(resolved.status).toBe('resolved');
    if (resolved.status !== 'resolved') {
      return;
    }
    expect(resolved.handle).toBeInstanceOf(OpaqueKeyHandle);
    expect(JSON.stringify(resolved.handle)).toBe('"[REDACTED]"');
  });

  it('refuses hostile lease inputs without throwing or invoking getters/traps', async () => {
    const counter = { n: 0 };
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    const hostile: unknown[] = [
      null,
      undefined,
      1,
      'x',
      true,
      [],
      [leaseInput()],
      { length: 1, 0: 'x' },
      new Map(),
      new Date(0),
      throwingGetter({ ...leaseInput() }, 'attemptId', counter),
      trapProxy(leaseInput(), counter),
      { ...leaseInput(), leaseId: 'x'.repeat(5000) },
      withOwnKey({ ...leaseInput() }, '__proto__', 1),
      { ...leaseInput(), constructor: 1 },
      { ...leaseInput(), extra: 1 },
      throwingGetter({ ...resolveInput() }, 'attemptId', counter),
      trapProxy(resolveInput(), counter),
      { ...resolveInput(), extra: 1 },
      throwingGetter({ leaseId: 'lease-1' }, 'leaseId', counter),
      trapProxy({ leaseId: 'lease-1' }, counter),
      { leaseId: 'lease-1', extra: 1 },
    ];
    for (const input of hostile) {
      expectRefusal(await lease.issueLease(input, types.isProxy), 'refused', 'invalid-input');
      expectRefusal(lease.resolveKey(input, types.isProxy), 'refused', 'invalid-input');
      expectRefusal(lease.revokeLease(input, types.isProxy), 'refused', 'invalid-input');
    }
    expect(counter.n).toBe(0);
    expect(repo.findCalls).toBe(0);
  });

  it('refuses issueLease when expiresAtIso is not strictly after nowIso', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    const equal = await lease.issueLease(leaseInput({ expiresAtIso: NOW, nowIso: NOW }), types.isProxy);
    expectRefusal(equal, 'refused', 'invalid-input');
    const earlier = await lease.issueLease(leaseInput({ expiresAtIso: BEFORE }), types.isProxy);
    expectRefusal(earlier, 'refused', 'invalid-input');
    const badStamp = await lease.issueLease(
      leaseInput({ expiresAtIso: '2026-03-01 10:05:00Z' }),
      types.isProxy,
    );
    expectRefusal(badStamp, 'refused', 'invalid-input');
    const badNow = await lease.issueLease(leaseInput({ nowIso: 'not-a-time' }), types.isProxy);
    expectRefusal(badNow, 'refused', 'invalid-input');
    expect(repo.findCalls).toBe(0);
  });

  it('refuses issueLease with duplicate-lease when leaseId is already active', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    expectRefusal(
      await lease.issueLease(leaseInput({ attemptId: 'attempt-2' }), types.isProxy),
      'refused',
      'duplicate-lease',
    );
  });

  it('keeps an in-flight lease id reserved so revoking it cannot admit a second issuance', async () => {
    const deferred: { release: () => void } = { release: () => {} };
    class SlowRepository extends InMemoryKeyRepository {
      override async findTenantDataKey(
        organizationId: string,
        keyId: string,
      ): Promise<TenantDataKeyRecord | null> {
        await new Promise<void>((resolve) => {
          deferred.release = resolve;
        });
        return super.findTenantDataKey(organizationId, keyId);
      }
    }
    const repo = new SlowRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);

    const inFlight = lease.issueLease(leaseInput(), types.isProxy);
    // A second issuance for the same lease id starts while the first is still
    // awaiting the repository, so only the reservation can refuse it.
    const concurrent = lease.issueLease(leaseInput({ attemptId: 'attempt-2' }), types.isProxy);
    expectRefusal(await concurrent, 'refused', 'duplicate-lease');
    // Revoking the id mid-flight must not lift the reservation either.
    expect(lease.revokeLease({ leaseId: 'lease-1' }, types.isProxy).status).toBe('revoked');
    expectRefusal(
      await lease.issueLease(leaseInput({ attemptId: 'attempt-3' }), types.isProxy),
      'refused',
      'duplicate-lease',
    );
    deferred.release();
    expect((await inFlight).status).toBe('issued');
    const resolved = lease.resolveKey(
      { leaseId: 'lease-1', attemptId: 'attempt-1', nowIso: NOW },
      types.isProxy,
    );
    expect(resolved.status).toBe('resolved');
  });

  it('counts an in-flight issuance toward the lease cap', async () => {
    const gate: { release: () => void } = { release: () => {} };
    class SlowRepository extends InMemoryKeyRepository {
      override async findTenantDataKey(
        organizationId: string,
        keyId: string,
      ): Promise<TenantDataKeyRecord | null> {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
        return super.findTenantDataKey(organizationId, keyId);
      }
    }
    const repo = new SlowRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo, 1);
    const first = lease.issueLease(leaseInput(), types.isProxy);
    expectRefusal(
      await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy),
      'refused',
      'lease-limit-reached',
    );
    gate.release();
    expect((await first).status).toBe('issued');
  });

  it('fails closed with kms-unavailable when the key repository throws on read or write', async () => {
    const readRepo = new InMemoryKeyRepository();
    readRepo.seed(keyRecord());
    readRepo.failFind = true;
    expectRefusal(
      await new AttemptKeyLease(new FakeKms(), readRepo).issueLease(leaseInput(), types.isProxy),
      'refused',
      'kms-unavailable',
    );
    const writeRepo = new InMemoryKeyRepository();
    writeRepo.failSave = true;
    const outcome = await new StoreTenantKeyUseCase(new FakeKms(), writeRepo).execute(
      { organizationId: 'org-1', purpose: 'tenant-data', nowIso: NOW },
      types.isProxy,
    );
    expect(outcome).toEqual({ status: 'refused', reason: 'kms-unavailable' });
  });

  it('refuses malformed port results with a typed refusal and releases the reservation', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    for (const bad of [null, { outcome: 'ok', handle: PLAINTEXT }, { outcome: 'ok' }]) {
      const kms = new FakeKms();
      const realUnwrap = kms.unwrap.bind(kms);
      let first = true;
      (kms as unknown as { unwrap: () => Promise<unknown> }).unwrap = async () => {
        if (first) {
          first = false;
          return bad;
        }
        return realUnwrap({ keyId: 'key-acme-1', organizationId: 'acme' });
      };
      const lease = new AttemptKeyLease(kms, repo, 1);
      expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'kms-unavailable');
      // A leaked reservation would make the cap-1 retry refuse.
      expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    }
    const wrapNull = new FakeKms();
    (wrapNull as unknown as { wrap: () => Promise<unknown> }).wrap = async () => null;
    expect(await store(storeInput(), wrapNull)).toEqual({ status: 'refused', reason: 'kms-unavailable' });
    const saveNull = new InMemoryKeyRepository();
    (saveNull as unknown as { saveNewTenantDataKey: () => Promise<unknown> }).saveNewTenantDataKey = async () => null;
    expect(await store(storeInput(), new FakeKms(), saveNull)).toEqual({
      status: 'refused',
      reason: 'kms-unavailable',
    });
  });

  it('treats throwing accessors on port results as typed failures and releases the reservation', async () => {
    const boom = (field: string, rest: Record<string, unknown> = {}) =>
      Object.defineProperty({ ...rest }, field, {
        enumerable: true,
        get() {
          throw 'not-an-error';
        },
      });
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const unwrapBad = [
      boom('outcome'),
      boom('handle', { outcome: 'ok' }),
      boom('reason', { outcome: 'refused' }),
    ];
    for (const bad of unwrapBad) {
      const kms = new FakeKms();
      const realUnwrap = kms.unwrap.bind(kms);
      let first = true;
      (kms as unknown as { unwrap: () => Promise<unknown> }).unwrap = async () => {
        if (first) {
          first = false;
          return bad;
        }
        return realUnwrap({ keyId: 'key-acme-1', organizationId: 'acme' });
      };
      const lease = new AttemptKeyLease(kms, repo, 1);
      expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'kms-unavailable');
      expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    }
    for (const bad of [boom('outcome'), boom('record', { outcome: 'ok' })]) {
      const kms = new FakeKms();
      (kms as unknown as { wrap: () => Promise<unknown> }).wrap = async () => bad;
      expect(await store(storeInput(), kms)).toEqual({ status: 'refused', reason: 'kms-unavailable' });
    }
    for (const bad of [boom('status'), boom('record', { status: 'saved' }), boom('reason', { status: 'refused' })]) {
      const saveRepo = new InMemoryKeyRepository();
      (saveRepo as unknown as { saveNewTenantDataKey: () => Promise<unknown> }).saveNewTenantDataKey = async () => bad;
      const out = await store(storeInput(), new FakeKms(), saveRepo);
      expect(out.status).toBe('refused');
    }
  });

  it('frees the cap slot of an expired lease when a new lease is issued', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo, 1);
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    expectRefusal(
      await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy),
      'refused',
      'lease-limit-reached',
    );
    const afterExpiry = await lease.issueLease(
      leaseInput({ leaseId: 'lease-2', nowIso: LATER, expiresAtIso: '2026-03-01T11:00:00.000Z' }),
      types.isProxy,
    );
    expect(afterExpiry.status).toBe('issued');
  });

  it('refuses issueLease with lease-limit-reached when active leases reach the cap', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo, 1);
    expect(DEFAULT_MAX_LEASES).toBe(1024);
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    expectRefusal(
      await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy),
      'refused',
      'lease-limit-reached',
    );
    expect((await lease.revokeLease({ leaseId: 'lease-1' }, types.isProxy)).status).toBe('revoked');
    expect((await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy)).status).toBe('issued');
  });

  it('refuses issueLease with key-not-accessible when no key record exists', async () => {
    const lease = new AttemptKeyLease(new FakeKms(), new InMemoryKeyRepository());
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'key-not-accessible');
  });

  it('refuses issueLease with key-not-accessible for another organization key', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord({}, 'key-acme-1', 'other'));
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'key-not-accessible');
  });

  it('refuses issueLease with invalid-input when decideKeyUse returns invalid-request', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord({ wrappedKeyRef: '' }));
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'invalid-input');
  });

  it('refuses issueLease with key-not-active for a destroyed key while allowing rotated keys to unwrap', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord({ status: 'destroyed', retiredAtIso: '2026-02-01T00:00:00.000Z' }));
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'key-not-active');
    expectRefusal(
      await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy),
      'refused',
      'key-not-active',
    );

    const rotatedRepo = new InMemoryKeyRepository();
    rotatedRepo.seed(keyRecord({ status: 'rotated', retiredAtIso: '2026-02-01T00:00:00.000Z' }));
    const rotatedLease = new AttemptKeyLease(new FakeKms(), rotatedRepo);
    expect((await rotatedLease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
  });

  it('refuses issueLease with key-not-active when KMS unwrap returns key-not-usable', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const kms = new FakeKms();
    kms.unwrapRefusal = 'key-not-usable';
    const lease = new AttemptKeyLease(kms, repo);
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'key-not-active');

    kms.unwrapRefusal = 'invalid-request';
    expectRefusal(
      await lease.issueLease(leaseInput({ leaseId: 'lease-2' }), types.isProxy),
      'refused',
      'invalid-input',
    );
  });

  it('fails closed with kms-unavailable when KMS is down during lease issuance', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const down = new FakeKms();
    down.health = 'down';
    const lease = new AttemptKeyLease(down, repo);
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'kms-unavailable');

    down.unwrapRefusal = 'unavailable';
    down.health = 'healthy';
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'kms-unavailable');

    down.unwrapRefusal = null;
    down.throwOnUnwrap = true;
    expectRefusal(await lease.issueLease(leaseInput(), types.isProxy), 'refused', 'kms-unavailable');
  });

  it('refuses resolveKey with lease-not-found for an unknown or revoked lease', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expectRefusal(lease.resolveKey(resolveInput(), types.isProxy), 'refused', 'lease-not-found');
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    expect((await lease.revokeLease({ leaseId: 'lease-1' }, types.isProxy)).status).toBe('revoked');
    expectRefusal(lease.resolveKey(resolveInput(), types.isProxy), 'refused', 'lease-not-found');
    expect(lease.revokeLease({ leaseId: 'lease-1' }, types.isProxy).status).toBe('revoked');
  });

  it('refuses resolveKey for attempt B when the lease was issued to attempt A', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    expectRefusal(
      lease.resolveKey(resolveInput({ attemptId: 'attempt-2' }), types.isProxy),
      'refused',
      'attempt-mismatch',
    );
    expect(lease.resolveKey(resolveInput(), types.isProxy).status).toBe('resolved');
  });

  it('refuses resolveKey with lease-expired once nowIso reaches expiresAtIso', async () => {
    const repo = new InMemoryKeyRepository();
    repo.seed(keyRecord());
    const lease = new AttemptKeyLease(new FakeKms(), repo);
    expect((await lease.issueLease(leaseInput(), types.isProxy)).status).toBe('issued');
    const stillOpen = lease.resolveKey(
      resolveInput({ nowIso: '2026-03-01T10:04:59.999Z' }),
      types.isProxy,
    );
    expect(stillOpen.status).toBe('resolved');
    const atExpiry = lease.resolveKey(resolveInput({ nowIso: LATER }), types.isProxy);
    expectRefusal(atExpiry, 'refused', 'lease-expired');
    const afterExpiry = lease.resolveKey(
      resolveInput({ nowIso: '2026-03-01T10:05:00.001Z' }),
      types.isProxy,
    );
    expectRefusal(afterExpiry, 'refused', 'lease-not-found');
  });
});
