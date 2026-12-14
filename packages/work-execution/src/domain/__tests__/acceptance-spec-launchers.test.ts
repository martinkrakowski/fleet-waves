import { describe, expect, it } from 'vitest';

import { AcceptanceSpec } from '../value-objects/AcceptanceSpec.vo.js';

const spec = (argv: string[]) => ({ commitRequired: true, diffCheck: true, commands: [{ argv }] });
const OPTED = { shellTestRunner: true } as const;
const REFUSAL = 'AcceptanceSpec command 1 must not run a shell';

function expectRefused(argv: string[]): void {
  for (const options of [undefined, OPTED]) {
    const made = AcceptanceSpec.create(spec(argv), options);
    expect(made.success, argv.join(' ')).toBe(false);
    expect(made.error?.message, argv.join(' ')).toBe(REFUSAL);
  }
}

function expectAccepted(argv: string[]): void {
  for (const options of [undefined, OPTED]) {
    expect(AcceptanceSpec.create(spec(argv), options).success, argv.join(' ')).toBe(true);
  }
}

describe('AcceptanceSpec launcher deny-by-default', () => {
  it('refuses the forms that reached a shell through a launcher', () => {
    for (const argv of [
      ['env', 'sh', '-c', 'x'],
      ['env', '-S', "'sh -c x'"],
      ['env', '--split=$SHELL', '-c', 'x'],
      ['/usr/bin/script', '-c', 'x'],
      ['script', '-c', 'echo;sh -c id'],
      ['nice', 'timeout', '5', 'env', 'A=1', 'script', '-c', 'x'],
      ['corepack', 'yarn', 'exec', 'sh'],
    ]) {
      expectRefused(argv);
    }
  });

  it('refuses every Tier A program whatever its arguments', () => {
    const programs = [
      'script', 'watch', 'xargs', 'find', 'parallel', 'su', 'sudo', 'doas', 'runuser', 'chroot', 'setpriv',
      'unshare', 'nsenter', 'ssh', 'rsh', 'flock', 'time', 'strace', 'ltrace', 'busybox', 'toybox', 'expect',
      'tclsh', 'command', 'exec', 'builtin', 'unbuffer', 'perl', 'ruby', 'awk', 'gawk', 'mawk', 'nawk', 'sed',
      'php', 'lua', 'python', 'python3', 'python3.12', 'make', 'git', 'tar', 'rsync', 'npx', 'bunx', 'docker',
    ];
    for (const program of programs) {
      expectRefused([program]);
      expectRefused([program, 'a', 'b']);
      expectRefused([`/usr/bin/${program}`, 'a']);
      expectRefused(['nice', program, 'a']);
    }
  });

  it('refuses the added shell names', () => {
    for (const shell of ['mksh', 'yash', 'posh', 'oksh', 'sash', 'elvish', 'nu', 'xonsh', 'pwsh']) {
      expectRefused([shell, '-c', 'x']);
      expectRefused(['env', shell, '-c', 'x']);
    }
  });

  it('refuses a launcher with no program, or a program word with quoting or expansion', () => {
    for (const argv of [
      ['env', 'FOO=1'], ['env'], ['nice'], ['nice', '-n', '5'], ['timeout', '5'], ['nohup'], ['corepack'],
      ['nice', "'sh"], ['nice', 'sh\\'], ['nice', 'y"arn"', 'test'], ['timeout', '5', '$X'], ['nice', 'a;b'],
    ]) {
      expectRefused(argv);
    }
  });

  it('refuses unknown launcher option shapes', () => {
    for (const argv of [['nice', '--adjust=5', 'yarn'], ['timeout', '--bogus', '5', 'yarn'], ['setsid', '-x', 'yarn'], ['env', '-u', 'A', 'yarn']]) {
      expectRefused(argv);
    }
  });

  it('refuses exec, dlx and -c/--call after a package manager, directly or via corepack', () => {
    for (const argv of [
      ['yarn', 'exec', 'x'], ['yarn', 'dlx', 'x'], ['npm', 'exec', 'x'], ['pnpm', 'dlx', 'x'], ['pnpm', 'exec', 'x'],
      ['npm', '-c', 'x', 'run'], ['npm', '--call', 'x'], ['npm', '--call=x'], ['corepack', 'pnpm', 'dlx', 'x'],
      ['corepack', 'yarn', 'exec', 'node'], ['nice', 'corepack', 'npm', 'exec', 'x'],
    ]) {
      expectRefused(argv);
    }
  });

  it('keeps accepted gate shapes, including metacharacters inside one argument', () => {
    for (const argv of [
      ['timeout', '600', 'yarn', 'vitest', '-t', 'a|b'], ['env', 'CI=1', 'FOO_2=x', 'yarn', 'test'], ['npm', 'run', 'build'], ['yarn', 'build', 'env'],
      ['timeout', '-s', 'KILL', '5', 'yarn', 'test'],
      ['nice', 'yarn', 'test'],
      ['nice', '-n', '5', 'yarn', 'test'],
      ['nice', 'env', 'FOO=1', 'node', 'x.mjs'],
      ['env', 'A=1', 'B=2', 'yarn', 'test'],
      ['corepack', 'yarn', 'build'],
      ['corepack', 'yarn', 'vitest', '-c', 'vitest.config.ts'],
      ['yarn', 'test'],
      ['node', '--eval', "console.log('hi')"],
    ]) {
      expectAccepted(argv);
    }
  });
  it('refuses every bypass found in the later reviews (allow-list)', () => {
    for (const argv of [
      ['taskset', '-a', 'sh'], ['taskset', '-c', '0', 'yarn', 'test'], ['taskset', '1', 'yarn'],
      ['npm', 'x', 'y'], ['npm', 'explore', 'p', '--', 'id'], ['npm', 'exec', 'x'], ['npm'], ['npm', '--yes', 'run', 'x'],
      ['pnpm', 'sh', 'x'], ['pnpm', 'x', 'y'], ['pnpm', 'create', 'x'], ['pnpm', 'run-x'],
      ['yarnpkg', 'exec', 'sh'], ['pnpx', 'x'], ['npx', 'x'],
      ['corepack', 'yarn@1.22.22', 'exec', 'sh'], ['corepack', 'yarn@1.22.22', 'dlx', 'x'], ['corepack', 'yarnpkg'],
      ['corepack', 'yarn@latest', 'test'], ['corepack', 'node', 'x.mjs'], ['corepack', 'npm@10.0.0', 'exec', 'x'],
      ['perl5.38.2', '-e', 'x'], ['bash5', '-c', 'x'], ['ksh93', '-c', 'x'], ['bash-static', '-c', 'x'],
      ['tclsh8.6'], ['ruby3.2', '-e', 'x'], ['php8.3', '-r', 'x'], ['lua5.4', '-e', 'x'], ['gmake'],
      ['setarch', 'x86_64', 'yarn'], ['prlimit', '--nproc=1', 'yarn'], ['systemd-run', 'yarn'],
      ['nohup', 'yarn', 'test'], ['nice', '--adjust=5', 'yarn'], ['nice', '-5', 'yarn'], ['nice', '-n', 'x', 'yarn'],
      ['timeout', '--preserve-status', '5', 'yarn'], ['timeout', '-v', '5', 'yarn'], ['timeout', 'yarn'],
      ['timeout', '-k', 'x', '5', 'yarn'], ['env', '-u', 'A', 'yarn'], ['env', 'A=1', 'ionice', 'yarn'],
      ['nice', 'setsid', 'yarn'], ['turbo', 'build'], ['turbo', 'daemon'], ['turbo', 'prune', 'x'], ['turbo', '--filter=x', 'run', 'build'], ['turbo'], ['echo', 'hi'], ['true'], ['mktemp'], ['vitest', 'run'],
    ]) {
      expectRefused(argv);
    }
  });

  it('accepts the allow-listed samples', () => {
    for (const argv of [
      ['corepack', 'yarn', 'build'], ['corepack', 'yarn@1.22.22', 'build'], ['corepack', 'pnpm@9.1.0', 'run', 'x'],
      ['yarn', 'test'], ['yarn', 'build'], ['node', 'scripts/x.mjs'], ['/usr/bin/node', 'x.mjs'],
      ['node', '--eval', "console.log('x')"],
      ['turbo', 'run', 'build'], ['turbo', 'test'], ['npm', 'run', 'test'], ['npm', 'run-script', 'x'], ['npm', 'test'], ['npm', 'ci'], ['pnpm', 'run', 'build'],
      ['nice', '-n', '10', 'env', 'A=1', 'node', 'x.mjs'],
      ['timeout', '600', 'yarn', 'vitest', '-t', 'a|b'], ['timeout', '--signal=KILL', '-k', '5s', '30', 'yarn', 'test'],
    ]) {
      expectAccepted(argv);
    }
    for (const options of [{ shellTestRunner: true }]) {
      expect(AcceptanceSpec.create(spec(['sh', 'tests/a.test.sh']), options).success).toBe(true);
    }
    expect(AcceptanceSpec.create(spec(['sh', 'tests/a.test.sh'])).success).toBe(false);
  });
});
