import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ConductorHaltAdapter,
  DrainMarkerAdapter,
  KillallHaltMarkerAdapter,
  LifecycleOperationRepositoryAdapter,
} from '@fleet/work-execution';

import { lifecycleCommand, LIFECYCLE_HELP, type LifecycleCliOptions } from './lifecycle.js';
import { runCli, type CliIo } from '../index.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const AT = '2026-11-01T10:00:00.000Z';
const SECRET = 'reason-that-stays-private';
const FILES = ['drain-marker.json', 'lifecycle-operations.json', 'killall-halt.json', 'conductor-halt.json'];

describe('lifecycle command', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-lifecycle-cli-test-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function run(argv: readonly string[], options: LifecycleCliOptions = { stateDir }) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) };
    const code = await lifecycleCommand(argv, io, options);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  }

  async function writeStores(): Promise<void> {
    await new DrainMarkerAdapter({ stateDir }).set({
      scope: 'installation',
      operationId: ID,
      nowIso: AT,
      reason: SECRET,
    });
    await new LifecycleOperationRepositoryAdapter({ stateDir }).create({
      version: 1,
      operationId: ID,
      kind: 'drain',
      scope: 'installation',
      reason: SECRET,
      startedAtIso: AT,
      steps: [{ name: 'stop-intake', intentAtIso: AT }],
      status: 'started',
    });
    await new KillallHaltMarkerAdapter({ stateDir }).set({ halted: true, nowIso: AT });
    await new ConductorHaltAdapter({ stateDir }).set({ halted: true, nowIso: AT });
  }

  const snapshot = () =>
    readdirSync(stateDir, { recursive: true })
      .map(String)
      .sort()
      .map((name) => [name, readFileSync(join(stateDir, name), 'utf8')]);

  it('reads the files the writable stores wrote', async () => {
    await writeStores();
    const { code, stdout } = await run(['status']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      outcome: 'completed',
      exitCode: 0,
      drain: { state: 'draining', scope: 'installation', operationId: ID, writtenAtIso: AT },
      operations: [
        {
          scope: 'installation',
          operationId: ID,
          kind: 'drain',
          status: 'started',
          startedAtIso: AT,
          stepsWithoutResult: 1,
        },
      ],
      killallHalt: 'halted',
      conductorHalt: 'halted',
      unreadable: [],
    });
    expect(stdout).not.toContain(SECRET);
    expect(stdout).not.toContain(stateDir);
  });

  it('lifecycle status leaves a damaged state directory byte for byte as it was', async () => {
    for (const file of FILES) {
      writeFileSync(join(stateDir, file), `{damaged ${SECRET}`);
    }
    const before = snapshot();
    const { code, stdout } = await run(['status']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      outcome: 'unknown',
      drain: { state: 'unknown' },
      operations: null,
      killallHalt: 'unknown',
      conductorHalt: 'unknown',
      unreadable: ['drain', 'operations', 'killallHalt', 'conductorHalt'],
    });
    expect(stdout).not.toContain(SECRET);
    expect(snapshot()).toEqual(before);
  });

  const FIELDS = [
    ['drain-marker.json', 'drain', { state: 'unknown' }],
    ['lifecycle-operations.json', 'operations', null],
    ['killall-halt.json', 'killallHalt', 'unknown'],
    ['conductor-halt.json', 'conductorHalt', 'unknown'],
  ] as const;

  async function expectOnlyUnknown(field: string, value: unknown): Promise<void> {
    const { code, stdout } = await run(['status']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ outcome: 'unknown', [field]: value, unreadable: [field] });
  }

  it('reports a marker that is a dangling link as unknown, for each file', async () => {
    for (const [file, field, value] of FIELDS) {
      const path = join(stateDir, file);
      symlinkSync(join(stateDir, 'no-such-target'), path);
      await expectOnlyUnknown(field, value);
      rmSync(path);
    }
  });

  // The superuser reads any file, so the case cannot be set up for it.
  it.skipIf(process.getuid?.() === 0)('reports a file without read permission as unknown, for each file', async () => {
    await writeStores();
    for (const [file, field, value] of FIELDS) {
      const path = join(stateDir, file);
      chmodSync(path, 0o000);
      await expectOnlyUnknown(field, value);
      chmodSync(path, 0o600);
    }
  });

  it('writes nothing in a healthy state directory', async () => {
    await writeStores();
    const marks = () => [
      statSync(stateDir).mtimeMs,
      snapshot(),
      readdirSync(stateDir).sort().map((name) => statSync(join(stateDir, name)).mtimeMs),
    ];
    const before = marks();
    await expect(run(['status'])).resolves.toMatchObject({ code: 0 });
    expect(marks()).toEqual(before);
  });

  it('refuses a missing or unknown subcommand and extra arguments with exit 2', async () => {
    for (const argv of [[], ['drain'], ['status', 'now'], ['status', '--json'], ['--verbose'], ['drain', '--help']]) {
      await expect(run(argv)).resolves.toEqual({ code: 2, stdout: '', stderr: `${LIFECYCLE_HELP}\n` });
    }
  });

  it('prints the help with exit 0', async () => {
    for (const argv of [['--help'], ['-h'], ['status', '--help'], ['status', '-h']]) {
      await expect(run(argv, {})).resolves.toEqual({ code: 0, stdout: `${LIFECYCLE_HELP}\n`, stderr: '' });
    }
  });

  it('refuses without a state directory', async () => {
    for (const options of [{}, { stateDir: '  ' }]) {
      await expect(run(['status'], options)).resolves.toEqual({
        code: 2,
        stdout: '',
        stderr: 'lifecycle status requires a durable state directory\n',
      });
    }
  });

  it('refuses a state directory that is not an existing directory and creates nothing', async () => {
    const missing = join(stateDir, 'missing');
    const file = join(stateDir, 'a-file');
    writeFileSync(file, '');
    for (const path of [missing, file]) {
      await expect(run(['status'], { stateDir: path })).resolves.toEqual({
        code: 2,
        stdout: '',
        stderr: '--state-dir must name an existing directory\n',
      });
    }
    expect(existsSync(missing)).toBe(false);
  });

  it('is reached through the CLI with the global state directory', async () => {
    await writeStores();
    const stdout: string[] = [];
    const code = await runCli(['lifecycle', 'status', '--state-dir', stateDir], {
      stdout: (text) => stdout.push(text),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toMatchObject({ killallHalt: 'halted' });
  });
});
