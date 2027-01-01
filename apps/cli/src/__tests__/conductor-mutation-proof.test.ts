/**
 * `fleet-v2 conductor mutation-proof run|status|start`: the exit-code contract of the
 * verbs, the one JSON answer each of them prints, the files of the job
 * folder, the refusals of a hostile job state, and the table of late and half
 * results. No test runs a real proof: the port and the clock are seams.
 */

import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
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
const THIRD_JOB_ID = '22222222-2222-4222-8222-222222222222';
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
/** What a test reached without giving it. The command turns a throw into an answer, so each is also kept here. */
const strays: string[] = [];

function stray(what: string): never {
  strays.push(what);
  throw new Error(`this test gave no ${what}`);
}

/** The seams of every call: a test that needs a port or an executor gives its own, and none falls back to a real one. */
const NO_REAL_SEAMS: MutationProofSeams = {
  now: () => NOW,
  createPort: () => stray('port'),
  executor: { run: async (argv) => stray(`executor for ${argv[0]}`) },
  env: {},
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  expect(strays.splice(0)).toEqual([]);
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
    { ...NO_REAL_SEAMS, ...seams },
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
    const { executor, calls } = makeServiceManager();
    const seams = { executor, env: BUS };
    const startBase = startFlags();
    const command = ['--', 'yarn', 'test'];
    const badArgvs: readonly (readonly string[])[] = [
      [], ['run'], ['run', '--job'], ['run', '--job', 'not-a-uuid'], ['run', '--job', JOB_ID, '--extra'],
      ['run', '--job', JOB_ID, '--job', JOB_ID], ['status'], ['status', '--job', '0000000A-0000-4000-8000-000000000000'],
      ['status', '--job', JOB_ID, 'extra'], ['unknown-verb'],
      // No separator, nothing after it, help, a repeated flag, a flag without its value, an unknown flag, a word without one.
      startBase, [...startBase, '--'], ['start', '--help'],
      ...[['--worktree', WORKTREE], ['--work-seconds'], ['--unknown', '1'], ['extra', '1']].map((more) => [...startBase, ...more, ...command]),
      // Each required flag without its value, and left out.
      ...[1, 3, 5].flatMap((at) => [[at + 1], [at, at + 1]].map((gone) => [...startBase.filter((_, index) => !gone.includes(index)), ...command])),
      ...['0', '1501', '1.5', '1e3', '05', ' 5'].map((seconds) => [...startBase, '--work-seconds', seconds, ...command]),
      ...['relative/path', '/srv/../x', '/srv/./x', '/srv//x', `/srv/${'a'.repeat(5000)}`].map((path) => [...startFlags(path), ...command]),
      ...['not-a-sha', 'A'.repeat(40)].map((base) => [...startFlags(WORKTREE, base), ...command]),
      ...['-x', '../a', '__proto__'].map((host) => [...startFlags(WORKTREE, BASE_COMMIT, host), ...command]),
      ...[[''], ['yarn', 'te\u0000st'], Array.from({ length: 65 }, () => 'a'), ['a'.repeat(64 * 1024 + 1)], ['\u0001'.repeat(40_000)]]
        .map((words) => [...startBase, '--', ...words]),
    ];
    for (const argv of badArgvs) {
      const { code, io } = await call(argv, stateDir, seams, installationOf());
      expect(code, `argv ${JSON.stringify(argv)}`).toBe(2);
      expect(io.out, `stdout ${JSON.stringify(argv)}`).toEqual([]);
      expect(io.err.join(''), `stderr ${JSON.stringify(argv)}`).toContain('conductor mutation-proof');
    }
    for (const verb of ['run', 'status']) {
      const { code, io } = await call([verb, '--job', JOB_ID], undefined);
      expect(code, verb).toBe(2);
      expect(io.out).toEqual([]);
    }
    const noState = await call([...startBase, ...command], undefined, seams, installationOf());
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

  interface ServiceCall {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>> | undefined;
    readonly timeoutMs: number | undefined;
    readonly maxBufferBytes: number | undefined;
  }

  /** The environment of a start that needs no more than the address of the service manager. */
  const BUS = { XDG_RUNTIME_DIR: '/run/user/1' };
  const REFUSED = { exitCode: 1 };
  const INACTIVE = shown('inactive', 'fleet-mutation-proof.service');

  /** What `systemctl show` prints of the unit. */
  function shown(state: string, description: string): Partial<CommandRunResult> {
    return { stdout: `ActiveState=${state}\nDescription=${description}\n` };
  }

  /**
   * A stand-in service manager: it accepts one unit and refuses the next one, as the real one does, and keeps every
   * call. A test may give the answer of either program instead.
   */
  function makeServiceManager(
    systemdRun?: Partial<CommandRunResult>,
    systemctl?: Partial<CommandRunResult> | (() => Partial<CommandRunResult>),
  ): { readonly executor: CommandExecutorPort; readonly calls: ServiceCall[] } {
    const calls: ServiceCall[] = [];
    let active: string | null = null;
    const answerTo = (argv: readonly string[]): Partial<CommandRunResult> => {
      if (argv[0] === 'systemctl') {
        if (systemctl !== undefined) return typeof systemctl === 'function' ? systemctl() : systemctl;
        return active === null ? INACTIVE : shown('active', active);
      }
      if (argv[0] !== 'systemd-run') return stray(`answer for ${argv[0]}`);
      if (systemdRun !== undefined) return systemdRun;
      if (active !== null) return REFUSED;
      active = descriptionIn(argv);
      return {};
    };
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        calls.push({ argv: [...argv], env: options?.env, timeoutMs: options?.timeoutMs, maxBufferBytes: options?.maxBufferBytes });
        return { exitCode: 0, signal: null, stdout: '', stderr: '', ...answerTo(argv) };
      },
    };
    return { executor, calls };
  }

  /** The description a launch gives its unit. */
  function descriptionIn(argv: readonly string[] = []): string {
    return argv.find((arg) => arg.startsWith('--description='))?.slice('--description='.length) ?? '';
  }

  /** An installation with the given hosts. */
  function hostsOf(hosts: unknown): Pick<FleetCliRuntime, 'installation'> {
    return { installation: { hosts } as unknown as FleetCliRuntime['installation'] };
  }

  /** An installation with the host `lane`: local and usable, unless the test says otherwise. */
  function installationOf(
    host: Record<string, unknown> = {},
    gateSlot: unknown = { path: SLOT_PATH, slots: 8, cacheRoot: '/var/cache/fleet' },
  ): Pick<FleetCliRuntime, 'installation'> {
    const runner = { kind: 'opencode', port: 4096, gateSlot };
    return hostsOf({ lane: { transport: 'local', worktreeRoot: '/srv/worktrees', roles: ['lane-runner'], runner, ...host } });
  }

  function startFlags(worktree = WORKTREE, base = BASE_COMMIT, hostName = 'lane'): string[] {
    return ['start', '--worktree', worktree, '--base', base, '--host-name', hostName];
  }

  /** The whole argv of a launch. */
  function launchArgv(stateDir: string, limit: number, names: readonly string[]): string[] {
    return [
      'systemd-run', '--user', '--collect', '--quiet', '--expand-environment=no', '--unit=fleet-mutation-proof',
      `--description=fleet-mutation-proof:${JOB_ID}`, '--property=KillMode=control-group', `--property=RuntimeMaxSec=${limit}`,
      '--property=MemoryMax=12G', '--property=MemorySwapMax=0', '--property=TasksMax=1024',
      ...names.map((name) => `--setenv=${name}`), '--', process.execPath, fileURLToPath(new URL('../bin.js', import.meta.url)),
      '--state-dir', stateDir, 'conductor', 'mutation-proof', 'run', '--job', JOB_ID,
    ];
  }

  interface StartOptions {
    readonly jobId?: string;
    readonly runtime?: Pick<FleetCliRuntime, 'installation'>;
    readonly argv?: readonly string[];
    readonly seams?: MutationProofSeams;
    /** The seconds the service may take. */
    readonly limit?: number;
    /** Whether the answer names the job. */
    readonly named?: boolean;
  }

  /** Starts a proof and expects the whole text it prints and its exit code. */
  async function expectStart(
    stateDir: string,
    outcome: string,
    executor: CommandExecutorPort = makeServiceManager().executor,
    { jobId = JOB_ID, runtime = installationOf(), argv = [...startFlags(), '--', 'yarn', 'test'], seams, limit = 6100, named = true }: StartOptions = {},
  ): Promise<void> {
    const { code, io } = await call(argv, stateDir, { executor, env: BUS, newJobId: () => jobId, ...seams }, runtime);
    const expected = {
      outcome, mode: 'shadow', measurementOnly: true, ...(named ? { jobId } : {}),
      ...(outcome === 'started' ? { deadlineAtIso: new Date(NOW + limit * 1000).toISOString() } : {}),
    };
    expect([io.out.map((text) => JSON.parse(text) as unknown), io.err]).toEqual([[expected], []]);
    expect(code).toBe(outcome === 'started' ? 0 : 1);
  }

  /** Everything in a folder: its names, and the text of its files. */
  function contentOf(folder: string): readonly (readonly [string, string | null])[] {
    return readdirSync(folder, { recursive: true }).map(String).sort()
      .map((name) => [name, statSync(join(folder, name)).isFile() ? readFileSync(join(folder, name), 'utf8') : null] as const);
  }

  /** One more start with no unit active: a job of its own, and every older folder keeps its exact files. */
  async function expectOneMoreStart(stateDir: string): Promise<void> {
    const root = join(stateDir, 'mutation-proofs');
    const before = contentOf(root);
    expect(before).not.toEqual([]);
    await expectStart(stateDir, 'started', undefined, { jobId: THIRD_JOB_ID });
    expect(contentOf(root).filter(([name]) => !name.startsWith(THIRD_JOB_ID))).toEqual(before);
    expect(listFiles(jobFolderOf(stateDir, THIRD_JOB_ID))).toEqual(['request.json']);
  }

  /** Expects a job that holds its request only: waiting before its deadline, lost after it. */
  async function expectLeftToBeLost(stateDir: string): Promise<void> {
    expect(listFiles(jobFolderOf(stateDir))).toEqual(['request.json']);
    await expectStatus(stateDir, EARLY, 'starting', 0);
    await expectStatus(stateDir, LATE, 'lost', 1);
  }

  /** Runs the job with the port of this file, as the service does, and expects its measurement. */
  async function expectServiceCompletes(stateDir: string): Promise<void> {
    expect(listFiles(jobFolderOf(stateDir))).toEqual(['request.json']);
    const { io, ports } = await runOf(stateDir, EARLY);
    expect(answerOf(io)).toMatchObject({ outcome: 'completed', jobId: JOB_ID, verdict: 'proves' });
    expect(ports).toHaveLength(1);
    await expectStatus(stateDir, EARLY, 'completed', 0);
  }

  it('starts one bounded background service and returns at once', async () => {
    const stateDir = stateDirOf();
    const manager = makeServiceManager();
    await expectStart(stateDir, 'started', manager.executor);
    expect(manager.calls.map(({ argv }) => argv)).toEqual([launchArgv(stateDir, 6100, ['XDG_RUNTIME_DIR'])]);
    expect(statSync(jobFolderOf(stateDir)).mode & 0o777).toBe(0o700);
    await expectLeftToBeLost(stateDir);
    await expectOneMoreStart(stateDir);

    const shortDir = stateDirOf();
    const short = makeServiceManager();
    await expectStart(shortDir, 'started', short.executor, { argv: [...startFlags(), '--work-seconds', '1', '--', 'yarn', 'test'], limit: 3102 });
    expect(short.calls.map(({ argv }) => argv)).toEqual([launchArgv(shortDir, 3102, ['XDG_RUNTIME_DIR'])]);
  });

  it('a launch that timed out keeps the folder for a service that began', async () => {
    const rows: readonly (readonly [Partial<CommandRunResult>, (stateDir: string) => Promise<void>])[] = [
      [{ exitCode: null, errorCode: 'timeout' }, expectServiceCompletes],
      [{ exitCode: null, errorCode: 'timeout' }, expectLeftToBeLost],
      [{ exitCode: null, errorCode: 'spawn-error' }, expectLeftToBeLost],
      [{ exitCode: null, signal: 'SIGTERM' }, expectLeftToBeLost],
    ];
    for (const [result, expectRest] of rows) {
      const stateDir = stateDirOf();
      const manager = makeServiceManager(result);
      await expectStart(stateDir, 'launch-failed', manager.executor);
      expect(manager.calls).toHaveLength(1);
      await expectRest(stateDir);
      await expectOneMoreStart(stateDir);
    }
  });

  it.each<[string, Partial<CommandRunResult>]>([
    ['inactive', INACTIVE],
    ['failed', shown('failed', 'fleet-mutation-proof.service')],
    ['deactivating', shown('deactivating', 'fleet-mutation-proof.service')],
    ['another proof that has ended', shown('inactive', `fleet-mutation-proof:${OTHER_JOB_ID}`)],
    ['an exit code of 1', { exitCode: 1 }],
    ['no answer in time', { exitCode: null, errorCode: 'timeout' }],
    ['nothing', { stdout: '' }],
    ['no description', { stdout: 'ActiveState=active\n' }],
    ['no state', { stdout: 'Description=something\n' }],
    ['a state given twice', { stdout: 'ActiveState=active\nDescription=x\nActiveState=active\n' }],
    ['a description given twice', { stdout: 'ActiveState=active\nDescription=x\nDescription=x\n' }],
    ['an unknown state', shown('activex', `fleet-mutation-proof:${OTHER_JOB_ID}`)],
  ])('a refused launch without an active service keeps a job that becomes lost: %s', async (_name, answer) => {
    const stateDir = stateDirOf();
    const manager = makeServiceManager(REFUSED, answer);
    await expectStart(stateDir, 'launch-failed', manager.executor);
    expect(manager.calls).toHaveLength(2);
    await expectLeftToBeLost(stateDir);
    await expectOneMoreStart(stateDir);
  });

  it('a refusal after the own service began keeps its folder', async () => {
    const stateDir = stateDirOf();
    const manager = makeServiceManager(REFUSED, () => shown('active', descriptionIn(manager.calls[0]?.argv)));
    await expectStart(stateDir, 'launch-failed', manager.executor);
    expect(manager.calls).toHaveLength(2);
    await expectServiceCompletes(stateDir);
    await expectOneMoreStart(stateDir);
  });

  it.each(['active', 'activating'])('refuses a second proof while one is %s', async (state) => {
    const stateDir = stateDirOf();
    await expectStart(stateDir, 'started');
    const first = contentOf(join(stateDir, 'mutation-proofs'));
    const manager = makeServiceManager(REFUSED, shown(state, `fleet-mutation-proof:${JOB_ID}`));
    await expectStart(stateDir, 'busy', manager.executor, { jobId: OTHER_JOB_ID });
    expect(contentOf(join(stateDir, 'mutation-proofs'))).toEqual(first);
    await expectStatus(stateDir, EARLY, 'not-found', 1, OTHER_JOB_ID);
    await expectOneMoreStart(stateDir);
  });

  it.skipIf(process.getuid?.() === 0)('answers busy when its own folder cannot be removed', async () => {
    const stateDir = stateDirOf();
    const folder = jobFolderOf(stateDir);
    const manager = makeServiceManager(REFUSED, () => {
      // Without the right to write, no entry of the folder can be removed.
      chmodSync(folder, 0o500);
      return shown('active', `fleet-mutation-proof:${OTHER_JOB_ID}`);
    });
    await expectStart(stateDir, 'busy', manager.executor);
    chmodSync(folder, 0o700);
    await expectLeftToBeLost(stateDir);
    await expectOneMoreStart(stateDir);
  });

  it('two starts at once leave one job', async () => {
    const stateDir = stateDirOf();
    const { executor } = makeServiceManager();
    const argv = [...startFlags(), '--', 'yarn', 'test'];
    const answers = (await Promise.all([JOB_ID, OTHER_JOB_ID].map((jobId) =>
      call(argv, stateDir, { executor, env: BUS, newJobId: () => jobId }, installationOf())))).map(({ io }) => answerOf(io));
    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(['busy', 'started']);
    expect(readdirSync(join(stateDir, 'mutation-proofs'))).toEqual([answers.find(({ outcome }) => outcome === 'started')?.['jobId']]);
    await expectOneMoreStart(stateDir);
  });

  it('a folder that cannot take its request starts no service', async () => {
    const stateDir = stateDirOf();
    // The clock is read once, after the job folder is made: a folder in the place of the request makes its write fail.
    const now = (): number => {
      mkdirSync(join(jobFolderOf(stateDir), 'request.json'));
      return NOW;
    };
    const manager = makeServiceManager();
    await expectStart(stateDir, 'state-unwritable', manager.executor, { seams: { now } });
    expect(manager.calls).toEqual([]);
    for (const at of [EARLY, LATE]) await expectStatus(stateDir, at, 'state-unreadable', 1);
    await expectOneMoreStart(stateDir);
  });

  it('a start that ended before the launch leaves a job that becomes lost', async () => {
    const stateDir = stateDirOf();
    const seen: string[][] = [];
    await expectStart(stateDir, 'launch-failed', {
      run: async () => {
        seen.push(listFiles(jobFolderOf(stateDir)));
        throw new Error('the host said something private');
      },
    });
    expect(seen).toEqual([['request.json']]);
    await expectLeftToBeLost(stateDir);
    await expectOneMoreStart(stateDir);
  });

  it('never reuses a job folder', async () => {
    const { executor, calls } = makeServiceManager();
    const stateDir = stateDirOf();
    mkdirSync(jobFolderOf(stateDir), { recursive: true });
    writeFileSync(join(jobFolderOf(stateDir), 'keep.txt'), 'keep');
    await expectStart(stateDir, 'state-unwritable', executor, { named: false });
    expect(contentOf(jobFolderOf(stateDir))).toEqual([['keep.txt', 'keep']]);

    const linkedDir = stateDirOf();
    const other = join(linkedDir, 'other');
    mkdirSync(other);
    symlinkSync(other, join(linkedDir, 'mutation-proofs'));
    await expectStart(linkedDir, 'state-unwritable', executor, { named: false });
    expect(readdirSync(other)).toEqual([]);
    expect(calls).toEqual([]);
  });

  /** The seven names a service gets, each with a value that stands nowhere else. */
  const NAMED_ENV = {
    PATH: 'PATH_VALUE', HOME: 'HOME_VALUE', LANG: 'LANG_VALUE', SSH_AUTH_SOCK: 'SSH_VALUE', XDG_RUNTIME_DIR: 'XDG_VALUE',
    DBUS_SESSION_BUS_ADDRESS: 'DBUS_VALUE', FLEET_INSTALLATION_FILE: 'INSTALLATION_VALUE',
  };

  it('gives both programs the named environment and no other', async () => {
    const both = makeServiceManager(REFUSED, INACTIVE);
    await expectStart(stateDirOf(), 'launch-failed', both.executor, { seams: { env: { ...NAMED_ENV, SOME_API_TOKEN: 'TOKEN_VALUE' } } });
    expect(both.calls.map(({ env }) => env)).toEqual([NAMED_ENV, NAMED_ENV]);

    const stateDir = stateDirOf();
    const set = Object.fromEntries(Object.entries(NAMED_ENV).filter(([name]) => name !== 'LANG' && name !== 'SSH_AUTH_SOCK'));
    const fewer = makeServiceManager(REFUSED, INACTIVE);
    await expectStart(stateDir, 'launch-failed', fewer.executor, { seams: { env: { ...set, LANG: '' } } });
    expect(fewer.calls.map(({ env }) => env)).toEqual([set, set]);
    expect(fewer.calls[0]?.argv).toEqual(launchArgv(stateDir, 6100, Object.keys(set)));
  });

  it('puts no environment value into an argument', async () => {
    const stateDir = stateDirOf();
    const manager = makeServiceManager(REFUSED, INACTIVE);
    // `expectStart` compares the whole of stdout and stderr, and the two lists below are the whole of both arguments.
    await expectStart(stateDir, 'launch-failed', manager.executor, {
      runtime: installationOf({ transport: 'ssh', sshAlias: 'ALIAS_VALUE' }),
      argv: [...startFlags(), '--', 'COMMAND_VALUE', 'TOKEN_VALUE'],
      seams: { env: { ...NAMED_ENV, SOME_API_TOKEN: 'TOKEN_VALUE' } },
    });
    expect(manager.calls.map(({ argv }) => argv)).toEqual([
      launchArgv(stateDir, 6100, Object.keys(NAMED_ENV)),
      ['systemctl', '--user', 'show', '-p', 'ActiveState', '-p', 'Description', 'fleet-mutation-proof.service'],
    ]);
    // The alias and the command did reach the request.
    expect(JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8'))).toMatchObject({
      host: { sshAlias: 'ALIAS_VALUE' }, testCommand: ['COMMAND_VALUE', 'TOKEN_VALUE'],
    });
  });

  it('finds the service manager through the real executor', async () => {
    const stateDir = stateDirOf();
    const binDir = join(stateDir, 'bin');
    mkdirSync(binDir);
    const standIns = { 'systemd-run': 'exit 1', systemctl: "printf 'ActiveState=active\\nDescription=fleet-mutation-proof:someone-else\\n'" };
    for (const [name, end] of Object.entries(standIns)) {
      const report = `env | sed -n 's/=.*//p' > "$0.names"\nprintf '%s %s' "$XDG_RUNTIME_DIR" "$DBUS_SESSION_BUS_ADDRESS" > "$0.bus"`;
      writeFileSync(join(binDir, name), `#!/bin/sh\n${report}\n${end}\n`, { mode: 0o700 });
    }
    // The stand-ins come first for this process too, so even a broken build never reaches the real programs.
    const stubs = { ...NAMED_ENV, PATH: `${binDir}:${process.env['PATH'] ?? ''}`, SOME_API_TOKEN: 'TOKEN_VALUE' };
    for (const [name, value] of Object.entries(stubs)) vi.stubEnv(name, value);
    await expectStart(stateDir, 'busy', undefined, { seams: { executor: undefined, env: undefined } });
    for (const name of Object.keys(standIns)) {
      expect(readFileSync(join(binDir, `${name}.bus`), 'utf8')).toBe('XDG_VALUE DBUS_VALUE');
      const names = readFileSync(join(binDir, `${name}.names`), 'utf8').split('\n');
      expect(names).toEqual(expect.arrayContaining(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']));
      expect(names).not.toContain('SOME_API_TOKEN');
    }
  });

  it('bounds the launch and the question after it', async () => {
    const { executor, calls } = makeServiceManager(REFUSED, INACTIVE);
    await expectStart(stateDirOf(), 'launch-failed', executor);
    expect(calls.map(({ timeoutMs }) => timeoutMs)).toEqual([30_000, 10_000]);
    expect(calls[1]?.maxBufferBytes).toBe(65_536);
  });

  it('starts nothing without a service manager address', async () => {
    for (const env of [{ PATH: '/usr/bin' }, { PATH: '/usr/bin', XDG_RUNTIME_DIR: '' }]) {
      const stateDir = stateDirOf();
      const { executor, calls } = makeServiceManager();
      await expectStart(stateDir, 'launch-failed', executor, { seams: { env }, named: false });
      expect(calls).toEqual([]);
      expect(readdirSync(stateDir)).toEqual([]);
    }
  });

  it.each<[string, string, Pick<FleetCliRuntime, 'installation'>, string?]>([
    ['no installation', 'unknown-host', {}],
    ['an installation without hosts', 'unknown-host', hostsOf(undefined)],
    ['no host at all', 'unknown-host', hostsOf({})],
    ['another host only', 'unknown-host', installationOf(), 'other'],
    ['constructor', 'unknown-host', installationOf(), 'constructor'],
    ['toString', 'unknown-host', installationOf(), 'toString'],
    ['no runner', 'host-not-usable', installationOf({ runner: undefined })],
    ['no gate slot', 'host-not-usable', installationOf({ runner: { kind: 'opencode', port: 1 } })],
    ['a relative slot path', 'host-not-usable', installationOf({}, { path: 'relative', slots: 1 })],
    ['no slots', 'host-not-usable', installationOf({}, { path: SLOT_PATH, slots: 0 })],
    ['65 slots', 'host-not-usable', installationOf({}, { path: SLOT_PATH, slots: 65 })],
    ['ssh without an alias', 'host-not-usable', installationOf({ transport: 'ssh' })],
  ])('refuses a host that is unknown or has no gate slot: %s', async (_name, outcome, runtime, hostName = 'lane') => {
    const stateDir = stateDirOf();
    const { executor, calls } = makeServiceManager();
    const argv = [...startFlags(WORKTREE, BASE_COMMIT, hostName), '--', 'yarn', 'test'];
    await expectStart(stateDir, outcome, executor, { runtime, argv, named: false });
    expect(readdirSync(stateDir)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('gives the whole text after the separator to the test command', async () => {
    const stateDir = stateDirOf();
    const testCommand = ['yarn', 'test', '--base', 'x', '--', '--state-dir', '/other'];
    await expectStart(stateDir, 'started', undefined, { argv: [...startFlags(), '--', ...testCommand] });
    expect(JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8'))).toMatchObject({ testCommand });
  });

  it.each<[string, Record<string, unknown>, unknown, string | null]>([
    ['a local host', {}, { path: SLOT_PATH, slots: 8 }, null],
    ['an ssh host', { transport: 'ssh', sshAlias: 'my-alias' }, { path: SLOT_PATH, slots: 8 }, 'my-alias'],
    ['an ssh host with an alias of the role', { transport: 'ssh', sshAlias: 'my-alias', roleAliases: { 'lane-runner': 'lane-alias' } }, { path: SLOT_PATH, slots: 8 }, 'lane-alias'],
    ['a slot with a cache', {}, { path: SLOT_PATH, slots: 2, cacheRoot: '/cache' }, null],
  ])('writes a request that run accepts: %s', async (_name, host, slot, sshAlias) => {
    const stateDir = stateDirOf();
    await expectStart(stateDir, 'started', undefined, { runtime: installationOf(host, slot) });
    const gateSlot = { ...(slot as Record<string, unknown>) };
    delete gateSlot['cacheRoot'];
    const request = JSON.parse(readFileSync(join(jobFolderOf(stateDir), 'request.json'), 'utf8')) as unknown;
    expect(request).toEqual(requestObject({ host: { transport: sshAlias === null ? 'local' : 'ssh', sshAlias }, gateSlot }));
    const { io, ports } = await runOf(stateDir, EARLY);
    expect(answerOf(io)).toMatchObject({ outcome: 'completed', jobId: JOB_ID, verdict: 'proves' });
    expect(ports).toEqual([{ executor: expect.any(sshAlias === null ? LocalExecutor : SshExecutor) as unknown, gateSlot, workSeconds: 1500 }]);
    expect((ports[0]?.executor as Partial<SshExecutor>).sshHost).toBe(sshAlias ?? undefined);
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
