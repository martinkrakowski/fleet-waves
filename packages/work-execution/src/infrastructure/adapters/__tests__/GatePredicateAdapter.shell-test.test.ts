/**
 * The one shell shape a gate may run, `sh tests/<name>.test.sh`: the adapter re-checks the shape, and the trusted
 * wrapper resolves the script's real path in the same step as the exec (real `sh`, real temp worktrees).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type { EvaluateGatePredicatesRequest } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class RealWrapperExecutor implements CommandExecutorPort {
  readonly wrapped: string[][] = [];
  async run(argv: readonly string[]): Promise<CommandRunResult> {
    if (argv[0] === 'sh' && argv[1] === '-c' && String(argv[3]).startsWith('fleet-gate')) {
      this.wrapped.push([...argv]);
      const run = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
      return { exitCode: run.status, signal: null, stdout: run.stdout, stderr: run.stderr };
    }
    if (argv[0] === 'test') return { exitCode: 1, signal: null, stdout: '', stderr: '' };
    if (argv.includes('rev-parse')) return { exitCode: 0, signal: null, stdout: HEAD + '\n', stderr: '' };
    if (argv.includes('rev-list')) return { exitCode: 0, signal: null, stdout: '2\n', stderr: '' };
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  }
}

function makeWorktree(): string {
  const root = mkdtempSync(join(tmpdir(), 'shell-test-'));
  roots.push(root);
  return root;
}

async function gate(worktree: string, argv: string[]) {
  const executor = new RealWrapperExecutor();
  let now = 0;
  const adapter = new GatePredicateAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }),
    laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }) as never,
    nowMs: () => (now += 1),
  });
  const request: EvaluateGatePredicatesRequest = {
    attemptId: 'attempt-1',
    worktreePath: worktree,
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['tests'],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv }] },
  };
  const result = await adapter.evaluateGatePredicates(request);
  if (result.outcome !== 'evaluated') throw new Error('expected evaluated, got ' + result.outcome);
  return { verdict: result.results[2]?.verdict, ran: executor.wrapped.length, detail: result.results[2] };
}

describe('GatePredicateAdapter shell test runner', () => {
  it('runs a regular script under the real tests directory and uses its exit code', async () => {
    const worktree = makeWorktree();
    mkdirSync(join(worktree, 'tests', 'sub'), { recursive: true });
    writeFileSync(join(worktree, 'tests', 'ok.test.sh'), 'exit 0\n');
    writeFileSync(join(worktree, 'tests', 'sub', 'bad.test.sh'), 'exit 3\n');
    expect((await gate(worktree, ['sh', 'tests/ok.test.sh'])).verdict).toBe('pass');
    expect((await gate(worktree, ['sh', 'tests/sub/bad.test.sh'])).verdict).toBe('fail');
  });

  it('refuses a symlinked tests directory, a symlinked subdirectory and a symlinked script, and runs nothing from them', async () => {
    const worktree = makeWorktree();
    const outside = makeWorktree();
    writeFileSync(join(outside, 'x.test.sh'), 'exit 0\n');
    symlinkSync(outside, join(worktree, 'tests'));
    const viaDir = await gate(worktree, ['sh', 'tests/x.test.sh']);
    expect(viaDir.verdict).not.toBe('pass');

    const second = makeWorktree();
    mkdirSync(join(second, 'tests'));
    symlinkSync(outside, join(second, 'tests', 'link'));
    expect((await gate(second, ['sh', 'tests/link/x.test.sh'])).verdict).not.toBe('pass');

    const third = makeWorktree();
    mkdirSync(join(third, 'tests'));
    symlinkSync(join(outside, 'x.test.sh'), join(third, 'tests', 'y.test.sh'));
    expect((await gate(third, ['sh', 'tests/y.test.sh'])).verdict).not.toBe('pass');
  });

  it('refuses a missing script', async () => {
    const worktree = makeWorktree();
    mkdirSync(join(worktree, 'tests'));
    expect((await gate(worktree, ['sh', 'tests/none.test.sh'])).verdict).not.toBe('pass');
  });

  it('never runs a shell in any other shape, even from a frozen spec that somehow carried one', async () => {
    const worktree = makeWorktree();
    mkdirSync(join(worktree, 'tests'));
    writeFileSync(join(worktree, 'tests', 'ok.test.sh'), 'exit 0\n');
    for (const argv of [
      ['sh', '-c', 'exit 0'],
      ['sh', 'tests/ok.test.sh', 'extra'],
      ['bash', 'tests/ok.test.sh'],
      ['sh', '../tests/ok.test.sh'],
    ]) {
      const outcome = await gate(worktree, argv).catch(() => null);
      expect(outcome === null || outcome.ran === 0).toBe(true);
    }
  });
});
