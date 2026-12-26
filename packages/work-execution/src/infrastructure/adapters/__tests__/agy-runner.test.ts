import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  AbortWorktreeRunRequest,
  RunnerSessionRef,
  StartRunnerSessionRequest,
} from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import {
  AGY_MODEL_PATTERN,
  AGY_RUNNER_ENV_ALLOWLIST,
  AgyRunnerAdapter,
  type AgyRunnerAdapterOptions,
  agyRefusalDetail,
  agyRunArgv,
  buildAgyRunnerEnv,
  parseAgyRunResult,
} from '../AgyRunnerAdapter.adapter.js';
import {
  AgyWorktreeRunnerAdapter,
  type AgyCopyRunner,
} from '../AgyWorktreeRunnerAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { RunnerForAttemptAdapter } from '../RunnerForAttemptAdapter.adapter.js';

/**
 * Lane O14c2: the agy adapter runs on a fake `agy-run` script. The real agy is
 * never invoked and no other host is reached — the fake records the argv and
 * the environment it was handed and then behaves as `fake-mode` says.
 */

const createdDirs = new Set<string>();

afterAll(async () => {
  await Promise.all(
    [...createdDirs].map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

/** An executor that must never be reached while the models are refused. */
function zeroSpawnExecutor(): { port: CommandExecutorPort; spawns: string[] } {
  const spawns: string[] = [];
  const port: CommandExecutorPort = {
    async run(argv: readonly string[]) {
      spawns.push(argv.join(' '));
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  return { port, spawns };
}

const FAKE_AGY_RUN = `#!/bin/bash
# A fake agy-run: it is not the reviewed script and it runs no model. It records
# the argv it was handed and then answers as \`fake-mode\` in this directory says.
printf '%s\\n' "$0" "$@" > "__DIR__/args.log"
env | sort > "__DIR__/env.log"
case "$(cat "__DIR__/fake-mode")" in
  missing) echo "agy-run: agy is not on PATH" >&2; exit 1 ;;
  error) echo "agy-run: agy reported a model or agent error" >&2; exit 4 ;;
  empty) printf '{"conversation_id":"c1","status":"SUCCESS","response":""}'; exit 0 ;;
  nojson) echo "something went wrong"; exit 0 ;;
  busy) echo "agy-run: a lane is already running" >&2; exit 75 ;;
  hang) sleep 30; exit 0 ;;
  running) echo "agy-run: running in the worktree (pid 4242)"; exit 3 ;;
  abortfail) echo "agy-run: still running after the abort" >&2; exit 1 ;;
  quota) echo "quota exceeded 429" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  modelmiss) echo "AGY_ERROR: model not found" >&2; echo "agy-run: agy reported a model or agent error (its exit 3); see AGY_ERROR above" >&2; echo "agy-run: ended after 2 s with exit 4 (model gemini-3.1-pro, mode edit-only, HEAD before: deadbeef, out: /tmp/lane-out)" >&2; exit 4 ;;
  exit4plain) echo "agy-run: agy reported a model or agent error (its exit 3); see AGY_ERROR above" >&2; echo "agy-run: ended after 2 s with exit 4 (model gemini-3.1-pro, mode edit-only, HEAD before: deadbeef, out: /tmp/lane-out)" >&2; exit 4 ;;
  billing) echo "payment required: billing 402" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  exhausted) echo "resource-exhausted" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  secretline) echo "AGY_ERROR: $(cat "__DIR__/secret.txt")" >&2; echo "quota exceeded 429" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  bigstderr) yes nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn | head -n 1000 >&2; echo "quota exceeded 429" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  crlfctl) printf '\\033[31mquota exceeded 429\\001\\033[0m\\r\\n' >&2; printf 'agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)\\r\\n' >&2; exit 1 ;;
  emptybill) printf '{"conversation_id":"c1","status":"SUCCESS","response":""}'; echo "payment required: billing 402" >&2; exit 0 ;;
  nojsonbill) echo "not-json"; echo "payment required: billing 402" >&2; exit 0 ;;
  exhausted_us) echo "resource_exhausted" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  noroute) echo "404 No endpoints found for example-provider/example-model." >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  lateclass) for i in 1 2 3 4 5 6 7 8 9 10; do echo "AGY_ERROR: attempt $i nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn" >&2; done; echo "quota exceeded 429" >&2; echo "agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)" >&2; exit 1 ;;
  *) printf '{"conversation_id":"c-conv-1","status":"SUCCESS","response":"Changed a.ts","duration_seconds":1.0,"num_turns":1,"usage":{"total_tokens":6,"wall_seconds":1.5}}'; exit 0 ;;
esac
`;

interface FakeLane {
  readonly dir: string;
  readonly bin: string;
}

/** A throwaway directory holding the fake `agy-run` and its mode file. */
async function makeFakeLane(): Promise<FakeLane> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-agy-lane-'));
  createdDirs.add(dir);
  const bin = path.join(dir, 'agy-run');
  await fs.writeFile(bin, FAKE_AGY_RUN.split('__DIR__').join(dir), { mode: 0o755 });
  await fs.chmod(bin, 0o755);
  await fs.writeFile(path.join(dir, 'fake-mode'), 'success', 'utf8');
  return { dir, bin };
}

async function fakeMode(lane: FakeLane, mode: string): Promise<void> {
  await fs.writeFile(path.join(lane.dir, 'fake-mode'), mode, 'utf8');
}

/** The argv the fake was invoked with, as recorded (argv[0] first). */
async function recordedArgv(lane: FakeLane): Promise<string[]> {
  const raw = await fs.readFile(path.join(lane.dir, 'args.log'), 'utf8');
  return raw.split('\n').filter((line) => line !== '');
}

/** Whether the fake agy-run was invoked at all (its args log exists). */
async function wasInvoked(lane: FakeLane): Promise<boolean> {
  try {
    await fs.access(path.join(lane.dir, 'args.log'));
    return true;
  } catch {
    return false;
  }
}

/** The environment the fake was handed, as recorded (`NAME=value` per line). */
async function recordedEnv(lane: FakeLane): Promise<Record<string, string>> {
  const raw = await fs.readFile(path.join(lane.dir, 'env.log'), 'utf8');
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) env[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return env;
}

const requiredCapabilities = {
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
} as const;

function makeStartRequest(
  overrides: Partial<StartRunnerSessionRequest> = {},
): StartRunnerSessionRequest {
  return {
    attemptId: 'att-1',
    worktreePath: '/lanes/att-1',
    briefPackagePath: '.lane/brief.md',
    baseCommit: 'abc123',
    stepLimit: 40,
    timeLimitSeconds: 3600,
    requiredCapabilities,
    model: 'gemini-3.1-pro',
    ...overrides,
  };
}

function agyRecord(overrides: Partial<AttemptRunnerRecord> = {}): AttemptRunnerRecord {
  return {
    kind: 'agy',
    remotePort: null,
    host: null,
    agent: null,
    model: 'gemini-3.1-pro',
    variant: null,
    ...overrides,
  };
}

function makeAdapter(
  lane: FakeLane,
  options: {
    mode?: 'edit-only' | 'full';
    transport?: 'local' | 'ssh';
    resolveAttempt?: () => AttemptRecord | null;
  } = {},
): AgyRunnerAdapter {
  return new AgyRunnerAdapter({
    executor: new LocalExecutor(),
    agyRunBin: lane.bin,
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.resolveAttempt !== undefined
      ? { resolveAttempt: () => options.resolveAttempt?.() ?? null }
      : {}),
  });
}

// ---------------------------------------------------------------------------
// The pinned argv per mode
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter argv (both modes)', () => {
  it('runs an edit-only lane with the pinned argv and no prompt', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane, { mode: 'edit-only' });

    const result = await adapter.startSession(makeStartRequest());

    expect(result.outcome).toBe('started');
    expect(await recordedArgv(lane)).toEqual([
      lane.bin,
      '--dir',
      '/lanes/att-1',
      '--model',
      'gemini-3.1-pro',
      '--mode',
      'accept-edits',
      '--detach',
    ]);
  });

  it('runs a full lane with --isolation-declared and --sandbox alongside --mode full', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane, { mode: 'full' });

    const result = await adapter.startSession(makeStartRequest());

    expect(result.outcome).toBe('started');
    expect(await recordedArgv(lane)).toEqual([
      lane.bin,
      '--dir',
      '/lanes/att-1',
      '--model',
      'gemini-3.1-pro',
      '--mode',
      'full',
      '--isolation-declared',
      '--sandbox',
      '--detach',
    ]);
  });

  it('defaults to the conservative edit-only mode when a host declares none', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    await adapter.startSession(makeStartRequest());

    const argv = await recordedArgv(lane);
    expect(argv).toContain('accept-edits');
    expect(argv).not.toContain('--isolation-declared');
    expect(argv).not.toContain('--sandbox');
  });

  it('never puts prompt text on the command line and never passes the agent or a variant', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    const result = await adapter.startSession(
      makeStartRequest({
        briefPackagePath: '/lanes/att-1/.lane/brief.md',
        seatOverride: {
          model: 'gemini-3.8-flash',
          reason: 'operator override',
          setBy: 'owner',
          expiresAtIso: '2026-10-17T00:00:00.000Z',
        },
      }),
    );

    expect(result.outcome).toBe('started');
    expect(await recordedArgv(lane)).toEqual([
      lane.bin,
      '--dir',
      '/lanes/att-1',
      '--model',
      'gemini-3.8-flash',
      '--mode',
      'accept-edits',
      '--detach',
    ]);
  });

  it('refuses a seat that names an agent or a variant instead of running as another seat', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    const withAgent = await adapter.startSession(makeStartRequest({ agent: 'reviewer' }));
    expect(withAgent).toEqual({
      outcome: 'refused',
      reason: "agy has no agent flag; the seat's agent 'reviewer' cannot be honoured",
    });
    const withVariant = await adapter.startSession(makeStartRequest({ variant: 'high' }));
    expect(withVariant).toEqual({
      outcome: 'refused',
      reason: "agy has no variant flag; the seat's variant 'high' cannot be honoured",
    });
    await expect(fs.access(path.join(lane.dir, 'args.log'))).rejects.toThrow();
  });

  it.each(['default', ' default '])('starts a seat whose variant is %j as one with no variant', async (variant) => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    const result = await adapter.startSession(makeStartRequest({ variant }));

    expect(result).toMatchObject({ outcome: 'started', runner: { variant: null } });
    const argv = await recordedArgv(lane);
    expect(argv).not.toContain('--variant');
    expect(argv.map((word) => word.trim())).not.toContain('default');
  });

  it("refuses the agent 'lane' before agy-run is invoked", async () => {
    const lane = await makeFakeLane();

    const result = await makeAdapter(lane).startSession(makeStartRequest({ agent: 'lane' }));

    expect(result).toEqual({
      outcome: 'refused',
      reason: "agy has no agent flag; the seat's agent 'lane' cannot be honoured",
    });
    expect(await wasInvoked(lane)).toBe(false);
  });

  it('refuses a session with no model and a session whose isolation is unsatisfied', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane, {
      resolveAttempt: () => null,
    });

    const noModel = await adapter.startSession(
      makeStartRequest({ model: '', seatOverride: undefined, modelAssignment: undefined }),
    );
    expect(noModel).toEqual({
      outcome: 'refused',
      reason: 'No model specified for runner session',
    });

    const unmet = new AgyRunnerAdapter({
      executor: new LocalExecutor(),
      agyRunBin: lane.bin,
      capabilities: { filesystemScope: 'inherited-directory' },
    });
    expect(await unmet.startSession(makeStartRequest())).toEqual({
      outcome: 'refused',
      reason: 'Runner does not satisfy required isolation capabilities',
    });
    await expect(fs.access(path.join(lane.dir, 'args.log'))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The model is a value, never a flag
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter model validation', () => {
  it('refuses a model that would become a flag before anything is spawned', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    for (const model of ['--dangerously-skip-permissions', '-x', 'a b']) {
      expect(await adapter.startSession(makeStartRequest({ model }))).toEqual({
        outcome: 'refused',
        reason: `Refusing model '${model}': it must match ${AGY_MODEL_PATTERN.source} so it can never become a flag on agy's command line`,
      });
    }
    expect(spawns).toEqual([]);
    await expect(fs.access(path.join(lane.dir, 'args.log'))).rejects.toThrow();
  });

  it('refuses an empty, whitespace-padded or oversized model and a seat override with one', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    expect(
      await adapter.startSession(
        makeStartRequest({
          model: 'gemini-3.1-pro',
          seatOverride: {
            model: '-x',
            reason: 'operator override',
            setBy: 'owner',
            expiresAtIso: '2026-10-17T00:00:00.000Z',
          },
        }),
      ),
    ).toEqual({
      outcome: 'refused',
      reason: `Refusing model '-x': it must match ${AGY_MODEL_PATTERN.source} so it can never become a flag on agy's command line`,
    });
    for (const model of [' model', 'model ', 'm\nx', 'm\tx', `${'a'.repeat(129)}`]) {
      expect(await adapter.startSession(makeStartRequest({ model }))).toMatchObject({
        outcome: 'refused',
      });
    }
    expect(spawns).toEqual([]);
    await expect(fs.access(path.join(lane.dir, 'args.log'))).rejects.toThrow();
  });

  it('accepts the reviewed model shapes on the pinned argv', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    for (const model of ['gemini-3.1-pro', 'prov/model-x', 'z-ai/glm-5.3-flash', 'a'.repeat(128)]) {
      const result = await adapter.startSession(makeStartRequest({ model }));
      expect(result.outcome).toBe('started');
      expect(await recordedArgv(lane)).toContain(model);
    }
  });

  it('agyRunArgv refuses to build an argv for a flag-shaped model', () => {
    for (const model of ['--dangerously-skip-permissions', '-x', 'a b', '']) {
      expect(() =>
        agyRunArgv({ bin: 'agy-run', worktreePath: '/lanes/att-1', model, mode: 'edit-only' }),
      ).toThrow(/never become a flag on agy's command line/);
    }
  });
});

// ---------------------------------------------------------------------------
// The environment allow-list, per mode
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter environment allow-list (both modes)', () => {
  const planted: Record<string, string> = {
    SSH_AUTH_SOCK: '/tmp/fleet-agent.sock',
    GH_TOKEN: 'gho-planted',
    GITHUB_TOKEN: 'ghp-planted',
    GIT_SSH_COMMAND: 'ssh -i /tmp/fleet-key',
    GIT_AUTHOR_NAME: 'planted',
    OPENROUTER_API_KEY: 'or-planted',
    OPENROUTER_KEY: 'or-planted-key',
    ANTHROPIC_API_KEY: 'sk-planted',
    OPENAI_API_KEY: 'sk-planted-openai',
  };
  // Set every allow-listed variable so the whole list is exercised, not just
  // the subset this host happens to export.
  const allowed: Record<string, string> = {
    LANG: 'C',
    LC_ALL: 'C',
    TMPDIR: '/tmp',
    AGY_BIN: '/usr/local/bin/agy',
  };
  const touched = [...Object.keys(planted), ...Object.keys(allowed)];
  const snapshot: Record<string, string | undefined> = Object.fromEntries(
    touched.map((key) => [key, process.env[key]]),
  );

  async function runLaneAndReadEnv(mode: 'edit-only' | 'full'): Promise<Record<string, string>> {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane, { mode });
    const result = await adapter.startSession(makeStartRequest());
    expect(result.outcome).toBe('started');
    return recordedEnv(lane);
  }

  it('keeps only the six lane variables and drops every credential, in both modes', async () => {
    try {
      for (const [key, value] of Object.entries({ ...planted, ...allowed })) {
        process.env[key] = value;
      }

      for (const mode of ['edit-only', 'full'] as const) {
        const env = await runLaneAndReadEnv(mode);

        // PATH and HOME come from this host; PWD is set by the child shell
        // itself as it starts, never by the adapter, which handed over the
        // allow-list only. The child shell may also export its own SHLVL and
        // `_` (bash — including macOS's /bin/sh — does those), so the
        // allow-list is asserted as a subset plus PWD, and every remaining
        // variable must be one of those two shell-owned ones, never an adapter
        // leak (T1). SSH_AUTH_SOCK is planted here and must still be dropped:
        // no ssh transport is declared, so it belongs to no process in this lane.
        const laneAllowlist = AGY_RUNNER_ENV_ALLOWLIST.filter((key) => key !== 'SSH_AUTH_SOCK');
        const expectedKeys = [...laneAllowlist, 'PWD'];
        for (const key of expectedKeys) {
          expect(env).toHaveProperty(key);
        }
        const extras = Object.keys(env).filter((key) => !expectedKeys.includes(key));
        expect(extras.every((key) => key === 'SHLVL' || key === '_')).toBe(true);
        for (const key of Object.keys(allowed)) expect(env[key]).toBe(allowed[key]);
        // Named explicitly, per mode: the ssh agent, both GitHub tokens, every
        // GIT_* variable, every OPENROUTER* and every *_API_KEY.
        for (const key of Object.keys(planted)) expect(env[key]).toBeUndefined();
        expect(Object.keys(env).some((key) => /^(GIT_|OPENROUTER)/.test(key))).toBe(false);
        expect(Object.keys(env).some((key) => key.endsWith('_API_KEY'))).toBe(false);
      }
    } finally {
      for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('names exactly the reviewed allow-list, with SSH_AUTH_SOCK as the ssh-only entry', () => {
    expect(AGY_RUNNER_ENV_ALLOWLIST).toEqual([
      'PATH',
      'HOME',
      'LANG',
      'LC_ALL',
      'TMPDIR',
      'SSH_AUTH_SOCK',
      'AGY_BIN',
    ]);
  });

  it('builds the environment from the host variables and the overrides, never from process.env', () => {
    try {
      process.env['PATH'] = '/usr/bin:/bin';
      process.env['GITHUB_TOKEN'] = 'gho-planted';
      const env = buildAgyRunnerEnv({ AGY_BIN: '/opt/agy' });
      expect(env['PATH']).toBe('/usr/bin:/bin');
      expect(env['AGY_BIN']).toBe('/opt/agy');
      expect(env['GITHUB_TOKEN']).toBeUndefined();
    } finally {
      const previous = snapshot['GITHUB_TOKEN'];
      if (previous === undefined) delete process.env['GITHUB_TOKEN'];
      else process.env['GITHUB_TOKEN'] = previous;
    }
  });
});

// ---------------------------------------------------------------------------
// The environment allow-list across executor transports (D5)
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter environment across transports', () => {
  const planted: Record<string, string> = {
    SSH_AUTH_SOCK: '/tmp/fleet-agent.sock',
    GH_TOKEN: 'gho-planted',
  };

  /** An executor that records the environment each run was handed, and spawns nothing. */
  function capturingExecutor(): { port: CommandExecutorPort; envs: Record<string, string>[] } {
    const envs: Record<string, string>[] = [];
    const port: CommandExecutorPort = {
      async run(_argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
        envs.push({ ...(options?.env ?? {}) });
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    return { port, envs };
  }

  it('keeps SSH_AUTH_SOCK in the executor environment only for an ssh transport', async () => {
    const snapshot = Object.fromEntries(
      Object.entries(planted).map(([key]) => [key, process.env[key]]),
    );
    try {
      for (const [key, value] of Object.entries(planted)) process.env[key] = value;

      for (const transport of ['local', 'ssh'] as const) {
        const { port, envs } = capturingExecutor();
        const adapter = new AgyRunnerAdapter({
          executor: port,
          agyRunBin: 'agy-run',
          transport,
        });
        await adapter.startSession(makeStartRequest());

        // The env travels to the executor's local process: for ssh, the local
        // ssh client. The remote command never receives any of it.
        expect(envs).toHaveLength(1);
        if (transport === 'ssh') {
          expect(envs[0]['SSH_AUTH_SOCK']).toBe('/tmp/fleet-agent.sock');
        } else {
          expect(envs[0]['SSH_AUTH_SOCK']).toBeUndefined();
        }
        expect(envs[0]['GH_TOKEN']).toBeUndefined();
      }
    } finally {
      for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('drops SSH_AUTH_SOCK from a built environment unless the transport is ssh', () => {
    const previous = process.env['SSH_AUTH_SOCK'];
    try {
      process.env['SSH_AUTH_SOCK'] = '/tmp/fleet-agent.sock';
      expect(buildAgyRunnerEnv(undefined, { transport: 'ssh' })['SSH_AUTH_SOCK']).toBe(
        '/tmp/fleet-agent.sock',
      );
      expect(buildAgyRunnerEnv(undefined, { transport: 'local' })['SSH_AUTH_SOCK']).toBeUndefined();
      expect(buildAgyRunnerEnv()['SSH_AUTH_SOCK']).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env['SSH_AUTH_SOCK'];
      else process.env['SSH_AUTH_SOCK'] = previous;
    }
  });
});

// ---------------------------------------------------------------------------
// A failed run is failed, never an ambiguous start
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter failed runs', () => {
  it('maps exit 1 (agy missing or failed) to a failed run, never to unknown', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'missing');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result.outcome).toBe('refused');
    if (result.outcome === 'refused') {
      expect(result.reason).toBe('agy run failed (exit 1)');
      expect(result).not.toHaveProperty('reasonClass');
    }
  });

  it('maps exit 4 (a model or agent error) to a failed run', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'error');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result.outcome).toBe('refused');
    if (result.outcome === 'refused') {
      expect(result.reason).toContain('agy run failed (exit 4)');
    }
  });

  it('maps an empty response to a failed run even when agy exited 0', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'empty');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result.outcome).toBe('refused');
    if (result.outcome === 'refused') {
      expect(result.reason).toContain('agy run produced no response');
    }
  });

  it('maps output that is no agy result to a failed run', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'nojson');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result.outcome).toBe('refused');
  });

  it('blocks a busy worktree (exit 75), keeping the reservation', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'busy');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toEqual({
      outcome: 'blocked',
      runner: {
        kind: 'agy',
        remotePort: null,
        host: null,
        agent: null,
        model: 'gemini-3.1-pro',
        variant: null,
      },
      reason: 'Worktree already has an active session (agy-run exit 75)',
    });
  });

  it('blocks an exceeded wall-clock budget (no exit code), keeping the reservation', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'hang');
    const result = await makeAdapter(lane).startSession(
      makeStartRequest({ timeLimitSeconds: 1 }),
    );
    expect(result.outcome).toBe('blocked');
    if (result.outcome === 'blocked') {
      expect(result.runner).toEqual({
        kind: 'agy',
        remotePort: null,
        host: null,
        agent: null,
        model: 'gemini-3.1-pro',
        variant: null,
      });
      expect(result.reason).toContain('timed out without an exit status');
      expect(result.reason).toContain('agy-run --status');
    }
  });

  it('inspects a blocked worktree as idle when agy-run --status exits 0', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);
    const result = await adapter.inspectWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });
    expect(result).toEqual({ state: 'idle' });
    expect(await recordedArgv(lane)).toEqual([lane.bin, '--status', '--dir', '/lanes/att-1']);
  });

  it('inspects a blocked worktree as running with the agy session convention on exit 3', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'running');
    const adapter = makeAdapter(lane);
    const result = await adapter.inspectWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });
    expect(result).toEqual({ state: 'running', sessionId: 'agy-att-1' });
  });

  it('inspects a blocked worktree as unknown when agy-run --status exits non-zero', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'missing');
    const adapter = makeAdapter(lane);
    const result = await adapter.inspectWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });
    expect(result.state).toBe('unknown');
  });

  it('inspects a ref that is not an agy lane as unknown without invoking agy-run', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);
    const result = await adapter.inspectWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: { kind: 'opencode', remotePort: 4166, host: null, agent: null, model: 'glm-5', variant: null },
    });
    expect(result.state).toBe('unknown');
    expect(await wasInvoked(lane)).toBe(false);
  });

  it('aborts a blocked worktree run and reports aborted on exit 0', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);
    const result = await adapter.abortWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
      gracePeriodSeconds: 10,
    });
    expect(result.outcome).toBe('aborted');
    if (result.outcome === 'aborted') {
      expect(Number.isNaN(Date.parse(result.endedAtIso))).toBe(false);
    }
    expect(await recordedArgv(lane)).toEqual([lane.bin, '--abort', '--dir', '/lanes/att-1']);
  });

  it('aborts a blocked worktree run and reports still-running when abort exits non-zero', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'abortfail');
    const adapter = makeAdapter(lane);
    const result = await adapter.abortWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
      gracePeriodSeconds: 10,
    });
    expect(result.outcome).toBe('still-running');
  });

  it('aborts a ref that is not an agy lane as refused without invoking agy-run', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);
    const result = await adapter.abortWorktreeRun({
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      runner: { kind: 'opencode', remotePort: 4166, host: null, agent: null, model: 'glm-5', variant: null },
      gracePeriodSeconds: 10,
    });
    expect(result.outcome).toBe('refused');
    expect(await wasInvoked(lane)).toBe(false);
  });

  it('hands the request time limit to the executor as the lane budget', async () => {
    const lane = await makeFakeLane();
    const timeouts: (number | undefined)[] = [];
    const executor = {
      async run(argv: readonly string[], options?: { timeoutMs?: number }) {
        timeouts.push(options?.timeoutMs);
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const adapter = new AgyRunnerAdapter({
      executor,
      agyRunBin: lane.bin,
    });
    await adapter.startSession(makeStartRequest({ timeLimitSeconds: 900 }));
    expect(timeouts).toEqual([900_000]);
  });
});

// ---------------------------------------------------------------------------
// A guarded host: throwaway home, agy-run's own time limit, no detach
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter guarded argv and time limit', () => {
  async function startRecorded(options: { guarded: boolean; timeLimitSeconds: number }) {
    const calls: { argv: readonly string[]; timeoutMs: number | undefined }[] = [];
    const adapter = new AgyRunnerAdapter({
      executor: {
        async run(argv: readonly string[], runOptions?: { timeoutMs?: number }) {
          calls.push({ argv, timeoutMs: runOptions?.timeoutMs });
          return { exitCode: 0, signal: null, stdout: '{"response":"done"}', stderr: '' };
        },
      },
      agyRunBin: '/opt/agy-run',
      transport: 'ssh',
      sshAlias: 'lane-host',
      ...(options.guarded
        ? { guard: { check: () => Promise.resolve({ outcome: 'clean' as const }) } }
        : {}),
    });
    const result = await adapter.startSession(
      makeStartRequest({ timeLimitSeconds: options.timeLimitSeconds }),
    );
    expect(result.outcome).toBe('started');
    expect(calls).toHaveLength(1);
    return calls[0];
  }

  const pinned = ['/opt/agy-run', '--dir', '/lanes/att-1', '--model', 'gemini-3.1-pro', '--mode', 'accept-edits'];

  it('a guarded host runs with an ephemeral home, --timeout and no --detach, the executor 120 s longer', async () => {
    const call = await startRecorded({ guarded: true, timeLimitSeconds: 900 });
    expect(call?.argv).toEqual([...pinned, '--timeout', '900s', '--ephemeral-home']);
    expect(call?.timeoutMs).toBe(1_020_000);
  });

  it('a host with no guard keeps --detach, with no --ephemeral-home and no --timeout', async () => {
    const call = await startRecorded({ guarded: false, timeLimitSeconds: 900 });
    expect(call?.argv).toEqual([...pinned, '--detach']);
    expect(call?.timeoutMs).toBe(900_000);
  });

  it('a guarded run with a time limit of 0 passes no --timeout and keeps the default budget', async () => {
    const call = await startRecorded({ guarded: true, timeLimitSeconds: 0 });
    expect(call?.argv).toEqual([...pinned, '--ephemeral-home']);
    expect(call?.timeoutMs).toBe(45 * 60 * 1000);
  });

  it.each([undefined, 0, -5, 1.5, Number.NaN])('agyRunArgv passes no --timeout for %s', (timeoutSeconds) => {
    const argv = agyRunArgv({
      bin: 'agy-run',
      worktreePath: '/lanes/att-1',
      model: 'gemini-3.1-pro',
      mode: 'edit-only',
      ephemeralHome: true,
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    });
    expect(argv).not.toContain('--timeout');
  });
});

// ---------------------------------------------------------------------------
// Records, inspect and stop
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter records, inspect and stop', () => {
  it('records kind agy with no port', () => {
    expect(makeAdapter({ dir: '/tmp', bin: '/tmp/agy-run' }).describeRunner()).toEqual({
      kind: 'agy',
      remotePort: null,
      host: null,
      agent: null,
      model: null,
      variant: null,
    });
  });

  it('returns the started run under an agy record with a null port', async () => {
    const lane = await makeFakeLane();
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toEqual({
      outcome: 'started',
      sessionId: 'c-conv-1',
      usage: { tokensTotal: 6, wallSeconds: 1.5 },
      runner: {
        kind: 'agy',
        remotePort: null,
        host: null,
        agent: null,
        model: 'gemini-3.1-pro',
        variant: null,
      },
    });
  });

  it('falls back to an attempt-bound session id when agy printed no conversation id', () => {
    expect(parseAgyRunResult('{"status":"SUCCESS","response":"done"}')).toEqual({
      conversationId: null,
      response: 'done',
      usage: { tokensTotal: null, wallSeconds: null },
    });
    expect(parseAgyRunResult('not json at all')).toBeNull();
    expect(parseAgyRunResult('')).toBeNull();
  });

  it('parseAgyRunResult reads finite non-negative usage and rejects missing, null, negative, NaN, and string numbers', () => {
    // Each row is the text after "response": what agy-run printed, and the two numbers kept from it.
    const rows: readonly (readonly [string, number | null, number | null])[] = [
      ['"usage":{"total_tokens":12,"wall_seconds":3.5}', 12, 3.5],
      ['"usage":{"total_tokens":0,"wall_seconds":0}', 0, 0],
      ['"usage":{"total_tokens":7,"wallSeconds":4.5}', 7, 4.5],
      ['"usage":{"total_tokens":7,"wall_seconds":2.5,"wallSeconds":9}', 7, 2.5],
      // The second spelling is read only when the first is absent, not when it is unusable.
      ['"usage":{"total_tokens":7,"wall_seconds":-1,"wallSeconds":9}', 7, null],
      ['"usage":{"total_tokens":7,"wall_seconds":null,"wallSeconds":9}', 7, null],
      ['"duration_seconds":1', null, null],
      ['"usage":null', null, null],
      ['"usage":"12"', null, null],
      ['"usage":12', null, null],
      ['"usage":{}', null, null],
      ['"usage":{"total_tokens":5}', 5, null],
      ['"usage":{"wall_seconds":5}', null, 5],
      ['"usage":{"total_tokens":null,"wall_seconds":null}', null, null],
      ['"usage":{"total_tokens":-1,"wall_seconds":2}', null, 2],
      ['"usage":{"total_tokens":2,"wall_seconds":-0.5}', 2, null],
      ['"usage":{"total_tokens":"12","wall_seconds":"3.5"}', null, null],
      ['"usage":{"total_tokens":"NaN","wall_seconds":2}', null, 2],
      ['"usage":{"total_tokens":true,"wall_seconds":false}', null, null],
      // A literal too large for a double parses as Infinity.
      ['"usage":{"total_tokens":1e999,"wall_seconds":1e999}', null, null],
      // Each number is judged on its own, whatever stands in place of the other.
      ['"usage":{"total_tokens":[6],"wall_seconds":1.5}', null, 1.5],
      ['"usage":{"total_tokens":6,"wall_seconds":[1.5]}', 6, null],
      ['"usage":{"total_tokens":{"a":{"a":{"a":{"a":{"a":1}}}}},"wall_seconds":1.5}', null, 1.5],
      ['"usage":{"total_tokens":6,"wall_seconds":{"a":{"a":{"a":{"a":{"a":1}}}}}}', 6, null],
    ];
    for (const [text, tokensTotal, wallSeconds] of rows) {
      expect(parseAgyRunResult(`{"conversation_id":"c-1","response":"done",${text}}`), text).toEqual({
        conversationId: 'c-1',
        response: 'done',
        usage: { tokensTotal, wallSeconds },
      });
    }
    // A bare NaN is not JSON, so the output keeps its answer for text that does not parse.
    expect(parseAgyRunResult('{"response":"done","usage":{"total_tokens":NaN}}')).toBeNull();
  });

  it('parseAgyRunResult rejects array-like usage and ignores reserved keys', () => {
    const usageOf = (usage: string): unknown =>
      parseAgyRunResult(`{"response":"done","denied_actions":[{"action":"command"}],"usage":${usage}}`)
        ?.usage;
    const none = { tokensTotal: null, wallSeconds: null };
    for (const refused of [
      '[6,1.5]',
      '[{"total_tokens":6,"wall_seconds":1.5}]',
      '{"length":4294967295,"total_tokens":6,"wall_seconds":1.5}',
      '{"total_tokens":[6],"wall_seconds":[1.5]}',
      '{"total_tokens":{"length":1,"0":6},"wall_seconds":{"valueOf":1.5}}',
      '{"__proto__":{"total_tokens":6,"wall_seconds":1.5}}',
      '{"constructor":{"total_tokens":6},"prototype":{"wall_seconds":1.5}}',
    ]) {
      expect(usageOf(refused), refused).toStrictEqual(none);
    }

    // Other keys are ignored whatever they hold, and none of them reaches the result.
    const read = usageOf(
      '{"__proto__":{"total_tokens":99},"constructor":1,"prototype":[2],"by_model":[{"total_tokens":3}],"note":"text","total_tokens":6,"wall_seconds":1.5}',
    ) as object;
    expect(read).toStrictEqual({ tokensTotal: 6, wallSeconds: 1.5 });
    expect(Reflect.ownKeys(read)).toEqual(['tokensTotal', 'wallSeconds']);
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
  });

  it('parseAgyRunResult reads a usage number only from an own key', () => {
    const inherited = { total_tokens: 99, wall_seconds: 9, wallSeconds: 8 };
    const keys = Object.keys(inherited) as (keyof typeof inherited)[];
    for (const key of keys) {
      Object.defineProperty(Object.prototype, key, { value: inherited[key], configurable: true });
    }
    try {
      expect(parseAgyRunResult('{"response":"done","usage":{}}')?.usage).toStrictEqual({
        tokensTotal: null,
        wallSeconds: null,
      });
      expect(parseAgyRunResult('{"response":"done","usage":{"wall_seconds":1.5}}')?.usage).toStrictEqual({
        tokensTotal: null,
        wallSeconds: 1.5,
      });
    } finally {
      for (const key of keys) Reflect.deleteProperty(Object.prototype, key);
    }
  });

  it('a clean agy start carries usage on the started result', async () => {
    const start = async (stdout: string) =>
      new AgyRunnerAdapter({
        executor: { run: async () => ({ exitCode: 0, signal: null, stdout, stderr: '' }) },
        agyRunBin: '/opt/agy-run',
      }).startSession(makeStartRequest());

    expect(
      await start('{"conversation_id":"c-9","response":"ok","usage":{"total_tokens":42,"wall_seconds":7}}'),
    ).toEqual({
      outcome: 'started',
      sessionId: 'c-9',
      usage: { tokensTotal: 42, wallSeconds: 7 },
      runner: agyRecord(),
    });
    // Unusable numbers never change the start itself.
    expect(await start('{"conversation_id":"c-9","response":"ok","usage":null}')).toEqual({
      outcome: 'started',
      sessionId: 'c-9',
      usage: { tokensTotal: null, wallSeconds: null },
      runner: agyRecord(),
    });
    // A run without a response is not a start, so its numbers are not returned.
    const refused = await start('{"conversation_id":"c-9","response":"","usage":{"total_tokens":42}}');
    expect(refused.outcome).toBe('refused');
    expect(refused).not.toHaveProperty('usage');
  });

  it('reports a running lane as active through agy-run --status', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'running');
    const adapter = makeAdapter(lane);

    const status = await adapter.inspectSession({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });

    expect(await recordedArgv(lane)).toEqual([
      lane.bin,
      '--status',
      '--dir',
      '/lanes/att-1',
    ]);
    expect(status).toEqual({
      runnerReachable: 'reachable',
      workspacePreparation: 'prepared',
      workerCommand: 'active',
      completionReceipt: null,
      artifactsCollected: false,
    });
  });

  it('reports an ended lane with an authoritative receipt and no invented exit status', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'success');
    const adapter = makeAdapter(lane);

    const status = await adapter.inspectSession({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });

    expect(status.workerCommand).toBe('ended');
    expect(status.completionReceipt).toMatchObject({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: false,
    });
  });

  it('reports nothing observed when the runner could not be asked', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'missing');
    const adapter = makeAdapter(lane);

    const status = await adapter.inspectSession({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });

    expect(status).toEqual({
      runnerReachable: 'unknown',
      workspacePreparation: 'unprepared',
      workerCommand: 'not-started',
      completionReceipt: null,
      artifactsCollected: false,
    });
  });

  it('never reaches agy-run for a lane that is not recorded as agy', async () => {
    const lane = await makeFakeLane();
    const adapter = makeAdapter(lane);

    const opencodeSession = await adapter.inspectSession({
      attemptId: 'att-1',
      sessionId: 'ses_1',
      worktreePath: '/lanes/att-1',
      runner: { ...agyRecord(), kind: 'opencode', remotePort: 4166 },
    });
    expect(opencodeSession.runnerReachable).toBe('unknown');
    expect(
      await adapter.stopSession({
        attemptId: 'att-1',
        sessionId: 'ses_1',
        gracePeriodSeconds: 10,
        worktreePath: '/lanes/att-1',
        runner: { ...agyRecord(), kind: 'opencode', remotePort: 4166 },
      }),
    ).toEqual({
      outcome: 'refused',
      reason: 'Worktree directory not resolved for agy session abort',
    });
    await expect(fs.access(path.join(lane.dir, 'args.log'))).rejects.toThrow();
  });

  it('resolves the worktree from the recorded attempt when the session omits it', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'running');
    const attempt = {
      worktreePath: '/lanes/from-record',
      runner: agyRecord(),
    } as AttemptRecord;
    const adapter = makeAdapter(lane, { resolveAttempt: () => attempt });

    const status = await adapter.inspectSession({ attemptId: 'att-1', sessionId: 'agy-att-1' });

    expect(status.workerCommand).toBe('active');
    expect(await recordedArgv(lane)).toEqual([
      lane.bin,
      '--status',
      '--dir',
      '/lanes/from-record',
    ]);
  });

  it('stops a lane through agy-run --abort and records the stop', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'success');
    const adapter = makeAdapter(lane);

    const result = await adapter.stopSession({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      gracePeriodSeconds: 10,
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });

    expect(await recordedArgv(lane)).toEqual([lane.bin, '--abort', '--dir', '/lanes/att-1']);
    expect(result.outcome).toBe('terminated');
    if (result.outcome === 'terminated') {
      expect(result.receipt).toMatchObject({
        attemptId: 'att-1',
        sessionId: 'agy-att-1',
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      });
    }
  });

  it('keeps the lane running when agy-run --abort did not confirm the stop', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'abortfail');
    const adapter = makeAdapter(lane);

    const result = await adapter.stopSession({
      attemptId: 'att-1',
      sessionId: 'agy-att-1',
      gracePeriodSeconds: 10,
      worktreePath: '/lanes/att-1',
      runner: agyRecord(),
    });

    expect(result.outcome).toBe('still-running');
  });

  /** An adapter whose executor records each command and answers every run with `stdout`. */
  function recordingAdapter(
    stdout = '',
    options: { guard?: AgyRunnerAdapterOptions['guard'] } = {},
  ): { adapter: AgyRunnerAdapter; commands: string[] } {
    const commands: string[] = [];
    const executor: CommandExecutorPort = {
      async run(argv: readonly string[]) {
        commands.push(argv.join(' '));
        return { exitCode: 0, signal: null, stdout, stderr: '' };
      },
    };
    const adapter = new AgyRunnerAdapter({ executor, agyRunBin: '/opt/agy-run', ...options });
    return { adapter, commands };
  }

  const stopRequest = (sessionId: string) => ({
    attemptId: 'att-1',
    sessionId,
    gracePeriodSeconds: 10,
    worktreePath: '/lanes/att-1',
    runner: agyRecord(),
  });

  const abortCommand = '/opt/agy-run --abort --dir /lanes/att-1';

  const stoppedReceipt = (sessionId: string) => ({
    outcome: 'terminated',
    receipt: {
      attemptId: 'att-1',
      sessionId,
      endedAtIso: expect.any(String),
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: true,
    },
  });

  const hostError = 'synthetic-host-error-text';

  /** Executors whose command fails: one rejects, one throws before it returns a promise. */
  function failingExecutors(): { port: CommandExecutorPort; commands: string[] }[] {
    const make = (fail: () => Promise<CommandRunResult>) => {
      const commands: string[] = [];
      const port: CommandExecutorPort = {
        run(argv: readonly string[]) {
          commands.push(argv.join(' '));
          return fail();
        },
      };
      return { port, commands };
    };
    return [
      make(() => Promise.reject(new Error(hostError))),
      make(() => {
        throw new Error(hostError);
      }),
    ];
  }

  const nothingObserved = {
    runnerReachable: 'unknown',
    workspacePreparation: 'unprepared',
    workerCommand: 'not-started',
    completionReceipt: null,
    artifactsCollected: false,
  };

  it('reports nothing observed when the status command throws', async () => {
    for (const { port, commands } of failingExecutors()) {
      const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: '/opt/agy-run' });

      const status = await adapter.inspectSession({
        attemptId: 'att-1',
        sessionId: 'agy-att-1',
        worktreePath: '/lanes/att-1',
        runner: agyRecord(),
      });

      expect(commands).toEqual(['/opt/agy-run --status --dir /lanes/att-1']);
      expect(status).toEqual(nothingObserved);
    }
  });

  it('answers unknown when the abort command throws', async () => {
    for (const { port, commands } of failingExecutors()) {
      const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: '/opt/agy-run' });

      const result = await adapter.stopSession(stopRequest('agy-att-1'));

      expect(commands).toEqual([abortCommand]);
      expect(result).toEqual({
        outcome: 'unknown',
        reason: 'agy-run --abort could not be run',
      });
      expect(JSON.stringify(result)).not.toContain(hostError);
    }
  });

  it('answers unknown when the recorded attempt cannot be read', async () => {
    const rejects = () => Promise.reject(new Error(hostError));
    const throwsAtOnce = (): never => {
      throw new Error(hostError);
    };
    const lookups: Partial<AgyRunnerAdapterOptions>[] = [
      { resolveAttempt: rejects },
      { resolveAttempt: throwsAtOnce },
      // The runner record is on the request here, so only the worktree lookup fails.
      { resolveWorktreePath: rejects },
    ];
    const reason = 'The recorded attempt could not be read';
    for (const lookup of lookups) {
      const { port, spawns } = zeroSpawnExecutor();
      const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: '/opt/agy-run', ...lookup });
      const ref = {
        attemptId: 'att-1',
        ...(lookup.resolveWorktreePath === undefined ? {} : { runner: agyRecord() }),
      };

      expect(await adapter.inspectSession({ ...ref, sessionId: 'agy-att-1' })).toEqual(
        nothingObserved,
      );
      expect(
        await adapter.stopSession({ ...ref, sessionId: 'agy-att-1', gracePeriodSeconds: 10 }),
      ).toEqual({ outcome: 'unknown', reason });
      // A recorded lane can omit the worktree path, which the port's type does not allow for.
      const worktreeRef = { ...ref, gracePeriodSeconds: 10 } as unknown as AbortWorktreeRunRequest;
      expect(await adapter.inspectWorktreeRun(worktreeRef)).toEqual({ state: 'unknown', reason });
      expect(await adapter.abortWorktreeRun(worktreeRef)).toEqual({ outcome: 'unknown', reason });
      expect(spawns).toEqual([]);
    }
  });

  it('stopping a session with a conversation id runs no abort and reports it terminated', async () => {
    const { adapter, commands } = recordingAdapter();

    const result = await adapter.stopSession(stopRequest('c-conv-1'));

    expect(result).toStrictEqual(stoppedReceipt('c-conv-1'));
    expect(commands).toEqual([]);
  });

  it('stopping a session this adapter saw finish runs no abort when agy printed no conversation id', async () => {
    const { adapter, commands } = recordingAdapter('{"response":"done"}');
    const started = await adapter.startSession(makeStartRequest());
    expect(started).toMatchObject({ outcome: 'started', sessionId: 'agy-att-1' });
    commands.length = 0;

    const result = await adapter.stopSession(stopRequest('agy-att-1'));

    expect(result).toStrictEqual(stoppedReceipt('agy-att-1'));
    expect(commands).toEqual([]);
  });

  it('stopping an attempt-bound session of an earlier process still aborts the worktree', async () => {
    const earlier = recordingAdapter('{"response":"done"}');
    await earlier.adapter.startSession(makeStartRequest());
    const { adapter, commands } = recordingAdapter();

    const result = await adapter.stopSession(stopRequest('agy-att-1'));

    expect(result).toStrictEqual(stoppedReceipt('agy-att-1'));
    expect(commands).toEqual([abortCommand]);
  });

  it('aborts the worktree when a later start of the same attempt did not finish', async () => {
    const exitCodes: (number | null)[] = [0, null];
    const commands: string[] = [];
    const adapter = new AgyRunnerAdapter({
      executor: {
        async run(argv: readonly string[]) {
          commands.push(argv.join(' '));
          const exitCode = exitCodes.length > 0 ? exitCodes.shift()! : 0;
          return { exitCode, signal: null, stdout: '{"response":"done"}', stderr: '' };
        },
      },
      agyRunBin: '/opt/agy-run',
    });
    expect((await adapter.startSession(makeStartRequest())).outcome).toBe('started');
    expect((await adapter.startSession(makeStartRequest())).outcome).toBe('blocked');
    commands.length = 0;

    await adapter.stopSession(stopRequest('agy-att-1'));

    expect(commands).toEqual([abortCommand]);
  });

  it('does not remember a started run that the guard then refused', async () => {
    let calls = 0;
    const { adapter, commands } = recordingAdapter('{"response":"done"}', {
      guard: {
        check: async () =>
          calls++ === 0 ? { outcome: 'clean' } : { outcome: 'changed', reason: 'pins differ' },
      },
    });
    expect((await adapter.startSession(makeStartRequest())).outcome).toBe('refused');
    commands.length = 0;

    await adapter.stopSession(stopRequest('agy-att-1'));

    expect(commands).toEqual([abortCommand]);
  });

  /** A stored attempt whose agy run of `agy-att-1` ended. */
  const endedAttempt = (overrides: Record<string, unknown> = {}): AttemptRecord =>
    ({
      id: 'att-1',
      sessionId: 'agy-att-1',
      runner: agyRecord(),
      agyRunUsage: { tokensTotal: 6, wallSeconds: 1.5 },
      ...overrides,
    }) as unknown as AttemptRecord;

  /** An adapter that saw no run, with `resolveAttempt` as its only knowledge of the attempt. */
  function adapterOverStore(resolveAttempt: () => Promise<AttemptRecord | null>) {
    const commands: string[] = [];
    const reads: string[] = [];
    const adapter = new AgyRunnerAdapter({
      executor: {
        async run(argv: readonly string[]) {
          commands.push(argv.join(' '));
          return { exitCode: 0, signal: null, stdout: '', stderr: '' };
        },
      },
      agyRunBin: '/opt/agy-run',
      resolveAttempt: (attemptId) => {
        reads.push(attemptId);
        return resolveAttempt();
      },
    });
    return { adapter, commands, reads };
  }

  it('a new adapter runs no abort when the stored attempt shows that its run ended', async () => {
    const { adapter, commands, reads } = adapterOverStore(async () => endedAttempt());

    const result = await adapter.stopSession(stopRequest('agy-att-1'));

    expect(result).toStrictEqual(stoppedReceipt('agy-att-1'));
    expect(commands).toEqual([]);
    expect(reads).toEqual(['att-1']);
  });

  it('still aborts when the stored attempt does not show that this run ended', async () => {
    const answers: (() => Promise<AttemptRecord | null>)[] = [
      async () => Promise.reject(new Error('unreadable store')),
      async () => null,
      async () => endedAttempt({ id: 'att-2' }),
      async () => endedAttempt({ sessionId: 'c-conv-1' }),
      async () => endedAttempt({ runner: { ...agyRecord(), kind: 'opencode' } }),
      async () => endedAttempt({ runner: null }),
      async () => endedAttempt({ agyRunUsage: null }),
      async () => endedAttempt({ agyRunUsage: undefined }),
    ];
    for (const [index, answer] of answers.entries()) {
      const { adapter, commands, reads } = adapterOverStore(answer);

      const result = await adapter.stopSession(stopRequest('agy-att-1'));

      expect(result, `answer ${index}`).toStrictEqual(stoppedReceipt('agy-att-1'));
      expect(commands, `answer ${index}`).toEqual([abortCommand]);
      expect(reads, `answer ${index}`).toEqual(['att-1']);
    }
  });

  it('refuses to stop a finished session that is not recorded as agy', async () => {
    const { adapter, commands } = recordingAdapter();

    const result = await adapter.stopSession({
      ...stopRequest('c-conv-1'),
      runner: { ...agyRecord(), kind: 'opencode', remotePort: 4166 },
    });

    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'Worktree directory not resolved for agy session abort',
    });
    expect(commands).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Refusals carry a bounded provider detail and a typed reason class (AGYSEAT-2)
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter refusal reason classes', () => {
  function scripted(result: CommandRunResult): CommandExecutorPort {
    return {
      async run() {
        return result;
      },
    };
  }

  it('quota text above an exit 1 is the detail and reasonClass is rate-limited', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'quota');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });
  });

  it('a 404 no-endpoints provider line above an exit 1 sets reasonClass no-route', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'noroute');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): no-route',
      reasonClass: 'no-route',
    });
  });

  it('AGY_ERROR model text on exit 4 sets reasonClass model-missing', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'modelmiss');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 4): model-missing',
      reasonClass: 'model-missing',
    });
  });

  it('exit 4 with no recognisable provider text omits reasonClass', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'exit4plain');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({ outcome: 'refused', reason: 'agy run failed (exit 4)' });
  });

  it('a 402 billing line sets reasonClass payment', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'billing');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): payment',
      reasonClass: 'payment',
    });
  });

  it('resource-exhausted text is kept and reasonClass is rate-limited', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'exhausted');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });
  });

  it('resource_exhausted with an underscore is retained and classifies as rate-limited', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'exhausted_us');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });
  });

  it('a class marker beyond the 300-character detail does not set a reasonClass', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'lateclass');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    // The kept AGY_ERROR filler pushes `quota exceeded 429` beyond the detail
    // limit, so the class marker is absent from what is classified.
    expect(result).toStrictEqual({ outcome: 'refused', reason: 'agy run failed (exit 1)' });
    expect(agyRefusalDetail(
      `${'AGY_ERROR: n'.repeat(60)}quota exceeded 429\n`, '',
    )).not.toContain('quota');
  });

  it('a secret-shaped stderr line is replaced by <line-withheld>', async () => {
    const lane = await makeFakeLane();
    const secret = ['gh', 'p_', 'A'.repeat(30)].join('');
    await fs.writeFile(path.join(lane.dir, 'secret.txt'), secret, 'utf8');
    await fakeMode(lane, 'secretline');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });
    expect(agyRefusalDetail(`AGY_ERROR: ${secret}\nquota exceeded 429\n`, '')).toBe(
      '<line-withheld> quota exceeded 429',
    );
  });

  it('a 10 KB stderr yields a detail of at most 300 characters', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'bigstderr');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });

    const noise = `${'n'.repeat(100)}\n`.repeat(100);
    expect(agyRefusalDetail(`${noise}quota exceeded 429\n`, '')).toBe('quota exceeded 429');
    expect(agyRefusalDetail(`${'n'.repeat(1_000_000)}\nquota exceeded 429`, '')).toBe(
      'quota exceeded 429',
    );

    const many = Array.from({ length: 20 }, (_, index) => `AGY_ERROR: model not found ${index}`);
    const detail = agyRefusalDetail(many.join('\n'), '');
    expect(detail).toHaveLength(300);
    expect(detail).not.toContain('\n');
  });

  it('CRLF, ANSI and control characters are absent from the detail', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'crlfctl');
    const result = await makeAdapter(lane).startSession(makeStartRequest());
    expect(result).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): rate-limited',
      reasonClass: 'rate-limited',
    });

    const detail = agyRefusalDetail(
      '\u001b[31mquota exceeded 429\u0001\u001b[0m\r\nagy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only, HEAD before: abc123, out: /tmp/lane-out)\r\n',
      '',
    );
    expect(detail).toBe(
      'quota exceeded 429 agy-run: ended after 3 s with exit 1 (model gemini-3.1-pro, mode edit-only)',
    );
    for (const char of detail) {
      const code = char.codePointAt(0) ?? 0;
      expect(code >= 32 && code !== 127).toBe(true);
    }
  });

  it('an empty or non-JSON response carries the bounded detail and its reasonClass', async () => {
    const lane = await makeFakeLane();
    await fakeMode(lane, 'emptybill');
    expect(await makeAdapter(lane).startSession(makeStartRequest())).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run produced no response: payment',
      reasonClass: 'payment',
    });
    await fakeMode(lane, 'nojsonbill');
    expect(await makeAdapter(lane).startSession(makeStartRequest())).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run produced no response: payment',
      reasonClass: 'payment',
    });
  });

  it('non-string stderr and stdout yield an empty detail', () => {
    const values = [undefined, null, 42, { quota: 'quota exceeded 429' }] as unknown as string[];
    for (const value of values) {
      expect(() => agyRefusalDetail(value, '')).not.toThrow();
      expect(agyRefusalDetail(value, '')).toBe('');
      expect(agyRefusalDetail('', value)).toBe('');
    }
    expect(agyRefusalDetail('', 'quota exceeded 429')).toBe('quota exceeded 429');
    expect(agyRefusalDetail(undefined as unknown as string, 'quota exceeded 429')).toBe(
      'quota exceeded 429',
    );
    expect(agyRefusalDetail('quota exceeded 429', null as unknown as string)).toBe(
      'quota exceeded 429',
    );
  });

  it('a timeout with no exit status stays blocked and the reason says timed out', async () => {
    const timedOut = new AgyRunnerAdapter({
      executor: scripted({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        errorCode: 'timeout',
      }),
      agyRunBin: 'agy-run',
    });
    const result = await timedOut.startSession(makeStartRequest());
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason:
        'agy run timed out without an exit status (timeout); the lane may still be running in the worktree, so inspect it with agy-run --status before retrying',
    });
    expect(result).not.toHaveProperty('reasonClass');

    const signalled = new AgyRunnerAdapter({
      executor: scripted({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '' }),
      agyRunBin: 'agy-run',
    });
    const killed = await signalled.startSession(makeStartRequest());
    expect(killed).toMatchObject({
      outcome: 'blocked',
      reason:
        'agy run ended without an exit status (SIGTERM); the lane may still be running in the worktree, so inspect it with agy-run --status before retrying',
    });
    expect(JSON.stringify(killed)).not.toContain('timed out');
  });

  it('an ended line or stdout text alone never sets a reasonClass', async () => {
    const endedOnly = new AgyRunnerAdapter({
      executor: scripted({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'agy-run: ended after 429 s\nagy-run: ended after 402 s with exit 1 (model x)\n',
      }),
      agyRunBin: 'agy-run',
    });
    expect(await endedOnly.startSession(makeStartRequest())).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1)',
    });

    const stdoutOnly = new AgyRunnerAdapter({
      executor: scripted({ exitCode: 0, signal: null, stdout: 'quota exceeded 429', stderr: '' }),
      agyRunBin: 'agy-run',
    });
    expect(await stdoutOnly.startSession(makeStartRequest())).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run produced no response',
    });
  });

  it('a deadline-exceeded diagnostic on an exit 1 is kept and classifies as timeout', async () => {
    const lane = new AgyRunnerAdapter({
      executor: scripted({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'context deadline exceeded\n',
      }),
      agyRunBin: 'agy-run',
    });
    expect(await lane.startSession(makeStartRequest())).toStrictEqual({
      outcome: 'refused',
      reason: 'agy run failed (exit 1): timeout',
      reasonClass: 'timeout',
    });
  });
});

// ---------------------------------------------------------------------------
// Hostile input handling
// ---------------------------------------------------------------------------

describe('Hostile input handling', () => {
  it('refuses a Proxy, getter or non-plain start request with zero executor calls', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    // Proxy request
    const proxyRequest = new Proxy(
      {},
      {
        get: () => 'trap',
      },
    );
    expect(await adapter.startSession(proxyRequest as unknown as StartRunnerSessionRequest)).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // Request with own getter
    const getterRequest: StartRunnerSessionRequest = {
      attemptId: 'att-1',
      worktreePath: '/lanes/att-1',
      briefPackagePath: '.lane/brief.md',
      baseCommit: 'abc123',
      stepLimit: 40,
      timeLimitSeconds: 3600,
      requiredCapabilities: {
        filesystemScope: 'scoped-worktree',
        networkEgressRestricted: true,
        cpuAndMemoryLimited: true,
        processTreeTermination: true,
        authoritativeCompletion: true,
        artifactPersistence: true,
      },
      model: 'gemini-3.1-pro',
    };
    Object.defineProperty(getterRequest, 'model', {
      get: () => 'trap',
      enumerable: true,
      configurable: true,
    });
    const refused = await adapter.startSession(getterRequest);
    expect(refused.outcome).toBe('refused');
    expect(spawns).toEqual([]);
  });

  it('refuses a non-plain start request (class instance, array, foreign prototype) and reads a null-prototype one', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const base = makeStartRequest();
    class StartLike {}
    const instance = Object.assign(new StartLike(), base);
    const foreign = Object.assign(Object.create({ inherited: true }) as object, base);
    for (const hostile of [instance, foreign, [base], Object.assign([], base)]) {
      expect(await adapter.startSession(hostile as unknown as StartRunnerSessionRequest)).toEqual({
        outcome: 'refused',
        reason: 'Runner start request is malformed or hostile',
      });
    }
    expect(spawns).toEqual([]);
    // A null-prototype copy of a valid request is plain data and is read like any other.
    await adapter.startSession(Object.assign(Object.create(null) as object, base) as StartRunnerSessionRequest);
    expect(spawns.length).toBe(1);
  });

  it('refuses a start request with a missing or hostile requiredCapabilities instead of throwing', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    // Missing requiredCapabilities (omitted via type assertion)
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        model: 'gemini-3.1-pro',
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: 'Runner does not satisfy required isolation capabilities',
    });
    expect(spawns).toEqual([]);

    // null requiredCapabilities
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: null,
        model: 'gemini-3.1-pro',
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: 'Runner does not satisfy required isolation capabilities',
    });
    expect(spawns).toEqual([]);

    // Proxy requiredCapabilities
    const proxyCaps = new Proxy(
      {},
      {
        get: () => 'trap',
      },
    );
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: proxyCaps,
        model: 'gemini-3.1-pro',
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: 'Runner does not satisfy required isolation capabilities',
    });
    expect(spawns).toEqual([]);
  });

  it('refuses a requiredCapabilities field that is not a boolean, and an unknown capability name', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const fields = [
      'networkEgressRestricted',
      'cpuAndMemoryLimited',
      'processTreeTermination',
      'authoritativeCompletion',
      'artifactPersistence',
    ];
    const expected = { outcome: 'refused', reason: 'Runner does not satisfy required isolation capabilities' };
    for (const field of fields) {
      for (const value of ['true', 'false', 1, 0, null, {}, undefined]) {
        const request = makeStartRequest({
          requiredCapabilities: { ...requiredCapabilities, [field]: value } as never,
        });
        expect(await adapter.startSession(request)).toEqual(expected);
      }
    }
    const unknown = makeStartRequest({ requiredCapabilities: { ...requiredCapabilities, sandboxed: true } as never });
    expect(await adapter.startSession(unknown)).toEqual(expected);
    expect(spawns).toEqual([]);
    // An absent boolean stays allowed, as before.
    const fewer: Record<string, unknown> = { ...requiredCapabilities };
    delete fewer.artifactPersistence;
    await adapter.startSession(makeStartRequest({ requiredCapabilities: fewer as never }));
    expect(spawns.length).toBe(1);
  });

  it('refuses a non-string model, agent or variant without calling the executor', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    // Non-string model (number)
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 123,
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // Non-string model (object)
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: { value: 'gemini-3.1-pro' },
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // Non-string agent
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
        agent: 42,
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // Non-string variant
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
        variant: true,
      } as unknown as StartRunnerSessionRequest),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);
  });

  it('validates the start worktree path before storing it and refuses a bad one without an executor call', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });

    // Relative worktree path
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: 'relative/path',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
      }),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // worktreePath with ..
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/../other',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
      }),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // worktreePath starting with -
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '-dangerous',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
      }),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);

    // worktreePath with control character
    expect(
      await adapter.startSession({
        attemptId: 'att-1',
        worktreePath: '/lanes/att-1\n',
        briefPackagePath: '.lane/brief.md',
        baseCommit: 'abc123',
        stepLimit: 40,
        timeLimitSeconds: 3600,
        requiredCapabilities: {
          filesystemScope: 'scoped-worktree',
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          authoritativeCompletion: true,
          artifactPersistence: true,
        },
        model: 'gemini-3.1-pro',
      }),
    ).toEqual({
      outcome: 'refused',
      reason: expect.any(String),
    });
    expect(spawns).toEqual([]);
  });

  it('treats a Proxy or getter session ref as no agy lane in inspect, stop, status and abort', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    let reads = 0;
    const base = { attemptId: 'att-1', sessionId: 'conv-1', gracePeriodSeconds: 10, runner: agyRecord() };
    // Without the guard each of these is an agy lane in a good worktree and would reach the executor.
    const getterRef = { ...base };
    Object.defineProperty(getterRef, 'worktreePath', {
      enumerable: true,
      get: () => {
        reads += 1;
        return '/lanes/att-1';
      },
    });
    const proxyRef = new Proxy({ ...base, worktreePath: '/lanes/att-1' }, {});

    for (const ref of [getterRef, proxyRef]) {
      expect(await adapter.inspectSession(ref as unknown as RunnerSessionRef)).toEqual(
        expect.objectContaining({ runnerReachable: 'unknown' }),
      );
      expect(await adapter.stopSession(ref as never)).toEqual(expect.objectContaining({ outcome: 'refused' }));
      expect(await adapter.inspectWorktreeRun(ref as never)).toEqual(expect.objectContaining({ state: 'unknown' }));
      expect(await adapter.abortWorktreeRun(ref as never)).toEqual(expect.objectContaining({ outcome: 'refused' }));
    }
    expect(reads).toBe(0);
    expect(spawns).toEqual([]);
  });

  it('never passes a relative, dot-segment, control-character or dash-leading worktree path to agy-run', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const bad = ['lanes/att-1', '/lanes/../att-1', '/lanes/./att-1', '/lanes//att-1', '/lanes/att\n1', '/lanes/att\u00851', '/lanes/att\u009f1', '/lanes/att\u20281', '/lanes/att\u20291', '/lanes/-att', '-/lanes/att', `/${'a'.repeat(5000)}`];
    for (const worktreePath of bad) {
      const ref = { attemptId: 'att-1', sessionId: 's', worktreePath, runner: agyRecord(), gracePeriodSeconds: 1 };
      expect((await adapter.startSession(makeStartRequest({ worktreePath }))).outcome).toBe('refused');
      expect(await adapter.inspectSession(ref)).toEqual(expect.objectContaining({ runnerReachable: 'unknown' }));
      expect(await adapter.stopSession(ref)).toEqual(expect.objectContaining({ outcome: 'refused' }));
      expect(await adapter.inspectWorktreeRun(ref)).toEqual(expect.objectContaining({ state: 'unknown' }));
      expect(await adapter.abortWorktreeRun(ref)).toEqual(expect.objectContaining({ outcome: 'refused' }));
    }
    expect(spawns).toEqual([]);
    // A harmless name that merely contains two dots is still a good path.
    await adapter.startSession(makeStartRequest({ worktreePath: '/lanes/a..b' }));
    expect(spawns.length).toBe(1);
  });
});

describe('Hostile input at every level', () => {
  /** A Proxy whose every trap counts; none may run. */
  function countingProxy(target: object, hits: string[]): object {
    const handler: ProxyHandler<object> = {};
    for (const trap of ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf'] as const) {
      (handler as Record<string, unknown>)[trap] = () => {
        hits.push(trap);
        return undefined;
      };
    }
    return new Proxy(target, handler);
  }

  /** Defines an accessor that counts reads. */
  function withAccessor<T extends object>(target: T, key: string, hits: string[]): T {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        hits.push(key);
        return 'x';
      },
    });
    return target;
  }

  it('runs no trap or accessor at any level of a start request', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const hits: string[] = [];
    const base = makeStartRequest();
    const hostile: unknown[] = [
      countingProxy({ ...base }, hits),
      { ...base, requiredCapabilities: countingProxy({ ...requiredCapabilities }, hits) },
      { ...base, requiredCapabilities: withAccessor({ ...requiredCapabilities }, 'filesystemScope', hits) },
      { ...base, seatOverride: countingProxy({ model: 'm' }, hits) },
      { ...base, seatOverride: withAccessor({ reason: 'r' }, 'model', hits) },
      { ...base, modelAssignment: countingProxy({ model: 'm' }, hits) },
      { ...base, modelAssignment: withAccessor({ model: 'm' }, 'agent', hits) },
      withAccessor({ ...base }, 'worktreePath', hits),
      { ...base, [Symbol('k')]: 1 },
    ];
    for (const request of hostile) {
      const result = await adapter.startSession(request as StartRunnerSessionRequest);
      expect(result.outcome).toBe('refused');
    }
    expect(hits).toEqual([]);
    expect(spawns).toEqual([]);
  });

  it('runs no trap or accessor at any level of a session ref', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const hits: string[] = [];
    const ref = { attemptId: 'att-1', sessionId: 's', worktreePath: '/lanes/att-1', runner: agyRecord() };
    const make = (extra: object): unknown[] => [
      countingProxy({ ...ref, ...extra }, hits),
      { ...ref, ...extra, runner: countingProxy(agyRecord(), hits) },
      { ...ref, ...extra, runner: withAccessor(agyRecord(), 'kind', hits) },
      withAccessor({ ...ref, ...extra }, 'worktreePath', hits),
      { ...ref, ...extra, [Symbol('k')]: 1 },
    ];
    for (const session of make({}) as RunnerSessionRef[]) {
      expect(await adapter.inspectSession(session)).toEqual(expect.objectContaining({ runnerReachable: 'unknown' }));
      expect(await adapter.inspectWorktreeRun(session as never)).toEqual(expect.objectContaining({ state: 'unknown' }));
    }
    for (const request of make({ gracePeriodSeconds: 1 })) {
      expect(await adapter.stopSession(request as never)).toEqual(expect.objectContaining({ outcome: 'refused' }));
      expect(await adapter.abortWorktreeRun(request as never)).toEqual(expect.objectContaining({ outcome: 'refused' }));
    }
    expect(hits).toEqual([]);
    expect(spawns).toEqual([]);
  });

  it('refuses empty segments, control characters and a leading dash in a start or recorded path', async () => {
    const lane = await makeFakeLane();
    const { port, spawns } = zeroSpawnExecutor();
    const adapter = new AgyRunnerAdapter({ executor: port, agyRunBin: lane.bin });
    const bad = ['/lanes//att-1', '/lanes/./att-1', '/lanes/att-1/', '/lanes/att\u00071', '/lanes/att\u007f1', '-/lanes/att-1', 'lanes/att-1', ''];
    for (const worktreePath of bad) {
      const started = await adapter.startSession(makeStartRequest({ worktreePath }));
      expect(started.outcome).toBe('refused');
      const ref = { attemptId: 'att-1', sessionId: 's', worktreePath, runner: agyRecord() };
      expect(await adapter.inspectSession(ref)).toEqual(expect.objectContaining({ runnerReachable: 'unknown' }));
      expect(await adapter.inspectWorktreeRun(ref)).toEqual(expect.objectContaining({ state: 'unknown' }));
    }
    expect(spawns).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Session and worktree calls against a worktree another attempt may hold
// ---------------------------------------------------------------------------

describe('AgyRunnerAdapter and its worktree wrapper on a shared worktree', () => {
  const HOME = '/srv/home/worktrees/run-1';
  const HELD = { outcome: 'refused', reason: 'Worktree is held by another agy attempt' };
  const UNREAD = { outcome: 'unknown', reason: 'The recorded attempt could not be read' };
  const NOTHING_OBSERVED = {
    runnerReachable: 'unknown',
    workspacePreparation: 'unprepared',
    workerCommand: 'not-started',
    completionReceipt: null,
    artifactsCollected: false,
  };

  const ref = () => ({ attemptId: 'att-1', worktreePath: HOME, runner: agyRecord() });
  const session = () => ({ ...ref(), sessionId: 'agy-att-1' });
  const stop = () => ({ ...session(), gracePeriodSeconds: 1 });
  const abort = () => ({ ...ref(), gracePeriodSeconds: 1 });

  /** An executor on which, by default, a lane runs in every worktree: status exits 3, abort exits 0. */
  function busyExecutor(statusExit = 3) {
    const commands: string[] = [];
    const executor: CommandExecutorPort = {
      async run(argv: readonly string[]) {
        commands.push(argv.join(' '));
        const exitCode = argv[1] === '--status' ? statusExit : 0;
        return { exitCode, signal: null, stdout: '', stderr: '' };
      },
    };
    return { executor, commands };
  }

  function direct(options: Partial<AgyRunnerAdapterOptions> = {}, statusExit = 3) {
    const { executor, commands } = busyExecutor(statusExit);
    const adapter = new AgyRunnerAdapter({ executor, agyRunBin: '/opt/agy-run', ...options });
    return { adapter, commands };
  }

  function wrapped(
    lookup?: AgyRunnerAdapterOptions['resolveActiveAttemptIdsForWorktree'],
    statusExit = 3,
  ) {
    const { adapter: real, commands } = direct({}, statusExit);
    const inner = {
      describeCapabilities: vi.fn(() => real.describeCapabilities()),
      describeRunner: vi.fn(() => agyRecord()),
      startSession: vi.fn<AgyCopyRunner['startSession']>(),
      inspectSession: vi.fn<AgyCopyRunner['inspectSession']>((value) => real.inspectSession(value)),
      stopSession: vi.fn<AgyCopyRunner['stopSession']>((value) => real.stopSession(value)),
      inspectWorktreeRun: vi.fn<AgyCopyRunner['inspectWorktreeRun']>((value) =>
        real.inspectWorktreeRun(value),
      ),
      abortWorktreeRun: vi.fn<AgyCopyRunner['abortWorktreeRun']>((value) =>
        real.abortWorktreeRun(value),
      ),
    } satisfies AgyCopyRunner;
    const transfer = {
      seed: vi.fn(async () => ({ status: 'seeded' as const, seedTree: 'a'.repeat(40) })),
      collect: vi.fn(async () => ({ status: 'applied' as const })),
      discard: vi.fn(async () => ({ status: 'discarded' as const })),
      exists: vi.fn(async () => ({ status: 'present' as const })),
    };
    const adapter = new AgyWorktreeRunnerAdapter({
      inner,
      transfer,
      agyRoot: '/srv/agy/worktrees',
      ...(lookup !== undefined ? { resolveActiveAttemptIdsForWorktree: lookup } : {}),
    });
    return { adapter, inner, transfer, commands };
  }

  /** Starts att-2 through the wrapper and leaves its inner start open until `end`. */
  async function holdSuccessorStart(harness: ReturnType<typeof wrapped>) {
    let end = (): void => undefined;
    harness.transfer.exists.mockResolvedValueOnce({ status: 'absent' } as never);
    const entered = new Promise<void>((resolve) => {
      harness.inner.startSession.mockImplementation(() => {
        resolve();
        return new Promise((done) => {
          end = () => done({ outcome: 'started', sessionId: 'conv-2', runner: agyRecord() });
        });
      });
    });
    const started = harness.adapter.startSession(
      makeStartRequest({ attemptId: 'att-2', worktreePath: HOME }),
    );
    await entered;
    return { started, end: () => end() };
  }

  const storedAttempt = (overrides: Partial<AttemptRecord>): AttemptRecord =>
    ({
      id: 'att-1',
      sessionId: 'agy-att-1',
      worktreePath: HOME,
      runner: agyRecord(),
      state: 'running',
      completionReceipt: null,
      ...overrides,
    }) as AttemptRecord;

  const receipt = (authoritative: boolean) =>
    ({ completionReceipt: { authoritative } }) as unknown as Partial<AttemptRecord>;

  it('does not probe or abort a successor lane when inspecting or stopping a finished or terminal attempt', async () => {
    const terminal: Partial<AttemptRecord>[] = [
      { state: 'cancelled' },
      { state: 'collected' },
      { state: 'ended', ...receipt(true) },
    ];
    for (const overrides of terminal) {
      const { adapter, commands } = direct({ resolveAttempt: () => storedAttempt(overrides) });
      await expect(adapter.inspectSession(session())).resolves.toMatchObject({
        workerCommand: 'ended',
        completionReceipt: { sessionId: 'agy-att-1', authoritative: true },
      });
      await expect(adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
      expect(commands).toEqual([]);
    }

    // The same calls do reach the lane while the stored attempt does not show an end.
    for (const overrides of [{ state: 'running' as const }, { state: 'ended' as const, ...receipt(false) }]) {
      const { adapter, commands } = direct({ resolveAttempt: () => storedAttempt(overrides) });
      await expect(adapter.inspectSession(session())).resolves.toMatchObject({ workerCommand: 'active' });
      await adapter.stopSession(stop());
      expect(commands).toEqual([
        `/opt/agy-run --status --dir ${HOME}`,
        `/opt/agy-run --abort --dir ${HOME}`,
      ]);
    }

    // A later attempt on the worktree ends an earlier session without a stored record.
    const later = direct({ resolveActiveAttemptIdsForWorktree: () => ['att-2'] });
    await expect(later.adapter.inspectSession(session())).resolves.toMatchObject({ workerCommand: 'ended' });
    await expect(later.adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
    expect(later.commands).toEqual([]);

    const lookup = vi.fn(async () => ['att-2']);
    const homed = wrapped(lookup);
    await expect(homed.adapter.inspectSession(session())).resolves.toMatchObject({ workerCommand: 'ended' });
    await expect(homed.adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
    expect(lookup.mock.calls).toEqual([[HOME], [HOME]]);
    expect(homed.transfer.exists).not.toHaveBeenCalled();
    expect(homed.transfer.discard).not.toHaveBeenCalled();
    expect(homed.inner.inspectSession).not.toHaveBeenCalled();
    expect(homed.inner.stopSession).not.toHaveBeenCalled();
  });

  it('refuses abortWorktreeRun when another active attempt holds the worktree', async () => {
    const lookup = vi.fn(async () => ['att-1', 'att-2']);
    const plain = direct({ resolveActiveAttemptIdsForWorktree: lookup });
    await expect(plain.adapter.abortWorktreeRun(abort())).resolves.toEqual(HELD);
    expect(plain.commands).toEqual([]);
    expect(lookup).toHaveBeenCalledWith(HOME);

    const homedLookup = vi.fn(async () => ['att-2']);
    const homed = wrapped(homedLookup);
    await expect(homed.adapter.abortWorktreeRun(abort())).resolves.toEqual(HELD);
    expect(homedLookup).toHaveBeenCalledWith(HOME);
    expect(homed.transfer.exists).not.toHaveBeenCalled();
    expect(homed.transfer.discard).not.toHaveBeenCalled();
    expect(homed.inner.abortWorktreeRun).not.toHaveBeenCalled();

    // A start in flight holds the worktree even when the stored attempts do not show it.
    const inFlight = wrapped(() => []);
    const successor = await holdSuccessorStart(inFlight);
    inFlight.transfer.exists.mockClear();
    await expect(inFlight.adapter.abortWorktreeRun(abort())).resolves.toEqual(HELD);
    expect(inFlight.transfer.exists).not.toHaveBeenCalled();
    expect(inFlight.inner.abortWorktreeRun).not.toHaveBeenCalled();
    successor.end();
    await expect(successor.started).resolves.toMatchObject({ outcome: 'started' });
    expect(inFlight.transfer.collect).toHaveBeenCalledTimes(1);

    // A start that begins while the copy is looked for is left alone as well.
    const racing = wrapped(() => []);
    let successorDuringLook: Awaited<ReturnType<typeof holdSuccessorStart>> | undefined;
    racing.transfer.exists.mockImplementationOnce(async () => {
      successorDuringLook = await holdSuccessorStart(racing);
      return { status: 'present' };
    });
    await expect(racing.adapter.abortWorktreeRun(abort())).resolves.toEqual(HELD);
    expect(racing.inner.abortWorktreeRun).not.toHaveBeenCalled();
    successorDuringLook?.end();
    await expect(successorDuringLook?.started).resolves.toMatchObject({ outcome: 'started' });
  });

  it('keeps inspectWorktreeRun truthful for running lanes and allows orphan abort when no active attempt exists', async () => {
    for (const ids of [[], ['att-2']]) {
      const { adapter } = direct({ resolveActiveAttemptIdsForWorktree: () => ids });
      await expect(adapter.inspectWorktreeRun(ref())).resolves.toEqual({
        state: 'running',
        sessionId: 'agy-att-1',
      });
      const homed = wrapped(() => ids);
      await expect(homed.adapter.inspectWorktreeRun(ref())).resolves.toMatchObject({ state: 'running' });
      expect(homed.transfer.discard).not.toHaveBeenCalled();
    }

    const orphanLookup = vi.fn(() => []);
    const orphan = direct({ resolveActiveAttemptIdsForWorktree: orphanLookup });
    await expect(orphan.adapter.abortWorktreeRun(abort())).resolves.toMatchObject({ outcome: 'aborted' });
    expect(orphan.commands).toEqual([`/opt/agy-run --abort --dir ${HOME}`]);
    expect(orphanLookup.mock.calls).toEqual([[HOME]]);

    const homedLookup = vi.fn(() => []);
    const homedOrphan = wrapped(homedLookup);
    await expect(homedOrphan.adapter.abortWorktreeRun(abort())).resolves.toMatchObject({ outcome: 'aborted' });
    expect(homedOrphan.inner.abortWorktreeRun).toHaveBeenCalledTimes(1);
    expect(homedOrphan.transfer.discard).toHaveBeenCalledTimes(1);
    expect(homedLookup.mock.calls).toEqual([[HOME]]);

    const successor = wrapped();
    const held = await holdSuccessorStart(successor);
    await expect(successor.adapter.inspectWorktreeRun(ref())).resolves.toEqual({
      state: 'running',
      sessionId: 'agy-att-2',
    });
    held.end();
    await held.started;
  });

  it('fails closed when active-attempt worktree lookup throws or returns an invalid value', async () => {
    let trapped = 0;
    const trap = (): never => {
      trapped += 1;
      throw new Error('trap');
    };
    const getterArray: unknown[] = [];
    Object.defineProperty(getterArray, 0, { enumerable: true, get: trap });
    const proxied = new Proxy(['att-1'], { get: trap, ownKeys: trap, getPrototypeOf: trap });
    const answers: readonly (() => unknown)[] = [
      () => {
        throw new Error('lookup');
      },
      () => Promise.reject(new Error('lookup')),
      () => null,
      () => undefined,
      () => Promise.resolve(null),
      () => ({}),
      () => 42,
      () => 'att-1',
      // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
      () => ['att-1', , 'att-1'],
      () => proxied,
      () => getterArray,
      () => ({ length: 1_000_000_000, 0: 'att-1' }),
      () => new Array(1_000_000_000),
      () => Array.from({ length: 65 }, () => 'att-1'),
      () => [7],
      () => [''],
      () => Object.assign(['att-1'], { constructor: 'x' }),
    ];
    for (const answer of answers) {
      const lookup = answer as NonNullable<AgyRunnerAdapterOptions['resolveActiveAttemptIdsForWorktree']>;
      const plain = direct({ resolveActiveAttemptIdsForWorktree: lookup });
      await expect(plain.adapter.inspectSession(session())).resolves.toEqual(NOTHING_OBSERVED);
      await expect(plain.adapter.stopSession(stop())).resolves.toEqual(UNREAD);
      await expect(plain.adapter.abortWorktreeRun(abort())).resolves.toEqual(UNREAD);
      expect(plain.commands).toEqual([]);

      const homed = wrapped(lookup);
      await expect(homed.adapter.inspectSession(session())).resolves.toEqual(NOTHING_OBSERVED);
      await expect(homed.adapter.stopSession(stop())).resolves.toEqual(UNREAD);
      await expect(homed.adapter.abortWorktreeRun(abort())).resolves.toEqual(UNREAD);
      expect(homed.transfer.exists).not.toHaveBeenCalled();
      expect(homed.commands).toEqual([]);
    }
    expect(trapped).toBe(0);
  });

  it('accepts 64 active ids that all name the asking attempt', async () => {
    const lookup = vi.fn(() => Array.from({ length: 64 }, () => 'att-1'));
    const { adapter, commands } = direct({ resolveActiveAttemptIdsForWorktree: lookup });
    await expect(adapter.abortWorktreeRun(abort())).resolves.toMatchObject({ outcome: 'aborted' });
    expect(commands).toEqual([`/opt/agy-run --abort --dir ${HOME}`]);
    expect(lookup.mock.calls).toEqual([[HOME]]);
  });

  it('reports neither ended nor terminated for a shared worktree on which a lane runs', async () => {
    const shared = () => ['att-1', 'att-2'];
    const unsure = { outcome: 'unknown', reason: 'Worktree is held by another agy attempt' };
    const plain = direct({ resolveActiveAttemptIdsForWorktree: shared });
    await expect(plain.adapter.inspectSession(session())).resolves.toEqual(NOTHING_OBSERVED);
    await expect(plain.adapter.stopSession(stop())).resolves.toEqual(unsure);
    expect(plain.commands.filter((command) => command.includes('--abort'))).toEqual([]);

    const homed = wrapped(shared);
    await expect(homed.adapter.inspectSession(session())).resolves.toEqual(NOTHING_OBSERVED);
    await expect(homed.adapter.stopSession(stop())).resolves.toEqual(unsure);
    expect(homed.inner.stopSession).not.toHaveBeenCalled();
    expect(homed.transfer.discard).not.toHaveBeenCalled();
  });

  it('ends a session on a shared worktree once nothing runs there, without an abort or a discard', async () => {
    const shared = () => ['att-1', 'att-2'];
    for (const harness of [direct({ resolveActiveAttemptIdsForWorktree: shared }, 0), wrapped(shared, 0)]) {
      await expect(harness.adapter.inspectSession(session())).resolves.toMatchObject({ workerCommand: 'ended' });
      await expect(harness.adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
      expect(harness.commands.filter((command) => command.includes('--abort'))).toEqual([]);
      if ('transfer' in harness) expect(harness.transfer.discard).not.toHaveBeenCalled();
    }
  });

  it('keeps the copy of a finished session while a lane runs, or may run, in it', async () => {
    const finished = { ...session(), sessionId: 'conv-9' };
    for (const statusExit of [3, 1]) {
      const homed = wrapped(() => [], statusExit);
      await expect(homed.adapter.inspectSession(finished)).resolves.toEqual(NOTHING_OBSERVED);
      await expect(
        homed.adapter.stopSession({ ...finished, gracePeriodSeconds: 1 }),
      ).resolves.toMatchObject({ outcome: 'still-running' });
      await expect(homed.adapter.inspectWorktreeRun(ref())).resolves.not.toMatchObject({ state: 'idle' });
      expect(homed.transfer.discard).not.toHaveBeenCalled();
    }

    const idle = wrapped(() => [], 0);
    await expect(idle.adapter.inspectSession(finished)).resolves.toMatchObject({ workerCommand: 'ended' });
    expect(idle.transfer.discard).toHaveBeenCalledTimes(1);
  });

  it('treats a terminal attempt as over whatever session id it recorded', async () => {
    for (const sessionId of [null, 'conv-2']) {
      for (const overrides of [
        { state: 'cancelled' as const },
        { state: 'collected' as const },
        { state: 'ended' as const, ...receipt(true) },
      ]) {
        const { adapter, commands } = direct({ resolveAttempt: () => storedAttempt({ ...overrides, sessionId }) });
        await expect(adapter.inspectSession(session())).resolves.toMatchObject({ workerCommand: 'ended' });
        await expect(adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
        expect(commands).toEqual([]);
      }
    }
  });

  it('does not report a start in flight on a copy as ended, and stops it once its copy is seeded', async () => {
    const own = { ...session(), attemptId: 'att-2', sessionId: 'agy-att-2' };
    for (const ids of [['att-9'], ['att-2', 'att-9']]) {
      // Status answers idle, as it does once the abort has ended the lane.
      const lookup = vi.fn(() => ids);
      const homed = wrapped(lookup, 0);
      const held = await holdSuccessorStart(homed);
      await expect(homed.adapter.inspectSession(own)).resolves.toMatchObject({ workerCommand: 'active' });
      expect(lookup.mock.calls).toEqual([[HOME]]);
      lookup.mockClear();
      await expect(
        homed.adapter.stopSession({ ...own, gracePeriodSeconds: 1 }),
      ).resolves.toMatchObject({ outcome: 'terminated' });
      expect(lookup).toHaveBeenCalledWith(HOME);
      expect(homed.inner.stopSession).toHaveBeenCalledTimes(1);
      held.end();
      // The stop was recorded on the start, so its edits are not brought back.
      await expect(held.started).resolves.toMatchObject({ outcome: 'refused' });
      expect(homed.transfer.collect).not.toHaveBeenCalled();
    }
  });

  it('does not abort or discard for a start that ended while its copy was looked for', async () => {
    const own = { ...stop(), attemptId: 'att-2', sessionId: 'agy-att-2' };
    for (const ids of [['att-9'], ['att-2', 'att-9']]) {
      for (const [statusExit, outcome] of [[3, 'unknown'], [0, 'terminated']] as const) {
        const homed = wrapped(() => ids, statusExit);
        const held = await holdSuccessorStart(homed);
        homed.transfer.exists.mockImplementationOnce(async () => {
          held.end();
          await held.started;
          return { status: 'present' as const };
        });
        await expect(homed.adapter.stopSession(own)).resolves.toMatchObject({ outcome });
        expect(homed.inner.stopSession).not.toHaveBeenCalled();
        // The one discard is the start's own, after it collected.
        expect(homed.transfer.discard).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('does not abort when the records change while the copy is looked for', async () => {
    const cases = [
      { after: () => ['att-9'], outcome: 'terminated' },
      { after: () => ['att-1', 'att-9'], outcome: 'unknown' },
      {
        after: (): string[] => {
          throw new Error('lookup');
        },
        outcome: 'unknown',
      },
    ];
    for (const { after, outcome } of cases) {
      let answer = (): string[] => [];
      const homed = wrapped(() => answer());
      homed.transfer.exists.mockImplementationOnce(async () => {
        answer = after;
        return { status: 'present' as const };
      });
      await expect(homed.adapter.stopSession(stop())).resolves.toMatchObject({ outcome });
      expect(homed.inner.stopSession).not.toHaveBeenCalled();
      expect(homed.transfer.discard).not.toHaveBeenCalled();
    }
  });

  it('keeps the copy when another attempt takes the worktree while the lane is stopped', async () => {
    for (const after of [['att-9'], ['att-1', 'att-9']]) {
      let ids: string[] = [];
      const homed = wrapped(() => ids, 0);
      homed.inner.stopSession.mockImplementationOnce(async () => {
        ids = after;
        return { outcome: 'terminated', endedAtIso: new Date(0).toISOString() } as never;
      });
      await expect(homed.adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
      expect(homed.transfer.discard).not.toHaveBeenCalled();
    }
  });

  it('keeps the copy of a start that ran and ended while the lane was stopped', async () => {
    const homed = wrapped(() => [], 0);
    homed.inner.startSession.mockResolvedValue({ outcome: 'unknown', reason: 'lost' } as never);
    homed.inner.stopSession.mockImplementationOnce(async () => {
      homed.transfer.exists.mockResolvedValueOnce({ status: 'absent' } as never);
      await homed.adapter.startSession(makeStartRequest({ attemptId: 'att-2', worktreePath: HOME }));
      return { outcome: 'terminated', endedAtIso: new Date(0).toISOString() } as never;
    });
    await expect(homed.adapter.stopSession(stop())).resolves.toMatchObject({ outcome: 'terminated' });
    expect(homed.inner.startSession).toHaveBeenCalledTimes(1);
    expect(homed.transfer.discard).not.toHaveBeenCalled();
  });

  it('does not report a start that has not seeded its copy as terminated on a shared worktree', async () => {
    const own = { ...stop(), attemptId: 'att-2', sessionId: 'agy-att-2' };
    for (const ids of [['att-9'], ['att-2', 'att-9']]) {
      const homed = wrapped(() => ids, 0);
      let seeded = (): void => undefined;
      homed.transfer.exists.mockResolvedValueOnce({ status: 'absent' } as never);
      homed.transfer.seed.mockImplementationOnce(
        () =>
          new Promise((done) => {
            seeded = () => done({ status: 'seeded', seedTree: 'a'.repeat(40) });
          }),
      );
      homed.inner.startSession.mockResolvedValue({ outcome: 'started', sessionId: 'conv-2' });
      const started = homed.adapter.startSession(
        makeStartRequest({ attemptId: 'att-2', worktreePath: HOME }),
      );
      await vi.waitFor(() => expect(homed.transfer.seed).toHaveBeenCalled());
      await expect(homed.adapter.stopSession(own)).resolves.toMatchObject({ outcome: 'unknown' });
      seeded();
      await expect(started).resolves.toMatchObject({ outcome: 'started' });
    }
  });

  it('refuses reserved keys, accessors and proxies on agy session and worktree requests', async () => {
    let trapped = 0;
    const trap = (): never => {
      trapped += 1;
      throw new Error('trap');
    };
    const withKey = (base: object, key: string): object =>
      Object.defineProperty({ ...base }, key, { value: { polluted: true }, enumerable: true });
    const bad: readonly ((base: object) => unknown)[] = [
      () => null,
      () => undefined,
      () => [],
      () => ({ length: 1_000_000_000 }),
      (base) => ({ ...base, length: 1_000_000_000 }),
      (base) => withKey(base, '__proto__'),
      (base) => withKey(base, 'constructor'),
      (base) => withKey(base, 'prototype'),
      (base) => ({ ...base, runner: withKey(agyRecord(), '__proto__') }),
      (base) => Object.defineProperty({ ...base }, 'attemptId', { enumerable: true, get: trap }),
      (base) => new Proxy(base, { get: trap, ownKeys: trap, getPrototypeOf: trap, has: trap }),
      (base) => ({ ...base, attemptId: 1 }),
      (base) => ({ ...base, worktreePath: 1 }),
    ];
    const lookup = vi.fn(() => []);
    const resolveAttempt = vi.fn(() => null);
    const plain = direct({ resolveActiveAttemptIdsForWorktree: lookup, resolveAttempt });
    const homed = wrapped(lookup);
    for (const make of bad) {
      for (const adapter of [plain.adapter, homed.adapter]) {
        await expect(adapter.inspectSession(make(session()) as never)).resolves.toEqual(NOTHING_OBSERVED);
        await expect(adapter.inspectWorktreeRun(make(ref()) as never)).resolves.toMatchObject({
          state: 'unknown',
        });
        await expect(adapter.stopSession(make(stop()) as never)).resolves.toMatchObject({
          outcome: 'refused',
        });
        await expect(adapter.abortWorktreeRun(make(abort()) as never)).resolves.toMatchObject({
          outcome: 'refused',
        });
      }
    }
    expect(trapped).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    expect(plain.commands).toEqual([]);
    expect(homed.commands).toEqual([]);
    expect(homed.transfer.exists).not.toHaveBeenCalled();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('hands the worktree lookup to the runner built for a recorded agy host', async () => {
    const { executor, commands } = busyExecutor();
    const lookup = vi.fn(async () => ['att-2']);
    const selected = new RunnerForAttemptAdapter({
      hosts: { 'agy-lanes': { roles: ['lane-runner'], runner: { kind: 'agy' } } },
      legacyRunner: direct().adapter,
      agyExecutorForHost: () => executor,
      resolveActiveAttemptIdsForWorktree: lookup,
    }).runnerForAttempt({ runner: agyRecord({ hostName: 'agy-lanes' }) });

    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    await expect(selected.runner.abortWorktreeRun?.(abort())).resolves.toEqual(HELD);
    expect(lookup).toHaveBeenCalledWith(HOME);
    expect(commands).toEqual([]);
  });
});
