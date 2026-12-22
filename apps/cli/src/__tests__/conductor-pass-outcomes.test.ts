// Conductor pass-outcome tests — F281c1.
/**
 * Every `conductor run --live` pass outcome, ok or failed, lands in the bounded
 * ring `<stateDir>/conductor-pass-outcomes.json`. A failed record never changes
 * the exit code or stdout, the store fails closed on anything it cannot read,
 * and a read-only store never writes.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import { resolveConductorPolicy, type FleetInstallation, type ForgeSectionV2 } from '@fleet/installation';
import type { RunConductorPassRequest, RunConductorPassResult } from '@fleet/work-execution';
import { ConductorPassTraceAdapter } from '@fleet/work-execution';
import type { ConductorPassTracePort } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import type { ConductorCliOptions } from '../conductor.js';
import {
  CONDUCTOR_PASS_OUTCOMES_RING_LENGTH,
  ConductorPassOutcomeStore,
  readPassOutcomeRing,
  sanitizeOutcomeReasonCode,
  type ConductorPassOutcomeInput,
} from '../conductor-pass-outcomes.js';
import type { ConductorDriver } from '../conductor-wiring.js';
import type { RunnerTunnelPort } from '../runner-tunnel.js';

const NOW = '2026-10-27T10:00:00.000Z';
const FORGE_NONE: ForgeSectionV2 = { mode: 'none' };
const FILE = 'conductor-pass-outcomes.json';

function makeInstallation(): FleetInstallation {
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-f281c1-worktrees',
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    forge: FORGE_NONE,
    policy: { conductor: { enabled: true } },
  };
}

function throwingRunSubprocess(): never {
  throw new Error('the conductor must never dispatch a subprocess');
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'fleet-v2-conductor-pass-outcomes-'));
}

function runtimeOf(stateDir: string): FleetCliRuntime {
  return createFleetCliRuntime({
    stateDir,
    installation: makeInstallation(),
    runSubprocess: throwingRunSubprocess,
    env: {},
  });
}

interface CapturedIo extends CliIo {
  readonly outLines: string[];
  readonly errLines: string[];
}

function captureIo(): CapturedIo {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    stdout: (text: string) => {
      outLines.push(text);
    },
    stderr: (text: string) => {
      errLines.push(text);
    },
  };
}

function completedPass(halted = false): RunConductorPassResult {
  return { outcome: 'completed', halted, progressed: false, runs: [], attention: [] };
}

function refusedPass(reason: 'invalid-request' | 'driver-lease-held'): RunConductorPassResult {
  return { outcome: 'refused', reason };
}

interface FakeLiveOptions {
  readonly enabled?: boolean;
  readonly passes?: readonly RunConductorPassResult[];
  readonly throwOnPass?: string;
  readonly passOutcomes?: Pick<ConductorPassOutcomeStore, 'append'> | null;
  readonly passTrace?: Pick<ConductorPassTracePort, 'append'>;
  readonly throwOnRelease?: string;
  readonly releaseFailed?: boolean;
}

/** A live-shaped driver with scripted passes; `passOutcomes: null` omits the store seam. */
function fakeLive(dir: string, options: FakeLiveOptions = {}): ConductorDriver {
  const passes = options.passes ?? [];
  let calls = 0;
  const outcomes =
    options.passOutcomes === null ? {} : { passOutcomes: options.passOutcomes ?? new ConductorPassOutcomeStore({ stateDir: dir }) };
  return {
    pass: {
      runPass: async (_request: RunConductorPassRequest) => {
        calls += 1;
        if (options.throwOnPass !== undefined) {
          throw new Error(options.throwOnPass);
        }
        const scripted = passes[calls - 1];
        if (scripted === undefined) {
          throw new Error('no scripted pass left');
        }
        return scripted;
      },
      releaseLeases: async () => {
        if (options.throwOnRelease !== undefined) {
          throw new Error(options.throwOnRelease);
        }
        return { released: 0, releaseFailed: options.releaseFailed ?? false };
      },
    },
    start: null,
    policy: resolveConductorPolicy(options.enabled === false ? undefined : { conductor: { enabled: true } }),
    runPolicyRevision: 'policy:conductor@0123456789ab',
    ...(options.passTrace === undefined ? {} : { passTrace: options.passTrace }),
    ...outcomes,
  };
}

interface RunResult {
  readonly code: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

async function runConductor(
  runtime: FleetCliRuntime,
  args: readonly string[],
  cliOptions: Omit<ConductorCliOptions, 'now'> = {},
): Promise<RunResult> {
  const io = captureIo();
  const code = await runCli(
    ['conductor', ...args],
    io,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { now: () => NOW, ...cliOptions },
  );
  return { code, stdout: io.outLines, stderr: io.errLines };
}

/** Every file and directory under `root` with its bytes; a byte-identical tree compares equal. */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const key = relative(root, full);
      if (entry.isDirectory()) {
        out[key + '/'] = '<dir>';
        walk(full);
      } else {
        out[key] = readFileSync(full).toString('base64');
      }
    }
  };
  walk(root);
  return out;
}

function validInput(overrides: Partial<ConductorPassOutcomeInput> = {}): ConductorPassOutcomeInput {
  return { passId: 'pass-test-1', atIso: NOW, outcome: 'ok', reasonCode: 'completed', ...overrides };
}

function validRecord(passId = 'pass-stored-1'): Record<string, unknown> {
  return { schemaVersion: 1, passId, atIso: NOW, outcome: 'failed', reasonCode: 'driver-lease-held' };
}

function readOutcomesFile(dir: string): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as Array<Record<string, unknown>>;
}

describe('ConductorPassOutcomeStore (F281c1)', () => {
  it('round-trips appended outcomes oldest first and rotates the ring at 64 entries', async () => {
    const dir = tempDir();
    const store = new ConductorPassOutcomeStore({ stateDir: dir });
    expect(await store.append(validInput({ passId: 'pass-a' }))).toEqual({ outcome: 'recorded', passId: 'pass-a' });
    expect(await store.append(validInput({ passId: 'pass-b', outcome: 'failed', reasonCode: 'halted' }))).toEqual({
      outcome: 'recorded',
      passId: 'pass-b',
    });
    const listed = await store.list();
    expect(listed).toEqual({
      outcome: 'listed',
      outcomes: [
        { schemaVersion: 1, passId: 'pass-a', atIso: NOW, outcome: 'ok', reasonCode: 'completed' },
        { schemaVersion: 1, passId: 'pass-b', atIso: NOW, outcome: 'failed', reasonCode: 'halted' },
      ],
    });

    // Seed a full ring in one write (r0..r63), so rotation needs a single append, not 65 locked writes.
    writeFileSync(
      join(dir, FILE),
      JSON.stringify(Array.from({ length: CONDUCTOR_PASS_OUTCOMES_RING_LENGTH }, (_, index) => validRecord(`pass-r${index}`))),
    );
    await store.append(validInput({ passId: `pass-r${CONDUCTOR_PASS_OUTCOMES_RING_LENGTH}` }));
    const rotated = await store.list();
    if (rotated.outcome !== 'listed') {
      throw new Error('expected a listed ring');
    }
    expect(rotated.outcomes).toHaveLength(CONDUCTOR_PASS_OUTCOMES_RING_LENGTH);
    expect(rotated.outcomes[0]?.passId).toBe('pass-r1');
    expect(rotated.outcomes[rotated.outcomes.length - 1]?.passId).toBe(`pass-r${CONDUCTOR_PASS_OUTCOMES_RING_LENGTH}`);
  });

  it('list returns empty array when file does not exist', async () => {
    const dir = tempDir();
    expect(await new ConductorPassOutcomeStore({ stateDir: dir }).list()).toEqual({ outcome: 'listed', outcomes: [] });
  });

  it('readOnly append refuses and leaves temp directory byte-identical', async () => {
    const dir = tempDir();
    await new ConductorPassOutcomeStore({ stateDir: dir }).append(validInput());
    const before = treeOf(dir);
    const readOnly = new ConductorPassOutcomeStore({ stateDir: dir, readOnly: true });
    expect(await readOnly.append(validInput({ passId: 'pass-ro' }))).toEqual({
      outcome: 'not-recorded',
      reason: 'read-only',
    });
    expect(treeOf(dir)).toEqual(before);
  });

  it('readOnly list on valid and corrupt files leaves the temp directory byte-identical', async () => {
    const valid = tempDir();
    await new ConductorPassOutcomeStore({ stateDir: valid }).append(validInput());
    const validBefore = treeOf(valid);
    const validList = await new ConductorPassOutcomeStore({ stateDir: valid, readOnly: true }).list();
    expect(validList.outcome).toBe('listed');
    expect(treeOf(valid)).toEqual(validBefore);

    const corrupt = tempDir();
    writeFileSync(join(corrupt, FILE), 'not json{');
    const corruptBefore = treeOf(corrupt);
    expect(await new ConductorPassOutcomeStore({ stateDir: corrupt, readOnly: true }).list()).toEqual({
      outcome: 'unreadable',
      reason: 'store-unreadable',
    });
    expect(treeOf(corrupt)).toEqual(corruptBefore);
  });

  it('append refuses malformed outcome records without writing', async () => {
    const dir = tempDir();
    const store = new ConductorPassOutcomeStore({ stateDir: dir });
    const bad: unknown[] = [
      validInput({ passId: 'bad id with spaces' }),
      validInput({ passId: '' }),
      validInput({ atIso: '2026-10-27T10:00:00' }),
      validInput({ atIso: '2026-02-31T10:00:00Z' }),
      validInput({ outcome: 'unknown' as 'ok' }),
      validInput({ reasonCode: 'Bad Code' }),
      validInput({ reasonCode: 'x'.repeat(65) }),
      null,
    ];
    for (const input of bad) {
      expect(await store.append(input as ConductorPassOutcomeInput)).toEqual({
        outcome: 'not-recorded',
        reason: 'invalid-outcome',
      });
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('corrupt, non-array, oversized, and unreadable files fail closed without modifying bytes', async () => {
    const cases: Array<{ readonly name: string; readonly setup: (dir: string) => void }> = [
      { name: 'corrupt JSON', setup: (dir) => writeFileSync(join(dir, FILE), 'not json{') },
      { name: 'non-array JSON', setup: (dir) => writeFileSync(join(dir, FILE), '{"a":1}') },
      {
        name: 'oversized file',
        setup: (dir) => writeFileSync(join(dir, FILE), `["${'a'.repeat(70_000)}"]`),
      },
      { name: 'directory at the target path', setup: (dir) => mkdirSync(join(dir, FILE)) },
    ];
    for (const testCase of cases) {
      const dir = tempDir();
      testCase.setup(dir);
      const before = treeOf(dir);
      const store = new ConductorPassOutcomeStore({ stateDir: dir });
      expect(await store.list(), testCase.name).toEqual({ outcome: 'unreadable', reason: 'store-unreadable' });
      expect(await store.append(validInput()), testCase.name).toEqual({
        outcome: 'not-recorded',
        reason: 'store-unreadable',
      });
      expect(treeOf(dir), testCase.name).toEqual(before);
    }
  });

  it('a ring file holding more than the ring length fails closed without modifying bytes', async () => {
    const dir = tempDir();
    const records = Array.from({ length: CONDUCTOR_PASS_OUTCOMES_RING_LENGTH + 1 }, (_, index) =>
      validRecord(`pass-${index}`),
    );
    writeFileSync(join(dir, FILE), JSON.stringify(records));
    const before = treeOf(dir);
    const store = new ConductorPassOutcomeStore({ stateDir: dir });
    expect(await store.list()).toEqual({ outcome: 'unreadable', reason: 'store-unreadable' });
    expect(await store.append(validInput())).toEqual({ outcome: 'not-recorded', reason: 'store-unreadable' });
    expect(treeOf(dir)).toEqual(before);
  });

  it('unknown schemaVersion fails closed without overwriting', async () => {
    for (const version of [2, '1']) {
      const dir = tempDir();
      writeFileSync(join(dir, FILE), JSON.stringify([{ ...validRecord(), schemaVersion: version }]));
      const before = treeOf(dir);
      const store = new ConductorPassOutcomeStore({ stateDir: dir });
      expect(await store.list()).toEqual({ outcome: 'unreadable', reason: 'unknown-schema-version' });
      expect(await store.append(validInput())).toEqual({
        outcome: 'not-recorded',
        reason: 'unknown-schema-version',
      });
      expect(treeOf(dir)).toEqual(before);
    }
  });

  it('hostile record inputs (null, throwing getter, Proxy, sparse array) are refused without running getters', () => {
    let getterRan = false;
    const getterRecord = {
      schemaVersion: 1,
      get passId(): string {
        getterRan = true;
        throw new Error('getter must not run');
      },
    };
    const proxied = new Proxy(validRecord(), {
      getPrototypeOf: () => {
        throw new Error('trap must not run');
      },
      get: () => {
        throw new Error('trap must not run');
      },
    });
    const sparse: unknown[] = [];
    sparse.length = 1;

    expect(readPassOutcomeRing([null])).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(readPassOutcomeRing([5])).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(readPassOutcomeRing([getterRecord])).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(readPassOutcomeRing([proxied])).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(readPassOutcomeRing(sparse)).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(readPassOutcomeRing(new Proxy([], {}))).toEqual({ ok: false, reason: 'store-unreadable' });
    expect(types.isProxy(proxied)).toBe(true);
    expect(getterRan).toBe(false);
    expect(readPassOutcomeRing([validRecord()])).toMatchObject({ ok: true });
  });

  it('a hostile append input is refused as invalid without throwing', async () => {
    const dir = tempDir();
    let getterRan = false;
    const hostile = {
      get passId(): string {
        getterRan = true;
        throw new Error('getter must not run');
      },
    };
    expect(await new ConductorPassOutcomeStore({ stateDir: dir }).append(hostile as ConductorPassOutcomeInput)).toEqual({
      outcome: 'not-recorded',
      reason: 'invalid-outcome',
    });
    expect(getterRan).toBe(false);
  });

  it('a Proxy append input is refused before any trap runs and no value is accepted from one', async () => {
    const dir = tempDir();
    let trapRan = false;
    const proxied = new Proxy(
      { passId: 'pass-x', atIso: NOW, outcome: 'ok', reasonCode: 'completed' },
      {
        get() {
          trapRan = true;
          return 'pass-x';
        },
      },
    );
    expect(types.isProxy(proxied)).toBe(true);
    expect(
      await new ConductorPassOutcomeStore({ stateDir: dir }).append(proxied as unknown as ConductorPassOutcomeInput),
    ).toEqual({ outcome: 'not-recorded', reason: 'invalid-outcome' });
    expect(trapRan).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('lock timeout or write failure returns write-failed and does not throw', async () => {
    const locked = tempDir();
    writeFileSync(join(locked, `${FILE}.lock`), 'held-by-another-process');
    expect(
      await new ConductorPassOutcomeStore({ stateDir: locked, lockTimeoutMs: 50 }).append(validInput()),
    ).toEqual({ outcome: 'not-recorded', reason: 'write-failed' });

    const dir = tempDir();
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'a file where a state directory should be');
    expect(await new ConductorPassOutcomeStore({ stateDir: blocker }).append(validInput())).toEqual({
      outcome: 'not-recorded',
      reason: 'write-failed',
    });
  });

  it('a state directory without write permission returns write-failed and leaves the bytes alone', async () => {
    const dir = tempDir();
    chmodSync(dir, 0o500);
    try {
      const before = treeOf(dir);
      expect(await new ConductorPassOutcomeStore({ stateDir: dir }).append(validInput())).toEqual({
        outcome: 'not-recorded',
        reason: 'write-failed',
      });
      expect(treeOf(dir)).toEqual(before);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('refuses an unsafe or colliding fileName', () => {
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: '..' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'a/b.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'conductor-passes.json' })).toThrow();
    // Every existing store file name is refused, including ones outside the
    // original denylist subset (F281c1 fix round 1, item 1).
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'cutover-retirement-ledger.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'journal.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'attempts.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'orchestrator-requests.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'conductor-pass-metrics.prom' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'credit-floor-unusable.json' })).toThrow();
    expect(() => new ConductorPassOutcomeStore({ stateDir: '/tmp', fileName: 'custom-outcomes.json' })).not.toThrow();
  });

  it('sanitizeOutcomeReasonCode bounds untrusted refusal reasons', () => {
    expect(sanitizeOutcomeReasonCode('driver-lease-held')).toBe('driver-lease-held');
    expect(sanitizeOutcomeReasonCode('halted')).toBe('halted');
    for (const raw of [null, undefined, 42, 'Completed', ' halted', 'has space', 'x'.repeat(65), '', '../etc']) {
      expect(sanitizeOutcomeReasonCode(raw)).toBe('pass-refused');
    }
  });
});

describe('conductor run --live pass outcomes (F281c1)', () => {
  it('records ok/completed for a completed pass through the real live driver', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], { stateDir: dir });
    expect(result.code).toBe(0);
    expect(result.stderr.join('\n')).not.toContain('pass outcome not recorded');
    expect(readOutcomesFile(dir)).toEqual([
      { schemaVersion: 1, passId: expect.stringMatching(/^pass-/), atIso: NOW, outcome: 'ok', reasonCode: 'completed' },
    ]);
  });

  it('records ok/halted for a halted completed pass', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { passes: [completedPass(true)] }),
    });
    expect(result.code).toBe(0);
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'ok', reasonCode: 'halted' }]);
  });

  it('records a usage error only when --live was given and --state-dir is known', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--bogus'], { stateDir: dir });
    expect(result.code).toBe(2);
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'failed', reasonCode: 'usage-error' }]);

    const mistyped = tempDir();
    const typo = await runConductor(runtimeOf(mistyped), ['run', '--liv', '--once'], { stateDir: mistyped });
    expect(typo.code).toBe(2);
    expect(readdirSync(mistyped)).toEqual([]);
  });

  it('records conductor-disabled and exits 1', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { enabled: false }),
    });
    expect(result.code).toBe(1);
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'failed', reasonCode: 'conductor-disabled' }]);
  });

  it('records runner-tunnel-failed and exits 1 before any pass', async () => {
    const dir = tempDir();
    const tunnel: RunnerTunnelPort = {
      ensureTunnel: async () => 'failed',
      stop: async () => undefined,
      release: async () => undefined,
    };
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], { stateDir: dir, tunnel });
    expect(result.code).toBe(1);
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'failed', reasonCode: 'runner-tunnel-failed' }]);
  });

  it('records a refused pass as failed with its sanitized reason', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { passes: [refusedPass('driver-lease-held')] }),
    });
    expect(result.code).toBe(1);
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'failed', reasonCode: 'driver-lease-held' }]);
  });

  it('records run-threw once for a thrown pass, rethrows, and exits 1', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { throwOnPass: 'boom' }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr.join('\n')).toContain('boom');
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'failed', reasonCode: 'run-threw' }]);
  });

  it('a throw after the ok outcome is recorded leaves exactly one outcome and still surfaces', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () =>
        fakeLive(dir, {
          passes: [completedPass()],
          throwOnRelease: 'post-record-boom',
        }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr.join('\n')).toContain('post-record-boom');
    expect(readOutcomesFile(dir)).toMatchObject([{ outcome: 'ok', reasonCode: 'completed' }]);
    expect(readOutcomesFile(dir)).toHaveLength(1);
  });

  it('a clean pass whose shutdown lease release failed exits non-zero, reported by the use case only', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { passes: [completedPass()], releaseFailed: true }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr.filter((line) => line.includes('lease release failed'))).toHaveLength(0);
  });

  it('a failed pass plus a failed lease release surfaces the original error', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { throwOnPass: 'pass-boom', throwOnRelease: 'release-boom', releaseFailed: true }),
    });
    expect(result.code).toBe(1);
    const err = result.stderr.join('\n');
    expect(err).toContain('pass-boom');
    expect(err).not.toContain('release-boom');
  });

  it('the 2026-12-11 pattern: pass traces may exist while failed passes are recorded as failed', async () => {
    const dir = tempDir();
    const trace = new ConductorPassTraceAdapter({
      stateDir: dir,
      limits: { maxActiveRuns: 1, passConcurrency: 1, dispatchStaggerMs: 20000 },
    });
    const controller = new AbortController();
    const result = await runConductor(runtimeOf(dir), ['run', '--live'], {
      stateDir: dir,
      buildDriver: () =>
        fakeLive(dir, {
          passes: [completedPass(), refusedPass('invalid-request')],
          passTrace: trace,
        }),
      stopSignal: controller.signal,
      sleep: async () => undefined,
    });
    expect(result.code).toBe(1);
    const outcomes = readOutcomesFile(dir);
    expect(outcomes.map((entry) => [entry.outcome, entry.reasonCode])).toEqual([
      ['ok', 'completed'],
      ['failed', 'invalid-request'],
    ]);
    const traces = JSON.parse(readFileSync(join(dir, 'conductor-passes.json'), 'utf8')) as unknown[];
    expect(traces).toHaveLength(1);
  });

  it('a dry-run writes no outcome file', async () => {
    const dir = tempDir();
    const result = await runConductor(runtimeOf(dir), ['run', '--dry-run', '--once'], { stateDir: dir });
    expect(result.code).toBe(0);
    expect(readdirSync(dir)).not.toContain(FILE);
  });

  it('a failed outcome write prints exactly one stderr line and changes neither exit code nor stdout', async () => {
    const dir = tempDir();
    const failing = { append: async () => ({ outcome: 'not-recorded' as const, reason: 'write-failed' as const }) };
    const withFailure = await runConductor(runtimeOf(dir), ['run', '--live', '--once'], {
      stateDir: dir,
      buildDriver: () => fakeLive(dir, { passes: [completedPass()], passOutcomes: failing }),
    });
    const withoutStore = await runConductor(runtimeOf(tempDir()), ['run', '--live', '--once'], {
      stateDir: tempDir(),
      buildDriver: () => fakeLive(dir, { passes: [completedPass()], passOutcomes: null }),
    });
    expect(withFailure.code).toBe(withoutStore.code);
    expect(withFailure.stdout).toEqual(withoutStore.stdout);
    expect(withFailure.stderr.filter((line) => line === 'conductor run: pass outcome not recorded (write-failed)\n')).toHaveLength(1);
  });

  it('an unwritable outcome store leaves every exit path with the same exit code and stdout as no store', async () => {
    const unwritable = tempDir();
    mkdirSync(join(unwritable, FILE));
    const clean = tempDir();

    const okWith = await runConductor(runtimeOf(unwritable), ['run', '--live', '--once'], {
      stateDir: unwritable,
      buildDriver: () => fakeLive(unwritable, { passes: [completedPass()] }),
    });
    const okWithout = await runConductor(runtimeOf(clean), ['run', '--live', '--once'], {
      stateDir: clean,
      buildDriver: () => fakeLive(clean, { passes: [completedPass()], passOutcomes: null }),
    });
    expect(okWith.code).toBe(okWithout.code);
    expect(okWith.stdout).toEqual(okWithout.stdout);
    expect(
      okWith.stderr.filter((line) => line === 'conductor run: pass outcome not recorded (store-unreadable)\n'),
    ).toHaveLength(1);

    const usageWith = await runConductor(runtimeOf(unwritable), ['run', '--live', '--bogus'], { stateDir: unwritable });
    const usageWithout = await runConductor(runtimeOf(clean), ['run', '--live', '--bogus']);
    expect(usageWith.code).toBe(usageWithout.code);
    expect(usageWith.stdout).toEqual(usageWithout.stdout);

    const threwWith = await runConductor(runtimeOf(unwritable), ['run', '--live', '--once'], {
      stateDir: unwritable,
      buildDriver: () => fakeLive(unwritable, { throwOnPass: 'boom' }),
    });
    const threwWithout = await runConductor(runtimeOf(clean), ['run', '--live', '--once'], {
      stateDir: clean,
      buildDriver: () => fakeLive(clean, { throwOnPass: 'boom', passOutcomes: null }),
    });
    expect(threwWith.code).toBe(threwWithout.code);
    expect(threwWith.stdout).toEqual(threwWithout.stdout);
  });
});
