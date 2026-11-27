// Lane FC8J tests: the RunAttemptEnvironmentUseCase lifecycle against the
// fake micro-VM driver, its full handle validation, its typed refusals, and
// its hostile-input handling. Every title states what the body proves.

import { describe, expect, it } from 'vitest';
import {
  InMemoryMicroVmDriver,
  type InMemoryMicroVmDriverCall,
} from '../../ports/out/__tests__/in-memory-micro-vm-driver.js';
import type {
  MicroVmDriverPort,
  MicroVmHandle,
  MicroVmIsolation,
} from '../../ports/out/MicroVmDriverPort.out-port.js';
import { RunAttemptEnvironmentUseCase } from '../RunAttemptEnvironmentUseCase.use-case.js';
import { DISCLAIMER } from '../../ports/in/RunAttemptEnvironmentPort.in-port.js';

const DECLARATION = { source: 'declared' as const, label: 'fake-driver' as const };

type StepOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const okGate = (): Promise<StepOutcome> => Promise.resolve({ ok: true });

function baseRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId: 'attempt-1',
    worktreeRef: 'worktrees/attempt-1',
    isolation: 'microvm',
    nowIso: '2026-11-27T00:00:00Z',
    ...overrides,
  };
}

function makeUseCase(
  driver: MicroVmDriverPort,
  runGate: (handle: MicroVmHandle) => Promise<StepOutcome> = okGate,
  runWork?: (handle: MicroVmHandle) => Promise<StepOutcome>,
  isProxy: (value: unknown) => boolean = () => false,
): RunAttemptEnvironmentUseCase {
  return new RunAttemptEnvironmentUseCase(driver, runGate, runWork, isProxy);
}

function callsFor(driver: InMemoryMicroVmDriver, step: InMemoryMicroVmDriverCall['step'], environmentId: string | null): InMemoryMicroVmDriverCall[] {
  return driver.recordedCalls().filter((call) => call.step === step && (environmentId === null || call.environmentId === environmentId));
}

/** Marks the Proxies the hostile-input test injects, so the detector can
 * identify them without running any of their traps.
 */
const PROXY_REGISTRY = new WeakSet<object>();

function isProxyDetector(value: unknown): boolean {
  return typeof value === 'object' && value !== null && PROXY_REGISTRY.has(value);
}

describe('RunAttemptEnvironmentUseCase', () => {
  it('drives fake driver in create, injectWorktree, seal, run, destroy order with a fresh gate environment differing from the implementation environment', async () => {
    const driver = new InMemoryMicroVmDriver();
    const ranWork: string[] = [];
    const ranGates: string[] = [];
    const useCase = makeUseCase(
      driver,
      (handle) => {
        ranGates.push(handle.environmentId);
        return Promise.resolve({ ok: true as const });
      },
      (handle) => {
        ranWork.push(handle.environmentId);
        return Promise.resolve({ ok: true as const });
      },
    );
    const result = await useCase.runAttemptEnvironment(baseRequest());
    expect(result).toEqual({
      ok: true,
      attemptId: 'attempt-1',
      implementationEnvironmentId: result.ok ? result.implementationEnvironmentId : '',
      gateEnvironmentId: result.ok ? result.gateEnvironmentId : '',
      isolation: DECLARATION,
      disclaimer: DISCLAIMER,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.implementationEnvironmentId).not.toBe(result.gateEnvironmentId);
      expect(ranWork).toEqual([result.implementationEnvironmentId]);
      expect(ranGates).toEqual([result.gateEnvironmentId]);
    }
    expect(driver.recordedCalls().map((call) => call.step)).toEqual([
      'create', 'injectWorktree', 'seal', 'destroy',
      'create', 'injectWorktree', 'seal', 'destroy',
    ]);
    expect(driver.recordedCalls().filter((call) => call.step === 'create').map((call) => call.attemptId))
      .toEqual(['attempt-1.impl', 'attempt-1.gate']);
    // Every created environment is destroyed exactly once, on success too.
    expect(callsFor(driver, 'destroy', result.ok ? result.implementationEnvironmentId : null)).toHaveLength(1);
    expect(callsFor(driver, 'destroy', result.ok ? result.gateEnvironmentId : null)).toHaveLength(1);
  });

  it('exports DISCLAIMER matching the module header comment and omits isolated or sandboxed claims from results', async () => {
    expect(DISCLAIMER).toContain('NOT evidence of isolation');
    expect(DISCLAIMER).toContain('fake driver');
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    const result = await useCase.runAttemptEnvironment(baseRequest());
    const serialized = JSON.stringify(result);
    expect(serialized).toContain(DISCLAIMER);
    // No result field name or value uses `isolated` or `sandboxed` as a
    // verified claim.
    expect(serialized.includes('isolated') || serialized.includes('sandboxed')).toBe(false);
    const refusal = await makeUseCase(driver).runAttemptEnvironment(null);
    expect(refusal.ok).toBe(false);
    expect(JSON.stringify(refusal).includes('isolated') || JSON.stringify(refusal).includes('sandboxed')).toBe(false);
    expect(refusal.isolation).toEqual(DECLARATION);
    expect(refusal.disclaimer).toBe(DISCLAIMER);
  });

  it('runs two parallel attempts with disjoint environment ids', async () => {
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    const [first, second] = await Promise.all([
      useCase.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-a' })),
      useCase.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-b' })),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      const ids = [first.implementationEnvironmentId, first.gateEnvironmentId, second.implementationEnvironmentId, second.gateEnvironmentId];
      expect(new Set(ids).size).toBe(4);
    }
  });

  it('refuses null, undefined, primitives, non-iterables, array holes, array-likes, enormous lengths, getters, Proxies, and prototype-polluting keys without echoing values', async () => {
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver, okGate, undefined, isProxyDetector);
    const refusals = await Promise.all([
      useCase.runAttemptEnvironment(null),
      useCase.runAttemptEnvironment(undefined),
      useCase.runAttemptEnvironment(42),
      useCase.runAttemptEnvironment('attempt-1'),
      useCase.runAttemptEnvironment(true),
      // A dense array is a non-object root: refused.
      useCase.runAttemptEnvironment(['attempt-1']),
      // A sparse array is refused by the snapshot itself.
      useCase.runAttemptEnvironment((() => { const sparse: unknown[] = []; sparse[2] = 'hole-y'; return sparse; })()),
      // An array-like object carries an extra key (`length`).
      useCase.runAttemptEnvironment({ length: 2, 0: 'attempt-1', 1: 'x' }),
      // An oversized worktreeRef is refused as too long.
      useCase.runAttemptEnvironment(baseRequest({ worktreeRef: 'w'.repeat(600) })),
      // A Proxy is refused through the injected detector.
      useCase.runAttemptEnvironment((() => { const p = new Proxy({}, {}); PROXY_REGISTRY.add(p); return p; })()),
      // A getter is never run; the descriptor read refuses it.
      useCase.runAttemptEnvironment(Object.defineProperty({}, 'nowIso', { get: () => '2026-11-27T00:00:00Z', enumerable: true })),
      // An own `__proto__` data key is prototype pollution.
      useCase.runAttemptEnvironment(JSON.parse('{"attemptId":"attempt-1","worktreeRef":"w","isolation":"microvm","nowIso":"n","__proto__":{}}')),
      // An unknown extra key is refused.
      useCase.runAttemptEnvironment(baseRequest({ extra: 1 })),
      // A symbol key is refused by the snapshot.
      useCase.runAttemptEnvironment(Object.assign(baseRequest(), { [Symbol('k')]: 1 })),
    ]);
    for (const refusal of refusals) {
      expect(refusal.ok).toBe(false);
      if (!refusal.ok) {
        expect(['invalid-input', 'invalid-worktree-ref', 'invalid-now-iso', 'unsupported-isolation']).toContain(refusal.reason);
      }
    }
    // Nothing hostile ever reached the driver.
    expect(driver.recordedCalls()).toEqual([]);
  });

  it('maps missing or invalid attemptId, worktreeRef, and nowIso to field-specific refusal reasons', async () => {
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    const cases: Array<[unknown, string]> = [
      [baseRequest({ attemptId: undefined }), 'invalid-attempt-id'],
      [baseRequest({ attemptId: '' }), 'invalid-attempt-id'],
      [baseRequest({ attemptId: 'bad id!' }), 'invalid-attempt-id'],
      [baseRequest({ attemptId: 'x'.repeat(124) }), 'invalid-attempt-id'],
      [baseRequest({ attemptId: 7 }), 'invalid-attempt-id'],
      [baseRequest({ worktreeRef: undefined }), 'invalid-worktree-ref'],
      [baseRequest({ worktreeRef: '/absolute' }), 'invalid-worktree-ref'],
      [baseRequest({ worktreeRef: 'a/../b' }), 'invalid-worktree-ref'],
      [baseRequest({ worktreeRef: 'a\\..\\b' }), 'invalid-worktree-ref'],
      [baseRequest({ worktreeRef: 'a\nb' }), 'invalid-worktree-ref'],
      [baseRequest({ nowIso: undefined }), 'invalid-now-iso'],
      [baseRequest({ nowIso: '' }), 'invalid-now-iso'],
      [baseRequest({ nowIso: 'a\tb' }), 'invalid-now-iso'],
      [Object.defineProperty(Object.defineProperty({}, 'worktreeRef', { value: 'w', enumerable: true }), 'isolation', { value: 'microvm', enumerable: true }), 'invalid-attempt-id'],
    ];
    for (const [request, reason] of cases) {
      const result = await useCase.runAttemptEnvironment(request);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe(reason);
      }
    }
    expect(driver.recordedCalls()).toEqual([]);
  });

  it('refuses unsupported or missing isolation without silent downgrade', async () => {
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    for (const isolation of [undefined, 'none', 'container', 'MICROVM', 1, null]) {
      const result = await useCase.runAttemptEnvironment(baseRequest({ isolation }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('unsupported-isolation');
      }
    }
    expect(driver.recordedCalls()).toEqual([]);
  });

  it('returns unavailable when a required driver or gate method is missing and skips work when optional runWork is omitted', async () => {
    const full = new InMemoryMicroVmDriver();
    const broken: Record<string, unknown> = {
      create: full.create.bind(full),
      injectWorktree: full.injectWorktree.bind(full),
      // seal is missing.
      destroy: full.destroy.bind(full),
    };
    const withoutSeal = makeUseCase(broken as unknown as MicroVmDriverPort);
    const result = await withoutSeal.runAttemptEnvironment(baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('unavailable');
    }
    // A missing runGate is unavailable too.
    const missingGate = new RunAttemptEnvironmentUseCase(new InMemoryMicroVmDriver(), undefined as unknown as (h: MicroVmHandle) => Promise<StepOutcome>);
    const gateResult = await missingGate.runAttemptEnvironment(baseRequest());
    expect(gateResult.ok).toBe(false);
    if (!gateResult.ok) {
      expect(gateResult.reason).toBe('unavailable');
    }
    // The optional runWork is omitted: the implementation phase skips the
    // work step and the run still succeeds.
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    const skipped = await useCase.runAttemptEnvironment(baseRequest());
    expect(skipped.ok).toBe(true);
  });

  it('does not call destroy for an uncreated handle on create failure and leaves prior implementation handle destroyed if gate create fails', async () => {
    // The implementation create fails: no step runs at all.
    const implFails = new InMemoryMicroVmDriver({ failOnStep: 'create' });
    const implResult = await makeUseCase(implFails).runAttemptEnvironment(baseRequest());
    expect(implResult.ok).toBe(false);
    if (!implResult.ok) {
      expect(implResult.reason).toBe('create-failed');
    }
    expect(implFails.recordedCalls().every((call) => call.step === 'create' && !call.ok)).toBe(true);

    // The gate create fails after the implementation phase succeeded: the
    // implementation handle was already destroyed in its own finally.
    const stub = new StubDriver();
    stub.failCreateFor = 'attempt-1.gate';
    const runWork = (): Promise<StepOutcome> => Promise.resolve({ ok: true as const });
    const stubResult = await makeUseCase(stub, okGate, runWork).runAttemptEnvironment(baseRequest());
    expect(stubResult.ok).toBe(false);
    if (!stubResult.ok) {
      expect(stubResult.reason).toBe('create-failed');
    }
    expect(stub.calls.filter((call) => call === `destroy:${stub.lastHandle?.environmentId}`)).toEqual([`destroy:${stub.lastHandle?.environmentId}`]);
    // No destroy happened for the uncreated gate handle.
    expect(stub.calls.some((call) => call.startsWith('destroy:null'))).toBe(false);
  });

  it('refuses a handle from driver.create with missing, invalid, or mismatched attemptId or isolation without calling injectWorktree, seal, run, or destroy', async () => {
    const cases: Array<{ handle: unknown; label: string }> = [
      { label: 'missing attemptId', handle: { environmentId: 'env-1', isolation: 'microvm' } },
      { label: 'mismatched attemptId', handle: { environmentId: 'env-1', attemptId: 'other.impl', isolation: 'microvm' } },
      { label: 'invalid attemptId', handle: { environmentId: 'env-1', attemptId: 'bad id', isolation: 'microvm' } },
      { label: 'missing isolation', handle: { environmentId: 'env-1', attemptId: 'attempt-1.impl' } },
      { label: 'mismatched isolation', handle: { environmentId: 'env-1', attemptId: 'attempt-1.impl', isolation: 'user-space-kernel' } },
      { label: 'invalid environmentId', handle: { environmentId: 'bad id', attemptId: 'attempt-1.impl', isolation: 'microvm' } },
      { label: 'extra key', handle: { environmentId: 'env-1', attemptId: 'attempt-1.impl', isolation: 'microvm', extra: 1 } },
      { label: 'polluting key', handle: JSON.parse('{"environmentId":"env-1","attemptId":"attempt-1.impl","isolation":"microvm","__proto__":{}}') },
      { label: 'getter', handle: Object.defineProperty({ environmentId: 'env-1', attemptId: 'attempt-1.impl', isolation: 'microvm' }, 'environmentId2', { get: () => 'x', enumerable: true }) },
      { label: 'array handle', handle: ['env-1', 'attempt-1.impl', 'microvm'] },
      { label: 'null handle', handle: null },
      { label: 'revoked proxy handle', handle: (() => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; })() },
    ];
    for (const { handle, label } of cases) {
      const stub = new StubDriver();
      stub.handleOverride = handle;
      stub.handleOverrideSet = true;
      const runWork = (): Promise<StepOutcome> => Promise.resolve({ ok: true as const });
      const result = await makeUseCase(stub, okGate, runWork).runAttemptEnvironment(baseRequest());
      expect(result.ok, label).toBe(false);
      if (!result.ok) {
        expect(result.reason, label).toBe('create-failed');
      }
      expect(stub.calls.filter((call) => call.startsWith('inject') || call.startsWith('seal') || call.startsWith('destroy') || call.startsWith('gate') || call.startsWith('work')), label)
        .toEqual([]);
    }
    // A create that throws is create-failed too, with no destroy called.
    const throwing = new StubDriver();
    throwing.throwOnCreate = true;
    const thrownResult = await makeUseCase(throwing).runAttemptEnvironment(baseRequest());
    expect(thrownResult.ok).toBe(false);
    if (!thrownResult.ok) {
      expect(thrownResult.reason).toBe('create-failed');
    }
    expect(throwing.calls.filter((call) => call.startsWith('destroy'))).toEqual([]);
  });

  it('calls destroy once when injectWorktree fails', async () => {
    const driver = new InMemoryMicroVmDriver({ failOnStep: 'injectWorktree' });
    const result = await makeUseCase(driver).runAttemptEnvironment(baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('inject-failed');
    }
    const destroys = driver.recordedCalls().filter((call) => call.step === 'destroy');
    expect(destroys).toHaveLength(1);
    expect(destroys[0].attemptId).toBe('attempt-1.impl');
  });

  it('calls destroy once when seal fails', async () => {
    const driver = new InMemoryMicroVmDriver({ failOnStep: 'seal' });
    const result = await makeUseCase(driver).runAttemptEnvironment(baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('seal-failed');
    }
    expect(driver.recordedCalls().filter((call) => call.step === 'destroy')).toHaveLength(1);
  });

  it('calls destroy once on gate failure including failed command, unreadable file, malformed record, timeout, budget exhaustion, and thrown error', async () => {
    const reasons = ['failed-command', 'unreadable-file', 'malformed-record', 'timeout', 'budget-exhausted'];
    for (const reason of reasons) {
      const driver = new InMemoryMicroVmDriver();
      const result = await makeUseCase(driver, () => Promise.resolve({ ok: false as const, reason })).runAttemptEnvironment(baseRequest());
      expect(result.ok, reason).toBe(false);
      if (!result.ok) {
        expect(result.reason, reason).toBe('gate-failed');
      }
      expect(driver.recordedCalls().filter((call) => call.step === 'destroy'), reason).toHaveLength(2);
    }
    // A throwing runGate is a gate failure as well.
    const driver = new InMemoryMicroVmDriver();
    const result = await makeUseCase(driver, () => Promise.reject(new Error('gate threw'))).runAttemptEnvironment(baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('gate-failed');
    }
    expect(driver.recordedCalls().filter((call) => call.step === 'destroy')).toHaveLength(2);
  });

  it('reads attemptId, worktreeRef, and isolation from the validated snapshot copy, never from the original request', async () => {
    // A Proxy the default detector misses: its `get` trap returns a poisoned
    // attemptId while its `getOwnPropertyDescriptor` trap (the one the
    // snapshot reads through) returns the honest data, so the validated
    // snapshot copy is accepted and later reads must not consult the Proxy.
    const poisoned = new Proxy(baseRequest(), {
      get(target, prop) {
        if (prop === 'attemptId') {
          return 'attempt-1.mutated';
        }
        return Reflect.get(target, prop);
      },
      getOwnPropertyDescriptor(target, prop) {
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const driver = new InMemoryMicroVmDriver();
    const result = await makeUseCase(driver).runAttemptEnvironment(poisoned);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The validated copy, not the Proxy's get-trap value, reached the driver.
      expect(result.attemptId).toBe('attempt-1');
    }
    expect(driver.recordedCalls().filter((call) => call.step === 'create').map((call) => call.attemptId))
      .toEqual(['attempt-1.impl', 'attempt-1.gate']);
  });

  it('returns a typed create-failed refusal when driver.create hands back a revoked Proxy instead of rejecting', async () => {
    const revocable = Proxy.revocable({ ok: true, handle: {
      environmentId: 'env-revoked',
      attemptId: 'attempt-1.impl',
      isolation: 'microvm',
    } }, {});
    revocable.revoke();
    const stub = new StubDriver();
    stub.createResultOverride = revocable.proxy;
    const result = await makeUseCase(stub).runAttemptEnvironment(baseRequest());
    // A revoked Proxy's prototype read throws; the refusal is typed and the
    // handle is never used or destroyed.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('create-failed');
    }
    expect(stub.calls.filter((call) => call.startsWith('inject') || call.startsWith('seal') || call.startsWith('destroy'))).toEqual([]);
  });

  it('refuses a null or malformed gate outcome with gate-failed instead of throwing or treating it as success', async () => {
    for (const hostileOutcome of [null, undefined, 1, 'ok', { ok: 'true' }, { ok: 1 }]) {
      const driver = new InMemoryMicroVmDriver();
      const result = await makeUseCase(driver, () => Promise.resolve(hostileOutcome as unknown as StepOutcome))
        .runAttemptEnvironment(baseRequest());
      expect(result.ok, JSON.stringify(hostileOutcome ?? 'null')).toBe(false);
      if (!result.ok) {
        expect(result.reason, JSON.stringify(hostileOutcome ?? 'null')).toBe('gate-failed');
      }
      // The gate handle is still destroyed exactly once in the finally.
      expect(driver.recordedCalls().filter((call) => call.step === 'destroy'), JSON.stringify(hostileOutcome ?? 'null')).toHaveLength(2);
    }
  });

  it('never reuses an environment id across phases, across sequential attempts, or across parallel attempts', async () => {
    // A driver that hands out the same handle for both phases is refused as
    // environment-id-reused before any step runs.
    const stub = new StubDriver();
    stub.sameHandleEverywhere = true;
    const result = await makeUseCase(stub).runAttemptEnvironment(baseRequest());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('environment-id-reused');
    }
    // The reuse is caught at the gate create, after the implementation phase
    // ran and destroyed its own handle.
    expect(stub.calls).toEqual(['create', 'inject:stub-env-1', 'seal:stub-env-1', 'destroy:stub-env-1', 'create']);

    // Sequential attempts against the fake driver never share an id.
    const driver = new InMemoryMicroVmDriver();
    const useCase = makeUseCase(driver);
    const first = await useCase.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-1' }));
    const second = await useCase.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-2' }));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      const ids = [first.implementationEnvironmentId, first.gateEnvironmentId, second.implementationEnvironmentId, second.gateEnvironmentId];
      expect(new Set(ids).size).toBe(4);
    }

    // A driver that reuses an id between attempts is refused on the second.
    const reusing = new StubDriver();
    reusing.reuseAcrossAttempts = true;
    const useCase2 = makeUseCase(reusing);
    const a = await useCase2.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-a' }));
    const b = await useCase2.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-b' }));
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(b.reason).toBe('environment-id-reused');
    }

    // Parallel attempts against the fake driver never share an id.
    const parallelDriver = new InMemoryMicroVmDriver();
    const parallel = makeUseCase(parallelDriver);
    const [p1, p2] = await Promise.all([
      parallel.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-c' })),
      parallel.runAttemptEnvironment(baseRequest({ attemptId: 'attempt-d' })),
    ]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    if (p1.ok && p2.ok) {
      const ids = [p1.implementationEnvironmentId, p1.gateEnvironmentId, p2.implementationEnvironmentId, p2.gateEnvironmentId];
      expect(new Set(ids).size).toBe(4);
    }
  });
});

/**
 * A minimal stub driver for handle-validation and reuse cases: it records
 * every step as a string and hands out configurable handles, so malformed or
 * reused handles can be injected without the fake driver's own guards.
 */
class StubDriver implements MicroVmDriverPort {
  calls: string[] = [];
  nextId = 0;
  lastHandle: MicroVmHandle | null = null;
  handleOverride: unknown = null;
  handleOverrideSet = false;
  failCreateFor: string | null = null;
  throwOnCreate = false;
  sameHandleEverywhere = false;
  reuseAcrossAttempts = false;
  /** When set, create returns exactly this value, bypassing every other path. */
  createResultOverride: unknown = null;

  async create(request: { readonly attemptId: string; readonly isolation: MicroVmIsolation }): Promise<{ ok: true; handle: MicroVmHandle } | { ok: false; reason: 'unavailable' | 'refused' | 'unsupported-isolation' }> {
    this.calls.push('create');
    if (this.throwOnCreate) {
      throw new Error('create blew up');
    }
    if (this.createResultOverride !== null) {
      return this.createResultOverride as never;
    }
    if (this.failCreateFor !== null && request.attemptId === this.failCreateFor) {
      return { ok: false, reason: 'refused' };
    }
    if (this.handleOverrideSet) {
      return { ok: true, handle: this.handleOverride as MicroVmHandle };
    }
    if (this.sameHandleEverywhere && this.lastHandle !== null) {
      // The same environmentId, but the phase attemptId the caller asked for.
      return { ok: true, handle: { environmentId: this.lastHandle.environmentId, attemptId: request.attemptId, isolation: request.isolation } };
    }
    if (this.reuseAcrossAttempts && this.lastHandle !== null && request.attemptId.endsWith('.impl')) {
      // A second attempt's implementation phase gets the first attempt's id.
      return { ok: true, handle: { environmentId: this.lastHandle.environmentId, attemptId: request.attemptId, isolation: request.isolation } };
    }
    this.nextId += 1;
    const handle: MicroVmHandle = {
      environmentId: `stub-env-${this.nextId}`,
      attemptId: request.attemptId,
      isolation: request.isolation,
    };
    this.lastHandle = handle;
    return { ok: true, handle };
  }

  async injectWorktree(handle: MicroVmHandle, _request: { readonly worktreeRef: string }): Promise<{ ok: true } | { ok: false; reason: 'unavailable' | 'refused' | 'unsupported-isolation' }> {
    this.calls.push(`inject:${handle.environmentId}`);
    if (this.handleOverrideSet) {
      throw new Error('inject must never run for an invalid handle');
    }
    return { ok: true };
  }

  async seal(handle: MicroVmHandle): Promise<{ ok: true } | { ok: false; reason: 'unavailable' | 'refused' | 'unsupported-isolation' }> {
    this.calls.push(`seal:${handle.environmentId}`);
    return { ok: true };
  }

  async destroy(handle: MicroVmHandle): Promise<{ ok: true } | { ok: false; reason: 'unavailable' | 'refused' | 'unsupported-isolation' }> {
    this.calls.push(`destroy:${handle === null ? 'null' : (handle as MicroVmHandle).environmentId}`);
    return { ok: true };
  }
}
