import { describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { PinnedCommitReadAdapter } from '../PinnedCommitReadAdapter.adapter.js';

const REQUEST = { repositoryPath: '/srv/fleet-v2', commit: 'a'.repeat(40), path: 'docs/notes.md' };

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (exitCode: number): CommandRunResult => ({ exitCode, signal: null, stdout: '', stderr: '' });

type Mode = '-t' | '-s' | 'blob' | 'commit' | 'ls-tree' | 'log';

function modeOf(argv: readonly string[]): Mode {
  if (argv.includes('ls-tree')) return 'ls-tree';
  if (argv.includes('log')) return 'log';
  if (argv.at(-2) === '-t' && !argv.at(-1)?.includes(':')) return 'commit';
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

const HAPPY = { commit: ok('commit\n'), '-t': ok('blob\n'), '-s': ok('5\n'), blob: ok('hello') };
const MISSING = { '-t': failed(128), commit: ok('commit\n'), 'ls-tree': ok('') };

describe('PinnedCommitReadAdapter', () => {
  it('the blob read uses the read-only git prefix', async () => {
    const { adapter, recorded } = scripted(HAPPY);
    expect(await adapter.readText(REQUEST)).toEqual({ status: 'read', text: 'hello' });
    expect(recorded.map((argv) => argv.at(-2))).toEqual(['-t', '-t', '-s', 'blob']);
    expect(recorded[0]?.at(-1)).toBe(REQUEST.commit);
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
    }
    for (const argv of recorded.slice(1)) {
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
    for (const answers of [{}, { commit: ok('commit\n') }, { ...HAPPY, '-s': failed(1) }, { ...HAPPY, blob: failed(128) }]) {
      expect(await scripted(answers).adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
    }
    expect(await scripted({ ...MISSING, '-t': { ...failed(128), error: 'spawn' } }).adapter.readKind(REQUEST)).toBe('unreadable');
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
    expect(await scripted({ ...HAPPY, '-t': ok('blob\n') }).adapter.readKind(REQUEST)).toBe('blob');
    expect(await scripted({ ...HAPPY, '-t': ok('tree\n') }).adapter.readKind(REQUEST)).toBe('tree');
    expect(await scripted(MISSING).adapter.readKind(REQUEST)).toBe('absent');
    expect(await scripted(MISSING).adapter.readText(REQUEST)).toEqual({ status: 'absent' });
    expect(await scripted({ ...HAPPY, '-t': ok('commit\n') }).adapter.readKind(REQUEST)).toBe('unreadable');
  });

  it('refuses every read when the pinned id is not a commit object', async () => {
    for (const commit of [ok('tree\n'), ok('tag\n'), ok('blob\n'), failed(128)]) {
      for (const answers of [HAPPY, MISSING]) {
        const { adapter, recorded } = scripted({ ...answers, commit });
        expect(await adapter.readKind(REQUEST)).toBe('unreadable');
        expect(await adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
        expect(recorded.every((argv) => argv.at(-1) === REQUEST.commit)).toBe(true);
      }
    }
  });

  it('keeps exit 128 unreadable unless the tree has no entry for the path', async () => {
    const doubts = [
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
    expect(over.recorded.map((argv) => argv.at(-2))).toEqual(['-t', '-t', '-s']);
    const limit = scripted({ ...HAPPY, '-s': ok(`${1024 * 1024}\n`) });
    expect(await limit.adapter.readText(REQUEST)).toEqual({ status: 'read', text: 'hello' });
  });

  it('refuses a size that does not parse', async () => {
    for (const size of ['', 'x', '-1', '1.5']) {
      expect(await scripted({ ...HAPPY, '-s': ok(size) }).adapter.readText(REQUEST)).toEqual({ status: 'unreadable' });
    }
  });

  const SEARCH = { repositoryPath: REQUEST.repositoryPath, commit: REQUEST.commit, token: 'BA-3a' };
  const HIT = { commit: ok('commit\n'), log: ok(`${'b'.repeat(40)}\n`) };

  it('the search argv is one grep pattern', async () => {
    const { adapter, recorded } = scripted(HIT);
    expect(await adapter.commitMentionsToken(SEARCH)).toBe('mentioned');
    const argv = recorded.at(-1) ?? [];
    expect(argv.slice(0, 20)).toEqual(recorded[0]?.slice(0, 20));
    expect(argv.slice(20)).toEqual([
      'log',
      REQUEST.commit,
      '-i',
      '--extended-regexp',
      '-n',
      '1',
      '--format=%H',
      '--no-show-signature',
      '--grep',
      '(^|[^A-Za-z0-9-])BA-3a($|[^A-Za-z0-9-])',
    ]);
    expect(argv.filter((part) => part === '--grep')).toHaveLength(1);
    expect(argv.slice(0, -1).filter((part) => /[|;]/.test(part))).toEqual([]);
  });

  it('an empty search answer is not mentioned', async () => {
    expect(await scripted({ ...HIT, log: ok('') }).adapter.commitMentionsToken(SEARCH)).toBe('not-mentioned');
  });

  it('a failed or unparsed search is unreadable', async () => {
    const answers = [failed(128), ok('warning'), { ...ok(''), error: 'spawn' }];
    for (const log of answers) {
      expect(await scripted({ ...HIT, log }).adapter.commitMentionsToken(SEARCH)).toBe('unreadable');
    }
  });

  it('a search from an id that is not a commit runs no log', async () => {
    const { adapter, recorded } = scripted({ ...HIT, commit: ok('tree\n') });
    expect(await adapter.commitMentionsToken(SEARCH)).toBe('unreadable');
    expect(recorded.filter((argv) => argv.includes('log'))).toEqual([]);
  });

  it('searches a token of 128 characters and runs no git for 129', async () => {
    const { adapter, recorded } = scripted(HIT);
    expect(await adapter.commitMentionsToken({ ...SEARCH, token: `A${'1'.repeat(128)}` })).toBe('unreadable');
    expect(recorded).toEqual([]);
    expect(await adapter.commitMentionsToken({ ...SEARCH, token: `A${'1'.repeat(127)}` })).toBe('mentioned');
  });

  it('a malformed dependency id never reaches git', async () => {
    const { adapter, recorded } = scripted(HIT);
    for (const token of ['', 'ba-1', 'BA', '-BA1', 'BA-1|x', 'BA-1;x', 'BA-1.*', 'BA-1\nx']) {
      expect(await adapter.commitMentionsToken({ ...SEARCH, token })).toBe('unreadable');
    }
    expect(await adapter.commitMentionsToken({ ...SEARCH, commit: 'HEAD' })).toBe('unreadable');
    expect(await adapter.commitMentionsToken({ ...SEARCH, repositoryPath: 'relative' })).toBe('unreadable');
    expect(recorded).toEqual([]);
  });
});
