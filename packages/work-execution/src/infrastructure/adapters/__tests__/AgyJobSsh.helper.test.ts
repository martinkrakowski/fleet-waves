import { accessSync, constants, mkdirSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { agyJobSshFiles, agyJobSshIsPrivate } from '../AgyJobSsh.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const created: string[] = [];

async function jobFolder(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agy-job-ssh-'));
  created.push(directory);
  return directory;
}

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Absolute path of the real ssh client on this host, found through PATH. */
function realSshBin(): string {
  for (const folder of (process.env.PATH ?? '').split(':')) {
    if (folder.length === 0) continue;
    const candidate = join(folder, 'ssh');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error('no ssh client on PATH');
}

/** Writes the rendered config and executable wrapper into a job folder. */
async function installJobSsh(
  directory: string,
  userConfig: string,
  systemConfig = join(directory, 'absent_system_config'),
): Promise<ReturnType<typeof agyJobSshFiles> & {}> {
  const files = agyJobSshFiles({ directory, sshBin: realSshBin(), userConfig, systemConfig });
  if (files === null) throw new Error('valid paths were refused');
  await writeFile(files.config.path, files.config.text);
  mkdirSync(join(directory, 'bin'), { recursive: true });
  await writeFile(files.wrapper.path, files.wrapper.text, { mode: 0o755 });
  return files;
}

/** Records the argv and options it was given and answers with one fixed outcome. */
function answeringExecutor(
  stdout: string,
  overrides: Partial<CommandRunResult> = {},
): {
  executor: CommandExecutorPort;
  calls: readonly { readonly argv: readonly string[]; readonly options?: CommandRunOptions }[];
} {
  const calls: { readonly argv: readonly string[]; readonly options?: CommandRunOptions }[] = [];
  const executor: CommandExecutorPort = {
    async run(argv, options) {
      calls.push({ argv, options });
      return { exitCode: 0, signal: null, stdout, stderr: '', ...overrides };
    },
  };
  return { executor, calls };
}

/** The `key value` settings of one `ssh -G` answer. */
function settingLines(stdout: string): Map<string, string> {
  const lines = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const split = line.indexOf(' ');
    if (split > 0) lines.set(line.slice(0, split), line.slice(split + 1));
  }
  return lines;
}

/**
 * The control path the client resolved. A client that has the path turned off
 * prints `none`; a client that names no path prints no line at all. Both say
 * that the job shares no connection.
 */
function resolvedControlPath(settings: Map<string, string>): string {
  return settings.get('controlpath') ?? 'none';
}

/** A private `ssh -G` answer with a known baseline value. */
const PRIVATE_ANSWER = 'controlmaster false\n';

/** Folder spellings that are not the normal form of an absolute folder. */
const NON_NORMAL_DIRECTORIES: readonly string[] = [
  '',
  'relative/job',
  './job',
  '../job',
  '/',
  '//',
  '/..',
  '/.',
  '/var/tmp/../job',
  '/var/tmp/job/..',
  '/var/tmp/./job',
  '/var/tmp/job/.',
  '//var/tmp/job',
  '/var//tmp/job',
  '/var/tmp/job/',
];

describe('per-job ssh config and wrapper', () => {
  it('gives every connection of a job its own ssh connection, the jump included', async () => {
    const directory = await jobFolder();
    const userConfig = join(directory, 'user_config');
    await writeFile(
      userConfig,
      ['Host near', '  HostName 127.0.0.1', '  Port 1', '  ControlMaster auto', '', 'Host far', '  ProxyJump near', ''].join('\n'),
    );
    const files = await installJobSsh(directory, userConfig);
    const executor = new LocalExecutor();

    expect(await agyJobSshIsPrivate(executor, directory)).toBe(true);

    // The jump host has ControlMaster auto in the included user config; the
    // first-obtained-value rule must still leave its resolved settings private.
    const near = await executor.run([files.wrapper.path, '-G', 'near']);
    expect(near.exitCode).toBe(0);
    const nearSettings = settingLines(near.stdout);
    expect(nearSettings.get('controlmaster')).toBe('false');
    expect(resolvedControlPath(nearSettings)).toBe('none');

    // ProxyJump starts a second ssh through an implicit ProxyCommand; that
    // command must carry the same -F config rather than only command-line options.
    const jump = await executor.run([files.wrapper.path, '-v', '-o', 'BatchMode=yes', 'far', 'true'], {
      timeoutMs: 15_000,
    });
    const proxyLines = jump.stderr.split('\n').filter((line) => line.includes('Setting implicit ProxyCommand'));
    expect(proxyLines.length).toBe(1);
    expect(proxyLines[0]).toContain(`-F ${files.config.path}`);
    expect(files.config.text.startsWith('Match all\nControlMaster no\nControlPath none\nControlPersist no\nInclude ')).toBe(true);
    expect(files.wrapper.text).toBe(`#!/bin/sh\nexec ${realSshBin()} -F ${files.config.path} "$@"\n`);
  }, 20_000);

  it('keeps the other settings of the user config', async () => {
    const directory = await jobFolder();
    const userConfig = join(directory, 'user_config');
    await writeFile(
      userConfig,
      ['Host near', '  HostName 127.0.0.1', '  Port 1', '  User jobuser', '  ServerAliveInterval 42', ''].join('\n'),
    );
    const files = await installJobSsh(directory, userConfig);
    const answer = await new LocalExecutor().run([files.wrapper.path, '-G', 'near']);

    expect(answer.exitCode).toBe(0);
    const settings = settingLines(answer.stdout);
    expect(settings.get('hostname')).toBe('127.0.0.1');
    expect(settings.get('port')).toBe('1');
    expect(settings.get('user')).toBe('jobuser');
    expect(settings.get('serveraliveinterval')).toBe('42');
    expect(settings.get('controlmaster')).toBe('false');
  }, 15_000);

  it('gives no files for a path that a shell would split or expand', () => {
    const directory = '/var/tmp/job';
    const valid = agyJobSshFiles({
      directory,
      sshBin: '/usr/bin/ssh',
      userConfig: '/etc/fleet/user_ssh_config',
      systemConfig: '/etc/ssh/ssh_config',
    });
    expect(valid?.config.path).toBe('/var/tmp/job/ssh_config');
    expect(valid?.wrapper.path).toBe('/var/tmp/job/bin/ssh');

    const hostile = [
      'relative/job',
      '/var/tmp/my job',
      '/var/tmp/$HOME',
      '/var/tmp/`id`',
      '/var/tmp/$(id)',
      '/var/tmp/a;b',
      '/var/tmp/a|b',
      '/var/tmp/a&b',
      '/var/tmp/a*b',
      '/var/tmp/a?b',
      '/var/tmp/a[b]',
      "/var/tmp/a'b",
      '/var/tmp/a"b',
      '/var/tmp/a\\b',
      '/var/tmp/a\nb',
      '',
      '/var/tmp/a\tb',
      '~/job',
      '/var/tmp/~job',
      '/var/tmp/%h',
      '/var/tmp/a#b',
      '/var/tmp/a<b',
      '/var/tmp/a>b',
      '/var/tmp/a(b',
      '/var/tmp/a)b',
      '/var/tmp/a{b',
      '/var/tmp/a}b',
    ];
    for (const path of hostile) {
      expect(agyJobSshFiles({ directory: path, sshBin: '/usr/bin/ssh', userConfig: '/etc/fleet/user_ssh_config', systemConfig: '/etc/ssh/ssh_config' })).toBeNull();
      expect(agyJobSshFiles({ directory, sshBin: path, userConfig: '/etc/fleet/user_ssh_config', systemConfig: '/etc/ssh/ssh_config' })).toBeNull();
      expect(agyJobSshFiles({ directory, sshBin: '/usr/bin/ssh', userConfig: path, systemConfig: '/etc/ssh/ssh_config' })).toBeNull();
      expect(agyJobSshFiles({ directory, sshBin: '/usr/bin/ssh', userConfig: '/etc/fleet/user_ssh_config', systemConfig: path })).toBeNull();
    }
  });

  it('gives no files for a job folder that is not in normal form', () => {
    const render = (directory: string) => agyJobSshFiles({
      directory,
      sshBin: '/usr/bin/ssh',
      userConfig: '/etc/fleet/user_ssh_config',
      systemConfig: '/etc/ssh/ssh_config',
    });
    for (const directory of NON_NORMAL_DIRECTORIES) {
      expect(render(directory), JSON.stringify(directory)).toBeNull();
    }
    // Dots inside a name are ordinary characters.
    for (const directory of ['/job', '/var/tmp/.job', '/var/tmp/..job', '/var/tmp/job..1']) {
      expect(render(directory)?.config.path).toBe(`${directory}/ssh_config`);
      expect(render(directory)?.wrapper.path).toBe(`${directory}/bin/ssh`);
    }
  });

  it('is not private when the client reports a shared connection or cannot be asked', async () => {
    const directory = await jobFolder();
    const executor = new LocalExecutor();

    // A real client given a config that turns sharing on reports it in -G.
    const sharedConfig = join(directory, 'shared_config');
    await writeFile(sharedConfig, 'Match all\nControlMaster auto\nControlPath /tmp/shared-ssh\n');
    mkdirSync(join(directory, 'bin'), { recursive: true });
    await writeFile(
      join(directory, 'bin', 'ssh'),
      `#!/bin/sh\nexec ${realSshBin()} -F ${sharedConfig} "$@"\n`,
      { mode: 0o755 },
    );
    expect(await agyJobSshIsPrivate(executor, directory)).toBe(false);

    // A shared setting, a controlpath line, a failed command or a spawn error
    // each give false, and the exact argv is checked on every call.
    const cases: readonly CommandRunResult[] = [
      { exitCode: 0, signal: null, stdout: 'controlmaster auto\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'controlmaster true\n', stderr: '' },
      { exitCode: 0, signal: null, stdout: 'controlmaster false\ncontrolpath /tmp/shared-ssh\n', stderr: '' },
      { exitCode: 255, signal: null, stdout: 'controlmaster false\n', stderr: 'ssh failed' },
      { exitCode: null, signal: null, stdout: 'controlmaster false\n', stderr: '', error: 'spawn failed' },
    ];
    for (const answer of cases) {
      const { executor: fake, calls } = answeringExecutor(answer.stdout, answer);
      expect(await agyJobSshIsPrivate(fake, directory)).toBe(false);
      expect(calls.length).toBe(1);
      expect(calls[0].argv).toEqual([join(directory, 'bin/ssh'), '-G', 'fleet-check']);
    }
    const throwing: CommandExecutorPort = {
      async run() {
        throw new Error('executor unavailable');
      },
    };
    expect(await agyJobSshIsPrivate(throwing, directory)).toBe(false);
  }, 15_000);

  it('is not private and asks no client for a job folder that is unsafe or not in normal form', async () => {
    for (const directory of [...NON_NORMAL_DIRECTORIES, '/var/tmp/my job', '/var/tmp/$HOME']) {
      const { executor, calls } = answeringExecutor(PRIVATE_ANSWER);
      expect(await agyJobSshIsPrivate(executor, directory), JSON.stringify(directory)).toBe(false);
      expect(calls.length).toBe(0);
    }
  });

  it('is private when the client names no control path or says that the path is disabled', async () => {
    const directory = await jobFolder();

    // A client that leaves the line out and a client that prints the disabled
    // path both say that this job shares no connection.
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\n').executor, directory)).toBe(true);
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\ncontrolpath none\n').executor, directory)).toBe(true);

    // A named path is a path another process could own, and a shared
    // connection is shared whatever the path says.
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\ncontrolpath /tmp/shared-ssh\n').executor, directory)).toBe(false);
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster auto\ncontrolpath none\n').executor, directory)).toBe(false);
  });

  it('works when the user has no ssh config', async () => {
    const directory = await jobFolder();
    const files = await installJobSsh(directory, join(directory, 'absent_user_config'));
    const executor = new LocalExecutor();

    expect(files.config.text).toContain(`Include ${join(directory, 'absent_user_config')}\n`);
    expect(await agyJobSshIsPrivate(executor, directory)).toBe(true);
    const answer = await executor.run([files.wrapper.path, '-G', 'fleet-check']);
    expect(answer.exitCode).toBe(0);
    expect(settingLines(answer.stdout).get('controlmaster')).toBe('false');
    expect(resolvedControlPath(settingLines(answer.stdout))).toBe('none');
  }, 15_000);
});

/**
 * Hostile input is decoded once at the boundary through one `createCodec`
 * schema, after a strict line reader; every later read uses the decoded value.
 * Every refusal is a typed `false` result, never a thrown named error. The
 * input is parsed text, so it can hold no accessor and no trap.
 */
describe('hostile input at the ssh -G boundary', () => {
  const directory = '/var/tmp/job';

  it('bounded bytes: an answer over 64 KiB is false, a typed result', async () => {
    // Many short lines, each of which is an ignored setting: only the size of
    // the whole answer tells the two apart.
    const line = 'unknown value\n';
    const fitting = Math.floor((64 * 1024 - PRIVATE_ANSWER.length) / line.length);
    const under = PRIVATE_ANSWER + line.repeat(fitting);
    const over = under + line;
    expect(Buffer.byteLength(under)).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(over)).toBeGreaterThan(64 * 1024);

    const { executor, calls } = answeringExecutor(over);
    expect(await agyJobSshIsPrivate(executor, directory)).toBe(false);
    // The capture itself is bounded too.
    expect(calls[0].options?.maxBufferBytes).toBe(64 * 1024 + 1);
    expect(await agyJobSshIsPrivate(answeringExecutor(under).executor, directory)).toBe(true);
  });

  it('schema validation: unparsable text, a missing controlmaster line, an empty value or a wrong type are typed false', async () => {
    expect(await agyJobSshIsPrivate(answeringExecutor(PRIVATE_ANSWER).executor, directory)).toBe(true);
    for (const stdout of [
      'not a setting\n',
      'controlmaster false\nbad:line\n',
      'hostname 127.0.0.1\nport 1\n',
      'controlmaster \n',
      'controlmaster 999\n',
      'controlmaster ' + 'a'.repeat(64) + '\n',
      'controlmaster false\ncontrolpath \n',
    ]) {
      expect(await agyJobSshIsPrivate(answeringExecutor(stdout).executor, directory)).toBe(false);
    }
  });

  it('exact keys: an unknown key is ignored and the result depends on two names only', async () => {
    const withUnknown = 'hostname example\ncontrolmaster false\nidentityfile /one\nidentityfile /two\ncustomflag anything at all\n';
    expect(await agyJobSshIsPrivate(answeringExecutor(withUnknown).executor, directory)).toBe(true);
    expect(await agyJobSshIsPrivate(answeringExecutor(withUnknown.replace('false', 'auto')).executor, directory)).toBe(false);
    expect(await agyJobSshIsPrivate(answeringExecutor(withUnknown + 'controlpath /tmp/shared\n').executor, directory)).toBe(false);
  });

  it('exact keys: neither the number nor the length of unknown keys changes the result', async () => {
    const many = Array.from({ length: 150 }, (_, i) => `unknown${i} value\n`).join('');
    const long = `unknown ${'x'.repeat(20_000)}\n`;
    for (const unknown of [many, long, many + long]) {
      expect(await agyJobSshIsPrivate(answeringExecutor(PRIVATE_ANSWER + unknown).executor, directory)).toBe(true);
      expect(await agyJobSshIsPrivate(answeringExecutor(unknown + PRIVATE_ANSWER).executor, directory)).toBe(true);
      expect(await agyJobSshIsPrivate(answeringExecutor(`controlmaster auto\n${unknown}`).executor, directory)).toBe(false);
      expect(await agyJobSshIsPrivate(answeringExecutor(unknown).executor, directory)).toBe(false);
    }
  });

  it('reserved keys: __proto__, constructor and prototype are never used as keys and give the same typed result', async () => {
    expect(await agyJobSshIsPrivate(answeringExecutor(PRIVATE_ANSWER).executor, directory)).toBe(true);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(await agyJobSshIsPrivate(answeringExecutor(`${PRIVATE_ANSWER}${key} ignored\n`).executor, directory)).toBe(true);
      expect(await agyJobSshIsPrivate(answeringExecutor(`controlmaster auto\n${key} ignored\n`).executor, directory)).toBe(false);
    }
  });

  it('reads no array and refuses a repeated controlmaster or controlpath line with a typed false', async () => {
    expect(await agyJobSshIsPrivate(answeringExecutor(PRIVATE_ANSWER).executor, directory)).toBe(true);
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\ncontrolmaster false\n').executor, directory)).toBe(false);
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\ncontrolmaster auto\n').executor, directory)).toBe(false);
    expect(await agyJobSshIsPrivate(answeringExecutor('controlmaster false\ncontrolpath none\ncontrolpath none\n').executor, directory)).toBe(false);
  });
});
