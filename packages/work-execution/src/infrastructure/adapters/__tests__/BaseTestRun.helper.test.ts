import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { createBaseTestReader, type BaseTestRunAnswer } from '../BaseTestRun.helper.js';
import {
  ABS_PATH_SH,
  COMMAND_TIMEOUT_MS,
  decodeReport,
  decodeSuite,
  FILE_PATH,
  MAX_REPORT_BYTES,
  parseDoneOutcome,
  parseReadOutcome,
  RESULT_WORDS,
  SHA40,
  STATE_ROOT_SH,
  TMP_BASE_SH,
} from '../HostTestProof.helper.js';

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
  echo install >> "$HOME/order"
  mkdir -p node_modules/.bin && ln -s "$HOME/bin/vitest" node_modules/.bin/vitest
  printf installed > "$HOME/install.marker"
  exit 0
fi
if [ "$1" = build ]; then
  if [ -f "$HOME/fail-build" ]; then exit 5; fi
  if grep -rl '^// VITEST compile-error: ' packages >/dev/null 2>&1; then exit 5; fi
  printf built > "$HOME/build.marker"
  exit 0
fi
exit 2`;

// Like the real one: it collects no shell test, selects by a part of the path, refuses an unknown
// option without a report, writes other text to stdout and exits 1 when no file or a failed test is found.
const VITEST_STAND_IN = `echo $$ > "$HOME/vitest.pid"
env | cut -d= -f1 | LC_ALL=C sort > "$HOME/vitest.env"
while [ -f "$HOME/hold" ]; do sleep 0.05; done
if [ -f "$HOME/leave-closed-folder" ]; then mkdir -p "$TMPDIR/closed/inside" && chmod 500 "$TMPDIR/closed"; fi
[ "$1" = run ] || exit 2
shift
out=
filters=
for a in "$@"; do
  case $a in
    --outputFile=*) out=\${a#--outputFile=};;
    --reporter=json|--maxWorkers=2|--coverage.enabled=false) ;;
    -*) echo "unknown option" >&2; exit 1;;
    *) filters="$filters \${a#./}";;
  esac
done
set -f
code=0
sep=
find . -name node_modules -prune -o -type f '(' -name '*.test.ts' -o -name '*.test.tsx' ')' -print | LC_ALL=C sort > "$HOME/collected"
{
  printf '{"success":true,'
  if [ -f "$HOME/large-report" ]; then printf '"pad":"'; head -c 9000000 /dev/zero | tr '\\0' x; printf '",'; fi
  if [ -f "$HOME/invalid-utf8" ]; then printf '"ignored":"bad\\377",'; fi
  printf '"testResults":['
  while IFS= read -r f; do
    selected=
    for part in $filters; do case $f in *"$part"*) selected=1;; esac; done
    [ -n "$selected" ] || continue
    title=$(sed -n 's|^// VITEST title: ||p' "$f" | head -n 1)
    if [ -f "$HOME/raw-line-break" ]; then title='a title
with a raw break'; fi
    req=$(sed -n 's|^// VITEST requires: ||p' "$f" | head -n 1)
    ce=$(sed -n 's|^// VITEST compile-error: ||p' "$f" | head -n 1)
    status=passed
    if [ -n "$ce" ]; then status=failed; else grep -Fq "$req" src/prod.ts || status=failed; fi
    printf '%s{"name":"%s","status":"failed","assertionResults":[{"title":"%s","status":"%s","duration":1}]}' "$sep" "$f" "$title" "$status"
    sep=,
  done < "$HOME/collected"
  printf ']}\\n'
} > "$out"
[ -n "$sep" ] || code=1
echo "JSON report written to $out"
echo vitest-end >> "$HOME/order"
exit $code`;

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
  /** Vitest waits until `release()`. */
  readonly hold?: boolean;
  readonly gateSlotPath?: string;
  readonly badFileName?: string;
  readonly secondHead?: boolean;
  /** More files of the head commit: path to test title; each passes on the base. */
  readonly headTests?: Readonly<Record<string, string>>;
  /** More test files of the base commit that the head commit leaves alone. */
  readonly baseTests?: Readonly<Record<string, string>>;
  /** The runner writes a report with a raw line break inside a JSON string. */
  readonly rawLineBreak?: boolean;
  /** The runner writes invalid UTF-8 bytes in an ignored report field. */
  readonly invalidUtf8?: boolean;
  /** The host's git answers every command but `rev-parse --git-common-dir`. */
  readonly gitWithoutCommonDir?: boolean;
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
  release(): void;
  /** The lines the stand-ins wrote, in the order of their work. */
  order(): readonly string[];
  privateFolders(): readonly string[];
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

const harnesses: Harness[] = [];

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
  if (options.hold === true) writeFileSync(join(root, 'hold'), '');
  if (options.rawLineBreak === true) writeFileSync(join(root, 'raw-line-break'), '');
  if (options.invalidUtf8 === true) writeFileSync(join(root, 'invalid-utf8'), '');
  if (options.gitWithoutCommonDir === true) {
    const realGit = sh(root, 'command -v git');
    scriptAt(join(binDir, 'git'), `case " $* " in
  *" rev-parse "*" --git-common-dir "*) exit 1;;
esac
exec ${realGit} "$@"`);
  }

  sh(repo, 'git init -q -b main . && git config user.email t@example.invalid && git config user.name test');
  writeRepoFile(repo, 'package.json', '{"private":true,"workspaces":["packages/*"]}\n');
  writeRepoFile(repo, 'src/prod.ts', BASE_PROD);
  writeRepoFile(repo, 'packages/demo/package.json', '{"name":"demo","private":true}\n');
  writeRepoFile(repo, 'packages/other/package.json', '{"name":"other","private":true}\n');
  writeRepoFile(repo, 'packages/demo/src/prod.ts', BASE_PROD);
  writeRepoFile(repo, 'packages/other/src/prod.ts', BASE_PROD);
  writeTestFile(repo, 'packages/demo/src/prod.test.ts', 'base test follows base product', 'value = 1');
  writeTestFile(repo, 'packages/demo/src/steady.test.ts', 'steady base test', 'value = 1');
  for (const [path, title] of Object.entries(options.baseTests ?? {})) {
    writeTestFile(repo, path, title, 'value = 1');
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
  for (const [path, title] of Object.entries(options.headTests ?? {})) {
    writeTestFile(repo, path, title, 'value = 1');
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
    gateSlot: { path: options.gateSlotPath ?? join(binDir, 'gate-slot'), slots: options.slots ?? GATE_SLOT.slots },
  });

  const harness: Harness = {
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
    release: () => rmSync(join(root, 'hold'), { force: true }),
    order: () => (existsSync(join(root, 'order')) ? readFileSync(join(root, 'order'), 'utf8').trim().split('\n') : []),
    privateFolders: () => readdirSync(gateTmp).filter((name) => name.startsWith('fleet-base-tests.')),
    stop: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
  harnesses.push(harness);
  return harness;
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, ms = 15_000): Promise<T> {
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

/** The first answer that is no longer `running`. */
function ended(h: Harness, head = h.head): Promise<BaseTestRunAnswer> {
  return until(() => h.reader(head), (a) => a.state !== 'not-judged' || a.reason !== 'running');
}

function folderGone(h: Harness): Promise<readonly string[]> {
  return until(() => Promise.resolve(h.privateFolders()), (names) => names.length === 0);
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

function readerWith(responses: readonly (readonly string[] | Partial<CommandRunResult>)[]) {
  const { executor, calls } = scriptedExecutor(responses);
  const reader = createBaseTestReader({
    executor,
    worktreePath: '/srv/worktree',
    baseCommit: 'a'.repeat(40),
    gitHardening: [...GIT_HARDENING],
    gateSlot: GATE_SLOT,
  });
  return { reader, calls };
}

/** The host's answer for a finished run: the count, then every report between NUL bytes. */
const done = (...reports: readonly string[]): { readonly stdout: string } => ({
  stdout: [`DONE ${reports.length}`, ...reports, ''].join('\0'),
});

/** A report of one passing test, as the reporter writes it. */
const VALID_REPORT = JSON.stringify({
  testResults: [{ assertionResults: [{ title: 'kept title', status: 'passed' }] }],
});

/** A report of exactly `bytes` bytes with one passing test; the rest is a key that nobody reads. */
function reportOf(bytes: number, title: string): string {
  const withPad = (pad: string) => JSON.stringify({ pad, testResults: [{ assertionResults: [{ title, status: 'passed' }] }] });
  return withPad('x'.repeat(bytes - withPad('').length));
}

describe('preserves BaseTestRun shell scripts and report decoding after extraction', () => {
  it('decodes valid and malformed host reports identically from the shared helper', async () => {
    const { reader } = readerWith([done(VALID_REPORT)]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing: ['kept title'] });

    // Valid shapes through the shared decoders.
    expect(parseReadOutcome('NONE\n')).toEqual({ kind: 'none' });
    expect(parseReadOutcome('AGE 12\n')).toEqual({ kind: 'age', age: 12 });
    expect(parseReadOutcome('WORD no-slot\n')).toEqual({ kind: 'word', word: 'no-slot' });
    expect(parseReadOutcome(done(VALID_REPORT).stdout)).toEqual({ kind: 'done', reports: [VALID_REPORT] });
    expect(decodeReport(VALID_REPORT)).toEqual([{ title: 'kept title', status: 'passed' }]);
    expect(decodeSuite({ assertionResults: [{ title: 't', status: 'failed' }] })).toEqual([
      { title: 't', status: 'failed' },
    ]);
    // Malformed shapes stay refused, never thrown.
    expect(parseReadOutcome('EXTRA\n')).toEqual({ kind: 'unreadable' });
    expect(parseReadOutcome('NONE\nextra\n')).toEqual({ kind: 'unreadable' });
    expect(parseReadOutcome('WORD unknown\n')).toEqual({ kind: 'unreadable' });
    expect(parseReadOutcome('AGE many\n')).toEqual({ kind: 'unreadable' });
    expect(parseDoneOutcome('DONE 1\0')).toEqual({ kind: 'unreadable' });
    expect(parseDoneOutcome('DONE many\0\0')).toEqual({ kind: 'unreadable' });
    expect(parseDoneOutcome('DONE 65\0')).toEqual({ kind: 'unreadable' });
    expect(decodeReport('{"testResults":[{"assertionResults":[{"status":"passed"}]}]}')).toBeNull();
    expect(decodeReport('{"testResults":[{"assertionResults":{"0":{"title":"t","status":"passed"},"length":1}}]}')).toBeNull();
    expect(decodeReport('{"ignored":"\uFFFD","testResults":[]}')).toBeNull();
    expect(decodeSuite(null)).toBeNull();
    expect(decodeSuite({ assertionResults: null })).toBeNull();
    expect(decodeSuite({ assertionResults: [null] })).toBeNull();
    // Shared snippets and constants keep their byte-for-byte contract.
    expect(STATE_ROOT_SH).toContain('XDG_STATE_HOME');
    expect(ABS_PATH_SH).toContain('abs_path()');
    expect(TMP_BASE_SH).toContain('tmp_base_ok()');
    expect(COMMAND_TIMEOUT_MS).toBe(8_000);
    expect(MAX_REPORT_BYTES).toBe(8 * 1024 * 1024);
    expect(SHA40.test('a'.repeat(40))).toBe(true);
    expect(FILE_PATH.test('packages/demo/src/a.test.ts')).toBe(true);
    expect(RESULT_WORDS).toContain('no-slot');
    // The host-word refusals keep flowing through the reader.
    for (const word of RESULT_WORDS) {
      const { reader: wordReader } = readerWith([[`WORD ${word}`]]);
      await expect(wordReader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: word });
    }
  });
});

describe('BaseTestRun.helper', () => {
  afterEach(() => {
    for (const h of harnesses.splice(0)) {
      h.stop();
    }
  });

  it('names the changed tests that pass on the product files of the base', async () => {
    const h = makeHarness();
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
  }, 20_000);

  it('runs a changed test with every supported character in its name and not the one a pattern would match', async () => {
    const h = makeHarness({
      headTests: {
        'packages/demo/-B_9+(c)@[d-e].test.ts': 'marked test',
        'packages/demo/[p]/q.test.ts': 'test in a bracketed folder',
        'packages/demo/q.test.ts': 'short path',
        'packages/demo/src/[a].test.ts': 'bracketed test',
        'packages/demo/src/a.test.ts': 'changed sibling test',
      },
      baseTests: { 'packages/demo/p/q.test.ts': 'unchanged test in a plain folder' },
    });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({
      state: 'judged',
      passing: [
        'marked test',
        'test in a bracketed folder',
        'short path',
        'bracketed test',
        'changed sibling test',
        'head test that passes on base',
        'other workspace test passes on base',
      ],
    });
  }, 20_000);

  it('does not name an unchanged test whose path contains the path of a changed one', async () => {
    const h = makeHarness({
      baseTests: {
        'packages/demo/src/head-pass.test.tsx': 'unchanged longer name',
        'packages/demo/src/more/src/head-pass.test.ts': 'unchanged deeper path',
      },
    });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({
      state: 'judged',
      passing: ['head test that passes on base', 'other workspace test passes on base'],
    });
  }, 20_000);

  it('runs a changed test outside every workspace and skips a changed shell test there', async () => {
    const h = makeHarness({ headTests: { 'tests/root-check.test.sh': 'shell test', 'tests/root.test.ts': 'root test' } });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({
      state: 'judged',
      passing: ['head test that passes on base', 'other workspace test passes on base', 'root test'],
    });
  }, 20_000);

  it('gives the tests an environment without the variables of the host', async () => {
    const h = makeHarness();
    await h.reader(h.head);
    expect((await ended(h)).state).toBe('judged');
    const names = readFileSync(join(h.root, 'vitest.env'), 'utf8').trim().split('\n');
    const ofTheShell = ['OLDPWD', 'PWD', 'SHLVL', '_'];
    expect(names.filter((name) => !ofTheShell.includes(name))).toEqual(['HOME', 'LANG', 'PATH', 'TMPDIR']);
  }, 20_000);

  it.each([
    ['only deletes a test', 'git rm -q packages/demo/src/steady.test.ts && git commit -qm change'],
    ['has the same files', 'git commit -q --allow-empty -m change'],
  ])('answers nothing-to-run and starts nothing for a head that %s', async (_name, change) => {
    const h = makeHarness();
    const head = sh(h.repo, `${change} && git rev-parse HEAD`);
    expect(await h.reader(head)).toEqual({ state: 'nothing-to-run' });
    expect(existsSync(h.resultDir(head))).toBe(false);
  }, 10_000);

  it('a new test that does not compile on the base is not named and stops no other test', async () => {
    const h = makeHarness();
    await h.reader(h.head);
    const answer = await until(() => h.reader(h.head), (a) => a.state === 'judged');
    expect(answer.state).toBe('judged');
    if (answer.state === 'judged') {
      expect(answer.passing).toContain('head test that passes on base');
      expect(answer.passing).toContain('other workspace test passes on base');
      expect(answer.passing).not.toContain('new test that does not compile on base');
      expect(answer.passing).not.toContain('base test follows head product');
    }
  }, 20_000);

  it('starts one job for two calls at the same time and answers at once', async () => {
    const h = makeHarness({ hold: true });
    const answers = await Promise.all([h.reader(h.head), h.reader(h.head)]);
    expect(answers).toEqual([
      { state: 'not-judged', reason: 'running' },
      { state: 'not-judged', reason: 'running' },
    ]);
    const folder = join(h.stateHome, 'fleet-v2', 'base-tests');
    expect(readdirSync(folder).filter((name) => name !== 'host.lock')).toEqual([`${h.base}-${h.head}`]);
    await until(() => Promise.resolve(h.order()), (lines) => lines.length > 0);
    // Time for a second job to make its own private folder.
    await until(() => Promise.resolve(h.privateFolders()), (names) => names.length > 1, 700);
    expect(h.privateFolders()).toHaveLength(1);
    h.release();
    expect((await ended(h)).state).toBe('judged');
    expect(h.order().filter((line) => line === 'install')).toHaveLength(1);
  }, 20_000);

  it.each([
    ['install-failed', { failInstall: true }, false],
    ['build-failed', { failBuild: true }, true],
    ['no-slot', { noSlot: 75 }, false],
    ['no-slot', { noSlot: 76 }, false],
    ['setup-failed', { gateSlotPath: '/nonexistent/gate-slot' }, false],
  ] as const)('names the reason when the job ended before the tests', async (reason, options, installed) => {
    const h = makeHarness(options);
    await h.reader(h.head);
    expect(await ended(h)).toEqual({ state: 'not-judged', reason });
    expect(existsSync(join(h.root, 'install.marker'))).toBe(installed);
    expect(existsSync(join(h.root, 'vitest.pid'))).toBe(false);
    expect(await folderGone(h)).toEqual([]);
  }, 20_000);

  it.each([
    ['result folder', (h: Harness) => h.resultDir(h.head)],
    ['folder above it', (h: Harness) => join(h.stateHome, 'fleet-v2')],
  ])('answers setup-failed and not running when the %s cannot be made', async (_name, pathOf) => {
    const h = makeHarness();
    mkdirSync(join(pathOf(h), '..'), { recursive: true });
    writeFileSync(pathOf(h), 'a file where the folder belongs');
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    expect(h.order()).toEqual([]);
  }, 10_000);

  it('lets a second job on the same host wait until the first has ended', async () => {
    const h = makeHarness({ slots: 2, hold: true, secondHead: true });
    const head2 = h.head2 ?? '';
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'running' });
    await until(() => Promise.resolve(existsSync(join(h.root, 'vitest.pid'))), (ok) => ok);
    expect(await h.reader(head2)).toEqual({ state: 'not-judged', reason: 'running' });
    await until(() => Promise.resolve(h.privateFolders()), (names) => names.length === 2);
    // Time for a second job that does not wait; a job that waits stays at one install.
    await until(() => Promise.resolve(h.order()), (lines) => lines.length > 1, 700);
    expect(h.order()).toEqual(['install']);
    h.release();
    expect((await ended(h)).state).toBe('judged');
    expect(await ended(h, head2)).toEqual({ state: 'judged', passing: ['second head test passes on base'] });
    expect(h.order()).toEqual(['install', 'vitest-end', 'vitest-end', 'install', 'vitest-end']);
  }, 40_000);

  it('ends the work at its limit and removes its private folder', async () => {
    const h = makeHarness({ shortTimeout: true, hold: true });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({ state: 'not-judged', reason: 'timeout' });
    expect(await folderGone(h)).toEqual([]);
    expect(h.order()).toEqual(['install']);
  }, 40_000);

  it('removes a private folder in which a test left a closed folder', async () => {
    const h = makeHarness();
    writeFileSync(join(h.root, 'leave-closed-folder'), '');
    await h.reader(h.head);
    expect((await ended(h)).state).toBe('judged');
    expect(await folderGone(h)).toEqual([]);
  }, 40_000);

  it('ends its work and removes its private folder when the job is told to stop', async () => {
    const h = makeHarness({ hold: true });
    await h.reader(h.head);
    const pidFile = join(h.root, 'vitest.pid');
    await until(() => Promise.resolve(existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== ''), (ok) => ok);
    const vitest = Number(readFileSync(pidFile, 'utf8'));
    const job = Number(sh(h.root, `ps -o sid= -p ${vitest}`));
    expect(job).toBeGreaterThan(1);
    process.kill(job, 'SIGTERM');
    expect(await folderGone(h)).toEqual([]);
    expect(() => process.kill(vitest, 0)).toThrow('ESRCH');
    expect(existsSync(join(h.resultDir(h.head), 'word'))).toBe(false);
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'running' });
  }, 40_000);

  it('reads an old lock without a result as lost and starts nothing', async () => {
    const h = makeHarness();
    const dir = h.resultDir(h.head);
    mkdirSync(dir, { recursive: true });
    const old = String(Math.floor(Date.now() / 1000) - 4000);
    writeFileSync(join(dir, 'started'), `${old}\n`);
    utimesSync(dir, new Date(Number(old) * 1000), new Date(Number(old) * 1000));
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'lost' });
    expect(readdirSync(dir)).toEqual(['started']);
    expect(readdirSync(h.gateTmp).filter((name) => name.startsWith('fleet-base-tests.'))).toEqual([]);
  }, 10_000);

  it('answers not-judged when the host does not answer', async () => {
    // Without a scripted response the executor throws.
    for (const responses of [[], [{ exitCode: 255 }]]) {
      const { reader, calls } = readerWith(responses);
      await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'host-unanswered' });
      expect(calls).toHaveLength(1);
    }
  });

  it('starts nothing for an unsupported file name', async () => {
    const h = makeHarness({ badFileName: 'weird?.test.ts' });
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'files-unsupported' });
    expect(existsSync(h.resultDir(h.head))).toBe(false);
  }, 10_000);

  it('leaves the worktree and the branches of the clone as they were', async () => {
    const h = makeHarness();
    const state = () =>
      sh(h.repo, 'git symbolic-ref HEAD && git status --porcelain=v1 --ignored && git for-each-ref && git worktree list');
    const before = state();
    expect(before.split('\n')[0]).toBe('refs/heads/main');
    await h.reader(h.head);
    expect((await ended(h)).state).toBe('judged');
    expect(h.order()).toEqual(['install', 'vitest-end', 'vitest-end']);
    expect(state()).toBe(before);
  }, 20_000);

  it('does not judge a head that changes only a shell test', async () => {
    const h = makeHarness();
    writeTestFile(h.repo, 'tests/only.test.sh', 'shell test', 'value = 1');
    const head = sh(h.repo, 'git add . && git commit -qm shell && git rev-parse HEAD');
    await h.reader(head);
    expect(await ended(h, head)).toEqual({ state: 'not-judged', reason: 'no-tests-ran' });
    expect(h.order()).toEqual(['install', 'vitest-end']);
  }, 20_000);

  it('removes the recorded private folder of a lost job and no other', async () => {
    const h = makeHarness({ hold: true });
    const other = join(h.gateTmp, 'fleet-base-tests.other1');
    mkdirSync(other);
    await h.reader(h.head);
    const pidFile = join(h.root, 'vitest.pid');
    await until(() => Promise.resolve(existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== ''), (ok) => ok);
    process.kill(Number(sh(h.root, `ps -o sid= -p ${readFileSync(pidFile, 'utf8')}`)), 'SIGKILL');
    h.release();
    await until(() => Promise.resolve(h.order()), (lines) => lines.length === 3);
    expect(h.privateFolders()).toHaveLength(2);
    writeFileSync(join(h.resultDir(h.head), 'started'), `${Math.floor(Date.now() / 1000) - 4000}\n`);
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'lost' });
    const left = await until(() => Promise.resolve(h.privateFolders()), (names) => names.length === 1);
    expect(left).toEqual(['fleet-base-tests.other1']);
  }, 40_000);

  it('keeps no more of a report than the reader needs to refuse it', async () => {
    const h = makeHarness();
    writeFileSync(join(h.root, 'large-report'), '');
    await h.reader(h.head);
    expect(await ended(h)).toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    const reports = join(h.resultDir(h.head), 'reports');
    const bytes = readdirSync(reports).map((name) => readFileSync(join(reports, name)).length);
    expect(bytes).toEqual([8 * 1024 * 1024 + 1, 0]);
  }, 20_000);

  it('refuses a report when the runner writes a raw line break inside a string', async () => {
    const h = makeHarness({ rawLineBreak: true });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    const reports = join(h.resultDir(h.head), 'reports');
    const raw = readFileSync(join(reports, readdirSync(reports)[0] ?? ''), 'utf8');
    expect(raw).toContain('"title":"a title\nwith a raw break"');
    const withRawBreak = (breakCharacter: string): string =>
      `{"testResults":[{"assertionResults":[{"title":"a title${breakCharacter}with a raw break","status":"passed"}]}]}`;
    const { reader } = readerWith([done(withRawBreak('\r'))]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
  }, 20_000);

  it('refuses a report with invalid UTF-8 in an ignored field', async () => {
    const h = makeHarness({ invalidUtf8: true });
    await h.reader(h.head);
    expect(await ended(h)).toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    const reports = join(h.resultDir(h.head), 'reports');
    const raw = readFileSync(join(reports, readdirSync(reports)[0] ?? ''));
    expect(raw.includes(0xff)).toBe(true);
  }, 20_000);

  it('deletes no lost-job folder outside the recorded temporary base or without a recorded base', async () => {
    const h = makeHarness();
    const dir = h.resultDir(h.head);
    const old = String(Math.floor(Date.now() / 1000) - 4000);
    const outside = join(h.root, 'outside', 'fleet-base-tests.aaaaaa');
    const nested = join(h.gateTmp, 'nested', 'fleet-base-tests.bbbbbb');
    const linked = join(h.gateTmp, 'fleet-base-tests.cccccc');
    const dotdot = join(h.gateTmp, '..', 'fleet-base-tests.dddddd');
    const target = join(h.gateTmp, 'link-target');
    for (const folder of [outside, nested, dotdot, target]) {
      mkdirSync(folder, { recursive: true });
    }
    symlinkSync(target, linked);
    const cases: readonly (readonly [string, string, string | null])[] = [
      ['a folder outside the recorded base', outside, h.gateTmp],
      ['a folder nested in the recorded base', nested, h.gateTmp],
      ['a symlink', linked, h.gateTmp],
      ['a path containing ..', dotdot, h.gateTmp],
      ['a recorded base that is not the base of the host', outside, join(h.root, 'other-base')],
      ['no recorded base at all', outside, null],
    ];
    for (const [name, privatePath, recordedBase] of cases) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'started'), `${old}\n`);
      writeFileSync(join(dir, 'private'), `${privatePath}\n`);
      if (recordedBase === null) {
        rmSync(join(dir, 'tmpbase'), { force: true });
      } else {
        writeFileSync(join(dir, 'tmpbase'), `${recordedBase}\n`);
      }
      expect(await h.reader(h.head), name).toEqual({ state: 'not-judged', reason: 'lost' });
      expect(existsSync(privatePath), name).toBe(true);
    }
  }, 20_000);

  it('refuses with setup-failed before printing started when the common git directory cannot be resolved', async () => {
    const h = makeHarness({ gitWithoutCommonDir: true });
    expect(await h.reader(h.head)).toEqual({ state: 'not-judged', reason: 'setup-failed' });
    expect(existsSync(h.resultDir(h.head))).toBe(false);
    expect(h.order()).toEqual([]);
  }, 20_000);
});

describe('BaseTestRun.helper hostile input', () => {
  it('refuses more than 1 MiB of file names with files-unsupported and starts nothing', async () => {
    const long = `packages/demo/src/${'a'.repeat(1024 * 1024)}.test.ts\0`;
    const { reader, calls } = readerWith([['NONE'], { stdout: long }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'files-unsupported' });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['reads 8 MiB of reports', 0, { state: 'judged', passing: ['one', 'two'] }],
    ['refuses one byte more than 8 MiB of reports', 1, { state: 'not-judged', reason: 'report-unreadable' }],
  ])('%s', async (_name, extra, expected) => {
    const half = 4 * 1024 * 1024;
    const { reader } = readerWith([done(reportOf(half, 'one'), reportOf(half + extra, 'two'))]);
    await expect(reader('b'.repeat(40))).resolves.toEqual(expected);
  });

  it.each([
    ['no file', [], { state: 'not-judged', reason: 'no-tests-ran' }],
    ['a file without a result', [{ assertionResults: [] }], { state: 'not-judged', reason: 'no-tests-ran' }],
    ['only a skipped test', [{ assertionResults: [{ title: 't', status: 'pending' }] }], { state: 'not-judged', reason: 'no-tests-ran' }],
    ['only a failed test', [{ assertionResults: [{ title: 't', status: 'failed' }] }], { state: 'judged', passing: [] }],
  ])('tells a run without tests from a run without a passing test: %s', async (_name, testResults, expected) => {
    const { reader } = readerWith([done(JSON.stringify({ testResults }))]);
    await expect(reader('b'.repeat(40))).resolves.toEqual(expected);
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

  it('refuses a report whose status contains a line break and accepts escaped line breaks in title and multi-line json formatting', async () => {
    const report = (status: string, title: string): string =>
      JSON.stringify({ testResults: [{ assertionResults: [{ title, status }] }] });
    for (const status of ['passed\r', 'passed\n', 'passed\r\n']) {
      const { reader } = readerWith([done(report(status, 'kept title'))]);
      await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason: 'report-unreadable' });
    }
    // A title with an escaped line break and a pretty-printed report stay accepted.
    for (const title of ['a title\nwith a break', 'a title\rwith a break']) {
      const pretty = JSON.stringify(
        { testResults: [{ assertionResults: [{ title, status: 'passed' }] }] },
        null,
        2,
      );
      const { reader } = readerWith([done(pretty)]);
      await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing: [title] });
    }
  });

  it.each([
    ['a valid report between NUL bytes', `DONE 1\0${VALID_REPORT}\0`, { state: 'judged', passing: ['kept title'] }],
    ['a NUL byte inside a report', 'DONE 1\0{"a":1\0"b":2}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a report without its closing NUL', `DONE 1\0${VALID_REPORT}`, { state: 'not-judged', reason: 'report-unreadable' }],
    ['more reports than the count names', `DONE 1\0${VALID_REPORT}\0${VALID_REPORT}\0`, { state: 'not-judged', reason: 'report-unreadable' }],
    ['fewer reports than the count names', `DONE 2\0${VALID_REPORT}\0`, { state: 'not-judged', reason: 'report-unreadable' }],
    ['more reports than the host may send', 'DONE 65\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a count that is no number', 'DONE many\0', { state: 'not-judged', reason: 'report-unreadable' }],
    [
      'a status over the string limit',
      `DONE 1\0${JSON.stringify({ testResults: [{ assertionResults: [{ title: 'kept title', status: 'p'.repeat(65) }] }] })}\0`,
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'a replacement character from invalid UTF-8 in an ignored field',
      'DONE 1\0{"ignored":"\uFFFD","testResults":[{"assertionResults":[{"title":"kept title","status":"passed"}]}]}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    ['a missing title field', 'DONE 1\0{"testResults":[{"assertionResults":[{"status":"passed"}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a missing status field', 'DONE 1\0{"testResults":[{"assertionResults":[{"title":"kept title"}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a missing testResults field', 'DONE 1\0{"assertionResults":[]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a missing assertionResults field', 'DONE 1\0{"testResults":[{"status":"passed"}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null title field', 'DONE 1\0{"testResults":[{"assertionResults":[{"title":null,"status":"passed"}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null status field', 'DONE 1\0{"testResults":[{"assertionResults":[{"title":"kept title","status":null}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null testResults field', 'DONE 1\0{"testResults":null}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null assertionResults field', 'DONE 1\0{"testResults":[{"assertionResults":null}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a wrong title type', 'DONE 1\0{"testResults":[{"assertionResults":[{"title":5,"status":"passed"}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a wrong status type', 'DONE 1\0{"testResults":[{"assertionResults":[{"title":"kept title","status":5}]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a wrong testResults type', 'DONE 1\0{"testResults":{"assertionResults":[]}}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a wrong assertionResults type', 'DONE 1\0{"testResults":[{"assertionResults":{"0":{"title":"kept title","status":"passed"}}}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a string report root', 'DONE 1\0"report"\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a number report root', 'DONE 1\0' + '7\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['an array report root', 'DONE 1\0[]\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null report root', 'DONE 1\0null\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null suite entry', 'DONE 1\0{"testResults":[null]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a string suite entry', 'DONE 1\0{"testResults":["suite"]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['an array suite entry', 'DONE 1\0{"testResults":[[]]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a null assertion entry', 'DONE 1\0{"testResults":[{"assertionResults":[null]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['a string assertion entry', 'DONE 1\0{"testResults":[{"assertionResults":["assertion"]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    ['an array assertion entry', 'DONE 1\0{"testResults":[{"assertionResults":[[]]}]}\0', { state: 'not-judged', reason: 'report-unreadable' }],
    [
      'an array-like report root beside the valid fields',
      'DONE 1\0{"0":1,"length":1,"testResults":[{"assertionResults":[{"title":"kept title","status":"passed"}]}]}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'an array-like suite beside the valid fields',
      'DONE 1\0{"testResults":[{"0":1,"length":1,"assertionResults":[{"title":"kept title","status":"passed"}]}]}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'an array-like assertion beside the valid fields',
      'DONE 1\0{"testResults":[{"assertionResults":[{"0":1,"length":1,"title":"kept title","status":"passed"}]}]}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'a __proto__ key that replaces a required key',
      'DONE 1\0{"__proto__":{"testResults":[{"assertionResults":[{"title":"kept title","status":"passed"}]}]}}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'a constructor key that replaces a required key',
      'DONE 1\0{"constructor":{"testResults":[{"assertionResults":[{"title":"kept title","status":"passed"}]}]}}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'a prototype key that replaces a required key',
      'DONE 1\0{"prototype":{"testResults":[{"assertionResults":[{"title":"kept title","status":"passed"}]}]}}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'a reserved key that replaces an assertion field',
      'DONE 1\0{"testResults":[{"assertionResults":[{"constructor":"kept title","status":"passed"}]}]}\0',
      { state: 'not-judged', reason: 'report-unreadable' },
    ],
    [
      'reserved keys beside the valid fields',
      'DONE 1\0{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"testResults":[{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"assertionResults":[{"title":"kept title","status":"passed","__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true}}]}]}\0',
      { state: 'judged', passing: ['kept title'] },
    ],
  ])('decodes hostile read stdout and report shapes with typed results: %s', async (_name, stdout, expected) => {
    const { reader } = readerWith([{ stdout }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual(expected);
    // No report may reach the prototype of the objects around it.
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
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

  it('reads the titles of a report that carries a reporter field over the string limit', async () => {
    const { reader } = readerWith([done(reportOf(20_000, 'kept title'))]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing: ['kept title'] });
  });

  it('reads a suite with more results than one decoded list may hold', async () => {
    const assertionResults = Array.from({ length: 1_500 }, (_, i) => ({ title: `t${i}`, status: i < 1_498 ? 'failed' : 'passed' }));
    const { reader } = readerWith([done(JSON.stringify({ testResults: [{ assertionResults }] }))]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing: ['t1498', 't1499'] });
  });

  it('names the first 500 of 501 titles', async () => {
    const assertionResults = Array.from({ length: 501 }, (_, i) => ({ title: `t${i}`, status: 'passed' }));
    const { reader } = readerWith([done(JSON.stringify({ testResults: [{ assertionResults }] }))]);
    const passing = assertionResults.slice(0, 500).map(({ title }) => title);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'judged', passing });
  });

  it.each([
    [40, { state: 'not-judged', reason: 'running' }, 3],
    [41, { state: 'not-judged', reason: 'files-unsupported' }, 2],
  ])('answers for %i changed test files', async (count, expected, commands) => {
    const stdout = Array.from({ length: count }, (_, i) => `packages/demo/src/f${i}.test.ts\0`).join('');
    const { reader, calls } = readerWith([['NONE'], { stdout }, ['STARTED']]);
    await expect(reader('b'.repeat(40))).resolves.toEqual(expected);
    expect(calls).toHaveLength(commands);
  });

  it.each([
    [3_000, 'running'],
    [3_001, 'lost'],
  ])('reads a lock of %i seconds without a word as %s', async (age, reason) => {
    const { reader } = readerWith([[`AGE ${age}`]]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'not-judged', reason });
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
    const { reader, calls } = readerWith([['NONE'], { stdout: 'packages/demo/src/prod.ts\0packages/a.test.d/README.md\0' }]);
    await expect(reader('b'.repeat(40))).resolves.toEqual({ state: 'nothing-to-run' });
    expect(calls).toHaveLength(2);
  });

  it('answers nothing-to-run when the base and head commits are equal', async () => {
    const { reader, calls } = readerWith([]);
    await expect(reader('a'.repeat(40))).resolves.toEqual({ state: 'nothing-to-run' });
    expect(calls).toHaveLength(0);
  });
});
