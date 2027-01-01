import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { MAX_REPORT_BYTES } from '../HostTestProof.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { createNamedBreakReader, type NamedBreakRunAnswer } from '../NamedBreakRun.helper.js';

const HEAD = 'b'.repeat(40);
const PROD = 'packages/demo/src/prod.ts';
const OWNED_PATHS = ['packages'];
const RUNNING = { state: 'not-judged', reason: 'running' };
const PROVES = { testTitle: 'demo proves', verdict: 'proves', detail: 'named-test-flipped' };

const BREAK = {
  ownedFile: PROD,
  find: 'value = 1',
  replace: 'value = 2',
  testFile: 'packages/demo/src/demo.test.ts',
  testTitle: 'demo proves',
};
const ALL_BREAKS = [
  BREAK,
  {
    ownedFile: 'packages/other/src/other.ts',
    find: 'other = 1',
    replace: 'other = 2',
    testFile: 'packages/other/src/other.test.ts',
    testTitle: 'other vacuous',
  },
  { ...BREAK, testFile: 'packages/demo/src/broken.test.ts', testTitle: 'broken inconclusive' },
  // The same file as the first break: it proves only when that one was taken back.
  { ...BREAK, replace: 'value = 3' },
];

const sectionOf = (body: string): string => `# Brief\n\n## Named breaks\n\n\`\`\`named-breaks\n${body}\n\`\`\`\n`;
const briefOf = (...breaks: readonly object[]): string => sectionOf(JSON.stringify(breaks));

function sh(cwd: string, script: string): string {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd };
  const result = spawnSync('sh', ['-c', script], { cwd, encoding: 'utf8', env });
  if (result.status !== 0) {
    throw new Error(`setup command failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

const YARN_STAND_IN = `echo "$1" >> "$HOME/order"
case $1 in
  install) mkdir -p node_modules/.bin && ln -s "$HOME/bin/vitest" node_modules/.bin/vitest;;
  build) [ ! -f "$HOME/link-folder" ] || { mv packages/demo/src "$HOME/outside" && ln -s "$HOME/outside" packages/demo/src; }
    if [ -f "$HOME/slow-cleanup" ]; then chmod -R a-w node_modules; fi;;
  *) exit 2;;
esac`;

// Like the real one: it runs in the workspace, refuses an unknown option without a report, fails
// when a test failed, and writes every key of the JSON reporter.
const VITEST_STAND_IN = `[ ! -f "$HOME/no-job-list" ] || mkdir -p -- "$TMPDIR/../jobs"
echo $$ > "$HOME/vitest.pid"
while [ -f "$HOME/hold" ]; do sleep 0.05; done
echo vitest >> "$HOME/order"
[ "$1" = run ] || exit 2
shift
for a in "$@"; do
  case $a in
    --outputFile=*) out=\${a#--outputFile=};;
    --reporter=json|--maxWorkers=2|--coverage.enabled=false) ;;
    ./*) f=$a;;
    *) exit 1;;
  esac
done
{ read -r title; read -r requires; read -r file; } < "$f" || exit 1
code=0
status=passed
grep -Fq "$requires" "$file" || { status=failed; code=1; }
printf '{"numTotalTests":1,"snapshot":{"added":0},"startTime":1,"success":true,"testResults":[{"assertionResults":[{"ancestorTitles":[""],"fullName":"%s","status":"%s","title":"%s","duration":1.5,"failureMessages":[],"meta":{},"tags":[]}],"startTime":1,"endTime":2,"status":"passed","message":"","name":"%s"}]}' "$title" "$status" "$title" "$f" > "$out"
[ ! -f "$HOME/vitest-error" ] || exit 7
exit $code`;

const GATE_SLOT_STAND_IN = 'echo slot >> "$HOME/order"\nexec "$@"';

// The limit of the whole work becomes two seconds, or that of one test run is over at once. With
// `deaf-wrapper` the wrapper of a test run leads a group of its own, like the real one, but ends at
// a signal without passing it on: the real one does so between its fork and noting its child.
const TIMEOUT_STAND_IN = `if [ -f "$HOME/short-limit" ] && [ "$3" = 1500 ]; then shift 3; exec /usr/bin/timeout -k 1 2 "$@"; fi
if [ -f "$HOME/slow-test" ] && [ "$3" = 300 ]; then exit 124; fi
if [ -f "$HOME/deaf-wrapper" ] && [ "$3" = 300 ]; then shift 3; exec setsid sh -c 'trap "exit 143" TERM; "$@" & wait "$!"' wrapper "$@"; fi
exec /usr/bin/timeout "$@"`;

interface Harness {
  readonly root: string;
  readonly repo: string;
  readonly gateTmp: string;
  readonly executor: CommandExecutorPort;
  head(): string;
  reader(brief?: string, executor?: CommandExecutorPort, ownedPaths?: readonly string[]): () => Promise<NamedBreakRunAnswer>;
  order(): readonly string[];
}

const roots: string[] = [];

/** A host with a real repository; each switch is a file the stand-ins look for. */
function makeHarness(...switches: readonly string[]): Harness {
  const root = mkdtempSync(join(tmpdir(), 'fleet-named-breaks-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const gateTmp = join(root, 'gate-tmp');
  const write = (path: string, content: string, mode = 0o644): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    chmodSync(join(root, path), mode);
  };
  mkdirSync(gateTmp);
  const realGit = sh(root, 'command -v git');
  for (const [name, body] of Object.entries({
    yarn: YARN_STAND_IN,
    vitest: VITEST_STAND_IN,
    timeout: TIMEOUT_STAND_IN,
    'gate-slot': GATE_SLOT_STAND_IN,
    git: `case " $* " in *" archive "*) echo archive >> "$HOME/order";; esac\nexec ${realGit} "$@"`,
  })) {
    write(`bin/${name}`, `#!/bin/sh\n${body}\n`, 0o755);
  }
  for (const name of switches) {
    write(name, '');
  }
  write('repo/package.json', '{"private":true}\n');
  // `demo` is a workspace, `other` is not: their tests run in different folders.
  write('repo/packages/demo/package.json', '{"name":"demo"}\n');
  write(`repo/${PROD}`, 'export const value = 1;\n');
  write('repo/packages/other/src/other.ts', 'export const other = 1;\n');
  write('repo/packages/demo/src/demo.test.ts', 'demo proves\nvalue = 1\nsrc/prod.ts\n');
  write('repo/packages/demo/src/broken.test.ts', 'broken inconclusive\nabsent-marker\nsrc/prod.ts\n');
  write('repo/packages/other/src/other.test.ts', `other vacuous\nvalue = 1\n${PROD}\n`);
  sh(repo, 'git init -q -b main . && git config user.email t@example.invalid && git config user.name test');
  sh(repo, 'git add . && git commit -qm head');

  const local = new LocalExecutor();
  const env = {
    PATH: `${join(root, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    FLEET_V2_GATE_TMPDIR: gateTmp,
  };
  const host: CommandExecutorPort = { run: (argv, options) => local.run(argv, { ...options, env }) };
  const head = (): string => sh(repo, 'git rev-parse HEAD');
  return {
    root,
    repo,
    gateTmp,
    executor: host,
    head,
    reader: (brief = briefOf(BREAK), executor = host, ownedPaths?: readonly string[]) => {
      const read = readerOf(brief, executor, repo, join(root, 'bin/gate-slot'), ownedPaths);
      return () => read(head());
    },
    order: () => (existsSync(join(root, 'order')) ? readFileSync(join(root, 'order'), 'utf8').trim().split('\n') : []),
  };
}

function readerOf(
  briefMarkdown: string,
  executor: CommandExecutorPort,
  worktreePath = '/srv/worktree',
  path = 'gate-slot',
  ownedPaths: readonly string[] = OWNED_PATHS,
) {
  return createNamedBreakReader({
    executor,
    worktreePath,
    briefMarkdown,
    ownedPaths,
    gateSlot: { path, slots: 2 },
  });
}

/** One read against scripted answers of the host, and how many commands it ran. */
async function readScripted(brief: string, responses: readonly (string | Partial<CommandRunResult>)[], head = HEAD) {
  let calls = 0;
  const run = async (): Promise<CommandRunResult> => {
    const response = responses[calls];
    calls += 1;
    if (response === undefined) {
      throw new Error('unexpected command');
    }
    const base = { exitCode: 0, signal: null, stdout: '', stderr: '' };
    return typeof response === 'string' ? { ...base, stdout: response } : { ...base, ...response };
  };
  const answer = await readerOf(brief, { run })(head);
  return { answer, calls };
}

async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (accept(value) || Date.now() >= deadline) {
      return value;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
}

/** The first answer that is no longer `running`. */
const ended = (read: () => Promise<NamedBreakRunAnswer>): Promise<NamedBreakRunAnswer> =>
  until(read, (answer) => answer.state !== 'not-judged' || answer.reason !== 'running');

/** What is left in the temporary base; a job writes its word just before it deletes its folder. */
const leftovers = (h: Harness): Promise<readonly string[]> =>
  until(() => readdirSync(h.gateTmp), (names) => names.length === 0);

/** The host's folder for the result of `BREAK` at the head, keyed by breaks and owned paths. */
function resultDir(h: Harness): string {
  const digest = createHash('sha256').update(JSON.stringify([[BREAK], OWNED_PATHS])).digest('hex');
  return join(h.root, 'state/fleet-v2/named-breaks', `${h.head()}-${digest}`);
}

/** The process id of the test run that waits for `hold` to be deleted. */
async function heldTest(h: Harness): Promise<number> {
  const file = join(h.root, 'vitest.pid');
  return Number(await until(() => (existsSync(file) ? readFileSync(file, 'utf8') : ''), (text) => text.endsWith('\n')));
}

/** A folder of another key in the host's named-break state, with its files to come. */
function otherKey(h: Harness, head: string, digest: string): string {
  const dir = join(h.root, 'state/fleet-v2/named-breaks', `${head}-${digest}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A dead job of another key: its record, and the private folder it left. */
function deadJob(h: Harness, head: string, name: string) {
  const folder = join(h.gateTmp, `fleet-named-breaks.${name}`);
  mkdirSync(folder);
  const record = join(otherKey(h, head.padStart(40, '0'), 'd'.repeat(64)), 'private');
  writeFileSync(record, `${folder}\n`);
  return { folder, record };
}

/** The processes, test runs included, whose command line names the temporary base of this harness. */
const working = (h: Harness): readonly string[] =>
  readdirSync('/proc').filter((name) => {
    try {
      return /^\d+$/.test(name) && readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(`${h.gateTmp}/`);
    } catch {
      return false;
    }
  });

const isLocked = (path: string): boolean => spawnSync('flock', ['-n', path, 'true']).status !== 0;

/** Run one more job of its own key, which sweeps before it works. */
async function runJob(h: Harness, name: string): Promise<void> {
  const read = h.reader(briefOf(BREAK), h.executor, [...OWNED_PATHS, name]);
  expect(await read()).toEqual(RUNNING);
  expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
}

/** Make every delete of the folder wait for the file `hold-rm` to go, and note the waiting process. */
function holdDelete(h: Harness, folder: string): void {
  writeFileSync(join(h.root, 'hold-rm'), '');
  writeFileSync(
    join(h.root, 'bin/rm'),
    `#!/bin/sh\ncase " $* " in *" ${folder} "*) echo $$ > "$HOME/rm.pid"; while [ -f "$HOME/hold-rm" ]; do sleep 0.05; done;; esac\nexec /bin/rm "$@"\n`,
    { mode: 0o755 },
  );
}

/** The waiting delete first, then every process above it up to the job that leads the session. */
async function heldDelete(h: Harness): Promise<readonly number[]> {
  const file = join(h.root, 'rm.pid');
  const text = await until(() => (existsSync(file) ? readFileSync(file, 'utf8') : ''), (value) => value.endsWith('\n'));
  const pids = [Number(text)];
  const leader = Number(sh(h.root, `ps -o sid= -p ${pids[0]}`));
  while (pids.at(-1) !== leader && pids.length < 5) {
    pids.push(Number(sh(h.root, `ps -o ppid= -p ${pids.at(-1)}`)));
  }
  expect(pids.at(-1)).toBe(leader);
  return pids;
}

/** Every path, mode, link target and byte of a folder tree. */
function treeHash(dir: string): string {
  const hash = createHash('sha256');
  for (const path of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    const stats = lstatSync(join(dir, path));
    hash.update(`${path}\0${stats.mode}\0`);
    if (stats.isSymbolicLink()) {
      hash.update(readlinkSync(join(dir, path)));
    } else if (stats.isFile()) {
      hash.update(readFileSync(join(dir, path)));
    }
  }
  return hash.digest('hex');
}

const assertionOf = (status: string, more: object = {}): object => ({ title: 'demo proves', status, ...more });
const reportOf = (...assertionResults: readonly object[]): string => JSON.stringify({ testResults: [{ assertionResults }] });
const PASSED = reportOf(assertionOf('passed'));
const FAILED = reportOf(assertionOf('failed'));

/** The host's answer for a finished run: the count, then every run line with its report between NUL bytes. */
const done = (...runs: readonly (readonly [line: string, report: string])[]): string =>
  [`DONE ${runs.length}`, ...runs.map(([line, report]) => `${line}\n${report}`), ''].join('\0');
/** A finished run of one break whose second report is the given one; everything else is valid. */
const doneWith = (after: string): string => done(['1-before pass', PASSED], ['1-after fail', after]);

afterEach(() => {
  for (const root of roots.splice(0)) {
    // A tree a test made partially unreadable (a folder a job could not sweep
    // at its first try) is still the test's own: make it removable again.
    spawnSync('chmod', ['-R', 'u+rwX', root]);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('NamedBreakRun.helper', () => {
  it.each(['not-a-sha', `${'a'.repeat(39)}g`, 'A'.repeat(40)])(
    'returns commits-unsupported without running host commands for invalid headSha %s',
    async (head) => {
      expect(await readScripted(briefOf(BREAK), [], head)).toEqual({
        answer: { state: 'not-judged', reason: 'commits-unsupported' },
        calls: 0,
      });
    },
  );

  it('returns nothing-to-run when brief declares no named breaks', async () => {
    expect(await readScripted('# Brief\n\nNo breaks here.\n', [])).toEqual({ answer: { state: 'nothing-to-run' }, calls: 0 });
  });

  it('starts background job returning running first and judges proves, vacuous, and inconclusive when done', async () => {
    const h = makeHarness();
    const read = h.reader(briefOf(...ALL_BREAKS));
    expect(await read()).toEqual(RUNNING);
    expect(await ended(read)).toEqual({
      state: 'judged',
      entries: [
        PROVES,
        { testTitle: 'other vacuous', verdict: 'vacuous', detail: 'named-test-still-passed' },
        { testTitle: 'broken inconclusive', verdict: 'inconclusive', detail: 'baseline-not-passed' },
        PROVES,
      ],
    });
    // The head, then for each break two test runs and the restored file.
    const perBreak = ['vitest', 'vitest', 'archive'];
    expect(h.order()).toEqual(['slot', 'archive', 'install', 'build', ...ALL_BREAKS.flatMap(() => perBreak)]);
  }, 20_000);

  it.each([
    ['host-unanswered', []],
    ['host-unanswered', [{ exitCode: 255 }]],
    ['host-unanswered', ['NONE\n', { exitCode: null, error: 'timed out', errorCode: 'timeout' }]],
    ['timeout', ['WORD timeout\n']],
    ['no-slot', ['WORD no-slot\n']],
    ['setup-failed', ['WORD setup-failed\n']],
    ['setup-failed', ['NONE\n', 'export const value = 1;\n', 'FAILED\n']],
    ['install-failed', ['WORD install-failed\n']],
    ['build-failed', ['WORD build-failed\n']],
    ['running', ['RUNNING\n']],
    ['unreadable', [{ exitCode: null, error: 'too much output', errorCode: 'max-buffer' }]],
    ['unreadable', [doneWith('not json')]],
  ] as const)(
    'returns fixed not-judged reasons on transport error, timeout, no-slot, or malformed report: %s (%#)',
    async (reason, responses) => {
      const { answer, calls } = await readScripted(briefOf(BREAK), responses);
      expect(answer).toEqual({ state: 'not-judged', reason });
      expect(calls).toBe(Math.max(1, responses.length));
    },
  );

  it.each([
    ['normal end', [], PROVES],
    ['failing test run', ['vitest-error'], { ...PROVES, verdict: 'inconclusive', detail: 'run-error' }],
    ['test run over its time limit', ['slow-test'], { ...PROVES, verdict: 'inconclusive', detail: 'named-test-missing' }],
  ])('never writes into the lane worktree and always cleans up the private scratch directory: %s', async (_name, switches, entry) => {
    const h = makeHarness(...switches);
    const before = treeHash(h.repo);
    const read = h.reader();
    await read();
    expect(await ended(read)).toEqual({ state: 'judged', entries: [entry] });
    expect(treeHash(h.repo)).toBe(before);
    expect(await leftovers(h)).toEqual([]);
  }, 20_000);

  it('ends a test run that is still going at the limit of the whole work', async () => {
    const h = makeHarness('short-limit', 'hold');
    const read = h.reader();
    await read();
    const test = await heldTest(h);
    expect(await ended(read)).toEqual({ state: 'not-judged', reason: 'timeout' });
    expect(() => process.kill(test, 0)).toThrow('ESRCH');
    expect(await leftovers(h)).toEqual([]);
  }, 20_000);

  it('ends a test run also when the list of jobs cannot be written', async () => {
    const h = makeHarness('short-limit', 'hold', 'no-job-list');
    const read = h.reader();
    await read();
    const test = await heldTest(h);
    expect(await ended(read)).toEqual({ state: 'not-judged', reason: 'timeout' });
    expect(() => process.kill(test, 0)).toThrow('ESRCH');
    expect(await leftovers(h)).toEqual([]);
  }, 20_000);

  it('runs a killed job again, but only once the work it left behind has ended', async () => {
    const h = makeHarness('hold');
    const read = h.reader();
    await read();
    const job = Number(sh(h.root, `ps -o sid= -p ${await heldTest(h)}`));
    expect(readFileSync(`/proc/${job}/cmdline`, 'utf8')).toContain(h.root);
    const folder = lstatSync(resultDir(h)).ino;
    process.kill(job, 'SIGKILL');
    await until(() => existsSync(`/proc/${job}`), (alive) => !alive);
    expect(await read()).toEqual(RUNNING);
    // A second job on this key would have made the folder anew.
    expect(lstatSync(resultDir(h)).ino).toBe(folder);
    expect(readdirSync(h.gateTmp)).toHaveLength(1);
    expect(h.order().filter((line) => line === 'install')).toHaveLength(1);
    rmSync(join(h.root, 'hold'));
    expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(h.order().filter((line) => line === 'install')).toHaveLength(2);
    expect(await leftovers(h)).toEqual([]);
  }, 30_000);

  it.each(['keep/fleet-named-breaks.abcdef', 'gate-tmp/keep'])(
    'runs again after a job that died without a word and leaves the recorded folder %s alone',
    async (recorded) => {
      const h = makeHarness();
      const dir = resultDir(h);
      mkdirSync(dir, { recursive: true });
      mkdirSync(join(h.root, recorded), { recursive: true });
      writeFileSync(join(dir, 'private'), `${join(h.root, recorded)}\n`);
      const read = h.reader();
      expect(await read()).toEqual(RUNNING);
      expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
      expect(existsSync(join(h.root, recorded))).toBe(true);
    },
    20_000,
  );

  it('gives no recorded result for other owned paths', async () => {
    const h = makeHarness();
    const first = h.reader();
    expect(await first()).toEqual(RUNNING);
    expect(await ended(first)).toEqual({ state: 'judged', entries: [PROVES] });
    // The same head and breaks under another set of owned paths is another job.
    const second = h.reader(briefOf(BREAK), h.executor, [...OWNED_PATHS, 'packages/demo']);
    expect(await second()).toEqual(RUNNING);
    expect(await ended(second)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(h.order().filter((line) => line === 'install')).toHaveLength(2);
    // The first set of paths still finds its own recorded result, without a new job.
    expect(await first()).toEqual({ state: 'judged', entries: [PROVES] });
    // The order of the paths and a repeated one make no other key.
    const same = h.reader(briefOf(BREAK), h.executor, ['packages/demo', ...OWNED_PATHS, 'packages/demo']);
    expect(await same()).toEqual({ state: 'judged', entries: [PROVES] });
    // Paths that do not cover the owned file get neither a recorded result nor a job.
    const uncovered = h.reader(briefOf(BREAK), h.executor, ['packages/other']);
    expect(await uncovered()).toEqual({ state: 'not-judged', reason: 'unreadable' });
    expect(h.order().filter((line) => line === 'install')).toHaveLength(2);
  }, 20_000);

  it('deletes the folder of a dead job of another key and no folder of a live one', async () => {
    const h = makeHarness('hold');
    const deadFolder = join(h.gateTmp, 'fleet-named-breaks.dead01');
    mkdirSync(deadFolder, { recursive: true });
    writeFileSync(join(deadFolder, 'left-behind'), 'x');
    const dead = otherKey(h, 'c'.repeat(40), 'd'.repeat(64));
    writeFileSync(join(dead, 'private'), `${deadFolder}\n`);
    const finished = otherKey(h, 'e'.repeat(40), 'f'.repeat(64));
    mkdirSync(join(finished, 'reports'), { recursive: true });
    writeFileSync(join(finished, 'word'), 'done\n');
    writeFileSync(join(finished, 'reports/1-before'), 'kept\n');
    const liveFolder = join(h.gateTmp, 'fleet-named-breaks.live01');
    mkdirSync(liveFolder, { recursive: true });
    writeFileSync(join(liveFolder, 'keep-me'), 'x');
    const live = otherKey(h, 'a'.repeat(40), '9'.repeat(64));
    writeFileSync(join(live, 'private'), `${liveFolder}\n`);
    const holder = spawn('flock', ['--no-fork', `${live}.lock`, 'sleep', '30'], { stdio: 'ignore' });
    // The holder is slow to start; wait until it holds the lock of the live key.
    expect(await until(() => isLocked(`${live}.lock`), (locked) => locked)).toBe(true);
    try {
      const read = h.reader();
      expect(await read()).toEqual(RUNNING);
      rmSync(join(h.root, 'hold'));
      expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
      expect(existsSync(deadFolder)).toBe(false);
      expect(existsSync(join(dead, 'private'))).toBe(false);
      expect(existsSync(join(liveFolder, 'keep-me'))).toBe(true);
      expect(existsSync(join(live, 'private'))).toBe(true);
      expect(readFileSync(join(finished, 'word'), 'utf8')).toBe('done\n');
      expect(readFileSync(join(finished, 'reports/1-before'), 'utf8')).toBe('kept\n');
    } finally {
      holder.kill('SIGKILL');
    }
    rmSync(liveFolder, { recursive: true, force: true });
    expect(await leftovers(h)).toEqual([]);
  }, 20_000);

  it('sweeps no more than 64 other keys in one job', async () => {
    const h = makeHarness();
    const records = Array.from({ length: 65 }, (_, index) => {
      const head = `${'0'.repeat(38)}${String(index).padStart(2, '0')}`;
      const folder = join(h.gateTmp, `fleet-named-breaks.key${String(index).padStart(3, '0')}`);
      const key = otherKey(h, head, String(index).padStart(64, '0'));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(key, 'private'), `${folder}\n`);
      return { folder, key };
    });
    const read = h.reader();
    expect(await read()).toEqual(RUNNING);
    expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(records.slice(0, 64).every(({ folder }) => !existsSync(folder))).toBe(true);
    expect(records.slice(0, 64).every(({ key }) => !existsSync(join(key, 'private')))).toBe(true);
    const capped = records[64]!;
    expect(existsSync(capped.folder)).toBe(true);
    expect(existsSync(join(capped.key, 'private'))).toBe(true);
    // A later job sweeps the record that this job's cap left behind.
    const later = h.reader(briefOf(BREAK), h.executor, [...OWNED_PATHS, 'packages/demo']);
    expect(await later()).toEqual(RUNNING);
    expect(await ended(later)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(existsSync(capped.folder)).toBe(false);
    expect(existsSync(join(capped.key, 'private'))).toBe(false);
  }, 20_000);

  it('reaches every dead job in later sweeps behind 64 keys that stay', async () => {
    const h = makeHarness();
    const stuck = Array.from({ length: 64 }, (_, index) => {
      const key = otherKey(h, String(100 + index).padStart(40, '0'), 'd'.repeat(64));
      // No record, an empty one, and one that names a folder of somebody else.
      if (index % 3 > 0) {
        writeFileSync(join(key, 'private'), index % 3 === 1 ? '' : `${h.repo}\n`);
      }
      return key;
    });
    const dead = Array.from({ length: 76 }, (_, index) => deadJob(h, String(200 + index), `dead${10 + index}`));
    const left = (): number => dead.filter(({ folder, record }) => existsSync(folder) || existsSync(record)).length;
    await runJob(h, 'first');
    expect(left()).toBe(76);
    // A key in front of all others comes last: its turn is after the wrap.
    const front = deadJob(h, '1', 'front1');
    await runJob(h, 'second');
    expect(left()).toBe(12);
    expect(existsSync(front.folder)).toBe(true);
    await runJob(h, 'third');
    expect(left()).toBe(0);
    expect(existsSync(front.folder)).toBe(false);
    expect(stuck.every((key) => existsSync(key))).toBe(true);
    expect(existsSync(h.repo)).toBe(true);
  }, 30_000);

  it.each([
    ['a key that is cut short', (key: string) => key.slice(0, 40)],
    ['a key with a foreign character', (key: string) => `${key.slice(0, -1)}z`],
    ['a key that is too long', (key: string) => `${key}0`],
  ])('starts at the first key when the position file holds %s', async (_name, damage) => {
    const h = makeHarness();
    const dead = Array.from({ length: 65 }, (_, index) => deadJob(h, String(100 + index), `dead${10 + index}`));
    const middle = `${'130'.padStart(40, '0')}-${'d'.repeat(64)}`;
    writeFileSync(join(h.root, 'state/fleet-v2/named-breaks/position'), damage(middle));
    await runJob(h, 'first');
    expect(dead.map(({ folder }) => existsSync(folder))).toEqual([...Array<boolean>(64).fill(false), true]);
  }, 20_000);

  it.each(['an empty folder', 'a link to a folder', 'a link to a file'])(
    'replaces a position that is %s, so that later sweeps go on behind the first 64 keys',
    async (kind) => {
      const h = makeHarness();
      for (let index = 0; index < 64; index += 1) {
        otherKey(h, String(100 + index).padStart(40, '0'), 'd'.repeat(64));
      }
      const dead = deadJob(h, '200', 'behind');
      const position = join(h.root, 'state/fleet-v2/named-breaks/position');
      const target = join(h.root, 'target');
      // Read through the link, this text would start the sweep behind the first 64 keys.
      const text = `${'163'.padStart(40, '0')}-${'d'.repeat(64)}\n`;
      if (kind === 'an empty folder') {
        mkdirSync(position);
      } else {
        if (kind === 'a link to a folder') {
          mkdirSync(target);
        } else {
          writeFileSync(target, text);
        }
        symlinkSync(target, position);
      }
      await runJob(h, 'first');
      expect(lstatSync(position).isFile()).toBe(true);
      expect(existsSync(dead.folder)).toBe(true);
      await runJob(h, 'second');
      expect(existsSync(dead.folder)).toBe(false);
      if (kind === 'a link to a folder') {
        expect(readdirSync(target)).toEqual([]);
      } else if (kind === 'a link to a file') {
        expect(readFileSync(target, 'utf8')).toBe(text);
      }
    },
    20_000,
  );

  it('leaves a position that is a folder with content alone and reports it', async () => {
    const h = makeHarness();
    const inside = join(h.root, 'state/fleet-v2/named-breaks/position/inner/file');
    mkdirSync(dirname(inside), { recursive: true });
    writeFileSync(inside, 'x');
    const read = h.reader();
    expect(await read()).toEqual(RUNNING);
    expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(readFileSync(inside, 'utf8')).toBe('x');
    expect(readdirSync(dirname(dirname(inside)))).toEqual(['inner']);
    expect(readFileSync(join(resultDir(h), 'sweep-refused'), 'utf8')).toBe('position is a folder that could not be removed\n');
  }, 20_000);

  it('deletes the folder of a dead job that holds closed folders, and its record', async () => {
    const h = makeHarness();
    const { folder, record } = deadJob(h, '1', 'closed');
    mkdirSync(join(folder, 'work/inner'), { recursive: true });
    writeFileSync(join(folder, 'work/inner/file'), 'x');
    chmodSync(join(folder, 'work/inner'), 0o555);
    chmodSync(join(folder, 'work'), 0o555);
    await runJob(h, 'first');
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(record)).toBe(false);
  }, 20_000);

  it('clears a record only when the folder it names is its own and gone', async () => {
    const h = makeHarness();
    const gone = deadJob(h, '1', 'gone01');
    rmSync(gone.folder, { recursive: true });
    const foreign = deadJob(h, '2', 'gone02');
    rmSync(foreign.folder, { recursive: true });
    writeFileSync(foreign.record, `${join(h.root, 'elsewhere/fleet-named-breaks.gone02')}\n`);
    await runJob(h, 'first');
    expect(existsSync(gone.record)).toBe(false);
    expect(existsSync(foreign.record)).toBe(true);
  }, 20_000);

  it('lets one job sweep at a time and starts no job on a key that is being looked at', async () => {
    const h = makeHarness();
    // The key being looked at is that of `BREAK`, which a job then asks for.
    const own = join(h.gateTmp, 'fleet-named-breaks.held01');
    mkdirSync(own);
    mkdirSync(resultDir(h), { recursive: true });
    writeFileSync(join(resultDir(h), 'private'), `${own}\n`);
    const last = join(h.gateTmp, 'fleet-named-breaks.last01');
    mkdirSync(last);
    writeFileSync(join(otherKey(h, 'f'.repeat(40), 'f'.repeat(64)), 'private'), `${last}\n`);
    holdDelete(h, own);
    const sweeping = h.reader(briefOf(BREAK), h.executor, [...OWNED_PATHS, 'first']);
    expect(await sweeping()).toEqual(RUNNING);
    await heldDelete(h);
    const inode = lstatSync(resultDir(h)).ino;
    expect(await h.reader()()).toEqual(RUNNING);
    expect(lstatSync(resultDir(h)).ino).toBe(inode);
    // A second job does its own work meanwhile and leaves the sweep to the first.
    await runJob(h, 'second');
    expect(existsSync(last)).toBe(true);
    rmSync(join(h.root, 'hold-rm'));
    expect(await ended(sweeping)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(existsSync(last)).toBe(false);
    expect(await ended(h.reader())).toEqual({ state: 'judged', entries: [PROVES] });
    expect(await leftovers(h)).toEqual([]);
  }, 30_000);

  it.each(['another key', 'its own key'])('loses no folder when a job is killed while it deletes that of %s', async (whose) => {
    const h = makeHarness();
    const { folder, record: other } = deadJob(h, '1', 'killed');
    let record = other;
    if (whose === 'its own key') {
      record = join(resultDir(h), 'private');
      mkdirSync(resultDir(h));
      renameSync(other, record);
    }
    holdDelete(h, folder);
    expect(await h.reader()()).toEqual(RUNNING);
    // From the job down to the waiting delete; each is checked to be of this test.
    for (const pid of [...(await heldDelete(h))].reverse()) {
      expect(readFileSync(`/proc/${pid}/cmdline`, 'utf8')).toContain(h.root);
      process.kill(pid, 'SIGKILL');
    }
    const state = join(h.root, 'state/fleet-v2/named-breaks');
    expect(await until(() => isLocked(`${resultDir(h)}.lock`), (locked) => !locked)).toBe(false);
    expect(readFileSync(record, 'utf8')).toBe(`${folder}\n`);
    if (whose === 'another key') {
      // The next sweep starts behind the key at which this one died.
      expect(readFileSync(join(state, 'position'), 'utf8')).toBe(`${'1'.padStart(40, '0')}-${'d'.repeat(64)}\n`);
    }
    rmSync(join(h.root, 'hold-rm'));
    await runJob(h, 'next');
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(record)).toBe(false);
  }, 20_000);

  it.each(['the worktree', 'a folder above the worktree'])('never deletes %s, also when a record names it', async (what) => {
    const h = makeHarness();
    const { folder, record } = deadJob(h, '1', 'tree01');
    rmSync(folder, { recursive: true });
    const worktree = what === 'the worktree' ? folder : join(folder, 'inner');
    mkdirSync(dirname(worktree), { recursive: true });
    renameSync(h.repo, worktree);
    const read = readerOf(briefOf(BREAK), h.executor, worktree, join(h.root, 'bin/gate-slot'));
    const head = sh(worktree, 'git rev-parse HEAD');
    expect(await read(head)).toEqual(RUNNING);
    expect(await ended(() => read(head))).toEqual({ state: 'judged', entries: [PROVES] });
    expect(existsSync(join(worktree, PROD))).toBe(true);
    expect(existsSync(record)).toBe(true);
  }, 20_000);

  it('deletes only recorded folders when it is stopped after any line of the sweep and the set-up', async () => {
    const h = makeHarness();
    let start: readonly string[] = [];
    const capture: CommandExecutorPort = {
      run: (argv, options) => {
        if (!argv.includes('fleet-named-breaks-start')) {
          return h.executor.run(argv, options);
        }
        start = argv;
        return Promise.resolve({ exitCode: 0, signal: null, stdout: 'STARTED\n', stderr: '' });
      },
    };
    expect(await h.reader(briefOf(BREAK), capture)()).toEqual(RUNNING);
    const at = start.indexOf('fleet-named-breaks-start');
    const [script = '', head = '', digest = '', worktree = ''] = start.slice(at + 1);
    const lines = script.split('\n');
    const from = lines.indexOf('tmp=');
    const to = lines.findIndex((line) => line.startsWith('printf') && line.includes('/private.tmp'));
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);

    const dir = resultDir(h);
    const sentinels = ['keep', 'fleet-named-breaks.other1'].map((name) => join(h.gateTmp, name, 'file'));
    for (const file of sentinels) {
      mkdirSync(dirname(file));
      writeFileSync(file, 'x');
    }
    const repo = treeHash(h.repo);
    let stopped = 0;
    for (let line = from; line <= to; line += 1) {
      const old = join(h.gateTmp, 'fleet-named-breaks.old001');
      mkdirSync(old, { recursive: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'private'), `${old}\n`);
      const other = join(h.gateTmp, 'fleet-named-breaks.dead01');
      mkdirSync(other, { recursive: true });
      const record = join(otherKey(h, '1'.padStart(40, '0'), 'd'.repeat(64)), 'private');
      writeFileSync(record, `${other}\n`);
      // The script signals its own shell only, and the status of the line before is kept.
      const stop = `{ was=$?; [ -f "$HOME/stopped" ] || { : > "$HOME/stopped"; kill -TERM $$; }; (exit $was); }`;
      const copy = [...lines.slice(0, line + 1), stop, ...lines.slice(line + 1)].join('\n');
      const run = spawnSync(
        'sh',
        ['-c', copy, 'fleet-named-break-run', head, digest, join(h.repo, '.git'), '/bin/true', '2', '1', '', '1', old, worktree],
        {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: h.root,
            XDG_STATE_HOME: join(h.root, 'state'),
            FLEET_V2_GATE_TMPDIR: h.gateTmp,
          },
          timeout: 10_000,
        },
      );
      const where = `after: ${lines[line]}`;
      if (existsSync(join(h.root, 'stopped'))) {
        stopped += 1;
        // Before the trap is set the signal itself ends the script.
        expect(run.error, where).toBeUndefined();
        expect([143, 'SIGTERM'], where).toContain(run.status ?? run.signal);
        rmSync(join(h.root, 'stopped'));
      }
      expect(sentinels.every((file) => existsSync(file)), where).toBe(true);
      expect(treeHash(h.repo), where).toBe(repo);
      // Every other folder that is still there is still recorded.
      const recorded = [join(dir, 'private'), record]
        .filter((file) => existsSync(file))
        .map((file) => readFileSync(file, 'utf8').trim());
      const left = readdirSync(h.gateTmp).map((name) => join(h.gateTmp, name)).filter((path) => !sentinels.includes(join(path, 'file')));
      expect(left.filter((path) => !recorded.includes(path)), where).toEqual([]);
      rmSync(dir, { recursive: true });
      rmSync(join(h.root, 'state/fleet-v2/named-breaks/position'), { force: true });
    }
    // Only the lines of a branch that this state does not take are never reached.
    expect(stopped).toBeGreaterThan(30);
  }, 60_000);

  it('deletes no folder that another record names outside its own pattern', async () => {
    for (const place of ['root', 'name', 'nested', 'link'] as const) {
      const h = makeHarness();
      let path: string;
      let target: string | undefined;
      if (place === 'root') {
        path = join(h.root, 'fleet-named-breaks.aaaaaa');
      } else if (place === 'name') {
        path = join(h.gateTmp, 'keep');
      } else if (place === 'nested') {
        path = join(h.gateTmp, 'keep', 'fleet-named-breaks.abcdef');
      } else {
        target = join(h.gateTmp, 'target');
        path = join(h.gateTmp, 'fleet-named-breaks.cafe01');
      }
      if (target === undefined) {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'keep'), 'x');
      } else {
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'keep'), 'x');
        symlinkSync(target, path);
      }
      const key = otherKey(h, 'c'.repeat(40), 'd'.repeat(64));
      writeFileSync(join(key, 'private'), `${path}\n`);
      const read = h.reader();
      expect(await read()).toEqual(RUNNING);
      expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
      expect(existsSync(join(target ?? path, 'keep'))).toBe(true);
      if (target !== undefined) {
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
      }
      expect(existsSync(join(key, 'private'))).toBe(true);
    }
  }, 30_000);

  it.each([
    ['before the second test run starts', /^ {2}pre=exec clean timeout .*&$/gm, (line: string, stop: string) => `${stop}\n${line}`, [] as readonly string[]],
    ['after the second test run was waited for', /^ {2}wait "\$run"$/gm, (line: string, stop: string) => `${line}\n${stop}`, [] as readonly string[]],
    [
      'after the second test run was noted as waited for, without a list of jobs',
      /^ {2}waited=\$run$/gm,
      (line: string, stop: string) => `${line}\n${stop}`,
      ['no-job-list'] as readonly string[],
    ],
  ])('sends no signal to a test run that has ended when it is stopped %s', async (_name, place, inject, switches) => {
    const h = makeHarness(...switches);
    // The copy notes every signal it would send, and sends none but the one to its own shell.
    const noted = 'kill() { echo "$*" >> "$HOME/signals"; }\n';
    const stop = 'if [ "$1" = after ]; then was=$?; : > "$HOME/stopped"; command kill -TERM $$; (exit "$was"); fi';
    let replaced = 0;
    const stopper: CommandExecutorPort = {
      run: (argv, options) =>
        h.executor.run(
          argv.map((part) => {
            if (!part.startsWith('exec 9>&-\n')) {
              return part;
            }
            return noted + part.replace(place, (line) => {
              replaced += 1;
              return inject(line, stop);
            });
          }),
          options,
        ),
    };
    expect(await h.reader(briefOf(BREAK), stopper)()).toEqual(RUNNING);
    expect(replaced).toBe(1);
    expect(await until(() => existsSync(join(h.root, 'stopped')), (reached) => reached)).toBe(true);
    expect(await until(() => isLocked(`${resultDir(h)}.lock`), (locked) => !locked)).toBe(false);
    expect(await leftovers(h)).toEqual([]);
    expect(h.order().filter((line) => line === 'vitest')).toHaveLength(1 + Number(_name.startsWith('after')));
    expect(existsSync(join(resultDir(h), 'word'))).toBe(false);
    expect(existsSync(join(h.root, 'signals'))).toBe(false);
  }, 20_000);

  it.each([
    ['at its start', [] as readonly string[], ''],
    [
      'while its wrapper passes no signal on',
      ['deaf-wrapper'] as readonly string[],
      'while [ -f "$HOME/hold" ] && ! grep -q . "$HOME/vitest.pid"; do sleep 0.05; done\n',
    ],
  ])('ends a test run that is stopped %s', async (_name, switches, before) => {
    const h = makeHarness('hold', 'slow-cleanup', ...switches);
    let replaced = 0;
    let armed = true;
    const stopper: CommandExecutorPort = {
      run: (argv, options) => {
        let rewritten = argv;
        if (armed) {
          rewritten = argv.map((part) =>
            part.replace(/run=\$!/g, () => {
              replaced += 1;
              return `${before}kill -TERM $$\nrun=$!`;
            }),
          );
          if (replaced > 0) {
            armed = false;
          }
        }
        return h.executor.run(rewritten, options);
      },
    };
    const read = h.reader(briefOf(BREAK), stopper);
    expect(await read()).toEqual(RUNNING);
    expect(replaced).toBe(1);
    // The job holds the lock of its key from before the first answer until its
    // last process has ended. A test run that it did not end waits for `hold`.
    expect(await until(() => isLocked(`${resultDir(h)}.lock`), (locked) => !locked)).toBe(false);
    expect(await until(() => working(h), (left) => left.length === 0)).toEqual([]);
    expect(readdirSync(h.gateTmp)).toEqual([]);
    expect(existsSync(join(resultDir(h), 'word'))).toBe(false);
    if (before !== '') {
      expect(await heldTest(h)).toBeGreaterThan(0);
    }
    rmSync(join(h.root, 'hold'));
    rmSync(join(h.root, 'slow-cleanup'));
    // A job that starts after the stop runs the breaks to the end.
    expect(await ended(read)).toEqual({ state: 'judged', entries: [PROVES] });
    expect(h.order().filter((line) => line === 'install')).toHaveLength(2);
    expect(await leftovers(h)).toEqual([]);
  }, 30_000);

  it('starts no job when the changed text arrives cut short', async () => {
    const h = makeHarness();
    const cut: CommandExecutorPort = {
      run: (argv, options) => h.executor.run(argv, { ...options, ...(options?.input ? { input: options.input.slice(0, -4) } : {}) }),
    };
    expect(await h.reader(briefOf(BREAK), cut)()).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    expect(h.order()).toEqual([]);
    // Nothing of it stays: with the whole text the same key runs.
    expect(await ended(h.reader())).toEqual({ state: 'judged', entries: [PROVES] });
  }, 20_000);

  it.each([
    [
      'input cut short',
      (h: Harness): CommandExecutorPort => ({
        run: (argv, options) =>
          h.executor.run(argv, { ...options, ...(options?.input ? { input: options.input.slice(0, -4) } : {}) }),
      }),
      (_h: Harness): void => {},
    ],
    [
      'no folder can be made',
      (h: Harness): CommandExecutorPort => {
        writeFileSync(
          join(h.root, 'bin/mkdir'),
          '#!/bin/sh\nfor a in "$@"; do case $a in */meta) exit 1;; esac; done\nexec /bin/mkdir "$@"\n',
          { mode: 0o755 },
        );
        return h.executor;
      },
      (h: Harness): void => {
        rmSync(join(h.root, 'bin/mkdir'), { force: true });
      },
    ],
  ])('keeps the record of a dead job when the restart fails: %s', async (_name, wrap, afterFirst) => {
    const h = makeHarness();
    const dead = join(h.gateTmp, 'fleet-named-breaks.dead01');
    mkdirSync(dead);
    writeFileSync(join(dead, 'left-behind'), 'x');
    mkdirSync(resultDir(h), { recursive: true });
    writeFileSync(join(resultDir(h), 'private'), `${dead}\n`);
    const before = readFileSync(join(resultDir(h), 'private'), 'utf8');

    expect(await h.reader(briefOf(BREAK), wrap(h))()).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    afterFirst(h);
    expect(readFileSync(join(resultDir(h), 'private'), 'utf8')).toBe(before);
    expect(existsSync(join(dead, 'left-behind'))).toBe(true);

    expect(await ended(h.reader())).toEqual({ state: 'judged', entries: [PROVES] });
    expect(await leftovers(h)).toEqual([]);
  }, 20_000);
});

describe('NamedBreakRun.helper links on the path of the owned file', () => {
  it('writes through no committed link at the owned file', async () => {
    const h = makeHarness();
    const target = join(h.root, 'outside.ts');
    renameSync(join(h.repo, PROD), target);
    symlinkSync(target, join(h.repo, PROD));
    sh(h.repo, 'git add -A && git commit -qm link');
    // The recorded text of a link is its target, so the break itself applies.
    const read = h.reader(briefOf({ ...BREAK, find: 'outside', replace: 'changed' }));
    expect(await read()).toEqual(RUNNING);
    expect(await ended(read)).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    expect(h.order()).toContain('vitest');
    expect(readFileSync(target, 'utf8')).toBe('export const value = 1;\n');
  }, 20_000);

  it('starts no job for a committed link at a parent folder of the owned file', async () => {
    const h = makeHarness();
    renameSync(join(h.repo, dirname(PROD)), join(h.root, 'outside'));
    symlinkSync(join(h.root, 'outside'), join(h.repo, dirname(PROD)));
    sh(h.repo, 'git add -A && git commit -qm link');
    expect(await h.reader()()).toEqual({ state: 'not-judged', reason: 'unreadable' });
    expect(h.order()).toEqual([]);
  }, 20_000);

  it('writes through no link that the build put at a parent folder of the owned file', async () => {
    const h = makeHarness('link-folder');
    const read = h.reader();
    expect(await read()).toEqual(RUNNING);
    expect(await ended(read)).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    expect(readFileSync(join(h.root, 'outside/prod.ts'), 'utf8')).toBe('export const value = 1;\n');
  }, 20_000);
});

/** What vitest 4.1.12 wrote for a passed, a failed and a skipped test; only folder names and stack lines are cut. */
const RECORDED = String.raw`{"numTotalTestSuites":2,"numPassedTestSuites":0,"numFailedTestSuites":2,"numPendingTestSuites":0,"numTotalTests":3,"numPassedTests":1,"numFailedTests":1,"numPendingTests":1,"numTodoTests":0,"snapshot":{"added":0,"failure":false,"filesAdded":0,"filesRemoved":0,"filesRemovedList":[],"filesUnmatched":0,"filesUpdated":0,"matched":0,"total":0,"unchecked":0,"uncheckedKeysByFile":[],"unmatched":0,"updated":0,"didUpdate":false},"startTime":1798776124068,"success":false,"testResults":[{"assertionResults":[{"ancestorTitles":["d"],"fullName":"d a","status":"passed","title":"a","duration":2.197946999999999,"failureMessages":[],"meta":{},"tags":[]},{"ancestorTitles":["d"],"fullName":"d b","status":"failed","title":"b","duration":8.458110000000033,"failureMessages":["AssertionError: expected 1 to be 2 // Object.is equality\n    at /tmp/x.test.ts:2:56"],"meta":{},"tags":[]},{"ancestorTitles":["d"],"fullName":"d c","status":"skipped","title":"c","failureMessages":[],"meta":{},"tags":[]}],"startTime":1798776124411,"endTime":1798776124421.458,"status":"failed","message":"","name":"/tmp/x.test.ts"}]}`;

describe('NamedBreakRun.helper hostile input', () => {
  it.each([
    ['whose section is empty', sectionOf('[]')],
    ['whose section is not JSON', sectionOf('[not json')],
    ['that declares an unknown key', briefOf({ ...BREAK, extra: 1 })],
    ['whose owned file carries a space', briefOf({ ...BREAK, ownedFile: 'packages/demo sr c/prod.ts' })],
    ['whose test file carries a space', briefOf({ ...BREAK, testFile: 'packages/demo src/demo.test.ts' })],
    ['whose test file escapes the repository', briefOf({ ...BREAK, testFile: '../evil.test.ts' })],
    ['whose second break alone is refused', briefOf(BREAK, { ...BREAK, testFile: '../evil.test.ts' })],
    ['that is not text at all', 7 as unknown as string],
  ])('refuses a brief %s as breaks-unreadable and runs no host command', async (_name, brief) => {
    expect(await readScripted(brief, [])).toEqual({ answer: { state: 'not-judged', reason: 'breaks-unreadable' }, calls: 0 });
  });

  const SOURCE = 'export const value = 1;\n';
  it.each([
    ['holds the text once', BREAK, SOURCE, 'running', 3],
    ['holds a NUL byte', BREAK, `${SOURCE}\0`, 'unreadable', 2],
    ['is not UTF-8', BREAK, `${SOURCE}\uFFFD`, 'unreadable', 2],
    ['does not hold the text', BREAK, 'export const other = 1;\n', 'unreadable', 2],
    ['is over the size limit', BREAK, { exitCode: null, error: 'too much output', errorCode: 'max-buffer' }, 'unreadable', 2],
    ['is not in the commit', BREAK, { exitCode: 128 }, 'unreadable', 2],
    ['is not covered by the owned paths', { ...BREAK, ownedFile: 'elsewhere/src/prod.ts' }, SOURCE, 'unreadable', 2],
  ] as const)('starts a job only for a readable, owned source: a file that %s', async (_name, spec, source, reason, calls) => {
    const result = await readScripted(briefOf(spec), ['NONE\n', source, 'STARTED\n']);
    expect(result).toEqual({ answer: { state: 'not-judged', reason }, calls });
  });

  it('reads the source of an owned file only up to its size limit', async () => {
    const h = makeHarness();
    writeFileSync(join(h.repo, PROD), `export const value = 1;\n${'x'.repeat(1024 * 1024)}`);
    sh(h.repo, 'git add . && git commit -qm large');
    expect(await h.reader()()).toEqual({ state: 'not-judged', reason: 'unreadable' });
    expect(h.order()).toEqual([]);
  }, 20_000);

  const VALID = doneWith(FAILED);
  it.each([
    ['has no end', VALID.slice(0, -1)],
    ['carries one part more', `${VALID}extra\0`],
    ['counts one report more', VALID.replace('DONE 2', 'DONE 3')],
    ['counts more reports than a host may send', 'DONE 65\0'],
    ['lacks the second report', done(['1-before pass', PASSED])],
    ['repeats a report', done(['1-before pass', PASSED], ['1-after fail', FAILED], ['1-after fail', FAILED])],
    ['carries a break the brief does not declare', done(['1-before pass', PASSED], ['1-after fail', FAILED], ['9-after fail', FAILED])],
    ['names an unknown kind', VALID.replace('1-after', '1-never')],
    ['names an unknown run word', VALID.replace('after fail', 'after sideways')],
    ['holds more bytes than the limit', doneWith(FAILED + ' '.repeat(MAX_REPORT_BYTES))],
    ['names an unknown result word', 'WORD sideways\n'],
    ['gives a run word as the result word', 'WORD pass\n'],
    ['gives an age', 'AGE many\n'],
    ['is an unknown line', 'EXTRA\n'],
  ])('refuses a host answer as unreadable that %s', async (_name, stdout) => {
    expect((await readScripted(briefOf(BREAK), [stdout])).answer).toEqual({ state: 'not-judged', reason: 'unreadable' });
  });

  const assertion = assertionOf('failed');
  const suite = { assertionResults: [assertion] };
  // Written as text: an object literal cannot carry an own `__proto__` key.
  const withKey = (object: object, key: string): string => JSON.stringify(object).replace('{', `{"${key}":{"polluted":true},`);
  it.each([
    ...['extra', '__proto__', 'constructor', 'prototype'].flatMap((key) => [
      [`the key ${key} in the report`, withKey({ testResults: [suite] }, key)],
      [`the key ${key} in a suite`, `{"testResults":[${withKey(suite, key)}]}`],
      [`the key ${key} in an assertion`, `{"testResults":[{"assertionResults":[${withKey(assertion, key)}]}]}`],
    ]),
    ['a replacement character', reportOf(assertion, { title: '\uFFFD', status: 'passed' })],
    ['a title that is no text', reportOf(assertion, { title: 5, status: 'passed' })],
    ['a title over the limit', reportOf(assertion, { title: 'x'.repeat(16_385), status: 'passed' })],
    ['no status', reportOf(assertion, { title: 't' })],
    ['a duration that is no number', reportOf({ ...assertion, duration: '1' })],
    ['messages that only look like a list', reportOf({ ...assertion, failureMessages: { 0: 'x', length: 1 } })],
    ['a suite that is null', '{"testResults":[null]}'],
    ['nothing but null', 'null'],
  ])('refuses a report as unreadable that holds %s', async (_name, report) => {
    expect((await readScripted(briefOf(BREAK), [doneWith(report)])).answer).toEqual({ state: 'not-judged', reason: 'unreadable' });
  });

  it('reads a report as the real runner writes it', async () => {
    const brief = briefOf({ ...BREAK, testTitle: 'b' });
    const before = reportOf({ title: 'b', status: 'passed' });
    const { answer } = await readScripted(brief, [done(['1-before pass', before], ['1-after fail', RECORDED])]);
    expect(answer).toEqual({ state: 'judged', entries: [{ ...PROVES, testTitle: 'b' }] });
  });

  it.each([
    ['a plain report', FAILED],
    ['failed tests beside the named one', reportOf(assertion, { title: 'other test', status: 'failed' })],
    ['a reserved word as a title', reportOf(assertion, { title: '__proto__', status: 'passed' })],
    ['a failure message over the limit of a title', reportOf({ ...assertion, failureMessages: ['x'.repeat(20_000)] })],
  ])('judges the named test by its title in %s', async (_name, report) => {
    const { answer } = await readScripted(briefOf(BREAK), [doneWith(report)]);
    expect(answer).toEqual({ state: 'judged', entries: [PROVES] });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
