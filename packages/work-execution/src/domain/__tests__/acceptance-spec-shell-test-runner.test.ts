import { describe, expect, it } from 'vitest';

import { AcceptanceSpec, isShellTestRunnerArgv } from '../value-objects/AcceptanceSpec.vo.js';
import { applyCiGateParity } from '../ci-gate-parity.js';

const spec = (argv: string[]) => ({ commitRequired: true, diffCheck: true, commands: [{ argv }] });
const OPTED = { shellTestRunner: true } as const;
const SHELL_REFUSAL = 'AcceptanceSpec command 1 must not run a shell';

describe('AcceptanceSpec shell test runner opt-in', () => {
  it('accepts exactly `sh tests/<name>.test.sh` when the project opts in', () => {
    for (const script of ['tests/a.test.sh', 'tests/fleet-v2-x.test.sh', 'tests/sub/dir/b_1.test.sh']) {
      const made = AcceptanceSpec.create(spec(['sh', script]), OPTED);
      expect(made.success).toBe(true);
      expect(made.value?.getCommands()[0]?.argv).toEqual(['sh', script]);
    }
  });

  it('refuses the same shape without the opt-in, by default and for explicit false', () => {
    for (const options of [undefined, {}, { shellTestRunner: false }]) {
      const made = AcceptanceSpec.create(spec(['sh', 'tests/a.test.sh']), options);
      expect(made.success).toBe(false);
      expect(made.error?.message).toBe(SHELL_REFUSAL);
    }
  });

  it('refuses every other shell use even when opted in', () => {
    const refused: string[][] = [
      ['sh', '-c', 'tests/a.test.sh'],
      ['sh', '-s'],
      ['sh', '-s', 'tests/a.test.sh'],
      ['sh'],
      ['sh', 'tests/a.sh'],
      ['sh', 'tests/a.test.sh', 'extra'],
      ['sh', 'tests/a.test.sh', '../../x'],
      ['sh', 'tests/a.test.sh', 'a/../../x'],
      ['sh', 'tests/a.test.sh', '-c'],
      ['sh', '../tests/a.test.sh'],
      ['sh', 'tests/../a.test.sh'],
      ['sh', 'tests/sub/../a.test.sh'],
      ['sh', '/abs/tests/a.test.sh'],
      ['sh', './tests/a.test.sh'],
      ['sh', 'tests//a.test.sh'],
      ['sh', 'tests/.hidden.test.sh'],
      ['sh', 'tests/a.test.sh;id'],
      ['sh', 'tests/a b.test.sh'],
      ['sh', 'tests/$(id).test.sh'],
      ['sh', 'tests/a.test.sh\n'],
      ['sh', 'tests/-x.test.sh'],
      ['bash', 'tests/a.test.sh'],
      ['dash', 'tests/a.test.sh'],
      ['/bin/sh', 'tests/a.test.sh'],
      ['zsh', 'tests/a.test.sh'],
    ];
    for (const argv of refused) {
      const made = AcceptanceSpec.create(spec(argv), OPTED);
      expect(made.success, argv.join(' ')).toBe(false);
    }
  });

  it('refuses a shell run through a launcher or a path-qualified program, opted in or not', () => {
    const refused: string[][] = [
      ['env', 'sh', '-c', 'x'],
      ['env', 'sh', 'tests/a.test.sh'],
      ['/usr/bin/env', 'sh', '-c', 'x'],
      ['env', '--split=$SHELL -c x'],
      ['env', '--sp=sh -c x'],
      ['env', '--sp', 'node x.mjs'],
      ['env', '-i', 'sh'],
      ['env', '-i', 'node', 'x.mjs'],
      ['env', '--', 'sh', '-c', 'x'],
      ['env', '--', 'node', 'x.mjs'],
      ['env', 'FOO=1', 'sh', '-c', 'x'],
      ['env', 'FOO=1', '-u', 'BAR', 'node', 'x.mjs'],
      ['nice', 'env', 'FOO=1', 'sh'],
      ['nice', 'env', '-S', 'node x.mjs'],
      ['timeout', '5', 'env', '--split=node x.mjs'],
      ['timeout', '5', '$SHELL'],
      ['timeout', '5', '${SHELL}', '-c', 'x'],
      ['nice', 'yarn', '$(id)'],
      ['nice', 'yarn', '`id`'],
      ['env', 'FOO=$BAR', 'node', 'x.mjs'],
      ['env', '-S', 'sh -c x'],
      ['env', '-S', "'sh -c x'"],
      ['env', '-S', '"sh -c x"'],
      ['env', '-S', 'sh\\ -c x'],
      ['env', '-S', 'yarn test'],
      ['env', '-i', '-S', 'node x.mjs'],
      ['env', '-iS', 'node x.mjs'],
      ['env', '--split-string', 'sh -c x'],
      ['env', '--split-string=sh -c x'],
      ['env', '--split-string=node x.mjs'],
      ['nice', "'sh'", '-c', 'x'],
      ['nice', '-n', '5', '"bash"', '-c', 'x'],
      ['timeout', '10', "'sh", '-c', 'x'],
      ['timeout', '10', 'sh\\', '-c', 'x'],
      ['xargs', '--shell=sh'],
      ['nice', '--x=sh'],
      ['env', '-i', 'FOO=1', 'bash', 'tests/a.test.sh'],
      ['nice', '-n', '5', 'sh', '-c', 'x'],
      ['timeout', '10', 'sh', '-c', 'x'],
      ['xargs', 'sh', '-c', 'x'],
      ['xargs', '-I{}', 'bash', '-c', '{}'],
      ['busybox', 'sh', '-c', 'x'],
      ['busybox', 'ash', 'tests/a.test.sh'],
      ['nohup', 'sh', 'tests/a.test.sh'],
      ['setsid', 'sh', '-c', 'x'],
      ['sudo', 'sh'],
      ['command', 'sh', '-c', 'x'],
      ['exec', 'sh'],
      ['./sh', 'tests/a.test.sh'],
      ['/bin/sh', 'tests/a.test.sh'],
      ['/usr/bin/bash', '-c', 'x'],
      ['ash', 'tests/a.test.sh'],
    ];
    for (const options of [undefined, OPTED]) {
      for (const argv of refused) {
        const made = AcceptanceSpec.create(spec(argv), options);
        expect(made.success, argv.join(' ')).toBe(false);
        expect(made.error?.message, argv.join(' ')).toBe(SHELL_REFUSAL);
      }
    }
  });

  it('keeps launchers that run no shell unchanged', () => {
    for (const argv of [['env', 'FOO=1', 'node', 'x.mjs'], ['nice', 'yarn', 'test'], ['timeout', '10', 'yarn', 'build'], ['nice', 'node', '--eval', "console.log('hello')"], ['env', 'FOO="bar baz"', 'node', 'x.mjs'], ['env', 'FOO=1', 'node', 'x.mjs'], ['env', 'A=1', 'B=2', 'yarn', 'test'], ['nice', 'env', 'FOO=1', 'node', 'x.mjs']]) {
      expect(AcceptanceSpec.create(spec(argv)).success, argv.join(' ')).toBe(true);
    }
  });

  it('keeps non-shell programs unchanged under either setting', () => {
    for (const options of [undefined, OPTED]) {
      expect(AcceptanceSpec.create(spec(['yarn', 'test']), options).success).toBe(true);
    }
  });

  it('isShellTestRunnerArgv is a pure shape check', () => {
    expect(isShellTestRunnerArgv(['sh', 'tests/a.test.sh'])).toBe(true);
    expect(isShellTestRunnerArgv(['sh', 'tests/a.test.sh', 'x'])).toBe(false);
  });

  it('CI parity (platform repositories) neither changes nor widens: no opt-in means the same refusal, and opted-in specs keep their commands', () => {
    const input = { acceptanceSpec: spec(['sh', 'tests/a.test.sh']) };
    const refused = applyCiGateParity(input);
    expect(refused.ok).toBe(false);
    const accepted = applyCiGateParity(input, undefined, OPTED);
    expect(accepted.ok).toBe(true);
    // The options are a separate argument: a flag inside the brief input is ignored.
    const smuggled = applyCiGateParity({ acceptanceSpec: spec(['sh', 'tests/a.test.sh']), shellTestRunner: true } as never);
    expect(smuggled.ok).toBe(false);
    // A spec with no shell is unchanged by the opt-in.
    const plain = { acceptanceSpec: spec(['yarn', 'lint']) };
    expect(applyCiGateParity(plain)).toEqual(applyCiGateParity(plain, undefined, OPTED));
  });
});
