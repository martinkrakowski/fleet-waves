import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ShadowLedgerFileAdapter, type ShadowLedgerEntry } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runnersCommand } from '../runners.js';
import { reportShadowPull, SHADOW_PULL_REQUIRED_PASSES } from '../shadow-pull-report.js';

const START = Date.parse('2026-12-22T10:00:00.000Z');
const at = (ms: number): string => new Date(START + ms).toISOString();
type Result = { state: 'refused' | 'completed' | 'timeout' | 'lost' | 'unknown'; outcome: string; reason: string };
const HEALTHY: Result = { state: 'refused', outcome: 'refused', reason: 'shadow-mode-not-launched' };

/** One submitted job; `ms` is its submit time. */
function job(n: number, ms: number, result: Result | null = HEALTHY, runnerId = 'runner-1'): ShadowLedgerEntry[] {
  const jobId = `attempt-${n}.s1`;
  const ids = { jobId, leaseId: `${jobId}.l1`, epoch: n };
  const seat = { agent: 'lane', model: 'provider/model-1', variant: null };
  return [
    {
      kind: 'shadow-pending', ...ids, attemptId: `attempt-${n}`, runId: 'run-1', runnerId, baseCommit: 'a'.repeat(40), sshSessionId: `ses_${n}`,
      at: at(ms), repository: 'org/repo', worktree: '/work/a', briefRef: '/work/a/brief.md', seat, timeoutSeconds: 60,
    },
    { kind: 'shadow-submitted', ...ids, at: at(ms) },
    ...(result === null ? [] : [{ kind: 'shadow-result', jobId, ...result, at: at(ms + 1_000) } as const]),
  ];
}
const passes = (count: number, first = 1): ShadowLedgerEntry[] =>
  Array.from({ length: count }, (_, index) => job(first + index, (first + index) * 60_000)).flat();
const NOW = START + 100 * 60_000;
const report = (entries: ShadowLedgerEntry[]) => reportShadowPull(entries, 'runner-1', NOW);

describe('shadow pull report', () => {
  it('is enough at the required number of healthy passes and not before', () => {
    expect(report(passes(SHADOW_PULL_REQUIRED_PASSES))).toEqual({
      runnerId: 'runner-1', outcome: 'enough', healthyPasses: 20, requiredPasses: 20, alarms: 0, endedBy: null, skipped: {},
    });
    expect(report(passes(SHADOW_PULL_REQUIRED_PASSES - 1))).toMatchObject({ outcome: 'not-enough', healthyPasses: 19 });
    expect(report([])).toMatchObject({ outcome: 'not-enough', healthyPasses: 0 });
  });

  it('jobs of one pass count once', () => {
    const together = Array.from({ length: 25 }, (_, index) => job(index + 1, index * 50)).flat();
    expect(report(together)).toMatchObject({ outcome: 'not-enough', healthyPasses: 1 });
  });

  it('a pass counts only when every job in it is healthy', () => {
    const other: Result = { state: 'timeout', outcome: 'timeout', reason: 'cancel-cancelled' };
    for (const mixed of [[HEALTHY, other], [other, HEALTHY]]) {
      const pass = mixed.flatMap((result, index) => job(30 + index, 30 * 60_000 + index * 50, result));
      expect(report([...passes(25), ...pass])).toMatchObject({ outcome: 'not-enough', healthyPasses: 0, endedBy: 'timeout:cancel-cancelled' });
    }
    const young = [...job(30, 100 * 60_000 - 1_000), ...job(31, 100 * 60_000 - 950, null)];
    expect(report([...passes(25), ...young])).toMatchObject({ outcome: 'enough', healthyPasses: 25 });
  });

  it('any other end starts the count again', () => {
    const others: Result[] = [
      { state: 'refused', outcome: 'refused', reason: 'shadow-brief-unavailable' },
      { state: 'refused', outcome: 'not-submitted', reason: 'submit-not-admitted' },
      { state: 'timeout', outcome: 'timeout', reason: 'cancel-cancelled' },
      { state: 'lost', outcome: 'lost', reason: 'status-not-found' },
    ];
    for (const other of others) {
      const entries = [...passes(30), ...job(31, 31 * 60_000, other), ...passes(3, 32)];
      expect(report(entries)).toMatchObject({ outcome: 'not-enough', healthyPasses: 3, endedBy: `${other.state}:${other.reason}` });
    }
  });

  it('a job that started is an alarm, however many healthy passes follow', () => {
    const launched: Result[] = [
      { state: 'completed', outcome: 'started', reason: 'none' },
      { state: 'completed', outcome: 'other', reason: 'none' },
      { state: 'unknown', outcome: 'started', reason: 'none' },
    ];
    for (const started of launched) {
      expect(report([...job(1, 60_000, started), ...passes(40, 2)])).toMatchObject({ outcome: 'alarm', alarms: 1, healthyPasses: 40 });
    }
  });

  it('a job without a result is not counted while it is young, and ends the count when it is old', () => {
    expect(report([...passes(20), ...job(21, 100 * 60_000 - 1_000, null)])).toMatchObject({ outcome: 'enough', healthyPasses: 20 });
    expect(report([...passes(20), ...job(21, 21 * 60_000, null)])).toMatchObject({ outcome: 'not-enough', healthyPasses: 0, endedBy: 'open:no-result' });
  });

  it("another runner's jobs are not counted, and skipped starts are listed", () => {
    const skipped: ShadowLedgerEntry = { kind: 'shadow-skipped', attemptId: 'attempt-1', reason: 'runner-busy', sshSessionId: 'ses_1', at: at(0) };
    const entries = [...passes(2), skipped, { ...skipped, attemptId: 'attempt-9' }, ...job(40, 40 * 60_000, { state: 'completed', outcome: 'started', reason: 'none' }, 'runner-2')];
    expect(report(entries)).toMatchObject({ healthyPasses: 2, alarms: 0, skipped: { 'runner-busy': 1 } });
  });

  it('a job recorded for two runners counts for the first one only', () => {
    const [pending, ...rest] = job(1, 60_000);
    const entries = [pending!, { ...pending!, runnerId: 'runner-2' } as ShadowLedgerEntry, ...rest];
    expect(reportShadowPull(entries, 'runner-1', NOW).healthyPasses).toBe(1);
    expect(reportShadowPull(entries, 'runner-2', NOW).healthyPasses).toBe(0);
  });

  describe('runners shadow', () => {
    let dir = '';
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-report-'));
      register('runner-1');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function register(...runnerIds: string[]): void {
      const runners = runnerIds.map((runnerId) => ({ runnerId, host: `host-of-${runnerId}`, leaseScope: 'scope-1', credentialFile: '/runner/credential' }));
      writeFileSync(join(dir, 'registry.json'), JSON.stringify({ schemaVersion: 1, runners }));
    }

    async function run(args: readonly string[], stateDir: string | undefined = dir): Promise<{ code: number; out: string }> {
      let out = '';
      const io = { stdout: (text: string) => void (out += text), stderr: (text: string) => void (out += text) };
      const env = { FLEET_RUNNER_REGISTRY_PATH: join(dir, 'registry.json') };
      const code = await runnersCommand(['shadow', ...args], io, { env, ...(stateDir === '' ? {} : { stateDir }) });
      return { code, out };
    }

    it('prints one report per registered runner and exits 1 until every one has enough', async () => {
      const ledger = new ShadowLedgerFileAdapter({ stateDir: dir });
      const entry = job(1, 0)[0] as Extract<ShadowLedgerEntry, { kind: 'shadow-pending' }>;
      const { attemptId, runId, runnerId, baseCommit, sshSessionId, at: startedAt, repository, worktree, briefRef, seat, timeoutSeconds } = entry;
      const recorded = await ledger.appendPending({ attemptId, runId, runnerId, baseCommit, sshSessionId, at: startedAt, repository, worktree, briefRef, seat, timeoutSeconds });
      if (!recorded.ok) throw new Error(recorded.reason);
      const { jobId, leaseId, epoch } = recorded.entry;
      await ledger.appendSubmitted({ jobId, leaseId, epoch, at: at(0) });
      await ledger.appendResult({ jobId, ...HEALTHY, at: at(1_000) });
      const text = await run([]);
      expect(text).toEqual({ code: 1, out: 'runner-1 not-enough healthy=1/20 alarms=0 ended-by=none skipped=none\n' });
      expect(JSON.parse((await run(['--json'])).out)).toMatchObject({ outcome: 'read', runners: [{ runnerId: 'runner-1', healthyPasses: 1 }] });
    });

    it('exits 0 only when every registered runner has enough', async () => {
      mkdirSync(join(dir, 'shadow-pull'));
      const rows = (runnerId: string, first: number): ShadowLedgerEntry[] =>
        Array.from({ length: SHADOW_PULL_REQUIRED_PASSES }, (_, index) => job(first + index, (first + index) * 60_000, HEALTHY, runnerId)).flat();
      const write = (entries: ShadowLedgerEntry[]) => writeFileSync(join(dir, 'shadow-pull', 'ledger.jsonl'), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      write(rows('runner-1', 1));
      expect((await run([])).code).toBe(0);
      for (const order of [['runner-1', 'runner-2'], ['runner-2', 'runner-1']]) {
        register(...order);
        expect((await run([])).code, order.join()).toBe(1);
      }
      write([...rows('runner-1', 1), ...rows('runner-2', 30)]);
      expect((await run([])).code).toBe(0);
    });

    it('reads without creating anything', async () => {
      expect(await run([])).toMatchObject({ code: 1, out: expect.stringContaining('not-enough healthy=0/20') });
      expect(readdirSync(dir)).toEqual(['registry.json']);
      expect(await run([], join(dir, 'absent'))).toEqual({ code: 1, out: 'refused state-dir-missing\n' });
      expect(await run([], join(dir, 'registry.json'))).toEqual({ code: 1, out: 'refused state-dir-missing\n' });
      expect(readdirSync(dir)).toEqual(['registry.json']);
    });

    it('a ledger or a state directory that is not there to read is never enough', async () => {
      expect(await run([], '')).toEqual({ code: 1, out: 'refused state-dir-missing\n' });
      await new ShadowLedgerFileAdapter({ stateDir: dir }).appendSkipped({ attemptId: 'attempt-1', reason: 'runner-busy', sshSessionId: 'ses_1', at: at(0) });
      writeFileSync(join(dir, 'shadow-pull', 'ledger.jsonl'), 'not a row\n');
      expect(await run([])).toEqual({ code: 1, out: 'refused ledger-malformed\n' });
    });

    // The superuser may look into any directory.
    it.skipIf(process.getuid?.() === 0)('a state directory that may not be searched is refused with a fixed reason', async () => {
      const closed = join(dir, 'closed');
      mkdirSync(closed, { mode: 0o600 });
      expect(await run([], closed)).toEqual({ code: 1, out: 'refused ledger-unreadable\n' });
      expect(await run(['--json'], closed)).toEqual({ code: 1, out: '{"outcome":"refused","reason":"ledger-unreadable"}\n' });
    });
  });
});
