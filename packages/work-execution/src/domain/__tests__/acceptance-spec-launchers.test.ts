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
      ['timeout', '600', 'yarn', 'vitest', '-t', 'a|b'],
      ['timeout', '-s', 'KILL', '5', 'yarn', 'test'],
      ['nice', 'yarn', 'test'],
      ['nice', '-n', '5', 'yarn', 'test'],
      ['nice', 'env', 'FOO=1', 'node', 'x.mjs'],
      ['env', 'A=1', 'B=2', 'yarn', 'test'],
      ['corepack', 'yarn', 'build'],
      ['corepack', 'yarn', 'vitest', '-c', 'vitest.config.ts'],
      ['yarn', 'test'],
      ['node', '--eval', "console.log('hi')"],
      ['nohup', 'yarn', 'test'],
    ]) {
      expectAccepted(argv);
    }
  });
});
