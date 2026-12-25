import { describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { PinnedCommitReadAdapter } from '../PinnedCommitReadAdapter.adapter.js';

const REQUEST = { repositoryPath: '/srv/fleet-v2', commit: 'a'.repeat(40), path: 'docs/notes.md' };

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (exitCode: number): CommandRunResult => ({ exitCode, signal: null, stdout: '', stderr: '' });

type Mode = '-t' | '-s' | 'blob' | 'commit' | 'ls-tree';

function modeOf(argv: readonly string[]): Mode {
  if (argv.includes('ls-tree')) return 'ls-tree';
  if (argv.at(-1) === REQUEST.commit) return 'commit';
  return argv.at(-2) as Mode;
}

/** A scripted executor that records argv and answers by the kind of git read. */
function scripted(answers: Partial<Record<Mode, CommandRunResult>>) {
  const recorded: (readonly string[])[] = [];
  const executor: CommandExecutorPort = {
    async run(argv) {
      recorded.push([...argv]);
      return answers[modeOf(argv)] ?? failed(1);
    },
  };
  return { adapter: new PinnedCommitReadAdapter({ executor }), recorded };
}

const HAPPY = { '-t': ok('blob\n'), '-s': ok('5\n'), blob: ok('hello') };
const MISSING = { '-t': failed(128), commit: ok('commit\n'), 'ls-tree': ok('') };

describe('PinnedCommitReadAdapter', () => {
  it('the blob read uses the read-only git prefix', async () => {
    const { adapter, recorded } = scripted(HAPPY);
    expect(await adapter.readText(REQUEST)).toEqual({ status: 'read', text: 'hello' });
    expect(recorded.map((argv) => argv.at(-2))).toEqual(['-t', '-s', 'blob']);
    for (const argv of recorded) {
      expect(argv.slice(0, 20)).toEqual([
        'env',
        'GIT_NO_LAZY_FETCH=1',
        'GIT_ALLOW_PROTOCOL=none',
        'GIT_TERMINAL_PROMPT=0',
        'GIT_NO_REPLACE_OBJECTS=1',
        'GIT_GRAFT_FILE=/nonexistent/fleet-v2-repository-facts-no-grafts',
        'git',
        '--no-replace-objects',
        '-c',
        'core.pager=cat',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.attributesFile=/dev/null',
        '-c',
        'protocol.allow=never',
        '-C',
        REQUEST.repositoryPath,
      ]);
      expect(argv).toContain('cat-file');
      expect(argv).not.toContain('fetch');
      expect(argv.at(-1)).toBe(`${REQUEST.commit}:${REQUEST.path}`);
    }
  });

  it('a commit that is not lowercase hex is unreadable', async () => {
    const { adapter, recorded } = scripted(HAPPY);
    for (const commit of ['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'HEAD']) {
      expect(await adapter.readKind({ ...REQUEST, commit })).toBe('unreadable');
      expect(await adapter.readText({ ...REQUEST, commit })).toEqual({ status: 'unreadable' });
    }
    expect(recorded).toEqual([]);
  });

  it('refuses an absolute, empty, dotted or control-character path without running git', async () => {
    const { adapter, recorded } = scripted(HAPPY);
    for (const path of ['', '/etc/x', '../x', 'a/../b', 'a\nb', 'a\u007fb']) {
      expect(await adapter.readKind({ ...REQUEST, path })).toBe('unreadable');
    }
    expect(recorded).toEqual([]);
  });

  it('accepts a 64 character commit', async () => {
    expect(await scripted(HAPPY).adapter.readKind({ ...REQUEST, commit: 'a'.repeat(64) })).toBe('blob');
  });

  it('refuses an empty, relative or control-character repository path without running git', async () => {
    const { adapter, recorded } = scripted(HAPPY);
    for (const repositoryPath of ['', '.', 'srv/fleet-v2', '/srv/a\nb']) {
      expect(await adapter.readKind({ ...REQUEST, repositoryPath })).toBe('unreadable');
      expect(await adapter.readText({ ...REQUEST, repositoryPath })).toEqual({ status: 'unreadable' });
    }
    expect(recorded).toEqual([]);
  });

  it('a failed git read is unreadable', async () => {
    for (const answers of [{}, { ...HAPPY, '-s': failed(1) }, { ...HAPPY, blob: failed(128) }]) {
      expect(await scripted(answers).adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
    }
    expect(await scripted({ '-t': { ...failed(128), error: 'spawn' } }).adapter.readKind(REQUEST)).toBe('unreadable');
  });

  it('reports a thrown executor as unreadable', async () => {
    const executor: CommandExecutorPort = {
      run: async () => {
        throw new Error('down');
      },
    };
    const adapter = new PinnedCommitReadAdapter({ executor });
    expect(await adapter.readKind(REQUEST)).toBe('unreadable');
  });

  it('reads blob and tree kinds, and exit 128 from the type read as absent', async () => {
    expect(await scripted({ '-t': ok('blob\n') }).adapter.readKind(REQUEST)).toBe('blob');
    expect(await scripted({ '-t': ok('tree\n') }).adapter.readKind(REQUEST)).toBe('tree');
    expect(await scripted(MISSING).adapter.readKind(REQUEST)).toBe('absent');
    expect(await scripted(MISSING).adapter.readText(REQUEST)).toEqual({ status: 'absent' });
    expect(await scripted({ '-t': ok('commit\n') }).adapter.readKind(REQUEST)).toBe('unreadable');
  });

  it('keeps exit 128 unreadable unless the commit reads and its tree has no entry for the path', async () => {
    const doubts = [
      { ...MISSING, commit: failed(128) },
      { ...MISSING, commit: ok('tree\n') },
      { ...MISSING, 'ls-tree': failed(128) },
      { ...MISSING, 'ls-tree': ok('100644 blob 0123\tdocs/notes.md\n') },
    ];
    for (const answers of doubts) {
      expect(await scripted(answers).adapter.readKind(REQUEST)).toBe('unreadable');
      expect(await scripted(answers).adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
    }
  });

  it('lists the exact path literally from the root of the tree', async () => {
    const { adapter, recorded } = scripted(MISSING);
    await adapter.readKind(REQUEST);
    expect(recorded.at(-1)?.slice(19)).toEqual([
      REQUEST.repositoryPath,
      '--literal-pathspecs',
      'ls-tree',
      '--full-tree',
      REQUEST.commit,
      '--',
      REQUEST.path,
    ]);
  });

  it('reports a blob over 1 MiB as oversized without reading its bytes', async () => {
    const over = scripted({ ...HAPPY, '-s': ok(`${1024 * 1024 + 1}\n`) });
    expect(await over.adapter.readText(REQUEST)).toEqual({ status: 'oversized' });
    expect(over.recorded.map((argv) => argv.at(-2))).toEqual(['-t', '-s']);
    const limit = scripted({ ...HAPPY, '-s': ok(`${1024 * 1024}\n`) });
    expect(await limit.adapter.readText(REQUEST)).toEqual({ status: 'read', text: 'hello' });
  });

  it('refuses a size that does not parse', async () => {
    for (const size of ['', 'x', '-1', '1.5']) {
      expect(await scripted({ ...HAPPY, '-s': ok(size) }).adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
    }
  });
});
