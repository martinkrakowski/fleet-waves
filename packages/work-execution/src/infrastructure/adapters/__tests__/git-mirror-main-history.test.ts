// Every mirror here is a real bare repository. The shared test setup switches git's automatic maintenance off.
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { pinnedGitFolderArgv } from '../GitClonePinning.helper.js';
import { GitMirrorMainHistoryAdapter } from '../GitMirrorMainHistoryAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const DIGEST = '0123456789ab';
const SECOND_DIGEST = 'fedcba987654';
const DAY = { dayStartIso: '2025-06-15T00:00:00Z', dayEndIso: '2025-06-16T00:00:00Z' };
const FETCHED_AT = '2025-06-16T00:10:00Z';
const BEFORE_DAY = '2025-06-14T23:59:59Z';
const NOON = '2025-06-15T12:00:00Z';
const MIB = 1024 * 1024;

const unknown = (reason: string) => ({ outcome: 'unknown', reason });
const direct = (sha: string | undefined, committedAtIso: string) => ({ sha, mergedHeadOid: sha, committedAtIso });
const inOneMinute = (): string => new Date(Date.now() + 60_000).toISOString();
const seconds = (iso: string): number => Date.parse(iso) / 1000;

let root: string;
let stateDir: string;
const mirrorPath = (digest: string): string => join(stateDir, 'mirrors', `${digest}.git`);

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'main-history-'));
  stateDir = join(root, 'state');
  await fs.mkdir(join(stateDir, 'mirrors'), { recursive: true });
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

/** Git without the settings of the host. */
function git(cwd: string, args: readonly string[], input: string | Buffer = ''): string {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  return execFileSync('git', [...args], { cwd, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

interface CommitSpec {
  readonly at: string;
  /** How many side branches, each of one commit on the commit before, this commit merges. */
  readonly merges?: number;
  readonly files?: readonly (readonly [path: string, content: string | Buffer])[];
}

interface Mirror {
  readonly path: string;
  /** The commits of `main`, oldest first, and the heads that were merged, in order. */
  readonly main: readonly string[];
  readonly heads: readonly string[];
}

const mainLine = (sha: string | undefined): string => `${sha}\t\tbranch 'main' of https://example.invalid/r\n`;

async function setFetchHead(mirror: string, text: string, at: string | Date = FETCHED_AT): Promise<void> {
  await fs.writeFile(join(mirror, 'FETCH_HEAD'), text);
  await fs.utimes(join(mirror, 'FETCH_HEAD'), new Date(at), new Date(at));
}

/** A mirror whose `main` holds the given commits, fetched ten minutes after the day. */
async function makeMirror(specs: readonly CommitSpec[], digest = DIGEST): Promise<Mirror> {
  const path = mirrorPath(digest);
  git(root, ['init', '-q', '--bare', '-b', 'main', path]);
  const stream: Buffer[] = [];
  const marks = { main: [] as number[], heads: [] as number[] };
  let mark = 0;
  const add = (ref: string, { at, files = [] }: CommitSpec, parents: readonly (number | undefined)[]): number => {
    mark += 1;
    const [from, ...merged] = parents.filter((parent) => parent !== undefined);
    stream.push(Buffer.from([
      `commit refs/heads/${ref}`, `mark :${mark}`, `committer t <t@example.invalid> ${seconds(at)} +0000`, 'data 0',
      ...(from === undefined ? [] : [`from :${from}`]), ...merged.map((parent) => `merge :${parent}`), '',
    ].join('\n')));
    for (const [file, content] of files) {
      stream.push(Buffer.from(`M 100644 inline ${file}\ndata ${Buffer.byteLength(content)}\n`), Buffer.from(content), Buffer.from('\n'));
    }
    return mark;
  };
  for (const spec of specs) {
    const before = marks.main.at(-1);
    const heads = Array.from({ length: spec.merges ?? 0 }, (_, index) => add(`side-${mark}-${index}`, { at: spec.at }, [before]));
    marks.heads.push(...heads);
    marks.main.push(add('main', spec, [before, ...heads]));
  }
  const marksFile = join(root, `${digest}.marks`);
  git(path, ['fast-import', '--quiet', `--export-marks=${marksFile}`], Buffer.concat(stream));
  const shas = new Map((await fs.readFile(marksFile, 'utf8')).trim().split('\n').map((line) => line.slice(1).split(' ') as [string, string]));
  const named = (list: readonly number[]): string[] => list.map((one) => shas.get(String(one)) ?? '');
  const mirror = { path, main: named(marks.main), heads: named(marks.heads) };
  await setFetchHead(path, mainLine(mirror.main.at(-1)));
  return mirror;
}

/** One second before the day, its first instant, a merge at noon, and its end. */
const wholeDay = (): Promise<Mirror> =>
  makeMirror([{ at: BEFORE_DAY }, { at: DAY.dayStartIso }, { at: NOON, merges: 1 }, { at: DAY.dayEndIso }]);

type Run = (argv: readonly string[], options?: CommandRunOptions) => Promise<CommandRunResult>;
const real = new LocalExecutor();
const printed = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
/** The real executor, but the call that holds the word gets another answer. */
const replacing = (word: string, run: Run): CommandExecutorPort => ({
  run: (argv, options) => (argv.includes(word) ? run(argv, options) : real.run(argv, options)),
});

const readDay = (change: object = {}, executor?: CommandExecutorPort) =>
  new GitMirrorMainHistoryAdapter({ stateDir, ...(executor && { executor }) })
    .readMainCommits({ repositoryDigests: [DIGEST], ...DAY, deadlineIso: inOneMinute(), ...change });
const readFiles = (commit: string | undefined, paths: readonly string[], change: object = {}, executor?: CommandExecutorPort) =>
  new GitMirrorMainHistoryAdapter({ stateDir, ...(executor && { executor }) })
    .readFilesAt({ repositoryDigests: [DIGEST], commit: commit ?? '', paths, deadlineIso: inOneMinute(), ...change });
const filesRead = (...files: [string, string | null][]) => ({ outcome: 'read', files: new Map(files) });

describe('GitMirrorMainHistoryAdapter', () => {
  it('reads the commits of the day with the heads they merged', async () => {
    const { path, main, heads } = await wholeDay();
    expect(await readDay()).toEqual({
      outcome: 'read',
      commits: [
        direct(main[1], '2025-06-15T00:00:00.000Z'),
        { sha: main[2], mergedHeadOid: heads[0], committedAtIso: '2025-06-15T12:00:00.000Z' },
      ],
    });
    await setFetchHead(path, mainLine(main[3]), '2025-06-17T00:10:00Z');
    expect(await readDay({ dayStartIso: DAY.dayEndIso, dayEndIso: '2025-06-17T00:00:00Z' }))
      .toEqual({ outcome: 'read', commits: [direct(main[3], '2025-06-16T00:00:00.000Z')] });
  });

  it('names no head for a commit of the day that merged several', async () => {
    const { path, main } = await makeMirror([{ at: BEFORE_DAY }, { at: NOON, merges: 2 }, { at: DAY.dayEndIso }]);
    expect(await readDay()).toEqual(unknown('git-unread'));
    // Outside the day such a commit is only passed over.
    await setFetchHead(path, mainLine(main[2]), '2025-06-17T00:10:00Z');
    expect(await readDay({ dayStartIso: DAY.dayEndIso, dayEndIso: '2025-06-17T00:00:00Z' }))
      .toEqual({ outcome: 'read', commits: [direct(main[2], '2025-06-16T00:00:00.000Z')] });
  });

  it('takes the time of a commit from the ones before it', async () => {
    const { main } = await makeMirror([{ at: BEFORE_DAY }, { at: NOON }, { at: '2025-06-13T10:00:00Z' }]);
    expect(await readDay()).toEqual({
      outcome: 'read',
      commits: [direct(main[1], '2025-06-15T12:00:00.000Z'), direct(main[2], '2025-06-15T12:00:00.000Z')],
    });
  });

  it('answers unknown for a time after the fetch', async () => {
    const late = '2025-06-16T01:00:00Z';
    const { path, main } = await makeMirror([{ at: BEFORE_DAY }, { at: late }, { at: NOON }]);
    expect(await readDay()).toEqual(unknown('mirror-stale'));
    // A fetch that ends during the read does not lend its time to the text that was read before.
    const fetching = replacing('rev-list', async (argv, options) => {
      await setFetchHead(path, mainLine(main[2]), late);
      return real.run(argv, options);
    });
    expect(await readDay({}, fetching)).toEqual(unknown('mirror-stale'));
    expect(await readDay()).toEqual({ outcome: 'read', commits: [] });
  });

  it('does not take a time set into the future for the time of the fetch', async () => {
    const before = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
    const { path, main } = await makeMirror([{ at: BEFORE_DAY }]);
    await setFetchHead(path, mainLine(main[0]), new Date(Date.now() + 3_600_000));
    expect(await readDay({ dayStartIso: before(65), dayEndIso: before(5) })).toEqual(unknown('mirror-stale'));
    expect(await readDay({ dayStartIso: before(120), dayEndIso: before(60) })).toEqual({ outcome: 'read', commits: [] });
  });

  it('does not read a folder that is a link, no bare repository or cut short', async () => {
    const { path } = await makeMirror([{ at: DAY.dayStartIso }, { at: NOON }]);
    expect(await readDay()).toMatchObject({ outcome: 'read', commits: [{}, {}] });
    const fetchHead = await fs.readFile(join(path, 'FETCH_HEAD'), 'utf8');
    const second = mirrorPath(SECOND_DIGEST);
    const forms: Record<string, () => unknown> = {
      link: () => fs.symlink(path, second),
      file: () => fs.writeFile(second, ''),
      'empty folder': () => fs.mkdir(second),
      'not bare': () => {
        git(root, ['clone', '-q', '--mirror', path, second]);
        git(second, ['config', 'core.bare', 'false']);
      },
      shallow: () => git(root, ['clone', '-q', '--bare', '--depth=1', `file://${path}`, second]),
    };
    for (const [name, make] of Object.entries(forms)) {
      await make();
      if (name === 'not bare' || name === 'shallow') {
        await setFetchHead(second, fetchHead);
      }
      // The good mirror of the next name is not tried.
      expect(await readDay({ repositoryDigests: [SECOND_DIGEST, DIGEST] }), name).toEqual(unknown('git-unread'));
      await fs.rm(second, { recursive: true });
    }
  });

  it('bounds the output of every call and asks for at most 2000 commits', async () => {
    const { path, main } = await wholeDay();
    const calls: { argv: readonly string[]; options: CommandRunOptions | undefined }[] = [];
    const noting: CommandExecutorPort = {
      run: (argv, options) => {
        calls.push({ argv, options });
        return real.run(argv, options);
      },
    };
    expect(await readDay({}, noting)).toMatchObject({ outcome: 'read' });
    expect(await readFiles(main[3], ['none'], {}, noting)).toEqual(filesRead(['none', null]));
    const form = ['rev-parse', '--is-bare-repository', '--is-shallow-repository'];
    const tip = ['rev-parse', '--verify', '--end-of-options', 'refs/heads/main'];
    expect(calls.map(({ argv }) => argv)).toEqual([
      form, tip, ['rev-list', '--first-parent', '--parents', '--timestamp', '--max-count=2000', 'refs/heads/main'], tip,
      form, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${main[3]}^{commit}`], ['cat-file', '--batch'],
      ['ls-tree', '-z', main[3], '--', ':(literal)none'],
    ].map((args) => pinnedGitFolderArgv(path, args as string[])));
    for (const { options } of calls) {
      expect(options).toMatchObject({ cwd: path, maxBufferBytes: 32 * MIB });
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(60_000);
    }
  });

  it('uses the first repository name that has a mirror', async () => {
    const both = { repositoryDigests: [DIGEST, SECOND_DIGEST] };
    expect(await readDay(both)).toEqual(unknown('no-mirror'));
    const second = await makeMirror([{ at: NOON }], SECOND_DIGEST);
    expect(await readDay(both)).toEqual({ outcome: 'read', commits: [direct(second.main[0], '2025-06-15T12:00:00.000Z')] });
    const first = await makeMirror([{ at: DAY.dayStartIso }]);
    expect(await readDay(both)).toEqual({ outcome: 'read', commits: [direct(first.main[0], '2025-06-15T00:00:00.000Z')] });
    // A folder that cannot be looked at is not a missing one.
    await fs.rm(join(stateDir, 'mirrors'), { recursive: true });
    await fs.writeFile(join(stateDir, 'mirrors'), '');
    expect(await readDay(both)).toEqual(unknown('git-unread'));
  });

  it('answers unknown until the mirror was fetched after the day', async () => {
    const { path, main } = await wholeDay();
    await setFetchHead(path, mainLine(main[3]), '2025-06-16T00:09:59Z');
    expect(await readDay()).toEqual(unknown('mirror-stale'));
    await setFetchHead(path, mainLine(main[3]), '2025-06-16T00:10:00Z');
    expect(await readDay()).toMatchObject({ outcome: 'read', commits: [{ sha: main[1] }, { sha: main[2] }] });
  });

  it('answers unknown for a fetch that did not finish', async () => {
    const { path, main } = await wholeDay();
    const line = mainLine(main[3]);
    const other = line.replace("'main'", "'other'");
    const ofSize = (bytes: number): string => `${line}${'x'.repeat(bytes - line.length - 1)}\n`;
    const unfinished: Record<string, string> = {
      empty: '',
      'no line for main': other,
      'two lines for main': line + line,
      'a second line for main without a sha': `${line}null\t\tbranch 'main' of x\n`,
      'an older tip': mainLine(main[0]),
      'an unknown middle field': line.replace('\t\t', '\tmaybe\t'),
      'a fourth field': line.replace('\n', '\tx\n'),
      'cut off in the line': line.slice(0, -1),
      'over 4 MiB': ofSize(4 * MIB + 1),
    };
    for (const [name, text] of Object.entries(unfinished)) {
      await setFetchHead(path, text);
      expect(await readDay(), name).toEqual(unknown('mirror-stale'));
    }
    for (const text of [other + line, line.replace('\t\t', '\tnot-for-merge\t'), ofSize(4 * MIB)]) {
      await setFetchHead(path, text);
      expect(await readDay()).toMatchObject({ outcome: 'read' });
    }
    await fs.rename(join(path, 'FETCH_HEAD'), join(path, 'moved'));
    expect(await readDay()).toEqual(unknown('mirror-stale'));
    await fs.symlink('moved', join(path, 'FETCH_HEAD'));
    expect(await readDay()).toEqual(unknown('mirror-stale'));
  });

  it('answers unknown when main moves during the read', async () => {
    const { path, main } = await wholeDay();
    const moving = replacing('rev-list', async (argv, options) => {
      const run = await real.run(argv, options);
      git(path, ['update-ref', 'refs/heads/main', main[2] ?? '']);
      return run;
    });
    expect(await readDay({}, moving)).toEqual(unknown('mirror-stale'));
    git(path, ['update-ref', 'refs/heads/main', main[3] ?? '']);
    expect(await readDay()).toMatchObject({ outcome: 'read' });
  });

  it('answers unknown when git fails or has no time left', async () => {
    const { main } = await wholeDay();
    const failures: Record<string, Run> = {
      'exit code': async (argv, options) => ({ ...(await real.run(argv, options)), exitCode: 128 }),
      signal: async (argv, options) => ({ ...(await real.run(argv, options)), signal: 'SIGKILL' }),
      error: async (argv, options) => ({ ...(await real.run(argv, options)), error: 'timed out' }),
      throw: () => Promise.reject(new Error('no program')),
    };
    const files = (executor?: CommandExecutorPort, change = {}) => readFiles(main[3], ['none'], change, executor);
    for (const [name, failure] of Object.entries(failures)) {
      for (const word of ['--is-bare-repository', 'refs/heads/main', 'rev-list']) {
        expect(await readDay({}, replacing(word, failure)), `${name} of ${word}`).toEqual(unknown('git-unread'));
      }
      for (const word of ['--is-bare-repository', '--quiet', 'cat-file', 'ls-tree']) {
        expect(await files(replacing(word, failure)), `${name} of ${word}`).toEqual(unknown('git-unread'));
      }
    }
    const past = { deadlineIso: new Date(Date.now() - 1000).toISOString() };
    expect(await readDay(past)).toEqual(unknown('git-unread'));
    expect(await files(undefined, past)).toEqual(unknown('git-unread'));
  });

  it('answers unknown when the history does not reach back before the day', async () => {
    const at = (index: number) => ({ at: new Date(Date.parse(DAY.dayStartIso) + index * 1000).toISOString() });
    await makeMirror(Array.from({ length: 2001 }, (_, index) => at(index)));
    expect(await readDay()).toEqual(unknown('history-incomplete'));
    // The same length is enough when the last commit that is read lies before the day.
    expect(await readDay({ dayStartIso: at(2).at })).toMatchObject({ outcome: 'read', commits: { length: 1999 } });
    // A whole history may begin in the day.
    const { main } = await makeMirror(Array.from({ length: 2000 }, (_, index) => at(index)), SECOND_DIGEST);
    const whole = await readDay({ repositoryDigests: [SECOND_DIGEST] });
    expect(whole).toEqual({ outcome: 'read', commits: main.map((sha, index) => direct(sha, at(index).at)) });
  });

  it('reads the files of a commit and null for a missing one', async () => {
    const files: [string, string][] = [
      ['newline', 'one\n'], ['none at the end', 'two'], ['letters', 'größer ✓'], ['after', 'three\n'], ['empty', ''],
      ['constructor', 'c\n'], ['__proto__', 'p\n'], ['prototype', 't\n'], ['folder/file', 'old\n'],
    ];
    const { main } = await makeMirror([{ at: BEFORE_DAY, files }, { at: NOON, files: [['folder/file', 'new\n']] }]);
    const expected: [string, string | null][] = [
      ...files.slice(0, 3), ['missing', null], ...files.slice(3, 8), ['folder/missing', null], ['folder/file', 'new\n'],
    ];
    expect(await readFiles(main[1], expected.map(([path]) => path))).toEqual(filesRead(...expected));
    expect(await readFiles(main[0], ['folder/file'])).toEqual(filesRead(['folder/file', 'old\n']));
  });

  it('tells a missing commit from a missing file', async () => {
    const { main } = await wholeDay();
    expect(await readFiles('0'.repeat(40), ['none'])).toEqual(unknown('commit-missing'));
    expect(await readFiles(main[0], ['none'])).toEqual(filesRead(['none', null]));
  });

  it('tells a missing file from an object that the mirror lacks', async () => {
    const files: [string, string][] = [['kept', 'k\n'], ['lost', 'l\n'], ['folder/file', 'f\n']];
    const { path, main } = await makeMirror([{ at: BEFORE_DAY }, { at: NOON, files }]);
    const without = async <T>(name: string, read: () => Promise<T>): Promise<T> => {
      const oid = git(path, ['rev-parse', '--verify', name]);
      const object = join(path, 'objects', oid.slice(0, 2), oid.slice(2));
      await fs.rename(object, join(root, 'object'));
      const result = await read();
      await fs.rename(join(root, 'object'), object);
      return result;
    };
    const tip = main[1];
    const cases: [object: string, paths: string[]][] = [
      [`${tip}:lost`, ['lost']],
      [`${tip}:lost`, ['kept', 'none', 'lost']],
      [`${tip}:folder`, ['folder/file']],
      [`${tip}:folder`, ['folder/none']],
      [`${tip}^{tree}`, ['none']],
    ];
    for (const [object, paths] of cases) {
      expect(await without(object, () => readFiles(tip, paths)), `${object} ${paths}`).toEqual(unknown('git-unread'));
    }
    expect(await without(`${tip}:lost`, () => readFiles(tip, ['kept', 'none']))).toEqual(filesRead(['kept', 'k\n'], ['none', null]));
    expect(await without(`${main[0]}`, () => readDay())).toEqual(unknown('git-unread'));
    expect(await readDay()).toMatchObject({ outcome: 'read' });
  });

  it('refuses a folder in place of a file', async () => {
    const { main } = await makeMirror([{ at: NOON, files: [['folder/file', 'f\n']] }]);
    expect(await readFiles(main[0], ['folder'])).toEqual(unknown('git-unread'));
    expect(await readFiles(main[0], ['folder/file'])).toEqual(filesRead(['folder/file', 'f\n']));
  });

  it('refuses a request of a wrong form before any call', async () => {
    await wholeDay();
    let calls = 0;
    const counting: CommandExecutorPort = {
      run: (argv, options) => {
        calls += 1;
        return real.run(argv, options);
      },
    };
    const requests = [
      { repositoryDigests: [] }, { repositoryDigests: Array(5).fill(DIGEST) }, { repositoryDigests: [DIGEST, '../x'] },
      { repositoryDigests: { 0: DIGEST, length: 1 } }, { deadlineIso: 'soon' }, { deadlineIso: '2099-01-01T00:00:00' },
    ];
    const days = [
      { dayStartIso: '2025-06-15' }, { dayEndIso: '2025-06-16T00:00:00' }, { dayEndIso: DAY.dayStartIso },
      { dayStartIso: '2025-06-17T00:00:00Z' }, { dayEndIso: '2025-06-16T00:00:01Z' },
    ];
    for (const change of [...requests, ...days]) {
      expect(await readDay(change, counting), JSON.stringify(change)).toEqual(unknown('bad-request'));
    }
    const files = [
      { commit: 'main' }, { commit: 'A'.repeat(40) }, { commit: null }, { paths: { 0: 'a', length: 1 } },
      ...[[], Array.from({ length: 201 }, (_, index) => `f${index}`), [''], ['/a'], ['..'], ['a/../b'], ['a\\b'], ['a\nb'], ['a\u007f'], [1], ['a', 'a']]
        .map((paths) => ({ paths })),
    ];
    for (const change of [...requests, ...files]) {
      expect(await readFiles('a'.repeat(40), ['a'], change, counting), JSON.stringify(change)).toEqual(unknown('bad-request'));
    }
    expect(calls).toBe(0);
  });

  it('answers unknown for damaged output of git', async () => {
    const { main, heads } = await wholeDay();
    const [first, start, merge, end] = main;
    const history = [
      `${seconds(DAY.dayEndIso)} ${end} ${merge}`, `${seconds(NOON)} ${merge} ${start} ${heads[0]}`,
      `${seconds(DAY.dayStartIso)} ${start} ${first}`, `${seconds(BEFORE_DAY)} ${first}`,
    ];
    const good = `${history.join('\n')}\n`;
    const withHistory = (text: string) => readDay({}, replacing('rev-list', async () => printed(text)));
    expect(await withHistory(good)).toEqual(await readDay());
    const damagedHistories: Record<string, string> = {
      empty: '',
      'an empty line': '\n',
      'no history': 'garbage\n',
      'no sha': good.replace(` ${end} ${merge}`, ''),
      'the word null': good.replace(`${merge}\n`, 'null\n'),
      'a time that is no number': good.replace(`${seconds(NOON)}`, 'noon'),
      'no last newline': good.slice(0, -1),
      'a line left out': `${[history[0], ...history.slice(2)].join('\n')}\n`,
      'the newest line left out': `${history.slice(1).join('\n')}\n`,
    };
    for (const [name, text] of Object.entries(damagedHistories)) {
      expect(await withHistory(text), name).toEqual(unknown('git-unread'));
    }

    const oid = 'a'.repeat(40);
    const withFiles = (text: string) => readFiles(end, ['a', 'b'], {}, replacing('cat-file', async () => printed(text)));
    const goodFiles = `${oid} blob 2\nä\n${end}:b missing\n`;
    expect(await withFiles(goodFiles)).toEqual(filesRead(['a', 'ä'], ['b', null]));
    const damagedFiles: Record<string, string> = {
      empty: '',
      'the kind tree': goodFiles.replace('blob', 'tree'),
      'an unknown header': goodFiles.replace('blob 2', 'blob'),
      'a size that is no number': goodFiles.replace('blob 2', 'blob two'),
      'a size too small': goodFiles.replace('blob 2', 'blob 1'),
      'a size too large': goodFiles.replace('blob 2', 'blob 3'),
      'cut off in a file': `${end}:a missing\n${oid} blob 9\nhalf`,
      'one answer too few': `${oid} blob 2\nä\n`,
      'one answer too many': `${goodFiles}${end}:b missing\n`,
      'another name missing': goodFiles.replace(':b', ':c'),
    };
    for (const [name, text] of Object.entries(damagedFiles)) {
      expect(await withFiles(text), name).toEqual(unknown('git-unread'));
    }
    const otherCommit = replacing('--quiet', async () => printed(`${first}\n`));
    expect(await readFiles(end, ['none'], {}, otherCommit)).toEqual(unknown('git-unread'));
  });

  it('answers unknown for a file that is not UTF-8 or larger than the limit', async () => {
    // Three bytes of a cut letter, which the decoder replaces by a sign of three bytes: the size alone does not tell.
    const files = [['bytes', Buffer.from([0xf0, 0x9f, 0x98])], ['large', 'x'.repeat(32 * MIB)], ['small', 's']] as const;
    const { main } = await makeMirror([{ at: NOON, files }]);
    expect(await readFiles(main[0], ['small', 'bytes'])).toEqual(unknown('git-unread'));
    expect(await readFiles(main[0], ['small', 'large'])).toEqual(unknown('git-unread'));
    expect(await readFiles(main[0], ['small'])).toEqual(filesRead(['small', 's']));
  });
});
