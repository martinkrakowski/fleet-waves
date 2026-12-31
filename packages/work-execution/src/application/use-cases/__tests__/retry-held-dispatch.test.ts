import { describe, expect, it, vi } from 'vitest';

import {
  type HeldDispatchEntry,
  type HeldDispatchBaseCheck,
} from '../../../domain/retry-held-dispatch.js';
import {
  MAX_HELD_PER_PASS,
  RetryHeldDispatchUseCase,
  type RetryHeldDispatchDependencies,
  type ReissueRequestInput,
  type RaiseAttentionInput,
} from '../RetryHeldDispatchUseCase.use-case.js';

const BASE_A = 'a'.repeat(40);
const BASE_B = 'b'.repeat(40);
const BASE_C = 'c'.repeat(40);

function held(over: Partial<HeldDispatchEntry> = {}): HeldDispatchEntry {
  return {
    requestId: 'req-001',
    workOrderId: 'wo-001',
    baseCommitSha: BASE_A,
    briefPath: '.lane/brief.md',
    projectId: 'project-1',
    holdReason: 'base-moved',
    ...over,
  };
}

interface HarnessOptions {
  readonly held?: readonly HeldDispatchEntry[];
  readonly active?: ReadonlySet<string>;
  readonly mainSha?: string | null;
  readonly validate?: (entry: HeldDispatchEntry, baseSha: string) => Promise<HeldDispatchBaseCheck>;
  readonly reissue?: (input: ReissueRequestInput) => Promise<'queued' | 'already-queued' | 'refused'>;
  readonly attention?: (input: RaiseAttentionInput) => Promise<void>;
  readonly mint?: () => string;
}

function harness(options: HarnessOptions = {}) {
  const active = new Set(options.active ?? []);
  const state = {
    held: options.held ?? [held()],
    mainSha: options.mainSha === undefined ? BASE_B : options.mainSha,
  };
  let minted = 0;
  const listHeld = vi.fn(async () => state.held);
  const listActiveWorkOrderIds = vi.fn(async () => new Set(active));
  const readCurrentMainSha = vi.fn(async () => state.mainSha);
  const validateBriefOnBase = vi.fn(
    options.validate ?? (async (_entry: HeldDispatchEntry, _baseSha: string): Promise<HeldDispatchBaseCheck> => 'valid'),
  );
  const reissueRequest = vi.fn(
    options.reissue ??
      (async (_input: ReissueRequestInput): Promise<'queued' | 'already-queued' | 'refused'> => 'queued'),
  );
  const raiseAttention = vi.fn(options.attention ?? (async (_input: RaiseAttentionInput): Promise<void> => undefined));
  const mintRequestId = vi.fn(options.mint ?? (() => `req-fresh-${(minted += 1)}`));
  const dependencies: RetryHeldDispatchDependencies = {
    listHeld,
    listActiveWorkOrderIds,
    readCurrentMainSha,
    validateBriefOnBase,
    reissueRequest,
    raiseAttention,
    mintRequestId,
  };
  const useCase = new RetryHeldDispatchUseCase(dependencies);
  return {
    useCase,
    active,
    state,
    listHeld,
    listActiveWorkOrderIds,
    readCurrentMainSha,
    validateBriefOnBase,
    reissueRequest,
    raiseAttention,
    mintRequestId,
  };
}

describe('RetryHeldDispatchUseCase', () => {
  it('reissues a held unit once with a fresh request id when main moves and is idempotent on a second tick', async () => {
    const h = harness({
      reissue: async (input) => {
        h.active.add(input.workOrderId);
        return 'queued';
      },
    });

    const first = await h.useCase.execute();
    expect(first).toEqual({
      outcome: 'ran',
      reissued: 1,
      attentionRaised: 0,
      skipped: 0,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.mintRequestId).toHaveBeenCalledTimes(1);
    expect(h.reissueRequest).toHaveBeenCalledTimes(1);
    expect(h.reissueRequest).toHaveBeenCalledWith({
      freshRequestId: 'req-fresh-1',
      previousRequestId: 'req-001',
      workOrderId: 'wo-001',
      baseCommitSha: BASE_B,
      briefPath: '.lane/brief.md',
      projectId: 'project-1',
    });
    expect(h.validateBriefOnBase).toHaveBeenCalledWith(held(), BASE_B);
    expect(h.raiseAttention).not.toHaveBeenCalled();

    const second = await h.useCase.execute();
    expect(second).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: 0,
      skipped: 1,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.reissueRequest).toHaveBeenCalledTimes(1);
    expect(h.mintRequestId).toHaveBeenCalledTimes(1);
    expect(h.validateBriefOnBase).toHaveBeenCalledTimes(1);
  });

  it('goes on after a throwing entry and never issues the same work order twice in one pass', async () => {
    const entries = [
      held({ requestId: 'req-a', workOrderId: 'wo-a' }),
      held({ requestId: 'req-b', workOrderId: 'wo-b' }),
      held({ requestId: 'req-b2', workOrderId: 'wo-b' }),
      held({ requestId: 'req-c', workOrderId: 'wo-c' }),
    ];
    const h = harness({ held: entries });
    h.validateBriefOnBase.mockImplementation(async (candidate: HeldDispatchEntry) => {
      if (candidate.workOrderId === 'wo-a') throw new Error('brief check exploded');
      return 'valid';
    });
    h.reissueRequest.mockImplementation(async (input: ReissueRequestInput) => {
      if (input.workOrderId === 'wo-b') throw new Error('request channel exploded');
      return 'queued';
    });

    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 1,
      attentionRaised: 0,
      skipped: 2,
      failed: 1,
      nextOffset: 0,
    });
    expect(h.validateBriefOnBase).toHaveBeenCalledTimes(3);
    expect(h.validateBriefOnBase.mock.calls.map(([candidate]) => candidate.workOrderId)).toEqual(['wo-a', 'wo-b', 'wo-c']);
    expect(h.reissueRequest).toHaveBeenCalledTimes(2);
    expect(h.reissueRequest.mock.calls.map(([input]) => input.workOrderId)).toEqual(['wo-b', 'wo-c']);
    expect(h.reissueRequest.mock.calls.map(([input]) => input.freshRequestId)).toEqual(['req-fresh-1', 'req-fresh-2']);
  });

  it('raises the same attention key when main moves again and rotates across held entries past the per-pass cap', async () => {
    const entries = Array.from({ length: MAX_HELD_PER_PASS + 5 }, (_value, index) =>
      held({
        requestId: `req-${index}`,
        workOrderId: `wo-${String(index).padStart(2, '0')}`,
        baseCommitSha: BASE_A,
      }),
    );
    const h = harness({ held: entries, mainSha: BASE_B });
    h.validateBriefOnBase.mockResolvedValue('mismatch');

    const first = await h.useCase.execute();
    expect(first).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: MAX_HELD_PER_PASS,
      skipped: 0,
      failed: 0,
      nextOffset: MAX_HELD_PER_PASS,
    });
    expect(h.raiseAttention).toHaveBeenCalledTimes(MAX_HELD_PER_PASS);
    const expectedKey = (workOrderId: string) => `retry-held-dispatch:${workOrderId}:${BASE_A.slice(0, 12)}`;
    expect(h.raiseAttention.mock.calls[0][0]).toEqual({
      key: expectedKey('wo-00'),
      workOrderId: 'wo-00',
      projectId: 'project-1',
      reason: 'base-mismatch',
    });
    expect(h.raiseAttention.mock.calls.map(([input]) => input.key)).toEqual(
      entries.slice(0, MAX_HELD_PER_PASS).map((candidate) => expectedKey(candidate.workOrderId)),
    );

    h.state.mainSha = BASE_C;
    const second = await h.useCase.execute({ offset: first.nextOffset });
    expect(second).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: MAX_HELD_PER_PASS,
      skipped: 0,
      failed: 0,
      nextOffset: (MAX_HELD_PER_PASS + MAX_HELD_PER_PASS) % entries.length,
    });
    expect(h.raiseAttention).toHaveBeenCalledTimes(MAX_HELD_PER_PASS * 2);
    const secondKeys = h.raiseAttention.mock.calls
      .slice(MAX_HELD_PER_PASS)
      .map(([input]) => input.key);
    expect(new Set(secondKeys).size).toBe(MAX_HELD_PER_PASS);
    expect(secondKeys).toContain(expectedKey(entries[MAX_HELD_PER_PASS].workOrderId));
    expect(secondKeys).toContain(expectedKey(entries[entries.length - 1].workOrderId));
    expect(secondKeys).toContain(expectedKey('wo-00'));
    const firstKeysForEntry = h.raiseAttention.mock.calls
      .filter(([input]) => input.workOrderId === 'wo-00')
      .map(([input]) => input.key);
    expect(firstKeysForEntry).toEqual([expectedKey('wo-00'), expectedKey('wo-00')]);
    expect(h.validateBriefOnBase).toHaveBeenCalledTimes(MAX_HELD_PER_PASS * 2);
  });

  it('treats missing, negative and fractional offsets as zero', async () => {
    const entries = [held({ workOrderId: 'wo-00' }), held({ workOrderId: 'wo-01' }), held({ workOrderId: 'wo-02' })];
    const h = harness({ held: entries });
    h.validateBriefOnBase.mockResolvedValue('mismatch');

    for (const offset of [undefined, -5, 1.5, Number.NaN]) {
      h.raiseAttention.mockClear();
      const result = await h.useCase.execute(offset === undefined ? {} : { offset });
      expect(result.outcome).toBe('ran');
      if (result.outcome !== 'ran') continue;
      expect(result.nextOffset).toBe(0);
      expect(h.raiseAttention.mock.calls.map(([input]) => input.workOrderId)).toEqual(['wo-00', 'wo-01', 'wo-02']);
    }
  });

  it('skips with zero writes when the main head is null or not a sha', async () => {
    for (const mainSha of [null, '', 'abc', 'z'.repeat(40)]) {
      const h = harness({ mainSha });
      expect(await h.useCase.execute()).toEqual({
        outcome: 'skipped',
        reason: 'main-head-unknown',
        reissued: 0,
        attentionRaised: 0,
        skipped: 0,
        failed: 0,
        nextOffset: 0,
      });
      expect(h.listHeld).not.toHaveBeenCalled();
      expect(h.listActiveWorkOrderIds).not.toHaveBeenCalled();
      expect(h.validateBriefOnBase).not.toHaveBeenCalled();
      expect(h.reissueRequest).not.toHaveBeenCalled();
      expect(h.raiseAttention).not.toHaveBeenCalled();
    }
  });

  it('skips with zero writes when reading the main head throws', async () => {
    const h = harness();
    h.readCurrentMainSha.mockRejectedValue(new Error('git unavailable'));
    expect(await h.useCase.execute()).toEqual({
      outcome: 'skipped',
      reason: 'main-head-unknown',
      reissued: 0,
      attentionRaised: 0,
      skipped: 0,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.reissueRequest).not.toHaveBeenCalled();
    expect(h.raiseAttention).not.toHaveBeenCalled();
  });

  it('refuses when held entries or active work orders cannot be read', async () => {
    const first = harness();
    first.listHeld.mockRejectedValue(new Error('store unavailable'));
    expect(await first.useCase.execute({ offset: 4 })).toEqual({
      outcome: 'refused',
      reason: 'state-unreadable',
      reissued: 0,
      attentionRaised: 0,
      skipped: 0,
      failed: 0,
      nextOffset: 4,
    });
    expect(first.reissueRequest).not.toHaveBeenCalled();

    const second = harness();
    second.listActiveWorkOrderIds.mockRejectedValue(new Error('store unavailable'));
    expect(await second.useCase.execute({ offset: 2 })).toEqual({
      outcome: 'refused',
      reason: 'state-unreadable',
      reissued: 0,
      attentionRaised: 0,
      skipped: 0,
      failed: 0,
      nextOffset: 2,
    });
    expect(second.reissueRequest).not.toHaveBeenCalled();
  });

  it('refuses to reuse a previous request id', async () => {
    const h = harness({ mint: () => 'req-001' });
    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: 0,
      skipped: 1,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.reissueRequest).not.toHaveBeenCalled();
  });

  it('counts a throwing mint as failed and continues', async () => {
    const h = harness({ held: [held({ requestId: 'req-1', workOrderId: 'wo-1' }), held({ requestId: 'req-2', workOrderId: 'wo-2' })] });
    h.mintRequestId.mockImplementationOnce(() => {
      throw new Error('entropy unavailable');
    });
    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 1,
      attentionRaised: 0,
      skipped: 0,
      failed: 1,
      nextOffset: 0,
    });
    expect(h.reissueRequest).toHaveBeenCalledTimes(1);
    expect(h.reissueRequest.mock.calls[0][0].workOrderId).toBe('wo-2');
  });

  it('never checks, starts or reports a unit that is held for another reason', async () => {
    const h = harness({ held: [held({ holdReason: 'operator' })] });
    expect(await h.useCase.execute()).toMatchObject({ outcome: 'ran', skipped: 1, reissued: 0, attentionRaised: 0 });
    expect(h.validateBriefOnBase).not.toHaveBeenCalled();
    expect(h.reissueRequest).not.toHaveBeenCalled();
    expect(h.raiseAttention).not.toHaveBeenCalled();
  });

  it('tries a work order once per pass, also after a failed attempt', async () => {
    const rows = [held({ requestId: 'req-1' }), held({ requestId: 'req-2' })];
    const mint = harness({ held: rows, mint: () => { throw new Error('entropy unavailable'); } });
    expect(await mint.useCase.execute()).toMatchObject({ failed: 1, skipped: 1, reissued: 0 });
    expect(mint.mintRequestId).toHaveBeenCalledTimes(1);

    const attention = harness({
      held: rows,
      validate: async () => 'mismatch',
      attention: async () => { throw new Error('attention store unavailable'); },
    });
    expect(await attention.useCase.execute()).toMatchObject({ failed: 1, skipped: 1, attentionRaised: 0 });
    expect(attention.raiseAttention).toHaveBeenCalledTimes(1);
  });

  it('counts non-queued reissue answers as skipped and a throwing attention as failed', async () => {
    const h = harness({
      held: [
        held({ requestId: 'req-1', workOrderId: 'wo-1' }),
        held({ requestId: 'req-2', workOrderId: 'wo-2' }),
        held({ requestId: 'req-3', workOrderId: 'wo-3' }),
        held({ requestId: 'req-4', workOrderId: 'wo-4' }),
      ],
    });
    h.validateBriefOnBase.mockImplementation(async (candidate) => (candidate.workOrderId === 'wo-4' ? 'mismatch' : 'valid'));
    h.reissueRequest.mockImplementation(async (input) => {
      if (input.workOrderId === 'wo-1') return 'already-queued';
      if (input.workOrderId === 'wo-2') return 'refused';
      return 'queued';
    });
    h.raiseAttention.mockRejectedValue(new Error('attention store unavailable'));
    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 1,
      attentionRaised: 0,
      skipped: 2,
      failed: 1,
      nextOffset: 0,
    });
  });

  it('never calls validate for an already-running or same-base entry', async () => {
    const h = harness({
      held: [
        held({ requestId: 'req-1', workOrderId: 'wo-running', baseCommitSha: BASE_A }),
        held({ requestId: 'req-2', workOrderId: 'wo-same', baseCommitSha: BASE_B }),
      ],
      active: new Set(['wo-running']),
    });
    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: 0,
      skipped: 2,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.validateBriefOnBase).not.toHaveBeenCalled();
    expect(h.reissueRequest).not.toHaveBeenCalled();
  });

  it('skips unknown base checks without raising attention or issuing', async () => {
    const h = harness();
    h.validateBriefOnBase.mockRejectedValue(new Error('brief unreadable'));
    const result = await h.useCase.execute();
    expect(result).toEqual({
      outcome: 'ran',
      reissued: 0,
      attentionRaised: 0,
      skipped: 1,
      failed: 0,
      nextOffset: 0,
    });
    expect(h.raiseAttention).not.toHaveBeenCalled();
    expect(h.reissueRequest).not.toHaveBeenCalled();
  });
});
