import { INSPECTION_RULES_VERSION } from '@fleet/hostd-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { WorktreePathRefusedError } from '../../../application/ports/out/WorkspacePort.out-port.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import type { HostVerbResult } from '../HostVerbs.helper.js';
import { ExecutorForHost } from '../ExecutorForHost.helper.js';
import {
  resolveRoleExecutors,
  sshOrHostdExecutor,
} from '../ExecutorSelector.adapter.js';
import { PassPhaseRecorder } from '../PassPhaseRecorder.adapter.js';
import { SshExecutor } from '../SshExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import {
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  RECORDED_OBJECTS_GIT_ENV_VARS,
} from '../GitClonePinning.helper.js';
import {
  inspectWorktreeViaVerb,
  parsePorcelainStatus,
  worktreeInspectionsEqual,
} from '../WorktreeInspectVerb.helper.js';

const ROOT = '/work/tree';
const HEAD = 'a'.repeat(40);
const STATUS = ' M src/a.ts\n?? new.txt\n?? "odd name.txt"\n';
const RESIDUE = ['.lane/brief.md', '.lane/brief-manifest.json', '.lane/notes.md'];
const EXPECTED = ['out/result.json', `${ROOT}/out/other.json`];
const PRESENT = new Set([`${ROOT}/.lane/brief.md`, `${ROOT}/out/result.json`]);

const ok = (stdout = ''): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

/** Scripted ssh answers for the commands inspectWorktree issues. */
function sshRun(calls: string[][], failOn?: string, config?: Partial<CommandRunResult>) {
  return async (argv: readonly string[]): Promise<CommandRunResult> => {
    calls.push([...argv]);
    if (argv.includes('config')) return { ...ok(), ...config };
    if (failOn !== undefined && argv.includes(failOn)) {
      return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', error: 'timeout' };
    }
    if (argv[0] === 'test') return { ...ok(), exitCode: PRESENT.has(argv[2] ?? '') ? 0 : 1 };
    if (argv.includes('ls-files')) return ok();
    if (argv.includes('rev-parse')) return ok(`${HEAD}\n`);
    if (argv.includes('status')) return ok(STATUS);
    return { exitCode: 2, signal: null, stdout: '', stderr: 'unexpected' };
  };
}

const verbAnswer = (over: Record<string, unknown> = {}): HostVerbResult =>
  ({
    ok: true,
    result: {
      head: HEAD,
      status: new TextEncoder().encode(STATUS),
      exists: [true, false, false, true, false],
      ...over,
    },
  }) as unknown as HostVerbResult;

function setup(mode: 'shadow' | 'on', answer: HostVerbResult | (() => never), sshCalls: string[][] = []) {
  const executor = new HostdExecutor({ host: 'runner', mode });
  const run = vi.spyOn(executor, 'run').mockImplementation(sshRun(sshCalls));
  const verb = vi.spyOn(executor, 'verb').mockImplementation(async () => {
    if (typeof answer === 'function') return answer();
    return answer;
  });
  const adapter = new WorkspaceAdapter({ executor });
  return { adapter, run, verb, sshCalls };
}

const request = { worktreePath: ROOT, baseCommit: HEAD, expectedArtifactPaths: EXPECTED };

async function counted<T>(work: () => Promise<T>) {
  const recorder = new PassPhaseRecorder(() => 0);
  const { timing } = await recorder.measure(work);
  const phase = timing?.phases.find((p) => p.phase === 'decide');
  return { verbFallbacks: phase?.verbFallbacks ?? 0, shadowMismatches: phase?.shadowMismatches ?? 0 };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WorkspaceAdapter.inspectWorktree over the worktree.inspect verb', () => {
  it('with a plain ssh executor inspectWorktree issues exactly the pinned commands', async () => {
    const calls: string[][] = [];
    const adapter = new WorkspaceAdapter({ executor: { run: sshRun(calls) } as CommandExecutorPort });
    const inspection = await adapter.inspectWorktree(request);
    const pinned = ['env', ...CLONE_LOCAL_GIT_ENV_VARS, ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', ROOT, ...CLONE_GIT_CONFIG_PINS];
    expect(calls.slice(0, 4)).toEqual([
      [...pinned, 'config', '-z', '--local', '--includes', '--name-only', '--list'],
      [...pinned, 'ls-files', '-z', '--stage'],
      [...pinned, 'rev-parse', 'HEAD'],
      [...pinned, '--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty'],
    ]);
    expect(calls.slice(4).map((argv) => argv.slice(0, 3).join(' '))).toEqual([
      `test -e ${ROOT}/.lane/brief.md`,
      `test -e ${ROOT}/.lane/brief-manifest.json`,
      `test -e ${ROOT}/.lane/notes.md`,
      `test -e ${ROOT}/out/result.json`,
      `test -e ${ROOT}/out/other.json`,
    ]);
    expect(inspection).toMatchObject({
      checkedOutCommit: HEAD,
      matchesBaseCommit: true,
      uncommittedPaths: ['src/a.ts'],
      untrackedPaths: ['new.txt', 'odd name.txt'],
      residueFromEarlierAttempts: ['.lane/brief.md'],
      missingExpectedArtifacts: [`${ROOT}/out/other.json`],
    });
  });

  it('in mode on, inspectWorktree reads the clone configuration once over ssh and makes one verb call', async () => {
    const { adapter, run, verb } = setup('on', verbAnswer());
    await adapter.inspectWorktree(request);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain('config');
    expect(verb).toHaveBeenCalledTimes(1);
    expect(verb).toHaveBeenCalledWith('worktree.inspect', {
      worktree: ROOT,
      existsPaths: [...RESIDUE, 'out/result.json', 'out/other.json'],
      rules: INSPECTION_RULES_VERSION,
    });
  });

  it('in mode on, the inspection built from the verb equals the one built from ssh for the same fixture', async () => {
    const viaVerb = await setup('on', verbAnswer()).adapter.inspectWorktree(request);
    const viaSsh = await new WorkspaceAdapter({ executor: { run: sshRun([]) } as CommandExecutorPort }).inspectWorktree(
      request,
    );
    expect(worktreeInspectionsEqual(viaVerb, viaSsh)).toBe(true);
    expect(viaVerb.untrackedPaths).toEqual(['new.txt', 'odd name.txt']);
  });

  it('in mode on, a transport failure falls back to ssh once and counts one fallback', async () => {
    const { adapter, verb, sshCalls } = setup('on', { ok: false, kind: 'transport', reason: 'down' });
    const { verbFallbacks, shadowMismatches } = await counted(() => adapter.inspectWorktree(request));
    expect(verb).toHaveBeenCalledTimes(1);
    expect(sshCalls).toHaveLength(9);
    expect(verbFallbacks).toBe(1);
    expect(shadowMismatches).toBe(0);
  });

  it('in mode on, an agent with other inspection rules is not used and the ssh answer is', async () => {
    const { adapter, verb, sshCalls } = setup('on', { ok: false, kind: 'refusal', code: 'invalid-args' });
    const { verbFallbacks } = await counted(async () => {
      expect((await adapter.inspectWorktree(request)).checkedOutCommit).toBe(HEAD);
    });
    expect(verb).toHaveBeenCalledTimes(1);
    expect(sshCalls).toHaveLength(9);
    expect(verbFallbacks).toBe(1);
  });

  it('in mode on, a typed refusal after the configuration check throws and makes no fallback call', async () => {
    const { adapter, run } = setup('on', { ok: false, kind: 'refusal', code: 'not-registered' } as HostVerbResult);
    const { verbFallbacks } = await counted(() => expect(adapter.inspectWorktree(request)).rejects.toThrow(/not-registered/));
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain('config');
    expect(verbFallbacks).toBe(0);
  });

  it('in mode shadow, the ssh answer is returned and a differing verb answer counts one mismatch', async () => {
    const differing = verbAnswer({ head: 'b'.repeat(40) });
    const { adapter, verb, run } = setup('shadow', differing);
    let inspection: Awaited<ReturnType<typeof adapter.inspectWorktree>> | undefined;
    const { shadowMismatches, verbFallbacks } = await counted(async () => {
      inspection = await adapter.inspectWorktree(request);
    });
    expect(inspection?.checkedOutCommit).toBe(HEAD);
    expect(verb).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalled();
    expect(shadowMismatches).toBe(1);
    expect(verbFallbacks).toBe(0);
  });

  it('in mode shadow, an agreeing verb answer counts nothing', async () => {
    const { adapter } = setup('shadow', verbAnswer());
    const { shadowMismatches } = await counted(() => adapter.inspectWorktree(request));
    expect(shadowMismatches).toBe(0);
  });

  it('in mode shadow, a verb failure changes nothing and counts nothing but the mismatch', async () => {
    for (const answer of [
      { ok: false, kind: 'transport', reason: 'x' } as HostVerbResult,
      { ok: false, kind: 'refusal', code: 'not-registered' } as HostVerbResult,
      () => {
        throw new Error('boom');
      },
    ]) {
      const { adapter, sshCalls } = setup('shadow', answer);
      let inspection: Awaited<ReturnType<typeof adapter.inspectWorktree>> | undefined;
      const { shadowMismatches, verbFallbacks } = await counted(async () => {
        inspection = await adapter.inspectWorktree(request);
      });
      expect(inspection?.checkedOutCommit).toBe(HEAD);
      expect(sshCalls).toHaveLength(9);
      expect(shadowMismatches).toBe(1);
      expect(verbFallbacks).toBe(0);
    }
  });

  it('an expected-artifact path that escapes the worktree is refused before any verb or ssh call', async () => {
    for (const mode of ['on', 'shadow'] as const) {
      const { adapter, run, verb } = setup(mode, verbAnswer());
      await expect(
        adapter.inspectWorktree({ ...request, expectedArtifactPaths: ['out/ok.json', '../escape'] }),
      ).rejects.toBeInstanceOf(WorktreePathRefusedError);
      expect(run).not.toHaveBeenCalled();
      expect(verb).not.toHaveBeenCalled();
    }
    const calls: string[][] = [];
    const plain = new WorkspaceAdapter({ executor: { run: sshRun(calls) } as CommandExecutorPort });
    await expect(plain.inspectWorktree({ ...request, expectedArtifactPaths: ['/etc/passwd'] })).rejects.toBeInstanceOf(
      WorktreePathRefusedError,
    );
    expect(calls).toHaveLength(0);
  });

  it('refuses when no executor can be resolved before any call', async () => {
    await expect(new WorkspaceAdapter().inspectWorktree(request)).rejects.toThrow(/executor/);
    const verbs = vi.fn();
    const adapter = new WorkspaceAdapter({
      executorForRecordedHost: () => ({ ok: false, reason: 'no such host' }),
    });
    await expect(
      adapter.inspectWorktree({ ...request, recordedHost: { host: 'h' } as never }),
    ).rejects.toThrow('no such host');
    expect(verbs).not.toHaveBeenCalled();
  });

  it('ssh command failure or timeout throws without returning partial inspection', async () => {
    for (const failOn of ['rev-parse', 'status', `${ROOT}/.lane/notes.md`, `${ROOT}/out/other.json`]) {
      const adapter = new WorkspaceAdapter({
        executor: { run: sshRun([], failOn) } as CommandExecutorPort,
      });
      await expect(adapter.inspectWorktree(request)).rejects.toThrow();
    }
    const fallingBack = setup('on', { ok: false, kind: 'transport', reason: 'x' });
    fallingBack.run.mockImplementation(sshRun([], 'status'));
    await expect(fallingBack.adapter.inspectWorktree(request)).rejects.toThrow(/git status/);
  });

  it('malformed verb exists length falls back in mode on and counts mismatch in mode shadow', async () => {
    const short = verbAnswer({ exists: [true] });
    const on = setup('on', short);
    const onCounts = await counted(() => on.adapter.inspectWorktree(request));
    expect(onCounts.verbFallbacks).toBe(1);
    expect(on.sshCalls).toHaveLength(9);
    const shadow = setup('shadow', short);
    const shadowCounts = await counted(() => shadow.adapter.inspectWorktree(request));
    expect(shadowCounts).toMatchObject({ shadowMismatches: 1, verbFallbacks: 0 });
  });

  it('in mode on, a path the verb contract cannot carry falls back to ssh and never throws', async () => {
    const { adapter, verb, sshCalls } = setup('on', verbAnswer());
    const many = Array.from({ length: 300 }, (_, index) => `out/f${index}.json`);
    const inspection = await adapter.inspectWorktree({ ...request, expectedArtifactPaths: many });
    expect(verb).not.toHaveBeenCalled();
    expect(sshCalls.length).toBe(4 + RESIDUE.length + many.length);
    expect(inspection.missingExpectedArtifacts).toHaveLength(many.length);
    // A dotted but contained path is normalised before it reaches the verb.
    const dotted = setup('on', verbAnswer({ exists: [true, false, false, true, false] }));
    await dotted.adapter.inspectWorktree({ ...request, expectedArtifactPaths: ['./out/result.json', 'a/../out/other.json'] });
    expect(dotted.verb).toHaveBeenCalledWith('worktree.inspect', {
      worktree: ROOT,
      existsPaths: [...RESIDUE, 'out/result.json', 'out/other.json'],
      rules: INSPECTION_RULES_VERSION,
    });
  });

  it('refuses an inspection when the clone configuration is not trusted', async () => {
    const calls: string[][] = [];
    const adapter = new WorkspaceAdapter({
      executor: { run: sshRun(calls, undefined, { stdout: 'filter.x.clean\0' }) } as CommandExecutorPort,
    });
    // The whole message: no key name, value or path is part of it.
    await expect(adapter.inspectWorktree(request)).rejects.toThrow(
      /^Unable to inspect: the clone configuration holds settings that are not trusted$/,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('config');
  });

  it('refuses an inspection when the clone configuration cannot be read', async () => {
    const unreadable: Partial<CommandRunResult>[] = [
      { exitCode: 1 },
      { exitCode: null, signal: 'SIGKILL', error: 'timeout' },
    ];
    for (const answer of unreadable) {
      const calls: string[][] = [];
      const adapter = new WorkspaceAdapter({
        executor: { run: sshRun(calls, undefined, answer) } as CommandExecutorPort,
      });
      await expect(adapter.inspectWorktree(request)).rejects.toThrow(
        /^Unable to inspect: the clone configuration could not be read$/,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('config');
    }
  });

  it('refuses before the worktree.inspect verb when the clone configuration is not trusted', async () => {
    const calls: string[][] = [];
    const executor = new HostdExecutor({ host: 'runner', mode: 'on' });
    const runner = vi.spyOn(executor, 'run').mockImplementation(sshRun(calls, undefined, { stdout: 'core.fsmonitor\0' }));
    const verbSpy = vi.spyOn(executor, 'verb').mockResolvedValue(verbAnswer());
    const adapter = new WorkspaceAdapter({ executor });
    await expect(adapter.inspectWorktree(request)).rejects.toThrow(
      'Unable to inspect: the clone configuration holds settings that are not trusted',
    );
    expect(runner).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('config');
    expect(verbSpy).not.toHaveBeenCalled();
  });

  it('runs rev-parse and status with the pinned settings', async () => {
    const calls: string[][] = [];
    const adapter = new WorkspaceAdapter({ executor: { run: sshRun(calls) } as CommandExecutorPort });
    const inspection = await adapter.inspectWorktree(request);
    expect(inspection.checkedOutCommit).toBe(HEAD);
    const gitCalls = calls.filter((argv) => argv.includes('git') && !argv.includes('config'));
    const pinned = ['env', ...CLONE_LOCAL_GIT_ENV_VARS, ...RECORDED_OBJECTS_GIT_ENV_VARS, 'git', '-C', ROOT, ...CLONE_GIT_CONFIG_PINS];
    expect(gitCalls).toEqual([
      [...pinned, 'ls-files', '-z', '--stage'],
      [...pinned, 'rev-parse', 'HEAD'],
      [...pinned, '--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--ignore-submodules=dirty'],
    ]);
  });

  it('a verb head that is not a full object id is never used', async () => {
    for (const head of ['a', 'a'.repeat(39), 'A'.repeat(40), 'g'.repeat(40), `${HEAD}0`]) {
      const { adapter, sshCalls } = setup('on', verbAnswer({ head }));
      const inspection = await adapter.inspectWorktree(request);
      expect(sshCalls).toHaveLength(9);
      expect(inspection.checkedOutCommit).toBe(HEAD);
    }
    const sha256 = 'c'.repeat(64);
    const good = await setup('on', verbAnswer({ head: sha256 })).adapter.inspectWorktree(request);
    expect(good.checkedOutCommit).toBe(sha256);
  });

  it('a verb status that is not bytes, or non-boolean exists flags, are never used', async () => {
    for (const over of [{ status: STATUS }, { exists: [true, false, false, 1, false] }, { exists: 'no' }]) {
      const { adapter, sshCalls } = setup('on', verbAnswer(over));
      await adapter.inspectWorktree(request);
      expect(sshCalls).toHaveLength(9);
    }
  });

  it('sshOrHostdExecutor and ExecutorForHost carry hostd.mode shadow and on onto the executor', () => {
    for (const mode of ['shadow', 'on'] as const) {
      const direct = sshOrHostdExecutor('lane.example', { mode });
      expect((direct as HostdExecutor).mode).toBe(mode);
      const hosts = { remote: { transport: 'ssh' as const, sshAlias: 'lane.example', roles: ['lane-runner'], runner: { kind: 'opencode' as const, port: 46000 }, hostd: { mode } } };
      const result = new ExecutorForHost({ hosts, legacyExecutor: {} as CommandExecutorPort }).executorForRecordedHost({
        kind: 'opencode',
        remotePort: 46000,
        host: 'lane.example',
        hostName: 'remote',
        agent: null,
        model: 'example-provider/example-model',
        variant: null,
      });
      if (!result.ok) throw new Error(result.reason);
      expect((result.executor as HostdExecutor).mode).toBe(mode);
    }
    expect(new HostdExecutor({ host: 'h' }).mode).toBe('shadow');
  });

  it('resolveRoleExecutors with hostd.sshAlias checks configuration on the host and routes the verb over sessionHost', async () => {
    const roles = resolveRoleExecutors({
      hosts: {
        remote: {
          transport: 'ssh',
          sshAlias: 'lane.example',
          roles: ['lane-runner'],
          hostd: { mode: 'on', sshAlias: 'agent.example' },
        },
      },
    });
    const executor = roles.worktree as HostdExecutor;
    expect(executor).toBeInstanceOf(HostdExecutor);
    expect(executor.mode).toBe('on');
    expect(executor.sshHost).toBe('lane.example');
    const run = vi.spyOn(SshExecutor.prototype, 'run').mockResolvedValue(ok());
    const verb = vi.spyOn(executor, 'verb').mockResolvedValue(verbAnswer());
    await new WorkspaceAdapter({ executor }).inspectWorktree(request);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toContain('config');
    expect(verb).toHaveBeenCalledTimes(1);
  });
});

describe('WorktreeInspectVerb helpers', () => {
  it('parsePorcelainStatus separates untracked from changed paths and unquotes', () => {
    expect(parsePorcelainStatus(STATUS)).toEqual({
      uncommittedPaths: ['src/a.ts'],
      untrackedPaths: ['new.txt', 'odd name.txt'],
    });
    expect(parsePorcelainStatus('\n')).toEqual({ uncommittedPaths: [], untrackedPaths: [] });
  });

  it('worktreeInspectionsEqual compares every field', () => {
    const base = {
      worktreePath: ROOT,
      checkedOutCommit: HEAD,
      matchesBaseCommit: true,
      uncommittedPaths: ['a'],
      untrackedPaths: [],
      residueFromEarlierAttempts: [],
      missingExpectedArtifacts: [],
    };
    expect(worktreeInspectionsEqual(base, { ...base })).toBe(true);
    for (const change of [
      { worktreePath: '/x' },
      { checkedOutCommit: 'b' },
      { matchesBaseCommit: false },
      { uncommittedPaths: ['b'] },
      { untrackedPaths: ['b'] },
      { residueFromEarlierAttempts: ['b'] },
      { missingExpectedArtifacts: ['b'] },
    ]) {
      expect(worktreeInspectionsEqual(base, { ...base, ...change })).toBe(false);
    }
  });

  it('inspectWorktreeViaVerb maps exists flags onto residue and expected paths', async () => {
    const verbs = { mode: 'on' as const, verb: vi.fn().mockResolvedValue(verbAnswer()), close: vi.fn() };
    const outcome = await inspectWorktreeViaVerb(verbs, {
      worktreePath: ROOT,
      baseCommit: HEAD,
      residueFiles: RESIDUE,
      expectedArtifactPaths: EXPECTED,
      expectedRelativePaths: ['out/result.json', 'out/other.json'],
    });
    expect(outcome).toMatchObject({
      kind: 'ok',
      inspection: { residueFromEarlierAttempts: ['.lane/brief.md'], missingExpectedArtifacts: [EXPECTED[1]] },
    });
  });
});
