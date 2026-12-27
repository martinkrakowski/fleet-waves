import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { createBaseTestReader, type BaseTestRunAnswer } from '../BaseTestRun.helper.js';

const GIT_HARDENING = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const;
const GATE_SLOT = { path: 'fleet-gate-slot-stand-in', slots: 2 };

function sh(cwd: string, script: string): string {
  const result = spawnSync('sh', ['-c', script], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd },
  });
  if (result.status !== 0) {
    throw new Error(`setup command failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function scriptAt(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

const YARN_STAND_IN = `if [ "$1" = install ]; then
  if [ -f "$HOME/fail-install" ]; then exit 4; fi
  printf installed > "$HOME/install.marker"
  exit 0
fi
if [ "$1" = build ]; then
  if [ -f "$HOME/fail-build" ]; then exit 5; fi
  if grep -rl '^// VITEST compile-error: ' packages >/dev/null 2>&1; then exit 5; fi
  printf built > "$HOME/build.marker"
  exit 0
fi
if [ "$1" = vitest ]; then shift; exec "$HOME/bin/vitest" "$@"; fi
exit 2`;

const VITEST_STAND_IN = `if [ -f "$HOME/vitest-sleep" ]; then
  secs=$(cat "$HOME/vitest-sleep")
  sleep "$secs"
fi
shift
while [ "$1" = --reporter=json ] || [ "$1" = --maxWorkers=2 ]; do shift; done
printf '{"numTotalTestSuites":%d,"success":true,"testResults":[' "$#"
first=1
for f in "$@"; do
  [ "$first" = 1 ] || printf ','
  first=0
  title=$(sed -n 's|^// VITEST title: ||p' "$f" | head -n 1)
  req=$(sed -n 's|^// VITEST requires: ||p' "$f" | head -n 1)
  ce=$(sed -n 's|^// VITEST compile-error: ||p' "$f" | head -n 1)
  status=passed
  if [ -n "$ce" ]; then status=failed; else grep -Fq "$req" src/prod.ts || status=failed; fi
  printf '{"name":"%s","status":"failed","assertionResults":[{"title":"%s","status":"%s","duration":1}]}' "$f" "$title" "$status"
done
printf ']}\\n'`;

const GATE_SLOT_STAND_IN = `slots=$FLEET_V2_GATE_SLOTS
[ -n "$slots" ] || slots=1
dir=$FLEET_V2_GATE_LOCK_DIR
wait_max=$FLEET_V2_GATE_WAIT_MAX_SECONDS
[ -n "$wait_max" ] || wait_max=600
if [ -f "$HOME/no-slot-76" ]; then exit 76; fi
if [ -f "$HOME/no-slot-75" ]; then echo 'gate-slot: no slot within the wait limit' >&2; exit 75; fi
waited=0
while :; do
  i=1
  while [ "$i" -le "$slots" ]; do
    if ! exec 9>>"$dir/slot.$i"; then echo 'gate-slot: cannot open a slot lock file' >&2; exit 2; fi
    if flock -n 9; then exec "$@"; fi
    exec 9>&-
    i=$((i + 1))
  done
  if [ "$waited" -ge "$wait_max" ]; then
    echo 'gate-slot: no slot within the wait limit' >&2
    exit 75
  fi
  sleep 0.1
  waited=$((waited + 1))
done`;

const TIMEOUT_STAND_IN = `if [ -f "$HOME/short-timeout" ]; then
  if [ "$1" = -k ] && [ "$3" = 1500 ]; then
    shift 3
    exec /usr/bin/timeout -k 1 2 "$@"
  fi
fi
exec /usr/bin/timeout "$@"`;

const BASE_PROD = 'export const value = 1;\n';
const HEAD_PROD = 'export const value = 2;\n';

interface HarnessOptions {
  readonly failInstall?: boolean;
  readonly failBuild?: boolean;
  readonly shortTimeout?: boolean;
  readonly noSlot?: 75 | 76;
  readonly slots?: number;
  readonly vitestSleep?: string;
  readonly badFileName?: string;
  readonly secondHead?: boolean;
  readonly bracketedTest?: boolean;
  readonly rootTest?: boolean;
}

interface Harness {
  readonly root: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly head2: string | null;
  readonly stateHome: string;
  readonly gateTmp: string;
  readonly lockDir: string;
  readonly executor: CommandExecutorPort;
  readonly reader: (headSha: string) => Promise<BaseTestRunAnswer>;
  resultDir(headSha: string): string;
  stop(): void;
}

function writeRepoFile(repo: string, relative: string, content: string): void {
  const path = join(repo, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

function writeTestFile(repo: string, relative: string, title: string, requires: string, compileError = ''): void {
  const extra = compileError === '' ? '' : `// VITEST compile-error: ${compileError}\n`;
  writeRepoFile(repo, relative, `// VITEST title: ${title}\n// VITEST requires: ${requires}\n${extra}`);
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'fleet-base-tests-'));
  const repo = join(root, 'repo');
  const binDir = join(root, 'bin');
  const stateHome = join(root, 'state');
  const gateTmp = join(root, 'gate-tmp');
  const lockDir = join(root, 'locks');
  for (const dir of [repo, binDir, stateHome, gateTmp, lockDir]) {
    mkdirSync(dir, { recursive: true });
  }
  scriptAt(join(binDir, 'yarn'), YARN_STAND_IN);
  scriptAt(join(binDir, 'vitest'), VITEST_STAND_IN);
  scriptAt(join(binDir, 'gate-slot'), GATE_SLOT_STAND_IN);
  scriptAt(join(binDir, 'timeout'), TIMEOUT_STAND_IN);

  if (options.failInstall === true) writeFileSync(join(root, 'fail-install'), '');
  if (options.failBuild === true) writeFileSync(join(root, 'fail-build'), '');
  if (options.shortTimeout === true) writeFileSync(join(root, 'short-timeout'), '');
  if (options.noSlot === 75) writeFileSync(join(root, 'no-slot-75'), '');
  if (options.noSlot === 76) writeFileSync(join(root, 'no-slot-76'), '');
  if (options.vitestSleep !== undefined) writeFileSync(join(root, 'vitest-sleep'), options.vitestSleep);

  sh(repo, 'git init -q -b main . && git config user.email t@example.invalid && git config user.name test');
  writeRepoFile(repo, 'package.json', '{"private":true,"workspaces":["packages/*"]}\n');
  writeRepoFile(repo, 'src/prod.ts', BASE_PROD);
  writeRepoFile(repo, 'packages/demo/package.json', '{"name":"demo","private":true}\n');
  writeRepoFile(repo, 'packages/other/package.json', '{"name":"other","private":true}\n');
  writeRepoFile(repo, 'packages/demo/src/prod.ts', BASE_PROD);
  writeRepoFile(repo, 'packages/other/src/prod.ts', BASE_PROD);
  writeTestFile(repo, 'packages/demo/src/prod.test.ts', 'base test follows base product', 'value = 1');
  writeTestFile(repo, 'packages/demo/src/steady.test.ts', 'steady base test', 'value = 1');
  if (options.bracketedTest === true) {
    writeTestFile(repo, 'packages/demo/src/a.test.ts', 'unselected sibling test', 'value = 1');
  }
  sh(repo, 'git add . && git commit -qm base');
  const base = sh(repo, 'git rev-parse HEAD');

  sh(repo, 'git checkout -qb head');
  writeRepoFile(repo, 'packages/demo/src/prod.ts', HEAD_PROD);
  writeTestFile(repo, 'packages/demo/src/prod.test.ts', 'base test follows head product', 'value = 2');
  writeTestFile(repo, 'packages/demo/src/head-pass.test.ts', 'head test that passes on base', 'value = 1');
  writeTestFile(repo, 'packages/other/src/other-pass.test.ts', 'other workspace test passes on base', 'value = 1');
  writeTestFile(repo, 'packages/demo/src/compile.test.ts', 'new test that does not compile on base', 'missingSymbol', 'missingSymbol');
  if (options.badFileName !== undefined) {
    writeTestFile(repo, `packages/demo/src/${options.badFileName}`, 'unsupported test', 'value = 1');
  }
  if (options.bracketedTest === true) {
    writeTestFile(repo, 'packages/demo/src/[a].test.ts', 'bracketed test passes on base', 'value = 1');
  }
  if (options.rootTest === true) {
    writeTestFile(repo, 'tests/root-check.test.sh', 'root test passes on base', 'value = 1');
  }
  sh(repo, 'git add . && git commit -qm head');
  const head = sh(repo, 'git rev-parse HEAD');

  let head2: string | null = null;
  if (options.secondHead === true) {
    sh(repo, 'git checkout -qb head2 main');
    writeTestFile(repo, 'packages/demo/src/second.test.ts', 'second head test passes on base', 'value = 1');
    sh(repo, 'git add . && git commit -qm head2');
    head2 = sh(repo, 'git rev-parse HEAD');
    sh(repo, 'git checkout -q head');
  }
  sh(repo, 'git checkout -q main');

  const local = new LocalExecutor();
  const executor: CommandExecutorPort = {
    run(argv: readonly string[], runOptions?: CommandRunOptions): Promise<CommandRunResult> {
      return local.run(argv, {
        ...runOptions,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          HOME: root,
          LANG: 'C',
          TMPDIR: gateTmp,
          XDG_STATE_HOME: stateHome,
          FLEET_V2_GATE_TMPDIR: gateTmp,
          FLEET_V2_GATE_LOCK_DIR: lockDir,
        },
      });
    },
  };
  const reader = createBaseTestReader({
    executor,
    worktreePath: repo,
    baseCommit: base,
    gitHardening: [...GIT_HARDENING],
    gateSlot: { path: join(binDir, 'gate-slot'), slots: options.slots ?? GATE_SLOT.slots },
  });

  return {
    root,
    repo,
    base,
    head,
    head2,
    stateHome,
    gateTmp,
    lockDir,
    executor,
    reader,
    resultDir: (headSha: string) => join(stateHome, 'fleet-v2', 'base-tests', `${base}-${headSha}`),
    stop: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, ms = 12_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (accept(value)) {
      return value;
    }
    if (Date.now() >= deadline) {
      return value;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
}

function scriptedExecutor(responses: readonly (readonly string[] | Partial<CommandRunResult>)[]): {
  executor: CommandExecutorPort;
  calls: readonly (readonly string[])[];
} {
  const calls: string[][] = [];
  let index = 0;
  return {
    calls,
    executor: {
      run: async (argv: readonly string[]): Promise<CommandRunResult> => {
        calls.push([...argv]);
        const response = responses[index];
        index += 1;
        if (response === undefined) {
          throw new Error('unexpected command');
        }
        if (Array.isArray(response)) {
          return { exitCode: 0, signal: null, stdout: response.join('\n') + '\n', stderr: '' };
        }
        const base: CommandRunResult = { exitCode: 0, signal: null, stdout: '', stderr: '' };
        return { ...base, ...response };
      },
    },
  };
}

const READER_GATE_SLOT = GATE_SLOT;

describe('BaseTestRun.helper', () => {
  it('names the changed tests that pass on the product files of the base', async () => {
    const h = makeHarness();
    try {
      const first = await h.reader(h.head);
      expect(first).toEqual({ state: 'not-judged', reason: 'running' });
      const judged = await until(() => h.reader(h.head), (a) => a.state !== 'not-judged' || a.reason !== 'running');
      expect(judged).toEqual({
        state: 'judged',
        passing: [
          'head test that passes on base',
          'other workspace test passes on base',
        ],
      });
      expect(readFileSync(join(h.root, 'install.marker'), 'utf8')).toBe('installed');
      expect(readFileSync(join(h.root, 'build.marker'), 'utf8')).toBe('built');
      expect(readFileSync(join(h.resultDir(h.head), 'word'), 'utf8')).toBe('done\n');
    } finally {
      h.stop();
    }
  }, 20_000);

  it('runs a bracketed changed test literally instead of the sibling it would glob to', async () => {
    const h = makeHarness({ bracketedTest: true });
    try {
      await h.reader(h.head);
      const answer = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(answer.state).toBe('judged');
      if (answer.state === 'judged') {
        expect(answer.passing).toContain('bracketed test passes on base');
        expect(answer.passing).not.toContain('unselected sibling test');
      }
    } finally {
      h.stop();
    }
  }, 20_000);

  it('runs a changed test under tests at the repository root without failing setup', async () => {
    const h = makeHarness({ rootTest: true });
    try {
      await h.reader(h.head);
      const answer = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(answer.state).toBe('judged');
      if (answer.state === 'judged') {
        expect(answer.passing).toContain('root test passes on base');
        expect(answer.passing).toContain('head test that passes on base');
      }
    } finally {
      h.stop();
    }
  }, 20_000);

  it('a new test that does not compile on the base is not named and stops no other test', async () => {
    const h = makeHarness();
    try {
      await h.reader(h.head);
      const answer = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(answer.state).toBe('judged');
      if (answer.state === 'judged') {
        expect(answer.passing).toContain('head test that passes on base');
        expect(answer.passing).toContain('other workspace test passes on base');
        expect(answer.passing).not.toContain('new test that does not compile on base');
        expect(answer.passing).not.toContain('base test follows head product');
      }
    } finally {
      h.stop();
    }
  }, 20_000);

  it('starts one job for two calls at the same time and answers at once', async () => {
    const h = makeHarness();
    try {
      const answers = await Promise.all([h.reader(h.head), h.reader(h.head)]);
      expect(answers).toEqual([
        { state: 'not-judged', reason: 'running' },
        { state: 'not-judged', reason: 'running' },
      ]);
      const folder = join(h.stateHome, 'fleet-v2', 'base-tests');
      expect(readdirSync(folder)).toEqual([`${h.base}-${h.head}`]);
      await until(() => Promise.resolve(existsSync(join(h.resultDir(h.head), 'started'))), (ok) => ok);
      expect(readdirSync(h.resultDir(h.head)).filter((name) => name === 'started')).toEqual(['started']);
      const judged = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(judged.state).toBe('judged');
    } finally {
      h.stop();
    }
  }, 20_000);

  it('names the reason when the job ended before the tests', async () => {
    const install = makeHarness({ failInstall: true });
    try {
      await install.reader(install.head);
      const answer = await until(
        () => install.reader(install.head),
        (a) => a.state !== 'not-judged' || a.reason !== 'running',
      );
      expect(answer).toEqual({ state: 'not-judged', reason: 'install-failed' });
      expect(existsSync(join(install.root, 'build.marker'))).toBe(false);
    } finally {
      install.stop();
    }

    const build = makeHarness({ failBuild: true });
    try {
      await build.reader(build.head);
      const answer = await until(
        () => build.reader(build.head),
        (a) => a.state !== 'not-judged' || a.reason !== 'running',
      );
      expect(answer).toEqual({ state: 'not-judged', reason: 'build-failed' });
    } finally {
      build.stop();
    }

    for (const mode of [75, 76] as const) {
      const noSlot = makeHarness({ noSlot: mode });
      try {
        await noSlot.reader(noSlot.head);
        const answer = await until(
          () => noSlot.reader(noSlot.head),
          (a) => a.state !== 'not-judged' || a.reason !== 'running',
        );
        expect(answer).toEqual({ state: 'not-judged', reason: 'no-slot' });
      } finally {
        noSlot.stop();
      }
    }
  }, 40_000);

  it('lets a second job on the same host wait until the first has ended', async () => {
    const h = makeHarness({ slots: 1, vitestSleep: '1', secondHead: true });
    try {
      expect(h.head2).not.toBeNull();
      const head2 = h.head2 as string;
      expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'running' });
      await until(() => Promise.resolve(existsSync(join(h.root, 'build.marker'))), (ok) => ok);
      expect(await h.reader(head2)).toEqual({ state: 'not-judged', reason: 'running' });
      await until(() => Promise.resolve(existsSync(join(h.resultDir(head2), 'started'))), (ok) => ok);
      expect(existsSync(join(h.resultDir(head2), 'word'))).toBe(false);
      expect(readdirSync(join(h.resultDir(h.head), 'reports'))).toHaveLength(0);
      const first = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(first.state).toBe('judged');
      const second = await until(() => h.reader(head2), (a) => a.state === 'judged');
      expect(second).toEqual({ state: 'judged', passing: ['second head test passes on base'] });
    } finally {
      h.stop();
    }
  }, 30_000);

  it('ends the work at its limit and removes its private folder', async () => {
    const h = makeHarness({ shortTimeout: true, vitestSleep: '8' });
    try {
      await h.reader(h.head);
      const answer = await until(
        () => h.reader(h.head),
        (a) => a.state !== 'not-judged' || a.reason !== 'running',
      );
      expect(answer).toEqual({ state: 'not-judged', reason: 'timeout' });
      expect(readdirSync(h.gateTmp).filter((name) => name.startsWith('fleet-base-tests.'))).toEqual([]);
    } finally {
      h.stop();
    }
  }, 25_000);

  it('reads an old lock without a result as lost and starts nothing', async () => {
    const h = makeHarness();
    try {
      const dir = h.resultDir(h.head);
      mkdirSync(dir, { recursive: true });
      const old = String(Math.floor(Date.now() / 1000) - 4000);
      writeFileSync(join(dir, 'started'), `${old}\n`);
      utimesSync(dir, new Date(Number(old) * 1000), new Date(Number(old) * 1000));
      expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'lost' });
      expect(readdirSync(dir)).toEqual(['started']);
      expect(readdirSync(h.gateTmp).filter((name) => name.startsWith('fleet-base-tests.'))).toEqual([]);
    } finally {
      h.stop();
    }
  }, 10_000);

  it('answers not-judged when the host does not answer', async () => {
    const throwing: CommandExecutorPort = {
      run: async () => {
        throw new Error('ssh down');
      },
    };
    const reader = createBaseTestReader({
      executor: throwing,
      worktreePath: '/srv/worktree',
      baseCommit: 'a'.repeat(40),
      gitHardening: [...GIT_HARDENING],
      gateSlot: READER_GATE_SLOT,
    });
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'host-unanswered' });
    const failing = scriptedExecutor([{ exitCode: 255, stdout: '', stderr: '' }]);
    const reader2 = createBaseTestReader({
      executor: failing.executor,
      worktreePath: '/srv/worktree',
      baseCommit: 'a'.repeat(40),
      gitHardening: [...GIT_HARDENING],
      gateSlot: READER_GATE_SLOT,
    });
    await expect(reader2('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'host-unanswered' });
    expect(failing.calls).toHaveLength(1);
  });

  it('starts nothing for an unsupported file name', async () => {
    const h = makeHarness({ badFileName: 'weird?.test.ts' });
    try {
      expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'files-unsupported' });
      expect(existsSync(h.resultDir(h.head))).toBe(false);
    } finally {
      h.stop();
    }
  }, 10_000);

  it('leaves the worktree and the branches of the clone as they were', async () => {
    const h = makeHarness();
    try {
      const before = sh(h.repo, 'git status --porcelain=v1 && git for-each-ref --format="%(refname) %(objectname)"');
      await h.reader(h.head);
      const judged = await until(() => h.reader(h.head), (a) => a.state === 'judged');
      expect(judged.state).toBe('judged');
      const after = sh(h.repo, 'git status --porcelain=v1 && git for-each-ref --format="%(refname) %(objectname)"');
      expect(after).toBe(before);
    } finally {
      h.stop();
    }
  }, 20_000);
});

describe('BaseTestRun.helper hostile input', () => {
  const readerWith = (responses: readonly (readonly string[] | Partial<CommandRunResult>)[]) => {
    const script = scriptedExecutor(responses);
    const reader = createBaseTestReader({
      executor: script.executor,
      worktreePath: '/srv/worktree',
      baseCommit: 'a'.repeat(40),
      gitHardening: [...GIT_HARDENING],
      gateSlot: READER_GATE_SLOT,
    });
    return { reader, calls: script.calls };
  };

  const done = (report: string): readonly string[] => ['DONE 1', report];

  it('refuses more than 1 MiB of file names with files-unsupported and starts nothing', async () => {
    const long = `packages/demo/src/${'a'.repeat(1024 * 1024)}.test.ts\0`;
    const { reader, calls } = readerWith([['NONE'], { stdout: long }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'files-unsupported' });
    expect(calls).toHaveLength(2);
  });

  it('refuses more than 8 MiB of reports with report-unreadable', async () => {
    const big = `{"testResults":[{"assertionResults":[{"title":"${'x'.repeat(8 * 1024 * 1024)}","status":"passed"}]}]}`;
    const { reader, calls } = readerWith([done(big)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a host max-buffer read overflow as unreadable reports', async () => {
    const { reader, calls } = readerWith([
      { exitCode: null, error: 'max buffer exceeded', errorCode: 'max-buffer' },
    ]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a host max-buffer file list overflow as unsupported files', async () => {
    const { reader, calls } = readerWith([
      ['NONE'],
      { exitCode: null, error: 'max buffer exceeded', errorCode: 'max-buffer' },
    ]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'files-unsupported' });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['text that does not parse', '{not json'],
    ['a missing field', '{"testResults":[{"assertionResults":[{"status":"passed"}]}]}'],
    ['a null root', 'null'],
    ['a wrong type', '{"testResults":[{"assertionResults":[{"title":5,"status":"passed"}]}]}'],
    ['array-like testResults', '{"testResults":{"0":{"assertionResults":[]},"length":1}}'],
    ['array-like assertionResults', '{"testResults":[{"assertionResults":{"0":{"title":"t","status":"passed"},"length":1}}]}'],
  ])('refuses a report with %s using the typed report-unreadable result', async (_name, report) => {
    const { reader } = readerWith([done(report)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
  });

  it('reads only title and status from a report and ignores other reporter keys', async () => {
    const report = JSON.stringify({
      success: true,
      numTotalTests: 2,
      startTime: 1,
      testResults: [{
        name: 'suite',
        status: 'failed',
        message: 'ignored',
        assertionResults: [
          { title: 'kept title', status: 'passed', duration: 3, failureMessages: [] },
          { title: 'failed title', status: 'failed', duration: 4 },
          { title: 'skipped title', status: 'pending', duration: 0 },
        ],
      }],
    });
    const { reader } = readerWith([done(report)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing: ['kept title'] });
  });

  it('reads the same titles from a report that carries a reporter field over the string limit', async () => {
    const assertions = [
      { title: 'kept title', status: 'passed', duration: 3 },
      { title: 'failed title', status: 'failed', duration: 4 },
    ];
    const plain = JSON.stringify({ success: true, testResults: [{ name: 'suite', assertionResults: assertions }] });
    const withLongField = JSON.stringify({
      success: true,
      stdout: 'x'.repeat(16_385),
      testResults: [{ name: 'suite', assertionResults: assertions }],
    });
    const expected = { state: 'judged', passing: ['kept title'] };
    const plainReader = readerWith([done(plain)]);
    const longReader = readerWith([done(withLongField)]);
    await expect(plainReader.reader('b'.repeat(40))).resolves.toEqual(expected);
    await expect(longReader.reader('b'.repeat(40))).resolves.toEqual(expected);
  });

  it('refuses a report whose title is over the string limit', async () => {
    const report = JSON.stringify({
      testResults: [{ assertionResults: [{ title: 'x'.repeat(16_385), status: 'passed' }] }],
    });
    const { reader } = readerWith([done(report)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
  });

  it('compares reserved-key titles as text and never as object keys', async () => {
    const report = JSON.stringify({
      testResults: [{
        assertionResults: [
          { title: '__proto__', status: 'passed' },
          { title: 'constructor', status: 'passed' },
          { title: 'prototype', status: 'passed' },
          { title: 'prototype', status: 'failed' },
        ],
      }],
    });
    const { reader } = readerWith([done(report)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({
      state: 'judged',
      passing: ['__proto__', 'constructor'],
    });
  });

  it('refuses a path with a .. part and never starts a job', async () => {
    const { reader, calls } = readerWith([['NONE'], { stdout: 'packages/demo/src/../../evil.test.ts\0' }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'files-unsupported' });
    expect(calls).toHaveLength(2);
  });

  it('starts nothing when the diff names no test file', async () => {
    const { reader, calls } = readerWith([['NONE'], { stdout: 'packages/demo/src/prod.ts\0packages/demo/README.md\0' }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'nothing-to-run' });
    expect(calls).toHaveLength(2);
  });

  it('answers nothing-to-run when the base and head commits are equal', async () => {
    const { reader, calls } = readerWith([]);
    await expect(reader('a'.repeat(40))).resolves.toEqual({ state: 'nothing-to-run' });
    expect(calls).toHaveLength(0);
  });
});
