import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createCredentialKeychain,
  createHelperRun,
  type HelperResult,
  type HelperRun,
} from '../credential-keychain.js';

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    writeFileSync: vi.fn(real.writeFileSync),
    appendFileSync: vi.fn(real.appendFileSync),
    openSync: vi.fn(real.openSync),
    mkdirSync: vi.fn(real.mkdirSync),
    createWriteStream: vi.fn(real.createWriteStream),
    accessSync: vi.fn(real.accessSync),
    statSync: vi.fn(real.statSync),
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    writeFile: vi.fn(real.writeFile),
    appendFile: vi.fn(real.appendFile),
    open: vi.fn(real.open),
    mkdir: vi.fn(real.mkdir),
  };
});

const newSecret = (): string => randomBytes(32).toString('base64url');
const ACCOUNT = 'https://fleet.example.test:8443';
const PLATFORMS = [
  { platform: 'darwin', helper: '/usr/bin/security', noEntry: () => answer(44, '', 'no such item\n') },
  { platform: 'linux', helper: '/usr/bin/secret-tool', noEntry: () => answer(1) },
] as const;

const INVALID = { ok: false, reason: 'invalid-input' };
const FAILED = { ok: false, reason: 'keychain-error' };
const NOT_FOUND = { ok: false, reason: 'not-found' };
const UNAVAILABLE = { ok: false, reason: 'keychain-unavailable' };
const NOT_REMOVED = { ok: false, reason: 'not-removed' };

function answer(code: number, stdout: string | Buffer = '', stderr = ''): HelperResult {
  return { code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) };
}

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly stdin: string;
}

/** A keychain over a fake helper that gives the queued answers in order. */
function scripted(platform: string, answers: readonly HelperResult[]) {
  const calls: Call[] = [];
  const queue = [...answers];
  const run: HelperRun = async (file, args, stdin) => {
    calls.push({ file, args, stdin });
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected helper call');
    return next;
  };
  const keychain = createCredentialKeychain({ platform, run, isExecutable: () => true });
  return { keychain, calls };
}

const verbs = (calls: readonly Call[]): string[] =>
  calls.map((c) => (c.args[0] === '-i' ? (c.stdin.split(' ')[0] as string) : (c.args[0] as string)));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A small program standing in for the helper, run with this Node binary. */
function script(body: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'keychain-'));
  folders.push(folder);
  const file = path.join(folder, 'helper');
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('credential keychain', () => {
  it('stores the secret through standard input and never in an argument on macOS and Linux', async () => {
    for (const { platform } of PLATFORMS) {
      const secret = newSecret();
      const { keychain, calls } = scripted(platform, [answer(0), answer(0, `${secret}\n`)]);
      expect(await keychain.store(ACCOUNT, secret)).toEqual({ ok: true });
      const expectedArgs =
        platform === 'darwin'
          ? [['-i'], ['find-generic-password', '-s', 'fleet-v2', '-a', ACCOUNT, '-w']]
          : [
              ['store', '--label=fleet-v2', 'service', 'fleet-v2', 'account', ACCOUNT],
              ['lookup', 'service', 'fleet-v2', 'account', ACCOUNT],
            ];
      expect(calls.map((c) => c.args)).toEqual(expectedArgs);
      const input =
        platform === 'darwin' ? `add-generic-password -U -s fleet-v2 -a ${ACCOUNT} -w ${secret}\n` : secret;
      expect(calls.map((c) => c.stdin)).toEqual([input, '']);
      expect(calls.flatMap((c) => c.args).join(' ')).not.toContain(secret);
    }
  });

  it('starts only the fixed absolute helper path with four environment names at most', async () => {
    for (const { platform, helper } of PLATFORMS) {
      const secret = newSecret();
      const checked: string[] = [];
      const started: string[] = [];
      const answers = [answer(0), answer(0, secret), answer(0, secret), answer(0), answer(44)];
      if (platform === 'linux') answers[4] = answer(0);
      const keychain = createCredentialKeychain({
        platform,
        isExecutable: (file) => checked.push(file) > 0,
        run: async (file) => {
          started.push(file);
          return answers.shift() as HelperResult;
        },
      });
      await keychain.store(ACCOUNT, secret);
      await keychain.read(ACCOUNT);
      await keychain.remove(ACCOUNT);
      expect(started).toEqual(Array(5).fill(helper));
      expect(checked).toEqual(Array(5).fill(helper));
    }

    const file = script('process.stdout.write(JSON.stringify(process.env));');
    const full = {
      HOME: '/h',
      LANG: 'C',
      XDG_RUNTIME_DIR: '/r',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/b',
    };
    const seen = async (source: Record<string, string>): Promise<unknown> => {
      const result = await createHelperRun({ source })(file, [], '');
      return JSON.parse(String(result?.stdout));
    };
    expect(await seen({ ...full, PATH: '/x', OTHER: 'y' })).toEqual(full);
    expect(await seen({ HOME: '/h', PATH: '/x' })).toEqual({ HOME: '/h' });
  });

  it('read answers the stored secret and refuses one of the wrong shape', async () => {
    for (const { platform } of PLATFORMS) {
      for (const secret of ['a'.repeat(32), 'Z'.repeat(128), newSecret()]) {
        for (const output of [secret, `${secret}\n`]) {
          const { keychain } = scripted(platform, [answer(0, output)]);
          expect(await keychain.read(ACCOUNT)).toEqual({ ok: true, secret });
        }
      }
      const good = newSecret();
      const wrong: (string | Buffer)[] = [
        '',
        '\n',
        'a'.repeat(31),
        'a'.repeat(129),
        `${good}\n\n`,
        `${good}\r\n`,
        ` ${good}`,
        `${good}\n${good}`,
        `${good}!`,
        Buffer.concat([Buffer.from(good), Buffer.from([0xff, 0xfe])]),
        Buffer.concat([Buffer.from(good), Buffer.from([0])]),
      ];
      for (const output of wrong) {
        const { keychain } = scripted(platform, [answer(0, output)]);
        expect(await keychain.read(ACCOUNT)).toEqual(FAILED);
      }
    }
  });

  it('store fails when the entry does not read back and removes a different one', async () => {
    for (const { platform, noEntry } of PLATFORMS) {
      const secret = newSecret();
      const removal = platform === 'darwin' ? 'delete-generic-password' : 'clear';
      for (const other of [newSecret(), 'short']) {
        for (const removalAnswer of [answer(0), answer(2, '', 'locked'), null]) {
          const { keychain, calls } = scripted(platform, [answer(0), answer(0, other), removalAnswer]);
          expect(await keychain.store(ACCOUNT, secret)).toEqual(FAILED);
          expect(calls).toHaveLength(3);
          expect(verbs(calls)[2]).toBe(removal);
        }
      }
      for (const readBack of [noEntry(), answer(2), null]) {
        const { keychain, calls } = scripted(platform, [answer(0), readBack]);
        expect(await keychain.store(ACCOUNT, secret)).toEqual(FAILED);
        expect(calls).toHaveLength(2);
        expect(verbs(calls)).not.toContain(removal);
      }
      for (const written of [answer(1, '', 'denied'), null]) {
        const { keychain, calls } = scripted(platform, [written]);
        expect(await keychain.store(ACCOUNT, secret)).toEqual(FAILED);
        expect(calls).toHaveLength(1);
      }
    }
  });

  it('changes of one account run one after the other and keep the later token', async () => {
    let entry: string | undefined;
    const run: HelperRun = async (_file, args, stdin) => {
      await new Promise((resolve) => setImmediate(resolve));
      if (args[0] === 'store') entry = stdin;
      if (args[0] === 'clear') entry = undefined;
      if (args[0] === 'search') return answer(0, entry ?? '');
    if (args[0] !== 'lookup') return answer(0);
      return entry === undefined ? answer(1) : answer(0, entry);
    };
    const open = () => createCredentialKeychain({ platform: 'linux', run, isExecutable: () => true });
    const later = newSecret();
    const stored = await Promise.all([open().store(ACCOUNT, newSecret()), open().store(ACCOUNT, later)]);
    expect(stored).toEqual([{ ok: true }, { ok: true }]);
    expect(entry).toBe(later);
    const mixed = await Promise.all([open().store(ACCOUNT, newSecret()), open().remove(ACCOUNT)]);
    expect(mixed).toEqual([{ ok: true }, { ok: true }]);
    expect(entry).toBeUndefined();
  });

  it('rejects live object arguments without reading or coercing them', async () => {
    const touched = vi.fn();
    const trap = (): never => {
      touched();
      throw new Error('touched');
    };
    const handler = new Proxy({}, { get: () => trap }) as ProxyHandler<object>;
    const accessor = Object.defineProperties({}, { length: { get: trap }, toString: { get: trap } });
    const hole = [1, 2, 3];
    delete hole[1];
    const hostile: unknown[] = [
      null,
      undefined,
      7,
      true,
      10n,
      Symbol('s'),
      { length: 40, 0: 'a' },
      { length: 1e12 },
      {},
      hole,
      [ACCOUNT],
      JSON.parse('{"__proto__":{"polluted":true},"constructor":1}'),
      { toString: trap, valueOf: trap, [Symbol.toPrimitive]: trap },
      accessor,
      new Proxy({}, handler),
      new Proxy(trap, handler as ProxyHandler<typeof trap>),
    ];
    const { keychain, calls } = scripted('linux', []);
    for (const value of hostile) {
      const live = value as string;
      expect(await keychain.store(live, newSecret())).toEqual(INVALID);
      expect(await keychain.store(ACCOUNT, live)).toEqual(INVALID);
      expect(await keychain.read(live)).toEqual(INVALID);
      expect(await keychain.remove(live)).toEqual(INVALID);
    }
    expect(touched).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('an exit 1 with any output is a keychain error and not a missing entry', async () => {
    for (const noisy of [answer(1, 'x'), answer(1, '', 'x'), answer(1, '\n'), answer(1, '', '\n')]) {
      const reading = scripted('linux', [noisy]);
      expect(await reading.keychain.read(ACCOUNT)).toEqual(FAILED);
      const removing = scripted('linux', [noisy]);
      expect(await removing.keychain.remove(ACCOUNT)).toEqual(FAILED);
      expect(removing.calls).toHaveLength(1);
      const verifying = scripted('linux', [answer(0), noisy]);
      expect(await verifying.keychain.remove(ACCOUNT)).toEqual(NOT_REMOVED);
    }
  });

  it('remove fails when the entry can still be read', async () => {
    for (const { platform } of PLATFORMS) {
      const listed = [answer(0, newSecret()), answer(0, 'short'), answer(0, '', 'locked'), answer(1), answer(2), null];
      for (const readBack of listed) {
        const { keychain, calls } = scripted(platform, [answer(0), readBack]);
        expect(await keychain.remove(ACCOUNT)).toEqual(NOT_REMOVED);
        expect(calls).toHaveLength(2);
      }
    }
  });

  it('a missing entry is not-found and removing it succeeds', async () => {
    for (const { platform, noEntry } of PLATFORMS) {
      const reading = scripted(platform, [noEntry()]);
      expect(await reading.keychain.read(ACCOUNT)).toEqual(NOT_FOUND);
      for (const removal of [noEntry(), answer(0)]) {
        const removing = scripted(platform, [removal, platform === 'linux' ? answer(0) : noEntry()]);
        expect(await removing.keychain.remove(ACCOUNT)).toEqual({ ok: true });
        expect(removing.calls).toHaveLength(2);
      }
    }
    expect(await scripted('darwin', [answer(1)]).keychain.read(ACCOUNT)).toEqual(FAILED);
    expect(await scripted('linux', [answer(44)]).keychain.read(ACCOUNT)).toEqual(FAILED);
  });

  it('an unknown platform or a missing helper is keychain-unavailable and writes no file', async () => {
    const run = vi.fn<HelperRun>(async () => answer(0));
    const cases = [
      ...['win32', 'freebsd', '', '__proto__', 'constructor'].map((platform) => ({ platform, found: true })),
      { platform: 'darwin', found: false },
      { platform: 'linux', found: false },
    ];
    const writers = [
      fs.writeFileSync,
      fs.appendFileSync,
      fs.openSync,
      fs.mkdirSync,
      fs.createWriteStream,
      fsPromises.writeFile,
      fsPromises.appendFile,
      fsPromises.open,
      fsPromises.mkdir,
    ];
    for (const writer of writers) vi.mocked(writer).mockClear();
    for (const { platform, found } of cases) {
      const keychain = createCredentialKeychain({ platform, run, isExecutable: () => found });
      expect(await keychain.store(ACCOUNT, newSecret())).toEqual(UNAVAILABLE);
      expect(await keychain.read(ACCOUNT)).toEqual(UNAVAILABLE);
      expect(await keychain.remove(ACCOUNT)).toEqual(UNAVAILABLE);
    }
    expect(run).not.toHaveBeenCalled();
    for (const writer of writers) expect(writer).not.toHaveBeenCalled();
  });

  it('a timeout, a failure and oversized output are one fixed error without the output', async () => {
    const marker = newSecret();
    const print = (stream: string, bytes: number): string =>
      `process.${stream}.write(${JSON.stringify(marker)}.padEnd(${bytes}, 'a'));`;
    const programs = [
      `${print('stdout', 50)} process.exitCode = 3;`,
      `${print('stderr', 50)} process.exitCode = 3;`,
      `${print('stdout', 50)} setInterval(() => {}, 1000);`,
      `${print('stdout', 4097)}`,
      `${print('stderr', 4097)}`,
      `${print('stdout', 2049)} ${print('stderr', 2048)}`,
      `${print('stdout', 5000)} setInterval(() => {}, 1000);`,
      `process.kill(process.pid, 'SIGKILL');`,
    ];
    for (const program of programs) {
      const file = script(program);
      const real = createHelperRun({ source: {}, timeoutMs: 1500 });
      const keychain = createCredentialKeychain({
        platform: 'linux',
        isExecutable: () => true,
        run: (_file, args, stdin) => real(file, args, stdin),
      });
      const results = [await keychain.read(ACCOUNT), await keychain.remove(ACCOUNT)];
      results.push(await keychain.store(ACCOUNT, marker));
      expect(results).toEqual([FAILED, FAILED, FAILED]);
    }
    const throwing = createCredentialKeychain({
      platform: 'linux',
      isExecutable: () => true,
      run: async () => {
        throw new Error(marker);
      },
    });
    expect(await throwing.read(ACCOUNT)).toEqual(FAILED);

    const run = createHelperRun({ source: {}, timeoutMs: 20_000 });
    // Exactly the limit is accepted; a child past it is stopped well before the time limit.
    const atLimit = await run(script(`${print('stdout', 2048)} ${print('stderr', 2048)}`), [], '');
    expect((atLimit?.stdout.length ?? 0) + (atLimit?.stderr.length ?? 0)).toBe(4096);
    expect(await run(script(`${print('stdout', 5000)} setInterval(() => {}, 1000);`), [], '')).toBeNull();
    expect(await run('/nonexistent/helper', [], '')).toBeNull();
    const echo = script('process.stdin.pipe(process.stdout);');
    expect(String((await run(echo, [], marker))?.stdout)).toBe(marker);
  }, 60_000);

  it('the default run stops a helper after ten seconds and not before', async () => {
    const file = script('setInterval(() => {}, 1000);');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let result: HelperResult | undefined;
      const running = createHelperRun()(file, [], '').then((value) => (result = value));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBeNull();
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it('remove does not claim success while a locked entry is still listed', async () => {
    // Stands in for secret-tool with a locked entry: clear and lookup are silent, search lists it.
    const file = script(`
      if (process.argv[2] !== 'search') process.exit(1);
      process.stdout.write('[/item/1]\\n');
      process.stderr.write('attribute.service = fleet-v2\\n');
    `);
    const real = createHelperRun({ source: {} });
    const keychain = createCredentialKeychain({
      platform: 'linux',
      isExecutable: () => true,
      run: (_file, args, stdin) => real(file, args, stdin),
    });
    expect(await keychain.remove(ACCOUNT)).toEqual(NOT_REMOVED);
  });

  it('the default run answers null for a child that has no streams', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      const child = new EventEmitter();
      process.nextTick(() => child.emit('error', new Error('spawn EMFILE')));
      return child as unknown as ReturnType<typeof spawn>;
    });
    await expect(createHelperRun({ source: {} })('/unused', [], '')).resolves.toBeNull();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('the default check needs an executable regular file at the helper path', async () => {
    const run = vi.fn<HelperRun>(async () => answer(0, 'a'.repeat(32)));
    const keychain = createCredentialKeychain({ platform: 'linux', run });
    const stats = (isFile: boolean) => (() => ({ isFile: () => isFile })) as unknown as typeof fs.statSync;

    vi.mocked(fs.accessSync).mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    expect(await keychain.read(ACCOUNT)).toEqual(UNAVAILABLE);
    expect(fs.accessSync).toHaveBeenLastCalledWith('/usr/bin/secret-tool', fs.constants.X_OK);

    vi.mocked(fs.accessSync).mockImplementationOnce(() => undefined);
    vi.mocked(fs.statSync).mockImplementationOnce(stats(false));
    expect(await keychain.read(ACCOUNT)).toEqual(UNAVAILABLE);
    expect(run).not.toHaveBeenCalled();

    vi.mocked(fs.accessSync).mockImplementationOnce(() => undefined);
    vi.mocked(fs.statSync).mockImplementationOnce(stats(true));
    expect(await keychain.read(ACCOUNT)).toEqual({ ok: true, secret: 'a'.repeat(32) });
  });

  it('refuses an unsafe account or secret before starting a process', async () => {
    const { keychain, calls } = scripted('darwin', []);
    const accounts = [
      '',
      'https://a.test\n',
      'https://a.te\nst',
      'https://a.te\tst',
      'https://a.test ',
      ' https://a.test',
      'https://a".test',
      'https://a;b.test',
      'https://A.test',
      'https://a.test/',
      'https://a.test/path',
      'https://a.test:443',
      'http://localhost:80',
      'https://user@a.test',
      'http://a.test',
      'http://127.example.test',
      'http://10.0.0.1',
      'ftp://a.test',
      'a.test',
      `https://${'a'.repeat(293)}`,
    ];
    for (const account of accounts) {
      expect(await keychain.store(account, newSecret()), JSON.stringify(account)).toEqual(INVALID);
      expect(await keychain.read(account), JSON.stringify(account)).toEqual(INVALID);
      expect(await keychain.remove(account), JSON.stringify(account)).toEqual(INVALID);
    }
    const good = newSecret();
    const secrets = ['', 'a'.repeat(31), 'a'.repeat(129), `${good}\n`, `${good} x`, `${good}"`, `${good};`, `${good}é`];
    for (const secret of secrets) {
      expect(await keychain.store(ACCOUNT, secret), JSON.stringify(secret)).toEqual(INVALID);
    }
    expect(calls).toEqual([]);

    const accepted = [
      `https://${'a'.repeat(292)}`,
      'http://localhost:3000',
      'http://127.0.0.1',
      'http://[::1]:8080',
      'https://[2001:db8::1]',
    ];
    for (const account of accepted) {
      const { keychain: fresh } = scripted('linux', [answer(1)]);
      expect(await fresh.read(account), account).toEqual(NOT_FOUND);
    }
  });
});
