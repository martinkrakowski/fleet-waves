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
const VITEST_STAND_IN = `echo $$ > "$HOME/vitest.pid"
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

// The limit of the whole work becomes two seconds, or that of one test run is over at once.
const TIMEOUT_STAND_IN = `if [ -f "$HOME/short-limit" ] && [ "$3" = 1500 ]; then shift 3; exec /usr/bin/timeout -k 1 2 "$@"; fi
if [ -f "$HOME/slow-test" ] && [ "$3" = 300 ]; then exit 124; fi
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
    gitHardening: ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'],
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
    const holder = spawn('sh', ['-c', 'flock "$1" sleep 30', 'holder', `${live}.lock`], { stdio: 'ignore' });
    // The holder is slow to start; wait until it holds the lock of the live key.
    sh(h.root, `until ! flock -n '${live}.lock' true; do sleep 0.05; done`);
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

  it('ends a test run that is stopped at its start', async () => {
    const h = makeHarness('hold', 'slow-cleanup');
    let replaced = 0;
    let armed = true;
    const stopper: CommandExecutorPort = {
      run: (argv, options) => {
        let rewritten = argv;
        if (armed) {
          rewritten = argv.map((part) =>
            part.replace(/run=\$!/g, () => {
              replaced += 1;
              return 'kill -TERM $$\nrun=$!';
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
    // The stopped job took its own folder with it and wrote no word. A test
    // run the trap did not end starts here and waits for `hold` for good; the
    // tests signal only ids they recorded themselves.
    await until(() => readdirSync(h.gateTmp).length, (left) => left === 0);
    expect(existsSync(resultDir(h))).toBe(true);
    expect(existsSync(join(resultDir(h), 'word'))).toBe(false);
    const pidFile = join(h.root, 'vitest.pid');
    const upBy = Date.now() + 1000;
    while (!existsSync(pidFile) && Date.now() < upBy) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      const gone = await until(
        () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        (ended_) => ended_,
      );
      expect(gone).toBe(true);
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
