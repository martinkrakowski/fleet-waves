// InspectHeadCiState tests — every answer is one of pending, passed, failed or
// unknown with a reason code, and unknown is never a pass. Fakes only: no gh,
// no network, no hosts, no ports.

import { describe, expect, it } from 'vitest';

import type {
  ForgeCheckStatus,
  ForgeEvidencePort,
  ReadForgeCheckStatusRequest,
} from '../../ports/out/ForgeEvidencePort.out-port.js';
import { UNREADABLE_REQUIRED_CONTEXTS } from '../../ports/out/ForgeEvidencePort.out-port.js';
import type { ReadOwnData } from '../../ports/in/InspectHeadCiStatePort.in-port.js';
import { InspectHeadCiStateUseCase } from '../InspectHeadCiStateUseCase.use-case.js';

/** A descriptor-based own-data reader, as the infrastructure supplies in production. */
const readOwnDataProperty: ReadOwnData = (source, key) => {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) {
    return { kind: 'absent' };
  }
  return 'value' in descriptor ? { kind: 'data', value: descriptor.value } : { kind: 'accessor' };
};

const HEAD = '1'.repeat(40);
const OTHER_HEAD = '2'.repeat(40);

class FakeForgeEvidencePort implements ForgeEvidencePort {
  readonly calls: ReadForgeCheckStatusRequest[] = [];

  constructor(private readonly answer: ForgeCheckStatus | Error) {}

  async readForgeCheckStatus(request: ReadForgeCheckStatusRequest): Promise<ForgeCheckStatus> {
    this.calls.push(request);
    if (this.answer instanceof Error) {
      throw this.answer;
    }
    return this.answer;
  }
}

function statusFor(
  ciState: ForgeCheckStatus['ciState'],
  head = HEAD,
  observedHeadSha: string | null = head,
): ForgeCheckStatus {
  return { candidateHeadSha: head, ciState, unresolvedThreadCount: 0, observedHeadSha };
}

describe('InspectHeadCiStateUseCase', () => {
  it('maps pass, fail and pending to passed, failed and pending, each read', async () => {
    const fixtures: readonly [ForgeCheckStatus['ciState'], string][] = [
      ['pass', 'passed'],
      ['fail', 'failed'],
      ['pending', 'pending'],
    ];
    for (const [ciState, expected] of fixtures) {
      const fake = new FakeForgeEvidencePort(statusFor(ciState));
      const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
      expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
        candidateHeadSha: HEAD,
        state: expected,
        reason: 'read',
      });
      expect(fake.calls).toEqual([{ candidateHeadSha: HEAD }]);
    }
  });

  it('answers unknown / unreadable for unknown and not-applicable CI states', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('unknown'));
    const notApplicable = new FakeForgeEvidencePort(statusFor('not-applicable'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'unreadable',
    });
    const other = new InspectHeadCiStateUseCase({ forgeEvidence: notApplicable });
    expect(await other.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('refuses a short or upper-case head as invalid-head and never calls the forge', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: 'abc123' })).toEqual({
      candidateHeadSha: 'abc123',
      state: 'unknown',
      reason: 'invalid-head',
    });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: 'A'.repeat(40) })).toEqual({
      candidateHeadSha: 'A'.repeat(40),
      state: 'unknown',
      reason: 'invalid-head',
    });
    expect(fake.calls).toEqual([]);
  });

  it('answers unknown / not-configured when no forge evidence port is bound', async () => {
    const useCase = new InspectHeadCiStateUseCase();
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'not-configured',
    });
  });

  it('answers unknown / unreadable when the forge port throws instead of escaping', async () => {
    const fake = new FakeForgeEvidencePort(new Error('forge exploded'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('answers unknown / unreadable when the answer is for another head', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass', OTHER_HEAD));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('answers unknown / head-moved when the observed head differs from the asked head', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass', HEAD, OTHER_HEAD));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'head-moved',
    });
  });

  it('answers unknown / unreadable when the observed head could not be read', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass', HEAD, null));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
      candidateHeadSha: HEAD,
      state: 'unknown',
      reason: 'unreadable',
    });
  });

  it('forwards requiredContexts only when the request carries the own property', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake, readOwnData: readOwnDataProperty });
    await useCase.inspectHeadCiState({ candidateHeadSha: HEAD, requiredContexts: ['build'] });
    await useCase.inspectHeadCiState({ candidateHeadSha: HEAD });
    expect(fake.calls).toEqual([{ candidateHeadSha: HEAD, requiredContexts: ['build'] }, { candidateHeadSha: HEAD }]);
  });

  it('propagates nonRequiredFailingChecks and requiredContextsStatus on passed and failed', async () => {
    for (const [ciState, expected] of [['pass', 'passed'], ['fail', 'failed']] as const) {
      const fake = new FakeForgeEvidencePort({
        ...statusFor(ciState),
        nonRequiredFailingChecks: ['sonar'],
        requiredContextsStatus: 'known',
      });
      const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
      expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD, requiredContexts: ['build'] })).toEqual({
        candidateHeadSha: HEAD,
        state: expected,
        reason: 'read',
        nonRequiredFailingChecks: ['sonar'],
        requiredContextsStatus: 'known',
      });
    }
  });

  it('keeps a fail-closed requiredContextsStatus of empty, malformed or unreadable on the result', async () => {
    for (const requiredContextsStatus of ['empty', 'malformed', 'unreadable'] as const) {
      const fake = new FakeForgeEvidencePort({ ...statusFor('fail'), requiredContextsStatus });
      const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
      const result = await useCase.inspectHeadCiState({ candidateHeadSha: HEAD, requiredContexts: [] });
      expect(result.state).toBe('failed');
      expect(result.requiredContextsStatus).toBe(requiredContextsStatus);
    }
  });

  it('omits malformed nonRequiredFailingChecks and unrecognised statuses from the result', async () => {
    const bad = { ...statusFor('pass'), nonRequiredFailingChecks: ['ok', 5], requiredContextsStatus: 'bogus' } as unknown as ForgeCheckStatus;
    const sparse = { ...statusFor('pass'), nonRequiredFailingChecks: new Array<string>(2) } as ForgeCheckStatus;
    for (const answer of [bad, sparse]) {
      const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: new FakeForgeEvidencePort(answer) });
      expect(await useCase.inspectHeadCiState({ candidateHeadSha: HEAD })).toEqual({
        candidateHeadSha: HEAD,
        state: 'passed',
        reason: 'read',
      });
    }
  });

  it('forwards the unreadable marker, not a thrown error, when request.requiredContexts getter throws', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('fail'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake, readOwnData: readOwnDataProperty });
    const request = { candidateHeadSha: HEAD } as { candidateHeadSha: string; requiredContexts?: readonly string[] };
    Object.defineProperty(request, 'requiredContexts', {
      enumerable: true,
      get() {
        throw new Error('hostile');
      },
    });
    const result = await useCase.inspectHeadCiState(request);
    expect(result.state).toBe('failed');
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.requiredContexts).toBe(UNREADABLE_REQUIRED_CONTEXTS);
  });

  it('refuses an own requiredContexts accessor, even one that would answer a valid list, without running it', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('fail'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake, readOwnData: readOwnDataProperty });
    let ran = 0;
    const request = { candidateHeadSha: HEAD } as { candidateHeadSha: string; requiredContexts?: readonly string[] };
    Object.defineProperty(request, 'requiredContexts', {
      enumerable: true,
      get() {
        ran += 1;
        return ['build'];
      },
    });
    const result = await useCase.inspectHeadCiState(request);
    expect(result.state).toBe('failed');
    expect(ran).toBe(0);
    expect(fake.calls[0]?.requiredContexts).toBe(UNREADABLE_REQUIRED_CONTEXTS);
  });

  it('answers invalid-head without throwing when candidateHeadSha is a throwing getter', async () => {
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: new FakeForgeEvidencePort(statusFor('pass')) });
    const request = {} as { candidateHeadSha: string };
    Object.defineProperty(request, 'candidateHeadSha', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(await useCase.inspectHeadCiState(request)).toEqual({ candidateHeadSha: '', state: 'unknown', reason: 'invalid-head' });
  });

  it('forwards the unreadable marker, never the list, when no readOwnData dependency is supplied', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('fail'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake });
    await useCase.inspectHeadCiState({ candidateHeadSha: HEAD, requiredContexts: ['build'] });
    await useCase.inspectHeadCiState({ candidateHeadSha: HEAD });
    expect(fake.calls[0]?.requiredContexts).toBe(UNREADABLE_REQUIRED_CONTEXTS);
    expect(fake.calls[1]).toEqual({ candidateHeadSha: HEAD });
  });

  it('forwards a data attestation rule to the forge unchanged', async () => {
    const fake = new FakeForgeEvidencePort(statusFor('pass'));
    const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake, readOwnData: readOwnDataProperty });
    const attestation = { mustPass: ['gate'] };
    await useCase.inspectHeadCiState({ candidateHeadSha: HEAD, attestation });
    expect(fake.calls).toEqual([{ candidateHeadSha: HEAD, attestation }]);
  });

  it('answers unreadable without calling the forge when the attestation rule is an accessor', async () => {
    let ran = 0;
    for (const readOwnData of [readOwnDataProperty, undefined]) {
      const fake = new FakeForgeEvidencePort(statusFor('pass'));
      const useCase = new InspectHeadCiStateUseCase({ forgeEvidence: fake, ...(readOwnData ? { readOwnData } : {}) });
      const request = { candidateHeadSha: HEAD };
      Object.defineProperty(request, 'attestation', {
        enumerable: true,
        get() {
          ran += 1;
          throw new Error('hostile');
        },
      });
      expect(await useCase.inspectHeadCiState(request)).toEqual({ candidateHeadSha: HEAD, state: 'unknown', reason: 'unreadable' });
      expect(fake.calls).toEqual([]);
    }
    // Only the dependency-free read may run it, and it maps the throw.
    expect(ran).toBe(1);
  });
});
