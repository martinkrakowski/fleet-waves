// One generated table: every marker of a supervisor directory (meta, plan, pid, ended) is broken in every way its
// grammar forbids, and every reading script (the per-job read, the batched read and the re-attach of a repeated start)
// must give exactly its fail-closed answer, and the supervisor's own reference is read by none of the job scripts; the unbroken directory gives the ordinary answers.

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DetachedGateJobs, type DetachedPollRequest } from '../DetachedGateJobs.helper.js';
import { sequenceSupervisorRef, type SequenceCommand } from '../GateSequence.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH = 'e5'.repeat(12);
const RUN = 'c3'.repeat(32);
const HEAD = 'ab'.repeat(20);
const WORKTREE = '/work tree';
const nowSec = (): number => Math.floor(Date.now() / 1000);

type MarkerName = 'meta' | 'plan' | 'pid' | 'ended';

interface Fixture {
  readonly started: number;
  readonly values: Record<MarkerName, string | null>;
}

const fixture = (withPid: boolean, withEnded: boolean): Fixture => {
  const started = nowSec() - 2;
  return {
    started,
    values: {
      meta: `${String(started)} ${String(started + 600)} ${RUN}\n`,
      plan: `2 ${HEAD} ${RUN} ${WORKTREE}\n`,
      pid: withPid ? '999999\n' : null,
      ended: withEnded ? `done ${String(started + 1)} 2\n` : null,
    },
  };
};

/** Every way a marker can break its grammar; `null` is a missing marker (only a violation for the meta and the plan). */
const violations = (started: number): Record<MarkerName, readonly (string | null)[]> => {
  const s = String(started);
  const d = String(started + 600);
  const meta = (a: string): string => `${a}\n`;
  return {
    meta: [
      null,
      '',
      meta(`${s} ${d}`),
      meta(`${s} ${d} ${RUN} extra`),
      meta(`x ${d} ${RUN}`),
      meta(`${s} x ${RUN}`),
      meta(`${s} ${s} ${RUN}`),
      meta(`${s} ${String(started - 1)} ${RUN}`),
      meta(`${s} ${d} ${'c3'.repeat(31)}`),
      meta(`${s} ${d} ${'d4'.repeat(32)}`),
      meta(`${s} ${d} ${RUN.toUpperCase()}`),
      `${s} ${d} ${RUN}\n${s} ${d} ${RUN}\n`,
      `${s} ${d} ${RUN}\n\n`,
      `${s} ${d} ${RUN}`,
    ],
    plan: [
      null,
      '',
      `2 ${HEAD} ${RUN}\n`,
      `x ${HEAD} ${RUN} ${WORKTREE}\n`,
      `0 ${HEAD} ${RUN} ${WORKTREE}\n`,
      `21 ${HEAD} ${RUN} ${WORKTREE}\n`,
      `2 ${'ab'.repeat(19)} ${RUN} ${WORKTREE}\n`,
      `2 ${'ab'.repeat(21)} ${RUN} ${WORKTREE}\n`,
      `2 ${HEAD} ${'c3'.repeat(31)} ${WORKTREE}\n`,
      `2 ${HEAD} ${'d4'.repeat(32)} ${WORKTREE}\n`,
      `2 ${HEAD} ${RUN} relative\n`,
      `2 ${HEAD} ${RUN} ${WORKTREE}\n2 ${HEAD} ${RUN} ${WORKTREE}\n`,
      `2 ${HEAD} ${RUN} ${WORKTREE}\n\n`,
      `2 ${HEAD} ${RUN} ${WORKTREE}`,
    ],
    pid: ['', 'abc\n', '1 2\n', '99999999999\n', '123\n\n', '123\n456\n', '123'],
    ended: [
      '',
      'done\n',
      'done 1\n',
      'bogus 1 2\n',
      'done x 2\n',
      'done 1 2 3 4\n',
      'done 1 2\n\n',
      'done 1 2\nx\n',
      'done 1 2',
    ],
  };
};

describe('GateSequence marker grammar', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let jobs: DetachedGateJobs;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-seq-grammar-'));
    root = join(base, 'state');
    mkdirSync(root);
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const sdir = (): string => join(root, sequenceSupervisorRef(HASH));
  const ref = (index: number): string => `${HASH}-c${String(index)}`;
  const write = (values: Record<MarkerName, string | null>): void => {
    rmSync(sdir(), { recursive: true, force: true });
    mkdirSync(sdir(), { mode: 0o700 });
    for (const [name, content] of Object.entries(values)) {
      if (content !== null) {
        writeFileSync(join(sdir(), name), content);
      }
    }
  };
  const commands = (): SequenceCommand[] =>
    [0, 1].map((index) => ({ ref: ref(index), timeoutSeconds: 30, argv: ['sh', '-c', 'true'], key: randomBytes(32).toString('hex') }));
  const readRequest = (): DetachedPollRequest => ({
    jobRef: ref(1),
    mode: 'read',
    key: 'd4'.repeat(32),
    timeoutMs: 60_000,
    argv: ['true'],
    maxOutputBytes: 1_000_000,
  });
  /** The three answers of the three reading scripts for the directory as written. */
  const answers = async (): Promise<{ perJob: string; batch: string | undefined; start: string; supervisor: string; supervisorRow: string | undefined }> => {
    const perJob = (await jobs.poll(readRequest())).state;
    const supervisor = (await jobs.poll({ ...readRequest(), jobRef: ref(900) })).state;
    const batch = await jobs.readStatuses([HASH]);
    const start = await jobs.startSequence({ keyHash: HASH, runId: RUN, headSha: HEAD, worktree: WORKTREE, commands: commands() });
    return {
      perJob,
      batch: batch.ok ? batch.statuses.get(ref(1))?.state : 'refused',
      supervisor,
      supervisorRow: batch.ok ? batch.statuses.get(ref(900))?.state : 'refused',
      start: start.ok ? 'started' : start.reason,
    };
  };

  it('gives the ordinary answers for the unbroken directory', async () => {
    write(fixture(false, false).values);
    expect(await answers()).toEqual({ perJob: 'queued', batch: 'QUEUED', start: 'started', supervisor: 'unreachable', supervisorRow: undefined });
    write(fixture(true, false).values);
    expect(await answers()).toEqual({ perJob: 'notrun', batch: 'NOTRUN', start: 'sequence-not-running', supervisor: 'unreachable', supervisorRow: undefined });
    write(fixture(true, true).values);
    expect(await answers()).toEqual({ perJob: 'notrun', batch: 'NOTRUN', start: 'sequence-ended', supervisor: 'unreachable', supervisorRow: undefined });
  }, 60_000);

  it('never reads a command directory that holds a plan as an ordinary job, and leaves the other jobs of the batch alone', async () => {
    const other = 'f6'.repeat(12);
    for (const kind of ['file', 'link', 'fifo'] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const odd = join(root, ref(0));
      mkdirSync(odd, { mode: 0o700 });
      const started = nowSec() - 2;
      writeFileSync(join(odd, 'meta'), `${String(started)} ${String(started + 600)} ${RUN}\n`);
      writeFileSync(join(odd, 'pid'), '999999\n');
      if (kind === 'file') {
        writeFileSync(join(odd, 'plan'), `2 ${HEAD} ${RUN} ${WORKTREE}\n`);
      } else if (kind === 'link') {
        symlinkSync(join(base, 'nowhere'), join(odd, 'plan'));
      } else {
        execFileSync('mkfifo', [join(odd, 'plan')]);
      }
      const normal = join(root, `${other}-c0`);
      mkdirSync(normal, { mode: 0o700 });
      writeFileSync(join(normal, 'meta'), `${String(started)} ${String(started + 600)} ${RUN}\n`);
      writeFileSync(join(normal, 'pid'), '999999\n');
      expect((await jobs.poll({ ...readRequest(), jobRef: ref(0) })).state, kind).toBe('unreachable');
      const batch = await jobs.readStatuses([HASH, other]);
      expect(batch.ok && batch.statuses.get(ref(0)), kind).toBeUndefined();
      expect(batch.ok && batch.statuses.get(`${other}-c0`)?.state, kind).toBe('DIED');
    }
  }, 60_000);

  for (const marker of ['meta', 'plan', 'pid', 'ended'] as const) {
    it(`answers the fail-closed word of every script for every broken ${marker}`, async () => {
      const base0 = fixture(marker === 'pid' || marker === 'ended', marker === 'ended');
      const cases = violations(base0.started)[marker];
      expect(cases.length).toBeGreaterThan(6);
      for (const content of cases) {
        if (content === null && (marker === 'pid' || marker === 'ended')) {
          continue;
        }
        write({ ...base0.values, [marker]: content });
        expect(await answers(), `${marker} ${JSON.stringify(content)}`).toEqual({
          perJob: 'unreachable',
          batch: undefined,
          start: 'sequence-exists-other-run',
          supervisor: 'unreachable',
          supervisorRow: undefined,
        });
      }
    }, 240_000);
  }
});
