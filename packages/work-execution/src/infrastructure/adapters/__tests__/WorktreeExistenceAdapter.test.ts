// PF2: the batched worktree existence probe, over the real shell script and real directories.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { WorktreeExistenceAdapter } from '../WorktreeExistenceAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import {
  EXISTENCE_ROUND_MAX_PATHS,
  EXISTENCE_ROUND_SCRIPT,
  existenceRoundArgv,
  isProbeablePath,
} from '../WorktreeProbeBatch.helper.js';

const runner = (hostName: string): AttemptRunnerRecord =>
  ({ kind: 'opencode', remotePort: null, host: null, hostName, agent: null, model: null, variant: null }) as AttemptRunnerRecord;

class CountingExecutor implements CommandExecutorPort {
  readonly calls: string[][] = [];
  private readonly local = new LocalExecutor();
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push([...argv]);
    return this.local.run(argv, options);
  }
}

describe('isProbeablePath and existenceRoundArgv', () => {
  it('accepts plain absolute paths and refuses everything else', () => {
    expect(isProbeablePath('/mnt/pool/work/tree-1')).toBe(true);
    for (const bad of ['', 'relative/path', '/a/../b', '/a b', '/a;rm', '/a$(x)', '/a\nb', '-rf', '/' + 'x'.repeat(1100), 5, null, undefined, {}]) {
      expect(isProbeablePath(bad)).toBe(false);
    }
  });

  it('puts every path in argv and none in the script text', () => {
    const argv = existenceRoundArgv(['/one', '/two']);
    expect(argv).toEqual(['sh', '-c', EXISTENCE_ROUND_SCRIPT, 'sh', '/one', '/two']);
    expect(EXISTENCE_ROUND_SCRIPT).not.toContain('/one');
  });

  it('refuses an empty batch, an unprobeable path and an oversized batch', () => {
    expect(existenceRoundArgv([])).toBeNull();
    expect(existenceRoundArgv(['/ok', 'bad'])).toBeNull();
    expect(existenceRoundArgv(Array.from({ length: EXISTENCE_ROUND_MAX_PATHS + 1 }, (_, i) => `/p${i}`))).toBeNull();
  });
});

describe('WorktreeExistenceAdapter over real directories', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pf2-'));
    mkdirSync(join(root, 'present'));
    writeFileSync(join(root, 'present', '.git'), 'gitdir: elsewhere\n');
    mkdirSync(join(root, 'bare-dir'));
    mkdirSync(join(root, 'locked'));
    symlinkSync(join(root, 'nowhere'), join(root, 'dangling'));
  });
  afterAll(() => {
    try { chmodSync(join(root, 'locked'), 0o700); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  });

  const adapterOver = (executor: CommandExecutorPort) =>
    new WorktreeExistenceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });

  it('answers present, absent and unknown in request order from ONE command per host', async () => {
    const executor = new CountingExecutor();
    const answers = await adapterOver(executor).probeExistence([
      { runner: runner('h1'), worktreePath: join(root, 'present') },
      { runner: runner('h1'), worktreePath: join(root, 'missing') },
      { runner: runner('h1'), worktreePath: join(root, 'bare-dir') },
      { runner: runner('h1'), worktreePath: join(root, 'dangling') },
      { runner: runner('h1'), worktreePath: join(root, 'no-parent', 'child') },
    ]);
    expect(answers).toEqual(['present', 'absent', 'unknown', 'unknown', 'unknown']);
    expect(executor.calls).toHaveLength(1);
  });

  it('one command per host, never per run', async () => {
    const a = new CountingExecutor();
    const b = new CountingExecutor();
    const adapter = new WorktreeExistenceAdapter({
      executorForRecordedHost: (r) => ({ ok: true, executor: r?.hostName === 'a' ? a : b }),
    });
    const answers = await adapter.probeExistence([
      { runner: runner('a'), worktreePath: join(root, 'present') },
      { runner: runner('b'), worktreePath: join(root, 'missing') },
      { runner: runner('a'), worktreePath: join(root, 'missing') },
      { runner: runner('b'), worktreePath: join(root, 'present') },
    ]);
    expect(answers).toEqual(['present', 'absent', 'absent', 'present']);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });

  it('splits a host batch past the round cap into rounds', async () => {
    const executor = new CountingExecutor();
    const requests = Array.from({ length: EXISTENCE_ROUND_MAX_PATHS + 3 }, (_, i) => ({
      runner: runner('h'),
      worktreePath: join(root, i % 2 === 0 ? 'present' : 'missing'),
    }));
    const answers = await adapterOver(executor).probeExistence(requests);
    expect(executor.calls).toHaveLength(2);
    expect(answers).toHaveLength(requests.length);
    expect(answers.every((answer, i) => answer === (i % 2 === 0 ? 'present' : 'absent'))).toBe(true);
  });

  it('an unresolvable host or an unprobeable path is unknown and runs nothing', async () => {
    const executor = new CountingExecutor();
    const adapter = new WorktreeExistenceAdapter({
      executorForRecordedHost: (r) => (r?.hostName === 'gone' ? { ok: false, reason: 'no such host' } : { ok: true, executor }),
    });
    const answers = await adapter.probeExistence([
      { runner: runner('gone'), worktreePath: join(root, 'missing') },
      { runner: runner('h'), worktreePath: 'relative' },
      { runner: runner('h'), worktreePath: '/a/../b' },
    ]);
    expect(answers).toEqual(['unknown', 'unknown', 'unknown']);
    expect(executor.calls).toHaveLength(0);
  });

  it('a failed command, a short stream or a malformed stream is unknown for the whole group, never absent', async () => {
    const bad: CommandRunResult[] = [
      { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection refused' } as CommandRunResult,
      { exitCode: 0, signal: null, stdout: 'END\n', stderr: '' } as CommandRunResult,
      { exitCode: 0, signal: null, stdout: 'garbage', stderr: '' } as CommandRunResult,
      { exitCode: 0, signal: null, stdout: `WX 1 0 \nEND\n`, stderr: '' } as CommandRunResult,
    ];
    for (const result of bad) {
      const answers = await adapterOver({ run: async () => result }).probeExistence([
        { runner: runner('h'), worktreePath: join(root, 'missing') },
        { runner: runner('h'), worktreePath: join(root, 'present') },
      ]);
      expect(answers).toEqual(['unknown', 'unknown']);
    }
    const thrower = await adapterOver({ run: async () => { throw new Error('boom'); } }).probeExistence([
      { runner: runner('h'), worktreePath: join(root, 'missing') },
    ]);
    expect(thrower).toEqual(['unknown']);
  });

  it('hostile requests read as unknown and never throw', async () => {
    const executor = new CountingExecutor();
    const adapter = adapterOver(executor);
    const getter = { get worktreePath() { throw new Error('getter ran'); }, runner: runner('h') };
    const proxy = new Proxy({}, { get: () => { throw new Error('proxy ran'); } });
    const answers = await adapter.probeExistence([
      null as never,
      getter as never,
      proxy as never,
      { runner: null, worktreePath: join(root, 'missing') } as never,
      'x' as never,
    ]);
    expect(answers).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    expect(executor.calls).toHaveLength(0);
    expect(await adapter.probeExistence(null as never)).toEqual([]);
    expect(await adapter.probeExistence(new Proxy([], {}) as never)).toEqual([]);
  });
});
