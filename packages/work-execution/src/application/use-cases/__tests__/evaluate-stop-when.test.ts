import { describe, expect, it } from 'vitest';

import { spreadTurn } from '../../../domain/merge-queue-settle.js';
import {
  DEFAULT_STOP_WHEN_CLAIM_TTL_MS,
  type StopWhenRecord,
} from '../../../domain/stop-when-records.js';
import type {
  ForgeMergeReadPort,
  ReadForgeMergeRequest,
  ReadForgeMergeResult,
} from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type {
  StopWhenRepositoryPort,
  StopWhenWriteResult,
} from '../../ports/out/StopWhenRepositoryPort.out-port.js';
import {
  EvaluateStopWhenUseCase,
  type EvaluateStopWhenResult,
} from '../EvaluateStopWhenUseCase.use-case.js';

const NOW = '2026-12-31T12:00:00.000Z';
const DEADLINE = '2026-12-31T12:05:00.000Z';
const ZERO_HEAD = '0'.repeat(40);
const MINUTE_MS = 60_000;

function record(overrides: Partial<StopWhenRecord> & { id: string }): StopWhenRecord {
  return {
    version: 1,
    target: { kind: 'driver' },
    condition: conditionPr(7),
    state: 'pending',
    createdAtIso: '2026-12-31T10:00:00.000Z',
    firedAtIso: null,
    ...overrides,
  };
}

function conditionPr(number: number): StopWhenRecord['condition'] {
  return {
    kind: 'pr-merged',
    repository: { owner: 'acme', repo: 'widgets' },
    pullRequest: number,
  };
}

function withoutClaim(record: StopWhenRecord): StopWhenRecord {
  return {
    version: record.version,
    id: record.id,
    target: record.target,
    condition: record.condition,
    state: record.state,
    createdAtIso: record.createdAtIso,
    firedAtIso: record.firedAtIso,
  };
}

class FakeStopWhenRepo
  implements
    Pick<StopWhenRepositoryPort, 'list' | 'claim' | 'renewClaim' | 'releaseClaim' | 'markFired'>
{
  records: StopWhenRecord[] = [];
  listThrows = false;
  claimOverride: StopWhenWriteResult | 'throw' | null = null;
  onClaim?: (id: string) => void;
  claimTokenFor: (id: string) => string = (id) => `claim-token-${id}`;
  renewOverride: StopWhenWriteResult | 'throw' | null = null;
  /** The token of each rule's current claim; a test replaces it to let another worker take over. */
  heldTokens = new Map<string, string>();
  releaseClaimThrows = false;
  /** The answer of a release, when the test needs one other than the saved one. */
  releaseOverride: StopWhenWriteResult | null = null;
  markFiredResult: StopWhenWriteResult | 'throw' = {
    outcome: 'refused',
    reason: 'read-only',
  };
  /** Return `markFiredResult` as-is, without updating the stored records. */
  markFiredReturnsRaw = false;
  listCalls = 0;
  claimCalls: Array<{ id: string; nowIso: string }> = [];
  renewClaimCalls: Array<{ id: string; claimToken: string; nowIso: string }> = [];
  releaseClaimCalls: Array<{ id: string; claimToken: string }> = [];
  markFiredCalls: Array<{ id: string; firedAtIso: string }> = [];
  events: string[] = [];

  async list(): Promise<readonly StopWhenRecord[]> {
    this.listCalls += 1;
    if (this.listThrows) {
      throw new Error('store unreadable');
    }
    return this.records;
  }

  async claim(id: string, nowIso: string): Promise<StopWhenWriteResult> {
    this.claimCalls.push({ id, nowIso });
    this.events.push(`claim:${id}`);
    if (this.claimOverride === 'throw') {
      throw new Error('claim failed');
    }
    if (this.claimOverride !== null) {
      return this.claimOverride;
    }
    const current = this.records.find((entry) => entry.id === id);
    if (current === undefined) {
      return { outcome: 'refused', reason: 'not-found' };
    }
    if (current.state !== 'pending') {
      return { outcome: 'refused', reason: 'already-terminal' };
    }
    const claimed: StopWhenRecord = { ...current, claimedAtIso: nowIso };
    this.records = this.records.map((entry) => (entry.id === id ? claimed : entry));
    const claimToken = this.claimTokenFor(id);
    this.heldTokens.set(id, claimToken);
    this.onClaim?.(id);
    return { outcome: 'saved', record: claimed, claimToken };
  }

  async renewClaim(id: string, claimToken: string, nowIso: string): Promise<StopWhenWriteResult> {
    this.renewClaimCalls.push({ id, claimToken, nowIso });
    this.events.push(`renew:${id}:${claimToken}`);
    if (this.renewOverride === 'throw') {
      throw new Error('renew failed');
    }
    if (this.renewOverride !== null) {
      return this.renewOverride;
    }
    const current = this.records.find((entry) => entry.id === id);
    if (current === undefined) {
      return { outcome: 'refused', reason: 'not-found' };
    }
    if (current.state !== 'pending') {
      return { outcome: 'refused', reason: 'already-terminal' };
    }
    const claimedMs = Date.parse(current.claimedAtIso ?? '');
    if (
      this.heldTokens.get(id) !== claimToken ||
      !(Date.parse(nowIso) - claimedMs < DEFAULT_STOP_WHEN_CLAIM_TTL_MS)
    ) {
      return { outcome: 'refused', reason: 'already-claimed' };
    }
    const renewed: StopWhenRecord = { ...current };
    this.records = this.records.map((entry) => (entry.id === id ? renewed : entry));
    return { outcome: 'saved', record: renewed, claimToken };
  }

  async releaseClaim(id: string, claimToken: string): Promise<StopWhenWriteResult> {
    this.releaseClaimCalls.push({ id, claimToken });
    this.events.push(`release:${id}:${claimToken}`);
    if (this.releaseClaimThrows) {
      throw new Error('release failed');
    }
    if (this.releaseOverride !== null) {
      return this.releaseOverride;
    }
    const current = this.records.find((entry) => entry.id === id);
    if (current === undefined) {
      return { outcome: 'refused', reason: 'not-found' };
    }
    const released = withoutClaim(current);
    this.records = this.records.map((entry) => (entry.id === id ? released : entry));
    return { outcome: 'saved', record: released };
  }

  async markFired(id: string, firedAtIso: string): Promise<StopWhenWriteResult> {
    this.markFiredCalls.push({ id, firedAtIso });
    this.events.push(`markFired:${id}`);
    if (this.markFiredResult === 'throw') {
      throw new Error('store write failed');
    }
    if (this.markFiredReturnsRaw) {
      return this.markFiredResult;
    }
    if (this.markFiredResult.outcome === 'saved') {
      const updated = this.records.find((entry) => entry.id === id);
      if (updated !== undefined) {
        this.records = this.records.map((entry) =>
          entry.id === id ? { ...entry, state: 'fired', firedAtIso } : entry,
        );
        return { outcome: 'saved', record: { ...updated, state: 'fired', firedAtIso } };
      }
    }
    return this.markFiredResult;
  }
}

class FakeForge implements Pick<ForgeMergeReadPort, 'readForgeMerge'> {
  results = new Map<string, ReadForgeMergeResult | 'throw'>();
  requests: ReadForgeMergeRequest[] = [];
  onRead?: (request: ReadForgeMergeRequest) => void;

  async readForgeMerge(request: ReadForgeMergeRequest): Promise<ReadForgeMergeResult> {
    this.requests.push(request);
    this.onRead?.(request);
    const key = `${request.repository.owner}/${request.repository.repo}#${request.pullRequestNumber}`;
    const result = this.results.get(key) ?? {
      outcome: 'unavailable',
      code: 'unknown',
      reason: 'no answer',
    };
    if (result === 'throw') {
      throw new Error('forge read failed');
    }
    return result;
  }
}

function merged(): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'merged',
    liveHeadSha: 'a'.repeat(40),
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
  };
}

function open(): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'open',
    liveHeadSha: 'a'.repeat(40),
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
  };
}

function closed(): ReadForgeMergeResult {
  return {
    outcome: 'ok',
    prState: 'closed',
    liveHeadSha: 'a'.repeat(40),
    mergeState: 'clean',
    contexts: [],
    unresolvedThreads: 0,
  };
}

function unknown(): ReadForgeMergeResult {
  return { outcome: 'unavailable', code: 'unknown', reason: 'unreadable' };
}

function makeUseCase(
  repo: FakeStopWhenRepo,
  forge: FakeForge,
  actions: {
    drain?: () => Promise<'drained' | 'already-draining' | 'refused'>;
    stop?: (runId: string) => Promise<'stopped' | 'already-stopped' | 'refused'>;
    nowIso?: () => string;
  } = {},
): EvaluateStopWhenUseCase {
  return new EvaluateStopWhenUseCase({
    stopWhenRepo: repo,
    forge,
    requestDriverDrain: actions.drain ?? (async () => 'drained'),
    requestRunStop: actions.stop ?? (async () => 'stopped'),
    nowIso: actions.nowIso ?? (() => NOW),
  });
}

function sixPending(): StopWhenRecord[] {
  return ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) =>
    record({
      id,
      condition: conditionPr(index + 1),
      createdAtIso: `2026-12-31T10:0${index}:00.000Z`,
    }),
  );
}

function mergedForge(numbers: readonly number[]): FakeForge {
  const forge = new FakeForge();
  for (const number of numbers) {
    forge.results.set(`acme/widgets#${number}`, merged());
  }
  return forge;
}

function selectedPrNumbers(start: number, count: number, total: number): number[] {
  return Array.from({ length: count }, (_, offset) => ((start + offset) % total) + 1);
}

describe('EvaluateStopWhenUseCase', () => {
  it('fires driver drain or run stop once when condition PR is merged and skips open, closed, or unknown PRs', async () => {
    const repo = new FakeStopWhenRepo();
    repo.markFiredResult = { outcome: 'refused', reason: 'read-only' };
    repo.records = [
      record({
        id: 'driver-merged',
        target: { kind: 'driver' },
        condition: conditionPr(1),
        createdAtIso: '2026-12-31T10:00:00.000Z',
      }),
      record({
        id: 'run-merged',
        target: { kind: 'run', runId: 'run-42' },
        condition: conditionPr(2),
        createdAtIso: '2026-12-31T10:01:00.000Z',
      }),
      record({ id: 'still-open', condition: conditionPr(3), createdAtIso: '2026-12-31T10:02:00.000Z' }),
      record({ id: 'still-closed', condition: conditionPr(4), createdAtIso: '2026-12-31T10:03:00.000Z' }),
      record({ id: 'unread-unknown', condition: conditionPr(5), createdAtIso: '2026-12-31T10:04:00.000Z' }),
      record({ id: 'unread-throw', condition: conditionPr(6), createdAtIso: '2026-12-31T10:05:00.000Z' }),
      record({
        id: 'already-fired',
        state: 'fired',
        firedAtIso: '2026-12-31T09:00:00.000Z',
        condition: conditionPr(7),
      }),
      record({ id: 'cancelled', state: 'cancelled', condition: conditionPr(8) }),
    ];
    const saved = record({ id: 'driver-merged' });
    repo.markFiredResult = { outcome: 'saved', record: saved };
    const forge = mergedForge([1, 2]);
    forge.results.set('acme/widgets#3', open());
    forge.results.set('acme/widgets#4', closed());
    forge.results.set('acme/widgets#5', unknown());
    forge.results.set('acme/widgets#6', 'throw');

    const drains: string[] = [];
    const stops: string[] = [];
    const useCase = makeUseCase(repo, forge, {
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
      stop: async (runId) => {
        stops.push(runId);
        return 'stopped';
      },
    });

    const result = await useCase.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 20 });

    expect(result).toEqual({
      outcome: 'completed',
      reasonCode: null,
      checked: 6,
      fired: 2,
      keptPending: 4,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    expect(drains).toEqual(['drain']);
    expect(stops).toEqual(['run-42']);
    expect(repo.markFiredCalls).toEqual([
      { id: 'run-merged', firedAtIso: NOW },
      { id: 'driver-merged', firedAtIso: NOW },
    ]);
    expect(forge.requests).toHaveLength(6);
    expect(forge.requests.find((request) => request.pullRequestNumber === 1)).toEqual({
      repository: { owner: 'acme', repo: 'widgets' },
      pullRequestNumber: 1,
      headSha: ZERO_HEAD,
      requiredContexts: [],
      nowIso: NOW,
      deadlineIso: DEADLINE,
    });

    const second = await useCase.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 20 });
    expect(second.fired).toBe(0);
    expect(second.keptPending).toBe(4);
    expect(drains).toEqual(['drain']);
    expect(stops).toEqual(['run-42']);
  });

  it('keeps record pending when action or markFired fails, refuses on unreadable store, and rotates across pending entries', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const forge = mergedForge([1]);

    const drainedRepo = new FakeStopWhenRepo();
    drainedRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const refusedAction = makeUseCase(drainedRepo, forge, {
      drain: async () => 'refused',
    });
    const refused = await refusedAction.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });
    expect(refused.outcome).toBe('completed');
    expect(refused.actionFailures).toBe(1);
    expect(refused.fired).toBe(0);
    expect(refused.keptPending).toBe(0);
    expect(drainedRepo.markFiredCalls).toHaveLength(0);

    const throwingRepo = new FakeStopWhenRepo();
    throwingRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const throwingAction = makeUseCase(throwingRepo, forge, {
      drain: async () => {
        throw new Error('drain failed');
      },
    });
    const thrown = await throwingAction.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });
    expect(thrown.actionFailures).toBe(1);
    expect(thrown.fired).toBe(0);
    expect(throwingRepo.markFiredCalls).toHaveLength(0);

    const markRefusedRepo = new FakeStopWhenRepo();
    markRefusedRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    markRefusedRepo.markFiredResult = { outcome: 'refused', reason: 'read-only' };
    const markRefused = await makeUseCase(markRefusedRepo, forge).evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: 1,
    });
    expect(markRefused.actionFailures).toBe(1);
    expect(markRefused.fired).toBe(0);
    expect(markRefusedRepo.records[0].state).toBe('pending');

    const markThrowRepo = new FakeStopWhenRepo();
    markThrowRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    markThrowRepo.markFiredResult = 'throw';
    const markThrown = await makeUseCase(markThrowRepo, forge).evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: 1,
    });
    expect(markThrown.actionFailures).toBe(1);
    expect(markThrown.fired).toBe(0);
    expect(markThrowRepo.records[0].state).toBe('pending');

    const rotateRepo = new FakeStopWhenRepo();
    rotateRepo.records = sixPending();
    rotateRepo.markFiredResult = { outcome: 'refused', reason: 'read-only' };
    const rotateForge = mergedForge([1, 2, 3, 4, 5, 6]);
    let currentNow = NOW;
    const rotating = makeUseCase(rotateRepo, rotateForge, { nowIso: () => currentNow });

    const baseMinute = Math.floor(Date.parse(NOW) / MINUTE_MS);
    const baseStart = spreadTurn(baseMinute) % 6;
    const first = await rotating.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 2 });
    expect(first.checked).toBe(2);
    expect(first.keptPending).toBe(0);
    expect(first.actionFailures).toBe(2);
    expect(first.fired).toBe(0);
    const firstPrs = rotateForge.requests.map((request) => request.pullRequestNumber);
    expect(firstPrs).toEqual(selectedPrNumbers(baseStart, 2, 6));

    rotateForge.requests = [];
    await rotating.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 4 });
    expect(rotateForge.requests.map((request) => request.pullRequestNumber)).toEqual(
      selectedPrNumbers(baseStart, 4, 6),
    );

    let nextMinute = baseMinute + 1;
    while (spreadTurn(nextMinute) % 6 === baseStart) {
      nextMinute += 1;
    }
    currentNow = new Date(nextMinute * MINUTE_MS).toISOString();
    rotateForge.requests = [];
    await rotating.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 2 });
    expect(rotateForge.requests.map((request) => request.pullRequestNumber)).toEqual(
      selectedPrNumbers(spreadTurn(nextMinute) % 6, 2, 6),
    );

    const unreadableRepo = new FakeStopWhenRepo();
    unreadableRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    unreadableRepo.listThrows = true;
    const unreadableForge = mergedForge([1]);
    const unreadable = await makeUseCase(unreadableRepo, unreadableForge).evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: 2,
    });
    expect(unreadable).toEqual({
      outcome: 'refused',
      reasonCode: 'store-unreadable',
      checked: 0,
      fired: 0,
      keptPending: 0,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    expect(unreadableForge.requests).toHaveLength(0);
  });

  it('refuses invalid requests and reads nothing when the clock gives no budget', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const forge = mergedForge([1]);
    let clock = (): string => NOW;
    const useCase = makeUseCase(repo, forge, { nowIso: () => clock() });

    const invalidDeadline = await useCase.evaluate({ deadlineIso: 'not-a-time' });
    expect(invalidDeadline).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-request',
      checked: 0,
      fired: 0,
      keptPending: 0,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    for (const badCap of [0, 21, 1.5, Number.NaN]) {
      const bad = await useCase.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: badCap });
      expect(bad.outcome).toBe('refused');
      expect(bad.reasonCode).toBe('invalid-request');
    }
    expect(repo.listCalls).toBe(0);
    expect(forge.requests).toHaveLength(0);

    clock = () => {
      throw new Error('clock unavailable');
    };
    const noClock = await useCase.evaluate({ deadlineIso: DEADLINE });
    expect(noClock.outcome).toBe('budget-exhausted');
    expect(noClock.checked).toBe(0);
    expect(repo.listCalls).toBe(0);
    expect(forge.requests).toHaveLength(0);

    clock = () => 'not-a-time';
    const badClock = await useCase.evaluate({ deadlineIso: DEADLINE });
    expect(badClock.outcome).toBe('budget-exhausted');
    expect(repo.listCalls).toBe(0);

    clock = () => NOW;
    const expired = await useCase.evaluate({ deadlineIso: '2026-12-31T11:00:00.000Z' });
    expect(expired.outcome).toBe('budget-exhausted');
    expect(repo.listCalls).toBe(0);
  });

  it('refuses a null check cap instead of treating it as omitted', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const forge = mergedForge([1]);
    const drains: string[] = [];
    const useCase = makeUseCase(repo, forge, {
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
    });

    const result = await useCase.evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: null as unknown as number,
    });

    expect(result).toEqual({
      outcome: 'refused',
      reasonCode: 'invalid-request',
      checked: 0,
      fired: 0,
      keptPending: 0,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    expect(repo.listCalls).toBe(0);
    expect(forge.requests).toHaveLength(0);
    expect(drains).toHaveLength(0);
  });

  it('does not dispatch a rule canceled while its forge read is pending', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    repo.markFiredResult = { outcome: 'saved', record: repo.records[0] };
    const forge = mergedForge([1]);
    forge.onRead = () => {
      repo.records = repo.records.map((entry) =>
        entry.id === 'a' ? { ...entry, state: 'cancelled' } : entry,
      );
    };
    const drains: string[] = [];
    const useCase = makeUseCase(repo, forge, {
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
    });

    const result = await useCase.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(result).toEqual({
      outcome: 'completed',
      reasonCode: null,
      checked: 1,
      fired: 0,
      keptPending: 0,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 1,
      rereadUnreadable: 0,
    });
    expect(drains).toHaveLength(0);
    expect(repo.markFiredCalls).toHaveLength(0);
  });

  it('reads and fires nothing when the clock fails during turn selection', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const forge = mergedForge([1]);
    let calls = 0;
    const drains: string[] = [];
    const useCase = makeUseCase(repo, forge, {
      nowIso: () => {
        calls += 1;
        if (calls === 1) {
          return NOW;
        }
        throw new Error('clock unavailable');
      },
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
    });

    const result = await useCase.evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(result.outcome).toBe('budget-exhausted');
    expect(result.checked).toBe(0);
    expect(result.fired).toBe(0);
    expect(repo.listCalls).toBe(0);
    expect(forge.requests).toHaveLength(0);
    expect(drains).toHaveLength(0);
  });

  it('claims, renews that claim, dispatches and marks fired, in this order', async () => {
    const driverRepo = new FakeStopWhenRepo();
    driverRepo.records = [record({ id: 'driver-1', condition: conditionPr(1) })];
    driverRepo.markFiredResult = { outcome: 'saved', record: driverRepo.records[0] };
    const driverResult = await makeUseCase(driverRepo, mergedForge([1]), {
      drain: async () => {
        driverRepo.events.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(driverResult.fired).toBe(1);
    expect(driverResult.actionFailures).toBe(0);
    expect(driverRepo.events).toEqual([
      'claim:driver-1',
      'renew:driver-1:claim-token-driver-1',
      'drain',
      'markFired:driver-1',
    ]);
    expect(driverRepo.claimCalls).toEqual([{ id: 'driver-1', nowIso: NOW }]);
    expect(driverRepo.releaseClaimCalls).toHaveLength(0);

    const runRepo = new FakeStopWhenRepo();
    runRepo.records = [
      record({ id: 'run-1', target: { kind: 'run', runId: 'run-42' }, condition: conditionPr(2) }),
    ];
    runRepo.markFiredResult = { outcome: 'saved', record: runRepo.records[0] };
    const runResult = await makeUseCase(runRepo, mergedForge([2]), {
      stop: async (runId) => {
        runRepo.events.push(`stop:${runId}`);
        return 'stopped';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(runResult.fired).toBe(1);
    expect(runRepo.events).toEqual([
      'claim:run-1',
      'renew:run-1:claim-token-run-1',
      'stop:run-42',
      'markFired:run-1',
    ]);
    expect(runRepo.claimCalls).toEqual([{ id: 'run-1', nowIso: NOW }]);
    expect(runRepo.releaseClaimCalls).toHaveLength(0);
  });

  it('releases the claim with its exact token and keeps the rule pending when the action fails', async () => {
    const scenarios: Array<{
      id: string;
      target: StopWhenRecord['target'];
      drain?: () => Promise<'drained' | 'already-draining' | 'refused'>;
      stop?: (runId: string) => Promise<'stopped' | 'already-stopped' | 'refused'>;
    }> = [
      {
        id: 'refused-drain',
        target: { kind: 'driver' } as const,
        drain: async () => 'refused' as const,
      },
      {
        id: 'throwing-drain',
        target: { kind: 'driver' } as const,
        drain: async () => {
          throw new Error('drain failed');
        },
      },
      {
        id: 'refused-stop',
        target: { kind: 'run', runId: 'run-42' } as const,
        stop: async () => 'refused' as const,
      },
      {
        id: 'throwing-stop',
        target: { kind: 'run', runId: 'run-42' } as const,
        stop: async () => {
          throw new Error('stop failed');
        },
      },
    ];
    for (const scenario of scenarios) {
      const repo = new FakeStopWhenRepo();
      repo.records = [
        record({ id: scenario.id, target: scenario.target, condition: conditionPr(1) }),
      ];
      repo.claimTokenFor = () => 'tok-a1';
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: scenario.drain,
        stop: scenario.stop,
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(repo.releaseClaimCalls).toEqual([
        { id: scenario.id, claimToken: 'tok-a1' },
      ]);
      expect(repo.markFiredCalls).toHaveLength(0);
      expect(repo.records[0].state).toBe('pending');
      expect(repo.records[0].claimedAtIso).toBeUndefined();
      expect(repo.events).toEqual([
        `claim:${scenario.id}`,
        `renew:${scenario.id}:tok-a1`,
        `release:${scenario.id}:tok-a1`,
      ]);
    }
  });

  it('does not dispatch when the claim is already held or the rule is terminal', async () => {
    for (const reason of ['already-claimed', 'already-terminal'] as const) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.claimOverride = { outcome: 'refused', reason };
      const drains: string[] = [];
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => {
          drains.push('drain');
          return 'drained';
        },
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result).toEqual({
        outcome: 'completed',
        reasonCode: null,
        checked: 1,
        fired: 0,
        keptPending: 0,
        actionFailures: 0,
        leftClaimed: 0,
        skippedNotPending: 0,
        rereadUnreadable: 0,
      });
      expect(drains).toHaveLength(0);
      expect(repo.releaseClaimCalls).toHaveLength(0);
      expect(repo.markFiredCalls).toHaveLength(0);
      expect(repo.records[0].state).toBe('pending');
    }
  });

  it('counts a failed or tokenless claim as an action failure without dispatching', async () => {
    const overrides: Array<StopWhenWriteResult | 'throw'> = [
      'throw',
      { outcome: 'refused', reason: 'read-only' },
      { outcome: 'saved', record: record({ id: 'a' }) },
      { outcome: 'saved', record: record({ id: 'a' }), claimToken: '' },
      { outcome: 'duplicate', record: record({ id: 'a' }) },
    ];
    for (const claimOverride of overrides) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.claimOverride = claimOverride;
      const drains: string[] = [];
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => {
          drains.push('drain');
          return 'drained';
        },
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(drains).toHaveLength(0);
      expect(repo.releaseClaimCalls).toHaveLength(0);
      expect(repo.markFiredCalls).toHaveLength(0);
    }
  });

  it('does not dispatch after a pause in which the rule was cancelled or the claim expired', async () => {
    // Cancelled after the claim expired: the resumed worker must not dispatch.
    const cancelledRepo = new FakeStopWhenRepo();
    cancelledRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    let cancelledNow = NOW;
    cancelledRepo.onClaim = () => {
      cancelledNow = '2026-12-31T12:06:00.000Z';
      cancelledRepo.records = cancelledRepo.records.map((entry) =>
        entry.id === 'a' ? { ...entry, state: 'cancelled' } : entry,
      );
    };
    const cancelledDrains: string[] = [];
    const cancelled = await makeUseCase(cancelledRepo, mergedForge([1]), {
      nowIso: () => cancelledNow,
      drain: async () => {
        cancelledDrains.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: '2026-12-31T12:10:00.000Z', maxChecksPerPass: 1 });
    expect(cancelled.fired).toBe(0);
    expect(cancelled.actionFailures).toBe(0);
    expect(cancelledDrains).toHaveLength(0);
    expect(cancelledRepo.markFiredCalls).toHaveLength(0);
    expect(cancelledRepo.releaseClaimCalls).toHaveLength(0);

    // Still pending but the claim window has passed: no dispatch either.
    const expiredRepo = new FakeStopWhenRepo();
    expiredRepo.records = [
      record({ id: 'b', target: { kind: 'run', runId: 'run-42' }, condition: conditionPr(1) }),
    ];
    let expiredNow = NOW;
    expiredRepo.onClaim = () => {
      expiredNow = '2026-12-31T12:05:00.000Z';
    };
    const expiredStops: string[] = [];
    const expired = await makeUseCase(expiredRepo, mergedForge([1]), {
      nowIso: () => expiredNow,
      stop: async (runId) => {
        expiredStops.push(runId);
        return 'stopped';
      },
    }).evaluate({ deadlineIso: '2026-12-31T12:10:00.000Z', maxChecksPerPass: 1 });
    expect(expired.fired).toBe(0);
    expect(expired.actionFailures).toBe(0);
    expect(expiredStops).toHaveLength(0);
    expect(expiredRepo.markFiredCalls).toHaveLength(0);
  });

  it('does not dispatch when another worker holds a claim with the same timestamp', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'c', condition: conditionPr(1) })];
    repo.claimTokenFor = () => 'tok-old';
    repo.onClaim = (id) => {
      repo.heldTokens.set(id, 'tok-new');
    };
    const drains: string[] = [];
    const result = await makeUseCase(repo, mergedForge([1]), {
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(repo.records[0].claimedAtIso).toBe(NOW);
    expect(repo.renewClaimCalls).toEqual([{ id: 'c', claimToken: 'tok-old', nowIso: NOW }]);
    expect(drains).toHaveLength(0);
    expect(result.fired).toBe(0);
    expect(result.actionFailures).toBe(0);
    expect(repo.releaseClaimCalls).toHaveLength(0);
    expect(repo.markFiredCalls).toHaveLength(0);
  });

  it('a failed renewal releases the claim with its token and sends no action', async () => {
    const overrides: Array<StopWhenWriteResult | 'throw'> = [
      'throw',
      { outcome: 'refused', reason: 'read-only' },
    ];
    for (const renewOverride of overrides) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.claimTokenFor = () => 'tok-a';
      repo.renewOverride = renewOverride;
      const drains: string[] = [];
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => {
          drains.push('drain');
          return 'drained';
        },
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(drains).toHaveLength(0);
      expect(repo.releaseClaimCalls).toEqual([{ id: 'a', claimToken: 'tok-a' }]);
      expect(repo.markFiredCalls).toHaveLength(0);
      expect(repo.records[0].state).toBe('pending');
      expect(repo.records[0].claimedAtIso).toBeUndefined();
    }
  });

  it('does not release the claim when its renewal is handled elsewhere', async () => {
    for (const reason of ['already-claimed', 'already-terminal', 'not-found'] as const) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.renewOverride = { outcome: 'refused', reason };
      const drains: string[] = [];
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => {
          drains.push('drain');
          return 'drained';
        },
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(0);
      expect(result.fired).toBe(0);
      expect(drains).toHaveLength(0);
      expect(repo.releaseClaimCalls).toHaveLength(0);
      expect(repo.markFiredCalls).toHaveLength(0);
    }
  });

  it('a rule with a dot name is kept pending without a forge read', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [
      record({
        id: 'a',
        condition: {
          kind: 'pr-merged',
          repository: { owner: '.', repo: 'widgets' },
          pullRequest: 1,
        },
      }),
    ];
    const forge = mergedForge([1]);
    const drains: string[] = [];
    const result = await makeUseCase(repo, forge, {
      drain: async () => {
        drains.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(result).toEqual({
      outcome: 'completed',
      reasonCode: null,
      checked: 1,
      fired: 0,
      keptPending: 1,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    expect(forge.requests).toHaveLength(0);
    expect(repo.claimCalls).toHaveLength(0);
    expect(repo.releaseClaimCalls).toHaveLength(0);
    expect(repo.markFiredCalls).toHaveLength(0);
    expect(drains).toHaveLength(0);
  });

  it('finishes cleanly when releaseClaim throws after a refused action', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    repo.releaseClaimThrows = true;
    const result = await makeUseCase(repo, mergedForge([1]), {
      drain: async () => 'refused',
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(result.actionFailures).toBe(1);
    expect(result.fired).toBe(0);
    expect(result.leftClaimed).toBe(1);
    expect(repo.releaseClaimCalls).toEqual([{ id: 'a', claimToken: 'claim-token-a' }]);
    expect(repo.markFiredCalls).toHaveLength(0);
  });

  /** One pass over one merged rule, with the store prepared by the case. */
  async function passOverOneRule(
    prepare: (repo: FakeStopWhenRepo) => void,
    drain: () => Promise<'drained' | 'refused'> = async () => 'drained',
  ): Promise<{ repo: FakeStopWhenRepo; result: EvaluateStopWhenResult }> {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    prepare(repo);
    const result = await makeUseCase(repo, mergedForge([1]), { drain }).evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: 1,
    });
    return { repo, result };
  }

  it('counts a rule whose claim could not be ended in leftClaimed', async () => {
    // The action was accepted, but the store did not save the fire: the rule keeps its claim.
    const notEnded: Array<StopWhenWriteResult | 'throw'> = [
      { outcome: 'refused', reason: 'read-only' },
      'throw',
      [] as unknown as StopWhenWriteResult,
      { outcome: 'unexpected', reason: 'not-found' } as unknown as StopWhenWriteResult,
    ];
    for (const markFiredResult of notEnded) {
      const { repo, result } = await passOverOneRule((store) => {
        store.markFiredResult = markFiredResult;
        store.markFiredReturnsRaw = true;
      });

      expect(result.leftClaimed).toBe(1);
      expect(result.fired).toBe(0);
      expect(result.actionFailures).toBe(1);
      expect(repo.markFiredCalls).toHaveLength(1);
      expect(repo.releaseClaimCalls).toHaveLength(0);
      expect(repo.records[0].state).toBe('pending');
    }

    // The claim could not be given back: the rule keeps the claim it took.
    const notReleased: Array<(repo: FakeStopWhenRepo) => void> = [
      (repo) => {
        repo.releaseClaimThrows = true;
      },
      (repo) => {
        repo.releaseOverride = { outcome: 'refused', reason: 'read-only' };
      },
    ];
    for (const prepare of notReleased) {
      const { repo, result } = await passOverOneRule(prepare, async () => 'refused');

      expect(result.leftClaimed).toBe(1);
      expect(result.fired).toBe(0);
      expect(result.actionFailures).toBe(1);
      expect(repo.releaseClaimCalls).toHaveLength(1);
      expect(repo.records[0].state).toBe('pending');
    }

    // The claim ended: the rule is not left claimed.
    const fired = await passOverOneRule((repo) => {
      repo.markFiredResult = { outcome: 'saved', record: repo.records[0] };
    });
    expect(fired.result.leftClaimed).toBe(0);
    expect(fired.result.fired).toBe(1);

    const released = await passOverOneRule(() => {}, async () => 'refused');
    expect(released.result.leftClaimed).toBe(0);
    expect(released.repo.releaseClaimCalls).toHaveLength(1);

    // The refusals that leave no claim behind are not counted.
    for (const reason of ['already-terminal', 'not-found'] as const) {
      const markRefused = await passOverOneRule((repo) => {
        repo.markFiredResult = { outcome: 'refused', reason };
      });
      expect(markRefused.result.leftClaimed).toBe(0);
      expect(markRefused.result.actionFailures).toBe(1);

      const releaseRefused = await passOverOneRule(
        (repo) => {
          repo.releaseOverride = { outcome: 'refused', reason };
        },
        async () => 'refused',
      );
      expect(releaseRefused.result.leftClaimed).toBe(0);
    }
  });

  const refusedFor = (reason: string) =>
    ({ outcome: 'refused', reason }) as unknown as StopWhenWriteResult;
  const MALFORMED = [
    undefined,
    null,
    'saved',
    [],
    Object.assign([], { outcome: 'saved' }),
    {},
    { outcome: 'unexpected', reason: 'not-found' },
    { outcome: 'refused' },
    { outcome: 'refused', reason: 'other' },
  ] as unknown as StopWhenWriteResult[];
  const ANY_RECORD = record({ id: 'a' });
  const DUPLICATE: StopWhenWriteResult = { outcome: 'duplicate', record: ANY_RECORD };

  /**
   * Every end of a rule after its claim was asked for: the store call that had
   * the last word, its answers, and whether the claim of this pass is left.
   */
  const CLAIM_ENDS: ReadonlyArray<{
    readonly title: string;
    readonly at: 'claim' | 'renewClaim' | 'releaseClaim' | 'markFired';
    readonly answers: ReadonlyArray<StopWhenWriteResult | 'throw'>;
    readonly left: 0 | 1;
  }> = [
    {
      title: 'a saved claim without a usable token is left',
      at: 'claim',
      answers: [undefined, '', 7].map(
        (claimToken) =>
          ({ outcome: 'saved', record: ANY_RECORD, claimToken }) as unknown as StopWhenWriteResult,
      ),
      left: 1,
    },
    { title: 'a claim that throws may be left', at: 'claim', answers: ['throw'], left: 1 },
    {
      title: 'a claim with an unknown answer may be left',
      at: 'claim',
      answers: [...MALFORMED, DUPLICATE],
      left: 1,
    },
    {
      title: 'a refused claim is not left',
      at: 'claim',
      answers: [
        'invalid-record',
        'id-conflict',
        'store-full',
        'read-only',
        'not-found',
        'already-terminal',
        'already-claimed',
      ].map(refusedFor),
      left: 0,
    },
    {
      title: 'a renewal refused because the rule is finished, gone or held by another leaves none',
      at: 'renewClaim',
      answers: ['already-terminal', 'not-found', 'already-claimed'].map(refusedFor),
      left: 0,
    },
    {
      title: 'a saved release leaves none',
      at: 'releaseClaim',
      answers: [{ outcome: 'saved', record: ANY_RECORD }],
      left: 0,
    },
    {
      title: 'a release refused because the rule is finished or gone leaves none',
      at: 'releaseClaim',
      answers: ['already-terminal', 'not-found'].map(refusedFor),
      left: 0,
    },
    {
      title: 'a release refused because another worker holds the rule leaves none of this pass',
      at: 'releaseClaim',
      answers: [refusedFor('already-claimed')],
      left: 0,
    },
    {
      title: 'a release refused for another reason leaves the claim',
      at: 'releaseClaim',
      answers: ['read-only', 'invalid-record', 'id-conflict', 'store-full'].map(refusedFor),
      left: 1,
    },
    { title: 'a release that throws leaves the claim', at: 'releaseClaim', answers: ['throw'], left: 1 },
    {
      title: 'a release with an unknown answer leaves the claim',
      at: 'releaseClaim',
      answers: [...MALFORMED, DUPLICATE],
      left: 1,
    },
    {
      title: 'an accepted fire leaves none',
      at: 'markFired',
      answers: [{ outcome: 'saved', record: ANY_RECORD }, DUPLICATE],
      left: 0,
    },
    {
      title: 'a fire refused because the rule is finished or gone leaves none',
      at: 'markFired',
      answers: ['already-terminal', 'not-found'].map(refusedFor),
      left: 0,
    },
    {
      title: 'a fire refused for another reason leaves the claim',
      at: 'markFired',
      answers: ['read-only', 'invalid-record', 'id-conflict', 'store-full', 'already-claimed'].map(
        refusedFor,
      ),
      left: 1,
    },
    { title: 'a fire that throws leaves the claim', at: 'markFired', answers: ['throw'], left: 1 },
    {
      title: 'a fire with an unknown answer leaves the claim',
      at: 'markFired',
      answers: MALFORMED,
      left: 1,
    },
  ];

  it.each(CLAIM_ENDS.map((end) => [end.title, end] as const))('leftClaimed: %s', async (_title, end) => {
    const { at, answers, left } = end;
    for (const answer of answers) {
      let asked = 0;
      const { result } = await passOverOneRule(
        (repo) => {
          repo[at] = async () => {
            asked += 1;
            if (answer === 'throw') {
              throw new Error('store write failed');
            }
            return answer;
          };
        },
        async () => (at === 'releaseClaim' ? 'refused' : 'drained'),
      );
      expect(asked).toBe(1);
      expect(result.leftClaimed, JSON.stringify(answer)).toBe(left);
    }
  });

  it.each([
    ['a failed renewal', { renewal: 'read-only', clock: NOW, actions: 0, failures: 1 }],
    [
      'a time limit that passes under the claim',
      { renewal: null, clock: DEADLINE, actions: 0, failures: 0 },
    ],
    ['a refused action', { renewal: null, clock: NOW, actions: 1, failures: 1 }],
  ] as const)(
    'leftClaimed: after %s the release decides',
    async (_title, { renewal, clock, actions, failures }) => {
      for (const releaseFails of [true, false]) {
        const repo = new FakeStopWhenRepo();
        repo.records = [record({ id: 'a', condition: conditionPr(1) })];
        repo.renewOverride = renewal === null ? null : refusedFor(renewal);
        repo.releaseClaimThrows = releaseFails;
        let now = NOW;
        const renew = repo.renewClaim.bind(repo);
        repo.renewClaim = async (...args) => {
          const answer = await renew(...args);
          now = clock;
          return answer;
        };
        let asked = 0;
        const result = await makeUseCase(repo, mergedForge([1]), {
          nowIso: () => now,
          drain: async () => {
            asked += 1;
            return 'refused';
          },
        }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

        expect(asked).toBe(actions);
        expect(repo.releaseClaimCalls).toHaveLength(1);
        expect(result.leftClaimed).toBe(releaseFails ? 1 : 0);
        expect(result.actionFailures).toBe(failures);
      }
    },
  );

  it.each([
    ['before the claim is asked for leaves none', { failAt: 'claim', left: 0 }],
    ['after the action leaves the claim', { failAt: 'markFired', left: 1 }],
  ] as const)('leftClaimed: a clock that fails %s', async (_title, { failAt, left }) => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    let acted = false;
    let rereadDone = false;
    let readsAfterReread = 0;
    const list = repo.list.bind(repo);
    repo.list = async () => {
      rereadDone = repo.listCalls === 1;
      return list();
    };
    const result = await makeUseCase(repo, mergedForge([1]), {
      nowIso: () => {
        readsAfterReread += rereadDone ? 1 : 0;
        // The first read after the re-read is the time limit, the second is the time of the claim.
        if (failAt === 'claim' ? readsAfterReread === 2 : acted) {
          throw new Error('clock failed');
        }
        return NOW;
      },
      drain: async () => {
        acted = true;
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(repo.claimCalls).toHaveLength(failAt === 'claim' ? 0 : 1);
    expect(acted).toBe(failAt !== 'claim');
    expect(repo.markFiredCalls).toHaveLength(0);
    expect(result.actionFailures).toBe(1);
    expect(result.leftClaimed).toBe(left);
  });

  it('counts only the named action answers, and no others, as a dispatched action', async () => {
    // A driver drain answering an unexpected string, or nothing at all.
    for (const answer of ['ok' as const, undefined] as Array<
      'ok' | undefined
    >) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.claimTokenFor = () => 'tok-a';
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => answer as unknown as 'drained',
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(result.keptPending).toBe(0);
      expect(repo.releaseClaimCalls).toEqual([{ id: 'a', claimToken: 'tok-a' }]);
      expect(repo.markFiredCalls).toHaveLength(0);
      expect(repo.records[0].state).toBe('pending');
      expect(repo.records[0].claimedAtIso).toBeUndefined();
    }

    // A run stop answering an unexpected string.
    const stopRepo = new FakeStopWhenRepo();
    stopRepo.records = [
      record({ id: 'a', target: { kind: 'run', runId: 'run-42' }, condition: conditionPr(1) }),
    ];
    stopRepo.claimTokenFor = () => 'tok-a';
    const stopResult = await makeUseCase(stopRepo, mergedForge([1]), {
      stop: async () => 'ok' as unknown as 'stopped',
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });
    expect(stopResult.actionFailures).toBe(1);
    expect(stopResult.fired).toBe(0);
    expect(stopRepo.releaseClaimCalls).toEqual([{ id: 'a', claimToken: 'tok-a' }]);
    expect(stopRepo.markFiredCalls).toHaveLength(0);
    expect(stopRepo.records[0].state).toBe('pending');

    // markFired answering an unexpected outcome.
    for (const markFiredResult of [{ outcome: 'unknown' }] as Array<{ outcome: 'unknown' }>) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.markFiredResult = markFiredResult as unknown as typeof repo.markFiredResult;
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => 'drained',
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(repo.records[0].state).toBe('pending');
    }

    // The named answers themselves still count as dispatched.
    const namedRepo = new FakeStopWhenRepo();
    namedRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    namedRepo.markFiredResult = { outcome: 'saved', record: namedRepo.records[0] };
    const named = await makeUseCase(namedRepo, mergedForge([1]), {
      drain: async () => 'already-draining',
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });
    expect(named.actionFailures).toBe(0);
    expect(named.fired).toBe(1);
  });

  it('accepts a saved or duplicate markFired answer by its outcome, without reading the store again', async () => {
    const pending = record({ id: 'a', condition: conditionPr(1) });
    const fired: StopWhenRecord = { ...pending, state: 'fired', firedAtIso: NOW };
    for (const outcome of ['saved', 'duplicate'] as const) {
      const repo = new FakeStopWhenRepo();
      repo.records = [pending];
      repo.markFiredResult = { outcome, record: fired };
      repo.markFiredReturnsRaw = true;
      const result = await makeUseCase(repo, mergedForge([1]), {
        drain: async () => {
          repo.listThrows = true;
          return 'drained';
        },
      }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

      expect(result.fired).toBe(1);
      expect(result.actionFailures).toBe(0);
      expect(repo.listCalls).toBe(2);
    }
  });

  it('counts an array as a failed markFired answer even when it carries a named outcome', async () => {
    const repo = new FakeStopWhenRepo();
    repo.records = [record({ id: 'a', condition: conditionPr(1) })];
    repo.markFiredResult = Object.assign([], {
      outcome: 'saved',
      record: record({ id: 'a', state: 'fired', firedAtIso: NOW, condition: conditionPr(1) }),
    }) as unknown as StopWhenWriteResult;
    repo.markFiredReturnsRaw = true;

    const result = await makeUseCase(repo, mergedForge([1])).evaluate({
      deadlineIso: DEADLINE,
      maxChecksPerPass: 1,
    });

    expect(result.actionFailures).toBe(1);
    expect(result.fired).toBe(0);
    expect(repo.records[0].state).toBe('pending');
  });

  it('counts a markFired answer of undefined as a failure without a throw', async () => {
    // The store answers with something that is no result at all. The answer is
    // checked, the rule is counted, and the pass answers instead of throwing.
    for (const answer of [undefined, null, 'not-a-result'] as const) {
      const repo = new FakeStopWhenRepo();
      repo.records = [record({ id: 'a', condition: conditionPr(1) })];
      repo.markFiredResult = answer as unknown as StopWhenWriteResult;
      repo.markFiredReturnsRaw = true;

      const result = await makeUseCase(repo, mergedForge([1])).evaluate({
        deadlineIso: DEADLINE,
        maxChecksPerPass: 1,
      });

      expect(result.actionFailures).toBe(1);
      expect(result.fired).toBe(0);
      expect(result.leftClaimed).toBe(1);
      expect(repo.markFiredCalls).toHaveLength(1);
      expect(repo.records[0].state).toBe('pending');
    }
  });

  it('separates a cancelled re-read and an unreadable re-read from keptPending', async () => {
    // Cancelled by another pass while the forge read was pending.
    const cancelledRepo = new FakeStopWhenRepo();
    cancelledRepo.records = [
      record({ id: 'a', condition: conditionPr(1) }),
      record({ id: 'b', state: 'fired', firedAtIso: '2026-12-31T09:00:00.000Z', condition: conditionPr(2) }),
    ];
    cancelledRepo.markFiredResult = { outcome: 'saved', record: cancelledRepo.records[0] };
    const cancelledForge = mergedForge([1]);
    cancelledForge.onRead = () => {
      cancelledRepo.records = cancelledRepo.records.map((entry) =>
        entry.id === 'a' ? { ...entry, state: 'cancelled' } : entry,
      );
    };
    const cancelledDrains: string[] = [];
    const cancelled = await makeUseCase(cancelledRepo, cancelledForge, {
      drain: async () => {
        cancelledDrains.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 2 });

    expect(cancelled.skippedNotPending).toBe(1);
    expect(cancelled.rereadUnreadable).toBe(0);
    expect(cancelled.keptPending).toBe(0);
    expect(cancelledDrains).toHaveLength(0);
    expect(cancelledRepo.claimCalls).toHaveLength(0);

    // The store becomes unreadable between the forge read and the re-read.
    const unreadableRepo = new FakeStopWhenRepo();
    unreadableRepo.records = [record({ id: 'a', condition: conditionPr(1) })];
    const unreadableForge = mergedForge([1]);
    unreadableForge.onRead = () => {
      unreadableRepo.listThrows = true;
    };
    const unreadableDrains: string[] = [];
    const unreadable = await makeUseCase(unreadableRepo, unreadableForge, {
      drain: async () => {
        unreadableDrains.push('drain');
        return 'drained';
      },
    }).evaluate({ deadlineIso: DEADLINE, maxChecksPerPass: 1 });

    expect(unreadable.rereadUnreadable).toBe(1);
    expect(unreadable.skippedNotPending).toBe(0);
    expect(unreadable.keptPending).toBe(0);
    expect(unreadable.actionFailures).toBe(0);
    expect(unreadableDrains).toHaveLength(0);
    expect(unreadableRepo.claimCalls).toHaveLength(0);
    expect(unreadableRepo.markFiredCalls).toHaveLength(0);
  });

  /** Well inside the window of a fresh claim, so only the time limit can stop the action. */
  const SHORT_DEADLINE = '2026-12-31T12:02:00.000Z';

  /**
   * Two rules and a clock that `expire` moves to the time limit. With
   * `expireOnDrain` the clock moves while the action runs, not before it.
   */
  function timeLimitedPass(options: { expireOnDrain?: boolean } = {}) {
    const repo = new FakeStopWhenRepo();
    repo.records = [
      record({ id: 'a', condition: conditionPr(1), createdAtIso: '2026-12-31T10:00:00.000Z' }),
      record({ id: 'b', condition: conditionPr(2), createdAtIso: '2026-12-31T10:01:00.000Z' }),
    ];
    repo.markFiredResult = { outcome: 'saved', record: repo.records[0] };
    const forge = mergedForge([1, 2]);
    const drains: string[] = [];
    let currentNow = NOW;
    const useCase = makeUseCase(repo, forge, {
      nowIso: () => currentNow,
      drain: async () => {
        drains.push('drain');
        if (options.expireOnDrain === true) {
          currentNow = SHORT_DEADLINE;
        }
        return 'drained';
      },
    });
    const expire = () => {
      currentNow = SHORT_DEADLINE;
    };
    return { repo, forge, drains, useCase, expire };
  }

  const OUT_OF_TIME = {
    outcome: 'budget-exhausted',
    reasonCode: null,
    checked: 1,
    fired: 0,
    keptPending: 1,
    actionFailures: 0,
    leftClaimed: 0,
    skippedNotPending: 0,
    rereadUnreadable: 0,
  };

  it('ends the loop before the second rule when the deadline passes during the first forge read', async () => {
    const { repo, forge, drains, useCase, expire } = timeLimitedPass();
    forge.results.set('acme/widgets#1', open());
    forge.results.set('acme/widgets#2', open());
    forge.onRead = expire;

    const result = await useCase.evaluate({ deadlineIso: SHORT_DEADLINE, maxChecksPerPass: 2 });

    expect(result).toEqual(OUT_OF_TIME);
    expect(forge.requests).toHaveLength(1);
    expect(repo.claimCalls).toHaveLength(0);
    expect(drains).toHaveLength(0);
  });

  it('claims nothing when the deadline passes during a forge read that proves the merge', async () => {
    const { repo, forge, drains, useCase, expire } = timeLimitedPass();
    forge.onRead = expire;

    const result = await useCase.evaluate({ deadlineIso: SHORT_DEADLINE, maxChecksPerPass: 1 });

    expect(result).toEqual(OUT_OF_TIME);
    expect(repo.claimCalls).toHaveLength(0);
    expect(drains).toHaveLength(0);
    expect(repo.records.map((entry) => entry.state)).toEqual(['pending', 'pending']);
  });

  it('releases the claim without acting when the deadline passes while the rule is claimed', async () => {
    const { repo, drains, useCase, expire } = timeLimitedPass();
    repo.onClaim = expire;

    const result = await useCase.evaluate({ deadlineIso: SHORT_DEADLINE, maxChecksPerPass: 1 });

    expect(result).toEqual(OUT_OF_TIME);
    expect(drains).toHaveLength(0);
    expect(repo.markFiredCalls).toHaveLength(0);
    expect(repo.claimCalls).toHaveLength(1);
    expect(repo.releaseClaimCalls).toHaveLength(1);
    expect(repo.records.every((entry) => entry.state === 'pending')).toBe(true);
    expect(repo.records.every((entry) => entry.claimedAtIso === undefined)).toBe(true);
  });

  it('marks the rule fired when the time limit passes during the action', async () => {
    const { repo, forge, drains, useCase } = timeLimitedPass({ expireOnDrain: true });

    const result = await useCase.evaluate({ deadlineIso: SHORT_DEADLINE, maxChecksPerPass: 2 });

    expect(result).toEqual({
      outcome: 'budget-exhausted',
      reasonCode: null,
      checked: 1,
      fired: 1,
      keptPending: 0,
      actionFailures: 0,
      leftClaimed: 0,
      skippedNotPending: 0,
      rereadUnreadable: 0,
    });
    expect(drains).toEqual(['drain']);
    expect(repo.markFiredCalls).toHaveLength(1);
    expect(repo.releaseClaimCalls).toHaveLength(0);
    expect(repo.claimCalls).toHaveLength(1);
    expect(forge.requests).toHaveLength(1);
    expect(repo.records.find((entry) => entry.id === repo.claimCalls[0].id)?.state).toBe('fired');
  });
});
