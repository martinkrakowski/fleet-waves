// PF1: the batched worktree and host probes, over a real shell script and a real git worktree.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// These tests spawn real `git` and `sh` subprocesses over real worktrees; under
// the full parallel suite the 5s default can be exceeded on a loaded host, so
// the file carries its own bound instead of failing as a flaky timeout.
vi.setConfig({ testTimeout: 120_000 });

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readGateDeclaredEnvironmentDigest,
  readGateReceiptInputsBatched,
  readGateToolchainVersions,
} from '../GatePredicateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import {
  HOST_CACHE_TTL_MS,
  HOST_ROUND_TAGS,
  PROBE_CACHE_MAX_ENTRIES,
  WORKTREE_ROUND_TAGS,
  WorktreeProbeCache,
  hostRoundArgv,
  parseProbeRound,
  runProbeRound,
  worktreeRoundArgv,
} from '../WorktreeProbeBatch.helper.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const record = (tag: string, rc: number, text: string): string =>
  `${tag} ${rc} ${Buffer.byteLength(text, 'utf8')} ${b64(text)}\n`;

describe('parseProbeRound', () => {
  it('decodes records by tag and keeps order', () => {
    const parsed = parseProbeRound(record('EV', 0, 'a') + record('EV', 1, '') + record('NV', 0, 'v1\n') + 'END\n', HOST_ROUND_TAGS);
    expect(parsed?.get('EV')?.map((r) => [r.rc, r.text])).toEqual([[0, 'a'], [1, '']]);
    expect(parsed?.get('NV')?.[0]?.text).toBe('v1\n');
  });

  it('rejects truncated streams, missing END, bad byte counts, and malformed base64', () => {
    const good = record('NV', 0, 'v1\n');
    expect(parseProbeRound(good, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(good + 'END', HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound('', HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(good + 'END\n' + good, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV 0 9 ${b64('v1\n')}\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV 0 3 !!!!\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV 0 3 ${b64('v1\n').slice(0, 3)}\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV 0 - ${b64('v1\n')}\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV x 3 ${b64('v1\n')}\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(`NV 0 3\nEND\n`, HOST_ROUND_TAGS)).toBeNull();
  });

  it('rejects an unknown tag and tags of the other round', () => {
    expect(parseProbeRound(record('XX', 0, ''), HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(record('HD', 0, 'a') + 'END\n', HOST_ROUND_TAGS)).toBeNull();
    expect(parseProbeRound(record('HD', 0, 'a') + 'END\n', WORKTREE_ROUND_TAGS)?.get('HD')).toHaveLength(1);
  });
});

describe('runProbeRound fails closed', () => {
  const answer = (result: unknown): CommandExecutorPort => ({ run: async () => result as CommandRunResult });
  const ok = record('NV', 0, 'v1\n') + 'END\n';
  it('on non-zero exit, null exitCode, executor error, empty stdout, null result and a throw', async () => {
    const results: unknown[] = [
      { exitCode: 1, signal: null, stdout: ok, stderr: '' },
      { exitCode: null, signal: 'SIGKILL', stdout: ok, stderr: '' },
      { exitCode: 0, signal: null, stdout: ok, stderr: '', error: 'timed out', errorCode: 'timeout' },
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
      { exitCode: 0, signal: null, stdout: 42, stderr: '' },
      null,
      undefined,
    ];
    for (const result of results) {
      await expect(runProbeRound(answer(result), ['sh'], HOST_ROUND_TAGS, 1000)).resolves.toBeNull();
    }
    const throwing: CommandExecutorPort = {
      run: async () => {
        throw new Error('executor died');
      },
    };
    await expect(runProbeRound(throwing, ['sh'], HOST_ROUND_TAGS, 1000)).resolves.toBeNull();
    const sync: CommandExecutorPort = {
      run: () => {
        throw new Error('sync');
      },
    };
    await expect(runProbeRound(sync, ['sh'], HOST_ROUND_TAGS, 1000)).resolves.toBeNull();
    await expect(
      runProbeRound(answer({ exitCode: 0, signal: null, stdout: ok, stderr: '' }), ['sh'], HOST_ROUND_TAGS, 1000),
    ).resolves.not.toBeNull();
  });

  it('refuses a hostile getter on the result without throwing', async () => {
    const hostile = {
      exitCode: 0,
      signal: null,
      stderr: '',
      get stdout(): string {
        throw new Error('hostile getter');
      },
    };
    await expect(runProbeRound(answer(hostile), ['sh'], HOST_ROUND_TAGS, 1000)).resolves.toBeNull();
  });
});

describe('argv construction', () => {
  it('passes every value as a positional argument and never inside the script', () => {
    const hostile = "/lanes/a b;$(touch x)`id`|&'\"";
    const argv = worktreeRoundArgv({
      worktreePath: hostile,
      receipt: { candidateRevision: 'a'.repeat(40), lockDigest: '-', turboKey: '-' },
      manifest: { directory: hostile + '/.lane', target: hostile + '/.lane/m.json' },
    });
    expect(argv.slice(0, 4)).toEqual(['sh', '-c', argv[2], 'sh']);
    expect(argv[2]).not.toContain('touch');
    expect(argv[4]).toBe(hostile);
    expect(worktreeRoundArgv({ worktreePath: '/w', receipt: { candidateRevision: '--upload-pack=x', lockDigest: '-', turboKey: '-' } })[10]).toBe('-');
  });

  it('refuses an invalid or oversized variable-name list', () => {
    expect(hostRoundArgv(true, ['OK_NAME'])).not.toBeNull();
    expect(hostRoundArgv(true, ['--help'])).toBeNull();
    expect(hostRoundArgv(true, ['A B'])).toBeNull();
    expect(hostRoundArgv(true, Array.from({ length: 17 }, (_, i) => `N${i}`))).toBeNull();
    expect(hostRoundArgv(false, Array.from({ length: 16 }, (_, i) => `N${i}`))).not.toBeNull();
  });
});

describe('host probe round: node is read inside the worktree', () => {
  it('runs `node --version` in the given worktree, never elsewhere, and an unenterable worktree is unreadable', async () => {
    const base = mkdtempSync(join(tmpdir(), 'probe-node-'));
    try {
      const bin = join(base, 'bin');
      const wt = join(base, 'wt-here');
      mkdirSync(bin);
      mkdirSync(wt);
      // A shim that answers from the directory it runs in, like a version manager's per-directory pin.
      writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "v-$(basename "$PWD")"\n');
      chmodSync(join(bin, 'node'), 0o755);
      const run = (argv: string[]): Promise<ReturnType<typeof parseProbeRound>> =>
        new LocalExecutor()
          .run(['env', `PATH=${bin}:/usr/bin:/bin`, ...argv], { timeoutMs: 20_000, maxBufferBytes: 1 << 20 })
          .then((r) => parseProbeRound(r.stdout, HOST_ROUND_TAGS));
      const argv = hostRoundArgv(true, [], wt) as string[];
      expect(argv[5]).toBe(wt);
      const inside = await run(argv);
      expect(inside?.get('NV')?.[0]).toMatchObject({ rc: 0, text: 'v-wt-here\n' });
      const missing = await run(hostRoundArgv(true, [], join(base, 'gone')) as string[]);
      expect(missing?.get('NV')?.[0]?.rc).not.toBe(0);
      const none = await run(hostRoundArgv(true, []) as string[]);
      expect(none?.get('NV')?.[0]?.rc).toBe(0);
      expect(hostRoundArgv(true, [], 'relative/path')?.[5]).toBe('-');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('WorktreeProbeCache host scoping, TTL and coalescing', () => {
  const versions = { yarn: '1', hexagen: '2', turbo: '3' };

  it('the same path on another host is a different worktree', () => {
    const cache = new WorktreeProbeCache();
    cache.setToolchain('/w', 'd1', versions, 'alias:a', 1_000);
    expect(cache.toolchain('/w', 'd1', 'alias:a', 1_000)).toEqual(versions);
    expect(cache.toolchain('/w', 'd1', 'alias:b', 1_000)).toBeUndefined();
    expect(cache.expectedLockDigest('/w', 'alias:b', 1_000)).toBe('-');
    cache.setTurboNames('/w', 'k', ['A'], 'alias:a');
    expect(cache.turboNames('/w', 'k', 'alias:b')).toBeUndefined();
    expect(cache.expectedTurboKey('/w', 'alias:b')).toBe('-');
  });

  it('a toolchain entry is served only inside the host TTL', () => {
    const cache = new WorktreeProbeCache();
    cache.setToolchain('/w', 'd1', versions, 'h', 1_000);
    expect(cache.toolchain('/w', 'd1', 'h', 1_000 + HOST_CACHE_TTL_MS - 1)).toEqual(versions);
    expect(cache.toolchain('/w', 'd1', 'h', 1_000 + HOST_CACHE_TTL_MS)).toBeUndefined();
    expect(cache.expectedLockDigest('/w', 'h', 1_000 + HOST_CACHE_TTL_MS)).toBe('-');
    expect(cache.expectedLockDigest('/w', 'h', 999)).toBe('-');
  });

  it('concurrent rounds with one key share one run; a failure is not replayed', async () => {
    const cache = new WorktreeProbeCache();
    let runs = 0;
    let release: (value: null) => void = () => undefined;
    const slow = (): Promise<null> => {
      runs += 1;
      return new Promise((resolve) => { release = resolve; });
    };
    const first = cache.coalesce('k', slow);
    const second = cache.coalesce('k', slow);
    release(null);
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(runs).toBe(1);
    const third = cache.coalesce('k', async () => { runs += 1; return null; });
    expect(await third).toBeNull();
    expect(runs).toBe(2);
    let other = 0;
    await Promise.all([cache.coalesce('a', async () => { other += 1; return null; }), cache.coalesce('b', async () => { other += 1; return null; })]);
    expect(other).toBe(2);
  });
});

describe('WorktreeProbeCache', () => {
  it('serves a host value only inside its TTL and never past it', () => {
    const cache = new WorktreeProbeCache();
    cache.setHostValue('h', 'node', 'v22', 1000);
    expect(cache.hostValue('h', 'node', 1000 + HOST_CACHE_TTL_MS - 1)).toBe('v22');
    expect(cache.hostValue('h', 'node', 1000 + HOST_CACHE_TTL_MS)).toBeUndefined();
    expect(cache.hostValue('h', 'node', 1001)).toBeUndefined();
    cache.setHostValue('h', 'node', 'v22', 5000);
    expect(cache.hostValue('h', 'node', 4000)).toBeUndefined();
    expect(cache.hostValue('other', 'node', 5001)).toBeUndefined();
  });

  it('is bounded', () => {
    const cache = new WorktreeProbeCache();
    for (let i = 0; i < PROBE_CACHE_MAX_ENTRIES + 10; i += 1) {
      cache.setTurboNames('/w' + i, 'k', ['A']);
    }
    expect(cache.turboNames('/w0', 'k')).toBeUndefined();
    expect(cache.turboNames('/w' + (PROBE_CACHE_MAX_ENTRIES + 9), 'k')).toEqual(['A']);
  });

  it('serves a worktree value only for the exact key', () => {
    const cache = new WorktreeProbeCache();
    cache.setToolchain('/w', 'd1', { yarn: '1', hexagen: '2', turbo: '3' });
    expect(cache.toolchain('/w', 'd1')).toEqual({ yarn: '1', hexagen: '2', turbo: '3' });
    expect(cache.toolchain('/w', 'd2')).toBeUndefined();
    expect(cache.expectedLockDigest('/w')).toBe('d1');
    expect(cache.expectedLockDigest('/x')).toBe('-');
  });
});

/** Runs the real `LocalExecutor` with a fixed environment (and a call log), as the one transport both paths share. */
class FixtureExecutor implements CommandExecutorPort {
  readonly calls: string[][] = [];
  private readonly local = new LocalExecutor();
  constructor(private readonly env: Record<string, string>) {}
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push([...argv]);
    return this.local.run(argv, { ...options, env: this.env });
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

function turboJson(env: Record<string, readonly string[]>): string {
  return JSON.stringify({ tasks: Object.fromEntries(Object.entries(env).map(([task, names]) => [task, { env: names }])) });
}

describe('batched receipt inputs over a real worktree (PF1)', () => {
  let root = '';
  let binDir = '';
  let n = 0;
  const hostEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    HOME: root,
    PF1_ONE: 'one',
    ...extra,
  });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pf1-'));
    binDir = join(root, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'yarn'), '#!/bin/sh\necho 4.12.0\n');
    chmodSync(join(binDir, 'yarn'), 0o755);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function tool(worktree: string, name: string, body: string): void {
    const file = join(worktree, 'node_modules', '.bin', name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }

  function makeWorktree(turbo: string | null = turboJson({ build: ['PF1_ONE'], test: ['PF1_TWO', 'PF1_ONE'] })): string {
    n += 1;
    const wt = join(root, 'wt' + n);
    mkdirSync(join(wt, 'node_modules', '.bin'), { recursive: true });
    git(root, 'init', '-q', wt);
    writeFileSync(join(wt, 'yarn.lock'), 'lock-v1\n');
    writeFileSync(join(wt, 'package.json'), '{"name":"x"}\n');
    if (turbo !== null) writeFileSync(join(wt, 'turbo.json'), turbo);
    tool(wt, 'hexagen', 'echo hexagen 1.2.3');
    tool(wt, 'turbo', 'echo turbo 2.5.4');
    git(wt, 'add', 'yarn.lock', 'package.json', ...(turbo === null ? [] : ['turbo.json']));
    git(wt, 'commit', '-q', '-m', 'init');
    return wt;
  }

  const headOf = (wt: string): string => git(wt, 'rev-parse', 'HEAD').trim();
  const treeOf = (wt: string): string => git(wt, 'rev-parse', 'HEAD^{tree}').trim();

  async function both(executor: CommandExecutorPort, wt: string, cache = new WorktreeProbeCache(), now = () => 0) {
    const perCall = {
      toolchainVersions: await readGateToolchainVersions(executor, wt),
      declaredEnvironmentDigest: await readGateDeclaredEnvironmentDigest(executor, wt),
    };
    const batched = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, now);
    return { perCall, batched };
  }

  it('matches the per-call path: versions, digest and tree (unset variable is the empty string)', async () => {
    const wt = makeWorktree();
    const { perCall, batched } = await both(new FixtureExecutor(hostEnv()), wt);
    expect(perCall.declaredEnvironmentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(perCall.toolchainVersions).toMatchObject({ yarn: '4.12.0', hexagen: '1.2.3', turbo: '2.5.4' });
    expect(batched.declaredEnvironmentDigest).toBe(perCall.declaredEnvironmentDigest);
    expect(batched.toolchainVersions).toEqual(perCall.toolchainVersions);
    expect(batched.treeHash).toBe(treeOf(wt));
  });

  it('matches with the maximum 16 declared names, and refuses 17 like the per-call path', async () => {
    const names = Array.from({ length: 16 }, (_, i) => `PF1_N${i}`);
    const env = Object.fromEntries(names.map((name, i) => [name, 'v' + i]));
    const wt = makeWorktree(turboJson({ build: names }));
    const ok = await both(new FixtureExecutor(hostEnv(env)), wt);
    expect(ok.perCall.declaredEnvironmentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(ok.batched.declaredEnvironmentDigest).toBe(ok.perCall.declaredEnvironmentDigest);
    const tooMany = makeWorktree(turboJson({ build: [...names, 'PF1_N16'] }));
    const bad = await both(new FixtureExecutor(hostEnv(env)), tooMany);
    expect(bad.perCall.declaredEnvironmentDigest).toBeUndefined();
    expect(bad.batched.declaredEnvironmentDigest).toBeUndefined();
  });

  it('an oversize value, a missing or malformed turbo.json, and a value with a trailing newline match', async () => {
    const wt = makeWorktree();
    const big = await both(new FixtureExecutor(hostEnv({ PF1_TWO: 'x'.repeat(9000) })), wt);
    expect(big.perCall.declaredEnvironmentDigest).toBeUndefined();
    expect(big.batched.declaredEnvironmentDigest).toBeUndefined();
    const newline = await both(new FixtureExecutor(hostEnv({ PF1_TWO: 'a\nb\n' })), wt);
    expect(newline.perCall.declaredEnvironmentDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(newline.batched.declaredEnvironmentDigest).toBe(newline.perCall.declaredEnvironmentDigest);
    const unicode = await both(new FixtureExecutor(hostEnv({ PF1_TWO: 'héllo ✓' })), wt);
    expect(unicode.batched.declaredEnvironmentDigest).toBe(unicode.perCall.declaredEnvironmentDigest);

    for (const turbo of [null, '{"tasks": ', '[]', '{}', turboJson({ build: [] }), '{"tasks":{"build":{"env":"X"}}}']) {
      const broken = await both(new FixtureExecutor(hostEnv()), makeWorktree(turbo));
      expect(broken.perCall.declaredEnvironmentDigest).toBeUndefined();
      expect(broken.batched.declaredEnvironmentDigest).toBeUndefined();
      expect(broken.batched.toolchainVersions).toEqual(broken.perCall.toolchainVersions);
    }
    const oversize = makeWorktree(turboJson({ build: ['PF1_ONE'] }) + ' '.repeat(70_000));
    const huge = await both(new FixtureExecutor(hostEnv()), oversize);
    expect(huge.perCall.declaredEnvironmentDigest).toBeUndefined();
    expect(huge.batched.declaredEnvironmentDigest).toBeUndefined();
  });

  it('a version that does not parse, or a tool that fails, is undefined in both paths', async () => {
    for (const body of ['echo hexagen unknown', 'echo 1.2.3!', 'exit 3', 'echo 1.0; exit 1']) {
      const wt = makeWorktree();
      tool(wt, 'hexagen', body);
      const { perCall, batched } = await both(new FixtureExecutor(hostEnv()), wt);
      expect(perCall.toolchainVersions).toBeUndefined();
      expect(batched.toolchainVersions).toBeUndefined();
      expect(batched.declaredEnvironmentDigest).toBe(perCall.declaredEnvironmentDigest);
    }
    const wt = makeWorktree();
    rmSync(join(wt, 'node_modules', '.bin', 'turbo'));
    const { perCall, batched } = await both(new FixtureExecutor(hostEnv()), wt);
    expect(perCall.toolchainVersions).toBeUndefined();
    expect(batched.toolchainVersions).toBeUndefined();
  });

  it('a missing lock file or an unknown candidate revision leaves only that part unreadable', async () => {
    const wt = makeWorktree();
    const executor = new FixtureExecutor(hostEnv());
    const result = await readGateReceiptInputsBatched(executor, wt, 'f'.repeat(40), 'h', new WorktreeProbeCache(), () => 0);
    expect(result.treeHash).toBeUndefined();
    expect(result.toolchainVersions).toBeDefined();
    rmSync(join(wt, 'yarn.lock'));
    const cache = new WorktreeProbeCache();
    const noLock = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    // Uncacheable (no key), but still the same answer the per-call path gives.
    expect(noLock.toolchainVersions).toEqual(await readGateToolchainVersions(executor, wt));
    expect(cache.expectedLockDigest(wt)).toBe('-');
  });

  it('cold: one worktree round and at most one host round; warm: one worktree round and no host round', async () => {
    const wt = makeWorktree();
    const executor = new FixtureExecutor(hostEnv());
    const cache = new WorktreeProbeCache();
    const cold = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 10);
    expect(executor.calls).toHaveLength(2);
    const warm = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 20);
    expect(executor.calls).toHaveLength(3);
    expect(warm).toEqual(cold);
    // A second worktree on the same host needs its own round and no host round.
    const other = makeWorktree();
    await readGateReceiptInputsBatched(executor, other, headOf(other), 'h', cache, () => 30);
    expect(executor.calls).toHaveLength(4);
    // Every call is `sh -c <fixed script>` with positional values; no ssh-per-probe shapes remain.
    expect(executor.calls.every((argv) => argv[0] === 'sh' && argv[1] === '-c')).toBe(true);
  });

  it('a hit on the toolchain cache is by lock digest; a miss on yarn.lock or package.json change re-probes', async () => {
    const wt = makeWorktree();
    const executor = new FixtureExecutor(hostEnv());
    const cache = new WorktreeProbeCache();
    const first = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(first.toolchainVersions?.hexagen).toBe('1.2.3');
    tool(wt, 'hexagen', 'echo hexagen 9.9.9');
    const hit = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(hit.toolchainVersions?.hexagen).toBe('1.2.3');
    writeFileSync(join(wt, 'yarn.lock'), 'lock-v2\n');
    const afterLock = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(afterLock.toolchainVersions?.hexagen).toBe('9.9.9');
    tool(wt, 'hexagen', 'echo hexagen 8.8.8');
    writeFileSync(join(wt, 'package.json'), '{"name":"y"}\n');
    const afterPackage = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(afterPackage.toolchainVersions?.hexagen).toBe('8.8.8');
  });

  it('a cached toolchain is not served when its binary is gone', async () => {
    const wt = makeWorktree();
    const executor = new FixtureExecutor(hostEnv());
    const cache = new WorktreeProbeCache();
    await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    rmSync(join(wt, 'node_modules', '.bin', 'turbo'));
    const after = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(after.toolchainVersions).toBeUndefined();
  });

  it('the declared names miss on a HEAD change, and on an uncommitted turbo.json change at the same HEAD', async () => {
    const wt = makeWorktree(turboJson({ build: ['PF1_ONE'] }));
    const executor = new FixtureExecutor(hostEnv({ PF1_TWO: 'two' }));
    const cache = new WorktreeProbeCache();
    const read = (): ReturnType<typeof readGateReceiptInputsBatched> =>
      readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    const digest1 = (await read()).declaredEnvironmentDigest;
    expect((await read()).declaredEnvironmentDigest).toBe(digest1);
    // Same HEAD, edited (uncommitted) turbo.json: the key reads the bytes, so it misses.
    writeFileSync(join(wt, 'turbo.json'), turboJson({ build: ['PF1_ONE', 'PF1_TWO'] }));
    const digest2 = (await read()).declaredEnvironmentDigest;
    expect(digest2).not.toBe(digest1);
    expect(digest2).toBe(await readGateDeclaredEnvironmentDigest(executor, wt));
    // A new commit with different content.
    writeFileSync(join(wt, 'turbo.json'), turboJson({ build: ['PF1_TWO'] }));
    git(wt, 'commit', '-q', '-am', 'second');
    const digest3 = (await read()).declaredEnvironmentDigest;
    expect(digest3).toBe(await readGateDeclaredEnvironmentDigest(executor, wt));
    expect(digest3).not.toBe(digest2);
    // Same bytes on a new HEAD still answers correctly.
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'third');
    expect((await read()).declaredEnvironmentDigest).toBe(digest3);
  });

  it('host values expire after five minutes and are re-read; inside the TTL they are not', async () => {
    const wt = makeWorktree(turboJson({ build: ['PF1_ONE'] }));
    const calls = (executor: FixtureExecutor): number => executor.calls.length;
    const executor = new FixtureExecutor(hostEnv());
    const cache = new WorktreeProbeCache();
    let now = 1_000;
    const read = (): ReturnType<typeof readGateReceiptInputsBatched> =>
      readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => now);
    const first = await read();
    expect(calls(executor)).toBe(2);
    now += HOST_CACHE_TTL_MS - 1;
    await read();
    expect(calls(executor)).toBe(3);
    now += 2;
    const expired = await read();
    expect(calls(executor)).toBe(5);
    expect(expired).toEqual(first);
    // The value really is re-read: the executor's environment changed, and the digest follows after expiry.
    const changed = new FixtureExecutor(hostEnv({ PF1_ONE: 'changed' }));
    now += HOST_CACHE_TTL_MS + 1;
    const after = await readGateReceiptInputsBatched(changed, wt, headOf(wt), 'h', cache, () => now);
    expect(after.declaredEnvironmentDigest).not.toBe(first.declaredEnvironmentDigest);
  });

  it('a failure is never cached: the next call succeeds once the cause is gone', async () => {
    const wt = makeWorktree(turboJson({ build: ['PF1_ONE'] }));
    const executor = new FixtureExecutor(hostEnv());
    const cache = new WorktreeProbeCache();
    tool(wt, 'hexagen', 'exit 3');
    const failed = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(failed.toolchainVersions).toBeUndefined();
    tool(wt, 'hexagen', 'echo hexagen 1.2.3');
    const fixed = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', cache, () => 0);
    expect(fixed.toolchainVersions).toMatchObject({ hexagen: '1.2.3' });

    const big = new FixtureExecutor(hostEnv({ PF1_ONE: 'x'.repeat(9000) }));
    const bigCache = new WorktreeProbeCache();
    const unreadable = await readGateReceiptInputsBatched(big, wt, headOf(wt), 'h', bigCache, () => 0);
    expect(unreadable.declaredEnvironmentDigest).toBeUndefined();
    const small = await readGateReceiptInputsBatched(executor, wt, headOf(wt), 'h', bigCache, () => 0);
    expect(small.declaredEnvironmentDigest).toMatch(/^[0-9a-f]{64}$/);

    // A failing round (the whole executor down) caches nothing either.
    const down: CommandExecutorPort = { run: async () => ({ exitCode: 255, signal: null, stdout: '', stderr: 'ssh failed' }) };
    const downCache = new WorktreeProbeCache();
    await expect(readGateReceiptInputsBatched(down, wt, headOf(wt), 'h', downCache, () => 0)).resolves.toEqual({
      treeHash: undefined,
      toolchainVersions: undefined,
      declaredEnvironmentDigest: undefined,
    });
    expect(downCache.expectedLockDigest(wt)).toBe('-');
    expect(downCache.expectedTurboKey(wt)).toBe('-');
  });

  it('never throws on an executor that crashes or answers nonsense', async () => {
    const wt = '/nowhere';
    const odd: CommandExecutorPort[] = [
      { run: () => { throw new Error('sync crash'); } },
      { run: async () => null as unknown as CommandRunResult },
      { run: async () => ({ exitCode: 0, signal: null, stdout: 'garbage\n', stderr: '' }) },
    ];
    for (const executor of odd) {
      const result = await readGateReceiptInputsBatched(executor, wt, 'a'.repeat(40), 'h', new WorktreeProbeCache(), () => 0);
      expect(result.toolchainVersions).toBeUndefined();
      expect(result.declaredEnvironmentDigest).toBeUndefined();
    }
  });
});
