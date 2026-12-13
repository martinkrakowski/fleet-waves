import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeQueueRepositoryDigest } from '@fleet/work-execution';

import type { FleetCliRuntime } from '../composition.js';
import { createLandCarryVerdictPort, landFirstParentWalk, type LandCarryBindingOptions } from '../conductor-land-carry.js';

const REPO = { owner: 'example', repo: 'example' };
const REVIEWED = 'a'.repeat(40);
const MID = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const KEY = { repositoryDigest: 'd'.repeat(64), pullRequest: 7 };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(receiptBody: string | null, overrides: Partial<LandCarryBindingOptions> = {}, pull: unknown = undefined) {
  const state = mkdtempSync(join(tmpdir(), 'land-carry-'));
  const receipts = mkdtempSync(join(tmpdir(), 'land-carry-rc-'));
  dirs.push(state, receipts);
  mkdirSync(join(state, 'mirrors', `${mergeQueueRepositoryDigest(REPO)}.git`), { recursive: true });
  if (receiptBody !== null) writeFileSync(join(receipts, 'receipt-7'), receiptBody);
  const readPullRequest = vi.fn(async () => pull ?? { outcome: 'found', pullRequest: { state: 'open', headSha: HEAD, baseRef: 'main' } });
  const runtime = { execution: { forgeRead: { readPullRequest } } } as unknown as FleetCliRuntime;
  const options: LandCarryBindingOptions = {
    receiptDir: receipts, singleRepository: true, stateDir: state, repository: REPO, runtime,
    isProxy: (v) => types.isProxy(v), nowIso: '2026-12-12T11:00:00.000Z',
    commitExists: async () => true,
    walkFirstParents: async () => [HEAD, REVIEWED],
    deps: {
      readReviewedHeadPaths: async () => ['src/a.ts'],
      readCarryEvidence: async () => ({
        ok: true, newHeadParents: [REVIEWED, 'e'.repeat(40)], newHeadTreeSha: 'f'.repeat(40),
        secondParentOnBase: true, mainRangeBaseSha: '1'.repeat(40), automaticMergeTreeSha: 'f'.repeat(40), prChangedPaths: ['src/a.ts'],
      }),
    },
    ...overrides,
  };
  return { port: createLandCarryVerdictPort(options), readPullRequest };
}
const body = (...heads: string[]) => heads.map((h) => `Head: ${h}`).join('\n') + '\n';
const reason = async (port: ReturnType<typeof setup>['port']) => {
  const r = await port.read(KEY);
  return r.outcome === 'unavailable' ? r.reason : `${r.outcome}:${r.carry}`;
};

describe('land carry port', () => {
  it('reviewed head equal to the current head is reviewed-head', async () => {
    const { port } = setup(body(HEAD));
    expect(await port.read(KEY)).toEqual({ outcome: 'found', reviewedHeadOid: HEAD, carry: 'reviewed-head', reviewedPaths: ['src/a.ts'] });
  });
  it('one clean base merge is carried', async () => {
    expect(await reason(setup(body(REVIEWED)).port)).toBe('found:carried');
  });
  it('a dirty merge or a head off the first-parent path is not-carryable', async () => {
    const dirty = setup(body(REVIEWED), { deps: {
      readReviewedHeadPaths: async () => ['src/a.ts'],
      readCarryEvidence: async () => ({ ok: true, newHeadParents: [REVIEWED, 'e'.repeat(40)], newHeadTreeSha: 'f'.repeat(40), secondParentOnBase: false, mainRangeBaseSha: '1'.repeat(40), automaticMergeTreeSha: 'f'.repeat(40), prChangedPaths: ['src/a.ts'] }),
    } });
    expect(await reason(dirty.port)).toBe('found:not-carryable');
    expect(await reason(setup(body(REVIEWED), { walkFirstParents: async () => [HEAD, MID, 'e'.repeat(40), '9'.repeat(40)] }).port)).toBe('found:not-carryable');
  });
  it('a two-link chain walks the first-parent heads', async () => {
    const seen: string[] = [];
    const { port } = setup(body(REVIEWED), {
      walkFirstParents: async () => [HEAD, MID, REVIEWED],
      deps: {
        readReviewedHeadPaths: async () => ['src/a.ts'],
        readCarryEvidence: async (request) => {
          seen.push(`${request.reviewedHeadSha.slice(0, 1)}>${request.newHeadSha.slice(0, 1)}`);
          return { ok: true, newHeadParents: [request.reviewedHeadSha, 'e'.repeat(40)], newHeadTreeSha: 'f'.repeat(40), secondParentOnBase: true, mainRangeBaseSha: '1'.repeat(40), automaticMergeTreeSha: 'f'.repeat(40), prChangedPaths: ['src/a.ts'] };
        },
      },
    });
    expect(await reason(port)).toBe('found:carried');
    expect(seen).toEqual(['a>b', 'b>c']);
  });
  it('every doubt is unavailable, never carried', async () => {
    expect(await reason(setup(null).port)).toBe('carry-receipt-ambiguous');
    expect(await reason(setup(body(REVIEWED, MID)).port)).toBe('carry-receipt-ambiguous');
    expect(await reason(setup('no head here\n').port)).toBe('carry-receipt-ambiguous');
    expect(await reason(setup(body(REVIEWED), { singleRepository: false }).port)).toBe('receipt-repository-scope');
    expect(await reason(setup(body(REVIEWED), { stateDir: undefined }).port)).toBe('carry-no-state-dir');
    expect(await reason(setup(body(REVIEWED), { commitExists: async () => false }).port)).toBe('carry-head-missing');
    expect(await reason(setup(body(REVIEWED), { walkFirstParents: async () => null }).port)).toBe('carry-git-failed');
    expect(await reason(setup(body(REVIEWED), { deps: { readReviewedHeadPaths: async () => null } }).port)).toBe('carry-git-failed');
    expect(await reason(setup(body(REVIEWED), { deps: { readReviewedHeadPaths: async () => Array.from({ length: 5001 }, (_, i) => `p${i}`) } }).port)).toBe('carry-paths-over-cap');
    expect(await reason(setup(body(REVIEWED), { deps: { readReviewedHeadPaths: async () => ['a'], readCarryEvidence: async () => ({ ok: false }) } }).port)).toBe('carry-evidence-unknown');
    expect(await reason(setup(body(REVIEWED), {}, { outcome: 'found', pullRequest: { state: 'closed', headSha: HEAD, baseRef: 'main' } }).port)).toBe('carry-pr-not-open');
    expect(await reason(setup(body(REVIEWED), {}, { outcome: 'unavailable', reason: 'x' }).port)).toBe('carry-pr-not-open');
    expect(await reason(setup(body(REVIEWED), { commitExists: async () => { throw new Error('x'); } }).port)).toBe('carry-unreadable');
  });
  it('unavailable when the mirror directory is missing', async () => {
    const { port } = setup(body(REVIEWED), { repository: { owner: 'other', repo: 'other' } });
    expect(await reason(port)).toBe('carry-mirror-missing');
  });
  it('carries a real pure base merge read from a git mirror, and not a lane-authored change', async () => {
    const work = mkdtempSync(join(tmpdir(), 'land-carry-git-'));
    dirs.push(work);
    const git = (...args: string[]) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'base.txt'), '1');
    git('add', '.'); git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'pr');
    writeFileSync(join(work, 'lane.txt'), 'x');
    git('add', '.'); git('commit', '-q', '-m', 'lane');
    const reviewed = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    writeFileSync(join(work, 'other.txt'), 'y');
    git('add', '.'); git('commit', '-q', '-m', 'main moves');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    const head = git('rev-parse', 'HEAD');
    const state = mkdtempSync(join(tmpdir(), 'land-carry-state-'));
    const receipts = mkdtempSync(join(tmpdir(), 'land-carry-rc-'));
    dirs.push(state, receipts);
    mkdirSync(join(state, 'mirrors'), { recursive: true });
    execFileSync('git', ['clone', '-q', '--bare', work, join(state, 'mirrors', `${mergeQueueRepositoryDigest(REPO)}.git`)]);
    const runtime = { execution: { forgeRead: { readPullRequest: async () => ({ outcome: 'found', pullRequest: { state: 'open', headSha: head, baseRef: 'main' } }) } } } as unknown as FleetCliRuntime;
    const port = (receiptHead: string) => {
      writeFileSync(join(receipts, 'receipt-7'), body(receiptHead));
      return createLandCarryVerdictPort({
        receiptDir: receipts, singleRepository: true, stateDir: state, repository: REPO, runtime,
        isProxy: (v) => types.isProxy(v), nowIso: '2026-12-12T11:00:00.000Z',
      });
    };
    const mirrorDir = join(state, 'mirrors', `${mergeQueueRepositoryDigest(REPO)}.git`);
    const mirrorState = () => ({
      refs: execFileSync('git', ['--git-dir', mirrorDir, 'for-each-ref'], { encoding: 'utf8' }),
      objects: execFileSync('git', ['--git-dir', mirrorDir, 'count-objects', '-v'], { encoding: 'utf8' }),
    });
    const before = mirrorState();
    expect(await port(reviewed).read(KEY)).toEqual({ outcome: 'found', reviewedHeadOid: reviewed, carry: 'carried', reviewedPaths: ['lane.txt'] });
    expect(mirrorState()).toEqual(before);
    // The merge's own first parent is the reviewed head; any other receipt head is off the path.
    const base = git('rev-parse', 'main');
    expect(await reason(port(base))).toBe('found:not-carryable');
  });

  it('bounds the real first-parent walk to one more than the longest chain', async () => {
    const work = mkdtempSync(join(tmpdir(), 'land-walk-'));
    dirs.push(work);
    const git = (...args: string[]) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    for (let index = 0; index < 7; index += 1) git('commit', '-q', '--allow-empty', '-m', `c${index}`);
    const tip = git('rev-parse', 'HEAD');
    const walk = await landFirstParentWalk(join(work, '.git'), tip);
    expect(walk).toHaveLength(4);
    expect(walk?.[0]).toBe(tip);
  });
});
