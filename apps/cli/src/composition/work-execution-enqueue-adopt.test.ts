import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LAND_ADOPTION_MAX_BYTES, type MergeQueueEnqueueCommand } from '@fleet/work-execution';

import type { readJsonRecord } from '../composition.js';
import { composeExecution, type ComposeExecutionInput } from './work-execution.js';

const REPOSITORY = { owner: 'fleet', repo: 'v2' };
const SLUG = 'fleet/v2';
const PR = 7;
const HEAD = 'a'.repeat(40);

function digestOf(spelling: string): string {
  return createHash('sha256').update(spelling).digest('hex');
}

function adoptionFile(stateDir: string, slug: string): string {
  return path.join(stateDir, 'land-adoptions', `${digestOf(slug)}-${PR}.json`);
}

function recordText(slug: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    repositoryDigest: digestOf(slug),
    pullRequest: PR,
    baseBranch: 'main',
    tier: 0,
    reviewedHeadOid: HEAD,
    receiptDigest: null,
    receiptKind: null,
    receiptModelFamily: null,
    reviewedPaths: ['src/a.ts'],
    ownerOk: [],
    adopter: 'orchestrator',
    adoptedAtIso: '2026-12-12T11:00:00.000Z',
    status: 'adopted',
    ...overrides,
  });
}

function command(overrides: Partial<MergeQueueEnqueueCommand> = {}): MergeQueueEnqueueCommand {
  return {
    repository: REPOSITORY,
    pullRequest: PR,
    headOid: HEAD,
    tier: 0,
    enqueuedBy: 'cli',
    runId: null,
    entryId: '01JB0000000000000000000000',
    successorEntryId: '01JB0000000000000000000001',
    enqueuedAtIso: '2026-11-01T12:00:00.000Z',
    deadlineIso: '2999-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function composedExecution(stateDir?: string) {
  const input = {
    stateDir,
    evidence: {},
    knowledge: {},
    coordination: {},
    attemptLookup: {},
    readJsonRecord: (() => ({})) as typeof readJsonRecord,
    executorForHostName: () => ({ ok: false, reason: 'unconfigured' }),
  } as unknown as ComposeExecutionInput;
  return composeExecution(input).execution;
}

function composedEnqueue(stateDir?: string) {
  return composedExecution(stateDir).enqueueMerge;
}

async function writeAdoption(stateDir: string, slug: string, text: string): Promise<void> {
  await fs.mkdir(path.join(stateDir, 'land-adoptions'), { recursive: true });
  await fs.writeFile(adoptionFile(stateDir, slug), text, 'utf8');
}

describe('composed enqueue live-adoption guard', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-enqueue-adopt-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('the composed enqueue refuses a live adoption and leaves its file unchanged', async () => {
    const text = recordText(SLUG, { mode: 'live' });
    await writeAdoption(stateDir, SLUG, text);
    const useCase = composedEnqueue(stateDir);

    await expect(useCase.enqueue(command())).resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
    expect(await fs.readFile(adoptionFile(stateDir, SLUG), 'utf8')).toBe(text);
    await expect(fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });

    // Not a constant refusal: the adoption path's own enqueuer goes to the queue.
    const adopted = await useCase.enqueue(command({
      enqueuedBy: 'adopt',
      entryId: '01JB0000000000000000000002',
      successorEntryId: '01JB0000000000000000000003',
    }));
    expect(adopted.outcome).toBe('created');
    expect(await fs.readFile(adoptionFile(stateDir, SLUG), 'utf8')).toBe(text);
  });

  it('the composed enqueue refuses hostile stored adoption text', async () => {
    const valid = JSON.parse(recordText(SLUG, { mode: 'shadow' })) as Record<string, unknown>;
    const omit = (key: string): string => {
      const copy = { ...valid };
      delete copy[key];
      return JSON.stringify(copy);
    };
    const withKey = (key: string): string =>
      JSON.stringify(valid).replace('{', `{${JSON.stringify(key)}:{},`);
    const cases: readonly [string, string][] = [
      ['unparseable text', '{not json'],
      ['bytes over the repository limit', recordText(SLUG, { mode: 'shadow' }).padEnd(LAND_ADOPTION_MAX_BYTES + 1, ' ')],
      ['null', 'null'],
      ['a missing field', omit('status')],
      ['a wrong type', JSON.stringify({ ...valid, pullRequest: String(PR) })],
      ['an unknown key', JSON.stringify({ ...valid, extra: 1 })],
      ['a __proto__ key', withKey('__proto__')],
      ['a constructor key', withKey('constructor')],
      ['a prototype key', withKey('prototype')],
      ['an array-like value where an array is declared', JSON.stringify({ ...valid, reviewedPaths: { 0: 'src/a.ts', length: 1 } })],
      ['an unknown schema version', JSON.stringify({ ...valid, schemaVersion: 9 })],
    ];
    const useCase = composedEnqueue(stateDir);
    for (const [label, text] of cases) {
      await writeAdoption(stateDir, SLUG, text);
      await expect(useCase.enqueue(command()), label)
        .resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
      expect(await fs.readFile(adoptionFile(stateDir, SLUG), 'utf8'), label).toBe(text);
    }
  });

  it('the composed enqueue refuses a live adoption under the other repository name', async () => {
    const current = 'martinkrakowski/fleet-waves';
    const earlier = 'martinkrakowski/fleet-v2';
    await writeAdoption(stateDir, earlier, recordText(earlier, { mode: 'live' }));
    const [owner, repo] = current.split('/');
    await expect(composedEnqueue(stateDir).enqueue(command({ repository: { owner, repo } })))
      .resolves.toEqual({ outcome: 'refused', reason: 'adopted-live' });
  });

  it('the composed enqueue admits a missing or shadow adoption and works without a state directory', async () => {
    const useCase = composedEnqueue(stateDir);
    await expect(useCase.enqueue(command())).resolves.toMatchObject({ outcome: 'created' });
    await writeAdoption(stateDir, SLUG, recordText(SLUG, { mode: 'shadow' }));
    // A different head on the same pull request reaches the queue and supersedes the first entry.
    await expect(useCase.enqueue(command({
      headOid: 'b'.repeat(40),
      entryId: '01JB0000000000000000000004',
      successorEntryId: '01JB0000000000000000000005',
    }))).resolves.toMatchObject({ outcome: 'supersedes' });

    await expect(composedEnqueue().enqueue(command())).resolves.toMatchObject({ outcome: 'created' });
  });

  it('the composed import leaves out what the composed enqueue refuses, without any landAdoption setting', async () => {
    const otherPr = 8;
    const otherHead = 'b'.repeat(40);
    const rows: readonly [string, string | null, 'would-import' | 'adopted-live' | 'adoption-unreadable', boolean][] = [
      ['no file', null, 'would-import', false],
      ['shadow', recordText(SLUG, { mode: 'shadow' }), 'would-import', false],
      ['live', recordText(SLUG, { mode: 'live' }), 'adopted-live', true],
      ['text that is no JSON', '{not json', 'adoption-unreadable', true],
    ];
    for (const [label, text, disposition, refused] of rows) {
      const importDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-import-adopt-'));
      const enqueueDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-enqueue-adopt-'));
      try {
        await fs.writeFile(
          path.join(importDir, 'queue'),
          `${PR} ${HEAD} main\n${otherPr} ${otherHead} main\n`,
          'utf8',
        );
        if (text !== null) {
          await writeAdoption(importDir, SLUG, text);
          await writeAdoption(enqueueDir, SLUG, text);
        }

        const dry = await composedExecution(importDir).importTrainState.importTrainState({
          repository: REPOSITORY,
          stateDir: importDir,
          apply: false,
        });
        expect(dry, label).toMatchObject({
          outcome: 'dry-run',
          wouldImport: disposition === 'would-import' ? 2 : 1,
        });
        expect(dry.outcome === 'dry-run' ? dry.keys : [], label).toEqual([
          { pullRequest: PR, headOid: HEAD, base: 'main', source: 'queue', disposition },
          { pullRequest: otherPr, headOid: otherHead, base: 'main', source: 'queue', disposition: 'would-import' },
        ]);

        const enqueued = await composedEnqueue(enqueueDir).enqueue(command());
        expect(enqueued.outcome === 'refused', label).toBe(refused);
      } finally {
        await fs.rm(importDir, { recursive: true, force: true });
        await fs.rm(enqueueDir, { recursive: true, force: true });
      }
    }
  });
});
