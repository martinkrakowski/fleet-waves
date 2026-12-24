import { describe, expect, it } from 'vitest';

import { AttemptArtifactAdapter, sha256HexDigest } from '../AttemptArtifactAdapter.adapter.js';
import {
  PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES,
  PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES,
  PassScopedArtifactMemo,
  artifactMemoHostKey,
} from '../PassScopedArtifactMemo.helper.js';
import { WorktreePathRefusedError } from '../../../application/ports/out/WorkspacePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

/** A recording fake executor with scripted outcomes per call. */
function fakeExecutor(respond: (call: RunCall, index: number) => Partial<CommandRunResult>): {
  executor: CommandExecutorPort;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  return {
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        const index = calls.length;
        const call: RunCall = { argv, options };
        calls.push(call);
        return { exitCode: 0, signal: null, stdout: '', stderr: '', ...respond(call, index) };
      },
    },
    calls,
  };
}

function key(relativePath: string, host = 'local', worktreePath = '/wt') {
  return { host, worktreePath, relativePath };
}

function runner(overrides: Partial<AttemptRunnerRecord>): AttemptRunnerRecord {
  return {
    kind: 'opencode',
    remotePort: null,
    host: null,
    hostName: null,
    agent: null,
    model: null,
    variant: null,
    ...overrides,
  };
}

// A brief read is the one command without stdin whose last argument is the file it prints.
const isWrite = (call: RunCall) => call.options?.input !== undefined;
const isRead = (call: RunCall) => !isWrite(call) && /\.(md|json)$/.test(call.argv.at(-1) ?? '') && call.argv[0] === 'sh';
const READS = (calls: RunCall[]) => calls.filter(isRead);

describe('PassScopedArtifactMemo through AttemptArtifactAdapter', () => {
  it('a second read in the same pass does not cat again', async () => {
    const { executor, calls } = fakeExecutor((call) => {
      const target = call.argv.at(-1);
      if (target === '/wt/.lane/brief.md') return { stdout: 'prose' };
      if (target === '/wt/.lane/brief-manifest.json') return { stdout: '{"m":1}' };
      return { stdout: '' };
    });
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    expect(passScopedMemo.beginPass('pass-1')).toEqual({ outcome: 'begun' });

    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(await adapter.readBriefManifest('/wt', '.lane/brief-manifest.json')).toBe('{"m":1}');
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(await adapter.readBriefManifest('/wt', '.lane/brief-manifest.json')).toBe('{"m":1}');
    expect(await adapter.readBriefManifest('/wt')).toBe('{"m":1}');
    expect(READS(calls).map((call) => call.argv.at(-1))).toEqual([
      '/wt/.lane/brief.md',
      '/wt/.lane/brief-manifest.json',
    ]);

    expect(await adapter.readBriefFile('/wt', '.lane/empty.md')).toBe('');
    expect(await adapter.readBriefFile('/wt', '.lane/empty.md')).toBe('');
    expect(READS(calls)).toHaveLength(3);
    expect(passScopedMemo.entryCount).toBe(3);
  });

  it('the same pass token keeps stored bytes', async () => {
    const passScopedMemo = new PassScopedArtifactMemo();
    passScopedMemo.beginPass('pass-1');
    expect(passScopedMemo.store(key('.lane/brief.md'), 'prose')).toEqual({ outcome: 'stored' });
    expect(passScopedMemo.beginPass('pass-1')).toEqual({ outcome: 'begun' });
    expect(passScopedMemo.entryCount).toBe(1);
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'hit', text: 'prose' });
  });

  it('a new pass token reads again', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');
    await adapter.readBriefFile('/wt', '.lane/brief.md');
    expect(passScopedMemo.lookup(key('.lane/brief.md')).outcome).toBe('hit');

    expect(passScopedMemo.beginPass('pass-2')).toEqual({ outcome: 'begun' });
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'miss' });
    expect(passScopedMemo.entryCount).toBe(0);
    expect(passScopedMemo.totalBytes).toBe(0);
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(READS(calls)).toHaveLength(2);
  });

  it('clear drops stored bytes', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');
    await adapter.readBriefFile('/wt', '.lane/brief.md');
    expect(passScopedMemo.entryCount).toBe(1);

    passScopedMemo.clear();
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'miss' });
    expect(passScopedMemo.entryCount).toBe(0);
    expect(passScopedMemo.totalBytes).toBe(0);
    expect(passScopedMemo.store(key('.lane/brief.md'), 'x')).toEqual({ outcome: 'refused', code: 'no-pass' });
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(READS(calls)).toHaveLength(3);
    expect(passScopedMemo.entryCount).toBe(0);
  });

  it('a null read is not stored', async () => {
    const { executor, calls } = fakeExecutor(() => ({ exitCode: 1 }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBeNull();
    expect(passScopedMemo.entryCount).toBe(0);
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBeNull();
    expect(READS(calls)).toHaveLength(2);
    expect(passScopedMemo.store(key('.lane/brief.md'), null)).toEqual({ outcome: 'refused', code: 'not-a-string' });
    expect(passScopedMemo.store(key('.lane/brief.md'), undefined)).toEqual({ outcome: 'refused', code: 'not-a-string' });
    expect(passScopedMemo.entryCount).toBe(0);
  });

  it('a thrown read is not stored', async () => {
    let mode: 'reject' | 'null-exit' | 'ok' = 'reject';
    const calls: RunCall[] = [];
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        calls.push({ argv, options });
        if (mode === 'reject') throw new Error('transport down');
        if (mode === 'null-exit') {
          return { exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', error: 'timeout' };
        }
        return { exitCode: 0, signal: null, stdout: 'prose', stderr: '' };
      },
    };
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    await expect(adapter.readBriefFile('/wt', '.lane/brief.md')).rejects.toThrow('transport down');
    mode = 'null-exit';
    await expect(adapter.readBriefManifest('/wt')).rejects.toThrow('timeout');
    expect(passScopedMemo.entryCount).toBe(0);

    mode = 'ok';
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(calls).toHaveLength(3);
    expect(passScopedMemo.entryCount).toBe(1);

    const unresolvable = new AttemptArtifactAdapter({
      executor,
      executorForRecordedHost: () => ({ ok: false, reason: 'unresolvable' }),
      passScopedMemo,
    });
    await expect(
      unresolvable.readBriefFile('/wt', '.lane/other.md', runner({ hostName: 'gone' })),
    ).rejects.toMatchObject({ name: 'UnresolvableRecordedHostError' });
    expect(passScopedMemo.entryCount).toBe(1);

    const throwingMemo = {
      beginPass: () => ({ outcome: 'begun' as const }),
      lookup: () => {
        throw new Error('lookup boom');
      },
      store: () => {
        throw new Error('store boom');
      },
    } as unknown as PassScopedArtifactMemo;
    const fragile = new AttemptArtifactAdapter({ executor, passScopedMemo: throwingMemo });
    expect(await fragile.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
    expect(calls).toHaveLength(4);

    const throwingStore = {
      lookup: () => ({ outcome: 'miss' as const }),
      store: () => {
        throw new Error('store boom');
      },
    } as unknown as PassScopedArtifactMemo;
    const storeFragile = new AttemptArtifactAdapter({ executor, passScopedMemo: throwingStore });
    expect(await storeFragile.readBriefFile('/wt', '.lane/brief.md')).toBe('prose');
  });

  it('a hit returns the same stdout the digest compare uses', async () => {
    let prose = '# Brief\nbody';
    let manifestRaw = '{"files":["a"]}';
    const { executor, calls } = fakeExecutor((call) => ({
      stdout: call.argv.at(-1) === '/wt/.lane/brief.md' ? prose : manifestRaw,
    }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');
    const digest = sha256HexDigest(prose + '\n' + manifestRaw);

    const firstProse = await adapter.readBriefFile('/wt', '.lane/brief.md');
    const firstManifest = await adapter.readBriefManifest('/wt');
    expect(sha256HexDigest(firstProse + '\n' + firstManifest)).toBe(digest);
    const secondProse = await adapter.readBriefFile('/wt', '.lane/brief.md');
    const secondManifest = await adapter.readBriefManifest('/wt');
    expect(secondProse).toBe(prose);
    expect(secondManifest).toBe(manifestRaw);
    expect(sha256HexDigest(secondProse + '\n' + secondManifest)).toBe(digest);
    expect(Object.keys(passScopedMemo.lookup(key('.lane/brief.md')))).toEqual(['outcome', 'text']);

    const oldProse = prose;
    const oldManifest = manifestRaw;
    prose = '# Brief\nedited';
    manifestRaw = '{"files":["b"]}';
    const thirdProse = await adapter.readBriefFile('/wt', '.lane/brief.md');
    const thirdManifest = await adapter.readBriefManifest('/wt');
    expect(thirdProse).toBe(oldProse);
    expect(thirdManifest).toBe(oldManifest);
    expect(sha256HexDigest(thirdProse + '\n' + thirdManifest)).not.toBe(
      sha256HexDigest(prose + '\n' + manifestRaw),
    );
    expect(READS(calls)).toHaveLength(2);
  });

  it('another host does not receive the stored bytes', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');
    const alpha = runner({ hostName: 'alpha' });
    const beta = runner({ hostName: 'beta' });
    const alias = runner({ host: 'alpha', hostName: null });

    await adapter.readBriefFile('/wt', '.lane/brief.md', alpha);
    expect(READS(calls)).toHaveLength(1);
    await adapter.readBriefFile('/wt', '.lane/brief.md', alpha);
    expect(READS(calls)).toHaveLength(1);
    await adapter.readBriefFile('/wt', '.lane/brief.md', beta);
    expect(READS(calls)).toHaveLength(2);
    await adapter.readBriefFile('/wt', '.lane/brief.md', null);
    expect(READS(calls)).toHaveLength(3);
    await adapter.readBriefFile('/wt', '.lane/brief.md');
    expect(READS(calls)).toHaveLength(3);
    await adapter.readBriefFile('/wt', '.lane/brief.md', alias);
    expect(READS(calls)).toHaveLength(4);
    await adapter.readBriefFile('/wt', '.lane/brief.md', alias);
    expect(READS(calls)).toHaveLength(4);

    expect(artifactMemoHostKey(alias)).toEqual({ outcome: 'ok', host: 'alias:alpha' });
    expect(artifactMemoHostKey(alpha)).toEqual({ outcome: 'ok', host: 'name:alpha' });
    expect(artifactMemoHostKey(null)).toEqual({ outcome: 'ok', host: 'local' });
    expect(artifactMemoHostKey(undefined)).toEqual({ outcome: 'ok', host: 'local' });
    expect(artifactMemoHostKey(runner({ hostName: '  ', host: 'gamma' }))).toEqual({
      outcome: 'ok',
      host: 'alias:gamma',
    });
    expect(artifactMemoHostKey(runner({ hostName: ' pad ' }))).toEqual({ outcome: 'ok', host: 'name: pad ' });
    expect(artifactMemoHostKey(runner({ hostName: 'x'.repeat(129) }))).toEqual({ outcome: 'bypass' });
    expect(artifactMemoHostKey(runner({ hostName: 'a\0b' }))).toEqual({ outcome: 'bypass' });
  });

  it('an absolute or escaping path is refused before any cat and stores nothing', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    for (const refused of ['/etc/passwd', '../x', 'a/b\0/c']) {
      await expect(adapter.readBriefFile('/wt', refused)).rejects.toBeInstanceOf(WorktreePathRefusedError);
      await expect(adapter.readBriefManifest('/wt', refused)).rejects.toBeInstanceOf(WorktreePathRefusedError);
    }
    await expect(adapter.readBriefFile('/', '.lane/brief.md')).rejects.toBeInstanceOf(WorktreePathRefusedError);
    expect(calls).toHaveLength(0);
    expect(passScopedMemo.entryCount).toBe(0);
  });

  it('a worktree-prefixed absolute path and a trailing slash share one entry', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    await adapter.readBriefFile('/wt', '.lane/brief.md');
    await adapter.readBriefFile('/wt/', '/wt/.lane/brief.md');
    await adapter.readBriefFile('/wt', '.lane//brief.md');
    expect(READS(calls)).toHaveLength(1);
  });

  it('the 65th entry evicts the oldest', async () => {
    const { executor, calls } = fakeExecutor((call) => ({ stdout: String(call.argv.at(-1)) }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    for (let index = 0; index < 65; index += 1) {
      await adapter.readBriefFile('/wt', `.lane/f${index}.md`);
    }
    expect(READS(calls)).toHaveLength(65);
    expect(passScopedMemo.entryCount).toBe(64);
    expect(passScopedMemo.lookup(key('.lane/f0.md'))).toEqual({ outcome: 'miss' });
    expect(passScopedMemo.lookup(key('.lane/f1.md')).outcome).toBe('hit');
    expect(passScopedMemo.lookup(key('.lane/f64.md'))).toEqual({
      outcome: 'hit',
      text: '/wt/.lane/f64.md',
    });
    expect(passScopedMemo.totalBytes).toBeLessThanOrEqual(PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES);
  });

  it('a value over the byte cap is returned and not stored', async () => {
    const big = 'a'.repeat(PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES + 1);
    let stdout: unknown = big;
    const { executor, calls } = fakeExecutor(() => ({ stdout: stdout as string }));
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe(big);
    expect(passScopedMemo.entryCount).toBe(0);
    expect(passScopedMemo.store(key('.lane/brief.md'), big)).toEqual({ outcome: 'refused', code: 'oversized' });
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe(big);
    expect(READS(calls)).toHaveLength(2);

    stdout = 1;
    expect(await adapter.readBriefFile('/wt', '.lane/other.md')).toBe(1);
    expect(passScopedMemo.entryCount).toBe(0);
    expect(await adapter.readBriefFile('/wt', '.lane/other.md')).toBe(1);
    expect(READS(calls)).toHaveLength(4);

    const multibyte = '€'.repeat(Math.floor(PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES / 3) + 1);
    expect(multibyte.length).toBeLessThan(PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES);
    expect(passScopedMemo.store(key('multi'), multibyte)).toEqual({ outcome: 'refused', code: 'oversized' });

    const full = 'b'.repeat(PASS_SCOPED_ARTIFACT_MEMO_MAX_ENTRY_BYTES);
    for (let index = 0; index < 20; index += 1) {
      expect(passScopedMemo.store(key(`full-${index}`), full)).toEqual({ outcome: 'stored' });
      expect(passScopedMemo.totalBytes).toBeLessThanOrEqual(PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES);
    }
    expect(passScopedMemo.entryCount).toBe(8);
    expect(passScopedMemo.totalBytes).toBe(PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES);
    expect(passScopedMemo.lookup(key('full-0'))).toEqual({ outcome: 'miss' });
    expect(passScopedMemo.lookup(key('full-19')).outcome).toBe('hit');
    expect(passScopedMemo.store(key('full-19'), 'short')).toEqual({ outcome: 'stored' });
    expect(passScopedMemo.totalBytes).toBe(PASS_SCOPED_ARTIFACT_MEMO_MAX_TOTAL_BYTES - full.length + 5);
  });

  it('null, undefined, a wrong primitive, array holes, a hostile getter, a Proxy, a lying length, a prototype-polluting key and a large input are refused', async () => {
    const passScopedMemo = new PassScopedArtifactMemo();
    passScopedMemo.beginPass('pass-1');
    passScopedMemo.store(key('.lane/brief.md'), 'real');
    const before = passScopedMemo.entryCount;

    const holey = ['a', , 'c']; // eslint-disable-line no-sparse-arrays
    const lyingLength = new Proxy(['a', 'b', 'c'], {
      get: (target, property) => (property === 'length' ? 0 : Reflect.get(target, property)),
    });
    const throwingGetter = {
      get host(): string {
        throw new Error('getter boom');
      },
      worktreePath: '/wt',
      relativePath: '.lane/brief.md',
    };
    const accessor = {
      get host(): string {
        return 'local';
      },
      worktreePath: '/wt',
      relativePath: '.lane/brief.md',
    };
    let reads = 0;
    const nonEnumerable = Object.defineProperty(
      { worktreePath: '/wt', relativePath: '.lane/brief.md' },
      'host',
      { enumerable: false, value: 'local' },
    );
    const proxyKey = new Proxy(key('.lane/brief.md'), {});
    const throwingProxy = new Proxy(key('.lane/brief.md'), {
      ownKeys: () => {
        reads += 1;
        throw new Error('trap boom');
      },
    });
    const inherited = Object.create(key('.lane/brief.md')) as object;
    const protoKey = JSON.parse(
      '{"__proto__":{"host":"local"},"host":"local","worktreePath":"/wt","relativePath":".lane/brief.md"}',
    ) as unknown;
    const constructorKey = { ...key('.lane/brief.md'), constructor: 'x' };
    const symbolKey = { host: 'local', worktreePath: '/wt', [Symbol('s')]: 'x' };
    const missingKey = { host: 'local', worktreePath: '/wt' };
    const manyKeys = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, 'v']));
    const nulProto = Object.assign(Object.create(null) as object, key('.lane/brief.md'));

    const invalid = [
      null,
      undefined,
      1,
      true,
      'local',
      Symbol('k'),
      10n,
      () => 'k',
      inherited,
      protoKey,
      constructorKey,
      symbolKey,
      missingKey,
      { ...key('.lane/brief.md'), host: 1 },
      { ...key('.lane/brief.md'), host: 'h'.repeat(129) },
      { ...key('.lane/brief.md'), worktreePath: 'w'.repeat(4097) },
      { ...key('.lane/brief.md'), relativePath: 'r'.repeat(257) },
      { ...key('.lane/brief.md'), host: 'a\0b' },
      { ...key('.lane/brief.md'), worktreePath: '/w\0t' },
      { ...key('.lane/brief.md'), relativePath: 'a\0b' },
      { ...key('.lane/brief.md'), relativePath: 'x'.repeat(10_000_000) },
      { ...key('.lane/brief.md'), relativePath: new String('x') },
    ];
    for (const candidate of invalid) {
      expect(passScopedMemo.lookup(candidate)).toEqual({ outcome: 'refused', code: 'invalid-key' });
      expect(passScopedMemo.store(candidate, 'x')).toEqual({ outcome: 'refused', code: 'invalid-key' });
      expect(passScopedMemo.invalidate(candidate)).toEqual({ outcome: 'refused', code: 'invalid-key' });
    }

    const hostile = [
      [],
      ['local', '/wt', '.lane/brief.md'],
      holey,
      lyingLength,
      throwingGetter,
      accessor,
      proxyKey,
      throwingProxy,
      manyKeys,
    ];
    for (const candidate of hostile) {
      expect(passScopedMemo.lookup(candidate)).toEqual({ outcome: 'refused', code: 'hostile-input' });
      expect(passScopedMemo.store(candidate, 'x')).toEqual({ outcome: 'refused', code: 'hostile-input' });
      expect(passScopedMemo.invalidate(candidate)).toEqual({ outcome: 'refused', code: 'hostile-input' });
    }
    expect(reads).toBe(0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).host).toBeUndefined();

    // Not a hit even though a real entry exists for the same strings.
    expect(passScopedMemo.lookup(inherited).outcome).toBe('refused');
    expect(passScopedMemo.lookup(protoKey).outcome).toBe('refused');
    // A null-prototype data key is accepted; a non-enumerable component is not.
    expect(passScopedMemo.lookup(nulProto)).toEqual({ outcome: 'hit', text: 'real' });
    expect(passScopedMemo.lookup(nonEnumerable)).toEqual({ outcome: 'refused', code: 'invalid-key' });
    expect(passScopedMemo.entryCount).toBe(before);

    for (const store of [null, undefined, 1, {}, ['x'], Symbol('t'), 5n]) {
      expect(passScopedMemo.store(key('.lane/x.md'), store)).toEqual({ outcome: 'refused', code: 'not-a-string' });
    }
    expect(passScopedMemo.store(key('.lane/x.md'), 'a'.repeat(10_000_000))).toEqual({
      outcome: 'refused',
      code: 'oversized',
    });
    expect(passScopedMemo.entryCount).toBe(before);

    const badTokens: unknown[] = [
      null,
      undefined,
      '',
      1,
      'pass 1',
      'p'.repeat(129),
      new String('pass-9'),
      'pass\0',
      'pass-1\n',
      Symbol('t'),
      () => 'pass-9',
    ];
    for (const token of badTokens) {
      expect(passScopedMemo.beginPass(token)).toEqual({ outcome: 'refused', code: 'invalid-pass-token' });
    }
    const hostileTokens: unknown[] = [
      new Proxy({}, {}),
      new Proxy(new String('pass-9'), {}),
      {
        get toString(): () => string {
          throw new Error('toString boom');
        },
      },
      {
        toString: () => {
          throw new Error('toString boom');
        },
      },
      {
        get [Symbol.toPrimitive](): () => string {
          throw new Error('primitive boom');
        },
      },
    ];
    for (const token of hostileTokens) {
      expect(passScopedMemo.beginPass(token)).toEqual({ outcome: 'refused', code: 'hostile-input' });
    }
    expect(passScopedMemo.entryCount).toBe(before);
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'hit', text: 'real' });
    expect(passScopedMemo.beginPass('pass-1')).toEqual({ outcome: 'begun' });
    expect(passScopedMemo.lookup(key('.lane/brief.md')).outcome).toBe('hit');

    const hostileHosts: unknown[] = [
      'alpha',
      7,
      [],
      new Proxy(runner({ hostName: 'alpha' }), {}),
      {
        get hostName(): string {
          throw new Error('getter boom');
        },
      },
      { get host(): string { return 'alpha'; }, hostName: null },
      { hostName: 'alpha', get host(): string { return 'beta'; } },
      { hostName: '  ', get host(): string { return 'beta'; } },
      { hostName: 'alpha', host: 5 },
      runner({ hostName: 5 as unknown as string }),
      runner({ host: 5 as unknown as string }),
      runner({ hostName: undefined as unknown as string }),
    ];
    for (const host of hostileHosts) {
      expect(artifactMemoHostKey(host)).toEqual({ outcome: 'bypass' });
    }
    expect(artifactMemoHostKey(Object.create(runner({ hostName: 'alpha' })) as object)).toEqual({
      outcome: 'ok',
      host: 'local',
    });

    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    const hostileRecord = {
      get hostName(): string {
        return 'alpha';
      },
    } as unknown as AttemptRunnerRecord;
    await adapter.readBriefFile('/wt', '.lane/hostile.md', hostileRecord);
    await adapter.readBriefFile('/wt', '.lane/hostile.md', hostileRecord);
    expect(READS(calls)).toHaveLength(2);
    expect(passScopedMemo.entryCount).toBe(before);
  });

  it('two overlapping reads share one cat', async () => {
    const pending: Array<(result: CommandRunResult) => void> = [];
    const calls: RunCall[] = [];
    const executor: CommandExecutorPort = {
      run: (argv, options) => {
        calls.push({ argv, options });
        return new Promise<CommandRunResult>((resolve) => {
          pending.push(resolve);
        });
      },
    };
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    const first = adapter.readBriefFile('/wt', '.lane/brief.md');
    const second = adapter.readBriefFile('/wt', '.lane/brief.md');
    const other = adapter.readBriefFile('/wt', '.lane/other.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(2);
    pending[0]({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    pending[1]({ exitCode: 0, signal: null, stdout: 'other', stderr: '' });
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(await other).toBe('other');
    expect(passScopedMemo.entryCount).toBe(1);

    const later = adapter.readBriefFile('/wt', '.lane/brief.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(3);
    pending[2]({ exitCode: 0, signal: null, stdout: 'prose', stderr: '' });
    expect(await later).toBe('prose');
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'hit', text: 'prose' });
  });

  it('a read begun after a new pass or clear does not join an older pass read', async () => {
    const pending: Array<(result: CommandRunResult) => void> = [];
    const calls: RunCall[] = [];
    const executor: CommandExecutorPort = {
      run: (argv, options) => {
        calls.push({ argv, options });
        return new Promise<CommandRunResult>((resolve) => {
          pending.push(resolve);
        });
      },
    };
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');
    const old = adapter.readBriefFile('/wt', '.lane/brief.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    passScopedMemo.beginPass('pass-2');
    const fresh = adapter.readBriefFile('/wt', '.lane/brief.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    passScopedMemo.clear();
    passScopedMemo.beginPass('pass-2');
    const afterClear = adapter.readBriefFile('/wt', '.lane/brief.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(3);
    pending[0]({ exitCode: 0, signal: null, stdout: 'old', stderr: '' });
    pending[1]({ exitCode: 0, signal: null, stdout: 'fresh', stderr: '' });
    pending[2]({ exitCode: 0, signal: null, stdout: 'cleared', stderr: '' });
    expect(await old).toBe('old');
    expect(await fresh).toBe('fresh');
    expect(await afterClear).toBe('cleared');
  });

  it('a read that overlaps a new pass does not store into the new pass', async () => {
    const pending: Array<(result: CommandRunResult) => void> = [];
    const executor: CommandExecutorPort = {
      run: () =>
        new Promise<CommandRunResult>((resolve) => {
          pending.push(resolve);
        }),
    };
    const passScopedMemo = new PassScopedArtifactMemo();
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    passScopedMemo.beginPass('pass-1');

    const read = adapter.readBriefFile('/wt', '.lane/brief.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    passScopedMemo.beginPass('pass-2');
    pending[0]({ exitCode: 0, signal: null, stdout: 'old', stderr: '' });
    expect(await read).toBe('old');
    expect(passScopedMemo.entryCount).toBe(0);
  });

  it('placeFrozenBrief drops the stored brief and manifest before tee', async () => {
    const passScopedMemo = new PassScopedArtifactMemo();
    passScopedMemo.beginPass('pass-1');
    let stdout = 'old';
    let teeExit = 0;
    const seenDuringTee: string[] = [];
    const { executor, calls } = fakeExecutor((call) => {
      if (isWrite(call)) {
        seenDuringTee.push(
          passScopedMemo.lookup(key('.lane/brief.md')).outcome +
            '/' +
            passScopedMemo.lookup(key('.lane/brief-manifest.json')).outcome,
        );
        return { exitCode: teeExit };
      }
      if (isRead(call)) return { stdout };
      return {};
    });
    const adapter = new AttemptArtifactAdapter({ executor, passScopedMemo });
    const place = () =>
      adapter.placeFrozenBrief({
        attemptId: 'att-1',
        worktreePath: '/wt/',
        proseMarkdown: 'new prose',
        manifestJson: '{"new":1}',
      });

    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('old');
    expect(await adapter.readBriefManifest('/wt')).toBe('old');
    expect(passScopedMemo.entryCount).toBe(2);

    expect((await place()).outcome).toBe('placed');
    expect(seenDuringTee).toEqual(['miss/miss', 'miss/miss']);
    stdout = 'new';
    expect(await adapter.readBriefFile('/wt', '.lane/brief.md')).toBe('new');
    expect(await adapter.readBriefManifest('/wt')).toBe('new');

    teeExit = 1;
    expect((await place()).outcome).toBe('refused');
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'miss' });
    expect(passScopedMemo.lookup(key('.lane/brief-manifest.json'))).toEqual({ outcome: 'miss' });

    // A refused root and a not-ignored brief target invalidate nothing and run nothing for the root.
    passScopedMemo.store(key('.lane/brief.md', 'local', ''), 'seed');
    passScopedMemo.store(key('.lane/brief.md', 'local', '/'), 'seed');
    const rootCalls = calls.length;
    for (const worktreePath of ['/', '//', '', 'relative']) {
      const refused = await adapter.placeFrozenBrief({
        attemptId: 'att-1',
        worktreePath,
        proseMarkdown: 'p',
        manifestJson: '{}',
      });
      expect(refused.outcome).toBe('refused');
    }
    expect(calls).toHaveLength(rootCalls);
    expect(passScopedMemo.lookup(key('.lane/brief.md', 'local', ''))).toEqual({ outcome: 'hit', text: 'seed' });
    expect(passScopedMemo.lookup(key('.lane/brief.md', 'local', '/'))).toEqual({ outcome: 'hit', text: 'seed' });

    passScopedMemo.store(key('.lane/brief.md'), 'kept');
    const notIgnored = fakeExecutor(() => ({ exitCode: 1 }));
    const guarded = new AttemptArtifactAdapter({ executor: notIgnored.executor, passScopedMemo });
    const result = await guarded.placeFrozenBrief({
      attemptId: 'att-1',
      worktreePath: '/wt',
      proseMarkdown: 'p',
      manifestJson: '{}',
    });
    expect(result.outcome).toBe('refused');
    expect(passScopedMemo.lookup(key('.lane/brief.md'))).toEqual({ outcome: 'hit', text: 'kept' });

    // Placement for one host leaves another host's entry alone.
    passScopedMemo.store(key('.lane/brief.md', 'name:alpha'), 'alpha-bytes');
    await place();
    expect(passScopedMemo.lookup(key('.lane/brief.md', 'name:alpha'))).toEqual({
      outcome: 'hit',
      text: 'alpha-bytes',
    });
  });
});

describe('AttemptArtifactAdapter without a memo', () => {
  it('cats every time', async () => {
    const { executor, calls } = fakeExecutor(() => ({ stdout: 'prose' }));
    const adapter = new AttemptArtifactAdapter({ executor });
    await adapter.readBriefFile('/wt', '.lane/brief.md');
    await adapter.readBriefFile('/wt', '.lane/brief.md');
    await adapter.readBriefManifest('/wt');
    await adapter.readBriefManifest('/wt');
    expect(READS(calls)).toHaveLength(4);
  });
});
