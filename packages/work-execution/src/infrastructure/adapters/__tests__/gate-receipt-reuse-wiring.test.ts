// KS2c: the gate reuses a recorded receipt when every key component is equal, with the real store and the real readers.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import {
  GatePredicateAdapter,
  readGateDeclaredEnvironmentDigest,
  readGateToolchainVersions,
} from '../GatePredicateAdapter.adapter.js';
import type { GatePredicateAdapterOptions } from '../GatePredicateAdapter.adapter.js';
import { GateReceiptReuseAdapter } from '../GateReceiptReuseAdapter.adapter.js';
import { HOST_ROUND_SCRIPT, WORKTREE_ROUND_SCRIPT } from '../WorktreeProbeBatch.helper.js';
import type {
  FindGateReceiptResult,
  GateReceiptReusePort,
  RecordGateReceiptRequest,
  RecordGateReceiptResult,
} from '../../../application/ports/out/GateReceiptReusePort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GatePredicateResult,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type { GateReceiptKey } from '../../../domain/gate-receipt-key.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const WORKTREE = '/lanes/reuse-wiring';
const DECLARED_VALUE = 'declared-value-ZZZ-9137';
/** `hexagen`/`turbo` are project dependencies: the probe names their binary in the worktree's `node_modules/.bin`. */
const HEXAGEN_BIN = join(WORKTREE, 'node_modules/.bin/hexagen');
const TURBO_BIN = join(WORKTREE, 'node_modules/.bin/turbo');

interface Call {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

const LOCK_DIGEST = 'e'.repeat(64);
const record = (tag: string, rc: number, text: string): string =>
  `${tag} ${rc} ${Buffer.byteLength(text, 'utf8')} ${Buffer.from(text, 'utf8').toString('base64')}\n`;

/** Answers git, the four version probes, `cat turbo.json`, `printenv` and the gate command itself. */
class ScriptedExecutor implements CommandExecutorPort {
  readonly calls: Call[] = [];
  readonly gateRuns: string[] = [];
  treeHash = TREE;
  versions: Record<string, string> = {
    node: 'v22.23.3',
    yarn: '4.12.0',
    [HEXAGEN_BIN]: 'hexagen 1.2.3',
    [TURBO_BIN]: 'turbo 2.5.4',
  };
  turboJson: string | null = JSON.stringify({ tasks: { build: { env: ['DECLARED_ONE'] } } });
  hostValues: Record<string, string> = { DECLARED_ONE: DECLARED_VALUE };
  failingProbes = new Set<string>();
  throwEverything = false;
  gateExit: Record<string, number> = {};
  /** The worktree's dependency state file: true unless a test removes it. */
  stateFilePresent = true;

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    if (this.throwEverything) {
      throw new Error('executor crashed');
    }
    this.calls.push({ argv, options });
    if (argv[0] === 'sh' && argv[1] === '-c' && (argv[2] === WORKTREE_ROUND_SCRIPT || argv[2] === HOST_ROUND_SCRIPT)) {
      return this.batchRound(argv);
    }
    const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    // A receipt-input probe runs inside the worktree through the `cd` wrapper:
    // its real command starts after the `--` that ends env's options.
    if (argv[0] === '/usr/bin/env' && argv[1] === '-C') {
      const inner = argv.slice(4);
      if (this.failingProbes.has(inner.join(' '))) {
        return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', error: 'timed out' };
      }
      const head = inner[0] ?? '';
      if (inner[1] === '--version' && this.versions[head] !== undefined) {
        return ok((this.versions[head] ?? '') + '\n');
      }
      if (head === 'cat') {
        return this.turboJson === null
          ? { exitCode: 1, signal: null, stdout: '', stderr: 'no such file' }
          : ok(this.turboJson);
      }
      if (head === 'printenv') {
        const value = this.hostValues[inner[1] ?? ''];
        return value === undefined
          ? { exitCode: 1, signal: null, stdout: '', stderr: '' }
          : ok(value + '\n');
      }
      return { exitCode: 127, signal: null, stdout: '', stderr: 'not found' };
    }
    const head = argv[0] ?? '';
    if (argv.includes('git')) {
      if (argv.includes('--verify')) {
        return ok(this.treeHash + '\n');
      }
      if (argv.includes('rev-parse')) {
        return ok(HEAD + '\n');
      }
      return ok(argv.includes('rev-list') ? '2\n' : '');
    }
    // The environment probe is not a gate run; it never counts.
    if (head === 'test' || head === 'find') {
      // The yarn-project probe (`-a`): this fixture worktree is a yarn project.
      if (argv.includes('-a')) {
        return ok('');
      }
      return this.stateFilePresent
        ? ok('')
        : { exitCode: 1, signal: null, stdout: '', stderr: '' };
    }
    // After `fleet-gate <worktree>` comes the declared gate-slot prefix (env, two settings, the wrapper) or the command.
    const rest = argv.slice(argv.indexOf('fleet-gate') + 2);
    const name = (rest[0] === '/usr/bin/env' ? rest[4] : rest[0]) ?? '';
    this.gateRuns.push(name);
    return { exitCode: this.gateExit[name] ?? 0, signal: null, stdout: '', stderr: '' };
  }

  /** The batched receipt-input rounds (PF1), answered from the same fixtures the per-call probes used. */
  private batchRound(argv: readonly string[]): CommandRunResult {
    const reply = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    const failing = (probe: string): boolean => this.failingProbes.has(probe);
    const args = argv.slice(4);
    if (argv[2] === WORKTREE_ROUND_SCRIPT) {
      const [, , expectedLock, expectedTurbo, , , candidate] = args;
      let out = record('TR', candidate === '-' ? 1 : 0, this.treeHash + '\n');
      out += record('HD', 0, HEAD + '\n');
      out += record('LK', 0, LOCK_DIGEST);
      if (expectedLock === LOCK_DIGEST) {
        out += record('TH', 0, '');
      } else {
        const version = (tag: string, key: string, probe: string): string =>
          failing(probe) ? record(tag, 1, '') : record(tag, 0, (this.versions[key] ?? '') + '\n');
        out += version('YV', 'yarn', 'yarn --version');
        out += version('HV', HEXAGEN_BIN, HEXAGEN_BIN + ' --version');
        out += version('TV', TURBO_BIN, TURBO_BIN + ' --version');
      }
      const turbo = this.turboJson;
      const turboProbe = 'cat ' + join(WORKTREE, 'turbo.json');
      if (turbo === null || failing(turboProbe)) {
        out += record('TD', 1, '') + record('TJ', 1, '');
      } else {
        const digest = createHash('sha256').update(turbo).digest('hex');
        out += record('TD', 0, digest);
        out += expectedTurbo === HEAD + ':' + digest ? record('TX', 0, '') : record('TJ', 0, turbo);
      }
      return reply(out + 'END\n');
    }
    // The host round names the worktree it reads `node --version` in right after the node flag.
    const [want, round, ...names] = args;
    expect(round).toBe(WORKTREE);
    let out = '';
    if (want === 'node') {
      out += failing('node --version') ? record('NV', 1, '') : record('NV', 0, (this.versions['node'] ?? '') + '\n');
    }
    for (const name of names) {
      const value = this.hostValues[name];
      out +=
        failing('printenv ' + name) ? record('EV', 2, '')
        : value === undefined ? record('EV', 1, '')
        : record('EV', 0, value + '\n');
    }
    return reply(out + 'END\n');
  }
}

const cleanDiff: LaneDiffCheckPort = { checkLaneDiff: async () => ({ outcome: 'clean' }) };

function requestWith(commands: ReadonlyArray<readonly string[]>): EvaluateGatePredicatesRequest {
  return {
    attemptId: 'attempt-1',
    worktreePath: WORKTREE,
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
  };
}

function adapterOver(
  executor: CommandExecutorPort,
  store: GateReceiptReusePort,
  slots: number | undefined = undefined,
  overrides: Partial<GatePredicateAdapterOptions> = {},
): GatePredicateAdapter {
  return new GatePredicateAdapter({
    executorForRecordedHost: () => ({
      ok: true,
      executor,
      hostSpec: {
        transport: 'local',
        runner: {
          kind: 'opencode',
          port: 4096,
          ...(slots === undefined ? {} : { gateSlot: { path: '/usr/local/bin/gate-slot', slots } }),
        },
      },
    }),
    laneDiffCheckFor: () => cleanDiff,
    receiptReuse: {
      port: store,
      toolchainVersions: readGateToolchainVersions,
      declaredEnvironmentDigest: readGateDeclaredEnvironmentDigest,
    },
    ...overrides,
  });
}

function commandResults(result: EvaluateGatePredicatesResult): GatePredicateResult[] {
  expect(result.outcome).toBe('evaluated');
  if (result.outcome !== 'evaluated') {
    throw new Error('expected evaluated');
  }
  return result.results.slice(2);
}

/** The real in-memory store, remembering the keys it recorded. */
class SpyStore implements GateReceiptReusePort {
  readonly inner = new GateReceiptReuseAdapter();
  readonly recorded: GateReceiptKey[] = [];
  finds = 0;
  findGateReceipt(key: GateReceiptKey): Promise<FindGateReceiptResult> {
    this.finds += 1;
    return this.inner.findGateReceipt(key);
  }
  async recordGateReceipt(request: RecordGateReceiptRequest): Promise<RecordGateReceiptResult> {
    const result = await this.inner.recordGateReceipt(request);
    if (result.outcome === 'recorded') {
      this.recorded.push(request.key);
    }
    return result;
  }
}

const GATE = ['gate-a'];

describe('gate receipt reuse wiring (KS2c)', () => {
  it('reuses an equal key and skips the run', async () => {
    const store = new SpyStore();
    const executor = new ScriptedExecutor();
    const adapter = adapterOver(executor, store);
    const first = commandResults(await adapter.evaluateGatePredicates(requestWith([GATE])));
    expect(first[0]).toMatchObject({ verdict: 'pass', detail: 'exit 0' });
    const second = commandResults(await adapter.evaluateGatePredicates(requestWith([GATE])));
    expect(executor.gateRuns).toEqual(['gate-a']);
    expect(second[0]).toMatchObject({ verdict: 'pass', exitCode: 0, durationMs: 0 });
    expect(second[0]?.detail.startsWith('reused receipt: ')).toBe(true);
  });

  it('misses on a changed tree, definition, toolchain or declared environment', async () => {
    const store = new SpyStore();
    await adapterOver(new ScriptedExecutor(), store).evaluateGatePredicates(requestWith([GATE]));
    expect(store.recorded).toHaveLength(1);

    const changedTree = new ScriptedExecutor();
    changedTree.treeHash = 'd'.repeat(40);
    await adapterOver(changedTree, store).evaluateGatePredicates(requestWith([GATE]));
    expect(changedTree.gateRuns).toEqual(['gate-a']);

    const changedDefinition = new ScriptedExecutor();
    await adapterOver(changedDefinition, store).evaluateGatePredicates(requestWith([['gate-a', '--changed']]));
    expect(changedDefinition.gateRuns).toEqual(['gate-a']);

    const changedToolchain = new ScriptedExecutor();
    changedToolchain.versions.node = 'v24.0.0';
    await adapterOver(changedToolchain, store).evaluateGatePredicates(requestWith([GATE]));
    expect(changedToolchain.gateRuns).toEqual(['gate-a']);

    const changedEnvironment = new ScriptedExecutor();
    changedEnvironment.hostValues["DECLARED_ONE"] = 'another declared value';
    await adapterOver(changedEnvironment, store).evaluateGatePredicates(requestWith([GATE]));
    expect(changedEnvironment.gateRuns).toEqual(['gate-a']);

    // The unchanged baseline is still reused.
    const unchanged = new ScriptedExecutor();
    await adapterOver(unchanged, store).evaluateGatePredicates(requestWith([GATE]));
    expect(unchanged.gateRuns).toEqual([]);
  });

  it('misses when the store is unreadable', async () => {
    const broken: GateReceiptReusePort = {
      findGateReceipt: async () => {
        throw new Error('store unreadable');
      },
      recordGateReceipt: async () => {
        throw new Error('store unreadable');
      },
    };
    const executor = new ScriptedExecutor();
    const results = commandResults(await adapterOver(executor, broken).evaluateGatePredicates(requestWith([GATE])));
    expect(executor.gateRuns).toEqual(['gate-a']);
    expect(results[0]).toMatchObject({ verdict: 'pass', detail: 'exit 0' });
  });

  it('records the reuse in the recorded receipt', async () => {
    const store = new SpyStore();
    const executor = new ScriptedExecutor();
    const adapter = adapterOver(executor, store);
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    const reused = commandResults(await adapter.evaluateGatePredicates(requestWith([GATE])));
    expect(reused[0]?.detail.startsWith('reused receipt: ')).toBe(true);
    expect(store.recorded).toHaveLength(1);
    const key = store.recorded[0];
    if (key === undefined) {
      throw new Error('expected a recorded key');
    }
    const found = await store.inner.findGateReceipt(key);
    expect(found).toMatchObject({ outcome: 'hit', verdict: 'pass' });
    if (found.outcome === 'hit') {
      expect(reused[0]?.detail).toBe('reused receipt: ' + found.receiptRef);
    }
  });

  it('keeps the first non-pass in declared order with a mix of reused and fresh predicates', async () => {
    for (const slots of [undefined, 3]) {
      const store = new SpyStore();
      await adapterOver(new ScriptedExecutor(), store, slots).evaluateGatePredicates(requestWith([['gate-a']]));
      const executor = new ScriptedExecutor();
      executor.gateExit['gate-b'] = 1;
      const results = commandResults(
        await adapterOver(executor, store, slots).evaluateGatePredicates(requestWith([['gate-a'], ['gate-b']])),
      );
      expect(executor.gateRuns).toEqual(['gate-b']);
      expect(results.map((result) => result.name)).toEqual(['command 1: gate-a', 'command 2: gate-b']);
      expect(results.map((result) => result.verdict)).toEqual(['pass', 'fail']);
      expect(results[0]?.detail.startsWith('reused receipt: ')).toBe(true);
      expect(results.find((result) => result.verdict !== 'pass')?.name).toBe('command 2: gate-b');
    }
  });

  it('cached receipt pass skips ensureEnvironment', async () => {
    const store = new SpyStore();
    await adapterOver(new ScriptedExecutor(), store).evaluateGatePredicates(requestWith([GATE]));
    expect(store.recorded).toHaveLength(1);
    // The state file is now absent. A cached passing receipt is returned
    // before the environment check, so yarn install is never started and the
    // command is not run again.
    const executor = new ScriptedExecutor();
    executor.stateFilePresent = false;
    const results = commandResults(
      await adapterOver(executor, store).evaluateGatePredicates(requestWith([GATE])),
    );
    expect(results[0]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    expect(results[0]?.detail.startsWith('reused receipt: ')).toBe(true);
    expect(results[0]?.cause).toBeUndefined();
    expect(executor.gateRuns).toEqual([]);
    expect(executor.calls.some((call) => call.argv[0] === 'test')).toBe(false);
    expect(executor.calls.some((call) => call.argv.includes('--immutable'))).toBe(false);
  });

  it('refuses a worktree path that is not absolute as an unusable request, running nothing', async () => {
    for (const worktreePath of ['-uX', 'rel/dir', '.', '--', './x']) {
      const executor = new ScriptedExecutor();
      const result = await adapterOver(executor, new SpyStore()).evaluateGatePredicates({
        ...requestWith([GATE]),
        worktreePath,
      });
      expect(result).toEqual({ outcome: 'unavailable', reason: 'gate predicate request is malformed' });
      expect(executor.calls).toEqual([]);
    }
  });

  it('never throws on runtime input', async () => {
    const store = new SpyStore();
    const adapter = adapterOver(new ScriptedExecutor(), store);
    for (const malformed of [null, undefined, {}, { ...requestWith([GATE]), spec: null }]) {
      const result = await adapter.evaluateGatePredicates(malformed as unknown as EvaluateGatePredicatesRequest);
      expect(result).toEqual({ outcome: 'unavailable', reason: 'gate predicate request is malformed' });
    }

    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error('hostile read');
        },
        getOwnPropertyDescriptor: () => {
          throw new Error('hostile descriptor');
        },
      },
    );
    const hostileProviders: Array<Partial<GatePredicateAdapterOptions['receiptReuse']>> = [
      { toolchainVersions: async () => hostile },
      { declaredEnvironmentDigest: async () => hostile },
      {
        toolchainVersions: async () => {
          throw new Error('provider threw');
        },
      },
    ];
    for (const provider of hostileProviders) {
      const executor = new ScriptedExecutor();
      const results = commandResults(
        await adapterOver(executor, store, undefined, {
          receiptReuse: {
            port: store,
            toolchainVersions: readGateToolchainVersions,
            declaredEnvironmentDigest: readGateDeclaredEnvironmentDigest,
            ...provider,
          },
        }).evaluateGatePredicates(requestWith([GATE])),
      );
      expect(executor.gateRuns).toEqual(['gate-a']);
      expect(results[0]).toMatchObject({ verdict: 'pass', detail: 'exit 0' });
    }

    for (const turboJson of ['{"tasks": ', '[]', '{"tasks":{"build":{"env":[]}}}']) {
      const executor = new ScriptedExecutor();
      executor.turboJson = turboJson;
      const results = commandResults(
        await adapterOver(executor, store).evaluateGatePredicates(requestWith([GATE])),
      );
      expect(executor.gateRuns).toEqual(['gate-a']);
      expect(results[0]).toMatchObject({ verdict: 'pass', detail: 'exit 0' });
    }

    const crashing = new ScriptedExecutor();
    crashing.throwEverything = true;
    const crashed = await adapterOver(crashing, store).evaluateGatePredicates(requestWith([GATE]));
    if (crashed.outcome === 'evaluated') {
      expect(crashed.results.some((result) => result.kind === 'command' && result.verdict === 'pass')).toBe(false);
    } else {
      expect(crashed.outcome).toBe('unavailable');
    }
  });

  it('guards every receipt-input call', async () => {
    const executor = new ScriptedExecutor();
    await adapterOver(executor, new SpyStore()).evaluateGatePredicates(requestWith([GATE]));
    const probes = executor.calls.filter((call) => {
      const inner = call.argv[0] === '/usr/bin/env' && call.argv[1] === '-C' ? call.argv.slice(4) : call.argv;
      return call.argv[2] === WORKTREE_ROUND_SCRIPT || call.argv[2] === HOST_ROUND_SCRIPT || inner[1] === '--version' || inner[0] === 'cat' || inner[0] === 'printenv';
    });
    // PF1: one round for the worktree and one for the host, instead of six probes.
    expect(probes).toHaveLength(2);
    expect(probes.every((call) => call.argv[2] === WORKTREE_ROUND_SCRIPT || call.argv[2] === HOST_ROUND_SCRIPT)).toBe(true);
    for (const call of probes) {
      expect(typeof call.options?.timeoutMs).toBe('number');
      expect(typeof call.options?.maxBufferBytes).toBe('number');
    }

    // A probe that timed out is a miss: the command runs again and no receipt is reused.
    const store = new SpyStore();
    await adapterOver(new ScriptedExecutor(), store).evaluateGatePredicates(requestWith([GATE]));
    const slow = new ScriptedExecutor();
    slow.failingProbes.add('printenv DECLARED_ONE');
    const results = commandResults(await adapterOver(slow, store).evaluateGatePredicates(requestWith([GATE])));
    expect(slow.gateRuns).toEqual(['gate-a']);
    expect(results[0]?.detail).toBe('exit 0');
  });

  it('serves a second evaluation of the same worktree from one round and no host round (PF1)', async () => {
    const executor = new ScriptedExecutor();
    const adapter = adapterOver(executor, new SpyStore());
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    const rounds = (): number => executor.calls.filter((call) => call.argv[2] === WORKTREE_ROUND_SCRIPT || call.argv[2] === HOST_ROUND_SCRIPT).length;
    expect(rounds()).toBe(2);
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    expect(rounds()).toBe(3);
    expect(executor.calls.some((call) => call.argv[0] === '/usr/bin/env')).toBe(false);
  });

  it('records one receipt per key', async () => {
    const store = new SpyStore();
    const executor = new ScriptedExecutor();
    const adapter = adapterOver(executor, store);
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    expect(store.recorded).toHaveLength(1);
    const key = store.recorded[0];
    if (key === undefined) {
      throw new Error('expected a recorded key');
    }
    const before = await store.inner.findGateReceipt(key);
    const again = await store.inner.recordGateReceipt({ key, verdict: 'pass', receiptRef: 'gate-pass:another' });
    expect(again).toEqual({ outcome: 'already-recorded' });
    await expect(store.inner.findGateReceipt(key)).resolves.toEqual(before);
  });

  it('an unreadable component is a miss, never a reuse', async () => {
    const store = new SpyStore();
    await adapterOver(new ScriptedExecutor(), store).evaluateGatePredicates(requestWith([GATE]));

    const unreadable: Array<[string, (executor: ScriptedExecutor) => void]> = [
      ['toolchain', (executor) => executor.failingProbes.add('yarn --version')],
      ['toolchain without a digit', (executor) => (executor.versions[TURBO_BIN] = 'turbo unknown')],
      ['environment file', (executor) => (executor.turboJson = null)],
      ['environment value', (executor) => executor.failingProbes.add('printenv DECLARED_ONE')],
    ];
    for (const [, break_] of unreadable) {
      const executor = new ScriptedExecutor();
      break_(executor);
      executor.gateExit['gate-a'] = 1;
      const results = commandResults(await adapterOver(executor, store).evaluateGatePredicates(requestWith([GATE])));
      // The recorded pass is not reused: the command ran again and its own failure is the verdict.
      expect(executor.gateRuns).toEqual(['gate-a']);
      expect(results[0]).toMatchObject({ verdict: 'fail', detail: 'exit 1' });
    }

    const unreadableStore: GateReceiptReusePort = {
      findGateReceipt: async () => {
        throw new Error('store unreadable');
      },
      recordGateReceipt: async () => ({ outcome: 'refused', reason: 'store-unreadable' }),
    };
    const executor = new ScriptedExecutor();
    executor.gateExit['gate-a'] = 1;
    const results = commandResults(
      await adapterOver(executor, unreadableStore).evaluateGatePredicates(requestWith([GATE])),
    );
    expect(executor.gateRuns).toEqual(['gate-a']);
    expect(results[0]).toMatchObject({ verdict: 'fail', detail: 'exit 1' });
  });

  it('echoes no secret-shaped text and no path', async () => {
    const store = new SpyStore();
    const executor = new ScriptedExecutor();
    const adapter = adapterOver(executor, store);
    await adapter.evaluateGatePredicates(requestWith([GATE]));
    const reused = commandResults(await adapter.evaluateGatePredicates(requestWith([GATE])));
    expect(reused[0]?.detail).toMatch(/^reused receipt: gate-pass:[0-9a-f]{32}$/);
    const echoed = JSON.stringify(reused) + JSON.stringify(store.recorded);
    expect(echoed).not.toContain(DECLARED_VALUE);
    expect(echoed).not.toContain(WORKTREE);
    expect(echoed).not.toContain('DECLARED_ONE');
    const key = store.recorded[0];
    expect(key?.declaredEnvironmentDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
