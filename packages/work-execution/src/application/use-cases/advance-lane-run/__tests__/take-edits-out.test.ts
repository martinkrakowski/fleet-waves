import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../../domain/execution-records.js';
import { LocalExecutor } from '../../../../infrastructure/adapters/LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../../../../infrastructure/adapters/WorkspaceAdapter.adapter.js';
import { WorktreeRecreateAdapter } from '../../../../infrastructure/adapters/WorktreeRecreateAdapter.adapter.js';
import { takeEditsOut, type TakeEditsOutDependencies } from '../take-edits-out.js';

const HOST = { hostName: 'h' } as unknown as AttemptRunnerRecord;
const REQUEST = { worktreePath: '/w/attempt', patchPath: '/w/attempt.a.patch', recordedHost: HOST };

interface FakeAnswers {
  readonly difference?: 'none' | 'present' | 'unknown';
  readonly preserve?: 'preserved' | 'destination-exists' | 'nothing-to-preserve' | 'git-refused';
  readonly exact?: boolean;
  readonly revert?: 'applied' | 'refused' | 'unknown';
  readonly throwAt?: string;
}

/** Fake ports that record each call, with the reset and clean methods present to show they are never used. */
function fake(answers: FakeAnswers = {}) {
  const calls: string[] = [];
  const call = (name: string, self: unknown, owner: unknown): void => {
    expect(self).toBe(owner);
    calls.push(name);
    if (answers.throwAt === name) {
      throw new Error('failed');
    }
  };
  const preserve = answers.preserve ?? 'preserved';
  const worktreeRecovery = {
    async preserveWorktreeEdits() {
      call('preserve', this, worktreeRecovery);
      return preserve === 'preserved'
        ? { outcome: 'preserved' as const, patchPath: REQUEST.patchPath, patchBytes: 1 }
        : { outcome: 'refused' as const, reason: preserve };
    },
    async verifySavedPatchExact() {
      call('verify', this, worktreeRecovery);
      return answers.exact ?? true;
    },
    async resetWorktreeToHead() {
      calls.push('reset');
      return { outcome: 'reset' as const, headCommit: 'a'.repeat(40) };
    },
    async removeUntrackedFiles() {
      calls.push('clean');
      return { outcome: 'removed' as const };
    },
  };
  const savedEdits = {
    async readStagedDifference() {
      call('read', this, savedEdits);
      const outcome = answers.difference ?? 'none';
      return outcome === 'unknown' ? { outcome, reason: 'unread' } : { outcome };
    },
    async revertSavedPatch() {
      call('revert', this, savedEdits);
      const outcome = answers.revert ?? 'applied';
      return outcome === 'applied' ? { outcome } : { outcome, reason: 'no' };
    },
  };
  return { calls, deps: { worktreeRecovery, savedEdits } };
}

describe('takeEditsOut', () => {
  it('asks, saves, compares and takes out, in that order', async () => {
    const { calls, deps } = fake();
    expect(await takeEditsOut(deps, REQUEST)).toEqual({ kind: 'out' });
    expect(calls).toEqual(['read', 'preserve', 'verify', 'revert']);
  });

  it('returns kept without writing when a required dependency is missing', async () => {
    const { calls, deps } = fake();
    const { worktreeRecovery, savedEdits } = deps;
    const incomplete: TakeEditsOutDependencies[] = [
      { worktreeRecovery },
      { savedEdits },
      { worktreeRecovery, savedEdits: { revertSavedPatch: savedEdits.revertSavedPatch } },
      { worktreeRecovery, savedEdits: { readStagedDifference: savedEdits.readStagedDifference } },
      { savedEdits, worktreeRecovery: { preserveWorktreeEdits: worktreeRecovery.preserveWorktreeEdits } },
      { savedEdits, worktreeRecovery: { verifySavedPatchExact: worktreeRecovery.verifySavedPatchExact } },
    ];
    for (const partial of incomplete) {
      expect(await takeEditsOut(partial, REQUEST)).toEqual({ kind: 'kept' });
    }
    expect(calls).toEqual([]);
  });

  it('writes no patch when staged content differs', async () => {
    for (const answers of [{ difference: 'present' }, { difference: 'unknown' }, { throwAt: 'read' }] as const) {
      const { calls, deps } = fake(answers);
      expect(await takeEditsOut(deps, REQUEST)).toEqual({ kind: 'kept' });
      expect(calls).toEqual(['read']);
    }
  });

  it('takes nothing out when the worktree is not what the patch holds', async () => {
    const written = fake({ exact: false });
    expect(await takeEditsOut(written.deps, REQUEST)).toEqual({ kind: 'kept' });
    expect(written.calls).toEqual(['read', 'preserve', 'verify']);
    const existing = fake({ exact: false, preserve: 'destination-exists' });
    expect(await takeEditsOut(existing.deps, REQUEST)).toEqual({ kind: 'other-patch' });
    expect(existing.calls).toEqual(['read', 'preserve', 'verify']);
    for (const revert of ['refused', 'unknown'] as const) {
      expect(await takeEditsOut(fake({ revert }).deps, REQUEST)).toEqual({ kind: 'kept' });
    }
    const failed = fake({ preserve: 'git-refused' });
    expect(await takeEditsOut(failed.deps, REQUEST)).toEqual({ kind: 'kept' });
    expect(failed.calls).toEqual(['read', 'preserve']);
    const empty = fake({ preserve: 'nothing-to-preserve' });
    expect(await takeEditsOut(empty.deps, REQUEST)).toEqual({ kind: 'nothing' });
    expect(empty.calls).toEqual(['read', 'preserve']);
  });

  it('uses a patch that is already there when it equals the worktree', async () => {
    const { calls, deps } = fake({ preserve: 'destination-exists' });
    expect(await takeEditsOut(deps, REQUEST)).toEqual({ kind: 'out' });
    expect(calls).toEqual(['read', 'preserve', 'verify', 'revert']);
  });

  it('skips preserve when alreadyPreserved is set and takes the saved patch out', async () => {
    const { calls, deps } = fake();
    const worktreeRecovery = { verifySavedPatchExact: deps.worktreeRecovery.verifySavedPatchExact.bind(deps.worktreeRecovery) };
    expect(
      await takeEditsOut({ worktreeRecovery, savedEdits: deps.savedEdits }, { ...REQUEST, alreadyPreserved: true }),
    ).toEqual({ kind: 'out' });
    expect(calls).toEqual(['read', 'verify', 'revert']);
  });

  it('never throws', async () => {
    for (const throwAt of ['read', 'preserve', 'verify', 'revert']) {
      expect(await takeEditsOut(fake({ throwAt }).deps, REQUEST)).toEqual({ kind: 'kept' });
    }
  });

  it('calls neither reset nor clean', async () => {
    for (const answers of [{}, { exact: false }, { revert: 'refused' }, { preserve: 'destination-exists' }] as const) {
      const { calls, deps } = fake(answers);
      await takeEditsOut(deps, REQUEST);
      expect(calls).not.toContain('reset');
      expect(calls).not.toContain('clean');
    }
  });
});

describe('takeEditsOut over a real git repository', () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  }

  function setup(): string {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'take-edits-out-')));
    roots.push(base);
    const clone = path.join(base, 'clone');
    const worktree = path.join(base, 'wt', 'attempt-1');
    mkdirSync(clone);
    mkdirSync(path.dirname(worktree));
    execFileSync('git', ['init', '-q', '-b', 'main', clone]);
    writeFileSync(path.join(clone, 'a.txt'), 'one\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'init');
    git(clone, 'worktree', 'add', '-q', '-b', 'lane', worktree);
    writeFileSync(path.join(worktree, 'a.txt'), 'two\n');
    return worktree;
  }

  class Recording implements CommandExecutorPort {
    readonly calls: string[][] = [];
    private readonly inner = new LocalExecutor();
    async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
      this.calls.push([...argv]);
      return this.inner.run(argv, options);
    }
  }

  function adapters(executor: CommandExecutorPort = new LocalExecutor()) {
    return {
      workspace: new WorkspaceAdapter({ executor: new LocalExecutor() }),
      savedEdits: new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) }),
    };
  }

  const requestFor = (worktreePath: string, tail: string) => ({
    worktreePath,
    patchPath: `${worktreePath}.attempt-1${tail}`,
    recordedHost: HOST,
  });
  const read = (worktree: string, name: string): string => readFileSync(path.join(worktree, name), 'utf8');

  it.each(['.outside-owned.patch', '.patch'])(
    'takes out the edit the patch holds and leaves a file written between verify and revert (%s)',
    async (tail) => {
      const worktree = setup();
      const { workspace, savedEdits } = adapters();
      const worktreeRecovery: TakeEditsOutDependencies['worktreeRecovery'] = {
        preserveWorktreeEdits: (request) => workspace.preserveWorktreeEdits(request),
        verifySavedPatchExact: async (request) => {
          const exact = await workspace.verifySavedPatchExact(request);
          expect(exact).toBe(true);
          writeFileSync(path.join(worktree, 'late.txt'), 'late\n');
          return exact;
        },
      };
      expect(await takeEditsOut({ worktreeRecovery, savedEdits }, requestFor(worktree, tail))).toEqual({ kind: 'out' });
      expect(read(worktree, 'a.txt')).toBe('one\n');
      expect(read(worktree, 'late.txt')).toBe('late\n');
    },
  );

  it.each(['.outside-owned.patch', '.patch'])(
    'keeps both edits when a file is written between preserve and verify (%s)',
    async (tail) => {
      const worktree = setup();
      const { workspace, savedEdits } = adapters();
      let reverts = 0;
      const worktreeRecovery: TakeEditsOutDependencies['worktreeRecovery'] = {
        preserveWorktreeEdits: async (request) => {
          const saved = await workspace.preserveWorktreeEdits(request);
          writeFileSync(path.join(worktree, 'late.txt'), 'late\n');
          return saved;
        },
        verifySavedPatchExact: (request) => workspace.verifySavedPatchExact(request),
      };
      const counted: TakeEditsOutDependencies['savedEdits'] = {
        readStagedDifference: (request) => savedEdits.readStagedDifference(request),
        revertSavedPatch: (request) => {
          reverts += 1;
          return savedEdits.revertSavedPatch(request);
        },
      };
      expect(await takeEditsOut({ worktreeRecovery, savedEdits: counted }, requestFor(worktree, tail))).toEqual({
        kind: 'kept',
      });
      expect(reverts).toBe(0);
      expect(read(worktree, 'a.txt')).toBe('two\n');
      expect(read(worktree, 'late.txt')).toBe('late\n');
    },
  );

  it('refuses a non-patch filename in revertSavedPatch without running git', async () => {
    const worktree = setup();
    const executor = new Recording();
    const { savedEdits } = adapters(executor);
    const refused = { outcome: 'refused', reason: 'invalid-request' };
    expect(await savedEdits.revertSavedPatch(requestFor(worktree, '.diff'))).toEqual(refused);
    expect(await savedEdits.applySavedPatch(requestFor(worktree, '.outside-owned.patch'))).toEqual(refused);
    expect(executor.calls).toEqual([]);
    expect(existsSync(path.join(worktree, 'a.txt'))).toBe(true);
    expect(read(worktree, 'a.txt')).toBe('two\n');
  });
});
