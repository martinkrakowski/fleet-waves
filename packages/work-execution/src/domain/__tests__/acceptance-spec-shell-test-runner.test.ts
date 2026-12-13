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
