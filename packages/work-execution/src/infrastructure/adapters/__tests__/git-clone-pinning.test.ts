import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import {
  CLONE_GIT_CONFIG_PINS,
  CLONE_HELPER_KEYS_SOURCE,
  CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS,
  CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS,
  checkCloneConfigTrusted,
  findUntrustedCloneConfigKeys,
  pinnedLocalGitArgv,
  pinnedRemoteGitArgv,
} from '../GitClonePinning.helper.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { PrepareLaneWorktreeRequest } from '../../../application/ports/out/WorkspacePort.out-port.js';

const BASE = 'a'.repeat(40);
const CLONE = '/tmp/fleet-example-clone';
const WORKTREE = '/tmp/fleet-example-worktrees/0123abcdef0123abcdef0123abcdef01';
const BRANCH = 'fleet/run-01JB0000000000000000000000';

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4097,
  host: null,
  hostName: 'lane-host-example',
  agent: null,
  model: null,
  variant: null,
};

const request: PrepareLaneWorktreeRequest = {
  clonePath: CLONE,
  worktreePath: WORKTREE,
  branch: BRANCH,
  baseCommit: BASE,
  recordedHost: RECORDED_HOST,
};

const ok = (stdout = ''): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (exitCode: number): CommandRunResult => ({ exitCode, signal: null, stdout: '', stderr: '' });

const CONFIG_ARGV = pinnedLocalGitArgv(CLONE, ['config', '-z', '--local', '--includes', '--name-only', '--list']);

interface Call {
  readonly argv: string[];
  readonly options: CommandRunOptions | undefined;
}

/** An executor that records every call and answers through a function. */
function recordingExecutor(answer: (argv: string[]) => CommandRunResult | Promise<CommandRunResult>) {
  const calls: Call[] = [];
  const executor: CommandExecutorPort = {
    async run(argv, options) {
      calls.push({ argv: [...argv], options });
      return await answer([...argv]);
    },
  };
  const adapter = new WorkspaceAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }),
  });
  return { adapter, calls };
}

const names = (...keys: string[]): string => keys.map((key) => key + '\0').join('');

describe('pinned argv builders', () => {
  it('builds a local call with the local environment and the five config pins', () => {
    expect(pinnedLocalGitArgv('/x', ['status'])).toEqual([
      'env', 'GIT_ALLOW_PROTOCOL=none', 'GIT_NO_LAZY_FETCH=1', 'GIT_TERMINAL_PROMPT=0',
      'GIT_NO_REPLACE_OBJECTS=1', 'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
      'git', '-C', '/x',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=ssh',
      '-c', 'safe.bareRepository=explicit', '-c', 'log.showSignature=false',
      'status',
    ]);
    expect(CLONE_GIT_CONFIG_PINS).toHaveLength(10);
  });

  it('builds fetch and ls-remote with the remote environment and the upload-pack option', () => {
    const fetchArgv = pinnedRemoteGitArgv('/x', 'fetch', ['--quiet', 'origin']);
    expect(fetchArgv).toEqual([
      'env', 'GIT_ALLOW_PROTOCOL=file:https:ssh', 'GIT_NO_LAZY_FETCH=1', 'GIT_TERMINAL_PROMPT=0',
      'GIT_NO_REPLACE_OBJECTS=1', 'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
      'git', '-C', '/x',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=ssh',
      '-c', 'safe.bareRepository=explicit', '-c', 'log.showSignature=false',
      'fetch', '--upload-pack=git-upload-pack', '--no-auto-maintenance', '--no-recurse-submodules',
      '--quiet', 'origin',
    ]);
    const lsRemote = pinnedRemoteGitArgv('/x', 'ls-remote', ['origin']);
    expect(lsRemote.slice(-3)).toEqual(['ls-remote', '--upload-pack=git-upload-pack', 'origin']);
    expect(lsRemote).not.toContain('--no-auto-maintenance');
  });

  it('builds push with the fixed receive-pack, no hooks and no submodule recursion, and no upload-pack', () => {
    const push = pinnedRemoteGitArgv('/x', 'push', ['origin', 'a'.repeat(40) + ':refs/heads/fleet/run-1']);
    expect(push).toEqual([
      'env', 'GIT_ALLOW_PROTOCOL=file:https:ssh', 'GIT_NO_LAZY_FETCH=1', 'GIT_TERMINAL_PROMPT=0',
      'GIT_NO_REPLACE_OBJECTS=1', 'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
      'git', '-C', '/x',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.sshCommand=ssh',
      '-c', 'safe.bareRepository=explicit', '-c', 'log.showSignature=false',
      'push', '--receive-pack=git-receive-pack', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', '--no-signed',
      'origin', 'a'.repeat(40) + ':refs/heads/fleet/run-1',
    ]);
    expect(push).not.toContain('--upload-pack=git-upload-pack');
  });

  it('refuses push targets, refspecs, mirror and push options only when the push key patterns are passed', () => {
    const names = ['remote.origin.pushurl', 'remote.origin.push', 'remote.origin.mirror', 'push.pushoption'].join('\0');
    expect(findUntrustedCloneConfigKeys(names)).toEqual([]);
    expect(findUntrustedCloneConfigKeys(names, CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS)).toHaveLength(4);
    expect(findUntrustedCloneConfigKeys('remote.origin.url\0push.default', CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS)).toEqual([]);
  });
});

describe('start-path argv equals its pinned argv', () => {
  it('pins rev-parse, cat-file, fetch and worktree add of prepareLaneWorktree', async () => {
    let catFileRuns = 0;
    const { adapter, calls } = recordingExecutor((argv) => {
      if (argv[0] === 'test') return failed(1);
      const sub = argv[argv.indexOf('log.showSignature=false') + 1];
      if (sub === 'config') return ok();
      if (sub === 'rev-parse') return failed(1);
      if (sub === 'cat-file') return catFileRuns++ === 0 ? failed(1) : ok();
      return ok();
    });
    expect(await adapter.prepareLaneWorktree!(request)).toEqual({ outcome: 'prepared' });
    const gitCalls = calls.map((call) => call.argv).filter((argv) => argv[0] === 'env');
    expect(gitCalls).toEqual([
      CONFIG_ARGV,
      pinnedLocalGitArgv(CLONE, ['rev-parse', '--verify', '--quiet', `refs/heads/${BRANCH}`]),
      pinnedLocalGitArgv(CLONE, ['cat-file', '-e', `${BASE}^{commit}`]),
      pinnedRemoteGitArgv(CLONE, 'fetch', ['--quiet', 'origin']),
      pinnedLocalGitArgv(CLONE, ['cat-file', '-e', `${BASE}^{commit}`]),
      pinnedLocalGitArgv(CLONE, ['worktree', 'add', '-b', BRANCH, WORKTREE, BASE]),
    ]);
  });

  it('pins rev-parse, status and worktree list of an already prepared worktree', async () => {
    const { adapter, calls } = recordingExecutor((argv) => {
      if (argv[0] === 'test') return ok();
      const sub = argv[argv.indexOf('log.showSignature=false') + 1];
      if (sub === 'rev-parse') return ok(`${WORKTREE}\n${BASE}\n${BRANCH}\n`);
      if (sub === 'worktree') return ok(`worktree ${CLONE}\n\nworktree ${WORKTREE}\n`);
      return ok();
    });
    expect(await adapter.prepareLaneWorktree!(request)).toEqual({ outcome: 'already-prepared' });
    const gitCalls = calls.map((call) => call.argv).filter((argv) => argv[0] === 'env');
    expect(gitCalls).toContainEqual(
      pinnedLocalGitArgv(WORKTREE, ['rev-parse', '--show-toplevel', 'HEAD', '--abbrev-ref', 'HEAD']),
    );
    expect(gitCalls).toContainEqual(
      pinnedLocalGitArgv(WORKTREE, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty']),
    );
    expect(gitCalls).toContainEqual(pinnedLocalGitArgv(CLONE, ['worktree', 'list', '--porcelain']));
    expect(calls.every((call) => call.argv[0] !== 'git')).toBe(true);
  });

  it('pins ls-remote of resolveBaseTip', async () => {
    const tip = 'b'.repeat(40);
    const { adapter, calls } = recordingExecutor((argv) =>
      argv.includes('ls-remote') ? ok(`${tip}\trefs/heads/main\n`) : ok(),
    );
    const result = await adapter.resolveBaseTip!({ clonePath: CLONE, baseBranch: 'main', recordedHost: RECORDED_HOST });
    expect(result).toEqual({ outcome: 'resolved', tip });
    expect(calls.map((call) => call.argv)).toEqual([
      CONFIG_ARGV,
      pinnedRemoteGitArgv(CLONE, 'ls-remote', ['--exit-code', 'origin', 'refs/heads/main']),
    ]);
  });
});

describe('clone configuration key check', () => {
  it('passes the measured key set, including branch names that resemble keys', () => {
    const measured = names(
      'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
      'remote.origin.url', 'remote.origin.fetch',
      'branch.proxy.remote', 'branch.proxy.merge',
      'branch.alias.remote', 'branch.alias.merge',
      'branch.fleet/run.with.dots.remote', 'branch.fleet/run.with.dots.merge',
    );
    expect(findUntrustedCloneConfigKeys(measured)).toEqual([]);
  });

  it('anchors every pattern', () => {
    for (const pattern of CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS) {
      expect(pattern.flags).toContain('i');
      expect(pattern.source.startsWith('^')).toBe(true);
      expect(pattern.source.endsWith('$')).toBe(true);
      // Every top-level alternative (outside any group) is anchored at both ends.
      const alternatives: string[] = [];
      let depth = 0;
      let current = '';
      for (const char of pattern.source) {
        if (char === '(') depth += 1;
        if (char === ')') depth -= 1;
        if (char === '|' && depth === 0) {
          alternatives.push(current);
          current = '';
        } else {
          current += char;
        }
      }
      alternatives.push(current);
      for (const alternative of alternatives) {
        expect(alternative.startsWith('^'), alternative).toBe(true);
        expect(alternative.endsWith('$'), alternative).toBe(true);
      }
    }
  });

  it('does not match a forbidden name embedded in a longer name', () => {
    for (const key of ['core.sshcommand', 'extensions.worktreeconfig', 'credential.helper', 'include.path', 'gc.recentobjectshook']) {
      expect(findUntrustedCloneConfigKeys(names(key)), key).toHaveLength(1);
      expect(findUntrustedCloneConfigKeys(names(`x${key}`)), `x${key}`).toEqual([]);
      expect(findUntrustedCloneConfigKeys(names(`${key}x`)), `${key}x`).toEqual([]);
    }
  });

  it('refuses keys whose subsection holds line breaks and masks them', () => {
    const breaks = ['\r', '\n', '\u2028', '\u2029', 'a\r\nb'];
    for (const br of breaks) {
      const sub = `x${br}y`;
      const cases: Array<[string, string]> = [
        [`filter.${sub}.smudge`, 'filter.<sub>.smudge'],
        [`filter.${sub}.clean`, 'filter.<sub>.clean'],
        [`url.ssh://h/a${br}b.insteadof`, 'url.<sub>.insteadof'],
        [`url.ssh://h/a${br}b.pushinsteadof`, 'url.<sub>.pushinsteadof'],
        [`http.https://h/${br}p.proxy`, 'http.<sub>.proxy'],
        [`remote.n${br}m.promisor`, 'remote.<sub>.promisor'],
      ];
      for (const [key, masked] of cases) {
        const found = findUntrustedCloneConfigKeys(names(key));
        expect(found, JSON.stringify(key)).toEqual([masked]);
        expect(found.join('')).not.toContain(sub);
      }
    }
  });

  it('masks a url subsection with dots and a credential part', () => {
    expect(
      findUntrustedCloneConfigKeys(names('url.https://user:TOK.en@Host/A.b.insteadof')),
    ).toEqual(['url.<sub>.insteadof']);
  });

  it('keeps the first pattern equal to the helper keys of the lane diff check script', () => {
    const scriptPath = fileURLToPath(new URL('../../../../../../scripts/lane-diff-check.sh', import.meta.url));
    const script = readFileSync(scriptPath, 'utf8');
    const match = /^HELPER_KEYS='([^']*)'$/m.exec(script);
    expect(match).not.toBeNull();
    expect(CLONE_HELPER_KEYS_SOURCE).toBe(match![1]);
    expect(CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS[0]!.source).toBe(match![1]);
  });

  it('refuses each added key family', () => {
    const untrusted = [
      'extensions.worktreeConfig',
      'gc.recentObjectsHook',
      'fetch.bundleURI',
      'http.proxy',
      'remote.origin.promisor',
      'filter.lfs.smudge',
      'submodule.sub.update',
      'remote.origin.proxy',
      'protocol.ext.allow',
      'core.sshCommand',
      'credential.helper',
    ];
    for (const key of untrusted) {
      expect(findUntrustedCloneConfigKeys(names(key)), key).toHaveLength(1);
    }
  });

  it('reports masked lowercase names, deduplicated and capped at 16, never a value', () => {
    expect(
      findUntrustedCloneConfigKeys(
        names('Remote.Secret-Name.promisor', 'remote.other.promisor', 'pager.Evil', 'core.sshCommand'),
      ),
    ).toEqual(['remote.<sub>.promisor', 'pager.<cmd>', 'core.sshcommand']);
    const many = names(...Array.from({ length: 40 }, (_, i) => `http.key${i}`));
    expect(findUntrustedCloneConfigKeys(many)).toHaveLength(16);
  });
});

describe('checkCloneConfigTrusted', () => {
  it('reads only names with the pinned argv and the 1 MiB buffer cap', async () => {
    const calls: Call[] = [];
    const executor: CommandExecutorPort = {
      async run(argv, options) {
        calls.push({ argv: [...argv], options });
        return ok();
      },
    };
    expect(await checkCloneConfigTrusted(executor, CLONE, 1000)).toEqual({ outcome: 'trusted' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual(CONFIG_ARGV);
    expect(calls[0]!.options).toEqual({ timeoutMs: 1000, maxBufferBytes: 1_048_576 });
  });

  it('refuses with the key name unknown on a buffer overrun', async () => {
    const executor: CommandExecutorPort = {
      async run() {
        return { exitCode: null, signal: null, stdout: '', stderr: '', error: 'overrun', errorCode: 'max-buffer' };
      },
    };
    expect(await checkCloneConfigTrusted(executor, CLONE, 1000)).toEqual({
      outcome: 'refused', reason: 'clone-config-untrusted', keys: ['unknown'],
    });
  });

  it('reads a failed, unanswered or throwing read as unknown', async () => {
    const answers: CommandRunResult[] = [
      failed(128),
      { exitCode: null, signal: null, stdout: '', stderr: '' },
      { exitCode: 0, signal: null, stdout: '', stderr: '', error: 'spawn failed' },
    ];
    for (const answer of answers) {
      const executor: CommandExecutorPort = { async run() { return answer; } };
      expect(await checkCloneConfigTrusted(executor, CLONE, 1000)).toEqual({ outcome: 'unknown' });
    }
    const throwing: CommandExecutorPort = { async run() { throw new Error('timed out'); } };
    expect(await checkCloneConfigTrusted(throwing, CLONE, 1000)).toEqual({ outcome: 'unknown' });
  });
});

describe('WorkspaceAdapter start path with an untrusted clone configuration', () => {
  const untrustedAnswer = (argv: string[]): CommandRunResult =>
    argv.join(' ') === CONFIG_ARGV.join(' ') ? ok(names('remote.name.promisor')) : ok();

  it('refuses prepareLaneWorktree before any other command runs', async () => {
    const { adapter, calls } = recordingExecutor(untrustedAnswer);
    expect(await adapter.prepareLaneWorktree!(request)).toEqual({
      outcome: 'refused', reason: 'clone-config-untrusted', keys: ['remote.<sub>.promisor'],
    });
    expect(calls.map((call) => call.argv)).toEqual([CONFIG_ARGV]);
  });

  it('refuses resolveBaseTip before ls-remote runs', async () => {
    const { adapter, calls } = recordingExecutor(untrustedAnswer);
    const result = await adapter.resolveBaseTip!({ clonePath: CLONE, baseBranch: 'main', recordedHost: RECORDED_HOST });
    expect(result).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted', keys: ['remote.<sub>.promisor'] });
    expect(calls.map((call) => call.argv)).toEqual([CONFIG_ARGV]);
  });

  it('reads a failed configuration read as unknown without fetch or ls-remote', async () => {
    const { adapter, calls } = recordingExecutor((argv) =>
      argv.join(' ') === CONFIG_ARGV.join(' ') ? failed(128) : ok(),
    );
    expect(await adapter.prepareLaneWorktree!(request)).toEqual({ outcome: 'unknown' });
    expect(
      await adapter.resolveBaseTip!({ clonePath: CLONE, baseBranch: 'main', recordedHost: RECORDED_HOST }),
    ).toEqual({ outcome: 'unknown' });
    expect(calls.every((call) => call.argv.join(' ') === CONFIG_ARGV.join(' '))).toBe(true);
  });

  it('refuses a malformed request before any executor call', async () => {
    const { adapter, calls } = recordingExecutor(() => ok());
    expect(await adapter.prepareLaneWorktree!({ ...request, clonePath: 'relative/clone' })).toEqual({
      outcome: 'refused', reason: 'invalid-request',
    });
    expect(
      await adapter.resolveBaseTip!({ clonePath: 'relative/clone', baseBranch: 'main', recordedHost: RECORDED_HOST }),
    ).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toEqual([]);
  });
});
