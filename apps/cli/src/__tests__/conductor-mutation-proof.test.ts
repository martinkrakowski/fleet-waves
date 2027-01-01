/**
 * `fleet-v2 conductor mutation-proof run|status|start`: the exit-code contract of the
 * verbs, the one JSON answer each of them prints, the files of the job
 * folder, the refusals of a hostile job state, and the table of late and half
 * results. No test runs a real proof: the port and the clock are seams.
 */

import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { MutationProofPort } from '@fleet/evidence-and-acceptance';
import { LocalExecutor, SshExecutor, type CommandExecutorPort, type CommandRunResult } from '@fleet/work-execution';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import {
  mutationProofCommand,
  type MutationProofPortOptions,
  type MutationProofSeams,
} from '../conductor-mutation-proof.js';
import { CONDUCTOR_SUBCOMMANDS } from '../conductor-subcommands.js';
import type { CliIo } from '../index.js';

const BASE_COMMIT = 'a'.repeat(40);
const JOB_ID = '00000000-0000-4000-8000-000000000000';
const OTHER_JOB_ID = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
/** The deadline the job folders of this file carry. */
const DEADLINE = NOW + 6100 * 1000;
const SLOT_PATH = '/usr/local/bin/gate-slot';
const WORKTREE = '/srv/worktrees/wt';
/** A diff with one source section, so the proof has something to judge. */
const SOURCE_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts', 'index 1111111..2222222 100644', '--- a/src/app.ts',
  '+++ b/src/app.ts', '@@ -1,2 +1,2 @@', ' const a = 1;', '-const b = 2;', '+const b = 3;', '',
].join('\n');

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Capture {
  readonly out: string[];
  readonly err: string[];
  readonly io: CliIo;
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) } };
}

/** The one JSON answer of a call; every answer says that it is a shadow measurement. */
function answerOf(io: Capture): Record<string, unknown> {
  expect(io.out).toHaveLength(1);
  const answer = JSON.parse(io.out[0] as string) as Record<string, unknown>;
  expect(answer).toMatchObject({ mode: 'shadow', measurementOnly: true });
  return answer;
}

/** A fresh state directory under a temporary root. */
function stateDirOf(): string {
  const root = mkdtempSync(join(tmpdir(), 'fleet-mutation-proof-'));
  roots.push(root);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir);
  return stateDir;
}

/** The folder of a job. */
function jobFolderOf(stateDir: string, jobId = JOB_ID): string {
  return join(stateDir, 'mutation-proofs', jobId);
}

/** The request of a job, as a record. */
function requestObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1, mode: 'shadow', measurementOnly: true, jobId: JOB_ID,
    startedAtIso: new Date(NOW).toISOString(), deadlineAtIso: new Date(DEADLINE).toISOString(),
    host: { transport: 'local', sshAlias: null }, gateSlot: { path: SLOT_PATH, slots: 8 },
    workSeconds: 1500, worktreePath: WORKTREE, baseCommit: BASE_COMMIT, testCommand: ['yarn', 'test'],
    ...overrides,
  };
}

/** The request of a job, as text. */
function requestText(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify(requestObject(overrides), null, 2)}\n`;
}

/** Writes the request of a job into its folder. */
function writeRequest(stateDir: string, text: string, jobId = JOB_ID): void {
  mkdirSync(jobFolderOf(stateDir, jobId), { recursive: true });
  writeFileSync(join(jobFolderOf(stateDir, jobId), 'request.json'), text);
}

/** The result of a job, as a record. */
function resultObject(overrides: Record<string, unknown> = {}, jobId = JOB_ID): Record<string, unknown> {
  return {
    version: 1, mode: 'shadow', measurementOnly: true, jobId,
    finishedAtIso: new Date(NOW + 1000).toISOString(), verdict: 'proves', reason: 'test-failed-without-change',
    sourceSections: 1, binarySourceSections: 0,
    baseline: { result: 'pass', testCount: 3 }, mutated: { result: 'fail', testCount: 3 },
    ...overrides,
  };
}

/** The result of a job, as text. */
function resultText(overrides: Record<string, unknown> = {}, jobId = JOB_ID): string {
  return `${JSON.stringify(resultObject(overrides, jobId))}\n`;
}

/** A port that answers one measurement without touching a host. */
function fakePort(): MutationProofPort {
  return {
    readDiff: async () => ({ ok: true, diff: SOURCE_DIFF }),
    runBaselineTests: async () => ({ ok: true, run: { result: 'pass', testCount: 3 } }),
    runRevertedTests: async () => ({ ok: true, run: { result: 'fail', testCount: 3 } }),
  };
}

/** Every file under a folder, as sorted relative paths. */
function listFiles(root: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listFiles(path, relative));
    else found.push(relative);
  }
  return found.sort();
}

/** Calls the command once and answers with its code and its answer. */
async function call(
  argv: readonly string[],
  stateDir: string | undefined,
  seams: MutationProofSeams = {},
  runtime: Pick<FleetCliRuntime, 'installation'> = {},
): Promise<{ code: number; io: Capture }> {
  const io = capture();
  const code = await mutationProofCommand(
    argv,
    io.io,
    runtime,
    stateDir === undefined ? {} : { stateDir },
    { now: () => NOW, ...seams },
  );
  return { code, io };
}

/** Reads the status of a job. */
function statusOf(stateDir: string, now: number, jobId = JOB_ID): Promise<{ code: number; io: Capture }> {
  return call(['status', '--job', jobId], stateDir, { now: () => now });
}

/** Runs the proof of a job, and keeps the options of every port it built. */
async function runOf(
  stateDir: string,
  now: number | (() => number),
  port: MutationProofPort = fakePort(),
): Promise<{ code: number; io: Capture; ports: MutationProofPortOptions[] }> {
  const ports: MutationProofPortOptions[] = [];
  const result = await call(['run', '--job', JOB_ID], stateDir, {
    now: typeof now === 'number' ? () => now : now,
    createPort: (options) => {
      ports.push(options);
      return port;
    },
  });
  return { ...result, ports };
}

/** Expects one status reading: the outcome and its exit code. */
async function expectStatus(stateDir: string, now: number, outcome: string, exit: number, jobId = JOB_ID): Promise<void> {
  const { code, io } = await statusOf(stateDir, now, jobId);
  expect(answerOf(io)).toMatchObject({ outcome, jobId });
  expect(code, outcome).toBe(exit);
}

/** Expects one more run of the job: its outcome, its exit code and the number of ports it built. */
async function expectRun(stateDir: string, now: number, outcome: string, exit: number, ports: number): Promise<void> {
  const run = await runOf(stateDir, now);
  expect(answerOf(run.io)).toMatchObject({ outcome, jobId: JOB_ID });
  expect(run.code, outcome).toBe(exit);
  expect(run.ports, outcome).toHaveLength(ports);
}

const EARLY = NOW + 1000;
const LATE = DEADLINE + 1000;

/** One job as a stopped or finished process leaves it: its files, its two states and what one more run answers. */
interface Leftover {
  readonly title: string;
  readonly files: Readonly<Record<string, string>>;
  /** The outcome and exit code of `status` before and after the deadline. */
  readonly early: readonly [string, number];
  readonly late: readonly [string, number];
  /** The moment of one more run, its outcome, its exit code and the number of ports it builds. */
  readonly run: readonly [number, string, number, number];
}

const LEFTOVERS: readonly Leftover[] = [
  {
    title: 'a finished job stays completed after its deadline',
    files: { 'request.json': requestText(), claimed: '', 'result.json': resultText() },
    early: ['completed', 0], late: ['completed', 0], run: [EARLY, 'already-claimed', 1, 0],
  },
  {
    title: 'a job that never answers becomes lost and is not run again',
    files: { 'request.json': requestText(), claimed: '' },
    early: ['running', 0], late: ['lost', 1], run: [EARLY, 'already-claimed', 1, 0],
  },
  {
    title: 'a job stopped after its claim is not run again',
    files: { 'request.json': requestText(), claimed: '', 'result.json.1-0.tmp': 'half a result' },
    early: ['running', 0], late: ['lost', 1], run: [LATE, 'already-claimed', 1, 0],
  },
  {
    title: 'a job folder without a request runs nothing',
    files: {},
    early: ['state-unreadable', 1], late: ['state-unreadable', 1], run: [EARLY, 'state-unreadable', 1, 0],
  },
  {
    title: 'a job that nothing claimed becomes lost, and runs when it is asked for in time',
    files: { 'request.json': requestText() },
    early: ['starting', 0], late: ['lost', 1], run: [EARLY, 'completed', 0, 1],
  },
  {
    title: 'a job that begins after its deadline runs no test',
    files: { 'request.json': requestText() },
    early: ['starting', 0], late: ['lost', 1], run: [LATE, 'expired', 1, 0],
  },
];

/** Every way one record can be malformed: a key left out, an unknown or reserved key, a wrong shape. */
function hostileRecords(record: Record<string, unknown>): readonly (readonly [string, string])[] {
  const text = JSON.stringify(record);
  const keys = Object.keys(record);
  return [
    ...keys.map((key) => [`without ${key}`, JSON.stringify({ ...record, [key]: undefined })] as const),
    ...['extra', '__proto__', 'constructor', 'prototype'].map(
      (key) => [`with the key ${key}`, text.replace('{', `{"${key}":1,`)] as const,
    ),
    ['as an array', JSON.stringify(Object.values(record))],
    ['as an array-like object', JSON.stringify({ ...Object.values(record), length: keys.length })],
    ['as null', 'null'],
    ['as a number', '7'],
  ];
}

/** The same malformed records in one field of a job file. */
function hostileField(name: string, file: Record<string, unknown>): readonly (readonly [string, string])[] {
  return hostileRecords(file[name] as Record<string, unknown>).map(([how, text]) =>
    [`${name} ${how}`, JSON.stringify({ ...file, [name]: '@' }).replace('"@"', () => text)] as const);
}

/** One wrong value of a field after the other. */
function wrongValues(
  file: Record<string, unknown>,
  values: Readonly<Record<string, readonly unknown[]>>,
): readonly (readonly [string, string])[] {
  return Object.entries(values).flatMap(([name, wrong]) =>
    wrong.map((value) => [`${name} ${JSON.stringify(value)}`.slice(0, 60), JSON.stringify({ ...file, [name]: value })] as const));
}

/** Valid JSON of exactly the given size: only a size limit can refuse it. */
function paddedTo(text: string, bytes: number): string {
  return text.padEnd(bytes, ' ');
}

const SHADOW_VALUES = { version: [2, '1'], mode: ['live', null], measurementOnly: [false, 'true', 1], jobId: [OTHER_JOB_ID, 5] };
const HOSTILE_REQUESTS: readonly (readonly [string, string])[] = [
  ['above the size limit', paddedTo(requestText(), 256 * 1024 + 1)],
  ['that is no JSON', 'not json at all'],
  ...hostileRecords(requestObject()),
  ...hostileField('host', requestObject()),
  ...hostileField('gateSlot', requestObject()),
  ...wrongValues(requestObject(), {
    ...SHADOW_VALUES,
    startedAtIso: [42, 'yesterday'],
    deadlineAtIso: [42, '2026-13-40T00:00:00.000Z'],
    host: [{ transport: 'ssh', sshAlias: null }, { transport: 'local', sshAlias: 'a' }, { transport: 'other', sshAlias: 'a' }],
    gateSlot: [{ path: 'gate-slot', slots: 8 }, { path: SLOT_PATH, slots: 0 }, { path: SLOT_PATH, slots: 65 }, { path: SLOT_PATH, slots: '8' }],
    workSeconds: [0, 1501, 1.5, '1500', null],
    worktreePath: [42, 'relative/wt', '/srv/../wt', '/srv//wt', '/srv/wt\n'],
    baseCommit: ['z'.repeat(40), 'a'.repeat(41), 7],
    testCommand: [[], ['yarn', 7], ['yarn', ''], ['a\u0000b'], [['yarn']], { length: 1, 0: 'yarn' }, 'yarn',
      Array.from({ length: 65 }, () => 'a'), ['a'.repeat(64 * 1024 + 1)]],
  }),
];
const HOSTILE_RESULTS: readonly (readonly [string, string])[] = [
  ['above the size limit', paddedTo(resultText(), 64 * 1024 + 1)],
  ['that is no JSON', 'not json at all'],
  ...hostileRecords(resultObject()),
  // `null` is a valid answer for a run that did not happen.
  ...[...hostileField('baseline', resultObject()), ...hostileField('mutated', resultObject())]
    .filter(([name]) => !name.endsWith('as null')),
  ...wrongValues(resultObject(), {
    ...SHADOW_VALUES,
    finishedAtIso: [42, 'later'],
    verdict: ['great', 5, null],
    reason: ['because', 5, null],
    sourceSections: [-1, '1', null],
    binarySourceSections: [0.5, '0'],
    baseline: [{ result: 'great', testCount: 3 }, { result: 'pass', testCount: '3' }],
  }),
];

describe('conductor mutation-proof', () => {
  it('offers start, run and status, and describes start as operator-only background measurement', () => {
    const entry = CONDUCTOR_SUBCOMMANDS.find(({ name }) => name === 'mutation-proof');
    expect(entry?.usage.map((line) => line.split(' ')[3])).toEqual(['start', 'run', 'status']);
    expect(entry?.help).not.toMatch(/No\s+command creates a job yet/);
    expect(entry?.help).toMatch(/started by an operator only/);
    expect(entry?.help).toMatch(/one at a time/);
    expect(entry?.help).toMatch(/measurement that decides nothing/);
    expect(entry?.help).toMatch(/systemctl --user stop fleet-mutation-proof/);
  });

  it('refuses wrong flags and values and writes nothing', async () => {
    const stateDir = stateDirOf();
    const calls: unknown[][] = [];
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        calls.push([...argv]);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const startBase = ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', 'lane'];
    const badArgvs: readonly (readonly string[])[] = [
      [], ['run'], ['run', '--job'], ['run', '--job', 'not-a-uuid'], ['run', '--job', JOB_ID, '--extra'],
      ['run', '--job', JOB_ID, '--job', JOB_ID], ['status'], ['status', '--job', '0000000A-0000-4000-8000-000000000000'],
      ['status', '--job', JOB_ID, 'extra'], ['unknown-verb'],
      // start: missing --, missing command after --, help
      [...startBase, '--'],
      [...startBase],
      ['start', '--help'],
      // repeated flags
      [...startBase, '--worktree', WORKTREE, '--', 'yarn', 'test'],
      // flag without value
      ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', '--', 'yarn', 'test'],
      ['start', '--worktree', '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      // bad work-seconds
      [...startBase, '--work-seconds', '0', '--', 'yarn', 'test'],
      [...startBase, '--work-seconds', '1501', '--', 'yarn', 'test'],
      [...startBase, '--work-seconds', '1.5', '--', 'yarn', 'test'],
      [...startBase, '--work-seconds', '1e3', '--', 'yarn', 'test'],
      [...startBase, '--work-seconds', '05', '--', 'yarn', 'test'],
      [...startBase, '--work-seconds', ' 5', '--', 'yarn', 'test'],
      // bad worktree
      ['start', '--worktree', 'relative/path', '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      ['start', '--worktree', '/srv/../x', '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      ['start', '--worktree', '/srv/./x', '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      ['start', '--worktree', '/srv//x', '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      ['start', '--worktree', `/srv/${'a'.repeat(5000)}`, '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
      // bad base
      ['start', '--worktree', WORKTREE, '--base', 'not-a-sha', '--host-name', 'lane', '--', 'yarn', 'test'],
      ['start', '--worktree', WORKTREE, '--base', 'A'.repeat(40), '--host-name', 'lane', '--', 'yarn', 'test'],
      // bad host names (usage-error ones)
      ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', '-x', '--', 'yarn', 'test'],
      ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', '../a', '--', 'yarn', 'test'],
      ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', '__proto__', '--', 'yarn', 'test'],
      // bad command
      [...startBase, '--', ''],
      [...startBase, '--', 'yarn', 'te\u0000st'],
      [...startBase, '--', ...Array.from({ length: 65 }, () => 'a')],
      [...startBase, '--', 'a'.repeat(64 * 1024 + 1)],
      [...startBase, '--', '\u0001'.repeat(40_000)],
    ];
    for (const argv of badArgvs) {
      const { code, io } = await call(argv, stateDir, { executor, env: { XDG_RUNTIME_DIR: '/run/user/1' } });
      expect(code, `argv ${JSON.stringify(argv)}`).toBe(2);
      expect(io.out, `stdout ${JSON.stringify(argv)}`).toEqual([]);
      expect(io.err.join(''), `stderr ${JSON.stringify(argv)}`).toContain('conductor mutation-proof');
    }
    for (const verb of ['run', 'status']) {
      const { code, io } = await call([verb, '--job', JOB_ID], undefined);
      expect(code, verb).toBe(2);
      expect(io.out).toEqual([]);
    }
    // start with no state dir
    const noState = await call([...startBase, '--', 'yarn', 'test'], undefined, { executor, env: { XDG_RUNTIME_DIR: '/run/user/1' } });
    expect(noState.code).toBe(2);
    expect(noState.io.out).toEqual([]);
    expect(existsSync(join(stateDir, 'mutation-proofs'))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('runs a job once', async () => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText());
    await expectRun(stateDir, EARLY, 'completed', 0, 1);
    await expectRun(stateDir, EARLY, 'already-claimed', 1, 0);
  });

  it.each([
    [{ transport: 'local', sshAlias: null }, LocalExecutor, undefined],
    [{ transport: 'ssh', sshAlias: 'gate-host' }, SshExecutor, 'gate-host'],
  ] as const)('measures on the host, slot and work budget of the request: %j', async (host, executor, alias) => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText({ host, workSeconds: 700 }));
    const { io, ports } = await runOf(stateDir, EARLY);
    expect(ports).toHaveLength(1);
    expect(ports[0]).toMatchObject({ gateSlot: { path: SLOT_PATH, slots: 8 }, workSeconds: 700 });
    expect(ports[0]?.executor).toBeInstanceOf(executor);
    expect((ports[0]?.executor as Partial<SshExecutor>).sshHost).toBe(alias);
    for (const hidden of [WORKTREE, 'yarn', SLOT_PATH, 'gate-host', stateDir]) expect(io.out.join('')).not.toContain(hidden);
  });

  describe('refuses a job folder that is linked, too large or malformed', () => {
    it.each(HOSTILE_REQUESTS)('refuses a request %s', async (_name, text) => {
      const stateDir = stateDirOf();
      writeRequest(stateDir, text);
      await expectRun(stateDir, EARLY, 'state-unreadable', 1, 0);
      await expectStatus(stateDir, EARLY, 'state-unreadable', 1);
      expect(listFiles(stateDir)).toEqual([`mutation-proofs/${JOB_ID}/request.json`]);
    });

    it.each(HOSTILE_RESULTS)('refuses a result %s', async (_name, text) => {
      const stateDir = stateDirOf();
      writeRequest(stateDir, requestText());
      writeFileSync(join(jobFolderOf(stateDir), 'result.json'), text);
      await expectStatus(stateDir, EARLY, 'state-unreadable', 1);
    });

    it('accepts job files of exactly the size limit', async () => {
      const stateDir = stateDirOf();
      writeRequest(stateDir, paddedTo(requestText(), 256 * 1024));
      writeFileSync(join(jobFolderOf(stateDir), 'result.json'), paddedTo(resultText(), 64 * 1024));
      await expectStatus(stateDir, EARLY, 'completed', 0);
    });

    it.each(['mutation-proofs', `mutation-proofs/${JOB_ID}`, 'request.json', 'claimed', 'result.json'])(
      'refuses a job whose %s is a link',
      async (name) => {
        const stateDir = stateDirOf();
        writeRequest(stateDir, requestText());
        writeFileSync(join(jobFolderOf(stateDir), 'result.json'), resultText());
        writeFileSync(join(jobFolderOf(stateDir), 'claimed'), '');
        const path = name.startsWith('mutation-proofs') ? join(stateDir, name) : join(jobFolderOf(stateDir), name);
        renameSync(path, join(stateDir, 'moved'));
        symlinkSync(join(stateDir, 'moved'), path);
        // Also after the deadline: an unusable file is never read as an answer.
        for (const at of [EARLY, LATE]) await expectStatus(stateDir, at, 'state-unreadable', 1);
        // A run reads no result, so there the claim alone answers.
        await expectRun(stateDir, EARLY, name === 'result.json' ? 'already-claimed' : 'state-unreadable', 1, 0);
      },
    );

    it('refuses a job whose claim is a folder', async () => {
      const stateDir = stateDirOf();
      writeRequest(stateDir, requestText());
      mkdirSync(join(jobFolderOf(stateDir), 'claimed'));
      for (const at of [EARLY, LATE]) await expectStatus(stateDir, at, 'state-unreadable', 1);
      await expectRun(stateDir, EARLY, 'state-unreadable', 1, 0);
    });
  });

  it('records a measurement and changes no other file of the state directory', async () => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText());
    writeFileSync(join(stateDir, 'other.json'), 'kept');
    const { code, io } = await runOf(stateDir, EARLY);
    expect(code).toBe(0);
    expect(answerOf(io)).toEqual({ outcome: 'completed', ...resultObject(), version: undefined });
    const path = join(jobFolderOf(stateDir), 'result.json');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(resultObject());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(listFiles(stateDir)).toEqual([
      ...['claimed', 'request.json', 'result.json'].map((name) => `mutation-proofs/${JOB_ID}/${name}`), 'other.json',
    ]);
    expect(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8')).toBe(requestText());
    expect(readFileSync(join(stateDir, 'other.json'), 'utf8')).toBe('kept');
  });

  it('a late result turns lost into completed for its own job only', async () => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText());
    const other = jobFolderOf(stateDir, OTHER_JOB_ID);
    writeRequest(stateDir, requestText({ jobId: OTHER_JOB_ID }), OTHER_JOB_ID);
    writeFileSync(join(other, 'claimed'), '');
    let clock = EARLY;
    const { code } = await runOf(stateDir, () => clock, {
      ...fakePort(),
      runRevertedTests: async (request) => {
        // The proof is under way, and its deadline passes before the last test run ends.
        await expectStatus(stateDir, clock, 'running', 0);
        clock = LATE;
        await expectStatus(stateDir, clock, 'lost', 1);
        return await fakePort().runRevertedTests(request);
      },
    });
    expect(code).toBe(0);
    await expectStatus(stateDir, LATE, 'completed', 0);
    // The stamp is the end of the proof, not its beginning.
    const result = JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'result.json'), 'utf8')) as Record<string, unknown>;
    expect(result['finishedAtIso']).toBe(new Date(LATE).toISOString());
    await expectRun(stateDir, LATE, 'already-claimed', 1, 0);
    await expectStatus(stateDir, LATE, 'lost', 1, OTHER_JOB_ID);
    expect(listFiles(other)).toEqual(['claimed', 'request.json']);
    expect(readFileSync(join(other, 'request.json'), 'utf8')).toBe(requestText({ jobId: OTHER_JOB_ID }));
  });

  it('records runner-error without its text when the proof throws', async () => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText());
    const { code, io } = await call(['run', '--job', JOB_ID], stateDir, {
      createPort: () => {
        throw new Error('the host said something private');
      },
    });
    expect(code).toBe(0);
    expect(answerOf(io)).toMatchObject({ outcome: 'completed', verdict: 'inconclusive', reason: 'runner-error' });
    const text = readFileSync(join(jobFolderOf(stateDir), 'result.json'), 'utf8');
    expect([text, ...io.out, ...io.err].join('')).not.toContain('something private');
    for (const at of [EARLY, LATE]) await expectStatus(stateDir, at, 'completed', 0);
    await expectRun(stateDir, EARLY, 'already-claimed', 1, 0);
  });

  it('answers state-unwritable when the result cannot be written, and does not run again', async () => {
    const stateDir = stateDirOf();
    writeRequest(stateDir, requestText());
    const blocked = join(jobFolderOf(stateDir), 'result.json');
    const { code, io } = await runOf(stateDir, EARLY, {
      ...fakePort(),
      readDiff: async (request) => {
        mkdirSync(blocked);
        return await fakePort().readDiff(request);
      },
    });
    expect(code).toBe(1);
    expect(answerOf(io)).toMatchObject({ outcome: 'state-unwritable', jobId: JOB_ID });
    rmSync(blocked, { recursive: true });
    await expectStatus(stateDir, EARLY, 'running', 0);
    await expectStatus(stateDir, LATE, 'lost', 1);
    await expectRun(stateDir, EARLY, 'already-claimed', 1, 0);
  });

  describe('gives each status of the table', () => {
    it('answers not-found for a job that does not exist', async () => {
      const stateDir = stateDirOf();
      await expectStatus(stateDir, EARLY, 'not-found', 1);
      await expectRun(stateDir, EARLY, 'not-found', 1, 0);
      writeRequest(stateDir, requestText({ jobId: OTHER_JOB_ID }), OTHER_JOB_ID);
      await expectStatus(stateDir, EARLY, 'not-found', 1);
    });

    it.each(LEFTOVERS)('$title', async ({ files, early, late, run }) => {
      const stateDir = stateDirOf();
      mkdirSync(jobFolderOf(stateDir), { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(jobFolderOf(stateDir), name), text);
      await expectStatus(stateDir, EARLY, ...early);
      await expectStatus(stateDir, LATE, ...late);
      expect(listFiles(jobFolderOf(stateDir))).toEqual(Object.keys(files).sort());
      await expectRun(stateDir, ...run);
    });
  });

  // --- start tests ---

  interface ServiceCall {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number | undefined;
    readonly maxBufferBytes: number | undefined;
  }

  interface ServiceManagerOptions {
    readonly systemdRun?: Partial<CommandRunResult> | ((call: ServiceCall) => Partial<CommandRunResult>);
    readonly systemctl?: Partial<CommandRunResult> | ((call: ServiceCall) => Partial<CommandRunResult>);
  }

  function makeServiceManager(options: ServiceManagerOptions = {}): {
    readonly executor: CommandExecutorPort;
    readonly calls: ServiceCall[];
  } {
    const calls: ServiceCall[] = [];
    let activeDescription: string | null = null;
    const executor: CommandExecutorPort = {
      async run(argv, runOptions) {
        const call: ServiceCall = {
          argv: [...argv],
          env: { ...(runOptions?.env ?? {}) },
          timeoutMs: runOptions?.timeoutMs,
          maxBufferBytes: runOptions?.maxBufferBytes,
        };
        calls.push(call);
        const cmd = argv[0];
        if (cmd === 'systemd-run') {
          const descArg = argv.find((a) => a.startsWith('--description='));
          const desc = descArg ? descArg.slice('--description='.length) : '';
          const override = typeof options.systemdRun === 'function' ? options.systemdRun(call) : options.systemdRun;
          if (override) return { exitCode: 1, signal: null, stdout: '', stderr: '', ...override };
          if (activeDescription === null) {
            activeDescription = desc;
            return { exitCode: 0, signal: null, stdout: '', stderr: '' };
          }
          return { exitCode: 1, signal: null, stdout: 'already running', stderr: '' };
        }
        if (cmd === 'systemctl') {
          const override = typeof options.systemctl === 'function' ? options.systemctl(call) : options.systemctl;
          if (override) return { exitCode: 0, signal: null, stdout: '', stderr: '', ...override };
          if (activeDescription === null) {
            return { exitCode: 0, signal: null, stdout: 'ActiveState=inactive\nDescription=fleet-mutation-proof.service\n', stderr: '' };
          }
          return { exitCode: 0, signal: null, stdout: `ActiveState=active\nDescription=${activeDescription}\n`, stderr: '' };
        }
        return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected' };
      },
    };
    return { executor, calls };
  }

  function installationOf(host: Record<string, unknown> = {}): Pick<FleetCliRuntime, 'installation'> {
    return {
      installation: {
        hosts: {
          lane: {
            transport: 'local',
            worktreeRoot: '/srv/worktrees',
            roles: ['lane-runner'],
            runner: {
              kind: 'opencode',
              port: 4096,
              gateSlot: { path: SLOT_PATH, slots: 8, cacheRoot: '/var/cache/fleet' },
            },
            ...host,
          },
        },
      } as unknown as FleetCliRuntime['installation'],
    };
  }

  function sshInstallation(alias?: string, roleAlias?: string): Pick<FleetCliRuntime, 'installation'> {
    const host: Record<string, unknown> = {
      transport: 'ssh',
      worktreeRoot: '/srv/worktrees',
      roles: ['lane-runner'],
      runner: { kind: 'opencode', port: 4096, gateSlot: { path: SLOT_PATH, slots: 8 } },
    };
    if (alias !== undefined) host.sshAlias = alias;
    if (roleAlias !== undefined) host.roleAliases = { 'lane-runner': roleAlias };
    return { installation: { hosts: { lane: host } } as unknown as FleetCliRuntime['installation'] };
  }

  function startArgv(overrides: readonly string[] = [], workSeconds?: number): string[] {
    const args = ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', 'lane'];
    if (workSeconds !== undefined) args.push('--work-seconds', String(workSeconds));
    args.push('--', ...overrides.length ? overrides : ['yarn', 'test']);
    return args;
  }

  async function callStart(
    stateDir: string | undefined,
    seams: MutationProofSeams = {},
    runtime: Pick<FleetCliRuntime, 'installation'> = installationOf(),
    argv: readonly string[] = startArgv(),
  ): Promise<{ code: number; io: Capture }> {
    return call(argv, stateDir, seams, runtime);
  }

  function expectNoSecrets(text: string): void {
    for (const hidden of [WORKTREE, BASE_COMMIT, 'lane-alias', 'yarn', SLOT_PATH, 'SECRET_VALUE', 'TOKEN_VALUE', 'LANG_VALUE', 'HOME_VALUE', 'PATH_VALUE', 'SSH_VALUE', 'DBUS_VALUE', 'XDG_VALUE']) {
      expect(text).not.toContain(hidden);
    }
  }

  it('starts one bounded background service and returns at once', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(code).toBe(0);
    const answer = answerOf(io);
    expect(answer).toEqual({
      outcome: 'started',
      mode: 'shadow',
      measurementOnly: true,
      jobId: JOB_ID,
      deadlineAtIso: new Date(NOW + 6100 * 1000).toISOString(),
    });
    expect(sm.calls).toHaveLength(1);
    const call0 = sm.calls[0] as ServiceCall;
    expect(call0.argv).toEqual([
      'systemd-run', '--user', '--collect', '--quiet', '--expand-environment=no',
      '--unit=fleet-mutation-proof',
      `--description=fleet-mutation-proof:${JOB_ID}`,
      '--property=KillMode=control-group',
      '--property=RuntimeMaxSec=6100',
      '--property=MemoryMax=12G',
      '--property=MemorySwapMax=0',
      '--property=TasksMax=1024',
      '--setenv=XDG_RUNTIME_DIR',
      '--',
      process.execPath,
      fileURLToPath(new URL('../bin.js', import.meta.url)),
      '--state-dir',
      stateDir,
      'conductor',
      'mutation-proof',
      'run',
      '--job',
      JOB_ID,
    ]);
    for (const prop of ['--property=KillMode=control-group', '--property=RuntimeMaxSec=6100', '--property=MemoryMax=12G', '--property=MemorySwapMax=0', '--property=TasksMax=1024']) {
      expect(call0.argv).toContain(prop);
    }
    const folder = jobFolderOf(stateDir, JOB_ID);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(listFiles(folder)).toEqual(['request.json']);
    await expectStatus(stateDir, NOW + 1000, 'starting', 0, JOB_ID);
    await expectStatus(stateDir, NOW + 6100 * 1000 + 1, 'lost', 1, JOB_ID);

    // with --work-seconds 1 the limit is 3102 and the deadline the start plus 3102 s, with the default 6100
    const stateDir2 = stateDirOf();
    const sm2 = makeServiceManager();
    const r2 = await callStart(stateDir2, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID, now: () => NOW }, installationOf(), startArgv(['yarn', 'test'], 1));
    expect(r2.code).toBe(0);
    const a2 = answerOf(r2.io);
    expect(a2).toMatchObject({ outcome: 'started', deadlineAtIso: new Date(NOW + 3102 * 1000).toISOString() });
    const argv2 = (sm2.calls[0] as ServiceCall).argv;
    expect(argv2).toContain('--property=RuntimeMaxSec=3102');
  });

  it('a launch that timed out keeps the folder for a service that began', async () => {
    // Row 1: timeout, service began
    {
      const stateDir = stateDirOf();
      const sm = makeServiceManager({ systemdRun: { exitCode: null, errorCode: 'timeout', signal: null, stdout: '', stderr: '' } });
      const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
      expect(code).toBe(1);
      expect(answerOf(io)).toMatchObject({ outcome: 'launch-failed', jobId: JOB_ID });
      expect(sm.calls).toHaveLength(1);
      expect(listFiles(jobFolderOf(stateDir))).toEqual(['request.json']);
      const run = await runOf(stateDir, EARLY);
      expect(answerOf(run.io)).toMatchObject({ outcome: 'completed', jobId: JOB_ID });
      const status = await statusOf(stateDir, EARLY);
      expect(answerOf(status.io)).toMatchObject({ outcome: 'completed', jobId: JOB_ID });
      const filesBefore = listFiles(jobFolderOf(stateDir));
      const sm2 = makeServiceManager();
      const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
      expect(answerOf(more.io)).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
      expect(listFiles(jobFolderOf(stateDir))).toEqual(filesBefore);
    }
    // Row 2: timeout, nothing began
    {
      const stateDir = stateDirOf();
      const sm = makeServiceManager({ systemdRun: { exitCode: null, errorCode: 'timeout', signal: null, stdout: '', stderr: '' } });
      const r = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
      expect(answerOf(r.io)).toMatchObject({ outcome: 'launch-failed', jobId: JOB_ID });
      await expectStatus(stateDir, EARLY, 'starting', 0);
      await expectStatus(stateDir, LATE, 'lost', 1);
      const sm2 = makeServiceManager();
      const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
      expect(answerOf(more.io)).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
    }
    // Rows 3 and 4: spawn-error and signal
    for (const over of [
      { exitCode: null, errorCode: 'spawn-error' as const, signal: null, stdout: '', stderr: '' },
      { exitCode: null, signal: 'SIGTERM' as const, stdout: '', stderr: '' },
    ]) {
      const stateDir = stateDirOf();
      const sm = makeServiceManager({ systemdRun: over });
      const r = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
      expect(answerOf(r.io)).toMatchObject({ outcome: 'launch-failed', jobId: JOB_ID });
      expect(sm.calls).toHaveLength(1);
      await expectStatus(stateDir, EARLY, 'starting', 0);
      await expectStatus(stateDir, LATE, 'lost', 1);
      const sm2 = makeServiceManager();
      const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
      expect(answerOf(more.io)).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
    }
  });

  it('a refused launch without an active service keeps a job that becomes lost', async () => {
    const rows: Array<{ name: string; sm: ReturnType<typeof makeServiceManager> }> = [
      { name: 'inactive', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=inactive\nDescription=fleet-mutation-proof.service\n', signal: null, stderr: '' } }) },
      { name: 'failed', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=failed\nDescription=fleet-mutation-proof.service\n', signal: null, stderr: '' } }) },
      { name: 'deactivating', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=deactivating\nDescription=fleet-mutation-proof.service\n', signal: null, stderr: '' } }) },
      { name: 'other-ended', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=inactive\nDescription=fleet-mutation-proof:other\n', signal: null, stderr: '' } }) },
      { name: 'systemctl-exit1', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 1, stdout: '', signal: null, stderr: '' } }) },
      { name: 'systemctl-timeout', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: null, errorCode: 'timeout', stdout: '', signal: null, stderr: '' } }) },
      { name: 'hostile-empty', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: '', signal: null, stderr: '' } }) },
      { name: 'hostile-no-desc', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=active\n', signal: null, stderr: '' } }) },
      { name: 'hostile-no-active', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'Description=something\n', signal: null, stderr: '' } }) },
      { name: 'hostile-dup', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=active\nDescription=x\nActiveState=active\n', signal: null, stderr: '' } }) },
      { name: 'hostile-activex', sm: makeServiceManager({ systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' }, systemctl: { exitCode: 0, stdout: 'ActiveState=activex\nDescription=fleet-mutation-proof:other\n', signal: null, stderr: '' } }) },
    ];
    for (const row of rows) {
      const stateDir = stateDirOf();
      const { code, io } = await callStart(stateDir, { executor: row.sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
      expect(code, row.name).toBe(1);
      expect(answerOf(io), row.name).toMatchObject({ outcome: 'launch-failed', jobId: JOB_ID });
      expect(listFiles(jobFolderOf(stateDir)), row.name).toEqual(['request.json']);
      await expectStatus(stateDir, EARLY, 'starting', 0);
      await expectStatus(stateDir, LATE, 'lost', 1);
      const sm2 = makeServiceManager();
      const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
      expect(answerOf(more.io), row.name).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
    }
  });

  it('a refusal after the own service began keeps its folder', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    const first = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(answerOf(first.io)).toMatchObject({ outcome: 'started', jobId: JOB_ID });

    const sm2 = makeServiceManager({
      systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' },
      systemctl: { exitCode: 0, stdout: `ActiveState=active\nDescription=fleet-mutation-proof:${OTHER_JOB_ID}\n`, signal: null, stderr: '' },
    });
    const { code, io } = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID });
    expect(code).toBe(1);
    expect(answerOf(io)).toMatchObject({ outcome: 'launch-failed', jobId: OTHER_JOB_ID });
    expect(listFiles(jobFolderOf(stateDir, OTHER_JOB_ID))).toEqual(['request.json']);

    const runOther = await call(['run', '--job', OTHER_JOB_ID], stateDir);
    expect(answerOf(runOther.io)).toMatchObject({ outcome: 'completed', jobId: OTHER_JOB_ID });
  });

  it('refuses a second proof while one is active', async () => {
    for (const activeState of ['active', 'activating']) {
      const stateDir = stateDirOf();
      const sm = makeServiceManager();
      const first = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
      expect(answerOf(first.io)).toMatchObject({ outcome: 'started' });
      const firstFiles = listFiles(jobFolderOf(stateDir));
      const firstBytes = readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8');

      const sm2 = makeServiceManager({
        systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' },
        systemctl: { exitCode: 0, stdout: `ActiveState=${activeState}\nDescription=fleet-mutation-proof:${JOB_ID}\n`, signal: null, stderr: '' },
      });
      const second = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 1000 });
      expect(second.code).toBe(1);
      expect(answerOf(second.io)).toMatchObject({ outcome: 'busy', jobId: OTHER_JOB_ID });
      expect(existsSync(jobFolderOf(stateDir, OTHER_JOB_ID))).toBe(false);
      expect(listFiles(jobFolderOf(stateDir))).toEqual(firstFiles);
      expect(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8')).toBe(firstBytes);
      const statusSecond = await statusOf(stateDir, EARLY, OTHER_JOB_ID);
      expect(answerOf(statusSecond.io)).toMatchObject({ outcome: 'not-found', jobId: OTHER_JOB_ID });

      const sm3 = makeServiceManager();
      const more = await callStart(stateDir, { executor: sm3.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => '22222222-2222-4222-8222-222222222222', now: () => NOW + 2000 });
      expect(answerOf(more.io)).toMatchObject({ outcome: 'started' });
    }
  });

  it('two starts at once leave one job', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    let n = 0;
    const ids = [JOB_ID, OTHER_JOB_ID];
    const p1 = callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => ids[n++] as string, now: () => NOW });
    const p2 = callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => ids[n++] as string, now: () => NOW });
    const [r1, r2] = await Promise.all([p1, p2]);
    const outcomes = [answerOf(r1.io).outcome, answerOf(r2.io).outcome].sort();
    expect(outcomes).toEqual(['busy', 'started']);
    const started = answerOf(r1.io).outcome === 'started' ? answerOf(r1.io) : answerOf(r2.io);
    const startedId = started.jobId as string;
    expect(readdirSync(join(stateDir, 'mutation-proofs'))).toEqual([startedId]);
  });

  it('a folder that cannot take its request starts no service', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    const now = () => {
      // now() is called once after the job folder is created.
      const folder = jobFolderOf(stateDir, JOB_ID);
      if (existsSync(folder) && !existsSync(join(folder, 'request.json'))) {
        mkdirSync(join(folder, 'request.json'));
      }
      return NOW;
    };
    const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID, now }, installationOf());
    expect(answerOf(io)).toMatchObject({ outcome: 'state-unwritable', jobId: JOB_ID });
    expect(code).toBe(1);
    expect(sm.calls).toHaveLength(0);
    await expectStatus(stateDir, EARLY, 'state-unreadable', 1);
    await expectStatus(stateDir, LATE, 'state-unreadable', 1);
    // one more start
    const sm2 = makeServiceManager();
    const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
    expect(answerOf(more.io)).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
  });

  it('a start that ended before the launch leaves a job that becomes lost', async () => {
    const stateDir = stateDirOf();
    const sm: CommandExecutorPort = {
      async run() {
        // at this point request.json should exist
        expect(existsSync(join(jobFolderOf(stateDir), 'request.json'))).toBe(true);
        throw new Error('boom');
      },
    };
    const { code, io } = await callStart(stateDir, { executor: sm, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(code).toBe(1);
    const ans = answerOf(io);
    expect(ans).toMatchObject({ outcome: 'launch-failed', jobId: JOB_ID });
    expect(JSON.stringify(ans)).not.toContain('boom');
    await expectStatus(stateDir, EARLY, 'starting', 0);
    await expectStatus(stateDir, LATE, 'lost', 1);
    const sm2 = makeServiceManager();
    const more = await callStart(stateDir, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => OTHER_JOB_ID, now: () => NOW + 5000 });
    expect(answerOf(more.io)).toMatchObject({ outcome: 'started', jobId: OTHER_JOB_ID });
  });

  it('never reuses a job folder', async () => {
    const stateDir = stateDirOf();
    mkdirSync(join(stateDir, 'mutation-proofs', JOB_ID), { recursive: true });
    writeFileSync(join(stateDir, 'mutation-proofs', JOB_ID, 'keep.txt'), 'keep');
    const sm = makeServiceManager();
    const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(code).toBe(1);
    expect(answerOf(io)).toMatchObject({ outcome: 'state-unwritable' });
    expect(answerOf(io)).not.toHaveProperty('jobId');
    expect(sm.calls).toHaveLength(0);
    expect(readFileSync(join(stateDir, 'mutation-proofs', JOB_ID, 'keep.txt'), 'utf8')).toBe('keep');

    // same when mutation-proofs is a link to another folder
    const stateDir2 = stateDirOf();
    const other = join(stateDir2, 'other');
    mkdirSync(other);
    symlinkSync(other, join(stateDir2, 'mutation-proofs'));
    const sm2 = makeServiceManager();
    const r2 = await callStart(stateDir2, { executor: sm2.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(answerOf(r2.io)).toMatchObject({ outcome: 'state-unwritable' });
    expect(sm2.calls).toHaveLength(0);
    expect(readdirSync(other)).toEqual([]);
  });

  it('gives both programs the named environment and no other', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager({
      systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' },
      systemctl: { exitCode: 0, stdout: 'ActiveState=inactive\nDescription=fleet-mutation-proof.service\n', signal: null, stderr: '' },
    });
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/me',
      LANG: 'C',
      SSH_AUTH_SOCK: '/tmp/ssh',
      XDG_RUNTIME_DIR: '/run/user/1',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus',
      FLEET_INSTALLATION_FILE: '/etc/fleet.json',
      SOME_API_TOKEN: 'secret',
    };
    await callStart(stateDir, { executor: sm.executor, env, newJobId: () => JOB_ID });
    expect(sm.calls).toHaveLength(2);
    const expected = {
      PATH: '/usr/bin',
      HOME: '/home/me',
      LANG: 'C',
      SSH_AUTH_SOCK: '/tmp/ssh',
      XDG_RUNTIME_DIR: '/run/user/1',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus',
      FLEET_INSTALLATION_FILE: '/etc/fleet.json',
    };
    expect(sm.calls[0]?.env).toEqual(expected);
    expect(sm.calls[1]?.env).toEqual(expected);

    // with LANG empty and SSH_AUTH_SOCK unset those two are in neither env nor argv
    const stateDir2 = stateDirOf();
    const sm2 = makeServiceManager();
    await callStart(stateDir2, { executor: sm2.executor, env: { PATH: '/usr/bin', HOME: '/home/me', LANG: '', XDG_RUNTIME_DIR: '/run/user/1', DBUS_SESSION_BUS_ADDRESS: 'bus', FLEET_INSTALLATION_FILE: '/f' }, newJobId: () => JOB_ID });
    const c0 = sm2.calls[0] as ServiceCall;
    expect(c0.env).toEqual({ PATH: '/usr/bin', HOME: '/home/me', XDG_RUNTIME_DIR: '/run/user/1', DBUS_SESSION_BUS_ADDRESS: 'bus', FLEET_INSTALLATION_FILE: '/f' });
    expect(c0.argv.join(' ')).not.toContain('--setenv=LANG');
    expect(c0.argv.join(' ')).not.toContain('--setenv=SSH_AUTH_SOCK');
  });

  it('puts no environment value into an argument', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    const values = {
      PATH: 'PATH_VALUE',
      HOME: 'HOME_VALUE',
      LANG: 'LANG_VALUE',
      SSH_AUTH_SOCK: 'SSH_VALUE',
      XDG_RUNTIME_DIR: 'XDG_VALUE',
      DBUS_SESSION_BUS_ADDRESS: 'DBUS_VALUE',
      FLEET_INSTALLATION_FILE: '/tmp/fleet-install.json',
    };
    const { code, io } = await callStart(stateDir, { executor: sm.executor, env: values, newJobId: () => JOB_ID });
    expect(code).toBe(0);
    for (const call of sm.calls) {
      for (const arg of call.argv) {
        if (arg.startsWith('--setenv=')) {
          expect(arg).toMatch(/^--setenv=[A-Z_]+$/);
          expect(arg).not.toContain('=' + 'PATH_VALUE');
        }
        for (const v of Object.values(values)) {
          expect(arg).not.toContain(v);
        }
        expect(arg).not.toContain(WORKTREE);
        expect(arg).not.toContain(BASE_COMMIT);
        expect(arg).not.toContain('lane');
        expect(arg).not.toContain('yarn');
      }
    }
    const out = io.out.join('') + io.err.join('');
    expectNoSecrets(out);
  });

  it('finds the service manager through the real executor', async () => {
    const stateDir = stateDirOf();
    const binDir = join(stateDir, 'bin');
    mkdirSync(binDir);
    const log = join(stateDir, 'log.txt');
    const runLog = join(stateDir, 'run.env');
    const ctlLog = join(stateDir, 'ctl.env');
    const script = (name: string, body: string) => {
      const p = join(binDir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      return p;
    };
    script('systemd-run', `printf '%s\\n' "$@" > ${JSON.stringify(log)}; env | sort | sed -n 's/=.*//p' > ${JSON.stringify(runLog)}.names; printf '%s\\n' "\${XDG_RUNTIME_DIR}" > ${JSON.stringify(runLog)}.xdg; printf '%s\\n' "\${DBUS_SESSION_BUS_ADDRESS}" > ${JSON.stringify(runLog)}.dbus; exit 1`);
    script('systemctl', `printf '%s\\n' "$@" > ${JSON.stringify(log)}.ctl; env | sort | sed -n 's/=.*//p' > ${JSON.stringify(ctlLog)}.names; printf '%s\\n' "\${XDG_RUNTIME_DIR}" > ${JSON.stringify(ctlLog)}.xdg; printf '%s\\n' "\${DBUS_SESSION_BUS_ADDRESS}" > ${JSON.stringify(ctlLog)}.dbus; printf 'ActiveState=active\\nDescription=fleet-mutation-proof:someone-else\\n'`);

    vi.stubEnv('PATH', `${binDir}:${process.env['PATH'] ?? ''}`);
    vi.stubEnv('XDG_RUNTIME_DIR', 'XDG_VALUE');
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'DBUS_VALUE');
    vi.stubEnv('SOME_API_TOKEN', 'TOKEN_VALUE');
    vi.stubEnv('HOME', 'HOME_VALUE');

    try {
      const io = capture();
      const code = await mutationProofCommand(
        startArgv(),
        io.io,
        installationOf(),
        { stateDir },
        { now: () => NOW, newJobId: () => JOB_ID },
      );
      expect(code).toBe(1);
      expect(answerOf(io)).toMatchObject({ outcome: 'busy' });
      const runNames = readFileSync(`${runLog}.names`, 'utf8');
      const ctlNames = readFileSync(`${ctlLog}.names`, 'utf8');
      expect(readFileSync(`${runLog}.xdg`, 'utf8').trim()).toBe('XDG_VALUE');
      expect(readFileSync(`${runLog}.dbus`, 'utf8').trim()).toBe('DBUS_VALUE');
      expect(readFileSync(`${ctlLog}.xdg`, 'utf8').trim()).toBe('XDG_VALUE');
      expect(readFileSync(`${ctlLog}.dbus`, 'utf8').trim()).toBe('DBUS_VALUE');
      expect(runNames).not.toContain('SOME_API_TOKEN');
      expect(ctlNames).not.toContain('SOME_API_TOKEN');
      expect(runNames).toContain('XDG_RUNTIME_DIR');
      expect(runNames).toContain('DBUS_SESSION_BUS_ADDRESS');
      expect(ctlNames).toContain('XDG_RUNTIME_DIR');
      expect(ctlNames).toContain('DBUS_SESSION_BUS_ADDRESS');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bounds the launch and the question after it', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager({
      systemdRun: { exitCode: 1, signal: null, stdout: '', stderr: '' },
      systemctl: { exitCode: 0, stdout: 'ActiveState=inactive\nDescription=fleet-mutation-proof.service\n', signal: null, stderr: '' },
    });
    await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID });
    expect(sm.calls[0]?.timeoutMs).toBe(30_000);
    expect(sm.calls[1]?.timeoutMs).toBe(10_000);
    expect(sm.calls[1]?.maxBufferBytes).toBe(65_536);
  });

  it('starts nothing without a service manager address', async () => {
    for (const xdg of [undefined, '']) {
      const stateDir = stateDirOf();
      const sm = makeServiceManager();
      const env: Record<string, string> = { PATH: '/usr/bin' };
      if (xdg !== undefined) env['XDG_RUNTIME_DIR'] = xdg;
      const { code, io } = await callStart(stateDir, { executor: sm.executor, env, newJobId: () => JOB_ID });
      expect(code).toBe(1);
      const ans = answerOf(io);
      expect(ans).toEqual({ outcome: 'launch-failed', mode: 'shadow', measurementOnly: true });
      expect(ans).not.toHaveProperty('jobId');
      expect(sm.calls).toHaveLength(0);
      expect(existsSync(join(stateDir, 'mutation-proofs'))).toBe(false);
    }
  });

  it('refuses a host that is unknown or has no gate slot', async () => {
    const sm = makeServiceManager();
    const env = { XDG_RUNTIME_DIR: '/run/user/1' };
    const cases: Array<{ name: string; runtime: Pick<FleetCliRuntime, 'installation'>; outcome: string }> = [
      { name: 'no-hosts', runtime: {}, outcome: 'unknown-host' },
      { name: 'empty-hosts', runtime: { installation: { hosts: {} } as unknown as FleetCliRuntime['installation'] }, outcome: 'unknown-host' },
      { name: 'missing-host', runtime: { installation: { hosts: { other: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'] } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'unknown-host' },
      { name: 'no-runner', runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'] } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
      { name: 'no-gateslot', runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1 } } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
      { name: 'relative-slot', runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1, gateSlot: { path: 'relative', slots: 1 } } } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
      { name: 'zero-slots', runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1, gateSlot: { path: SLOT_PATH, slots: 0 } } } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
      { name: '65-slots', runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1, gateSlot: { path: SLOT_PATH, slots: 65 } } } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
      { name: 'ssh-no-alias', runtime: { installation: { hosts: { lane: { transport: 'ssh', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1, gateSlot: { path: SLOT_PATH, slots: 1 } } } } } as unknown as FleetCliRuntime['installation'] }, outcome: 'host-not-usable' },
    ];
    for (const c of cases) {
      const stateDir = stateDirOf();
      const { code, io } = await callStart(stateDir, { executor: sm.executor, env, newJobId: () => JOB_ID }, c.runtime);
      expect(code, c.name).toBe(1);
      expect(answerOf(io), c.name).toMatchObject({ outcome: c.outcome });
      expect(existsSync(join(stateDir, 'mutation-proofs')), c.name).toBe(false);
    }
    // constructor/toString pass pattern but are unknown-host
    for (const hostName of ['constructor', 'toString']) {
      const stateDir = stateDirOf();
      const { code, io } = await call(startArgv().map((t) => (t === 'lane' ? hostName : t)), stateDir, { executor: sm.executor, env, newJobId: () => JOB_ID }, installationOf());
      expect(code, hostName).toBe(1);
      expect(answerOf(io), hostName).toMatchObject({ outcome: 'unknown-host' });
      expect(existsSync(join(stateDir, 'mutation-proofs')), hostName).toBe(false);
    }
    expect(sm.calls).toHaveLength(0);
  });

  it('gives the whole text after the separator to the test command', async () => {
    const stateDir = stateDirOf();
    const sm = makeServiceManager();
    const argv = ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test', '--base', 'x', '--', '--state-dir', '/other'];
    const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID }, installationOf(), argv);
    expect(code).toBe(0);
    expect(answerOf(io)).toMatchObject({ outcome: 'started' });
    const req = JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8')) as Record<string, unknown>;
    expect(req.testCommand).toEqual(['yarn', 'test', '--base', 'x', '--', '--state-dir', '/other']);
  });

  it('writes a request that run accepts', async () => {
    const cases: Array<{ name: string; runtime: Pick<FleetCliRuntime, 'installation'>; expectedHost: unknown; expectedSlot: unknown }> = [
      { name: 'local', runtime: installationOf(), expectedHost: { transport: 'local', sshAlias: null }, expectedSlot: { path: SLOT_PATH, slots: 8 } },
      { name: 'ssh', runtime: sshInstallation('my-alias'), expectedHost: { transport: 'ssh', sshAlias: 'my-alias' }, expectedSlot: { path: SLOT_PATH, slots: 8 } },
      { name: 'ssh-role-alias', runtime: sshInstallation('plain-alias', 'lane-alias'), expectedHost: { transport: 'ssh', sshAlias: 'lane-alias' }, expectedSlot: { path: SLOT_PATH, slots: 8 } },
      {
        name: 'cacheRoot-omitted',
        runtime: { installation: { hosts: { lane: { transport: 'local', worktreeRoot: '/w', roles: ['lane-runner'], runner: { kind: 'opencode', port: 1, gateSlot: { path: SLOT_PATH, slots: 2, cacheRoot: '/cache' } } } } } as unknown as FleetCliRuntime['installation'] },
        expectedHost: { transport: 'local', sshAlias: null },
        expectedSlot: { path: SLOT_PATH, slots: 2 },
      },
    ];
    for (const c of cases) {
      const stateDir = stateDirOf();
      const sm = makeServiceManager();
      const { code, io } = await callStart(stateDir, { executor: sm.executor, env: { XDG_RUNTIME_DIR: '/run/user/1' }, newJobId: () => JOB_ID }, c.runtime);
      expect(code, c.name).toBe(0);
      expect(answerOf(io), c.name).toMatchObject({ outcome: 'started' });
      const req = JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8')) as Record<string, unknown>;
      expect(req.host, c.name).toEqual(c.expectedHost);
      expect(req.gateSlot, c.name).toEqual(c.expectedSlot);
      expect(Object.keys(req.gateSlot as object).sort(), c.name).toEqual(['path', 'slots']);

      const run = await runOf(stateDir, EARLY);
      expect(answerOf(run.io), c.name).toMatchObject({ outcome: 'completed', jobId: JOB_ID });
      expect(run.ports, c.name).toHaveLength(1);
      expect(run.ports[0]?.gateSlot, c.name).toEqual(c.expectedSlot);
      expect(run.ports[0]?.workSeconds, c.name).toBe(1500);
      if (c.expectedHost && (c.expectedHost as { transport: string }).transport === 'ssh') {
        expect(run.ports[0]?.executor).toBeInstanceOf(SshExecutor);
        expect((run.ports[0]?.executor as Partial<SshExecutor>).sshHost).toBe((c.expectedHost as { sshAlias: string }).sshAlias);
      } else {
        expect(run.ports[0]?.executor).toBeInstanceOf(LocalExecutor);
      }
    }
  });

  it('is reached from the conductor command table only', () => {
    const root = fileURLToPath(new URL('../../../..', import.meta.url));
    const sources = sourceFiles(root);
    const importers = sources.filter((file) => file.text.includes('conductor-mutation-proof.js')).map((file) => file.path);
    expect(importers).toEqual(['apps/cli/src/conductor-subcommands.ts']);
    const namers = sources.filter((file) => file.text.includes('mutation-proofs')).map((file) => file.path);
    expect(namers).toEqual(['apps/cli/src/conductor-mutation-proof.ts']);
  });
});

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

/** Every source file of the workspace that is not a test. */
function sourceFiles(root: string): SourceFile[] {
  const folders = [
    'apps/cli/src',
    'apps/api/server',
    ...readdirSync(join(root, 'packages')).map((name) => `packages/${name}/src`),
  ];
  const found: SourceFile[] = [];
  const walk = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path, `${prefix}/${entry.name}`);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        found.push({ path: `${prefix}/${entry.name}`, text: readFileSync(path, 'utf8') });
      }
    }
  };
  for (const folder of folders) {
    const path = join(root, folder);
    if (existsSync(path)) walk(path, folder);
  }
  return found;
}
