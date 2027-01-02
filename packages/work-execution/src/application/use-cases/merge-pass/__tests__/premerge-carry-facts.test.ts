import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { LandAdoptionRecord } from '../../../../domain/land-adoption.js';
import { MERGE_QUEUE_ENTRY_VERSION } from '../../../../domain/merge-queue-records.js';
import type { MergeQueueEntryRecord } from '../../../../domain/merge-queue-records.js';
import type { LandAdoptionReadResult } from '../../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type {
  ReceiptCarryEvidenceRequest,
  ReceiptCarryEvidenceResult,
} from '../../../ports/out/ReceiptCarryEvidencePort.out-port.js';
import { gatherAdoptedPremergeCarry, type AdoptedCarryDependencies } from '../premerge-carry-facts.js';
import { ForgeEvidenceAdapter, InspectHeadCiStateUseCase } from '@fleet/evidence-and-acceptance';
import { CiStateAdapter } from '../../../../infrastructure/adapters/CiStateAdapter.adapter.js';
import { CiFailureDetailsAdapter } from '../../../../infrastructure/adapters/CiFailureDetailsAdapter.adapter.js';

const REVIEWED = '1'.repeat(40);
const H1 = '2'.repeat(40);
const H2 = '3'.repeat(40);
const H3 = '4'.repeat(40);
const H4 = '5'.repeat(40);
const MAIN_PARENT = '9'.repeat(40);
const TREE = '7'.repeat(40);
const KEY_DIGEST = 'b'.repeat(64);
const NOW = '2026-12-12T10:00:00.000Z';
const DEADLINE = '2026-12-12T10:10:00.000Z';
const PATHS = ['src/a.ts'];

function adoption(overrides: Record<string, unknown> = {}): LandAdoptionRecord {
  return {
    schemaVersion: 1, repositoryDigest: KEY_DIGEST, pullRequest: 12, baseBranch: 'main', tier: 2,
    reviewedHeadOid: REVIEWED, receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x',
    reviewedPaths: PATHS, ownerOk: [], adopter: 'orchestrator', adoptedAtIso: '2026-12-12T09:00:00.000Z', status: 'adopted',
    ...overrides,
  } as unknown as LandAdoptionRecord;
}

function entry(overrides: Partial<MergeQueueEntryRecord> = {}): MergeQueueEntryRecord {
  return {
    version: MERGE_QUEUE_ENTRY_VERSION, entryId: '01JB0000000000000000000001', repository: { owner: 'o', repo: 'r' },
    repoDigest: '0123456789ab', pullRequest: 12, headOid: H1, state: 'queued', reason: null, attempt: 0, notBeforeIso: null,
    enqueuedAtIso: NOW, enqueuedBy: 'update', supersedes: null, runId: null, attemptId: null, workOrderId: null, tier: 2,
    verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
    mergeCommitOid: null, mergedAtIso: null, revision: 1, ...overrides,
  } as MergeQueueEntryRecord;
}

type Evidence = Extract<ReceiptCarryEvidenceResult, { ok: true }>;

/** A clean base merge: parents [from, mainParent], tree equal, paths equal to the reviewed paths. */
function clean(from: string, overrides: Partial<Evidence> = {}): Evidence {
  return {
    ok: true, newHeadParents: [from, MAIN_PARENT], secondParentOnBase: true, mainRangeBaseSha: MAIN_PARENT,
    automaticMergeTreeSha: TREE, newHeadTreeSha: TREE, prChangedPaths: PATHS, ...overrides,
  };
}

interface Rig {
  readonly deps: AdoptedCarryDependencies;
  readonly evidenceCalls: ReceiptCarryEvidenceRequest[];
  readonly ciCalls: string[];
  repositoryCalls: number;
}

/** `answers` maps `<reviewed>><new>` (or `*><new>` for any reviewed) to an evidence answer. */
function rig(options: {
  readonly stored?: LandAdoptionReadResult;
  readonly answers?: Record<string, ReceiptCarryEvidenceResult | 'throw'>;
  readonly ci?: 'passed' | 'failed' | 'pending' | 'unknown' | 'throw';
  readonly omit?: ReadonlyArray<'repo' | 'evidence' | 'digest'>;
} = {}): Rig {
  const evidenceCalls: ReceiptCarryEvidenceRequest[] = [];
  const ciCalls: string[] = [];
  const state: Rig = {
    evidenceCalls, ciCalls, repositoryCalls: 0,
    deps: {
      isProxy: types.isProxy,
      nowIso: () => NOW,
      landAdoptionRepository: options.omit?.includes('repo') ? undefined : {
        async read() {
          state.repositoryCalls += 1;
          return options.stored ?? { status: 'ok', record: adoption() };
        },
      },
      receiptCarryEvidence: options.omit?.includes('evidence') ? undefined : {
        async readCarryEvidence(request) {
          evidenceCalls.push(request);
          const answer = options.answers?.[`${request.reviewedHeadSha}>${request.newHeadSha}`] ?? options.answers?.[`*>${request.newHeadSha}`];
          if (answer === 'throw') {
            throw new Error('mirror exploded');
          }
          return answer ?? { ok: false, reason: 'refused', code: 'no-mirror' };
        },
      },
      ciState: {
        async readHeadCiState(request) {
          ciCalls.push(request.headSha);
          if (options.ci === 'throw') {
            throw new Error('ci exploded');
          }
          return { headSha: request.headSha, state: options.ci ?? 'passed', reason: 'read' };
        },
      },
      adoptionRepositoryDigest: options.omit?.includes('digest') ? undefined : () => KEY_DIGEST,
    },
  };
  return state;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    entry: entry(), repository: { owner: 'o', repo: 'r' }, mirrorDigest: '0123456789ab',
    landAdoption: 'shadow' as const, deadlineIso: DEADLINE, ...overrides,
  };
}

const ONE_LINK = { [`${REVIEWED}>${H1}`]: clean(REVIEWED) };

describe('gatherAdoptedPremergeCarry', () => {
  it('is unknown with no port call for a conducted entry', async () => {
    const r = rig({ answers: ONE_LINK });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ runId: 'run-01JB0000000000000000000000' }) }));
    expect(out.fact).toEqual({ status: 'unknown' });
    expect(r.repositoryCalls + r.evidenceCalls.length + r.ciCalls.length).toBe(0);
  });

  it('is unknown with no port call when landAdoption is off or absent', async () => {
    for (const mode of ['off', undefined]) {
      const r = rig({ answers: ONE_LINK });
      const out = await gatherAdoptedPremergeCarry(r.deps, request({ landAdoption: mode }));
      expect(out.fact).toEqual({ status: 'unknown' });
      expect(r.repositoryCalls + r.evidenceCalls.length + r.ciCalls.length).toBe(0);
    }
  });

  it('is unknown when an unadopted entry (runId null, no record) is imported', async () => {
    for (const stored of [{ status: 'missing' }, { status: 'unreadable' }, { status: 'unknown-version' }] as const) {
      const r = rig({ stored, answers: ONE_LINK });
      const out = await gatherAdoptedPremergeCarry(r.deps, request());
      expect(out.fact).toEqual({ status: 'unknown' });
      expect(out.adopted).toBe(false);
      expect(r.evidenceCalls.length).toBe(0);
    }
  });

  it('is unknown when a port is unbound', async () => {
    for (const omit of ['repo', 'evidence', 'digest'] as const) {
      const out = await gatherAdoptedPremergeCarry(rig({ omit: [omit], answers: ONE_LINK }).deps, request());
      expect(out.fact).toEqual({ status: 'unknown' });
    }
  });

  it('is unknown when the stored record is hostile or for another pull request', async () => {
    const hostile = rig({ stored: { status: 'ok', record: { ...adoption(), extra: 1 } as unknown as LandAdoptionRecord } });
    expect((await gatherAdoptedPremergeCarry(hostile.deps, request())).fact.status).toBe('unknown');
    const other = rig({ stored: { status: 'ok', record: adoption({ pullRequest: 99 }) } });
    expect((await gatherAdoptedPremergeCarry(other.deps, request())).fact.status).toBe('unknown');
    expect(other.evidenceCalls.length).toBe(0);
  });

  it('is ineligible for a review-stale record and unknown for another base or a missing receipt', async () => {
    const stale = adoption({ status: 'review-stale', reReviewKind: 'fable-pass' });
    const out = await gatherAdoptedPremergeCarry(rig({ stored: { status: 'ok', record: stale } }).deps, request());
    expect(out).toMatchObject({ fact: { status: 'ineligible' }, reason: 'review-stale', adopted: true });
    const base = rig({ stored: { status: 'ok', record: adoption({ baseBranch: 'chain/x' }) } });
    expect((await gatherAdoptedPremergeCarry(base.deps, request())).fact.status).toBe('unknown');
    const noReceipt = adoption({ tier: 1, receiptDigest: null, receiptKind: null, receiptModelFamily: null });
    const none = rig({ stored: { status: 'ok', record: noReceipt } });
    expect((await gatherAdoptedPremergeCarry(none.deps, request())).fact.status).toBe('unknown');
  });

  it('is eligible with no evidence read when the head is the reviewed head', async () => {
    const r = rig();
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: REVIEWED }) }));
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.reason).toBe('head-unchanged');
    expect(r.evidenceCalls.length).toBe(0);
  });

  it('is eligible for one clean base merge, with CI read at the final head only', async () => {
    const r = rig({ answers: ONE_LINK });
    const out = await gatherAdoptedPremergeCarry(r.deps, request());
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.chainHeads).toEqual([REVIEWED, H1]);
    expect(r.ciCalls).toEqual([H1]);
  });

  it('is eligible for a three-link chain, reads CI only at the final head, and stays within five evidence reads', async () => {
    const answers = {
      [`${REVIEWED}>${H3}`]: clean(H2),
      [`*>${H3}`]: clean(H2),
      [`*>${H2}`]: clean(H1),
      [`${REVIEWED}>${H1}`]: clean(REVIEWED),
    };
    const r = rig({ answers });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: H3 }) }));
    expect(out.fact).toEqual({ status: 'eligible', receiptHeadOid: REVIEWED });
    expect(out.carry?.chainHeads).toEqual([REVIEWED, H1, H2, H3]);
    expect(r.ciCalls).toEqual([H3]);
    expect(r.evidenceCalls.length).toBeLessThanOrEqual(5);
  });

  it('is ineligible for a chain of four links', async () => {
    const answers = { [`*>${H4}`]: clean(H3), [`*>${H3}`]: clean(H2), [`*>${H2}`]: clean(H1) };
    const r = rig({ answers });
    const out = await gatherAdoptedPremergeCarry(r.deps, request({ entry: entry({ headOid: H4 }) }));
    expect(out).toMatchObject({ fact: { status: 'ineligible' }, reason: 'chain-too-long' });
    expect(r.ciCalls.length).toBe(0);
  });

  it.each([
    ['not-a-merge-commit', clean(REVIEWED, { newHeadParents: [REVIEWED] }), 'ineligible'],
    ['second-parent-not-on-base', clean(REVIEWED, { secondParentOnBase: false }), 'unknown'],
    ['conflict-resolved', clean(REVIEWED, { newHeadTreeSha: '8'.repeat(40) }), 'ineligible'],
    ['lane-authored-change', clean(REVIEWED, { prChangedPaths: ['src/a.ts', 'src/b.ts'] }), 'ineligible'],
    ['too-many-paths', clean(REVIEWED, { prChangedPaths: Array.from({ length: 5001 }, (_, i) => `f${i}`) }), 'ineligible'],
    ['unknown-evidence', clean(REVIEWED, { secondParentOnBase: null }), 'unknown'],
    ['unknown-evidence', clean(REVIEWED, { automaticMergeTreeSha: null }), 'unknown'],
    ['unknown-evidence', clean(REVIEWED, { prChangedPaths: null }), 'unknown'],
  ] as const)('maps the %s refusal to %s', async (reason, evidence, kind) => {
    const out = await gatherAdoptedPremergeCarry(rig({ answers: { [`${REVIEWED}>${H1}`]: evidence } }).deps, request());
    expect(out.reason).toBe(reason);
    expect(out.fact.status).toBe(kind);
  });

  it('passes through only the four known port refusal codes: a missing, non-string or unlisted code is an unreadable answer (unknown)', async () => {
    for (const bad of [undefined, 7, null, {}, 'surprise', 'conflict-resolved', 'ci-red', 'not-a-merge-commit']) {
      const answers = { [`*>${H1}`]: { ok: false, reason: 'refused', code: bad } as unknown as ReceiptCarryEvidenceResult };
      const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'evidence-error' });
    }
    const missing = { [`*>${H1}`]: { ok: false, reason: 'refused' } as unknown as ReceiptCarryEvidenceResult };
    expect((await gatherAdoptedPremergeCarry(rig({ answers: missing }).deps, request())).fact.status).toBe('unknown');
  });

  it('keeps a first parent that is not the reviewed head as ineligible once the walk ends', async () => {
    const answers = { [`*>${H1}`]: clean(H2), [`*>${H2}`]: clean(H2) };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
    expect(out.fact.status).toBe('ineligible');
  });

  it('maps port refusals, a throwing port and unreadable parents to unknown', async () => {
    for (const code of ['bad-digest', 'bad-sha', 'bad-base', 'no-mirror'] as const) {
      const answers = { [`*>${H1}`]: { ok: false, reason: 'refused', code } as const };
      const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: code });
    }
    expect((await gatherAdoptedPremergeCarry(rig({ answers: { [`*>${H1}`]: 'throw' } }).deps, request())).fact.status).toBe('unknown');
    const nullParents = { [`*>${H1}`]: clean(REVIEWED, { newHeadParents: null }) };
    expect((await gatherAdoptedPremergeCarry(rig({ answers: nullParents }).deps, request())).fact.status).toBe('unknown');
  });

  it('treats a base ref that lacks the second parent as unknown, never a definitive refusal, at any link', async () => {
    const answers = {
      [`*>${H2}`]: clean(H1),
      [`*>${H1}`]: clean(REVIEWED, { secondParentOnBase: false }),
    };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request({ entry: entry({ headOid: H2 }) }));
    expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'second-parent-not-on-base' });
  });

  it('never carries from a stale mirror that cannot say whether the second parent is on the base', async () => {
    const answers = { [`${REVIEWED}>${H1}`]: clean(REVIEWED, { secondParentOnBase: null, mainRangeBaseSha: null }) };
    const out = await gatherAdoptedPremergeCarry(rig({ answers }).deps, request());
    expect(out.fact.status).toBe('unknown');
  });

  it('maps CI red to ineligible and pending, unknown or a throwing CI port to unknown', async () => {
    expect((await gatherAdoptedPremergeCarry(rig({ answers: ONE_LINK, ci: 'failed' }).deps, request())).fact.status).toBe('ineligible');
    for (const ci of ['pending', 'unknown', 'throw'] as const) {
      const out = await gatherAdoptedPremergeCarry(rig({ answers: ONE_LINK, ci }).deps, request());
      expect(out).toMatchObject({ fact: { status: 'unknown' }, reason: 'ci-not-ready' });
    }
  });

  it('is unknown when the pass deadline has passed and never throws on a hostile entry', async () => {
    const r = rig({ answers: ONE_LINK });
    expect((await gatherAdoptedPremergeCarry(r.deps, request({ deadlineIso: NOW }))).fact.status).toBe('unknown');
    expect(r.evidenceCalls.length).toBe(0);
    const hostile = new Proxy({}, { get() { throw new Error('trap'); } });
    expect((await gatherAdoptedPremergeCarry(rig().deps, request({ entry: hostile }))).fact.status).toBe('unknown');
  });

  it('says that the adoption is missing only when the store says so', async () => {
    const missing = rig({ stored: { status: 'missing' }, answers: ONE_LINK });
    expect((await gatherAdoptedPremergeCarry(missing.deps, request())).adoptionMissing).toBe(true);

    const answers: LandAdoptionReadResult[] = [
      { status: 'unreadable' },
      { status: 'unknown-version' },
      { status: 'ok', record: adoption() },
      { status: 'ok', record: adoption({ pullRequest: 99 }) },
    ];
    for (const stored of answers) {
      const r = rig({ stored, answers: ONE_LINK });
      expect((await gatherAdoptedPremergeCarry(r.deps, request())).adoptionMissing).toBe(false);
    }
    for (const omit of ['repo', 'evidence', 'digest'] as const) {
      const r = rig({ stored: { status: 'missing' }, omit: [omit], answers: ONE_LINK });
      expect((await gatherAdoptedPremergeCarry(r.deps, request())).adoptionMissing).toBe(false);
    }
    const conducted = rig({ stored: { status: 'missing' }, answers: ONE_LINK });
    expect(
      (await gatherAdoptedPremergeCarry(
        conducted.deps,
        request({ entry: entry({ runId: 'run-01JB0000000000000000000000' }) }),
      )).adoptionMissing,
    ).toBe(false);
    const off = rig({ stored: { status: 'missing' }, answers: ONE_LINK });
    expect((await gatherAdoptedPremergeCarry(off.deps, request({ landAdoption: 'off' }))).adoptionMissing).toBe(false);
  });

  it('asks for the adoption under every name of the repository before it is missing', async () => {
    const current = { owner: 'martinkrakowski', repo: 'fleet-waves' };
    const earlier = { owner: 'martinkrakowski', repo: 'fleet-v2' };
    const currentDigest = 'a'.repeat(64);
    const earlierDigest = 'd'.repeat(64);
    const rows: Array<{ second: LandAdoptionReadResult | 'throw' | 'no-digest' | 'digest-throw'; expected: boolean }> = [
      { second: { status: 'missing' }, expected: true },
      { second: { status: 'ok', record: adoption({ repositoryDigest: earlierDigest }) }, expected: false },
      { second: { status: 'unreadable' }, expected: false },
      { second: { status: 'unknown-version' }, expected: false },
      { second: 'throw', expected: false },
      { second: 'no-digest', expected: false },
      { second: 'digest-throw', expected: false },
    ];

    for (const row of rows) {
      const calls: Array<{ repositoryDigest: string; pullRequest: number }> = [];
      const digests: Array<{ owner: string; repo: string }> = [];
      const deps: AdoptedCarryDependencies = {
        isProxy: types.isProxy,
        nowIso: () => NOW,
        landAdoptionRepository: {
          async read(key) {
            calls.push(key);
            if (key.repositoryDigest === currentDigest) {
              return { status: 'missing' };
            }
            if (row.second === 'throw') {
              throw new Error('adoption store exploded');
            }
            return row.second === 'no-digest' || row.second === 'digest-throw' ? { status: 'missing' } : row.second;
          },
        },
        receiptCarryEvidence: rig().deps.receiptCarryEvidence,
        adoptionRepositoryDigest: (repository) => {
          digests.push(repository);
          if (row.second === 'digest-throw' && repository.repo === earlier.repo) {
            throw new Error('digest exploded');
          }
          if (row.second === 'no-digest' && repository.repo === earlier.repo) {
            return null;
          }
          return repository.repo === current.repo ? currentDigest : earlierDigest;
        },
      };
      const out = await gatherAdoptedPremergeCarry(deps, request({ repository: current, entry: entry({ repository: current }) }));
      expect(out.adoptionMissing).toBe(row.expected);
      expect(out.fact).toEqual({ status: 'unknown' });
      expect(out.adopted).toBe(false);
      const expectedCalls = [{ repositoryDigest: currentDigest, pullRequest: 12 }];
      if (row.second !== 'no-digest' && row.second !== 'digest-throw') {
        expectedCalls.push({ repositoryDigest: earlierDigest, pullRequest: 12 });
      }
      expect(calls).toEqual(expectedCalls);
      expect(digests).toEqual([current, earlier]);
    }
  });
});

describe('reads a red quality check by the shared rule: %s', () => {
  const SONAR = 'SonarCloud Code Analysis';
  const GATE = 'gate';
  interface Check {
    readonly name: string;
    readonly conclusion: 'SUCCESS' | 'FAILURE' | 'CANCELLED' | 'SKIPPED' | 'NEUTRAL' | null;
    readonly required?: boolean | null;
    readonly app?: string;
  }
  const check = (name: string, conclusion: Check['conclusion'], over: Partial<Check> = {}): Check => ({ name, conclusion, ...over });
  const redQuality = (over: Partial<Check> = {}): Check => check(SONAR, 'FAILURE', { app: 'sonarqubecloud', required: false, ...over });
  const requiredQuality = (over: Partial<Check> = {}): Check => check(SONAR, 'FAILURE', { app: 'sonarqubecloud', required: true, ...over });
  const otherCheck = (name: string, conclusion: Check['conclusion'] = 'SUCCESS', over: Partial<Check> = {}): Check => check(name, conclusion, over);

  const ENDED_BASE: readonly Check[] = [
    otherCheck('check'), otherCheck('sync'), otherCheck('build', 'SKIPPED'),
    otherCheck('build-test'), otherCheck('tests (cli)'), otherCheck('e2e'),
    otherCheck('gate', 'SUCCESS', { required: true }),
  ];
  const JUST_MERGED_BASE: readonly Check[] = [
    otherCheck('check'), otherCheck('sync'), otherCheck('build', 'SKIPPED'),
    otherCheck('build-test', null), otherCheck('tests (cli)', null), otherCheck('e2e', null),
    otherCheck('gate', null, { required: true }),
  ];

  const BUCKETS = { SUCCESS: 'pass', FAILURE: 'fail', CANCELLED: 'cancel', SKIPPED: 'skipping', NEUTRAL: 'skipping' } as const;
  const OLD_LINE = 40;
  const CHANGED_LINE = 2;

  interface ForgeAnswers {
    readonly checks: readonly Check[];
    readonly findingLine?: number;
    readonly rollup?: 'refused' | 'throw' | 'truncated' | 'another-commit';
    readonly rule?: 'absent' | 'named-app';
    readonly movedTo?: string;
    readonly setting?: boolean | 'absent';
  }

  function forgeOf(answers: ForgeAnswers) {
    const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
    const nodes = answers.checks.map(({ name, conclusion, required, app }, index) => ({
      __typename: 'CheckRun', databaseId: index + 1, name, status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
      title: '', isRequired: required === undefined ? false : required, checkSuite: { app: { slug: app ?? 'github-actions' } },
      summary: name === SONAR ? 'Failed conditions  \n![](https://example.test/f.svg \'\') [B Maintainability Rating on New Code](https://example.test/i) (required ≥ A)' : null,
    }));
    const runGh = async (args: readonly string[]) => {
      const call = args.join(' ');
      if (args[0] === 'pr') {
        return ok(answers.checks.map(({ name, conclusion }) => ({ name, bucket: conclusion === null ? 'pending' : BUCKETS[conclusion] })));
      }
      if (call.includes('statusCheckRollup')) {
        if (answers.rollup === 'throw') {
          throw new Error('forge down');
        }
        return answers.rollup === 'refused'
          ? { exitCode: 1, stdout: '', stderr: '' }
          : ok({ data: { repository: { object: {
            oid: answers.rollup === 'another-commit' ? MAIN_PARENT : H1,
            statusCheckRollup: { contexts: { pageInfo: { hasNextPage: answers.rollup === 'truncated' }, nodes } },
          } } } });
      }
      if (call.includes('/annotations')) {
        return ok([{ path: 'src/example.ts', start_line: answers.findingLine ?? OLD_LINE, end_line: answers.findingLine ?? OLD_LINE, message: 'a finding' }]);
      }
      if (call.includes('/pulls/12/files')) {
        return ok([{ filename: 'src/example.ts', patch: '@@ -1,2 +1,3 @@\n one\n+two\n three' }]);
      }
      if (call.includes('/pulls/12')) {
        return { exitCode: 0, stdout: `${answers.movedTo ?? H1}\n`, stderr: '' };
      }
      return call.endsWith('/pulls') ? ok([{ number: 12, state: 'open', head: { sha: args[1]?.split('/')[4] } }]) : { exitCode: 1, stdout: '', stderr: '' };
    };
    const forgeEvidence = new ForgeEvidenceAdapter({ owner: 'owner-example', repo: 'repo-example', runGh });
    const inspect = new InspectHeadCiStateUseCase({ forgeEvidence });
    return {
      ciState: new CiStateAdapter({ inspectHeadCiState: (request) => inspect.inspectHeadCiState(request) }),
      ciFailureDetails: new CiFailureDetailsAdapter({ owner: 'owner-example', repo: 'repo-example', runGh }),
      ...(answers.rule === 'absent' ? {} : {
        readCiRule: async () => ({
          mustPass: ['gate'],
          ...(answers.rule === 'named-app' ? { mustPassApps: [{ context: 'gate', appSlug: 'github-actions' }] } : {}),
        }),
      }),
      ...(answers.setting === 'absent' ? {} : { attestAllowOldQualityFindings: answers.setting ?? true }),
    };
  }

  function carryQualityDeps(answers: ForgeAnswers) {
    const forged = forgeOf(answers);
    return {
      ciFailureDetails: forged.ciFailureDetails,
      readCiRule: forged.readCiRule,
      attestAllowOldQualityFindings: forged.attestAllowOldQualityFindings,
    };
  }

  const runWith = async (answers: ForgeAnswers, carryQuality: ReturnType<typeof carryQualityDeps> | undefined) => {
    const r = rig({
      answers: { [`${REVIEWED}>${H1}`]: clean(REVIEWED) },
      ci: 'failed',
    });
    const deps = {
      ...r.deps,
      carryQuality: carryQuality ?? undefined,
      receiptCarryEvidence: r.deps.receiptCarryEvidence,
    };
    return gatherAdoptedPremergeCarry(deps, request());
  };

  const cases: Array<[string, ForgeAnswers, ReturnType<typeof carryQualityDeps> | undefined, 'eligible' | 'ineligible' | 'unknown', string?]> = [
    ['an old finding with the setting on', { checks: [...ENDED_BASE, redQuality()], setting: true }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: true }), 'eligible', undefined],
    ['an old finding with the setting off', { checks: [...ENDED_BASE, redQuality()], setting: false }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: false }), 'ineligible', 'ci-red'],
    ['an old finding with no setting', { checks: [...ENDED_BASE, redQuality()], setting: 'absent' }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: 'absent' }), 'ineligible', 'ci-red'],
    ['a finding on a changed line', { checks: [...ENDED_BASE, redQuality()], setting: true, findingLine: CHANGED_LINE }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: true, findingLine: CHANGED_LINE }), 'ineligible', 'ci-red'],
    ['a required quality check', { checks: [...ENDED_BASE, requiredQuality()], setting: true }, carryQualityDeps({ checks: [...ENDED_BASE, requiredQuality()], setting: true }), 'ineligible', 'ci-red'],
    ['a required quality check beside a running one', { checks: [...JUST_MERGED_BASE, requiredQuality()], setting: true }, carryQualityDeps({ checks: [...JUST_MERGED_BASE, requiredQuality()], setting: true }), 'ineligible', 'ci-red'],
    ['another failed check', { checks: [...ENDED_BASE, otherCheck('sync', 'FAILURE'), redQuality()], setting: true }, carryQualityDeps({ checks: [...ENDED_BASE, otherCheck('sync', 'FAILURE'), redQuality()], setting: true }), 'ineligible', 'ci-red'],
    ['a quality check beside a running one', { checks: [...JUST_MERGED_BASE, redQuality()], setting: true }, carryQualityDeps({ checks: [...JUST_MERGED_BASE, redQuality()], setting: true }), 'unknown', 'ci-not-ready'],
    ['a quality check beside a running one with the setting off', { checks: [...JUST_MERGED_BASE, redQuality()], setting: false }, carryQualityDeps({ checks: [...JUST_MERGED_BASE, redQuality()], setting: false }), 'unknown', 'ci-not-ready'],
    ['a check of the CI rule that is not shown to have passed', { checks: [...ENDED_BASE.filter((c) => c.name !== GATE), redQuality()], setting: true }, carryQualityDeps({ checks: [...ENDED_BASE.filter((c) => c.name !== GATE), redQuality()], setting: true }), 'unknown', 'ci-error'],
    ['an answer that says nothing', { checks: [...ENDED_BASE, redQuality()], setting: true, rule: 'absent' }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: true, rule: 'absent' }), 'unknown', 'ci-error'],
    ['an answer for another commit', { checks: [...ENDED_BASE, redQuality()], setting: true, rollup: 'another-commit' }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: true, rollup: 'another-commit' }), 'unknown', 'ci-error'],
    ['a failed read', { checks: [...ENDED_BASE, redQuality()], setting: true, rollup: 'refused' }, carryQualityDeps({ checks: [...ENDED_BASE, redQuality()], setting: true, rollup: 'refused' }), 'unknown', 'ci-error'],
  ];

  it.each(cases)('%s', async (name, answers, carryQuality, expectedStatus, expectedReason) => {
    const out = await runWith(answers, carryQuality);
    expect(out.fact.status).toBe(expectedStatus);
    if (expectedReason !== undefined) {
      expect(out.reason).toBe(expectedReason);
    }
  });

  it('asks for the details of the final head and this pull request with the CI rule, and only when CI failed', async () => {
    const twoLinks = {
      [`${REVIEWED}>${H2}`]: clean(H1),
      [`${REVIEWED}>${H1}`]: clean(REVIEWED),
      [`${H1}>${H2}`]: clean(H1),
    };
    const ciCalls: string[] = [];
    const failureCalls: Array<{ headSha: string; pullRequestNumber?: number; attestation?: unknown }> = [];
    const r = rig({ answers: twoLinks });
    const deps = {
      ...r.deps,
      ciState: {
        async readHeadCiState(req: { headSha: string }) {
          ciCalls.push(req.headSha);
          return { headSha: req.headSha, state: 'failed' as const, reason: 'read' as const };
        },
      },
      carryQuality: {
        ciFailureDetails: {
          async readHeadCiFailureDetails(req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }) {
            failureCalls.push(req);
            return {
              headSha: req.headSha,
              failureClass: 'quality-only' as const,
              qualityCheckRequired: false,
              qualityOnChangedLines: 'none' as const,
              mustPassPassed: true,
              issues: [] as const,
              failedChecks: [] as const,
            };
          },
        },
        readCiRule: async () => ({ mustPass: ['gate'] }),
        attestAllowOldQualityFindings: true,
      },
    };
    await gatherAdoptedPremergeCarry(deps, request({ entry: entry({ headOid: H2 }) }));
    expect(ciCalls).toEqual([H2]);
    expect(failureCalls).toEqual([{ headSha: H2, pullRequestNumber: 12, attestation: { mustPass: ['gate'] } }]);

    for (const ci of ['passed', 'pending', 'unknown', 'throw'] as const) {
      const noDetails: Array<{ headSha: string; pullRequestNumber?: number; attestation?: unknown }> = [];
      const nr = rig({
        answers: twoLinks,
        ci,
      });
      const noDeps = {
        ...nr.deps,
        carryQuality: {
          ciFailureDetails: {
            async readHeadCiFailureDetails(req: { headSha: string; pullRequestNumber?: number; attestation?: unknown }) {
              noDetails.push(req);
              return {
                headSha: req.headSha,
                failureClass: 'quality-only' as const,
                qualityCheckRequired: false,
                qualityOnChangedLines: 'none' as const,
                mustPassPassed: true,
                issues: [] as const,
                failedChecks: [] as const,
              };
            },
          },
          readCiRule: async () => ({ mustPass: ['gate'] }),
          attestAllowOldQualityFindings: true,
        },
      };
      await gatherAdoptedPremergeCarry(noDeps, request({ entry: entry({ headOid: H2 }) }));
      expect(noDetails).toEqual([]);
    }
  });

  it('refuses a head that is not a clean update at once, also when the details cannot be read', async () => {
    const r = rig({ answers: { [`${REVIEWED}>${H1}`]: clean(REVIEWED, { prChangedPaths: ['src/a.ts', 'src/b.ts'] }) }, ci: 'failed' });
    let detailsRead = false;
    const deps = {
      ...r.deps,
      carryQuality: {
        ciFailureDetails: {
          async readHeadCiFailureDetails() {
            detailsRead = true;
            throw new Error('details down');
          },
        },
        readCiRule: async () => ({ mustPass: ['gate'] }),
        attestAllowOldQualityFindings: true,
      },
    };
    const out = await gatherAdoptedPremergeCarry(deps, request());
    expect(detailsRead).toBe(true);
    expect(out.fact.status).toBe('ineligible');
    expect(out.reason).toBe('lane-authored-change');
  });
});
