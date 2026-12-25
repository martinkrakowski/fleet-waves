import { types } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { judgeDoneEvidence } from '../../../domain/done-evidence.js';
import { JudgeDoneEvidenceUseCase } from '../JudgeDoneEvidenceUseCase.use-case.js';
import type { JudgeDoneEvidenceDependencies } from '../JudgeDoneEvidenceUseCase.use-case.js';

vi.mock('../../../domain/done-evidence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../domain/done-evidence.js')>();
  return { ...actual, judgeDoneEvidence: vi.fn(actual.judgeDoneEvidence) };
});

beforeEach(() => {
  vi.mocked(judgeDoneEvidence).mockClear();
});

interface World {
  order: unknown;
  others: Record<string, unknown>;
  runs: unknown;
  listed: unknown;
  pullRequest: (number: number) => unknown;
  files: unknown;
}

const order = {
  id: 'wo-1',
  laneId: 'lane-demo',
  state: 'active',
  repository: 'owner/repo',
  ownedPaths: ['src/a'],
  createdAtIso: '2026-12-01T00:00:00Z',
};

const summary = (number: number, headRef = 'helper/demo') => ({ number, headRef });

const found = (number: number, headRef = 'helper/demo', mergedAtIso = '2026-12-02T00:00:00Z') => ({
  outcome: 'found',
  pullRequest: {
    number, headRef, mergedAtIso, state: 'merged', isCrossRepository: false, mergeCommitSha: 'b'.repeat(40), baseRef: 'main',
  },
});

const thrower = (): never => {
  throw new Error('port');
};

function setup(over: Partial<World> = {}) {
  const world: World = {
    order,
    others: {},
    runs: [],
    listed: { outcome: 'listed', pullRequests: [summary(7)] },
    pullRequest: (number) => found(number),
    files: { outcome: 'found', files: ['src/a/one.ts'] },
    ...over,
  };
  const value = (entry: unknown): unknown => (typeof entry === 'function' ? (entry as () => unknown)() : entry);
  const forge = {
    listMergedPullRequests: vi.fn(async () => value(world.listed)),
    readPullRequest: vi.fn(async (request: { ref: { number: number } }) => world.pullRequest(request.ref.number)),
    readPullRequestChangedFiles: vi.fn(async () => value(world.files)),
  };
  const save = vi.fn(thrower);
  const deps = {
    workOrderRepo: {
      findWorkOrderById: async (id: string) => value(id === 'wo-1' ? world.order : world.others[id] ?? null),
      saveWorkOrder: save,
    },
    laneRunRepo: { list: async () => value(world.runs), create: save, save },
    forgeRead: forge,
    isProxy: types.isProxy,
  } as unknown as JudgeDoneEvidenceDependencies;
  return { useCase: new JudgeDoneEvidenceUseCase(deps), deps, forge, save };
}

const run = (over: Partial<World> = {}) => setup(over).useCase.execute({ workOrderId: 'wo-1' });

const covered = { verdict: 'done-evidence', reason: 'covered' };
const unreadable = { verdict: 'unknown', reason: 'evidence-unreadable' };

async function expectUnreadable(over: Partial<World>): Promise<void> {
  expect(await run(over)).toEqual(unreadable);
  expect(judgeDoneEvidence).not.toHaveBeenCalled();
}

describe('JudgeDoneEvidenceUseCase', () => {
  it('a merged change that covers the owned paths is done', async () => {
    const { useCase, forge } = setup();
    expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual(covered);
    expect(judgeDoneEvidence).toHaveBeenCalledTimes(1);
    const repository = { owner: 'owner', repo: 'repo' };
    expect(forge.listMergedPullRequests).toHaveBeenCalledWith({ repository });
    expect(forge.readPullRequest).toHaveBeenCalledWith({ ref: { kind: 'number', number: 7 }, repository });
    expect(forge.readPullRequestChangedFiles).toHaveBeenCalledWith({ pullRequestNumber: 7, repository });
  });

  it('an unreadable forge list returns unknown', async () => {
    await expectUnreadable({ listed: { outcome: 'unavailable', reason: 'timed-out' } });
    await expectUnreadable({ listed: thrower });
    await expectUnreadable({ listed: { outcome: 'listed', pullRequests: Array.from({ length: 501 }, (_, i) => summary(i + 1)) } });
  });

  it('a port without the list or file read returns unknown', async () => {
    for (const method of ['listMergedPullRequests', 'readPullRequestChangedFiles'] as const) {
      const { useCase, deps } = setup();
      Reflect.deleteProperty(deps.forgeRead, method);
      expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual(unreadable);
    }
    expect(judgeDoneEvidence).not.toHaveBeenCalled();
  });

  it('an unreadable file list returns unknown', async () => {
    await expectUnreadable({ files: { outcome: 'unknown', reason: 'too-many-files' } });
    await expectUnreadable({ files: thrower });
    await expectUnreadable({ files: { outcome: 'found', files: new Array<string>(3001).fill('src/a/x') } });
  });

  it('an unreadable pull request returns unknown', async () => {
    await expectUnreadable({ pullRequest: () => ({ outcome: 'unavailable', reason: 'x' }) });
    await expectUnreadable({ pullRequest: thrower });
    await expectUnreadable({ pullRequest: () => found(99) });
  });

  it('a pull request that is not found is skipped', async () => {
    const result = await run({
      listed: { outcome: 'listed', pullRequests: [summary(7), summary(8)] },
      pullRequest: (number) => (number === 8 ? { outcome: 'not-found' } : found(number)),
    });
    expect(result).toEqual(covered);
  });

  it('an unreadable work order returns unknown', async () => {
    for (const bad of [thrower, null, 'text', { ...order, id: 'wo-2' }, { ...order, repository: 'nowhere' }]) {
      await expectUnreadable({ order: bad });
    }
  });

  it('an unreadable run list returns unknown', async () => {
    await expectUnreadable({ runs: thrower });
    await expectUnreadable({ runs: [{ workOrderId: 'wo-1', prNumber: '7' }] });
  });

  it('reads a number bound to the work order that the listing does not hold', async () => {
    const { useCase, forge } = setup({
      listed: { outcome: 'listed', pullRequests: [] },
      runs: [{ workOrderId: 'wo-1', prNumber: 900 }],
    });
    expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual(covered);
    expect(forge.readPullRequest.mock.calls.map(([request]) => request.ref.number)).toEqual([900]);
  });

  it('more numbers to read than the listing bound returns unknown', async () => {
    const runs = Array.from({ length: 501 }, (_, i) => ({ workOrderId: 'wo-1', prNumber: i + 1 }));
    await expectUnreadable({ runs });
  });

  it('reads only heads with the lane token or numbers bound to the work order', async () => {
    const { useCase, forge } = setup({
      listed: { outcome: 'listed', pullRequests: [summary(5, 'helper/other'), summary(6, 'helper/else')] },
      runs: [{ workOrderId: 'wo-1', prNumber: 6 }, { workOrderId: 'wo-1', prNumber: null }],
      pullRequest: (number) => found(number, 'helper/else'),
    });
    expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual(covered);
    expect(forge.readPullRequest.mock.calls.map(([request]) => request.ref.number)).toEqual([6]);
  });

  it("does not call a unit done on a sibling work order's merged pull request", async () => {
    const result = await run({ runs: [{ workOrderId: 'wo-2', prNumber: 7 }] });
    expect(result).toEqual({ verdict: 'needs-owner', reason: 'claimed-elsewhere' });
  });

  it.each<[string, unknown, unknown]>([
    ['the same repository', { repository: 'Owner/Repo' }, { verdict: 'needs-owner', reason: 'claimed-elsewhere' }],
    ['another repository', { repository: 'owner/other' }, covered],
    ['no readable repository', { repository: 'nowhere' }, { verdict: 'needs-owner', reason: 'claimed-elsewhere' }],
    ['an unreadable record', 'text', unreadable],
  ])('weighs a run of a work order with %s', async (_label, other, expected) => {
    expect(await run({ runs: [{ workOrderId: 'wo-2', prNumber: 7 }], others: { 'wo-2': other } })).toEqual(expected);
  });

  it.each<[string, Record<string, unknown>]>([
    ['is open', { state: 'open' }],
    ['comes from a fork', { isCrossRepository: true }],
    ['targets another base', { baseRef: 'staging' }],
    ['has no merge commit', { mergeCommitSha: null }],
  ])('does not read the files of a pull request that %s', async (_label, over) => {
    const { useCase, forge } = setup({
      pullRequest: (number) => ({ outcome: 'found', pullRequest: { ...found(number).pullRequest, ...over } }),
      files: thrower,
    });
    expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual({ verdict: 'ready', reason: 'not-done' });
    expect(forge.readPullRequestChangedFiles).not.toHaveBeenCalled();
  });

  it('an oversize port string returns unknown', async () => {
    const long = 'x'.repeat(4097);
    await expectUnreadable({ order: { ...order, laneId: long } });
    await expectUnreadable({ pullRequest: (number) => found(number, `demo/${long}`) });
  });

  it('an empty or absolute owned path returns unknown', async () => {
    await expectUnreadable({ order: { ...order, ownedPaths: [''] } });
    await expectUnreadable({ order: { ...order, ownedPaths: ['/src/a'] } });
  });

  it('a stored merged state without a confirming read is not done', async () => {
    const empty = { outcome: 'listed', pullRequests: [] };
    const expected = { verdict: 'needs-owner', reason: 'record-without-forge' };
    expect(await run({ order: { ...order, state: 'merged' }, listed: empty })).toEqual(expected);
    expect(await run({ order: { ...order, mergeEvidence: { pullRequestNumber: 1 } }, listed: empty })).toEqual(expected);
  });

  it('no merged change returns ready', async () => {
    const result = await run({ listed: { outcome: 'listed', pullRequests: [] } });
    expect(result).toEqual({ verdict: 'ready', reason: 'not-done' });
  });

  it("compares the base with the work order's own base branch", async () => {
    const result = await run({ order: { ...order, baseBranch: 'staging' } });
    expect(result).toEqual({ verdict: 'ready', reason: 'not-done' });
  });

  it('does not call an unbound merge from before registration done', async () => {
    const result = await run({ pullRequest: (number) => found(number, 'helper/demo', '2026-11-30T00:00:00Z') });
    expect(result).toEqual({ verdict: 'needs-owner', reason: 'merged-before-registration' });
  });

  it('an unreadable merge or registration time returns unknown', async () => {
    expect(await run({ pullRequest: (number) => found(number, 'helper/demo', 'soon') })).toEqual(unreadable);
    expect(await run({ order: { ...order, createdAtIso: 'then' } })).toEqual(unreadable);
  });

  it('the check writes nothing', async () => {
    const { useCase, save } = setup();
    expect(await useCase.execute({ workOrderId: 'wo-1' })).toEqual(covered);
    expect(save).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an extra key', { workOrderId: 'wo-1', extra: 1 }],
    ['a number id', { workOrderId: 1 }],
    ['an empty id', { workOrderId: '' }],
    ['a Proxy', new Proxy({ workOrderId: 'wo-1' }, {})],
  ])('refuses a request that is %s', async (_label, request) => {
    const { useCase } = setup();
    expect(await useCase.execute(request as { workOrderId: string })).toEqual({ verdict: 'unknown', reason: 'invalid-input' });
  });
});
