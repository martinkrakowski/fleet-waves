import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { BriefAdmissionStoreAdapter } from '../../../infrastructure/adapters/BriefAdmissionStoreAdapter.adapter.js';
import type { AdmitBriefRequest } from '../../ports/in/AdmitBriefPort.in-port.js';
import type { BriefAdmissionStorePort } from '../../ports/out/BriefAdmissionStorePort.out-port.js';
import type { PinnedCommitReadPort } from '../../ports/out/PinnedCommitReadPort.out-port.js';
import { AdmitBriefUseCase } from '../AdmitBriefUseCase.use-case.js';
import type { AdmitBriefDependencies } from '../AdmitBriefUseCase.use-case.js';

const BASE = 'a'.repeat(40);
const NOTES = 'TIER: 1\nOWNED: src/a.ts\nDEPENDS: none\n';
const sha = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const request: AdmitBriefRequest = {
  workOrderId: 'order-1',
  repositoryPath: '/repo',
  baseCommit: BASE,
  dispatch: 'DEPENDS: none\n## Files\n- `src/a.ts`\n',
  notes: NOTES,
  batchIds: [],
};

function commitRead(): PinnedCommitReadPort {
  return {
    readText: vi.fn(async ({ path }) =>
      path === 'src' ? { status: 'unreadable' as const } : { status: 'read' as const, text: 'export {};\n' }),
    readKind: vi.fn(async () => 'tree' as const),
    commitMentionsToken: vi.fn(async () => 'mentioned' as const),
  };
}

function setup(over: Partial<AdmitBriefDependencies> = {}) {
  const store = new BriefAdmissionStoreAdapter();
  const save = vi.spyOn(store, 'save');
  const done = vi.fn(async () => ({ verdict: 'ready' as const, reason: 'not-done' as never }));
  const read = commitRead();
  const useCase = new AdmitBriefUseCase({
    isProxy: types.isProxy,
    digestText: sha,
    commitRead: read,
    doneEvidence: { execute: done },
    store,
    ...over,
  });
  return { useCase, store, save, done, read };
}

async function recordsOf(store: BriefAdmissionStorePort) {
  const listed = await store.list();
  return listed.status === 'listed' ? listed.records : [];
}

describe('AdmitBriefUseCase', () => {
  it('one digest and base stores one record', async () => {
    const { useCase, store, save } = setup();
    const first = await useCase.execute(request);
    const second = await useCase.execute(request);
    expect(second).toEqual(first);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await recordsOf(store)).toHaveLength(1);
    await useCase.execute({ ...request, baseCommit: 'b'.repeat(40) });
    expect(await recordsOf(store)).toHaveLength(2);
  });

  it('five ready checks store ready', async () => {
    const { useCase, store } = setup();
    const result = await useCase.execute(request);
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted', base: BASE });
    expect(await recordsOf(store)).toEqual([
      { digest: result.digest, base: BASE, verdict: 'ready', reason: 'admitted' },
    ]);
  });

  it('a stored unknown is replaced by a later verdict', async () => {
    const done = vi.fn().mockResolvedValueOnce({ verdict: 'unknown' }).mockResolvedValueOnce({ verdict: 'unknown' })
      .mockResolvedValue({ verdict: 'ready' });
    const { useCase, store, save } = setup({ doneEvidence: { execute: done } });
    expect(await useCase.execute(request)).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
    expect(await useCase.execute(request)).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await useCase.execute(request)).toMatchObject({ outcome: 'ready' });
    expect((await recordsOf(store)).map((record) => record.verdict)).toEqual(['ready']);
  });

  it('a stored ready record is returned unchanged', async () => {
    const { useCase, done, read, save } = setup();
    const first = await useCase.execute(request);
    const fail = () => {
      throw new Error('a check ran');
    };
    done.mockImplementation(fail);
    vi.mocked(read.readText).mockClear().mockImplementation(fail);
    done.mockClear();
    expect(await useCase.execute(request)).toEqual(first);
    expect(done).not.toHaveBeenCalled();
    expect(read.readText).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('an unreadable store returns unknown', async () => {
    const save = vi.fn();
    const store = { find: async () => ({ status: 'unreadable' as const }), save, list: vi.fn() };
    const { useCase } = setup({ store });
    expect(await useCase.execute(request)).toEqual({ outcome: 'unknown', verdict: 'unknown', reason: 'store-unreadable' });
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['full', 'unreadable', 'unwritable'] as const)('a %s save answer returns unknown', async (status) => {
    const store = {
      find: async () => ({ status: 'missing' as const }),
      save: async () => ({ status }),
      list: vi.fn(),
    };
    const { useCase } = setup({ store });
    expect(await useCase.execute(request)).toEqual({ outcome: 'unknown', verdict: 'unknown', reason: `store-${status}` });
  });

  it('an over-long brief returns format', async () => {
    const { useCase, save, done, read } = setup();
    const long = 'x'.repeat(65_537);
    for (const over of [{ dispatch: long }, { notes: long }, { candidateNotes: long }]) {
      expect(await useCase.execute({ ...request, ...over })).toEqual({ outcome: 'blocked', verdict: 'format', reason: 'too-long' });
    }
    expect(save).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(read.readText).not.toHaveBeenCalled();
    expect(await useCase.execute({ ...request, dispatch: request.dispatch.padEnd(65_536, ' ') }))
      .not.toMatchObject({ reason: 'too-long' });
  });

  it('an intent difference is stored as needs-owner', async () => {
    const { useCase, store } = setup();
    const result = await useCase.execute({ ...request, candidateNotes: NOTES.replace('TIER: 1', 'TIER: 2') });
    expect(result).toMatchObject({ outcome: 'blocked', verdict: 'needs-owner' });
    expect((await recordsOf(store)).map((record) => record.verdict)).toEqual(['needs-owner']);
  });

  it('a partial change is stored as needs-owner', async () => {
    const execute = vi.fn(async () => ({ verdict: 'needs-owner' as const, reason: 'partial' as never }));
    const { useCase, store } = setup({ doneEvidence: { execute } });
    expect(await useCase.execute(request)).toMatchObject({ outcome: 'blocked', verdict: 'needs-owner' });
    expect(execute).toHaveBeenCalledWith({ workOrderId: 'order-1' });
    expect((await recordsOf(store)).map((record) => record.verdict)).toEqual(['needs-owner']);
  });

  it('a check that throws is stored as unknown, never ready', async () => {
    const read = { ...commitRead(), readText: vi.fn(async () => Promise.reject(new Error('no git'))) };
    const { useCase, store } = setup({ commitRead: read });
    const result = await useCase.execute(request);
    expect(result).toMatchObject({ outcome: 'unknown', verdict: 'unknown', reason: 'check-unknown', base: BASE });
    expect(await recordsOf(store)).toEqual([
      { digest: result.digest, base: BASE, verdict: 'unknown', reason: 'check-unknown' },
    ]);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['mentioned', 'ready'],
    ['not-mentioned', 'stale-facts'],
    ['unreadable', 'unknown'],
  ] as const)('a dependency search answering %s gives %s', async (answer, verdict) => {
    const read = { ...commitRead(), commitMentionsToken: vi.fn(async () => answer) };
    const { useCase } = setup({ commitRead: read });
    const result = await useCase.execute({
      ...request,
      dispatch: request.dispatch.replace('DEPENDS: none', 'DEPENDS: AB-1'),
      notes: NOTES.replace('DEPENDS: none', 'DEPENDS: AB-1'),
    });
    expect(result.verdict).toBe(verdict);
    expect(read.commitMentionsToken).toHaveBeenCalledWith({ repositoryPath: '/repo', commit: BASE, token: 'AB-1' });
  });

  it('the canonical digest ignores the repository path', async () => {
    const digestText = vi.fn(sha);
    const { useCase } = setup({ digestText });
    const first = await useCase.execute({ ...request, batchIds: ['b2', 'a1'] });
    const second = await useCase.execute({ ...request, repositoryPath: '/elsewhere', batchIds: ['a1', 'b2'] });
    expect(second.digest).toBe(first.digest);
    expect(digestText).toHaveBeenCalledWith(['order-1', request.dispatch, NOTES, '', 'a1,b2'].join('\0'));
    expect((await useCase.execute({ ...request, batchIds: ['a1'] })).digest).not.toBe(first.digest);
  });

  const holed = ['a1', 'b2'];
  delete holed[0];
  const reserved = (key: string): unknown => JSON.parse(`{"${key}": 1, ${JSON.stringify(request).slice(1)}`);
  const throwing = Object.defineProperty({ ...request }, 'notes', {
    enumerable: true,
    get: () => {
      throw new Error('read');
    },
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a missing field', { ...request, notes: undefined }],
    ['an unknown key', { ...request, extra: 'x' }],
    ['a non-iterable batch', { ...request, batchIds: 7 }],
    ['a sparse batch', { ...request, batchIds: holed }],
    ['an array-like batch', { ...request, batchIds: { length: 1e9 } }],
    ['a number for text', { ...request, dispatch: 1 }],
    ['text for a list', { ...request, batchIds: 'a1' }],
    ['a throwing getter', throwing],
    ['a Proxy', new Proxy({ ...request }, {})],
    ['__proto__', reserved('__proto__')],
    ['constructor', reserved('constructor')],
    ['prototype', reserved('prototype')],
    ['a short base', { ...request, baseCommit: 'abc' }],
    ['a NUL in a text', { ...request, notes: `${NOTES}\0` }],
    ['a lone surrogate', { ...request, dispatch: `${request.dispatch}\ud800` }],
    ['a comma in a batch id', { ...request, batchIds: ['a,b'] }],
    ['empty candidate notes', { ...request, candidateNotes: '' }],
  ])('%s is invalid input and writes nothing', async (_name, input) => {
    const { useCase, save, done } = setup();
    expect(await useCase.execute(input as AdmitBriefRequest))
      .toEqual({ outcome: 'unknown', verdict: 'unknown', reason: 'invalid-input' });
    expect(save).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });

  it('a digest the record builder refuses writes nothing', async () => {
    const { useCase, save } = setup({ digestText: () => 'not-a-digest' });
    expect(await useCase.execute(request)).toMatchObject({ outcome: 'unknown', reason: 'invalid-input' });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('AdmitBriefUseCase test references', () => {
  const owning: AdmitBriefRequest = {
    ...request,
    dispatch: 'DEPENDS: none\n## Files\n- `packages/x/src/thing.ts`\n',
    notes: 'TIER: 1\nOWNED: packages/x/src/thing.ts, packages/x/test/own.test.ts\nDEPENDS: none\n',
  };
  const withTests = (find: NonNullable<PinnedCommitReadPort['findReferencingTests']>) =>
    setup({ commitRead: { ...commitRead(), findReferencingTests: find } });

  it('warns about a referring test the brief does not own, without changing the verdict', async () => {
    const find = vi.fn(async () => ({
      status: 'read' as const,
      paths: ['packages/x/test/own.test.ts', 'packages/x/test/old.test.ts'],
    }));
    const plain = await setup().useCase.execute(owning);
    const { useCase, store } = withTests(find);
    const result = await useCase.execute(owning);
    expect(result).toEqual({ ...plain, warnings: ['test-not-listed: packages/x/test/old.test.ts'] });
    expect(find).toHaveBeenCalledWith({
      repositoryPath: '/repo',
      commit: BASE,
      modules: [{ name: 'thing', stem: 'thing', root: 'packages/x', folder: 'packages/x/src' }],
    });
    expect(await recordsOf(store)).toEqual([expect.not.objectContaining({ warnings: expect.anything() })]);
    expect(await useCase.execute(owning)).toEqual(result);
  });

  it('says the search could not be read', async () => {
    const { useCase } = withTests(async () => {
      throw new Error('git failed');
    });
    expect((await useCase.execute(owning)).warnings).toEqual(['test-reference-check-unreadable']);
  });

  it('adds no warning when every referring test is owned', async () => {
    const find = vi.fn(async () => ({ status: 'read' as const, paths: ['packages/x/test/own.test.ts'] }));
    const { useCase } = withTests(find);
    expect(await useCase.execute(owning)).not.toHaveProperty('warnings');
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('does not search when the pinned commit answers for no path', async () => {
    const find = vi.fn(async () => ({ status: 'unreadable' as const }));
    const { useCase } = setup({
      commitRead: {
        ...commitRead(),
        readText: async () => ({ status: 'unreadable' }),
        readKind: async () => 'unreadable',
        findReferencingTests: find,
      },
    });
    const result = await useCase.execute(owning);
    expect(result).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
    expect(result).not.toHaveProperty('warnings');
    expect(find).not.toHaveBeenCalled();
  });
});
