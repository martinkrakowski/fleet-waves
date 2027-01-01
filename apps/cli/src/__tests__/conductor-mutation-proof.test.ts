/**
 * `fleet-v2 conductor mutation-proof run|status`: the exit-code contract of the
 * two verbs, the one JSON answer each of them prints, the files of the job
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
import { LocalExecutor, SshExecutor } from '@fleet/work-execution';
import { afterEach, describe, expect, it } from 'vitest';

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
): Promise<{ code: number; io: Capture }> {
  const io = capture();
  const code = await mutationProofCommand(
    argv, io.io, stateDir === undefined ? {} : { stateDir }, { now: () => NOW, ...seams },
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
  it('offers run and status only, and says that no command creates a job yet', () => {
    const entry = CONDUCTOR_SUBCOMMANDS.find(({ name }) => name === 'mutation-proof');
    expect(entry?.usage.map((line) => line.split(' ')[3])).toEqual(['run', 'status']);
    expect(entry?.help).toMatch(/No\s+command creates a job yet/);
  });

  it('refuses wrong flags and values and writes nothing', async () => {
    const stateDir = stateDirOf();
    const badArgvs: readonly (readonly string[])[] = [
      [], ['run'], ['run', '--job'], ['run', '--job', 'not-a-uuid'], ['run', '--job', JOB_ID, '--extra'],
      ['run', '--job', JOB_ID, '--job', JOB_ID], ['status'], ['status', '--job', '0000000A-0000-4000-8000-000000000000'],
      ['status', '--job', JOB_ID, 'extra'], ['unknown-verb'],
      ['start', '--worktree', WORKTREE, '--base', BASE_COMMIT, '--host-name', 'lane', '--', 'yarn', 'test'],
    ];
    for (const argv of badArgvs) {
      const { code, io } = await call(argv, stateDir);
      expect(code, `argv ${JSON.stringify(argv)}`).toBe(2);
      expect(io.out).toEqual([]);
      expect(io.err.join('')).toContain('conductor mutation-proof');
    }
    for (const verb of ['run', 'status']) {
      const { code, io } = await call([verb, '--job', JOB_ID], undefined);
      expect(code, verb).toBe(2);
      expect(io.out).toEqual([]);
    }
    expect(existsSync(join(stateDir, 'mutation-proofs'))).toBe(false);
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
