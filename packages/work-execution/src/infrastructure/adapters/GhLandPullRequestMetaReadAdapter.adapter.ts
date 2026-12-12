/**
 * GhLandPullRequestMetaReadAdapter implements LandPullRequestMetaPort through one
 * read-only `gh pr view` per call, over the same injected `runGh` the forge
 * read adapter uses. It reads the facts the forge snapshot does not carry
 * (labels, draft flag, fork flag, head and base branch) and holds no write
 * client. Every doubt answers `unavailable` with a fixed code; stdout is never
 * returned or logged.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  LandPullRequestMetaPort,
  LandPullRequestMetaResult,
} from '../../application/ports/out/LandPullRequestMetaPort.out-port.js';
import type { LandAdoptionKey } from '../../application/ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isSafeBranchName } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';

export const LAND_META_FIELDS = 'number,labels,isDraft,headRefName,baseRefName,isCrossRepository';
export const LAND_META_MAX_STDOUT_BYTES = 262_144;
export const LAND_META_MAX_LABELS = 64;
export const LAND_META_MAX_LABEL_CHARS = 100;
const READ_TIMEOUT_MS = 30_000;
const TOP_LEVEL_KEYS = ['number', 'labels', 'isDraft', 'headRefName', 'baseRefName', 'isCrossRepository'];

export interface GhLandPullRequestMetaReadOptions {
  readonly owner: string;
  readonly repo: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  readonly isProxy: IsProxy;
  /** Test hook: overrides the 30 s deadline. */
  readonly timeoutMs?: number;
}

const unavailable = (reason: string): LandPullRequestMetaResult => ({ outcome: 'unavailable', reason });

export class GhLandPullRequestMetaReadAdapter implements LandPullRequestMetaPort {
  constructor(private readonly options: GhLandPullRequestMetaReadOptions) {}

  async read(key: LandAdoptionKey): Promise<LandPullRequestMetaResult> {
    const { owner, repo, runGh, isProxy } = this.options;
    if (runGh === undefined || !isValidRepositorySegment(owner) || !isValidRepositorySegment(repo)) {
      return unavailable('meta-not-configured');
    }
    const pr = key.pullRequest;
    if (!Number.isSafeInteger(pr) || pr < 1) return unavailable('meta-unreadable');
    const timeoutMs = this.options.timeoutMs ?? READ_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gh: GhInvocationResult | 'timeout' | 'failed';
    try {
      gh = await Promise.race([
        runGh(['pr', 'view', String(pr), '-R', `${owner}/${repo}`, '--json', LAND_META_FIELDS], timeoutMs),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        }),
      ]);
    } catch {
      gh = 'failed';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (gh === 'timeout') return unavailable('meta-timeout');
    if (gh === 'failed' || typeof gh !== 'object' || gh === null) return unavailable('meta-gh-failed');
    if (gh.exitCode !== 0) {
      return typeof gh.stderr === 'string' && gh.stderr.toLowerCase().includes('could not resolve to a pullrequest')
        ? { outcome: 'not-found' }
        : unavailable('meta-gh-failed');
    }
    if (typeof gh.stdout !== 'string' || Buffer.byteLength(gh.stdout, 'utf8') > LAND_META_MAX_STDOUT_BYTES) {
      return unavailable('meta-too-large');
    }
    return parseMeta(gh.stdout, pr, isProxy);
  }
}

function parseMeta(stdout: string, pr: number, isProxy: IsProxy): LandPullRequestMetaResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unavailable('meta-unreadable');
  }
  const snapshot = snapshotPlainData(parsed, isProxy);
  if (!snapshot.ok) return unavailable('meta-unreadable');
  const record = snapshot.value;
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return unavailable('meta-unreadable');
  const body = record as Record<string, unknown>;
  const keys = Object.keys(body);
  if (!keys.every((k) => TOP_LEVEL_KEYS.includes(k))) return unavailable('meta-unreadable');
  if (!Object.hasOwn(body, 'labels') || !Array.isArray(body.labels)) return unavailable('meta-labels-absent');
  if (typeof body.isDraft !== 'boolean') return unavailable('meta-draft-absent');
  if (typeof body.isCrossRepository !== 'boolean') return unavailable('meta-fork-absent');
  if (typeof body.number !== 'number' || body.number !== pr) return unavailable('meta-different-pr');
  if (
    typeof body.headRefName !== 'string' || !isSafeBranchName(body.headRefName) ||
    typeof body.baseRefName !== 'string' || !isSafeBranchName(body.baseRefName)
  ) {
    return unavailable('meta-unreadable');
  }
  if (body.labels.length > LAND_META_MAX_LABELS) return unavailable('meta-unreadable');
  const labels: string[] = [];
  for (const entry of body.labels) {
    const name = typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? (entry as Record<string, unknown>).name : undefined;
    if (typeof name !== 'string' || name.length === 0 || name.length > LAND_META_MAX_LABEL_CHARS) {
      return unavailable('meta-unreadable');
    }
    labels.push(name);
  }
  return {
    outcome: 'found',
    meta: {
      labels,
      isDraft: body.isDraft,
      headBranch: body.headRefName,
      baseBranch: body.baseRefName,
      isForkPullRequest: body.isCrossRepository,
    },
  };
}
