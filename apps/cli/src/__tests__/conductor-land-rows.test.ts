// Evidence-derived landing rows for `conductor land compare`.
/**
 * Driven over a fake runtime (open pull request read and CI read) with the
 * adoption list, the mirror chain walk and the git evidence injected. Nothing
 * reads a real mirror or state directory.
 */

import { describe, expect, it, vi } from 'vitest';

import type { LandAdoptionListResult, LandAdoptionRecord } from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { createEvidenceLandingRows, LAND_ROWS_MAX_ADOPTIONS, type LandHeadChain, type LandRowsDeps } from '../conductor-land-rows.js';

const sha = (n: number): string => n.toString(16).padStart(40, '0');
const DIGEST = 'b'.repeat(64);
const REQUEST = { repositoryDigest: DIGEST, deadlineIso: '2030-01-01T01:00:00.000Z' };
const NOW = '2030-01-01T00:00:00.000Z';

function record(pr: number, overrides: Record<string, unknown> = {}): LandAdoptionRecord {
  return {
    schemaVersion: 1, repositoryDigest: DIGEST, pullRequest: pr, baseBranch: 'main', tier: 2, reviewedHeadOid: sha(1),
    receiptDigest: 'c'.repeat(64), receiptKind: 'luna-review', receiptModelFamily: 'family-x', reviewedPaths: ['a.ts'],
    ownerOk: [], adopter: 'orchestrator', adoptedAtIso: NOW, status: 'adopted', mode: 'shadow', ...overrides,
  } as never;
}

function makeRuntime(
  options: {
    open?: boolean;
    ci?: string;
    headFor?: (pr: number) => string;
    details?: unknown;
    attestAllowOldQualityFindings?: boolean;
    detailRequests?: Record<string, unknown>[];
  } = {},
): FleetCliRuntime {
  const detailRequests = options.detailRequests ?? [];
  const hasDetails = options.details !== undefined || options.detailRequests !== undefined;
  return {
    installation: {
      forge: { mode: 'github', owner: 'example', repo: 'example' },
      policy: { conductor: { enabled: true, attestAllowOldQualityFindings: options.attestAllowOldQualityFindings } },
    },
    daemon: {
      mergePolicy: {
        readMergePolicy: async () => ({ outcome: 'unknown' }),
      },
    },
    conductor: {
      ciState: {
        readHeadCiState: async (request: { headSha: string }) => ({
          headSha: request.headSha,
          state: options.ci ?? 'passed',
          reason: 'read',
        }),
      },
      ...(hasDetails
        ? {
            ciFailureDetails: {
              readHeadCiFailureDetails: async (request: Record<string, unknown>) => {
                detailRequests.push(request);
                return options.details;
              },
            },
          }
        : {}),
    },
    execution: {
      forgeRead: {
        readPullRequest: async (request: { ref: { number: number } }) => ({
          outcome: 'found',
          pullRequest: {
            number: request.ref.number,
            state: options.open === false ? 'merged' : 'open',
            headSha: (options.headFor ?? (() => sha(4)))(request.ref.number),
            baseRef: 'main',
          },
        }),
      },
    },
  } as unknown as FleetCliRuntime;
}

/** Valid clean-merge evidence for every link; `bad` makes one link a hand-resolved merge. */
function evidenceDeps(overrides: Partial<LandRowsDeps> = {}, bad?: string): LandRowsDeps {
  return {
    now: () => NOW,
    readHeadChain: async (): Promise<LandHeadChain> => ({ kind: 'chain', heads: [sha(1), sha(2), sha(3), sha(4)] }),
    readCarryEvidence: async (request: { reviewedHeadSha: string; newHeadSha: string }) => ({
      ok: true,
      newHeadParents: [request.reviewedHeadSha, sha(900)],
      secondParentOnBase: true,
      mainRangeBaseSha: sha(800),
      automaticMergeTreeSha: bad === request.newHeadSha ? sha(701) : sha(700),
      newHeadTreeSha: sha(700),
      prChangedPaths: ['a.ts'],
    }),
    readReviewedHeadPaths: async () => ['a.ts'],
    ...overrides,
  };
}

function binding(records: readonly LandAdoptionRecord[] | LandAdoptionListResult, runtime = makeRuntime(), deps = evidenceDeps()) {
  const list = vi.fn(async () => (Array.isArray(records) ? { outcome: 'found' as const, records } : (records as LandAdoptionListResult)));
  return { port: createEvidenceLandingRows(runtime, '/state-dir-example', { list }, deps), list };
}

describe('createEvidenceLandingRows', () => {
  it('emits one carry row per link of a clean chain and labels the source evidence-derived', async () => {
    const { port } = binding([record(101)]);
    const result = await port.read(REQUEST);
    expect(result).toEqual({
      outcome: 'found',
      source: 'evidence-derived',
      rows: [
        { pullRequest: 101, oldHeadOid: sha(1), newHeadOid: sha(2), verdict: 'carry', reason: 'none' },
        { pullRequest: 101, oldHeadOid: sha(2), newHeadOid: sha(3), verdict: 'carry', reason: 'none' },
        { pullRequest: 101, oldHeadOid: sha(3), newHeadOid: sha(4), verdict: 'carry', reason: 'none' },
      ],
    });
  });

  it('attributes a refusal to the failing link only (a hand-resolved merge into the second head)', async () => {
    const { port } = binding([record(101)], makeRuntime(), evidenceDeps({}, sha(3)));
    const result = await port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows.map((r) => [r.oldHeadOid, r.newHeadOid, r.verdict, r.reason])).toEqual([
      [sha(1), sha(2), 'carry', 'none'],
      [sha(2), sha(3), 'park', 'head-not-carryable'],
      [sha(3), sha(4), 'carry', 'none'],
    ]);
  });

  it('a failed final CI parks only the final link', async () => {
    const { port } = binding([record(101)], makeRuntime({ ci: 'failed' }));
    const result = await port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows.map((r) => [r.verdict, r.reason])).toEqual([
      ['carry', 'none'], ['carry', 'none'], ['park', 'other'],
    ]);
  });

  it('carries the final link past an old finding', async () => {
    const detailRequests: Record<string, unknown>[] = [];
    const { port } = binding(
      [record(101)],
      makeRuntime({
        ci: 'failed',
        attestAllowOldQualityFindings: true,
        detailRequests,
        details: {
          headSha: sha(4),
          failureClass: 'quality-only',
          qualityOnChangedLines: 'none',
          qualityCheckRequired: false,
          mustPassPassed: true,
          issues: [],
        },
      }),
    );
    const result = await port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows.map((row) => [row.oldHeadOid, row.newHeadOid, row.verdict, row.reason])).toEqual([
      [sha(1), sha(2), 'carry', 'none'],
      [sha(2), sha(3), 'carry', 'none'],
      [sha(3), sha(4), 'carry', 'none'],
    ]);
    expect(detailRequests).toEqual([
      { headSha: sha(4), pullRequestNumber: 101, attestation: { mustPass: ['gate'] } },
    ]);
  });

  it('parks the final link for another failed check', async () => {
    const detailRequests: Record<string, unknown>[] = [];
    const { port } = binding(
      [record(101)],
      makeRuntime({
        ci: 'failed',
        attestAllowOldQualityFindings: true,
        detailRequests,
        details: {
          headSha: sha(4),
          failureClass: 'other',
          qualityOnChangedLines: 'none',
          qualityCheckRequired: false,
          mustPassPassed: true,
          issues: [],
        },
      }),
    );
    const result = await port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows.map((row) => [row.oldHeadOid, row.newHeadOid, row.verdict, row.reason])).toEqual([
      [sha(1), sha(2), 'carry', 'none'],
      [sha(2), sha(3), 'carry', 'none'],
      [sha(3), sha(4), 'park', 'other'],
    ]);
    expect(detailRequests).toEqual([
      { headSha: sha(4), pullRequestNumber: 101, attestation: { mustPass: ['gate'] } },
    ]);
  });

  it.each([
    ['unknown CI', makeRuntime({ ci: 'unknown' }), evidenceDeps()],
    ['pending CI', makeRuntime({ ci: 'pending' }), evidenceDeps()],
    ['unreadable evidence', makeRuntime(), evidenceDeps({ readCarryEvidence: async () => undefined })],
    ['a throwing evidence read', makeRuntime(), evidenceDeps({ readCarryEvidence: async () => { throw new Error('x'); } })],
    ['an unreadable head chain', makeRuntime(), evidenceDeps({ readHeadChain: async () => ({ kind: 'unknown' }) })],
    ['a merged pull request', makeRuntime({ open: false }), evidenceDeps()],
  ])('%s makes the read unavailable, never a park row', async (_label, runtime, deps) => {
    const { port } = binding([record(101)], runtime, deps);
    const result = await port.read(REQUEST);
    expect(result.outcome).toBe('unavailable');
  });

  it('reports repository-unknown when the installation names no forge repository', async () => {
    const runtime: FleetCliRuntime = { ...makeRuntime(), installation: { schemaVersion: 1 } };
    const { port, list } = binding([record(101)], runtime);
    expect(await port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'repository-unknown' });
    expect(list).not.toHaveBeenCalled();
  });

  it('refuses more than the adoption cap with too-many-adoptions and reads exactly the cap', async () => {
    expect(LAND_ROWS_MAX_ADOPTIONS).toBe(200);
    const overRuntime = makeRuntime();
    const overRead = vi.spyOn(overRuntime.execution.forgeRead, 'readPullRequest');
    const over = binding(
      Array.from({ length: LAND_ROWS_MAX_ADOPTIONS + 1 }, (_unused, index) => record(index + 1)),
      overRuntime,
      evidenceDeps({ readHeadChain: async (): Promise<LandHeadChain> => ({ kind: 'no-moves' }) }),
    );
    expect(await over.port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'too-many-adoptions' });
    expect(overRead).not.toHaveBeenCalled();

    const capRuntime = makeRuntime();
    const capRead = vi.spyOn(capRuntime.execution.forgeRead, 'readPullRequest');
    const atCap = binding(
      Array.from({ length: LAND_ROWS_MAX_ADOPTIONS }, (_unused, index) => record(index + 1)),
      capRuntime,
      evidenceDeps({ readHeadChain: async (): Promise<LandHeadChain> => ({ kind: 'no-moves' }) }),
    );
    expect(await atCap.port.read(REQUEST)).toEqual({ outcome: 'found', source: 'evidence-derived', rows: [] });
    expect(capRead).toHaveBeenCalledTimes(LAND_ROWS_MAX_ADOPTIONS);
  });

  it('reports a merged pull request as pull-request-not-open', async () => {
    const { port } = binding([record(101)], makeRuntime({ open: false }));
    expect(await port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'pull-request-not-open' });
  });

  it('reports an unreadable head chain as head-chain-unreadable', async () => {
    const { port } = binding([record(101)], makeRuntime(), evidenceDeps({ readHeadChain: async (): Promise<LandHeadChain> => ({ kind: 'unknown' }) }));
    expect(await port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'head-chain-unreadable' });
  });

  it('reports unreadable carry evidence as carry-evidence-unavailable', async () => {
    // The evidence read answers nothing at all: the link cannot be read.
    const unreadable = binding([record(101)], makeRuntime(), evidenceDeps({ readCarryEvidence: async () => undefined }));
    expect(await unreadable.port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'carry-evidence-unavailable' });

    // The link reads, but its qualification refuses 'unknown-evidence' (a transient refusal, a wait).
    const transient = binding(
      [record(101)],
      makeRuntime(),
      evidenceDeps({
        readCarryEvidence: async (request: { reviewedHeadSha: string; newHeadSha: string }) => ({
          ok: true,
          newHeadParents: [request.reviewedHeadSha, sha(900)],
          secondParentOnBase: request.newHeadSha === sha(4) ? null : true,
          mainRangeBaseSha: sha(800),
          automaticMergeTreeSha: sha(700),
          newHeadTreeSha: sha(700),
          prChangedPaths: ['a.ts'],
        }),
      }),
    );
    expect(await transient.port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'carry-evidence-unavailable' });
  });

  it('an unavailable adoption list is unavailable', async () => {
    const { port } = binding({ outcome: 'unavailable', reason: 'record-unreadable' });
    expect(await port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'adoptions-record-unreadable' });
  });

  it('omits below Tier 2, live-mode, stale and mode-less adoptions', async () => {
    const { port } = binding([
      record(1, { tier: 1, receiptDigest: null, receiptKind: null, receiptModelFamily: null }),
      record(2, { mode: 'live' }),
      record(3, { status: 'review-stale', reReviewKind: 'luna-recheck' }),
      record(4, { mode: undefined }),
    ]);
    expect(await port.read(REQUEST)).toEqual({ outcome: 'found', source: 'evidence-derived', rows: [] });
  });

  it('an unmoved head emits no row; an over-long or divergent chain emits one definitive park row', async () => {
    const none = binding([record(5)], makeRuntime(), evidenceDeps({ readHeadChain: async () => ({ kind: 'no-moves' }) }));
    expect(await none.port.read(REQUEST)).toEqual({ outcome: 'found', source: 'evidence-derived', rows: [] });
    const long = binding([record(5)], makeRuntime(), evidenceDeps({ readHeadChain: async () => ({ kind: 'park', reason: 'chain-too-long' }) }));
    const result = await long.port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows).toEqual([
      { pullRequest: 5, oldHeadOid: sha(1), newHeadOid: sha(4), verdict: 'park', reason: 'chain-too-long' },
    ]);
  });

  it('a red head whose details cannot be read is a definitive park with the setting off', async () => {
    const { port } = binding([record(5)], makeRuntime({ ci: 'failed', details: null, attestAllowOldQualityFindings: false }));
    const result = await port.read(REQUEST);
    expect(result.outcome === 'found' && result.rows.at(-1)).toMatchObject({ verdict: 'park', reason: 'other' });
  });

  it('waits for the checks of a head no longer than its own deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // The reads before the checks take eight of the last ten seconds.
      const now = vi.fn(() => '2030-01-01T00:59:58.000Z').mockReturnValueOnce('2030-01-01T00:59:50.000Z');
      const runtime = makeRuntime();
      Object.assign(runtime.conductor.ciState, { readHeadCiState: () => new Promise(() => undefined) });
      const { port } = binding([record(5)], runtime, evidenceDeps({ now }));
      const answers: unknown[] = [];
      const read = port.read(REQUEST).then((answer) => answers.push(answer));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(answers).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(answers).toEqual([{ outcome: 'unavailable', reason: 'carry-evidence-unavailable' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a past deadline is unavailable', async () => {
    const { port } = binding([record(101)], makeRuntime(), evidenceDeps({ now: () => '2030-01-01T02:00:00.000Z' }));
    expect(await port.read(REQUEST)).toEqual({ outcome: 'unavailable', reason: 'deadline-exceeded' });
  });
});
