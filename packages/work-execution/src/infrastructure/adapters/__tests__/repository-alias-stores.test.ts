import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createChainRecord } from '../../../domain/chain-records.js';
import { sameMergeQueueIdentity } from '../../../domain/merge-queue-records.js';
import { pullRequestLinkKey } from '../../../domain/entities/PullRequestLink.js';
import { ChainRepositoryAdapter } from '../ChainRepositoryAdapter.adapter.js';
import { LanePlanRepositoryAdapter } from '../LanePlanRepositoryAdapter.adapter.js';
import { MergeQueueRepositoryAdapter } from '../MergeQueueRepositoryAdapter.adapter.js';
import { MergeRecordRepositoryAdapter } from '../MergeRecordRepositoryAdapter.adapter.js';

const OLD = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const NEW = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const HEAD = 'a'.repeat(40);
const SHA = '0123456789abcdef0123456789abcdef01234567';

function deadline(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

describe('stores accept either repository slug on read', () => {
  let stateDir: string;
  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-alias-'));
  });
  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  it('merge queue: an entry stored under one slug is listed by a query under the other, digest unchanged', async () => {
    const adapter = new MergeQueueRepositoryAdapter({ stateDir });
    const created = await adapter.enqueueMergeEntry({
      repository: OLD, pullRequest: 5, headOid: HEAD, tier: 2, enqueuedBy: 'cli', runId: null,
      entryId: '01JB' + '1'.padStart(22, '0'), successorEntryId: '01JB' + '2'.padStart(22, '0'),
      enqueuedAtIso: '2026-11-16T09:00:00.000Z', deadlineIso: deadline(),
    });
    expect(created.outcome).toBe('created');
    const viaOld = await adapter.listMergeEntries({ repository: OLD, deadlineIso: deadline() });
    const viaNew = await adapter.listMergeEntries({ repository: NEW, deadlineIso: deadline() });
    expect(viaOld).toHaveLength(1);
    expect(viaNew).toEqual(viaOld);
    expect(viaNew[0]?.repository).toEqual(OLD);
    const other = await adapter.listMergeEntries({ repository: { owner: 'martinkrakowski', repo: 'fleet-v2-extra' }, deadlineIso: deadline() });
    expect(other).toHaveLength(0);
    if (created.outcome === 'created') {
      expect(sameMergeQueueIdentity(created.record, { ...created.record, repository: NEW })).toBe(true);
    }
  });

  it('pull-request links: a link stored under one slug is found under the other', async () => {
    const adapter = new LanePlanRepositoryAdapter({ stateDir });
    const record = {
      version: 1 as const, repository: 'martinkrakowski/fleet-v2', number: 9, projectId: 'p', planId: 'plan', laneId: 'A1',
      source: 'sidecar' as const, linkedAtIso: '2026-10-27T12:00:00.000Z',
    };
    const saved = await adapter.savePullRequestLink(record);
    expect(saved.outcome).toBe('saved');
    expect((await adapter.findPullRequestLink('martinkrakowski/fleet-waves', 9))?.laneId).toBe('A1');
    expect((await adapter.findPullRequestLink('martinkrakowski/fleet-v2', 9))?.laneId).toBe('A1');
    expect(await adapter.findPullRequestLink('martinkrakowski/fleet-v2-extra', 9)).toBeNull();
    // The same pull request under the other slug is the same link: recording it again does not make a second one.
    const again = await adapter.savePullRequestLink({ ...record, repository: 'martinkrakowski/fleet-waves' });
    expect(again.outcome).toBe('unchanged');
    expect(await adapter.listPullRequestLinks()).toHaveLength(1);
    expect(pullRequestLinkKey({ repository: 'martinkrakowski/fleet-v2', number: 9 })).toBe(
      pullRequestLinkKey({ repository: 'martinkrakowski/fleet-waves', number: 9 }),
    );
  });

  it('merge records: a record stored under one slug is found under the other', async () => {
    const adapter = new MergeRecordRepositoryAdapter({ stateDir });
    const saved = await adapter.saveMergeRecord({
      schemaVersion: 1, repository: 'martinkrakowski/fleet-v2', number: 3, headSha: HEAD,
      mergedAtIso: '2026-11-05T10:00:00.000Z', firstSeenAtIso: '2026-11-05T10:01:00.000Z',
      source: 'forge-observation', merger: 'unknown',
    });
    expect(saved.outcome).not.toBe('refused');
    expect((await adapter.findMergeRecord('martinkrakowski/fleet-waves', 3))?.repository).toBe('martinkrakowski/fleet-v2');
    expect(await adapter.findMergeRecord('martinkrakowski/fleet-v2-extra', 3)).toBeNull();
  });

  it('chains: a chain stored under the earlier slug file is read, listed and updated under the other slug', async () => {
    const created = createChainRecord({ repository: OLD, chainName: 'c1', expectedHeadSha: SHA, actionKey: 'chain-start-1', createdAtIso: '2026-11-05T10:00:00.000Z' });
    if (!created.ok) throw new Error('setup');
    // A pre-alias store: the record file is named by the earlier slug's key.
    const key = createHash('sha256').update(`${OLD.owner}/${OLD.repo}/c1`).digest('hex');
    await fs.mkdir(path.join(stateDir, 'chains'), { recursive: true });
    await fs.writeFile(path.join(stateDir, 'chains', `${key}.json`), `${JSON.stringify(created.record, null, 2)}\n`);
    const adapter = new ChainRepositoryAdapter({ stateDir });
    const read = await adapter.readChain({ repository: NEW, chainName: 'c1', deadlineIso: deadline() });
    expect(read).toEqual({ status: 'ok', record: created.record });
    const outcome = await adapter.recordChainOutcome({
      repository: NEW, chainName: 'c1', actionKey: 'chain-start-1', expectedRevision: 1, state: 'started', reason: null, deadlineIso: deadline(),
    } as never);
    expect(outcome).toEqual({ outcome: 'recorded' });
    const files = await fs.readdir(path.join(stateDir, 'chains'));
    expect(files).toEqual([`${key}.json`]);
    const again = await adapter.readChain({ repository: OLD, chainName: 'c1', deadlineIso: deadline() });
    expect(again.status === 'ok' && again.record.revision).toBe(2);
  });
});
