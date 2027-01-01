import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { BriefAdmissionStoreAdapter } from '../../../infrastructure/adapters/BriefAdmissionStoreAdapter.adapter.js';
import type { AdmitBriefRequest, ReportWorkOnBaseRequest } from '../../ports/in/AdmitBriefPort.in-port.js';
import type { BriefAdmissionStorePort } from '../../ports/out/BriefAdmissionStorePort.out-port.js';
import type {
  PinnedCommitReadPort,
  PinnedCommitTitlesRequest,
  PinnedCommitUnitRequest,
  PinnedMergedOrderRead,
} from '../../ports/out/PinnedCommitReadPort.out-port.js';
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

function commitRead(withReferences = true): PinnedCommitReadPort {
  return {
    readText: vi.fn(async ({ path }) =>
      path === 'src' ? { status: 'unreadable' as const } : { status: 'read' as const, text: 'export {};\n' }),
    readKind: vi.fn(async () => 'tree' as const),
    commitMentionsToken: vi.fn(async () => 'mentioned' as const),
    ...(withReferences
      ? { findReferencingTests: vi.fn(async () => ({ status: 'read' as const, paths: [] })) }
      : {}),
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
    vi.mocked(read.readKind).mockClear();
    done.mockClear();
    expect(await useCase.execute(request)).toEqual(first);
    expect(done).not.toHaveBeenCalled();
    expect(read.readText).toHaveBeenCalledWith(expect.objectContaining({ path: 'src/a.ts' }));
    expect(read.readKind).not.toHaveBeenCalled();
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

describe('AdmitBriefUseCase real command', () => {
  /** The shape of a real composition file of this repository: an argument list with the entry file. */
  const runnerText = [
    "import { execFile } from 'node:child_process';",
    "const cliArgv = [process.execPath, fileURLToPath(new URL('../bin.js', import.meta.url)), '--state-dir', dir];",
    'execFile(cliArgv[0]!, cliArgv);',
  ].join('\n');
  const RUNNER = 'packages/x/src/runner.ts';
  const titled = (title: string): AdmitBriefRequest => ({
    ...request,
    dispatch: [
      'DEPENDS: none',
      '## Files',
      `- \`${RUNNER}\``,
      '## Required Test Titles',
      `- \`${title}\``,
    ].join('\n'),
    notes: `TIER: 1\nOWNED: ${RUNNER}\nDEPENDS: none\n`,
  });
  const plain = titled('alpha behaviour holds');

  function withRunner(text: string) {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      readText: vi.fn(async ({ path }: { path: string }) =>
        path === RUNNER ? { status: 'read' as const, text } : { status: 'read' as const, text: 'export {};\n' }),
      readKind: vi.fn(async () => 'tree' as const),
      findTestTitles: vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      mergedUnitOrder: vi.fn(async () => ({ status: 'read' as const, order: null })),
    };
    return { ...setup({ commitRead: read }), read };
  }

  it('warns when an owned file starts the built program and no title names a run of it', async () => {
    const control = withRunner('export {};\n');
    expect(await control.useCase.execute(plain)).not.toHaveProperty('warnings');
    const { useCase, store, save } = withRunner(runnerText);
    const result = await useCase.execute(plain);
    expect(result).toMatchObject({
      outcome: 'ready',
      verdict: 'ready',
      warnings: [`real-command-not-tested: ${RUNNER}`],
    });
    expect(result.warnings).toEqual([`real-command-not-tested: ${RUNNER}`]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await recordsOf(store)).toEqual([
      { digest: result.digest, base: BASE, verdict: 'ready', reason: 'admitted' },
    ]);
  });

  it('adds no such warning when a title names a run of the real command', async () => {
    const { useCase, read } = withRunner(runnerText);
    const result = await useCase.execute(titled('runs the real command'));
    expect(result).not.toHaveProperty('warnings');
    // Only the tree check read: the owned file and its folder, and nothing more for this advice.
    expect(read.readText).toHaveBeenCalledTimes(2);
  });

  it('says by name when an owned file could not be read', async () => {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      readText: vi.fn(async ({ path }: { path: string }) => {
        if (path !== RUNNER) return { status: 'read' as const, text: 'export {};\n' };
        throw new Error('git failed');
      }),
      readKind: vi.fn(async () => 'unreadable' as const),
      findTestTitles: vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      mergedUnitOrder: vi.fn(async () => ({ status: 'read' as const, order: null })),
    };
    const { useCase } = setup({ commitRead: read });
    const result = await useCase.execute(plain);
    expect(result.warnings).toEqual([`real-command-check-unreadable: ${RUNNER}`]);
  });

  it('says by name when every tree entry is unreadable and an owned file cannot be read', async () => {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      readText: vi.fn(async () => ({ status: 'unreadable' as const })),
      readKind: vi.fn(async () => 'unreadable' as const),
      findTestTitles: vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      mergedUnitOrder: vi.fn(async () => ({ status: 'read' as const, order: null })),
    };
    const { useCase } = setup({ commitRead: read });
    const result = await useCase.execute(plain);
    expect(result).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
    expect(result.warnings).toEqual([`real-command-check-unreadable: ${RUNNER}`]);
  });

  it('leaves the verdict and the stored record as they are', async () => {
    const control = withRunner('export {};\n');
    const without = await control.useCase.execute(plain);
    expect(without).not.toHaveProperty('warnings');
    const warned = withRunner(runnerText);
    const result = await warned.useCase.execute(plain);
    expect(result.verdict).toBe(without.verdict);
    expect(result.reason).toBe(without.reason);
    expect(result.digest).toBe(without.digest);
    expect(result.warnings).toEqual([`real-command-not-tested: ${RUNNER}`]);
    expect(await recordsOf(warned.store)).toEqual(await recordsOf(control.store));
    expect(await recordsOf(warned.store)).toEqual([
      expect.not.objectContaining({ warnings: expect.anything() }),
    ]);
  });

  it('skips owned-file reads on a stored record when a title names a run of the real command', async () => {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      readText: vi.fn(async ({ path }: { path: string }) =>
        path === RUNNER ? { status: 'read' as const, text: runnerText } : { status: 'read' as const, text: 'export {};\n' }),
      readKind: vi.fn(async () => 'tree' as const),
      findTestTitles: vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      mergedUnitOrder: vi.fn(async () => ({ status: 'read' as const, order: null })),
      findReferencingTests: vi.fn(async () => ({
        status: 'read' as const,
        paths: ['packages/x/test/old.test.ts'],
      })),
    };
    const { useCase, save } = setup({ commitRead: read });
    const brief = titled('runs the real command');
    const first = await useCase.execute(brief);
    expect(first.warnings).toEqual(['test-not-listed: packages/x/test/old.test.ts']);
    expect(save).toHaveBeenCalledTimes(1);
    vi.mocked(read.readText).mockClear();
    vi.mocked(read.readKind).mockClear();
    const second = await useCase.execute(brief);
    expect(second).toEqual(first);
    expect(read.readText).toHaveBeenCalledTimes(1);
    expect(read.readText).toHaveBeenCalledWith(expect.objectContaining({ path: RUNNER }));
    expect(read.readKind).not.toHaveBeenCalled();
    expect(read.findReferencingTests).toHaveBeenCalledTimes(2);
  });

  it('gives the same warnings when the verdict was stored earlier', async () => {
    const { useCase, done, read, save } = withRunner(runnerText);
    const first = await useCase.execute(plain);
    expect(first.warnings).toEqual([`real-command-not-tested: ${RUNNER}`]);
    vi.mocked(read.readText).mockClear();
    done.mockClear();
    done.mockImplementation(() => {
      throw new Error('the stored record answered');
    });
    const second = await useCase.execute(plain);
    expect(second).toEqual(first);
    expect(done).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
    expect(read.readText).toHaveBeenCalledWith(expect.objectContaining({ path: RUNNER }));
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

  it('adds no warning when the read port has no reference reader', async () => {
    const plain = await setup().useCase.execute(owning);
    const { useCase } = setup({ commitRead: commitRead(false) });
    const result = await useCase.execute(owning);
    expect(result).toEqual(plain);
    expect(result).not.toHaveProperty('warnings');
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

describe('AdmitBriefUseCase work on base', () => {
  const briefText = [
    '# AB-1: work on base',
    'DEPENDS: none',
    '## Files',
    '- `src/a.ts`',
    '## Required Test Titles',
    '- `alpha behaviour holds`',
    '- `beta behaviour holds`',
  ].join('\n');
  const titled: AdmitBriefRequest = { ...request, dispatch: briefText };
  const idOnly: AdmitBriefRequest = {
    ...request,
    dispatch: '# AB-1: work on base\nDEPENDS: none\n## Files\n- `src/a.ts`\n',
  };

  function withWorkOnBase(
    findTestTitles?: PinnedCommitReadPort['findTestTitles'],
    mergedUnitOrder?: PinnedCommitReadPort['mergedUnitOrder'],
    doneEvidence?: AdmitBriefDependencies['doneEvidence'],
  ) {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      ...(findTestTitles === undefined ? {} : { findTestTitles }),
      ...(mergedUnitOrder === undefined ? {} : { mergedUnitOrder }),
    };
    return setup({ commitRead: read, ...(doneEvidence === undefined ? {} : { doneEvidence }) });
  }

  function reportRequest(dispatch: string): ReportWorkOnBaseRequest {
    return { repositoryPath: '/repo', baseCommit: BASE, dispatch };
  }

  it('warns when every required test title is on the base, without changing the verdict or the record', async () => {
    const control = await withWorkOnBase(
      vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      vi.fn(async () => ({ status: 'read' as const, order: null })),
    ).useCase.execute(titled);
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null }));
    const { useCase, store, save } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const result = await useCase.execute(titled);
    expect(findTestTitles).toHaveBeenCalledWith({
      repositoryPath: '/repo',
      commit: BASE,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    });
    expect(mergedUnitOrder).toHaveBeenCalledWith({ repositoryPath: '/repo', commit: BASE, id: 'AB-1' });
    expect(result).toEqual({ ...control, warnings: ['work-on-base: all 2 required test titles exist'] });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await recordsOf(store)).toEqual([
      { digest: result.digest, base: BASE, verdict: 'ready', reason: 'admitted' },
    ]);
  });

  it('refuses admission when a merged order carries the id of the unit', async () => {
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase, store } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const result = await useCase.execute(idOnly);
    expect(result).toMatchObject({
      outcome: 'blocked',
      verdict: 'done-evidence',
      reason: 'check-done',
      warnings: ['work-on-base: merged as 42'],
    });
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).toHaveBeenCalledWith({ repositoryPath: '/repo', commit: BASE, id: 'AB-1' });
    expect(await recordsOf(store)).toEqual([
      { digest: result.digest, base: BASE, verdict: 'done-evidence', reason: 'check-done' },
    ]);
  });

  it('answers unknown when the merged order cannot be read', async () => {
    const bad: readonly PinnedCommitReadPort['mergedUnitOrder'][] = [
      undefined,
      vi.fn(async () => ({ status: 'unreadable' as const })),
      vi.fn(async () => {
        throw new Error('git failed');
      }),
      ...[
        { status: 'read' },
        { status: 'read', order: '' },
        { status: 'read', order: 42 },
      ].map((answer) => vi.fn(async () => answer as unknown as PinnedMergedOrderRead)),
    ];
    for (const mergedUnitOrder of bad) {
      const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
      const { useCase, store } = withWorkOnBase(findTestTitles, mergedUnitOrder);
      const result = await useCase.execute(idOnly);
      expect(result).toMatchObject({
        outcome: 'unknown',
        verdict: 'unknown',
        reason: 'check-unknown',
        warnings: ['work-on-base-check-unreadable'],
      });
      expect(await recordsOf(store)).toEqual([
        { digest: result.digest, base: BASE, verdict: 'unknown', reason: 'check-unknown' },
      ]);
    }
  });

  it('rechecks a stored ready record against merged history', async () => {
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null as string | null }));
    const { useCase, store, save } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const first = await useCase.execute(idOnly);
    expect(first).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(save).toHaveBeenCalledTimes(1);
    mergedUnitOrder.mockResolvedValue({ status: 'read' as const, order: '42' });
    const second = await useCase.execute(idOnly);
    expect(second).toMatchObject({
      outcome: 'blocked',
      verdict: 'done-evidence',
      reason: 'check-done',
      warnings: ['work-on-base: merged as 42'],
    });
    expect(mergedUnitOrder).toHaveBeenCalledTimes(2);
    expect(await recordsOf(store)).toEqual([
      { digest: first.digest, base: BASE, verdict: 'done-evidence', reason: 'check-done' },
    ]);
    expect(await useCase.execute(idOnly)).toEqual(second);
  });

  it('answers unknown when a stored ready record cannot be rechecked', async () => {
    for (const answer of ['missing', 'unreadable', 'thrown'] as const) {
      const mergedUnitOrder = vi.fn(async (): Promise<PinnedMergedOrderRead> => ({ status: 'read', order: null }));
      const read: PinnedCommitReadPort = { ...commitRead(), mergedUnitOrder };
      const { useCase, store } = setup({ commitRead: read });
      const first = await useCase.execute(idOnly);
      expect(first).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
      if (answer === 'missing') {
        read.mergedUnitOrder = undefined;
      } else if (answer === 'thrown') {
        mergedUnitOrder.mockRejectedValue(new Error('git failed'));
      } else {
        mergedUnitOrder.mockResolvedValue({ status: 'unreadable' });
      }
      expect(await useCase.execute(idOnly)).toMatchObject({
        outcome: 'unknown',
        verdict: 'unknown',
        reason: 'check-unknown',
        digest: first.digest,
        base: BASE,
        warnings: ['work-on-base-check-unreadable'],
      });
      expect(await recordsOf(store)).toEqual([
        { digest: first.digest, base: BASE, verdict: 'unknown', reason: 'check-unknown' },
      ]);
      if (answer === 'unreadable') {
        mergedUnitOrder.mockResolvedValue({ status: 'read', order: null });
        expect(await useCase.execute(idOnly)).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
        expect(await recordsOf(store)).toEqual([
          { digest: first.digest, base: BASE, verdict: 'ready', reason: 'admitted' },
        ]);
      }
    }
  });

  it('answers unknown and stores the unknown record when recheck receives a malformed merged order', async () => {
    const malformed: readonly unknown[] = [
      null,
      { status: 'read' },
      { status: 'read', order: '' },
      { status: 'read', order: 42 },
    ];
    for (const answer of malformed) {
      const mergedUnitOrder = vi.fn(async (): Promise<PinnedMergedOrderRead> => ({ status: 'read', order: null }));
      const read: PinnedCommitReadPort = { ...commitRead(), mergedUnitOrder };
      const { useCase, store, save } = setup({ commitRead: read });
      const first = await useCase.execute(idOnly);
      expect(first).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
      mergedUnitOrder.mockResolvedValue(answer as unknown as PinnedMergedOrderRead);
      expect(await useCase.execute(idOnly)).toEqual({
        outcome: 'unknown',
        verdict: 'unknown',
        reason: 'check-unknown',
        digest: first.digest,
        base: BASE,
        warnings: ['work-on-base-check-unreadable'],
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(await recordsOf(store)).toEqual([
        { digest: first.digest, base: BASE, verdict: 'unknown', reason: 'check-unknown' },
      ]);
    }
  });

  it('keeps the verdict of the done check when it is not ready', async () => {
    for (const verdict of ['needs-owner', 'unknown'] as const) {
      const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
      const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
      const done = vi.fn(async () => ({ verdict, reason: 'not-done' as never }));
      const { useCase, store } = withWorkOnBase(findTestTitles, mergedUnitOrder, { execute: done });
      const result = await useCase.execute(idOnly);
      expect(result).toMatchObject({ verdict, warnings: ['work-on-base: merged as 42'] });
      expect(await recordsOf(store)).toEqual([
        { digest: result.digest, base: BASE, verdict, reason: verdict === 'unknown' ? 'check-unknown' : 'check-needs-owner' },
      ]);
      expect(mergedUnitOrder).toHaveBeenCalledTimes(1);
    }
  });

  it('asks for the merged order once per admission', async () => {
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const first = await useCase.execute(idOnly);
    expect(first.warnings).toEqual(['work-on-base: merged as 42']);
    expect(mergedUnitOrder).toHaveBeenCalledTimes(1);
    expect(await useCase.execute(idOnly)).toEqual(first);
    expect(mergedUnitOrder).toHaveBeenCalledTimes(2);
  });

  it('adds no warning when one required title is missing on the base', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const result = await useCase.execute(titled);
    expect(findTestTitles).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('warnings');
    expect(await useCase.reportWorkOnBase(reportRequest(briefText))).toEqual({
      outcome: 'reported',
      findings: [],
    });
  });

  it('adds no title warning for a brief without titles', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const result = await useCase.execute(idOnly);
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('warnings');
    expect(await useCase.reportWorkOnBase(reportRequest(idOnly.dispatch))).toEqual({
      outcome: 'reported',
      findings: [],
    });
  });

  it('reports unknown when a brief names nothing to check, while admission stays without a warning', async () => {
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    for (const dispatch of ['', 'not a brief at all', request.dispatch]) {
      expect(await useCase.reportWorkOnBase(reportRequest(dispatch))).toEqual({
        outcome: 'unknown',
        reason: 'work-on-base-check-unreadable',
      });
    }
    const admitted = await useCase.execute(request);
    expect(admitted).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(admitted).not.toHaveProperty('warnings');
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });

  it('says by name when the base could not be read', async () => {
    const unreadableTitles = withWorkOnBase(
      vi.fn(async () => ({ status: 'unreadable' as const })),
      vi.fn(async () => ({ status: 'read' as const, order: null })),
    );
    expect((await unreadableTitles.useCase.execute(titled)).warnings).toEqual(['work-on-base-check-unreadable']);
    expect(await unreadableTitles.useCase.reportWorkOnBase(reportRequest(briefText))).toEqual({
      outcome: 'unknown',
      reason: 'work-on-base-check-unreadable',
    });
    const unreadableOrder = withWorkOnBase(
      vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      vi.fn(async () => ({ status: 'unreadable' as const })),
    );
    expect(await unreadableOrder.useCase.execute(idOnly)).toMatchObject({
      outcome: 'unknown',
      verdict: 'unknown',
      reason: 'check-unknown',
      warnings: ['work-on-base-check-unreadable'],
    });
    const throwingTitles = withWorkOnBase(
      vi.fn(async () => {
        throw new Error('git failed');
      }),
      vi.fn(async () => ({ status: 'read' as const, order: null })),
    );
    expect((await throwingTitles.useCase.execute(titled)).warnings).toEqual(['work-on-base-check-unreadable']);
    const missing = withWorkOnBase();
    expect((await missing.useCase.execute(titled)).warnings).toEqual(['work-on-base-check-unreadable']);
    const malformed = withWorkOnBase(
      vi.fn(async () => ({ status: 'read' as const, titles: [] })),
      vi.fn(async () => ({ status: 'read' as const, order: null })),
    ).useCase;
    const badTitles = '# AB-1: bad\n## Required Test Titles\n- plain title without backticks\n';
    expect((await malformed.execute({ ...request, dispatch: badTitles })).warnings).toEqual([
      'work-on-base-check-unreadable',
    ]);
  });

  it('reports the same findings for a brief text alone and writes no record', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase, store, save } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const find = vi.spyOn(store, 'find');
    const report = await useCase.reportWorkOnBase(reportRequest(briefText));
    expect(report).toEqual({
      outcome: 'reported',
      findings: [
        'work-on-base: all 2 required test titles exist',
        'work-on-base: merged as 42',
      ],
    });
    expect(find).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(await recordsOf(store)).toEqual([]);
    const admitted = await useCase.execute(titled);
    if (report.outcome !== 'reported') {
      throw new Error('expected reported findings');
    }
    expect(admitted.warnings).toEqual(report.findings);
  });

  it('returns existing unlisted-test warnings in testWarnings from reportWorkOnBase without changing outcome or findings', async () => {
    const dispatch = [
      '# Work on base',
      'DEPENDS: none',
      '## Files',
      '- `packages/x/src/thing.ts`',
      '## Required Test Titles',
      '- `alpha behaviour holds`',
    ].join('\n');
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: [] }));
    const unlisted = 'packages/x/test/old.test.ts';
    const withFound = (findReferencingTests: NonNullable<PinnedCommitReadPort['findReferencingTests']>) =>
      setup({ commitRead: { ...commitRead(), findTestTitles, findReferencingTests } }).useCase;

    const reported = await withFound(vi.fn(async () => ({ status: 'read' as const, paths: [unlisted] })))
      .reportWorkOnBase(reportRequest(dispatch));
    expect(reported).toEqual({
      outcome: 'reported',
      findings: [],
      testWarnings: [`test-not-listed: ${unlisted}`],
    });

    const unreadable = await withFound(vi.fn(async () => ({ status: 'unreadable' as const })))
      .reportWorkOnBase(reportRequest(dispatch));
    expect(unreadable).toEqual({
      outcome: 'reported',
      findings: [],
      testWarnings: ['test-reference-check-unreadable'],
    });

    const throwing = await withFound(vi.fn(async () => {
      throw new Error('git failed');
    })).reportWorkOnBase(reportRequest(dispatch));
    expect(throwing).toEqual({
      outcome: 'reported',
      findings: [],
      testWarnings: ['test-reference-check-unreadable'],
    });

    const absent = await setup({ commitRead: { ...commitRead(false), findTestTitles } })
      .useCase.reportWorkOnBase(reportRequest(dispatch));
    expect(absent).toEqual({
      outcome: 'reported',
      findings: [],
      testWarnings: ['test-reference-check-unreadable'],
    });

    const noWarnings = await withFound(vi.fn(async () => ({ status: 'read' as const, paths: [] })))
      .reportWorkOnBase(reportRequest(dispatch));
    expect(noWarnings).toEqual({ outcome: 'reported', findings: [] });
    expect(noWarnings).not.toHaveProperty('testWarnings');
  });

  it('calls the base readers as methods of the read port', async () => {
    const read: PinnedCommitReadPort & { label: string } = {
      ...commitRead(),
      label: 'read',
      async findTestTitles(this: { label: string }, request: PinnedCommitTitlesRequest) {
        return { status: 'read' as const, titles: this.label === 'read' ? request.titles : [] };
      },
      async mergedUnitOrder(this: { label: string }, _request: PinnedCommitUnitRequest) {
        return { status: 'read' as const, order: this.label === 'read' ? '42' : null };
      },
    };
    const { useCase } = setup({ commitRead: read });
    expect(await useCase.reportWorkOnBase(reportRequest(briefText))).toEqual({
      outcome: 'reported',
      findings: ['work-on-base: all 2 required test titles exist', 'work-on-base: merged as 42'],
    });
  });

  it('does not run the check when the pinned commit answers for no path', async () => {
    const findTestTitles = vi.fn(async () => ({ status: 'read' as const, titles: ['alpha behaviour holds'] }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = setup({
      commitRead: {
        ...commitRead(),
        readText: async () => ({ status: 'unreadable' }),
        readKind: async () => 'unreadable',
        findTestTitles,
        mergedUnitOrder,
      },
    });
    const result = await useCase.execute(titled);
    expect(result).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
    expect(result.warnings).toEqual(['real-command-check-unreadable: src/a.ts']);
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });

  it('refuses a malformed request without a read', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase, store, save, read } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const find = vi.spyOn(store, 'find');
    const reserved = (key: string): unknown =>
      JSON.parse(`{"${key}":1,"repositoryPath":"/repo","baseCommit":"${BASE}","dispatch":"text"}`);
    const malformed: unknown[] = [
      null,
      undefined,
      '{not json',
      'plain text',
      [],
      { repositoryPath: '/repo', baseCommit: BASE },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: null },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: 7 },
      { repositoryPath: '/repo', baseCommit: 'abc', dispatch: 'text' },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: [] },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: { length: 1 } },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: 'text', extra: 'x' },
      reserved('__proto__'),
      reserved('constructor'),
      reserved('prototype'),
    ];
    for (const input of malformed) {
      expect(await useCase.reportWorkOnBase(input as ReportWorkOnBaseRequest)).toEqual({
        outcome: 'unknown',
        reason: 'invalid-input',
      });
    }
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
    expect(read.readText).not.toHaveBeenCalled();
    expect(read.readKind).not.toHaveBeenCalled();
    expect(read.commitMentionsToken).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('returns invalid-input for a brief text that does not parse or has a missing field, null or wrong type', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const malformed: unknown[] = [
      '{not json',
      { repositoryPath: '/repo', baseCommit: BASE },
      { repositoryPath: '/repo', baseCommit: null, dispatch: 'text' },
      { repositoryPath: 7, baseCommit: BASE, dispatch: 'text' },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: null },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: 7 },
    ];
    for (const input of malformed) {
      expect(await useCase.reportWorkOnBase(input as ReportWorkOnBaseRequest)).toEqual({
        outcome: 'unknown',
        reason: 'invalid-input',
      });
    }
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });

  it('returns invalid-input for an unknown key or a reserved key', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const reserved = (key: string): unknown =>
      JSON.parse(`{"${key}":1,"repositoryPath":"/repo","baseCommit":"${BASE}","dispatch":"text"}`);
    const malformed: unknown[] = [
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: 'text', extra: 'x' },
      reserved('__proto__'),
      reserved('constructor'),
      reserved('prototype'),
    ];
    for (const input of malformed) {
      expect(await useCase.reportWorkOnBase(input as ReportWorkOnBaseRequest)).toEqual({
        outcome: 'unknown',
        reason: 'invalid-input',
      });
    }
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });

  it('returns invalid-input for a brief given as an array or an array-like object', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const malformed: unknown[] = [
      [briefText],
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: [briefText] },
      { repositoryPath: '/repo', baseCommit: BASE, dispatch: { length: 1, 0: briefText } },
    ];
    for (const input of malformed) {
      expect(await useCase.reportWorkOnBase(input as ReportWorkOnBaseRequest)).toEqual({
        outcome: 'unknown',
        reason: 'invalid-input',
      });
    }
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });

  it('refuses an over-long brief from its length as too-long before reading it', async () => {
    const findTestTitles = vi.fn(async () => ({
      status: 'read' as const,
      titles: ['alpha behaviour holds', 'beta behaviour holds'],
    }));
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' }));
    const { useCase } = withWorkOnBase(findTestTitles, mergedUnitOrder);
    const long = `${briefText}\n${'x'.repeat(65_536)}`;
    expect(long.length).toBeGreaterThan(65_536);
    expect(await useCase.reportWorkOnBase(reportRequest(long))).toEqual({
      outcome: 'unknown',
      reason: 'too-long',
    });
    expect(findTestTitles).not.toHaveBeenCalled();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
    const exact = `# AB-1: x\n${''}`.padEnd(65_536, 'y');
    expect(exact).toHaveLength(65_536);
    expect(await useCase.reportWorkOnBase(reportRequest(exact))).toEqual({
      outcome: 'reported',
      findings: ['work-on-base: merged as 42'],
    });
  });
});

describe('AdmitBriefUseCase measured brief rules', () => {
  it('refuses non-boolean platformGate on AdmitBriefRequest', async () => {
    for (const platformGate of ['true', 1, null, {}, []] as unknown[]) {
      const { useCase, save, done } = setup();
      const result = await useCase.execute({ ...request, platformGate } as AdmitBriefRequest);
      expect(result).toEqual({ outcome: 'unknown', verdict: 'unknown', reason: 'invalid-input' });
      expect(save).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
    }
  });

  it('records measured brief rule findings as warnings without refusing admission', async () => {
    const { useCase, save } = setup();
    const owned = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts'];
    const result = await useCase.execute({
      ...request,
      dispatch: [
        'DEPENDS: GH-1',
        '## Files',
        '- `src/a.ts`',
        '## Verification',
        '- `yarn test`',
      ].join('\n'),
      notes: `TIER: 1\nOWNED: ${owned.join(', ')}\nDEPENDS: GH-1\n`,
      platformGate: true,
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        'measured-rule: owned-cap',
        'measured-rule: wide-test-command: yarn test',
        'measured-rule: depends-unresolved: GH-1',
      ]),
    );
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not warn on wide-test-command when platformGate is absent or false', async () => {
    const wide = {
      ...request,
      dispatch: [
        'DEPENDS: none',
        '## Files',
        '- `src/a.ts`',
        '## Verification',
        '- `yarn test`',
      ].join('\n'),
      notes: 'TIER: 1\nOWNED: src/a.ts\nGATE: yarn test\nDEPENDS: none\n',
    };
    for (const platformGate of [undefined, false] as const) {
      const { useCase } = setup();
      const result = await useCase.execute(
        platformGate === undefined ? wide : { ...wide, platformGate },
      );
      expect(result.outcome).toBe('ready');
      expect(result.warnings ?? []).not.toContainEqual(
        expect.stringMatching(/^measured-rule: wide-test-command/),
      );
    }
    const enabled = await setup().useCase.execute({ ...wide, platformGate: true });
    expect(enabled.warnings).toContain('measured-rule: wide-test-command: yarn test');
  });

  it('leaves unreadable base facts out without guessing or changing the admission verdict', async () => {
    const unreadable = {
      ...commitRead(),
      readText: vi.fn(async () => ({ status: 'unreadable' as const })),
      readKind: vi.fn(async () => 'unreadable' as const),
    };
    const before = setup({ commitRead: unreadable });
    const result = await before.useCase.execute({
      ...request,
      dispatch: [
        'DEPENDS: none',
        '## Files',
        '- `src/__tests__/new.test.ts`',
      ].join('\n'),
      notes: 'TIER: 1\nOWNED: src/__tests__/new.test.ts\nDEPENDS: none\n',
    });
    expect(result).toMatchObject({ outcome: 'unknown', verdict: 'unknown', reason: 'check-unknown' });
    expect(result.warnings ?? []).not.toContainEqual(expect.stringMatching(/^measured-rule: size-estimate/));
    expect(result.warnings ?? []).not.toContainEqual(expect.stringMatching(/^measured-rule: gate-tests/));

    const invalid = await setup().useCase.execute({ ...request, workOrderId: 'w'.repeat(200) });
    expect(invalid).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(invalid.warnings).toContain('measured-rules-check-unreadable');
  });

  it('re-reads measured base facts for a cached admission', async () => {
    const read: PinnedCommitReadPort = {
      ...commitRead(),
      readText: vi.fn(async ({ path }) => {
        if (path === 'src/big.ts') {
          return { status: 'read' as const, text: 'line\n'.repeat(6_001) };
        }
        if (path === 'src/__tests__/new.test.ts') {
          return { status: 'absent' as const };
        }
        if (path === 'src' || path === 'src/__tests__') {
          return { status: 'unreadable' as const };
        }
        return { status: 'read' as const, text: 'export {};\n' };
      }),
      readKind: vi.fn(async () => 'tree' as const),
    };
    const { useCase, save } = setup({ commitRead: read });
    const brief: AdmitBriefRequest = {
      ...request,
      dispatch: [
        'DEPENDS: none',
        '## Files',
        '- `src/big.ts`',
        '- `src/__tests__/new.test.ts`',
      ].join('\n'),
      notes: 'TIER: 1\nOWNED: src/big.ts, src/__tests__/new.test.ts\nDEPENDS: none\n',
    };
    const first = await useCase.execute(brief);
    expect(first.warnings).toEqual(
      expect.arrayContaining(['measured-rule: size-estimate', 'measured-rule: gate-tests: src/__tests__/new.test.ts']),
    );
    const second = await useCase.execute(brief);
    expect(second).toEqual(first);
    expect(second.warnings).toEqual(first.warnings);
    expect(second.outcome).toBe('ready');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('reads the base of no more owned paths than the measured checker accepts', async () => {
    const read = commitRead();
    const { useCase } = setup({ commitRead: read });
    // More distinct owned paths than the tree check reads: the tree check's entries cannot be reused, so every
    // owned path past the cap would be a commit read of its own. An `OWNED:` line at the brief's own length limit
    // carries about twenty thousand paths, and the tree check reads none of them.
    const owned = Array.from({ length: 20_000 }, (_, index) => (index < 100 ? `d${index}` : 'd0'));
    const notes = `TIER: 1\nOWNED: ${owned.join(',')}\nDEPENDS: none\n`;
    expect(notes.length).toBeGreaterThan(60_000);
    expect(notes.length).toBeLessThanOrEqual(65_536);
    const result = await useCase.execute({
      ...request,
      dispatch: 'DEPENDS: none\n## Files\n- `d0`\n',
      notes,
    });
    expect(vi.mocked(read.readText).mock.calls).toHaveLength(64);
    expect(result.warnings).toContain('measured-rule: owned-cap');
  });

  it('a measured warning is one clean line of limited length', async () => {
    // A lane command that runs whole-repository tests, with a tab, an escape character, U+202E and 1000 letters.
    const junk = (separators: string): string => `yarn test && x${separators}${'a'.repeat(1000)}`;
    const { useCase } = setup();
    const result = await useCase.execute({
      ...request,
      workOrderId: 'wo\t1',
      platformGate: true,
      dispatch: [
        'DEPENDS: none',
        '## Files',
        '- `src/a.ts`',
        '## Verification',
        `- \`${junk('\t\x1b\u202e')}\``,
        `- \`${junk('\x1b\u202e\t')}\``,
      ].join('\n'),
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    const cleaned = `yarn test && x ${'a'.repeat(1000)}`;
    expect([...cleaned].length).toBeGreaterThan(160);
    // The two commands read the same after the subject is cleaned, so they are one warning.
    expect(result.warnings).toEqual([
      'measured-rule: id-length: wo 1',
      `measured-rule: wide-test-command: ${cleaned.slice(0, 159)}…`,
    ]);
  });

  it('does not report a dependency that is merged on the base as unresolved', async () => {
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' as string | null }));
    const { useCase } = setup({ commitRead: { ...commitRead(), mergedUnitOrder } });
    const brief = 'DEPENDS: GH-1\n## Files\n- `src/a.ts`\n';
    const result = await useCase.execute({
      ...request,
      dispatch: brief,
      notes: 'TIER: 1\nOWNED: src/a.ts\nDEPENDS: GH-1\n',
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(result.warnings).toBeUndefined();
    expect(mergedUnitOrder).toHaveBeenCalledTimes(1);
    expect(mergedUnitOrder).toHaveBeenCalledWith({ repositoryPath: '/repo', commit: BASE, id: 'GH-1' });
  });

  it('keeps a dependency reported when the merged order cannot be read', async () => {
    const answers = [
      undefined,
      { status: 'unreadable' },
      { status: 'read', order: null },
      { status: 'read', order: '' },
      { status: 'read', order: 42 },
    ] as readonly (PinnedMergedOrderRead | undefined)[];
    for (const answer of answers) {
      const mergedUnitOrder = answer === undefined ? undefined : vi.fn(async () => answer as PinnedMergedOrderRead);
      const read: PinnedCommitReadPort = { ...commitRead(), mergedUnitOrder };
      const { useCase } = setup({ commitRead: read });
      const result = await useCase.execute({
        ...request,
        dispatch: 'DEPENDS: GH-1\n## Files\n- `src/a.ts`\n',
        notes: 'TIER: 1\nOWNED: src/a.ts\nDEPENDS: GH-1\n',
      });
      expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
      expect(result.warnings).toContain('measured-rule: depends-unresolved: GH-1');
    }
    const thrown = { ...commitRead(), mergedUnitOrder: vi.fn(async () => Promise.reject(new Error('git failed'))) };
    const { useCase } = setup({ commitRead: thrown });
    const result = await useCase.execute({
      ...request,
      dispatch: 'DEPENDS: GH-1\n## Files\n- `src/a.ts`\n',
      notes: 'TIER: 1\nOWNED: src/a.ts\nDEPENDS: GH-1\n',
    });
    expect(result.warnings).toContain('measured-rule: depends-unresolved: GH-1');
  });

  it('asks for the merged order of at most eight dependency ids in one admission', async () => {
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: null as string | null }));
    const { useCase } = setup({ commitRead: { ...commitRead(), mergedUnitOrder } });
    const deps = Array.from({ length: 9 }, (_, index) => `GH-${index + 1}`).join(' ');
    const brief = `DEPENDS: ${deps}\n## Files\n- \`src/a.ts\`\n`;
    const result = await useCase.execute({
      ...request,
      dispatch: brief,
      notes: `TIER: 1\nOWNED: src/a.ts\nDEPENDS: ${deps}\n`,
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(mergedUnitOrder).toHaveBeenCalledTimes(8);
    expect(mergedUnitOrder).toHaveBeenLastCalledWith({ repositoryPath: '/repo', commit: BASE, id: 'GH-8' });
    for (let index = 1; index <= 9; index += 1) {
      expect(result.warnings).toContain(`measured-rule: depends-unresolved: GH-${index}`);
    }
  });

  it.each([57, 64])('keeps the measured warnings of a batch of %i ids with merged dependencies outside it', async (size) => {
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' as string | null }));
    const { useCase } = setup({ commitRead: { ...commitRead(), mergedUnitOrder } });
    const batchIds = Array.from({ length: size }, (_, index) => `UNIT-${index + 1}`);
    const depends = ['UNIT-1', ...Array.from({ length: 8 }, (_, index) => `GH-${index + 1}`)].join(' ');
    const result = await useCase.execute({
      ...request,
      workOrderId: 'a-work-order-with-a-long-id',
      batchIds,
      dispatch: `DEPENDS: ${depends}\n## Files\n- \`src/a.ts\`\n`,
      notes: `TIER: 1\nOWNED: src/a.ts\nDEPENDS: ${depends}\n`,
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(result.warnings).toEqual(['measured-rule: id-length: a-work-order-with-a-long-id']);
  });

  it('asks no merged order for a dependency that is in the batch', async () => {
    const mergedUnitOrder = vi.fn(async () => ({ status: 'read' as const, order: '42' as string | null }));
    const { useCase } = setup({ commitRead: { ...commitRead(), mergedUnitOrder } });
    const result = await useCase.execute({
      ...request,
      batchIds: ['GH-1'],
      dispatch: 'DEPENDS: GH-1\n## Files\n- `src/a.ts`\n',
      notes: 'TIER: 1\nOWNED: src/a.ts\nDEPENDS: GH-1\n',
    });
    expect(result).toMatchObject({ outcome: 'ready', verdict: 'ready', reason: 'admitted' });
    expect(result.warnings).toBeUndefined();
    expect(mergedUnitOrder).not.toHaveBeenCalled();
  });
});
