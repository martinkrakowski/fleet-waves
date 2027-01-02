// DT4: the `merge` CLI group — enqueue/list/drop/retry handlers.
import { createHash } from 'node:crypto';
import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import { SHADOW_IMPORT_DIGEST_PREFIX, shadowImportDigestPayload } from '@fleet/operator-coordination';
import type { CoordinationRequestRecord } from '@fleet/operator-coordination';
import { sha256HexDigest } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import { parseMergeImportFlags } from '../merge.js';
import { CliUsageError } from '../commands/payload.js';
import { newUlid } from '../ulid.js';
import {
  approvedAnswerFields,
  ephemeralOwnerKey,
  expectApprovedAnswerReadableThrough,
  writeSignedAnswer,
} from './signed-decision-fixture.js';

const HEAD_A = '0123456789abcdef0123456789abcdef01234567';
const HEAD_B = '0123456789abcdef0123456789abcdef01234568';
const HEAD_C = '0123456789abcdef0123456789abcdef01234569';

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function cli(
  runtime: ReturnType<typeof createFleetCliRuntime>,
  argv: string[],
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  const code = await runCli(argv, io, runtime);
  return { code, out: out.join(''), err: err.join('') };
}

function ulid(n: number): string {
  return '01JB' + String(n).padStart(22, '0');
}

function futureDeadline(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

type StoredQueueRow = { readonly entryId: string; readonly headOid: string; readonly state: string; readonly enqueuedBy: string; readonly enqueuedAtIso: string };
/** Read the store, not a command answer: `[headOid, state, enqueuedBy]` of each row. */
const storedRows = async (stateDir: string): Promise<StoredQueueRow[]> =>
  JSON.parse(await fs.readFile(path.join(stateDir, 'merge-queue.json'), 'utf8')) as StoredQueueRow[];
const tuples = (rows: readonly StoredQueueRow[]): Array<[string, string, string]> =>
  rows.map((r) => [r.headOid, r.state, r.enqueuedBy]);

async function seedEntry(runtime: ReturnType<typeof createFleetCliRuntime>, enqueuedBy: 'conductor' | 'adopt', headOid: string, entryId: string): Promise<void> {
  const decision = await runtime.execution.mergeQueueRepository.enqueueMergeEntry({
    repository: { owner: 'fleet', repo: 'v2' }, pullRequest: 7, headOid, tier: 2, enqueuedBy,
    runId: enqueuedBy === 'conductor' ? `run-${ulid(50)}` : null,
    entryId, successorEntryId: ulid(90),
    enqueuedAtIso: '2026-11-01T10:00:00.000Z', deadlineIso: futureDeadline(),
  });
  expect(decision.outcome).toBe('created');
}

function installationWithShadowGrant(grantId: string): FleetInstallation {
  return {
    schemaVersion: 2, forge: { mode: 'none' },
    hosts: { lane: { transport: 'local', worktreeRoot: '/srv/fleet/worktrees', roles: ['orchestrator'], runner: { kind: 'opencode', port: 46000 } } },
    daemon: { nodePath: '/srv/fleet/node/bin/node', cliPath: '/srv/fleet/cli/fleet-v2.mjs', stateDir: '/srv/fleet/state', unitDir: '/srv/fleet/units', installationFile: '/srv/fleet/fleet.json', shadow: { legacyStateDir: '/srv/fleet/legacy-state', grantId } },
  };
}

describe('merge commands (DT4)', () => {
  it('refuses a short head and an unknown tier as usage errors', async () => {
    const runtime = createFleetCliRuntime({});
    const shortHead = await cli(runtime, [
      'merge',
      'enqueue',
      '--repository',
      'fleet/v2',
      '--pull-request',
      '7',
      '--head',
      'abc',
    ]);
    expect(shortHead.code).toBe(2);
    expect(shortHead.err).toContain('merge enqueue: --head must be 40 lowercase hex characters');

    const badTier = await cli(runtime, [
      'merge',
      'enqueue',
      '--repository',
      'fleet/v2',
      '--pull-request',
      '7',
      '--head',
      HEAD_A,
      '--tier',
      'nonsense',
    ]);
    expect(badTier.code).toBe(2);
    expect(badTier.err).toContain('merge enqueue: --tier must be 0, 1 or 2');
  });

  it('refuses a malformed repository as a usage error without echoing the value', async () => {
    const runtime = createFleetCliRuntime({});
    const result = await cli(runtime, [
      'merge',
      'enqueue',
      '--repository',
      'not-a-repo',
      '--pull-request',
      '7',
      '--head',
      HEAD_A,
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('merge commands require --repository as owner/repo');
    expect(result.err).not.toContain('not-a-repo');
  });

  it('surfaces a refused drop as a non-zero outcome', async () => {
    const runtime = createFleetCliRuntime({});
    const result = await cli(runtime, ['merge', 'drop', '--entry-id', ulid(99)]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'unknown-entry' });
  });

  it('lists live entries in queue order with a head per repository', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    const queue = runtime.execution.mergeQueueRepository;

    const enqueue = async (
      repository: { owner: string; repo: string },
      pullRequest: number,
      headOid: string,
      enqueuedAtIso: string,
      entryId: string,
    ): Promise<void> => {
      const result = await queue.enqueueMergeEntry({
        repository,
        pullRequest,
        headOid,
        tier: 2,
        enqueuedBy: 'cli',
        runId: null,
        entryId,
        successorEntryId: ulid(9),
        enqueuedAtIso,
        deadlineIso: futureDeadline(),
      });
      expect(result.outcome).toBe('created');
    };

    // A terminal (dropped) entry in repo A at the earliest instant.
    await enqueue({ owner: 'fleet', repo: 'v2' }, 3, HEAD_C, '2026-11-01T08:00:00.000Z', ulid(4));
    const drop = await queue.dropMergeEntry({ entryId: ulid(4), deadlineIso: futureDeadline() });
    expect(drop.outcome).toBe('dropped');

    // Repo B at 09:00, repo A at 10:00 and 11:00.
    await enqueue({ owner: 'acme', repo: 'widget' }, 7, HEAD_C, '2026-11-01T09:00:00.000Z', ulid(1));
    await enqueue({ owner: 'fleet', repo: 'v2' }, 1, HEAD_A, '2026-11-01T10:00:00.000Z', ulid(2));
    await enqueue({ owner: 'fleet', repo: 'v2' }, 2, HEAD_B, '2026-11-01T11:00:00.000Z', ulid(3));

    const result = await cli(runtime, ['merge', 'list']);
    expect(result.code).toBe(0);
    const view = JSON.parse(result.out) as {
      entries: Array<{ entryId: string; state: string }>;
      heads: Array<{ repository: { owner: string; repo: string }; headEntryId: string | null }>;
    };
    expect(view.entries.map((entry) => entry.entryId)).toEqual([ulid(1), ulid(2), ulid(3)]);
    expect(view.entries.some((entry) => entry.state === 'dropped')).toBe(false);
    const repoAHead = view.heads.find(
      (head) => head.repository.owner === 'fleet' && head.repository.repo === 'v2',
    );
    const repoBHead = view.heads.find(
      (head) => head.repository.owner === 'acme' && head.repository.repo === 'widget',
    );
    expect(repoAHead?.headEntryId).toBe(ulid(2));
    expect(repoBHead?.headEntryId).toBe(ulid(1));

    const filtered = await cli(runtime, ['merge', 'list', '--repository', 'fleet/v2']);
    expect(filtered.code).toBe(0);
    const filteredView = JSON.parse(filtered.out) as {
      entries: Array<{ entryId: string }>;
      heads: Array<{ repository: { owner: string; repo: string }; headEntryId: string | null }>;
    };
    expect(filteredView.entries.map((entry) => entry.entryId)).toEqual([ulid(2), ulid(3)]);
    expect(filteredView.heads).toHaveLength(1);
    expect(filteredView.heads[0]?.headEntryId).toBe(ulid(2));
  });

  it.each([
    ['bare flag', ['--tier']],
    ['empty string', ['--tier=']],
    ['hex literal', ['--tier', '0x1']],
    ['explicit sign', ['--tier', '+2']],
    ['exponential', ['--tier', '1e0']],
  ])('refuses non-integer or malformed tier representation %s as usage error without echoing value', async (_, extraArgs) => {
    const runtime = createFleetCliRuntime({});
    const result = await cli(runtime, [
      'merge',
      'enqueue',
      '--repository',
      'fleet/v2',
      '--pull-request',
      '7',
      '--head',
      HEAD_A,
      ...extraArgs,
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('merge enqueue: --tier must be 0, 1 or 2');
    for (const arg of extraArgs) {
      if (arg !== '--tier' && arg !== '--tier=') {
        expect(result.err).not.toContain(arg);
      }
    }
  });

  it('quarantines and refuses a merge-queue store containing duplicate live identities on read', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });

    const liveRecordA = {
      version: 1,
      entryId: ulid(1),
      repository: { owner: 'fleet', repo: 'v2' },
      repoDigest: '0123456789ab',
      pullRequest: 7,
      headOid: HEAD_A,
      state: 'queued',
      reason: null,
      attempt: 0,
      notBeforeIso: null,
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      enqueuedBy: 'cli',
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
    };
    const liveRecordB = {
      ...liveRecordA,
      entryId: ulid(2),
      enqueuedAtIso: '2026-11-01T11:00:00.000Z',
    };

    const target = path.join(stateDir, 'merge-queue.json');
    await fs.writeFile(target, JSON.stringify([liveRecordA, liveRecordB]));

    const result = await cli(runtime, ['merge', 'list']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('duplicate live merge-queue identity');
    expect(result.err).not.toContain(HEAD_A);
    expect(result.err).not.toContain('fleet/v2');
    expect(result.err).not.toContain(ulid(1));

    const quarantineDir = path.join(stateDir, 'quarantine');
    const files = await fs.readdir(quarantineDir);
    expect(files.some((f) => f.startsWith('merge-queue.json.'))).toBe(true);
  });

  it('excludes merged and superseded entries from list while keeping parked entries', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    const queue = runtime.execution.mergeQueueRepository;

    const enqueue1 = await queue.enqueueMergeEntry({
      repository: { owner: 'fleet', repo: 'v2' },
      pullRequest: 1,
      headOid: HEAD_A,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: ulid(1),
      successorEntryId: ulid(2),
      enqueuedAtIso: '2026-11-01T10:00:00.000Z',
      deadlineIso: futureDeadline(),
    });
    expect(enqueue1.outcome).toBe('created');

    const enqueue2 = await queue.enqueueMergeEntry({
      repository: { owner: 'fleet', repo: 'v2' },
      pullRequest: 1,
      headOid: HEAD_B,
      tier: 2,
      enqueuedBy: 'cli',
      runId: null,
      entryId: ulid(3),
      successorEntryId: ulid(4),
      enqueuedAtIso: '2026-11-01T10:30:00.000Z',
      deadlineIso: futureDeadline(),
    });
    expect(enqueue2.outcome).toBe('supersedes');

    const result = await cli(runtime, ['merge', 'list']);
    expect(result.code).toBe(0);
    const view = JSON.parse(result.out) as {
      entries: Array<{ entryId: string; state: string }>;
      heads: Array<{ repository: { owner: string; repo: string }; headEntryId: string | null }>;
    };
    expect(view.entries.map((entry) => entry.entryId)).toEqual([ulid(4)]);
    expect(view.entries.some((entry) => entry.state === 'superseded')).toBe(false);
    expect(view.heads[0]?.headEntryId).toBe(ulid(4));
  });

  it('merge enqueue writes an operator entry, also for the new head that replaces a live entry of a run', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await seedEntry(runtime, 'conductor', HEAD_A, ulid(1));
    const enqueue = (head: string) => cli(runtime, ['merge', 'enqueue', '--repository', 'fleet/v2', '--pull-request', '7', '--head', head]);

    const sameHead = await enqueue(HEAD_A);
    expect(sameHead.code).toBe(0);
    expect(JSON.parse(sameHead.out)).toMatchObject({ outcome: 'duplicate' });
    expect(tuples(await storedRows(stateDir))).toEqual([[HEAD_A, 'queued', 'conductor']]);

    expect((await enqueue(HEAD_B)).code).toBe(0);
    expect(tuples(await storedRows(stateDir))).toEqual([
      [HEAD_A, 'superseded', 'conductor'],
      [HEAD_B, 'queued', 'operator'],
    ]);
  });

  it('merge drop and merge retry leave the old entry and write a new operator entry', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await seedEntry(runtime, 'adopt', HEAD_A, ulid(1));
    expect((await cli(runtime, ['merge', 'drop', '--entry-id', ulid(1)])).code).toBe(0);
    expect((await cli(runtime, ['merge', 'retry', '--entry-id', ulid(1)])).code).toBe(0);

    const rows = await storedRows(stateDir);
    expect(tuples(rows)).toEqual([[HEAD_A, 'dropped', 'adopt'], [HEAD_A, 'queued', 'operator']]);
    expect(rows[1]?.entryId).not.toBe(ulid(1));
  });

  it('merge enqueue still refuses a pull request that is adopted live', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    const digest = createHash('sha256').update('fleet/v2').digest('hex');
    await fs.mkdir(path.join(stateDir, 'land-adoptions'), { recursive: true });
    await fs.writeFile(path.join(stateDir, 'land-adoptions', `${digest}-7.json`), JSON.stringify({
      schemaVersion: 1, repositoryDigest: digest, pullRequest: 7, baseBranch: 'main', tier: 0,
      reviewedHeadOid: HEAD_A, receiptDigest: null, receiptKind: null, receiptModelFamily: null,
      reviewedPaths: ['src/a.ts'], ownerOk: [], adopter: 'orchestrator',
      adoptedAtIso: '2026-12-12T11:00:00.000Z', status: 'adopted', mode: 'live',
    }), 'utf8');

    const result = await cli(runtime, ['merge', 'enqueue', '--repository', 'fleet/v2', '--pull-request', '7', '--head', HEAD_A]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'adopted-live' });
    await expect(fs.access(path.join(stateDir, 'merge-queue.json'))).rejects.toThrow();
  });

  it('merge enqueue and merge retry make the time and the id of an entry from one reading of the clock', async () => {
    const RealDate = globalThis.Date;
    // Every reading is one millisecond after the one before it, and then, in a second run, one millisecond before it.
    for (const stepMs of [1, -1]) {
      const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-clock-'));
      tempStateDirs.push(stateDir);
      const runtime = createFleetCliRuntime({ stateDir });
      const enqueueSpy = vi.spyOn(runtime.execution.enqueueMerge, 'enqueue');
      let clockMs = RealDate.now();
      const read = (): number => (clockMs += stepMs);
      class SteppingDate extends RealDate {
        constructor(...args: [] | [number | string]) {
          if (args.length === 0) super(read()); else super(args[0]);
        }
        static override now(): number { return read(); }
      }
      globalThis.Date = SteppingDate as unknown as DateConstructor;
      try {
        const enqueue = (head: string) => cli(runtime, ['merge', 'enqueue', '--repository', 'fleet/v2', '--pull-request', '7', '--head', head]);
        expect((await enqueue(HEAD_A)).code).toBe(0);
        expect((await enqueue(HEAD_B)).code).toBe(0);
        const successor = (await storedRows(stateDir)).find((r) => r.headOid === HEAD_B)!;
        expect((await cli(runtime, ['merge', 'drop', '--entry-id', successor.entryId])).code).toBe(0);
        expect((await cli(runtime, ['merge', 'retry', '--entry-id', successor.entryId])).code).toBe(0);
      } finally {
        globalThis.Date = RealDate;
      }

      const rows = await storedRows(stateDir);
      const firstRow = rows.find((r) => r.headOid === HEAD_A)!;
      const retriedRow = rows.find((r) => r.state === 'queued' && r.headOid === HEAD_B)!;
      const timePrefix = (iso: string): string => newUlid(Date.parse(iso)).slice(0, 10);
      const clock = `clock step ${stepMs} ms`;
      expect(firstRow.entryId.slice(0, 10), clock).toBe(timePrefix(firstRow.enqueuedAtIso));
      expect(retriedRow.entryId.slice(0, 10), clock).toBe(timePrefix(retriedRow.enqueuedAtIso));
      // The stored successor keeps the enqueuedAtIso of the entry it replaces, so check both ids of each command instead.
      expect(enqueueSpy).toHaveBeenCalledTimes(2);
      for (const [command] of enqueueSpy.mock.calls) {
        const prefix = timePrefix(command.enqueuedAtIso);
        expect(command.entryId.slice(0, 10), clock).toBe(prefix);
        expect(command.successorEntryId.slice(0, 10), clock).toBe(prefix);
      }
    }
  });
});

describe('merge import (GR1b)', () => {
  it('--authority is a usage error, with or without --apply', async () => {
    const runtime = createFleetCliRuntime({});
    const withoutApply = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      '/tmp/legacy',
      '--authority',
      'owner-said-yes',
    ]);
    expect(withoutApply.code).toBe(2);
    expect(withoutApply.err).toContain('merge import does not accept --authority; use --grant and --project');

    const withApply = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      '/tmp/legacy',
      '--apply',
      '--authority',
      'owner-said-yes',
    ]);
    expect(withApply.code).toBe(2);
    expect(withApply.err).toContain('merge import does not accept --authority; use --grant and --project');
  });

  it('--apply without --grant and --project is a usage error', async () => {
    const runtime = createFleetCliRuntime({});
    const noFlags = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      '/tmp/legacy',
      '--apply',
    ]);
    expect(noFlags.code).toBe(2);
    expect(noFlags.err).toContain('merge import --apply requires --grant <id> and --project <id>');

    const onlyGrant = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      '/tmp/legacy',
      '--apply',
      '--grant',
      'grant-1',
    ]);
    expect(onlyGrant.code).toBe(2);
    expect(onlyGrant.err).toContain('merge import --apply requires --grant <id> and --project <id>');
  });

  it('refuses a getter-carrying payload without ever running the getter', () => {
    let getterCalls = 0;
    const payload: Record<string, unknown> = {
      repository: 'fleet/v2',
      legacyStateDir: '/tmp/legacy',
      apply: false,
    };
    Object.defineProperty(payload, 'grant', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'grant-1';
      },
    });
    expect(() => parseMergeImportFlags(payload)).toThrow(CliUsageError);
    expect(getterCalls).toBe(0);
  });

  it('refuses a prototype-polluting own key', () => {
    const payload = JSON.parse('{"repository":"fleet/v2","legacyStateDir":"/tmp/legacy","apply":false}') as Record<string, unknown>;
    Object.defineProperty(payload, '__proto__', { value: { apply: true }, enumerable: true, configurable: true });
    expect(() => parseMergeImportFlags(payload)).toThrow(CliUsageError);
  });

  it('a Proxy over a valid dry-run payload yields exactly the plain-data flags with no get trap', () => {
    let getTraps = 0;
    const plain = parseMergeImportFlags({
      repository: 'fleet/v2',
      legacyStateDir: '/tmp/legacy',
      apply: false,
    });
    const proxy = new Proxy({ repository: 'fleet/v2', legacyStateDir: '/tmp/legacy', apply: false }, {
      get() {
        getTraps += 1;
        return undefined;
      },
    });
    expect(parseMergeImportFlags(proxy)).toEqual(plain);
    expect(plain).toEqual({
      repository: { owner: 'fleet', repo: 'v2' },
      stateDir: '/tmp/legacy',
      apply: false,
      grantId: null,
      projectId: null,
      scheduled: false,
    });
    expect(getTraps).toBe(0);
  });

  it('a constant or identity parse would fail: apply flags are read from grant and project', () => {
    const dryRun = parseMergeImportFlags({ repository: 'fleet/v2', legacyStateDir: '/tmp/legacy', apply: false });
    expect(dryRun.apply).toBe(false);
    const applied = parseMergeImportFlags({
      repository: 'fleet/v2',
      legacyStateDir: '/tmp/legacy',
      apply: 'true',
      grant: 'grant-1',
      project: 'project-1',
    });
    expect(applied).toEqual({
      repository: { owner: 'fleet', repo: 'v2' },
      stateDir: '/tmp/legacy',
      apply: true,
      grantId: 'grant-1',
      projectId: 'project-1',
      scheduled: false,
    });
    expect(() => parseMergeImportFlags({ ...{ repository: 'fleet/v2', legacyStateDir: '/tmp/legacy', apply: true } })).toThrow(
      CliUsageError,
    );
  });

  it('real-chain unknown grant returns grant-missing exit 1 without queue or journal writes', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-import-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    const legacyStateDir = path.join(stateDir, 'legacy');

    const result = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      legacyStateDir,
      '--apply',
      '--grant',
      'grant-1',
      '--project',
      'project-1',
    ]);

    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual({ outcome: 'refused', reason: 'grant-missing' });
    // Nothing was written: no queue file, no shadow-intake journal, and the
    // never-read legacy state dir was never created.
    await expect(fs.access(path.join(stateDir, 'merge-queue.json'))).rejects.toThrow();
    await expect(fs.access(path.join(stateDir, 'shadow-intake-journal.json'))).rejects.toThrow();
    await expect(fs.access(legacyStateDir)).rejects.toThrow();
  });

  it('an approved apply returns applied and exits 0 (injected runtime)', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-import-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    // One injected runtime for the approved path: the authorization chain is
    // exercised end to end in the refused case above and in the use-case
    // tests; here only the CLI's applied plumbing is under test.
    const appliedResult = {
      outcome: 'applied',
      imported: 1,
      refused: 0,
      unknownLineNumbers: [],
      notImportableBase: 0,
      alreadyQueued: 0,
      parkedLines: 0,
      chainFiles: 0,
      batchLines: 0,
      inprogressLines: 0,
      unknownBySource: { queue: [], parked: [], inprogress: [] },
      keys: [
        { pullRequest: 42, headOid: HEAD_A, base: 'main', source: 'queue', disposition: 'would-import' },
      ],
      keysTruncated: false,
    };
    (runtime.execution as { importTrainState: unknown }).importTrainState = {
      importTrainState: async () => appliedResult,
    };

    const result = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      '/tmp/legacy',
      '--apply',
      '--grant',
      'grant-1',
      '--project',
      'project-1',
    ]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual(appliedResult);
  });

  it('a real grant-backed apply journals into shadow-intake-journal.json, never cutover-journal.json', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-merge-import-'));
    tempStateDirs.push(stateDir);
    // KEY0c1b: the runtime pins the ephemeral owner key and the approved
    // grant carries its correctly signed answer in the same stateDir.
    const ownerKey = ephemeralOwnerKey();
    const runtime = createFleetCliRuntime({ stateDir, ownerPublicKey: ownerKey.ownerPublicKey });
    const legacyStateDir = path.join(stateDir, 'legacy');
    await fs.mkdir(legacyStateDir, { recursive: true });
    await fs.writeFile(path.join(legacyStateDir, 'queue'), `42 ${HEAD_A} main\n`, 'utf8');
    // The in-progress file must exist and be readable, even empty.
    await fs.writeFile(path.join(legacyStateDir, 'inprogress'), '', 'utf8');

    // Seed an approved standing shadow-import grant bound to its digest of
    // its exact coordinates, through the real composition's repositories.
    const shadowImportGrant = { repository: { owner: 'fleet', repo: 'v2' }, expiresAtIso: futureDeadline() };
    const payload = shadowImportDigestPayload(shadowImportGrant);
    if (!payload.ok) {
      throw new Error('fixture grant coordinates must be valid');
    }
    const requestId = `${SHADOW_IMPORT_DIGEST_PREFIX}${sha256HexDigest(payload.value)}`;
    const shadowRecord: CoordinationRequestRecord = {
      id: requestId,
      projectId: 'project-1',
      kind: 'action-decision',
      actionScope: 'merge:import-shadow',
      expectedHeadSha: null,
      proposalDigest: 'prop-1',
      policyRevision: 'pol-1',
      decisionRevision: 'dec-1',
      grantId: 'grant-1',
      state: 'approved',
      deliveryStatus: 'pending',
      deliveryGapReason: null,
      revision: 1,
      consumptions: [],
      acknowledgements: [],
      createdAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
      shadowImportGrant,
    };
    await runtime.coordination.coordinationRequestRepository.saveRequest(shadowRecord);
    // KEY0c1b: the approved standing grant carries its correctly signed
    // answer under the pinned ephemeral key, read back through the runtime's
    // own decision transport.
    const fields = approvedAnswerFields(shadowRecord);
    writeSignedAnswer(stateDir, fields, ownerKey);
    await expectApprovedAnswerReadableThrough(runtime.coordination.decisionTransport, fields);

    const result = await cli(runtime, [
      'merge',
      'import',
      '--repository',
      'fleet/v2',
      '--legacy-state-dir',
      legacyStateDir,
      '--apply',
      '--grant',
      'grant-1',
      '--project',
      'project-1',
    ]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ outcome: 'applied', imported: 1 });
    // The separate shadow-intake journal exists with the intent and result.
    const shadowJournal = await fs.readFile(path.join(stateDir, 'shadow-intake-journal.json'), 'utf8');
    const entries = JSON.parse(shadowJournal) as Array<{ kind: string }>;
    expect(entries.map((entry) => entry.kind)).toEqual(['intent', 'result']);
    // The shared cutover journal was never touched by a shadow intake.
    await expect(fs.access(path.join(stateDir, 'cutover-journal.json'))).rejects.toThrow();

    // A second pull request imported by the scheduled intake also writes `cli`.
    await fs.writeFile(path.join(legacyStateDir, 'queue'), `42 ${HEAD_A} main\n43 ${HEAD_B} main\n`, 'utf8');
    const scheduledRuntime = createFleetCliRuntime({
      stateDir,
      ownerPublicKey: ownerKey.ownerPublicKey,
      installation: installationWithShadowGrant('grant-1'),
    });
    const scheduled = await cli(scheduledRuntime, ['merge', 'import', '--repository', 'fleet/v2', '--legacy-state-dir', legacyStateDir, '--apply', '--scheduled', '--project', 'project-1']);
    expect(scheduled.code).toBe(0);
    expect(JSON.parse(scheduled.out)).toMatchObject({ outcome: 'applied', imported: 1 });
    expect(tuples(await storedRows(stateDir))).toEqual([[HEAD_A, 'queued', 'cli'], [HEAD_B, 'queued', 'cli']]);
  });
});
