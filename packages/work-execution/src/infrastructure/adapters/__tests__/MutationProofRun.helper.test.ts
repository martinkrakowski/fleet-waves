import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MUTATION_DIFF_MAX_LENGTH, partitionDiff, RunMutationProofUseCase } from '@fleet/evidence-and-acceptance';

import type {
  CommandExecutorPort, CommandRunOptions, CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { MAX_REPORT_BYTES } from '../HostTestProof.helper.js';
import {
  createMutationProofPort, KILL_GRACE_SECONDS, LOCK_WAIT_SECONDS, MUTATION_DIFF_GIT_ARGS,
  MUTATION_MAX_WORK_SECONDS, MUTATION_PREP_SECONDS, MUTATION_PROOF_INNER_SCRIPT,
  MUTATION_PROOF_OUTER_SCRIPT, MUTATION_PROOF_PREP_SCRIPT, MUTATION_PROOF_REMOVE_SH,
  MUTATION_SWEEP_AGE_SECONDS, SLOT_WAIT_SECONDS,
} from '../MutationProofRun.helper.js';

vi.setConfig({ testTimeout: 120_000 });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../');
const NODE_MODULES = join(REPO_ROOT, 'node_modules');
const GATE_SLOT = join(REPO_ROOT, 'bin/gate-slot');
const BASE_TEST = `import { it, expect } from 'vitest';
import { value } from './prod.mjs';
it('base test tolerates either source', () => expect(value).toBeGreaterThan(0));
`;
const HEAD_TEST = `import { it, expect } from 'vitest';
import { value } from './prod.mjs';
it('head test depends on source', () => expect(value).toBe(2));
`;
/** Prints 2 MB on each output stream. */
const NOISE = 'head -c 2000000 /dev/zero | tr "\\0" x; echo; head -c 2000000 /dev/zero | tr "\\0" x >&2\n';
const COMMAND = ['vitest', 'run', 'src'];

interface HarnessOptions {
  readonly failBuild?: boolean;
  readonly workSeconds?: number;
  readonly extraEnv?: Record<string, string>;
  readonly baseExtra?: Record<string, string | Buffer>;
  readonly removeBaseFiles?: readonly string[];
  readonly headExtra?: Record<string, string | Buffer>;
  readonly headTest?: string;
  readonly globalGitConfig?: boolean;
  /** Links of the base commit: name and target. */
  readonly baseLinks?: Record<string, string>;
  /** Install and build print 2 MB on each stream. */
  readonly noisyYarn?: boolean;
  /** Start every host command inside the caller's checkout. */
  readonly executorCwdIsRepo?: boolean;
}

interface Harness {
  readonly root: string;
  readonly gateTmp: string;
  readonly repo: string;
  readonly state: string;
  readonly base: string;
  readonly initialSnapshot: string;
  readonly initialIndex: Buffer;
  readonly executor: CommandExecutorPort;
  readonly calls: readonly (readonly string[])[];
  readonly env: Record<string, string>;
  port(): ReturnType<typeof createMutationProofPort>;
  useCase(): RunMutationProofUseCase;
  readDiff(): ReturnType<ReturnType<typeof createMutationProofPort>['readDiff']>;
  order(): readonly string[];
  records(): readonly string[];
  folders(): readonly string[];
  /** Folders beside the worktree, named like the private ones; a finished or swept run leaves none. */
  workFolders(): readonly string[];
  /** The folder the command ran in, as the install of the last run saw it. */
  copyFolder(): string;
  snapshot(): string;
}

const harnesses: Harness[] = [];

function sh(cwd: string, script: string, env?: Record<string, string>): string {
  const r = spawnSync('sh', ['-c', script], {
    cwd, encoding: 'utf8', env: env ?? { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd },
  });
  if (r.status !== 0) throw new Error(`setup failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function sourcePatchOf(diff: string): string {
  const parts = partitionDiff(diff);
  if (!parts.ok) throw new Error('unreachable');
  return parts.sourcePatch;
}

/** What plain git answers to the fixed diff command; it may not refresh the index. */
function plainDiff(repo: string, base: string): string {
  const r = spawnSync('git', ['-c', 'diff.autoRefreshIndex=false', ...MUTATION_DIFF_GIT_ARGS, base, '--'], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`diff failed: ${r.stderr}`);
  return r.stdout;
}

function scriptAt(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

function writeFile(root: string, relative: string, content: string | Buffer): void {
  const target = join(root, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function makeHarness(options: HarnessOptions = {}): Harness {
  // The real path of the root: the copy is made where the worktree really is, so the root is real too.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-mutation-proof-test-')));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const gateTmp = join(root, 'gate-tmp');
  const lockDir = join(root, 'locks');
  for (const dir of [repo, bin, state, gateTmp, lockDir]) mkdirSync(dir, { recursive: true });
  scriptAt(join(bin, 'yarn'), `${options.noisyYarn === true ? NOISE : ''}if [ "$1" = install ]; then
  echo install >> "$HOME/order"
  pwd >> "$HOME/cwd"
  printf 'network=%s telemetry=%s\n' "${"$"}{YARN_ENABLE_NETWORK:-missing}" "${"$"}{YARN_ENABLE_TELEMETRY:-missing}" >> "$HOME/yarn-net"
  [ -f "$HOME/fail-install" ] && exit 4
  [ -e node_modules ] || ln -s "${NODE_MODULES}" node_modules
  exit 0
fi
if [ "$1" = build ]; then
  echo build >> "$HOME/order"
  [ -f "$HOME/fail-build" ] && exit 5
  grep -rl 'BUILD FAIL' src >/dev/null 2>&1 && exit 5
  exit 0
fi
exit 2`);

  sh(repo, 'git init -q -b main . && git config user.email t@example.invalid && git config user.name test');
  writeFile(repo, 'package.json', '{"private":true,"type":"module"}\n');
  writeFile(repo, 'src/prod.mjs', 'export const value = 1;\n');
  writeFile(repo, 'src/base.test.mjs', BASE_TEST);
  for (const [name, content] of Object.entries(options.baseExtra ?? {})) writeFile(repo, name, content);
  for (const [name, target] of Object.entries(options.baseLinks ?? {})) symlinkSync(target, join(repo, name));
  sh(repo, 'git add -A && git commit -qm base');
  const base = sh(repo, 'git rev-parse HEAD');

  writeFile(repo, 'src/prod.mjs', 'export const value = 2;\n');
  writeFile(repo, 'src/change.test.mjs', options.headTest ?? HEAD_TEST);
  for (const [name, content] of Object.entries(options.headExtra ?? {})) writeFile(repo, name, content);
  for (const name of options.removeBaseFiles ?? []) rmSync(join(repo, name));
  sh(repo, 'git add -A');

  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: root, LANG: 'C', TMPDIR: gateTmp, XDG_STATE_HOME: state,
    FLEET_V2_GATE_TMPDIR: gateTmp, FLEET_V2_GATE_LOCK_DIR: lockDir,
    FLEET_V2_GATE_POLL_SECONDS: '1', ...options.extraEnv,
  };
  if (options.failBuild === true) writeFileSync(join(root, 'fail-build'), '');
  if (options.globalGitConfig === true) {
    for (const name of ['filter.sh', 'hook.sh', 'diff.sh']) {
      scriptAt(join(root, name), `echo ran > "${root}/marker"`);
    }
    scriptAt(join(repo, '.git/hooks/post-checkout'), `echo ran > "${root}/marker"`);
    writeFile(root, 'gitconfig', `[filter "probe"]\n  clean = ${join(root, 'filter.sh')}\n  smudge = ${join(root, 'filter.sh')}\n[core]\n  hooksPath = ${join(root, 'hook.sh')}\n[diff]\n  external = ${join(root, 'diff.sh')}\n`);
    env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
  }
  const calls: string[][] = [];
  const local = new LocalExecutor();
  const executor: CommandExecutorPort = {
    run(argv: readonly string[], runOptions?: CommandRunOptions): Promise<CommandRunResult> {
      calls.push([...argv]);
      return local.run(argv, { ...runOptions, env, ...(options.executorCwdIsRepo === true ? { cwd: repo } : {}) });
    },
  };
  const recordDir = join(state, 'fleet-v2', 'mutation-proof');
  const harness: Harness = {
    root, gateTmp, repo, state: recordDir, base, executor, calls, env,
    initialSnapshot: '', initialIndex: readFileSync(join(repo, '.git/index')),
    port: () => createMutationProofPort({
      executor, gateSlot: { path: GATE_SLOT, slots: 2 },
      workSeconds: options.workSeconds ?? 120, commandTimeoutMs: 8000,
    }),
    useCase: () => new RunMutationProofUseCase({ port: createMutationProofPort({
      executor, gateSlot: { path: GATE_SLOT, slots: 2 },
      workSeconds: options.workSeconds ?? 120, commandTimeoutMs: 8000,
    }) }),
    readDiff: () => harness.port().readDiff({ worktreePath: repo, baseCommit: base }),
    order: () => existsSync(join(root, 'order')) ? readFileSync(join(root, 'order'), 'utf8').trim().split('\n') : [],
    records: () => existsSync(recordDir) ? readdirSync(recordDir).filter((n) => n !== 'host.lock') : [],
    folders: () => readdirSync(gateTmp).filter((n) => n.startsWith('fleet-mutation-proof.')),
    workFolders: () => readdirSync(root).filter((n) => n.startsWith('fleet-mutation-proof.')),
    copyFolder: () => existsSync(join(root, 'cwd'))
      ? (readFileSync(join(root, 'cwd'), 'utf8').trim().split('\n').at(-1) ?? '')
      : '',
    snapshot: () => {
      const files: string[] = [];
      const visit = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (dir === repo && entry.name === '.git') continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) visit(full);
          else files.push(`${full.slice(repo.length)}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
        }
      };
      visit(repo);
      return JSON.stringify({
        files,
        index: createHash('sha256').update(readFileSync(join(repo, '.git/index'))).digest('hex'),
        status: sh(repo, 'git status --ignored --porcelain'),
        refs: sh(repo, 'git for-each-ref'),
        worktrees: sh(repo, 'git worktree list'),
      });
    },
  };
  Object.assign(harness, { initialSnapshot: harness.snapshot() });
  harnesses.push(harness);
  return harness;
}

const harnessWithSnapshot = makeHarness;

/** A copy of the checkout below a parent of this name; the program `leave-marker` tells whether a name was run. */
function repoBelow(h: Harness, name: string): { readonly parent: string; readonly repo: string } {
  scriptAt(join(h.root, 'bin', 'leave-marker'), ': > "$HOME/marker"');
  const parent = join(h.root, name);
  const repo = `${parent}/repo`;
  mkdirSync(parent);
  cpSync(h.repo, repo, { recursive: true, verbatimSymlinks: true });
  return { parent, repo };
}

/** The private folder and the record of a run, and the arguments that start its preparation alone. */
function prepare(h: Harness, name: string, worktree: string) {
  const tmp = join(h.gateTmp, name);
  const dir = join(h.state, name);
  for (const path of [tmp, dir]) mkdirSync(path, { recursive: true });
  writeFileSync(join(tmp, 'stdin'), `${worktree}\n`);
  return {
    dir,
    argv: ['-c', MUTATION_PROOF_PREP_SCRIPT, 'fleet-mutation-proof-prep', h.base, tmp, dir, '0', '0', 'no', 'sha1'],
    remove: () => { for (const path of [tmp, dir]) rmSync(path, { recursive: true, force: true }); },
  };
}

/** A parent of its own with a checkout and two other worktrees, a temporary folder and a state folder. */
function standInHost(h: Harness, name: string) {
  const { parent, repo } = repoBelow(h, name);
  const dirs = { parent, repo, tmp: join(h.gateTmp, name), state: join(h.root, `state-${name}`) };
  for (const other of ['other', 'another']) writeFile(parent, `${other}/src/kept`, 'kept\n');
  mkdirSync(dirs.tmp);
  const list = () => sh(h.root, `find "${parent}" -type f ! -path '*/.git/*' ! -path '*/fleet-mutation-proof.*' | sort | xargs -d '\n' sha256sum`);
  const before = list();
  const env = { ...h.env, TMPDIR: dirs.tmp, FLEET_V2_GATE_TMPDIR: dirs.tmp, XDG_STATE_HOME: dirs.state };
  const records = join(dirs.state, 'fleet-v2', 'mutation-proof');
  return {
    ...dirs, env,
    /** What a run changed: nothing when all worktrees are whole and no folder of a run is left. */
    changes(): readonly string[] {
      if (!existsSync(parent)) return ['the parent is gone'];
      const left = [parent, dirs.tmp, records].flatMap((path) => existsSync(path) ? readdirSync(path) : [])
        .filter((entry) => entry.startsWith('fleet-mutation-proof.'));
      return list() === before ? left : ['a worktree changed', ...left];
    },
  };
}

/** One run of the outer script with a slot program that ends at once, if not told otherwise; gives the exit code and the output. */
function runOuter(h: Harness, host: ReturnType<typeof standInHost>, diff: string, outer: string, prep: string, slotBody = 'exit 0') {
  const slot = join(h.root, 'stand-in-slot');
  if (!existsSync(slot)) scriptAt(slot, slotBody);
  return new Promise<{ readonly code: number | null; readonly out: string }>((done) => {
    const child = spawn('sh', ['-c', outer, 'fleet-mutation-proof', h.base, slot, '2', '20',
      String(Buffer.byteLength(diff)), '0', 'no', 'sha1', '8388609', MUTATION_PROOF_INNER_SCRIPT, prep],
    { env: host.env, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (data: Buffer) => { out += data.toString(); });
    child.stdin.on('error', () => { /* A stopped script does not read its input to the end. */ });
    child.on('close', (code) => done({ code, out }));
    child.stdin.end(`${host.repo}\n${diff}true\0`);
  });
}

/** Copies of a script that send themselves the signal after one line each, from the line that starts with `from`. */
function stoppedAfterEachLine(script: string, from: string): readonly { readonly line: string; readonly script: string }[] {
  const lines = script.split('\n');
  const first = lines.findIndex((line) => line.startsWith(from));
  if (first < 0) throw new Error(`no line starts with ${from}`);
  return lines.slice(first).map((line, index) => ({
    line: `${first + index + 1}: ${line}`,
    // $$ is the shell that runs this very script.
    script: [...lines.slice(0, first + index + 1), 'kill -TERM $$', ...lines.slice(first + index + 1)].join('\n'),
  })).filter((copy) => spawnSync('sh', ['-n', '-c', copy.script]).status === 0);
}

/** Whether the file is there within 30 s. */
async function appears(path: string): Promise<boolean> {
  const deadline = Date.now() + 30_000;
  while (!existsSync(path) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return existsSync(path);
}

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    expect(h.folders()).toEqual([]);
    expect(h.workFolders()).toEqual([]);
    expect(h.records()).toEqual([]);
    expect(h.snapshot()).toBe(h.initialSnapshot);
    rmSync(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('MutationProofRun', () => {  it('proves: the changed test fails when only the source is reverted', async () => {
    const h = harnessWithSnapshot();
    const result = await h.useCase().runMutationProof({ worktreePath: h.repo, baseCommit: h.base, testCommand: COMMAND });
    expect(result.verdict).toBe('proves');
    expect(result.reason).toBe('test-failed-without-change');
    expect(result.baseline).toEqual({ result: 'pass', testCount: 2 });
    expect(result.mutated).toEqual({ result: 'fail', testCount: 2 });
    expect(h.order()).toEqual(['install', 'build', 'install', 'build']);
  });
  it('vacuous: the changed test still passes when the source is reverted', async () => {
    const h = harnessWithSnapshot({ headTest: `import { it, expect } from 'vitest';
it('source-independent test', () => expect(1 + 1).toBe(2));
` });
    const result = await h.useCase().runMutationProof({ worktreePath: h.repo, baseCommit: h.base, testCommand: COMMAND });
    expect(result.verdict).toBe('vacuous');
    expect(result.reason).toBe('test-passed-without-change');
    expect(result.baseline).toEqual({ result: 'pass', testCount: 2 });
    expect(result.mutated).toEqual({ result: 'pass', testCount: 2 });
  });
  it('refuses a worktree that changed after the diff was read and starts no test', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    expect(diff.ok).toBe(true);
    writeFile(h.repo, 'src/prod.mjs', 'export const value = 3;\n');
    sh(h.repo, 'git add -A');
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: false, reason: 'worktree-changed' });
    expect(await h.port().runRevertedTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, sourcePatch: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: false, reason: 'run-refused' });
    expect(h.order()).toEqual([]);
    writeFile(h.repo, 'src/prod.mjs', 'export const value = 2;\n');
    writeFileSync(join(h.repo, '.git/index'), h.initialIndex);
  });
  it('answers source-patch-not-reverted and starts no test when the patch does not apply', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const broken = 'diff --git a/src/nope.mjs b/src/nope.mjs\n--- a/src/nope.mjs\n+++ b/src/nope.mjs\n@@ -1 +1 @@\n-x\n+y\n';
    const request = { worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND };
    expect(await h.port().runRevertedTests({ ...request, sourcePatch: broken }))
      .toEqual({ ok: false, reason: 'source-patch-not-reverted' });
    expect(await h.port().runRevertedTests({ ...request, sourcePatch: '' }))
      .toEqual({ ok: false, reason: 'source-patch-not-reverted' });
    expect(h.order()).toEqual([]);
  });
  it('a test file that cannot be loaded is an error and never a failure', async () => {
    const h = harnessWithSnapshot({ headExtra: { 'src/load.test.mjs': "import './missing.mjs';\n" } });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'error', testCount: 0 } });
    const fake = (payload: string, code = 1) => {
      writeFile(h.root, 'payload', payload);
      return ['sh', '-c', 'cp "$HOME/payload" "${2#--outputFile=}"; exit ' + code, 'sh'];
    };
    const errorAnswer = { ok: true, run: { result: 'error', testCount: 0 } };
    const reportPrefix = '{"padding":"';
    const reportSuffix = '","testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed"}]}]}';
    const paddingBytes = MAX_REPORT_BYTES - Buffer.byteLength(reportPrefix + reportSuffix, 'utf8');
    const multibyteReport = `${reportPrefix}${'é'.repeat(Math.floor(paddingBytes / 2))}${'a'.repeat(paddingBytes % 2)}${reportSuffix} `;
    const onePassingSuite = '{"status":"passed","assertionResults":[{"title":"t","status":"passed"}]}';
    const hostileReports: readonly (readonly [string, number])[] = [
      ['not json', 1],
      ['{}', 1],
      ['{"testResults":null}', 1],
      ['{"testResults":{}}', 1],
      ['{"testResults":[]}', 1],
      [`{"__proto__":{},"testResults":[${onePassingSuite}]}`, 0],
      [`{"constructor":{},"testResults":[${onePassingSuite}]}`, 0],
      [`{"prototype":{},"testResults":[${onePassingSuite}]}`, 0],
      [`{"testResults":[{"__proto__":{},${onePassingSuite.slice(1)}]}`, 0],
      ['{"testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed","constructor":{}}]}]}', 0],
      ['{"testResults":[{"status":"failed","assertionResults":[]}]}', 1],
      ['{"testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed"}]}]}', 1],
      ['{"testResults":[{"status":"failed","assertionResults":[{"title":"t","status":"passed"}]}]}', 0],
      ['{"testResults":[{"status":"unknown","assertionResults":[{"title":"t","status":"passed"}]}]}', 0],
      ['{"testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed"},{"title":"u","status":"unknown"}]}]}', 0],
      ['{"testResults":[{"status":"failed","assertionResults":[{"title":"t","status":"failed"}]}]}', 1],
      ['{"testResults":[{"status":"failed","assertionResults":[{"title":"t","status":"failed"}]}]}', 86],
      ['x'.repeat(MAX_REPORT_BYTES + 1), 1],
      [multibyteReport, 0],
    ];
    for (const [payload, code] of hostileReports) {
      expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: fake(payload, code) }))
        .toEqual(errorAnswer);
    }
    expect(await h.port().runBaselineTests({
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff,
      testCommand: fake('{"extra":1,"testResults":[{"name":"f","status":"passed","assertionResults":[{"title":"t","status":"passed","duration":1}]}]}', 0),
    })).toEqual({ ok: true, run: { result: 'pass', testCount: 1 } });
  });
  it('a failed build is an error with no tests counted', async () => {
    const h = harnessWithSnapshot({ failBuild: true });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'error', testCount: 0 } });
    expect(h.order()).toEqual(['install', 'build']);
  });
  it('a command that exits 1 without a report is an error', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: ['sh', '-c', 'exit 1'],
    })).toEqual({ ok: true, run: { result: 'error', testCount: 0 } });
  });
  it('ends the tests at the time limit and leaves no process and no folder', async () => {
    const h = harnessWithSnapshot({
      workSeconds: 15,
      headExtra: { 'src/sleeper.test.mjs': `import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.HOME + '/sleeper.pid', String(process.pid));
it('sleeps until the limit', () => new Promise(() => {}), 600_000);
` },
    });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'timeout', testCount: 0 } });
    const pid = Number(readFileSync(join(h.root, 'sleeper.pid'), 'utf8'));
    let gone = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch { gone = true; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(gone).toBe(true);
  });
  it('removes its folder when the run is told to stop', async () => {
    const h = harnessWithSnapshot({
      headExtra: { 'src/hold.test.mjs': `import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.HOME + '/test-started', '1');
it('holds until stopped', () => new Promise(() => {}), 600_000);
` },
    });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const input = `${h.repo}\n${diff.diff}` + COMMAND.map((entry) => `${entry}\0`).join('');
    const answer = await new Promise<CommandRunResult>((done, fail) => {
      const child = spawn('sh', ['-c', MUTATION_PROOF_OUTER_SCRIPT, 'fleet-mutation-proof',
        h.base, GATE_SLOT, '2', '120', String(Buffer.byteLength(diff.diff)), '0', 'no', 'sha1',
        '8388609', MUTATION_PROOF_INNER_SCRIPT, MUTATION_PROOF_PREP_SCRIPT], {
        env: h.env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', fail);
      child.on('close', (code, signal) => done({ exitCode: code, signal, stdout, stderr }));
      child.stdin.end(input);
      const deadline = Date.now() + 30_000;
      const poll = () => {
        if (existsSync(join(h.root, 'test-started'))) child.kill('SIGTERM');
        else if (Date.now() < deadline) setTimeout(poll, 50);
        else child.kill('SIGTERM');
      };
      poll();
    });
    expect([143, 'SIGTERM']).toContain(answer.signal ?? answer.exitCode);
    expect(h.folders()).toEqual([]);
    expect(h.workFolders()).toEqual([]);
    expect(h.records()).toEqual([]);
  });
  it('removes the recorded folder of a killed run and no other folder', async () => {
    const h = harnessWithSnapshot();
    const recordDir = h.state;
    const otherBase = join(h.root, 'other-tmp');
    mkdirSync(otherBase, { recursive: true });
    const old = join(h.gateTmp, 'fleet-mutation-proof.Old123');
    const young = join(h.gateTmp, 'fleet-mutation-proof.Yng456');
    const outside = join(otherBase, 'fleet-mutation-proof.Out789');
    const symlink = join(h.gateTmp, 'fleet-mutation-proof.Sym000');
    const makeRecord = (name: string, target: string, age: number) => {
      const rec = join(recordDir, name);
      mkdirSync(rec, { recursive: true });
      writeFile(recordDir, `${name}/tmpbase`, h.gateTmp + '\n');
      writeFile(recordDir, `${name}/private`, target + '\n');
      writeFile(recordDir, `${name}/started`, String(Math.floor(Date.now() / 1000) - age) + '\n');
      mkdirSync(target, { recursive: true });
    };
    makeRecord('fleet-mutation-proof.Old123', old, 4000);
    makeRecord('fleet-mutation-proof.Yng456', young, 10);
    makeRecord('fleet-mutation-proof.Out789', outside, 4000);
    mkdirSync(join(recordDir, 'fleet-mutation-proof.Sym000'), { recursive: true });
    writeFile(recordDir, 'fleet-mutation-proof.Sym000/tmpbase', h.gateTmp + '\n');
    writeFile(recordDir, 'fleet-mutation-proof.Sym000/private', symlink + '\n');
    writeFile(recordDir, 'fleet-mutation-proof.Sym000/started', '1\n');
    symlinkSync(old, symlink);
    try {
      const diff = await h.readDiff();
      if (!diff.ok) throw new Error('unreachable');
      expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
        .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
      expect(existsSync(old)).toBe(false);
      expect(existsSync(young)).toBe(true);
      expect(existsSync(outside)).toBe(true);
      expect(lstatSync(symlink).isSymbolicLink()).toBe(true);
    } finally {
      for (const target of [old, young, outside, symlink]) rmSync(target, { recursive: true, force: true });
      for (const name of readdirSync(recordDir)) {
        if (name.startsWith('fleet-mutation-proof.')) rmSync(join(recordDir, name), { recursive: true, force: true });
      }
    }
  });
  it('two runs at the same time use two folders and give two answers', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const request = { worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND };
    const first = h.port().runBaselineTests(request);
    const second = h.port().runBaselineTests(request);
    let seen = 0;
    const deadline = Date.now() + 20_000;
    while (h.records().length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    seen = new Set(h.records()).size;
    expect(seen).toBeGreaterThanOrEqual(2);
    expect(await Promise.all([first, second])).toEqual([
      { ok: true, run: { result: 'pass', testCount: 2 } },
      { ok: true, run: { result: 'pass', testCount: 2 } },
    ]);
  });
  it('refuses untracked files, and a link that leaves the copy', async () => {
    const h = harnessWithSnapshot();
    writeFile(h.repo, 'src/untracked.mjs', 'export const x = 1;\n');
    expect(await h.readDiff()).toEqual({ ok: false, reason: 'untracked-files-present' });
    rmSync(join(h.repo, 'src/untracked.mjs'));
    symlinkSync('/etc/passwd', join(h.repo, 'src/escape.mjs'));
    sh(h.repo, 'git add -A');
    const diff = await h.readDiff();
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: false, reason: 'link-outside' });
    expect(h.order()).toEqual([]);
    rmSync(join(h.repo, 'src/escape.mjs'));
    sh(h.repo, 'git add -A');
  });
  it('binds binary, deleted and new files and unusual file names', async () => {
    const h = harnessWithSnapshot({
      baseExtra: { 'src/removed.mjs': 'export const gone = true;\n', 'src/bin.dat': Buffer.from([0, 1, 2]) },
      removeBaseFiles: ['src/removed.mjs'],
      headExtra: {
        'src/bin.dat': Buffer.from([0, 9, 8, 7]),
        'src/sp ace.txt': 'a\n', 'src/-dash.txt': 'b\n', 'src/line\nbreak.txt': 'c\n',
        'src/new.mjs': 'export const added = 1;\n',
        'src/reserved.test.mjs': `import { it, expect } from 'vitest';
import { value } from './prod.mjs';
for (const title of ['__proto__', 'constructor', 'prototype']) it(title, () => expect(value).toBe(2));
`,
      },
    });
    const diff = await h.readDiff();
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    const request = { worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND };
    expect(await h.port().runBaselineTests(request)).toEqual({ ok: true, run: { result: 'pass', testCount: 5 } });
    expect(await h.port().runBaselineTests({ ...request, diff: diff.diff.replace('value = 2', 'value = 3') }))
      .toEqual({ ok: false, reason: 'worktree-changed' });
  });
  it('refuses a multibyte diff over its byte limit', async () => {
    const h = harnessWithSnapshot({ headExtra: { 'src/large.txt': 'é'.repeat(2_000_001) } });
    expect(await h.readDiff()).toEqual({ ok: false, reason: 'diff-too-large' });
  });
  it('refuses malformed requests before any command', async () => {
    const h = harnessWithSnapshot();
    const port = h.port();
    const good = { worktreePath: h.repo, baseCommit: h.base, diff: '', testCommand: COMMAND };
    const sparseCommand: string[] = [];
    sparseCommand.length = 1;
    const bad: unknown[] = [
      null, [], { ...good, extra: 1 },
      { ...good, worktreePath: 'relative/path' }, { ...good, worktreePath: `${h.repo}\nx` },
      { ...good, worktreePath: `${h.repo}\0` }, { ...good, baseCommit: h.base.toUpperCase() },
      { ...good, baseCommit: 'f'.repeat(39) }, { ...good, diff: null }, { ...good, diff: undefined },
      { ...good, diff: 42 }, { ...good, diff: 'x'.repeat(MUTATION_DIFF_MAX_LENGTH + 1) },
      { ...good, diff: 'é'.repeat(2 * 1024 * 1024 + 1) },
      { ...good, testCommand: { 0: 'vitest', length: 1 } }, { ...good, testCommand: [] },
      { ...good, testCommand: [''] }, { ...good, testCommand: ['a\0b'] },
      { ...good, testCommand: Array(65).fill('vitest') }, { ...good, testCommand: sparseCommand },
      { ...good, testCommand: ['x'.repeat(64 * 1024 + 1)] },
      { ...good, testCommand: ['é'.repeat(32 * 1024 + 1)] },
    ];
    for (const request of bad) {
      expect(await port.readDiff(request as never)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(await port.runBaselineTests(request as never)).toEqual({ ok: false, reason: 'invalid-input' });
      expect(await port.runRevertedTests({ ...(request as object), sourcePatch: '' } as never))
        .toEqual({ ok: false, reason: 'run-refused' });
    }
    expect(await port.runRevertedTests({ ...good, sourcePatch: 'x'.repeat(MUTATION_DIFF_MAX_LENGTH + 1) }))
      .toEqual({ ok: false, reason: 'run-refused' });
    expect(await port.runRevertedTests({ ...good, sourcePatch: 'é'.repeat(2 * 1024 * 1024 + 1) }))
      .toEqual({ ok: false, reason: 'run-refused' });
    expect(await createMutationProofPort({ executor: h.executor, gateSlot: { path: GATE_SLOT, slots: 2 }, workSeconds: 0 })
      .readDiff({ worktreePath: h.repo, baseCommit: h.base })).toEqual({ ok: false, reason: 'setup-failed' });
    expect(h.calls.length).toBe(0);
    const bogus: CommandExecutorPort = { run: async () => ({ exitCode: 0, signal: null, stdout: 'WORD bogus\nCODE 0\n', stderr: '' }) };
    const unknown = createMutationProofPort({ executor: bogus, gateSlot: { path: GATE_SLOT, slots: 2 } });
    expect(await unknown.runBaselineTests(good)).toEqual({ ok: false, reason: 'unknown-word' });
    expect(await unknown.runRevertedTests({ ...good, sourcePatch: '' })).toEqual({ ok: false, reason: 'run-refused' });
  });
  it('gives the tests no variable of the host environment', async () => {
    const h = harnessWithSnapshot({
      extraEnv: { FLEET_PROBE_SECRET: 'must-not-leak' },
      headExtra: { 'src/env.test.mjs': `import { it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.HOME + '/env.json', JSON.stringify(process.env));
it('clean environment', () => expect(2).toBe(2));
` },
    });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 3 } });
    const seen = JSON.parse(readFileSync(join(h.root, 'env.json'), 'utf8')) as Record<string, string>;
    expect(seen.FLEET_PROBE_SECRET).toBeUndefined();
    expect(seen.XDG_STATE_HOME).toBeUndefined();
    expect(seen.FLEET_V2_GATE_LOCK_DIR).toBeUndefined();
    expect(seen.HOME).toBe(h.root);
    expect(seen.LANG).toBe('C');
    expect(seen.PATH.startsWith('/')).toBe(true);
    expect(seen.PATH).toContain('/node_modules/.bin:');
  });
  it('gives the tests no path of the checkout in their process tree or private folder', async () => {
    const h = harnessWithSnapshot({ executorCwdIsRepo: true });
    scriptAt(join(h.root, 'probe.sh'), `repo=$HOME/repo
pid=$$
while [ "$pid" -gt 1 ] && [ -r "/proc/$pid/environ" ]; do
  tr '\\0' '\\n' < "/proc/$pid/cmdline" > "$HOME/cmdline" || break
  tr '\\0' '\\n' < "/proc/$pid/environ" > "$HOME/environ" || break
  grep -q '^fleet-mutation-proof$' "$HOME/cmdline" && echo outer >> "$HOME/walked"
  grep -q '^fleet-mutation-proof-inner$' "$HOME/cmdline" && echo inner >> "$HOME/walked"
  grep -F -- "$repo" "$HOME/cmdline" "$HOME/environ" >> "$HOME/named"
  pid=$(sed 's/^.*) . //' "/proc/$pid/stat" | cut -d' ' -f1)
done
grep -rlF -- "$repo" "$TMPDIR/.." >> "$HOME/named"
grep -rlF -- "$repo" . >> "$HOME/named"
git ls-files -s | cut -d' ' -f2 | git cat-file --batch-check > "$HOME/objects"
exec "$@"`);
    // Setup output that names the checkout must be gone as well.
    scriptAt(join(h.root, 'slot.sh'), `echo "$HOME/repo" >&2\nexec "${GATE_SLOT}" "$@"`);
    const port = createMutationProofPort({
      executor: h.executor, gateSlot: { path: join(h.root, 'slot.sh'), slots: 2 }, workSeconds: 120,
    });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const request = {
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff,
      testCommand: ['sh', '-c', 'exec "$HOME/probe.sh" "$@"', 'probe', ...COMMAND],
    };
    for (const reverted of [false, true]) {
      for (const name of ['walked', 'named', 'objects']) rmSync(join(h.root, name), { force: true });
      expect(reverted
        ? await port.runRevertedTests({ ...request, sourcePatch: sourcePatchOf(diff.diff) })
        : await port.runBaselineTests(request))
        .toEqual({ ok: true, run: { result: reverted ? 'fail' : 'pass', testCount: 2 } });
      expect(new Set(readFileSync(join(h.root, 'walked'), 'utf8').trim().split('\n'))).toEqual(new Set(['inner', 'outer']));
      expect(readFileSync(join(h.root, 'named'), 'utf8')).toBe('');
      const objects = readFileSync(join(h.root, 'objects'), 'utf8').trim().split('\n');
      expect(objects.length).toBeGreaterThanOrEqual(4);
      expect(objects.filter((line) => !/^[0-9a-f]{40} blob \d+$/.test(line))).toEqual([]);
    }
  });
  it('runs no filter or diff program that the checkout configures, with or without an earlier read', async () => {
    for (const readFirst of [true, false]) {
      const h = harnessWithSnapshot({ baseExtra: { '.gitattributes': '*.mjs filter=probe diff=probe\n' } });
      const marker = join(h.root, 'marker');
      const configPath = join(h.repo, '.git/config');
      const config = readFileSync(configPath);
      scriptAt(join(h.root, 'ran.sh'), `echo ran >> "${marker}"\ncat`);
      writeFile(h.repo, 'src/prod.mjs', 'export const value = 2; // not staged\n');
      let diff = sh(h.repo, `git -c diff.autoRefreshIndex=false diff --no-color --full-index --no-renames ${h.base} --`) + '\n';
      if (readFirst) {
        const read = await h.readDiff();
        if (!read.ok) throw new Error('unreachable');
        expect(read.diff).toBe(diff);
        diff = read.diff;
      }
      for (const key of ['filter.probe.clean', 'filter.probe.smudge', 'filter.probe.process', 'diff.probe.textconv', 'diff.probe.command', 'diff.external']) {
        sh(h.repo, `git config ${key} "${join(h.root, 'ran.sh')}"`);
      }
      expect(await h.readDiff()).toEqual({ ok: false, reason: 'worktree-untrusted' });
      const request = { worktreePath: h.repo, baseCommit: h.base, diff, testCommand: COMMAND };
      expect(await h.port().runBaselineTests(request)).toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
      expect(await h.port().runRevertedTests({ ...request, sourcePatch: sourcePatchOf(diff) }))
        .toEqual({ ok: true, run: { result: 'fail', testCount: 2 } });
      expect(existsSync(marker)).toBe(false);
      // The same read by plain git does run them, so the marker can appear.
      spawnSync('git', ['-c', 'diff.autoRefreshIndex=false', 'diff', h.base, '--'], { cwd: h.repo });
      expect(existsSync(marker)).toBe(true);
      writeFileSync(configPath, config);
      writeFile(h.repo, 'src/prod.mjs', 'export const value = 2;\n');
    }
  });
  it('refuses a diff that names git data or a file behind a link, and touches neither', async () => {
    const victims = mkdtempSync(join(tmpdir(), 'fleet-mutation-proof-victims-'));
    try {
      writeFile(victims, 'file', 'kept\n');
      const h = harnessWithSnapshot({
        baseExtra: { '.gitattributes': '*.mjs filter=probe\n' }, baseLinks: { out: victims }, removeBaseFiles: ['out'],
      });
      const configPath = join(h.repo, '.git/config');
      const config = readFileSync(configPath);
      const real = await h.readDiff();
      if (!real.ok) throw new Error('unreachable');
      scriptAt(join(h.root, 'ran.sh'), `echo ran >> "${join(h.root, 'marker')}"\ncat`);
      sh(h.repo, `git config filter.probe.clean "${join(h.root, 'ran.sh')}"`);
      const section = (name: string) =>
        `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+y\n`;
      for (const diff of [section('.git/config') + real.diff, section('src/../.git/config') + real.diff, section('out/file')]) {
        expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff, testCommand: COMMAND }))
          .toEqual({ ok: false, reason: 'worktree-changed' });
      }
      expect(existsSync(join(h.root, 'marker'))).toBe(false);
      expect(readFileSync(join(victims, 'file'), 'utf8')).toBe('kept\n');
      expect(h.order()).toEqual([]);
      writeFileSync(configPath, config);
    } finally {
      rmSync(victims, { recursive: true, force: true });
    }
  });
  it('reads a touched but unchanged file as unchanged and does not rewrite the index', async () => {
    const h = harnessWithSnapshot({ baseExtra: { 'bin.dat': Buffer.from([0, 1, 2]) } });
    const touched = ['bin.dat', 'package.json', 'src/base.test.mjs', 'src/prod.mjs'];
    const before = await h.readDiff();
    if (!before.ok) throw new Error('unreachable');
    for (const name of touched) utimesSync(join(h.repo, name), 1_000_000, 1_000_000);
    expect(sh(h.repo, 'git diff-files --name-only').split('\n')).toEqual(touched);
    expect(await h.readDiff()).toEqual(before);
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: before.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(readFileSync(join(h.repo, '.git/index')).equals(h.initialIndex)).toBe(true);
  });
  it('still sweeps behind many records that cannot be swept, and drops those without a folder', async () => {
    const h = harnessWithSnapshot();
    const otherBase = join(h.root, 'other-tmp');
    const record = (name: string, base: string, makeFolder: boolean) => {
      writeFile(h.state, `${name}/tmpbase`, `${base}\n`);
      writeFile(h.state, `${name}/private`, `${join(base, name)}\n`);
      writeFile(h.state, `${name}/started`, `${Math.floor(Date.now() / 1000) - 4000}\n`);
      if (makeFolder) mkdirSync(join(base, name), { recursive: true });
    };
    const other: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      record(`fleet-mutation-proof.Agone${i}`, h.gateTmp, false);
      other.push(`fleet-mutation-proof.Other${i}`);
      record(other[i]!, otherBase, true);
    }
    record('fleet-mutation-proof.Zlast0', h.gateTmp, true);
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    const left = [...h.records()].sort();
    rmSync(h.state, { recursive: true, force: true });
    expect(h.folders()).toEqual([]);
    expect(left).toEqual(other);
    expect(readdirSync(otherBase).sort()).toEqual(other);
  });
  it('deletes nothing for a record that names the folder of another run', async () => {
    const h = harnessWithSnapshot();
    const victim = 'fleet-mutation-proof.Victim';
    mkdirSync(join(h.gateTmp, victim));
    const forged = ['fleet-mutation-proof.Forged', 'unrelated'];
    for (const name of forged) {
      writeFile(h.state, `${name}/tmpbase`, `${h.gateTmp}\n`);
      writeFile(h.state, `${name}/private`, `${join(h.gateTmp, victim)}\n`);
      writeFile(h.state, `${name}/started`, '1\n');
    }
    expect((await h.readDiff()).ok).toBe(true);
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    const [folders, records] = [h.folders(), h.records()];
    rmSync(h.state, { recursive: true, force: true });
    rmSync(join(h.gateTmp, victim), { recursive: true, force: true });
    expect(folders).toEqual([victim]);
    expect([...records].sort()).toEqual(forged);
  });
  it('reads the diff without the settings of the checkout, also when they change after the check', async () => {
    const h = harnessWithSnapshot({ baseExtra: { '.gitattributes': '*.mjs filter=probe diff=probe\n' } });
    const git = (name: string) => join(h.repo, '.git', name);
    const marker = join(h.root, 'marker');
    const config = readFileSync(git('config'));
    writeFile(h.repo, 'src/prod.mjs', 'export const value = 2; // not staged\n');
    scriptAt(join(h.root, 'ran.sh'), `echo ran >> "${marker}"\ncat`);
    const run = join(h.root, 'ran.sh');
    writeFile(h.root, 'bad', `[filter "probe"]\n  clean = ${run}\n  process = ${run}\n[diff "probe"]\n  textconv = ${run}\n  command = ${run}\n[diff]\n  external = ${run}\n`);
    // A repository that waits beside the checkout, with an unstaged change and a filter of its own.
    const nested = join(h.root, 'nested');
    writeFile(nested, '.gitattributes', '* filter=probe\n');
    writeFile(nested, 'file', 'one\n');
    sh(nested, 'git init -q . && git config user.email t@example.invalid && git config user.name test && git add -A && git commit -qm n');
    const nestedCommit = sh(nested, 'git rev-parse HEAD');
    sh(nested, `git config filter.probe.clean "${run}"`);
    writeFile(nested, 'file', 'two\n');
    const realGit = sh(h.root, 'command -v git', { PATH: process.env.PATH ?? '/usr/bin:/bin' });
    const swaps: Record<string, string> = {
      config: 'cat "$HOME/bad" >> "$g/config"',
      include: `printf '[include]\\n  path = %s\\n' "$HOME/bad" >> "$g/config"`,
      worktree: `printf '[core]\\n  repositoryformatversion = 1\\n[extensions]\\n  worktreeConfig = true\\n' >> "$g/config"; cp "$HOME/bad" "$g/config.worktree"`,
      attributes: `cat "$HOME/bad" >> "$g/config"; mkdir -p "$g/info"; echo '* filter=probe diff=probe' > "$g/info/attributes"`,
      nested: 'rmdir "$HOME/repo/sub"; mv "$HOME/nested" "$HOME/repo/sub"',
    };
    for (const [name, swap] of Object.entries(swaps)) {
      if (name === 'nested') {
        sh(h.repo, `git update-index --add --cacheinfo 160000,${nestedCommit},sub`);
        mkdirSync(join(h.repo, 'sub'));
      }
      const before = await h.readDiff();
      expect(before.ok).toBe(true);
      // The first git call after the check (for a nested repository: the diff itself) changes the checkout, then answers.
      scriptAt(join(h.root, 'bin/git'), `g=$HOME/repo/.git
case " $* " in ${name === 'nested' ? '' : '*" rev-parse "*|'}*" diff "*) if [ ! -e "$HOME/swapped" ]; then : > "$HOME/swapped"; ${swap}; fi;; esac
exec "${realGit}" "$@"`);
      const read = await h.readDiff();
      rmSync(join(h.root, 'bin/git'));
      expect([name, existsSync(join(h.root, 'swapped')), existsSync(marker)]).toEqual([name, true, false]);
      expect(read).toEqual(before);
      spawnSync('git', ['-c', 'diff.autoRefreshIndex=false', 'diff', '--ignore-submodules=none', h.base, '--'], { cwd: h.repo });
      expect([name, existsSync(marker)]).toEqual([name, true]);
      expect(await h.readDiff()).toEqual({ ok: false, reason: 'worktree-untrusted' });
      for (const path of [marker, join(h.root, 'swapped'), git('config.worktree'), git('info/attributes'), join(h.repo, 'sub')]) {
        rmSync(path, { recursive: true, force: true });
      }
      writeFileSync(git('config'), config);
    }
    writeFileSync(git('index'), h.initialIndex);
    writeFile(h.repo, 'src/prod.mjs', 'export const value = 2;\n');
  });
  it('gives the diff of plain git for ordinary changes, in a main and in a linked worktree', async () => {
    const h = harnessWithSnapshot();
    const main = join(h.root, 'ma in');
    const linked = join(h.root, 'linked');
    for (const name of ['staged', 'unstaged', 'both', 'deleted', 'gone', 'renamed', 'mode', 'sp ace\ttab']) writeFile(main, `src/${name}`, `${name}\n1\n2\n3\n`);
    writeFile(main, 'src/binary', Buffer.from([0, 1, 2]));
    writeFile(main, '.gitignore', 'ignored\n');
    sh(main, 'git init -q . && git config user.email t@example.invalid && git config user.name test && git add -A && git commit -qm base');
    const base = sh(main, 'git rev-parse HEAD');
    writeFile(main, '.git/info/exclude', 'excluded\n');
    sh(main, 'git worktree add -q --detach ../linked');
    sh(linked, 'git update-index --split-index');
    for (const repo of [main, linked]) {
      for (const name of ['staged', 'both', 'sp ace\ttab', '-new\nline']) writeFile(repo, `src/${name}`, 'staged edit\n');
      sh(repo, 'git add -A && git rm -q src/deleted && git mv src/renamed src/moved');
      for (const name of ['unstaged', 'both']) writeFile(repo, `src/${name}`, 'later edit\n');
      writeFile(repo, 'src/binary', Buffer.from([0, 9, 2]));
      rmSync(join(repo, 'src/gone'));
      chmodSync(join(repo, 'src/mode'), 0o755);
      for (const name of ['ignored', 'excluded']) writeFile(repo, name, 'x\n');
      const index = sh(repo, 'git rev-parse --path-format=absolute --git-path index');
      const bytes = readFileSync(index);
      const tree = () => sh(main, 'find . ../linked -printf "%p %y %s %T@\\n" | sort');
      // Plain git itself renews the time of a shared index, so it goes first.
      const expected = plainDiff(repo, base);
      const before = tree();
      expect(expected.match(/^diff --git /gm)).toHaveLength(11);
      const request = { worktreePath: repo, baseCommit: base };
      expect(await h.port().readDiff(request)).toEqual({ ok: true, diff: expected });
      expect(readFileSync(index).equals(bytes)).toBe(true);
      expect(tree()).toBe(before);
      expect(await h.port().runBaselineTests({ ...request, diff: expected, testCommand: ['true'] }))
        .toEqual({ ok: true, run: { result: 'error', testCount: 0 } });
      writeFile(repo, 'src/untracked', 'x\n');
      expect(await h.port().readDiff(request)).toEqual({ ok: false, reason: 'untracked-files-present' });
      expect(await h.port().readDiff({ ...request, worktreePath: join(repo, 'src') })).toEqual({ ok: false, reason: 'diff-unreadable' });
    }
  });
  it('keeps no output of install, build or tests, and answers as without it', async () => {
    const h = harnessWithSnapshot({ noisyYarn: true });
    scriptAt(join(h.root, 'noisy.sh'), `${NOISE}find "$TMPDIR/.." -maxdepth 1 -type f -size +64k > "$HOME/large"\nexec "$@"`);
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff,
      testCommand: ['sh', '-c', 'exec "$HOME/noisy.sh" "$@"', 'noisy', ...COMMAND],
    })).toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(readFileSync(join(h.root, 'large'), 'utf8')).toBe('');
  });
  it('names itself a shadow measurement, also when its options are refused', () => {
    expect(makeHarness().port().mode).toBe('shadow');
    expect(createMutationProofPort(null).mode).toBe('shadow');
  });
  it('runs no filter, hook or external diff that the clone configures', async () => {
    const h = harnessWithSnapshot({
      baseExtra: { '.gitattributes': '*.mjs filter=probe\n' },
      globalGitConfig: true,
    });
    const diff = await h.readDiff();
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(existsSync(join(h.root, 'marker'))).toBe(false);
  });
  it('runs behind a slot program that accepts only a worktree folder and hides the temporary folder', async () => {
    const h = harnessWithSnapshot();
    // The stand-in takes the worktree check out of the real gate-sandbox, with the parent of the
    // worktree as the only configured folder, and hides the private folder for the whole command.
    const real = readFileSync(join(REPO_ROOT, 'bin/gate-sandbox'), 'utf8');
    const start = real.indexOf('find_worktree() {');
    const end = real.indexOf('\n}', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const findWorktree = real.slice(start, end + 2);
    const sandbox = join(h.root, 'gate-sandbox-standin');
    writeFileSync(sandbox, `#!/bin/bash
trees=("${h.root}")
repository=
objects=
plain_path() { return 0; }
refuse() {
  echo "gate-sandbox: $1" >&2
  echo 'gate-slot: no slot within the wait limit' >&2
  exit 75
}
${findWorktree}
echo started >> "$HOME/standin-started"
own=$(mktemp -d "$HOME/.standin-tmp.XXXXXX") || exit 1
cat .git > "$own/git.first" || refuse 'the .git file of the worktree is not readable'
hidden=
for d in "$TMPDIR"/fleet-mutation-proof.*; do
  [ -d "$d" ] && chmod 000 -- "$d" && hidden=$d
done
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$own" "$@"
rc=$?
[ -z "$hidden" ] || chmod 700 -- "$hidden" 2>/dev/null
cat .git > "$own/git.now" || refuse 'the .git file of the worktree is not readable'
cmp -s "$own/git.first" "$own/git.now" || refuse 'the .git file of the worktree changed'
exit $rc
`, 'utf8');
    chmodSync(sandbox, 0o755);
    const port = createMutationProofPort({
      executor: h.executor, gateSlot: { path: sandbox, slots: 2 }, workSeconds: 60,
    });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const request = {
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff,
      testCommand: ['sh', '-c', 'printf %s "$TMPDIR" > "$HOME/used-tmpdir"; exec "$@"', 'sh', ...COMMAND],
    };
    expect(await port.runBaselineTests(request)).toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(await port.runRevertedTests({ ...request, sourcePatch: sourcePatchOf(diff.diff) }))
      .toEqual({ ok: true, run: { result: 'fail', testCount: 2 } });
    expect(existsSync(join(h.root, 'standin-started'))).toBe(true);
    expect(readFileSync(join(h.root, 'used-tmpdir'), 'utf8')).toContain(join(h.root, '.standin-tmp'));
  });
  it('installs without asking the network', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(readFileSync(join(h.root, 'yarn-net'), 'utf8')).toBe('network=0 telemetry=0\n');
  });
  it('never uses or removes a folder that was there before', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    const decoy = join(h.root, 'fleet-mutation-proof.Keep01');
    mkdirSync(decoy);
    writeFileSync(join(decoy, 'keep.txt'), 'kept\n');
    const request = { worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND };
    try {
      chmodSync(h.root, 0o555);
      expect(await h.port().runBaselineTests(request)).toEqual({ ok: false, reason: 'setup-failed' });
      expect(h.order()).toEqual([]);
    } finally {
      chmodSync(h.root, 0o755);
    }
    expect(readFileSync(join(decoy, 'keep.txt'), 'utf8')).toBe('kept\n');
    expect(await h.port().runBaselineTests(request)).toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(readFileSync(join(decoy, 'keep.txt'), 'utf8')).toBe('kept\n');
    rmSync(decoy, { recursive: true, force: true });
    // A name that exists: the preparation refuses, records no folder beside the worktree and touches nothing.
    const exists = 'fleet-mutation-proof.Exists';
    const taken = join(h.root, exists);
    mkdirSync(taken);
    writeFileSync(join(taken, 'keep.txt'), 'kept\n');
    const takenTmp = join(h.gateTmp, exists);
    const takenDir = join(h.state, exists);
    for (const p of [takenTmp, takenDir]) mkdirSync(p, { recursive: true });
    writeFileSync(join(takenTmp, 'stdin'), `${h.repo}\n${diff.diff}`);
    const prep = spawnSync('sh', ['-c', MUTATION_PROOF_PREP_SCRIPT, 'fleet-mutation-proof-prep',
      h.base, takenTmp, takenDir, String(Buffer.byteLength(diff.diff)), '0', 'no', 'sha1'],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    expect(prep.status).toBe(3);
    expect(existsSync(join(takenDir, 'workbase'))).toBe(false);
    expect(readFileSync(join(taken, 'keep.txt'), 'utf8')).toBe('kept\n');
    rmSync(taken, { recursive: true, force: true });
    rmSync(takenTmp, { recursive: true, force: true });
    rmSync(takenDir, { recursive: true, force: true });
  });
  it('removes the copy when the record cannot name it', () => {
    const h = harnessWithSnapshot();
    const name = 'fleet-mutation-proof.NoRec1';
    const tmp = join(h.gateTmp, name);
    const dir = join(h.state, name);
    mkdirSync(tmp, { recursive: true });
    mkdirSync(dir, { recursive: true });
    // A folder where the record belongs: the record cannot be written, so no record may name the copy.
    mkdirSync(join(dir, 'workbase'), { recursive: true });
    writeFileSync(join(tmp, 'stdin'), `${h.repo}\n`);
    const prep = spawnSync('sh', ['-c', MUTATION_PROOF_PREP_SCRIPT, 'fleet-mutation-proof-prep',
      h.base, tmp, dir, '0', '0', 'no', 'sha1'],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    expect(prep.status).toBe(3);
    expect(h.workFolders()).toEqual([]);
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  it('refuses a worktree directly below the filesystem root before making a folder', () => {
    const h = harnessWithSnapshot();
    const name = 'fleet-mutation-proof.Root01';
    const prep = prepare(h, name, '/usr');
    // The stand-in only notes what it is asked to make, so a missing check shows also where the root is not writable.
    const shim = join(h.root, 'mkdir-shim');
    mkdirSync(shim);
    scriptAt(join(shim, 'mkdir'), `printf '%s\\n' "$*" >> "${h.root}/mkdir-called"\nexit 1`);
    expect(realpathSync('/usr')).toBe('/usr');
    const env = { PATH: `${shim}:${process.env.PATH ?? '/usr/bin:/bin'}` };
    expect(spawnSync('sh', prep.argv, { env }).status).toBe(3);
    expect(existsSync(join(h.root, 'mkdir-called'))).toBe(false);
    expect(readdirSync('/')).not.toContain(name);
    expect(existsSync(join(prep.dir, 'workbase'))).toBe(false);
    prep.remove();
  });
  it.each([
    'sp ace', 'dou"ble', "sin'gle", '$(leave-marker)', '`leave-marker`', 'a;leave-marker;b', 'a"; leave-marker; "b',
    "a'; leave-marker; 'b", 'a&leave-marker&b', '*', '[a]?', '-rf', 'back\\slash', 'line\\nend\\', '${HOME}', '%s=#~', 'größe 目',
  ])('runs in a folder below a parent named %j and runs nothing out of the name', async (name) => {
    const h = harnessWithSnapshot({ baseLinks: { inside: 'src/prod.mjs' } });
    const { parent, repo } = repoBelow(h, name);
    const diff = await h.port().readDiff({ worktreePath: repo, baseCommit: h.base });
    if (!diff.ok) throw new Error('unreachable');
    writeFile(h.root, 'payload', '{"testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed"}]}]}');
    const request = { worktreePath: repo, baseCommit: h.base, diff: diff.diff };
    // The appended arguments start with the reporter, so the report is the second one.
    const testCommand = ['sh', '-c', 'cp "$HOME/payload" "${2#--outputFile=}"; cat src/prod.mjs >> "$HOME/seen"', 'sh'];
    expect(await h.port().runBaselineTests({ ...request, testCommand })).toEqual({ ok: true, run: { result: 'pass', testCount: 1 } });
    expect(await h.port().runRevertedTests({ ...request, testCommand, sourcePatch: sourcePatchOf(diff.diff) }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 1 } });
    expect(readFileSync(join(h.root, 'seen'), 'utf8')).toBe('export const value = 2;\nexport const value = 1;\n');
    expect(dirname(h.copyFolder())).toBe(parent);
    expect(readdirSync(parent)).toEqual(['repo']);
    expect(existsSync(join(h.root, 'marker'))).toBe(false);
  });
  it('proves with the real test runner below a parent whose name holds quotes and a command', async () => {
    const h = harnessWithSnapshot();
    const { parent, repo } = repoBelow(h, `a "b" 'c' $(leave-marker)`);
    const result = await h.useCase().runMutationProof({ worktreePath: repo, baseCommit: h.base, testCommand: COMMAND });
    expect(result.verdict).toBe('proves');
    expect(readdirSync(parent)).toEqual(['repo']);
    expect(existsSync(join(h.root, 'marker'))).toBe(false);
  });
  it.each(['new\nline', 'end\n', 'ta\tb', 'es\u001bc', 'co:lon'])('refuses a parent named %j before making a folder beside the worktree', async (name) => {
    const h = harnessWithSnapshot();
    const { parent, repo } = repoBelow(h, name);
    // The link gives the worktree a plain path, so only its real place can be refused.
    const link = join(h.root, 'link');
    symlinkSync(parent, link);
    const before = statSync(parent, { bigint: true }).mtimeNs;
    const request = { baseCommit: h.base, diff: plainDiff(repo, h.base), testCommand: COMMAND };
    expect(await h.port().runBaselineTests({ ...request, worktreePath: join(link, 'repo') })).toEqual({ ok: false, reason: 'setup-failed' });
    expect(await h.port().runBaselineTests({ ...request, worktreePath: repo }))
      .toEqual({ ok: false, reason: name.includes('\n') ? 'invalid-input' : 'setup-failed' });
    expect(statSync(parent, { bigint: true }).mtimeNs).toBe(before);
    expect(h.order()).toEqual([]);
  });
  it('takes a slot program whose path holds an equals sign for a program', async () => {
    const h = harnessWithSnapshot();
    const slot = join(h.root, 'slot=program');
    scriptAt(slot, `echo "$FLEET_V2_GATE_SLOTS $FLEET_V2_GATE_WAIT_MAX_SECONDS" > "$HOME/slot-used"\nexit 2`);
    const port = createMutationProofPort({ executor: h.executor, gateSlot: { path: slot, slots: 2 }, workSeconds: 60 });
    expect(await port.runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: plainDiff(h.repo, h.base), testCommand: COMMAND }))
      .toEqual({ ok: false, reason: 'setup-failed' });
    expect(readFileSync(join(h.root, 'slot-used'), 'utf8')).toBe(`2 ${SLOT_WAIT_SECONDS}\n`);
    expect(h.order()).toEqual([]);
  });
  it('records the copy also when the signal comes while its folder is made', async () => {
    const h = harnessWithSnapshot();
    const name = 'fleet-mutation-proof.Sig001';
    const prep = prepare(h, name, h.repo);
    const shim = join(h.root, 'mkdir-shim');
    mkdirSync(shim);
    scriptAt(join(shim, 'mkdir'), `PATH=/usr/bin:/bin; mkdir "$@" || exit 1
: > "${h.root}/made"
i=0; while [ ! -e "${h.root}/go" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done`);
    const child = spawn('sh', prep.argv, { env: { PATH: `${shim}:${process.env.PATH ?? '/usr/bin:/bin'}` }, stdio: 'ignore' });
    const ended = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
    expect(await appears(join(h.root, 'made'))).toBe(true);
    child.kill('SIGTERM');
    writeFileSync(join(h.root, 'go'), '');
    expect(await ended).toBe(143);
    expect(h.workFolders()).toEqual([name]);
    expect(readdirSync(join(h.root, name))).toEqual([]);
    expect(readFileSync(join(prep.dir, 'workbase'), 'utf8')).toBe(`${h.root}\n`);
    rmSync(join(h.root, name), { recursive: true });
    prep.remove();
  });
  it.each([
    ['the copy', 'tar'], ['the check of the links', 'find'], ['the install', 'yarn'], ['the tests', 'hold-tests'],
  ])('removes everything soon when it is stopped during %s', async (_stage, program) => {
    const h = harnessWithSnapshot();
    const diff = plainDiff(h.repo, h.base);
    // The program of this stage is replaced by one that says it was reached and then does not end by itself.
    scriptAt(join(h.root, 'bin', program), ': > "$HOME/reached"\nexec sleep 60');
    const child = spawn('sh', ['-c', MUTATION_PROOF_OUTER_SCRIPT, 'fleet-mutation-proof',
      h.base, GATE_SLOT, '2', '120', String(Buffer.byteLength(diff)), '0', 'no', 'sha1',
      '8388609', MUTATION_PROOF_INNER_SCRIPT, MUTATION_PROOF_PREP_SCRIPT], { env: h.env, stdio: ['pipe', 'ignore', 'ignore'] });
    const ended = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
    child.stdin.end(`${h.repo}\n${diff}hold-tests\0`);
    expect(await appears(join(h.root, 'reached'))).toBe(true);
    expect(h.workFolders()).toHaveLength(1);
    const stoppedAt = Date.now();
    child.kill('SIGTERM');
    expect(await ended).toBe(143);
    // Far below the 60 s of the held program: the signal reached it.
    expect(Date.now() - stoppedAt).toBeLessThan(40_000);
    expect(h.workFolders()).toEqual([]);
    expect(h.folders()).toEqual([]);
    expect(h.records()).toEqual([]);
  });
  it.each([
    ['the run', 'swept=0', 'outer', 40], ['the preparation', 'base=$1', 'prep', 60],
  ] as const)('removes its own folders and nothing else when a signal comes after any line of %s', async (_what, from, which, atLeast) => {
    const h = harnessWithSnapshot();
    const diff = plainDiff(h.repo, h.base);
    const copies = [...stoppedAfterEachLine(which === 'outer' ? MUTATION_PROOF_OUTER_SCRIPT : MUTATION_PROOF_PREP_SCRIPT, from)];
    const wrong: unknown[] = [];
    let stopped = 0;
    const work = async (index: number) => {
      const host = standInHost(h, `host${index}`);
      for (let copy = copies.pop(); copy !== undefined; copy = copies.pop()) {
        const ended = which === 'outer'
          ? await runOuter(h, host, diff, copy.script, MUTATION_PROOF_PREP_SCRIPT)
          : await runOuter(h, host, diff, MUTATION_PROOF_OUTER_SCRIPT, copy.script);
        if (which === 'outer' ? ended.code === 143 : ended.out.startsWith('WORD setup-failed')) stopped += 1;
        const changes = host.changes();
        // A host that is no longer whole says nothing about the next line.
        if (changes.length > 0) { wrong.push([copy.line, ended.code, changes]); return; }
      }
    };
    await Promise.all([0, 1, 2, 3].map(work));
    expect(wrong).toEqual([]);
    expect(stopped).toBeGreaterThanOrEqual(atLeast);
  });
  it.each([
    ['nothing', ''], ['the parent without a line end', '%p'], ['the parent of a copy that is not there', '%p\n'],
    ['the parent with a slash', '%p/\n'], ['a worktree', '%p/other\n'], ['a path with dots', '%p/other/..\n'],
    ['a relative path', 'other\n'], ['an empty line', '\n%p\n'],
  ])('removes no worktree when the record of the copy holds %s', async (_what, text) => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    writeFile(h.root, 'record', text.replace('%p', host.parent));
    const prep = `cp "${h.root}/record" "$3/workbase"`;
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), MUTATION_PROOF_OUTER_SCRIPT, prep);
    expect(ended).toEqual({ code: 3, out: '' });
    expect(host.changes()).toEqual([]);
  });
  it('ends the job also when the signal comes before the script has looked at it', async () => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    const [copy] = stoppedAfterEachLine(MUTATION_PROOF_OUTER_SCRIPT, 'FLEET_V2_GATE_SLOTS="$3"');
    const startedAt = Date.now();
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), copy?.script ?? '', MUTATION_PROOF_PREP_SCRIPT, 'exec sleep 60');
    expect(ended.code).toBe(143);
    // The output stays open until the last process of the job has ended.
    expect(Date.now() - startedAt).toBeLessThan(40_000);
    expect(host.changes()).toEqual([]);
  });
  it('ends the job also when the program that holds the lock starts it between the look for a job and the signal', async () => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    // The losing order, forced: the lock program goes on only once the look for a child has found none,
    // and the look gives its answer only once the job is there. Without such a look the signal comes first.
    const until = (file: string) => `i=0; while [ ! -e "$HOME/${file}" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done`;
    const bin = join(h.root, 'bin');
    scriptAt(join(bin, 'pkill'), `PATH=/usr/bin:/bin; pkill "$@"; rc=$?; : > "$HOME/looked"; ${until('job')}; exit "$rc"`);
    scriptAt(join(bin, 'flock'), `PATH=\${PATH#*:}; case "$*" in *host.lock*) ${until('looked')};; esac; exec flock "$@"`);
    const [copy] = stoppedAfterEachLine(MUTATION_PROOF_OUTER_SCRIPT, 'FLEET_V2_GATE_SLOTS="$3"');
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), copy?.script ?? '', MUTATION_PROOF_PREP_SCRIPT,
      ': > "$HOME/job"\nsleep 20\n: > "$HOME/went-on"');
    expect(ended.code).toBe(143);
    expect(existsSync(join(h.root, 'went-on'))).toBe(false);
    expect(host.changes()).toEqual([]);
  });
  it.each([
    ['the preparation', 'timeout -k'], ['the job behind the slot', 'FLEET_V2_GATE_SLOTS="$3"'],
  ])('tells %s again to end when the first signal is lost', async (_what, from) => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    // A job that loses a signal in its first second and ends at a later one, like one that is just starting.
    const deaf = `trap '' TERM; : > "$HOME/job"; sleep 1; trap 'exit 143' TERM
i=0; while [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done; : > "$HOME/went-on"`;
    const [copy] = stoppedAfterEachLine(MUTATION_PROOF_OUTER_SCRIPT, from);
    // The signal waits until the job is in that second.
    const script = (copy?.script ?? '').replace('\nkill -TERM', '\nwhile [ ! -e "$HOME/job" ]; do sleep 0.05; done\nkill -TERM');
    // The limit program stands for the preparation: it is the process that gets the signal.
    if (from === 'timeout -k') scriptAt(join(h.root, 'bin', 'timeout'), deaf);
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), script, MUTATION_PROOF_PREP_SCRIPT, deaf);
    expect(ended.code).toBe(143);
    expect(existsSync(join(h.root, 'went-on'))).toBe(false);
    expect(host.changes()).toEqual([]);
  });
  it.each([
    ['ends at the signal', ''], ['ignores the signal', "trap '' TERM; "],
  ])('ends a command that its limit program left behind and that %s', async (_what, ignore) => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    // Like the real one, the stand-in leads a group of its own; it ends at the signal without its command.
    scriptAt(join(h.root, 'bin', 'timeout'), `exec setsid sh -c 'trap "exit 143" TERM
sh -c "$1" & : > "$HOME/job"; wait' sh "${ignore}sleep 30; : > \"\$HOME/went-on\""`);
    const [copy] = stoppedAfterEachLine(MUTATION_PROOF_OUTER_SCRIPT, 'timeout -k');
    const script = (copy?.script ?? '').replace('\nkill -TERM', '\nwhile [ ! -e "$HOME/job" ]; do sleep 0.05; done\nkill -TERM');
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), script, MUTATION_PROOF_PREP_SCRIPT);
    expect(ended.code).toBe(143);
    expect(existsSync(join(h.root, 'went-on'))).toBe(false);
    expect(host.changes()).toEqual([]);
  });
  it('answers no-slot when another run holds the lock of the host for the whole wait', async () => {
    const h = harnessWithSnapshot();
    const host = standInHost(h, 'host');
    const records = join(host.state, 'fleet-v2', 'mutation-proof');
    mkdirSync(records, { recursive: true });
    const holder = spawn('flock', [join(records, 'host.lock'), 'sh', '-c', 'echo held; read -r _'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const released = new Promise((done) => holder.on('close', done));
    await new Promise((done) => holder.stdout.once('data', done));
    const outer = MUTATION_PROOF_OUTER_SCRIPT.replace(`flock -w ${LOCK_WAIT_SECONDS}`, 'flock -w 1');
    const ended = await runOuter(h, host, plainDiff(h.repo, h.base), outer, MUTATION_PROOF_PREP_SCRIPT, ': > "$HOME/job"');
    holder.stdin.end('\n');
    await released;
    expect(ended).toEqual({ code: 0, out: 'WORD no-slot\nCODE 0\n' });
    expect(existsSync(join(h.root, 'job'))).toBe(false);
    expect(host.changes()).toEqual([]);
  });
  it('reads a line of a record only when it is whole and in a plain file', () => {
    const h = harnessWithSnapshot();
    const read = (path: string) => spawnSync('sh', ['-c', `${MUTATION_PROOF_REMOVE_SH}line=old; read_line "$1"; printf '<%s>' "$line"`, 'sh', path],
      { env: h.env, encoding: 'utf8' }).stdout;
    writeFile(h.root, 'whole', ' /a b\\c \nsecond\n');
    writeFile(h.root, 'part', '/a');
    symlinkSync(join(h.root, 'whole'), join(h.root, 'link'));
    expect(['whole', 'part', 'link', 'none'].map((name) => read(join(h.root, name)))).toEqual(['< /a b\\c >', '<>', '<>', '<>']);
  });
  it('removes a folder only when it is the one of the run in the recorded parent', () => {
    const h = harnessWithSnapshot();
    const own = 'fleet-mutation-proof.Own001';
    const parent = join(h.root, 'parent');
    const path = join(parent, own);
    const cases: readonly (readonly [string, readonly [string, string, string, string], boolean])[] = [
      ['its own folder', [path, parent, own, join(parent, 'tree')], true],
      ['its own folder, no checkout known', [path, parent, own, ''], true],
      ['the parent', [parent, parent, own, ''], false],
      ['the parent, no name', [`${parent}/`, parent, '', ''], false],
      ['a worktree', [join(parent, 'tree'), parent, 'tree', ''], false],
      ['a worktree, name of the run', [join(parent, 'tree'), parent, own, ''], false],
      ['another parent', [path, h.root, own, ''], false],
      ['a parent with dots', [`${parent}/tree/../${own}`, `${parent}/tree/..`, own, ''], false],
      ['a name of another length', [join(parent, 'fleet-mutation-proof.Long0001'), parent, 'fleet-mutation-proof.Long0001', ''], false],
      ['the checkout', [path, parent, own, path], false],
      ['a folder above the checkout', [path, parent, own, join(path, 'deep/tree')], false],
      ['a link', [join(parent, 'fleet-mutation-proof.Link01'), parent, 'fleet-mutation-proof.Link01', ''], false],
      ['a file', [join(parent, 'fleet-mutation-proof.File01'), parent, 'fleet-mutation-proof.File01', ''], false],
    ];
    for (const [what, args, removed] of cases) {
      for (const name of ['tree', `${own}/deep/tree`, 'fleet-mutation-proof.Long0001']) writeFile(parent, `${name}/kept`, 'kept\n');
      symlinkSync(join(parent, 'tree'), join(parent, 'fleet-mutation-proof.Link01'));
      writeFile(parent, 'fleet-mutation-proof.File01', 'kept\n');
      const before = readdirSync(parent);
      const run = spawnSync('sh', ['-c', `${MUTATION_PROOF_REMOVE_SH}checkout=$4; remove_own "$1" "$2" "$3"`, 'sh', ...args], { env: h.env });
      expect([what, run.status]).toEqual([what, 0]);
      expect([what, existsSync(parent) ? readdirSync(parent) : []]).toEqual([what, before.filter((name) => !removed || name !== own)]);
      expect([what, existsSync(join(parent, 'tree/kept'))]).toEqual([what, true]);
      rmSync(parent, { recursive: true });
    }
  });
  it('refuses a state folder that is not absolute before making a folder, and takes one that ends in a slash', async () => {
    const h = harnessWithSnapshot();
    const request = { worktreePath: h.repo, baseCommit: h.base };
    const run = { ...request, diff: plainDiff(h.repo, h.base), testCommand: COMMAND };
    Object.assign(h.env, { XDG_STATE_HOME: `${join(h.root, 'state')}/` });
    expect(await h.port().runBaselineTests(run)).toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    scriptAt(join(h.root, 'bin', 'mkdir'), 'echo "$*" >> "$HOME/mkdir-called"\nexit 1');
    Object.assign(h.env, { XDG_STATE_HOME: 'state' });
    expect(await h.port().readDiff(request)).toEqual({ ok: false, reason: 'diff-unreadable' });
    expect(await h.port().runBaselineTests(run)).toEqual({ ok: false, reason: 'host-unanswered' });
    expect(existsSync(join(h.root, 'mkdir-called'))).toBe(false);
  });
  it('answers no-slot when the slot program refuses the folder', async () => {
    const h = harnessWithSnapshot();
    const refusing = join(h.root, 'refusing-slot.sh');
    scriptAt(refusing, `echo 'gate-sandbox: the current folder is not a linked worktree directly below a listed folder' >&2
echo 'gate-slot: no slot within the wait limit' >&2
exit 75`);
    const port = createMutationProofPort({ executor: h.executor, gateSlot: { path: refusing, slots: 2 }, workSeconds: 60 });
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    expect(await port.runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: false, reason: 'no-slot' });
    expect(h.order()).toEqual([]);
  });
  it('reads no report through a link', async () => {
    const h = harnessWithSnapshot();
    const diff = await h.readDiff();
    if (!diff.ok) throw new Error('unreachable');
    // The link carries a whole, valid report and the command ends well: only the link itself can make the answer an error.
    writeFile(h.root, 'payload', '{"testResults":[{"status":"passed","assertionResults":[{"title":"t","status":"passed"}]}]}');
    expect(await h.port().runBaselineTests({
      worktreePath: h.repo, baseCommit: h.base, diff: diff.diff,
      testCommand: ['sh', '-c', 'p=${2#--outputFile=}; cp "$HOME/payload" "$p.real"; ln -s "$p.real" "$p"; exit 0', 'sh'],
    })).toEqual({ ok: true, run: { result: 'error', testCount: 0 } });
  });
  it('removes the folder beside the worktree after a killed run', async () => {
    const h = harnessWithSnapshot();
    const killed = 'fleet-mutation-proof.Kld001';
    const young = 'fleet-mutation-proof.Yng002';
    const killedWork = join(h.root, killed);
    const killedPrivate = join(h.gateTmp, killed);
    const youngWork = join(h.root, young);
    mkdirSync(killedWork); writeFileSync(join(killedWork, 'left'), 'left\n');
    mkdirSync(killedPrivate); writeFileSync(join(killedPrivate, 'left'), 'left\n');
    mkdirSync(youngWork); writeFileSync(join(youngWork, 'kept'), 'kept\n');
    const record = (name: string, age: number) => {
      writeFile(h.state, `${name}/tmpbase`, `${h.gateTmp}\n`);
      writeFile(h.state, `${name}/private`, `${join(h.gateTmp, name)}\n`);
      writeFile(h.state, `${name}/workbase`, `${h.root}\n`);
      writeFile(h.state, `${name}/started`, `${Math.floor(Date.now() / 1000) - age}\n`);
    };
    record(killed, 4000);
    record(young, 10);
    try {
      expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: plainDiff(h.repo, h.base), testCommand: COMMAND }))
        .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (existsSync(killedWork) || existsSync(killedPrivate))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(killedWork)).toBe(false);
      expect(existsSync(killedPrivate)).toBe(false);
      expect(existsSync(youngWork)).toBe(true);
      expect(h.records()).toEqual([young]);
    } finally {
      for (const p of [killedWork, killedPrivate, youngWork]) rmSync(p, { recursive: true, force: true });
      rmSync(join(h.state, young), { recursive: true, force: true });
    }
  });
  it('keeps the folder of a run that still holds its lock', async () => {
    const h = harnessWithSnapshot();
    const name = 'fleet-mutation-proof.Lck003';
    const work = join(h.root, name);
    const priv = join(h.gateTmp, name);
    for (const p of [work, priv]) { mkdirSync(p); writeFileSync(join(p, 'held'), 'held\n'); }
    const rec = join(h.state, name);
    writeFile(h.state, `${name}/tmpbase`, `${h.gateTmp}\n`);
    writeFile(h.state, `${name}/private`, `${priv}\n`);
    writeFile(h.state, `${name}/workbase`, `${h.root}\n`);
    writeFile(h.state, `${name}/started`, `${Math.floor(Date.now() / 1000) - 4000}\n`);
    writeFileSync(join(rec, 'live'), '');
    const live = join(rec, 'live');
    const holder = spawn('flock', [live, 'sleep', '600'], { stdio: 'ignore' });
    let held = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (spawnSync('flock', ['-n', live, 'true']).status !== 0) { held = true; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(held).toBe(true);
    try {
      expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: plainDiff(h.repo, h.base), testCommand: COMMAND }))
        .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
      expect(existsSync(work)).toBe(true);
      expect(existsSync(priv)).toBe(true);
      expect(h.records()).toContain(name);
    } finally {
      holder.kill('SIGTERM');
      await new Promise<void>((r) => holder.on('close', () => r()));
      for (const p of [work, priv]) rmSync(p, { recursive: true, force: true });
      rmSync(rec, { recursive: true, force: true });
    }
  });
  it('keeps the longest run below the age of the sweep', () => {
    const longest = LOCK_WAIT_SECONDS + SLOT_WAIT_SECONDS + MUTATION_PREP_SECONDS + KILL_GRACE_SECONDS +
      MUTATION_MAX_WORK_SECONDS + KILL_GRACE_SECONDS + 60;
    expect(longest).toBeLessThan(MUTATION_SWEEP_AGE_SECONDS);
    expect(MUTATION_PROOF_OUTER_SCRIPT).toContain(`timeout -k ${KILL_GRACE_SECONDS} ${MUTATION_PREP_SECONDS} sh -c`);
    expect(MUTATION_PROOF_OUTER_SCRIPT).toContain(`-gt ${MUTATION_SWEEP_AGE_SECONDS}`);
  });
  it('puts the copy beside the worktree when the path of the worktree ends in a dot', async () => {
    const h = harnessWithSnapshot();
    const worktree = `${h.repo}/.`;
    const diff = await h.port().readDiff({ worktreePath: worktree, baseCommit: h.base });
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: worktree, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    // The copy is a sibling of the checkout, not a folder inside it.
    expect(dirname(h.copyFolder())).toBe(h.root);
  });
  it('runs the copy where the worktree really is when the parent of the worktree is a link', async () => {
    const h = harnessWithSnapshot();
    // The parent of the worktree is a link to the root, so the copy must be made and used where the
    // worktree really is. The slot program takes the link away, so only the real path is left to
    // the command, as a sandbox that shows the worktree at its real path shows it.
    symlinkSync(h.root, join(h.root, 'self'));
    const worktree = join(h.root, 'self', 'repo');
    const slot = join(h.root, 'hide-link-slot.sh');
    scriptAt(slot, `rm -f "$HOME/self"\nexec "${GATE_SLOT}" "$@"`);
    const port = createMutationProofPort({ executor: h.executor, gateSlot: { path: slot, slots: 2 }, workSeconds: 60 });
    const diff = await port.readDiff({ worktreePath: worktree, baseCommit: h.base });
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    expect(await port.runBaselineTests({ worktreePath: worktree, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 2 } });
    expect(dirname(h.copyFolder())).toBe(h.root);
  });
  it('proves a worktree whose tree holds a folder named .fleet-mutation', async () => {
    const h = harnessWithSnapshot({
      baseExtra: { '.fleet-mutation/data.txt': 'kept\n' },
      headExtra: { 'src/private.test.mjs': `import { it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
it('keeps the folder of the repository', () => {
  expect(readdirSync('.fleet-mutation')).toEqual(['data.txt']);
  expect(readFileSync('.fleet-mutation/data.txt', 'utf8')).toBe('kept\\n');
});
` },
    });
    const diff = await h.readDiff();
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error('unreachable');
    expect(await h.port().runBaselineTests({ worktreePath: h.repo, baseCommit: h.base, diff: diff.diff, testCommand: COMMAND }))
      .toEqual({ ok: true, run: { result: 'pass', testCount: 3 } });
  });
});
