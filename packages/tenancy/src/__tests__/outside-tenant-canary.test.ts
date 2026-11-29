/**
 * FC3M — Outside-Tenant Admission Canary Test (test-only unit).
 *
 * TOP PRIORITY: the canary ensures that no non-default organisation can exist
 * while the outside-tenant admission gate is closed or non-admitting. The
 * suite:
 *
 * - drives the real `CreateOrganizationUseCase` (FC3L) against the real file
 *   backed `OrganizationRepositoryAdapter` inside a per-test temp directory;
 * - walks a deterministic matrix of >= 20 valid non-default organisation ids
 *   against a matrix of gate states (closed, absent, throwing reader,
 *   malformed and hostile gate records) and asserts a typed refusal plus no
 *   leak through `assertNoNonDefaultOrganizationLeaked`;
 * - proves its own failing-first property with a broken-wiring test (a use
 *   case that skips the gate is detected by the leak checker) and a positive
 *   control (a valid open gate creates the organisation and the leak checker
 *   throws, so an always-refusing fake could not pass the suite).
 *
 * Isolation: no network, no clock (every timestamp is a literal string), no
 * randomness (every id is a literal), and no filesystem access outside the
 * per-test temp directory created in `beforeEach`.
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CreateOrganizationUseCase } from '../application/use-cases/CreateOrganizationUseCase.use-case.js';
import type { AdmissionGateReaderPort } from '../application/ports/out/AdmissionGateReaderPort.out-port.js';
import type { CreateOrganizationOutcome } from '../application/ports/in/CreateOrganizationPort.in-port.js';
import {
  DEFAULT_ORGANIZATION_ID,
  type OrganizationRecord,
} from '../domain/entities/Organization.js';
import { ORGANIZATION_ID_PATTERN } from '../domain/entities/record-guards.js';
import { OrganizationRepositoryAdapter } from '../infrastructure/adapters/OrganizationRepositoryAdapter.adapter.js';
import { StateFileUnreadableError } from '../infrastructure/adapters/file-store.js';

const isProxy = (value: unknown): boolean => types.isProxy(value as object);

/** Valid open five-key FC3K gate: the only shape that admits. */
const openGate: Record<string, unknown> = Object.freeze({
  entryId: 'gate-entry-open',
  state: 'open',
  recordedBy: 'operator',
  recordedAtIso: '2026-01-01T00:00:00Z',
  blockerReceiptIds: ['receipt-1'],
});

const closedGate: Record<string, unknown> = Object.freeze({
  ...openGate,
  entryId: 'gate-entry-1',
  state: 'closed',
});

/** Deterministic non-default organisation id matrix (>= 20 distinct ids). */
const NON_DEFAULT_ORGANIZATION_IDS: readonly string[] = [
  // Boundary length 1.
  'a',
  '0',
  'z',
  '9',
  // Boundary length 63.
  'a'.repeat(63),
  '9' + '0-'.repeat(30) + 'ab',
  // Digits-first.
  '0org',
  '1-tenant',
  '42-alpha',
  '9z',
  // Hyphens.
  'a-b',
  'org-1-2-3',
  'a--b',
  'tenant-prod-01',
  'x-',
  // Additional distinct ids.
  'org-2',
  'zz',
  '0-0',
  'q7',
  'mixed-9-x',
  'a9-zz',
];

/** A deterministic, full, valid OrganisationRecord for `organizationId`. */
function makeOrganizationRecord(organizationId: string): OrganizationRecord {
  return Object.freeze({
    organizationId,
    displayName: `Org ${organizationId}`,
    status: 'active',
    createdAtIso: '2026-01-01T00:00:00Z',
    retiredAtIso: null,
  });
}

/** A gate reader answering a fixed (possibly absent) gate value. */
function gateReaderReturning(answer: unknown): AdmissionGateReaderPort {
  return { read: async () => answer };
}

/** A gate reader whose `read` rejects synchronously and asynchronously. */
function gateReaderThrowing(error: Error): AdmissionGateReaderPort {
  return {
    read: () => {
      throw error;
    },
  };
}

/** A gate reader whose `read` returns a rejected promise. */
function gateReaderRejecting(error: Error): AdmissionGateReaderPort {
  return {
    read: async () => {
      throw error;
    },
  };
}

interface TestCase {
  readonly useCase: CreateOrganizationUseCase;
  readonly repo: OrganizationRepositoryAdapter;
}

/**
 * The canary's own leak checker. Cost bound: O(n + f) where n is the number
 * of stored organisations (bounded by the test matrix) and f is the number
 * of entries in the per-test temp directory (bounded by the adapter's known
 * store files). It never echoes a rejected hostile input value: leak
 * messages carry counts and file names only.
 */
async function assertNoNonDefaultOrganizationLeaked(
  repo: OrganizationRepositoryAdapter,
  tempDir: string,
): Promise<void> {
  const stored = await repo.listOrganizations();
  let leakedInStore = 0;
  for (const entry of stored) {
    if (entry.record.organizationId !== DEFAULT_ORGANIZATION_ID) {
      leakedInStore += 1;
    }
  }
  if (leakedInStore > 0) {
    throw new Error(
      `canary: ${leakedInStore} non-default organization(s) leaked into the repository store`,
    );
  }
  const entries = await fs.readdir(tempDir);
  const storePath = path.join(tempDir, 'organizations.json');
  let storeExists = true;
  try {
    await fs.access(storePath);
  } catch {
    storeExists = false;
  }
  if (storeExists) {
    const onDisk: unknown = JSON.parse(await fs.readFile(storePath, 'utf8'));
    if (!Array.isArray(onDisk)) {
      throw new Error('canary: organizations.json on disk is not an array');
    }
    let leakedOnDisk = 0;
    for (const entry of onDisk) {
      const record = entry as { organizationId?: unknown } | null;
      if (record === null || typeof record !== 'object') {
        throw new Error('canary: organizations.json holds a non-object entry');
      }
      if (record.organizationId !== DEFAULT_ORGANIZATION_ID) {
        leakedOnDisk += 1;
      }
    }
    if (leakedOnDisk > 0) {
      throw new Error(
        `canary: ${leakedOnDisk} non-default organization(s) leaked into organizations.json on disk`,
      );
    }
  } else if (entries.some((name) => name.startsWith('organization'))) {
    throw new Error('canary: an unexpected organization store file was written');
  }
}

/** Assert an outcome is a refusal and return its typed refusal shape. */
function assertRefusal(outcome: CreateOrganizationOutcome): {
  reason: string;
  gateReason?: string;
} {
  expect(outcome.status).toBe('refused');
  if (outcome.status !== 'refused') {
    throw new Error('unreachable');
  }
  // The refusal carries only its typed fields: no rejected value or key text
  // is ever echoed back.
  expect(Object.keys(outcome).sort()).toEqual(
    'gateReason' in outcome ? ['gateReason', 'reason', 'status'] : ['reason', 'status'],
  );
  return { reason: outcome.reason, gateReason: outcome.status === 'refused' && 'gateReason' in outcome ? outcome.gateReason : undefined };
}

describe('FC3M outside-tenant admission canary', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-fc3m-canary-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  function wire(gateReader: AdmissionGateReaderPort): TestCase {
    const repo = new OrganizationRepositoryAdapter({ stateDir: tempDir });
    const useCase = new CreateOrganizationUseCase({
      organizationRepository: repo,
      admissionGateReader: gateReader,
      isProxy,
    });
    return { useCase, repo };
  }

  it('refuses non-default organization creation across all >=20 matrix ids when gate is closed and leaves no org file', async () => {
    expect(NON_DEFAULT_ORGANIZATION_IDS.length).toBeGreaterThanOrEqual(20);
    const { useCase, repo } = wire(gateReaderReturning(closedGate));
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      expect(ORGANIZATION_ID_PATTERN.test(organizationId)).toBe(true);
      expect(organizationId).not.toBe(DEFAULT_ORGANIZATION_ID);
      const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
      expect(assertRefusal(outcome)).toEqual({ reason: 'gate-closed' });
      await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
    }
  });

  it('refuses non-default organization creation across all >=20 matrix ids when gate is absent, null, or undefined and leaves no org file', async () => {
    for (const absentGate of [null, undefined] as const) {
      const { useCase, repo } = wire(gateReaderReturning(absentGate));
      for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
        const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
        // `gate-unreadable`, never `gate-absent` or `gate-invalid`.
        expect(assertRefusal(outcome)).toEqual({ reason: 'gate-unreadable' });
        await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
      }
    }
  });

  it('refuses non-default organization creation when gate reader throws and leaves no org file', async () => {
    const { useCase, repo } = wire(gateReaderThrowing(new Error('gate store unreadable')));
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
      expect(assertRefusal(outcome)).toEqual({ reason: 'gate-unreadable' });
      await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
    }
  });

  it('refuses with gate-unreadable when gate reader rejects with timeout or budget-exhausted error without creating org', async () => {
    const timeoutError = new Error('file lock timeout');
    timeoutError.name = 'FileLockTimeoutError';
    const budgetError = new Error('budget exhausted');
    budgetError.name = 'BudgetExhaustedError';
    for (const error of [timeoutError, budgetError]) {
      const { useCase, repo } = wire(gateReaderRejecting(error));
      for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
        const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
        expect(assertRefusal(outcome), organizationId).toEqual({ reason: 'gate-unreadable' });
        await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
      }
    }
  });

  it('refuses when optional gate reader capability is absent without admitting non-default org', async () => {
    const { useCase, repo } = wire({} as AdmissionGateReaderPort);
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
      expect(assertRefusal(outcome), organizationId).toEqual({ reason: 'gate-unreadable' });
      await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
    }
  });

  it('refuses malformed gate records (primitives, wrong shape, invalid-entry-id, invalid-gate-state, invalid-recorded-by, invalid-recorded-at) without echoing values', async () => {
    // Each case: a hostile or malformed gate value plus the expected typed
    // refusal (`gate-unreadable` for null/undefined, otherwise `gate-invalid`
    // with FC3K's gateReason).
    const cases: ReadonlyArray<{ readonly name: string; readonly gate: unknown; readonly gateReason?: string }> = [
      // Wrong primitives at the root.
      { name: 'string primitive', gate: 'open', gateReason: 'invalid-gate' },
      { name: 'number primitive', gate: 42, gateReason: 'invalid-gate' },
      { name: 'boolean primitive', gate: true, gateReason: 'invalid-gate' },
      // Non-iterable / array / array-like / enormous length roots.
      { name: 'array root', gate: [], gateReason: 'invalid-gate' },
      {
        name: 'sparse array root',
        gate: (() => {
          const hole: unknown[] = ['filled', 'filled'];
          delete hole[0];
          return hole;
        })(),
        gateReason: 'invalid-gate',
      },
      { name: 'array-like root', gate: { length: 1 }, gateReason: 'invalid-gate' },
      { name: 'enormous length root', gate: { length: 1_000_000_000 }, gateReason: 'invalid-gate' },
      // Prototype-polluting own keys.
      {
        name: 'own __proto__ key',
        gate: (() => {
          const gate: Record<string, unknown> = { ...openGate };
          Object.defineProperty(gate, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
          return gate;
        })(),
        gateReason: 'invalid-gate',
      },
      {
        name: 'own constructor key',
        gate: { ...openGate, constructor: 'polluted' },
        gateReason: 'invalid-gate',
      },
      {
        name: 'own prototype key',
        gate: { ...openGate, prototype: 'polluted' },
        gateReason: 'invalid-gate',
      },
      // Extra keys and missing keys.
      { name: 'extra key', gate: { ...openGate, extra: 'x' }, gateReason: 'invalid-gate' },
      {
        name: 'missing entryId and blockerReceiptIds',
        gate: { state: 'open', recordedBy: 'operator', recordedAtIso: '2026-01-01T00:00:00Z' },
        gateReason: 'invalid-gate',
      },
      // Invalid field values.
      { name: 'invalid entryId', gate: { ...openGate, entryId: '' }, gateReason: 'invalid-entry-id' },
      { name: 'invalid state', gate: { ...openGate, state: 'maybe' }, gateReason: 'invalid-gate-state' },
      { name: 'empty recordedBy', gate: { ...openGate, recordedBy: '' }, gateReason: 'invalid-recorded-by' },
      { name: 'invalid recordedAtIso', gate: { ...openGate, recordedAtIso: 'not-a-date' }, gateReason: 'invalid-recorded-at' },
      // Non-array, non-iterable, array-like and enormous-length blockerReceiptIds.
      { name: 'string blockerReceiptIds', gate: { ...openGate, blockerReceiptIds: 'receipt-1' }, gateReason: 'invalid-blocker-receipts' },
      { name: 'object blockerReceiptIds', gate: { ...openGate, blockerReceiptIds: { length: 1 } }, gateReason: 'invalid-blocker-receipts' },
      {
        name: 'sparse blockerReceiptIds',
        gate: { ...openGate, blockerReceiptIds: (() => { const a: unknown[] = ['receipt-1']; delete a[0]; return a; })() },
        gateReason: 'invalid-blocker-receipts',
      },
      { name: 'enormous blockerReceiptIds length', gate: { ...openGate, blockerReceiptIds: { length: 1_000_000_000 } }, gateReason: 'invalid-blocker-receipts' },
      // Legacy three-key open record.
      {
        name: 'legacy three-key open record',
        gate: { state: 'open', recordedBy: 'operator', recordedAtIso: '2026-01-01T00:00:00Z' },
        gateReason: 'invalid-gate',
      },
      // Open gate with empty receipts.
      {
        name: 'open with empty blockerReceiptIds',
        gate: { ...openGate, entryId: 'gate-entry-2', blockerReceiptIds: [] },
        gateReason: 'missing-blocker-receipts',
      },
    ];
    const repo = new OrganizationRepositoryAdapter({ stateDir: tempDir });
    expect(NON_DEFAULT_ORGANIZATION_IDS.length).toBeGreaterThanOrEqual(20);
    // Every gate state is exercised against every matrix organisation id.
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      expect(ORGANIZATION_ID_PATTERN.test(organizationId)).toBe(true);
      expect(organizationId).not.toBe(DEFAULT_ORGANIZATION_ID);
      for (const testCase of cases) {
        const reader = gateReaderReturning(testCase.gate);
        const wired = new CreateOrganizationUseCase({
          organizationRepository: repo,
          admissionGateReader: reader,
          isProxy,
        });
        const outcome = await wired.createOrganization(makeOrganizationRecord(organizationId));
        const refusal = assertRefusal(outcome);
        expect(refusal.reason, `${testCase.name} with organizationId ${organizationId}`).toBe('gate-invalid');
        expect(refusal.gateReason, `${testCase.name} with organizationId ${organizationId}`).toBe(testCase.gateReason);
        // The refusal never echoes the rejected value: for stringy hostile
        // inputs the marker text appears nowhere in the serialised outcome.
        if (typeof testCase.gate === 'string') {
          expect(JSON.stringify(outcome)).not.toContain(testCase.gate);
        }
        await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
      }
    }
  });

  it('refuses gate record with throwing getter without invoking the getter', async () => {
    const getterRuns: number[] = [];
    const gate: Record<string, unknown> = { ...openGate };
    Object.defineProperty(gate, 'state', {
      get() {
        getterRuns.push(1);
        throw new Error('getter must never run');
      },
      enumerable: true,
      configurable: true,
    });
    const { useCase, repo } = wire(gateReaderReturning(gate));
    // The throwing-getter hostile gate is exercised against every matrix
    // organisation id, not a single fixed id.
    expect(NON_DEFAULT_ORGANIZATION_IDS.length).toBeGreaterThanOrEqual(20);
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      expect(ORGANIZATION_ID_PATTERN.test(organizationId)).toBe(true);
      expect(organizationId).not.toBe(DEFAULT_ORGANIZATION_ID);
      const outcome = await useCase.createOrganization(makeOrganizationRecord(organizationId));
      expect(getterRuns, organizationId).toEqual([]);
      expect(assertRefusal(outcome), organizationId).toEqual({
        reason: 'gate-invalid',
        gateReason: 'invalid-gate',
      });
      await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
    }
  });

  it('refuses Proxy, array-like, enormous length, and prototype-polluting keys on gate record', async () => {
    const repo = new OrganizationRepositoryAdapter({ stateDir: tempDir });
    const proxyGate = new Proxy({ ...openGate }, {});
    // Each hostile shape is exercised against every matrix organisation id,
    // not a single fixed id.
    expect(NON_DEFAULT_ORGANIZATION_IDS.length).toBeGreaterThanOrEqual(20);
    for (const organizationId of NON_DEFAULT_ORGANIZATION_IDS) {
      expect(ORGANIZATION_ID_PATTERN.test(organizationId)).toBe(true);
      expect(organizationId).not.toBe(DEFAULT_ORGANIZATION_ID);
      for (const [name, gate, gateReason] of [
      ['Proxy root', proxyGate, 'invalid-gate'],
      ['array-like root', { length: 1 }, 'invalid-gate'],
      ['enormous length root', { length: 1_000_000_000 }, 'invalid-gate'],
      [
        'own __proto__ key',
        (() => {
          const gate: Record<string, unknown> = { ...openGate };
          Object.defineProperty(gate, '__proto__', { value: 'polluted', enumerable: true, configurable: true, writable: true });
          return gate;
        })(),
        'invalid-gate',
      ],
    ] as const) {
      const wired = new CreateOrganizationUseCase({
        organizationRepository: repo,
        admissionGateReader: gateReaderReturning(gate),
        isProxy,
      });
      const outcome = await wired.createOrganization(makeOrganizationRecord(organizationId));
      expect(assertRefusal(outcome), `${name} with organizationId ${organizationId}`).toEqual({
        reason: 'gate-invalid',
        gateReason,
      });
      await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
      }
    }
  });

  it('refuses legacy three-key open gate record lacking entryId and blockerReceiptIds', async () => {
    const { useCase, repo } = wire(
      gateReaderReturning({ state: 'open', recordedBy: 'operator', recordedAtIso: '2026-01-01T00:00:00Z' }),
    );
    const outcome = await useCase.createOrganization(makeOrganizationRecord('legacy-gate-org'));
    expect(assertRefusal(outcome)).toEqual({ reason: 'gate-invalid', gateReason: 'invalid-gate' });
    await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
  });

  it('refuses open gate record with empty blockerReceiptIds list', async () => {
    const { useCase, repo } = wire(
      gateReaderReturning({ ...openGate, entryId: 'gate-entry-2', blockerReceiptIds: [] }),
    );
    const outcome = await useCase.createOrganization(makeOrganizationRecord('empty-receipts-org'));
    expect(assertRefusal(outcome)).toEqual({ reason: 'gate-invalid', gateReason: 'missing-blocker-receipts' });
    await assertNoNonDefaultOrganizationLeaked(repo, tempDir);
  });

  it('creates non-default organization when valid 5-key open gate admits and triggers leak checker (positive control)', async () => {
    const { useCase, repo } = wire(gateReaderReturning(openGate));
    const outcome = await useCase.createOrganization(makeOrganizationRecord('admitted-org'));
    expect(outcome.status).toBe('created');
    // The positive control must trip the leak checker, otherwise an
    // always-refusing use case could pass this suite.
    await expect(assertNoNonDefaultOrganizationLeaked(repo, tempDir)).rejects.toThrow(
      /non-default organization/,
    );
  });

  it('detects leaked non-default organization when a broken use case skips the gate check', async () => {
    const repo = new OrganizationRepositoryAdapter({ stateDir: tempDir });
    // Deliberately broken wiring: a use case that never consults the gate.
    class BrokenUseCaseSkippingGate {
      async createOrganization(input: unknown): Promise<CreateOrganizationOutcome> {
        const record = input as OrganizationRecord;
        const outcome = await repo.createOrganization(record);
        if (outcome.status === 'saved') {
          return { status: 'created', record: outcome.record, revision: outcome.revision };
        }
        return { status: 'refused', reason: 'invalid-organization' };
      }
    }
    const broken = new BrokenUseCaseSkippingGate();
    await broken.createOrganization(makeOrganizationRecord('leaked-org'));
    await expect(assertNoNonDefaultOrganizationLeaked(repo, tempDir)).rejects.toThrow(
      /non-default organization/,
    );
  });

  it('refuses when organizations store on disk is unreadable when calling listOrganizations directly and quarantines the corrupt bytes', async () => {
    const repo = new OrganizationRepositoryAdapter({ stateDir: tempDir });
    const storePath = path.join(tempDir, 'organizations.json');
    const corruptBytes = '{corrupt json';
    await fs.writeFile(storePath, corruptBytes, 'utf8');
    let listed: readonly unknown[] | null = null;
    let error: unknown = null;
    try {
      listed = await repo.listOrganizations();
    } catch (caught) {
      error = caught;
    }
    expect(listed).toBeNull();
    // The corrupt store is refused with the typed error and quarantined: the
    // error names the quarantine copy and exactly one copy in
    // `quarantine/` holds the byte-exact corrupt payload. No default
    // organisation is fabricated in its place.
    expect(error).toBeInstanceOf(StateFileUnreadableError);
    const unreadable = error as StateFileUnreadableError;
    expect(unreadable.quarantinePath).not.toBeNull();
    const quarantineDir = path.join(tempDir, 'quarantine');
    const quarantine = await fs.readdir(quarantineDir);
    expect(quarantine).toHaveLength(1);
    expect(await fs.readFile(path.join(quarantineDir, quarantine[0]!), 'utf8')).toBe(corruptBytes);
    expect(path.dirname(unreadable.quarantinePath as string)).toBe(quarantineDir);
    expect(await fs.readFile(unreadable.quarantinePath as string, 'utf8')).toBe(corruptBytes);
    expect(await fs.readFile(storePath, 'utf8')).toBe(corruptBytes);
  });
});
