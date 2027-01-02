import { describe, expect, it } from 'vitest';
import {
  evaluateMergeRules,
  type MergeFactRuleName,
  type MergeRuleReads,
  type MergeRulesInput,
} from '../merge-rules.js';
import type {
  ListDocumentedPackagesResult,
  ReadCommitChangesResult,
  ReadPullRequestBodyResult,
  ReadRepositoryVisibilityResult,
} from '../../../ports/out/ForgeReadPort.out-port.js';
import type { LandPullRequestMetaResult } from '../../../ports/out/LandPullRequestMetaPort.out-port.js';
import type { MergeBranchHeadResult } from '../../../ports/out/MergeForgeActionPort.out-port.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';

const HEAD = 'b'.repeat(40);
const BASE = 'a'.repeat(40);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';
const LATE = '2026-12-12T11:00:00.000Z';
const REPO = { owner: 'o', repo: 'r' };
const PULL_REQUEST = 7;
const CHANGES_CALL = `changes:${BASE}>${HEAD}`;
const PACKAGES_CALL = `packages:${BASE}`;

function makeEntry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: 1,
    entryId: 'e1',
    repository: REPO,
    repoDigest: 'd',
    pullRequest: PULL_REQUEST,
    headOid: HEAD,
    state: 'queued',
    reason: null,
    attempt: 0,
    notBeforeIso: null,
    enqueuedAtIso: NOW,
    enqueuedBy: 'update',
    supersedes: null,
    runId: null,
    attemptId: null,
    workOrderId: null,
    tier: 2,
    verifiedHeadOid: null,
    verifiedBy: null,
    policyRevision: null,
    premergeReceiptHeadOid: null,
    veto: null,
    mergeCommitOid: null,
    mergedAtIso: null,
    revision: 1,
    ...overrides,
  };
}

const META: LandPullRequestMetaResult = { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } };
const VISIBILITY: ReadRepositoryVisibilityResult = { outcome: 'found', visibility: 'public' };
const BODY: ReadPullRequestBodyResult = { outcome: 'found', body: 'A description line' };
const BASE_HEAD: MergeBranchHeadResult = { outcome: 'found', headSha: BASE };
const CHANGES: ReadCommitChangesResult = { outcome: 'found', mergeBaseSha: BASE, files: [], listMayBeCut: false };
const PACKAGES: ListDocumentedPackagesResult = { outcome: 'found', packages: [] };
const PHRASES: readonly string[] = ['forbidden-phrase'];

const arrayLikeLabels = { 0: 'x', length: 9 };
const polluted: Record<string, unknown> = { outcome: 'found', meta: { labels: [], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } };
Object.defineProperty(polluted, '__proto__', { value: 1, enumerable: true });

interface RigOptions {
  readonly overrides?: Record<string, unknown>;
  readonly rules?: readonly MergeFactRuleName[];
  readonly entry?: Partial<MergeQueueEntryRecord>;
  readonly nowIso?: () => string;
}

function makeRig(options: RigOptions = {}) {
  const calls: string[] = [];
  const overrides = options.overrides ?? {};
  const happy: Record<string, unknown> = { meta: META, visibility: VISIBILITY, body: BODY, baseHead: BASE_HEAD, changes: CHANGES, packages: PACKAGES, phrases: PHRASES };
  const answer = (key: string) => (key in overrides ? overrides[key] : happy[key]);
  const ask = (key: string, token: string): Promise<unknown> => {
    calls.push(token);
    const value = answer(key);
    if (value === 'reject') {
      return Promise.reject(new Error('reject'));
    }
    return Promise.resolve(value);
  };
  const reads: MergeRuleReads = {
    forge: {
      readRepositoryVisibility: (_request) => ask('visibility', 'visibility') as Promise<ReadRepositoryVisibilityResult>,
      readPullRequestBody: (request) => ask('body', `body:${request.pullRequestNumber}`) as Promise<ReadPullRequestBodyResult>,
      readCommitChanges: (request) => ask('changes', `changes:${request.fromSha}>${request.toSha}`) as Promise<ReadCommitChangesResult>,
      listDocumentedPackages: (request) => ask('packages', `packages:${request.atSha}`) as Promise<ListDocumentedPackagesResult>,
    },
    pullRequestMeta: (_repository, pullRequest) => ask('meta', `meta:${pullRequest}`) as Promise<LandPullRequestMetaResult>,
    branchHead: (request) => ask('baseHead', `base:${request.branchName}`) as Promise<MergeBranchHeadResult>,
    phrases: () => ask('phrases', 'phrases') as Promise<readonly string[] | null>,
  };
  const input: MergeRulesInput = {
    entry: makeEntry(options.entry),
    repository: REPO,
    rules: options.rules ?? ['identity', 'description', 'docs'],
    deadlineIso: DEADLINE,
  };
  const nowIso = options.nowIso ?? (() => NOW);
  return { calls, reads, input, run: () => evaluateMergeRules(reads, input, nowIso) };
}

describe('evaluateMergeRules', () => {
  it('gives each asked rule its verdict in a fixed order', async () => {
    const rig = makeRig({
      overrides: {
        meta: { outcome: 'found', meta: { labels: ['tier:1'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } },
        body: { outcome: 'found', body: '' },
      },
      rules: ['docs', 'description', 'identity'],
    });
    expect(await rig.run()).toEqual([
      { rule: 'identity', verdict: 'refuse', reason: 'tier-mismatch' },
      { rule: 'description', verdict: 'hold', reason: 'description-unreadable' },
      { rule: 'docs', verdict: 'pass' },
    ]);
  });

  it('reads only what the asked rules need', async () => {
    const identity = makeRig({ rules: ['identity'] });
    await identity.run();
    expect(identity.calls).toEqual(['meta:7']);
    const none = makeRig({ rules: [] });
    await none.run();
    expect(none.calls).toEqual([]);
    const description = makeRig({ rules: ['description'] });
    await description.run();
    expect(description.calls).toEqual(['visibility', 'body:7', 'phrases']);
    const docs = makeRig({ rules: ['docs'] });
    await docs.run();
    expect(docs.calls).toEqual(['base:main', CHANGES_CALL, PACKAGES_CALL, 'body:7']);
    const chain = makeRig({ rules: ['docs'], entry: { baseBranch: 'chain/x' } });
    await chain.run();
    expect(chain.calls).toEqual(['base:chain/x', CHANGES_CALL, PACKAGES_CALL, 'body:7']);
  });

  it('reads each fact once for all rules', async () => {
    const rig = makeRig();
    await rig.run();
    expect(rig.calls).toEqual(['meta:7', 'visibility', 'body:7', 'phrases', 'base:main', CHANGES_CALL, PACKAGES_CALL]);
    const rig2 = makeRig({ overrides: { body: { outcome: 'unavailable', reason: 'unreadable' } } });
    expect(await rig2.run()).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'open', reason: 'fact-unread' },
      { rule: 'docs', verdict: 'open', reason: 'fact-unread' },
    ]);
    expect(rig2.calls).toEqual(['meta:7', 'visibility', 'body:7', 'base:main', CHANGES_CALL, PACKAGES_CALL]);
  });

  it('tells a hold from an open answer', async () => {
    const empty = makeRig({ overrides: { body: { outcome: 'found', body: '' } }, rules: ['description'] });
    expect(await empty.run()).toEqual([{ rule: 'description', verdict: 'hold', reason: 'description-unreadable' }]);
    const cut = makeRig({ overrides: { changes: { outcome: 'found', mergeBaseSha: BASE, files: [], listMayBeCut: true } }, rules: ['docs'] });
    expect(await cut.run()).toEqual([{ rule: 'docs', verdict: 'hold', reason: 'files-may-be-cut' }]);
    const cutLine = makeRig({
      overrides: { changes: { outcome: 'found', mergeBaseSha: BASE, files: [], listMayBeCut: true }, body: { outcome: 'found', body: 'docs: unchanged because a b c' } },
      rules: ['docs'],
    });
    expect(await cutLine.run()).toEqual([{ rule: 'docs', verdict: 'hold', reason: 'files-may-be-cut' }]);
    const noPhrases = makeRig({ overrides: { phrases: null }, rules: ['description'] });
    expect(await noPhrases.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'phrases-unusable' }]);
    const emptyPhrases = makeRig({ overrides: { phrases: [] }, rules: ['description'] });
    expect(await emptyPhrases.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'phrases-unusable' }]);
    const capitalPhrases = makeRig({ overrides: { phrases: ['Bug'] }, rules: ['description'] });
    expect(await capitalPhrases.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'phrases-unusable' }]);
    const noBase = makeRig({ overrides: { baseHead: { outcome: 'not-found' } }, rules: ['docs'] });
    expect(await noBase.run()).toEqual([{ rule: 'docs', verdict: 'open', reason: 'fact-unread' }]);
    const noMeta = makeRig({ overrides: { meta: { outcome: 'not-found' } }, rules: ['identity'] });
    expect(await noMeta.run()).toEqual([{ rule: 'identity', verdict: 'open', reason: 'fact-unread' }]);
  });

  it('counts the old name of a renamed file for the docs rule', async () => {
    const rig = makeRig({
      overrides: {
        changes: {
          outcome: 'found',
          mergeBaseSha: BASE,
          files: [{ path: 'packages/foo/src/new.ts', status: 'renamed', previousPath: 'packages/foo/README.md' }],
          listMayBeCut: false,
        },
        packages: { outcome: 'found', packages: ['packages/foo'] },
      },
    });
    expect(await rig.run()).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'pass' },
      { rule: 'docs', verdict: 'pass' },
    ]);
  });

  it.each(['copied', 'added', 'modified', 'changed'])('does not count the old path of a file that is %s', async (status) => {
    const run = (first: string) => makeRig({
      overrides: {
        changes: {
          outcome: 'found',
          mergeBaseSha: BASE,
          files: [
            { path: 'x.md', status: first, previousPath: 'packages/foo/README.md' },
            { path: 'packages/foo/src/a.ts', status: 'modified', previousPath: null },
          ],
          listMayBeCut: false,
        },
        packages: { outcome: 'found', packages: ['packages/foo'] },
      },
      rules: ['docs'],
    }).run();
    expect(await run(status)).toEqual([{ rule: 'docs', verdict: 'refuse', reason: 'docs-not-updated' }]);
    expect(await run('renamed')).toEqual([{ rule: 'docs', verdict: 'pass' }]);
  });

  it('counts the own path of a removed file for the docs rule', async () => {
    const run = (path: string) => makeRig({
      overrides: {
        changes: {
          outcome: 'found',
          mergeBaseSha: BASE,
          files: [
            { path, status: 'removed', previousPath: null },
            { path: 'packages/foo/src/a.ts', status: 'modified', previousPath: null },
          ],
          listMayBeCut: false,
        },
        packages: { outcome: 'found', packages: ['packages/foo'] },
      },
      rules: ['docs'],
    }).run();
    expect(await run('packages/foo/README.md')).toEqual([{ rule: 'docs', verdict: 'pass' }]);
    expect(await run('packages/foo/src/b.ts')).toEqual([{ rule: 'docs', verdict: 'refuse', reason: 'docs-not-updated' }]);
  });

  it.each<[string, string, readonly string[], object]>([
    ['a listed phrase', 'One\nA Forbidden-Phrase here', PHRASES, { verdict: 'refuse', reason: 'phrase-found' }],
    ['a listed phrase inside a longer word', 'An unforbidden-phrase here', PHRASES, { verdict: 'pass' }],
    ['a phrase of 80 characters', 'x'.repeat(80), ['x'.repeat(80)], { verdict: 'refuse', reason: 'phrase-found' }],
    ['a phrase of 81 characters', 'x'.repeat(81), ['x'.repeat(81)], { verdict: 'open', reason: 'phrases-unusable' }],
    ['the last of 200 phrases', 'has p199 in it', Array.from({ length: 200 }, (_, index) => `p${index}`), { verdict: 'refuse', reason: 'phrase-found' }],
    ['the last of 201 phrases', 'has p200 in it', Array.from({ length: 201 }, (_, index) => `p${index}`), { verdict: 'open', reason: 'phrases-unusable' }],
  ])('judges a description with %s', async (_name, body, phrases, answer) => {
    const rig = makeRig({ overrides: { body: { outcome: 'found', body }, phrases }, rules: ['description'] });
    expect(await rig.run()).toEqual([{ rule: 'description', ...answer }]);
  });

  it('enumerates no phrase list of more than 1000', async () => {
    const enumerated = async (length: number) => {
      let count = 0;
      const phrases = new Proxy(Array.from({ length }, () => 'forbidden-phrase'), {
        ownKeys(target) {
          count += 1;
          return Reflect.ownKeys(target);
        },
      });
      const rig = makeRig({ overrides: { phrases }, rules: ['description'] });
      expect(await rig.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'phrases-unusable' }]);
      return count;
    };
    expect(await enumerated(1000)).toBe(1);
    expect(await enumerated(1001)).toBe(0);
  });

  it('asks for no phrases on a private repository', async () => {
    const rig = makeRig({ overrides: { visibility: { outcome: 'found', visibility: 'private' }, body: null, phrases: 'not-read' }, rules: ['description'] });
    expect(await rig.run()).toEqual([{ rule: 'description', verdict: 'pass' }]);
    expect(rig.calls).toEqual(['visibility']);
  });

  it('answers open for a malformed answer', async () => {
    const openFor = (rule: MergeFactRuleName) => [{ rule, verdict: 'open', reason: 'fact-unread' }];
    const hole = Array(1) as unknown[];
    let getterReadCount = 0;
    const getterRecord: { readonly labels: unknown } = {
      get labels() {
        getterReadCount += 1;
        throw new Error('boom');
      },
    };
    const throwingProxy = new Proxy(
      { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } },
      {
        ownKeys() {
          throw new Error('boom');
        },
      },
    );
    const overCapLabels = Array.from({ length: 65 }, () => 'tier:2');
    const enormousLengthLabels = { 0: 'tier:2', length: Number.MAX_SAFE_INTEGER };
    const overCapPackages = Array.from({ length: 5001 }, (_, index) => `packages/p${String(index)}`);
    const enormousLengthPackages = { 0: 'packages/foo', length: Number.MAX_SAFE_INTEGER };
    const constructorAnswer = { outcome: 'found', constructor: 1, meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } };
    const prototypeAnswer = { outcome: 'found', prototype: 1, meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } };
    const constructorMeta = { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false, constructor: 1 } };
    const prototypeMeta = { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false, prototype: 1 } };
    const extraKeyMeta = { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false, listMayBeCut: false } };
    const cases: Array<[Record<string, unknown>, readonly MergeFactRuleName[], unknown]> = [
      [{ meta: null }, ['identity'], openFor('identity')],
      [{ meta: undefined }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: 5, isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: hole, isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: [], isDraft: 'yes', headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: getterRecord } }, ['identity'], openFor('identity')],
      [{ meta: throwingProxy }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: arrayLikeLabels, isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: enormousLengthLabels, isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: overCapLabels, isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } } }, ['identity'], openFor('identity')],
      [{ meta: polluted }, ['identity'], openFor('identity')],
      [{ meta: constructorAnswer }, ['identity'], openFor('identity')],
      [{ meta: prototypeAnswer }, ['identity'], openFor('identity')],
      [{ meta: constructorMeta }, ['identity'], openFor('identity')],
      [{ meta: prototypeMeta }, ['identity'], openFor('identity')],
      [{ meta: extraKeyMeta }, ['identity'], openFor('identity')],
      [{ meta: { outcome: 'found', meta: { labels: ['tier:2'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false }, truncated: true } }, ['identity'], openFor('identity')],
      [{ body: null }, ['description'], openFor('description')],
      [{ body: undefined }, ['description'], openFor('description')],
      [{ body: { outcome: 'found', body: 5 } }, ['description'], openFor('description')],
      [{ body: { outcome: 'found', body: 'A description line', listMayBeCut: true } }, ['description'], openFor('description')],
      [{ visibility: { outcome: 'found', visibility: 'public', truncated: true } }, ['description'], openFor('description')],
      [{ baseHead: { outcome: 'found', headSha: BASE, truncated: true } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: 5, listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: hole, listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [], listMayBeCut: false, truncated: true } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages/foo/src/a.ts', status: 'added', previousPath: null, truncated: true }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages/../packages/bar/src/a.ts', status: 'added', previousPath: null }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages/foo/src/a.ts', status: 'renamed', previousPath: 'packages/../packages/bar/README.md' }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: '/packages/bar/src/a.ts', status: 'added', previousPath: null }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages//bar/src/a.ts', status: 'added', previousPath: null }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages\\bar\\src\\a.ts', status: 'added', previousPath: null }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages/bar/src/a\0.ts', status: 'added', previousPath: null }], listMayBeCut: false } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: 5 } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: hole } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: overCapPackages } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: enormousLengthPackages } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: [], truncated: true } }, ['docs'], openFor('docs')],
      [{ packages: { outcome: 'found', packages: ['packages/..'] } }, ['docs'], openFor('docs')],
    ];
    for (const [overrides, rules, expected] of cases) {
      const rig = makeRig({ overrides, rules });
      expect(await rig.run()).toEqual(expected);
    }
    expect(getterReadCount).toBe(0);
    const rig = makeRig({ overrides: { meta: new Proxy(META, {}) }, rules: ['identity'] });
    expect(await rig.run()).toEqual([{ rule: 'identity', verdict: 'pass' }]);
  });

  it('answers open for a missing read', async () => {
    const body = makeRig({ rules: ['description'] });
    delete body.reads.forge.readPullRequestBody;
    expect(await body.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'fact-unread' }]);
    const visibility = makeRig({ rules: ['description'] });
    delete visibility.reads.forge.readRepositoryVisibility;
    expect(await visibility.run()).toEqual([{ rule: 'description', verdict: 'open', reason: 'fact-unread' }]);
    const changes = makeRig({ rules: ['docs'] });
    delete changes.reads.forge.readCommitChanges;
    expect(await changes.run()).toEqual([{ rule: 'docs', verdict: 'open', reason: 'fact-unread' }]);
    const packages = makeRig({ rules: ['docs'] });
    delete packages.reads.forge.listDocumentedPackages;
    expect(await packages.run()).toEqual([{ rule: 'docs', verdict: 'open', reason: 'fact-unread' }]);
  });

  it('leaves a rule open when the time is used up', async () => {
    let calls = 0;
    const rig = makeRig({
      nowIso: () => {
        calls += 1;
        return calls === 1 ? NOW : LATE;
      },
    });
    expect(await rig.run()).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'open', reason: 'budget-spent' },
      { rule: 'docs', verdict: 'open', reason: 'budget-spent' },
    ]);
  });

  it('an unread fact opens only the rules that need it', async () => {
    const noMeta = makeRig({ overrides: { meta: { outcome: 'not-found' } } });
    expect(await noMeta.run()).toEqual([
      { rule: 'identity', verdict: 'open', reason: 'fact-unread' },
      { rule: 'description', verdict: 'pass' },
      { rule: 'docs', verdict: 'pass' },
    ]);
    const noBody = makeRig({ overrides: { body: { outcome: 'unavailable', reason: 'unreadable' } } });
    expect(await noBody.run()).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'open', reason: 'fact-unread' },
      { rule: 'docs', verdict: 'open', reason: 'fact-unread' },
    ]);
    const rejectBody = makeRig({ overrides: { body: 'reject' } });
    expect(await rejectBody.run()).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'open', reason: 'fact-unread' },
      { rule: 'docs', verdict: 'open', reason: 'fact-unread' },
    ]);
  });

  it('gives no text of the pull request in an answer', async () => {
    const rig = makeRig({
      overrides: {
        meta: { outcome: 'found', meta: { labels: ['tier:2', 'lab-MARK'], isDraft: false, headBranch: 'h', baseBranch: 'main', isForkPullRequest: false } },
        body: { outcome: 'found', body: 'desc MARK' },
        changes: { outcome: 'found', mergeBaseSha: BASE, files: [{ path: 'packages/p/src/MARK.ts', status: 'added', previousPath: null }], listMayBeCut: false },
        packages: { outcome: 'found', packages: ['packages/p'] },
      },
    });
    const result = await rig.run();
    expect(result).toEqual([
      { rule: 'identity', verdict: 'pass' },
      { rule: 'description', verdict: 'pass' },
      { rule: 'docs', verdict: 'refuse', reason: 'docs-not-updated' },
    ]);
    expect(JSON.stringify(result)).not.toContain('MARK');
  });

  it('refuses to judge a docs-sensitive change hidden behind a traversal path', async () => {
    const traversal = makeRig({
      overrides: {
        changes: {
          outcome: 'found',
          mergeBaseSha: BASE,
          files: [{ path: 'packages/../packages/bar/src/a.ts', status: 'added', previousPath: null }],
          listMayBeCut: false,
        },
        packages: { outcome: 'found', packages: ['packages/bar'] },
      },
      rules: ['docs'],
    });
    expect(await traversal.run()).toEqual([{ rule: 'docs', verdict: 'open', reason: 'fact-unread' }]);

    const safe = makeRig({
      overrides: {
        changes: {
          outcome: 'found',
          mergeBaseSha: BASE,
          files: [{ path: 'packages/bar/src/a.ts', status: 'added', previousPath: null }],
          listMayBeCut: false,
        },
        packages: { outcome: 'found', packages: ['packages/bar'] },
      },
      rules: ['docs'],
    });
    expect(await safe.run()).toEqual([{ rule: 'docs', verdict: 'refuse', reason: 'docs-not-updated' }]);
  });

  it('holds at the full changed-file cap even when listMayBeCut is false', async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({
      path: `packages/other/src/f${String(index)}.ts`,
      status: 'added',
      previousPath: null,
    }));
    const capped = makeRig({
      overrides: {
        changes: { outcome: 'found', mergeBaseSha: BASE, files, listMayBeCut: false },
        packages: { outcome: 'found', packages: ['packages/bar'] },
      },
      rules: ['docs'],
    });
    expect(await capped.run()).toEqual([{ rule: 'docs', verdict: 'hold', reason: 'files-may-be-cut' }]);
    expect(capped.calls).toEqual(['base:main', CHANGES_CALL]);

    const cappedWithLine = makeRig({
      overrides: {
        changes: { outcome: 'found', mergeBaseSha: BASE, files, listMayBeCut: false },
        body: { outcome: 'found', body: 'docs: unchanged because a b c' },
      },
      rules: ['docs'],
    });
    expect(await cappedWithLine.run()).toEqual([{ rule: 'docs', verdict: 'hold', reason: 'files-may-be-cut' }]);

    const belowCap = makeRig({
      overrides: {
        changes: { outcome: 'found', mergeBaseSha: BASE, files: files.slice(0, 299), listMayBeCut: false },
        packages: { outcome: 'found', packages: ['packages/bar'] },
      },
      rules: ['docs'],
    });
    expect(await belowCap.run()).toEqual([{ rule: 'docs', verdict: 'pass' }]);
    expect(belowCap.calls).toEqual(['base:main', CHANGES_CALL, PACKAGES_CALL, 'body:7']);
  });
});
