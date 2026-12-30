import { describe, expect, it } from 'vitest';

import { CI_PARITY_GATE_ARGV } from '../ci-gate-parity.js';
import {
  CI_PARITY_FAST_ARGV,
  CI_PARITY_SLOW_ARGV,
  classifyGateCommandPhase,
  gatePhaseIndexes,
  isCiOrderedGatePhaseCommandList,
  planGatePhases,
  CI_PARITY_LOCAL_ARGV,
  endsBeforeReadOnlySuites,
  gateCommandsKeepOrder,
} from '../gate-phases.js';

const cmd = (...argv: string[]) => ({ argv });

describe('classifyGateCommandPhase (GATEPHASE1)', () => {
  it('puts build, typecheck, lint and lint:arch in the fast phase', () => {
    for (const script of ['build', 'typecheck', 'lint', 'lint:arch', 'sync:check']) {
      expect(classifyGateCommandPhase(['yarn', script])).toBe('fast');
    }
  });

  it('puts the suites, the shell tests, the e2e scenarios and the duplication scan in the slow phase', () => {
    for (const argv of [
      ['yarn', 'test'],
      ['yarn', 'test:bin'],
      ['yarn', 'test:e2e'],
      ['node', 'scripts/check-duplication.mjs'],
      ['node', 'scripts/check-duplication.mjs', '--base', 'x'],
      ['yarn', 'turbo', 'run', 'test'],
    ]) {
      expect(classifyGateCommandPhase(argv)).toBe('slow');
    }
  });

  it('leaves an argv with no classification unclassified', () => {
    expect(classifyGateCommandPhase(['make', 'all'])).toBeUndefined();
    expect(classifyGateCommandPhase(['node', 'scripts/other.mjs'])).toBeUndefined();
    expect(classifyGateCommandPhase(['yarn', 'workspace', 'x', 'test'])).toBeUndefined();
    expect(classifyGateCommandPhase([])).toBeUndefined();
  });
});

describe('planGatePhases (GATEPHASE1)', () => {
  it('splits the CI-parity set into the cheap checks and the slow tail, keeping CI order', () => {
    const plan = planGatePhases(CI_PARITY_GATE_ARGV.map((argv) => ({ argv })));
    expect(plan.kind).toBe('two-phase');
    if (plan.kind !== 'two-phase') return;
    const names = (indexes: readonly number[]) => indexes.map((index) => CI_PARITY_GATE_ARGV[index]!.join(' '));
    expect(names(plan.fast)).toEqual([
      'yarn check:model-family-fixtures',
      'node scripts/check-turbo-env.mjs',
      'node scripts/check-hostile-input-ratchet.mjs',
      'node scripts/check-matcherless-expect.mjs',
      'yarn build',
      'yarn typecheck',
      'yarn lint',
      'yarn lint:arch',
      'yarn sync:check',
    ]);
    expect(names(plan.slow)).toEqual([
      'node scripts/check-duplication.mjs',
      'yarn test',
      'yarn test:bin',
      'yarn test:e2e',
    ]);
  });

  it('keeps today single phase when no command is classified slow (fail safe)', () => {
    expect(planGatePhases([cmd('make', 'all'), cmd('yarn', 'build')])).toEqual({ kind: 'single' });
    expect(planGatePhases([])).toEqual({ kind: 'single' });
  });

  it('keeps the single phase when nothing is left for phase one', () => {
    expect(planGatePhases([cmd('yarn', 'test')])).toEqual({ kind: 'single' });
  });

  it('keeps an unclassified command in phase one so it still runs before review', () => {
    const plan = planGatePhases([cmd('make', 'all'), cmd('yarn', 'test')]);
    expect(plan).toEqual({ kind: 'two-phase', fast: [0], slow: [1] });
  });

  it('answers every index for a single plan and for the whole gate', () => {
    const two = planGatePhases([cmd('yarn', 'build'), cmd('yarn', 'test')]);
    expect(gatePhaseIndexes(two, 2, 'fast')).toEqual([0]);
    expect(gatePhaseIndexes(two, 2, 'slow')).toEqual([1]);
    expect(gatePhaseIndexes(two, 2, 'all')).toEqual([0, 1]);
    expect(gatePhaseIndexes({ kind: 'single' }, 3, 'slow')).toEqual([0, 1, 2]);
  });
});

describe('isCiOrderedGatePhaseCommandList (GATEPHASE1)', () => {
  it('treats the whole parity set and each of its halves as CI ordered', () => {
    expect(isCiOrderedGatePhaseCommandList(CI_PARITY_GATE_ARGV.map((argv) => ({ argv })))).toBe(true);
    expect(isCiOrderedGatePhaseCommandList(CI_PARITY_FAST_ARGV.map((argv) => ({ argv })))).toBe(true);
    expect(isCiOrderedGatePhaseCommandList(CI_PARITY_SLOW_ARGV.map((argv) => ({ argv })))).toBe(true);
  });

  it('does not order an unrelated list', () => {
    expect(isCiOrderedGatePhaseCommandList([cmd('yarn', 'typecheck'), cmd('yarn', 'build')])).toBe(false);
  });
});

describe('planGatePhases with the slow suites taken from CI', () => {
  const parity = CI_PARITY_GATE_ARGV.map((argv) => ({ argv }));

  it('defers exactly the three suites CI runs whole and keeps the duplication scan local', () => {
    const plan = planGatePhases(parity, true);
    expect(plan.kind === 'two-phase' && plan.slow.map((index) => parity[index]!.argv.join(' '))).toEqual(['yarn test', 'yarn test:bin', 'yarn test:e2e']);
    expect(plan.kind === 'two-phase' && plan.fast.map((index) => parity[index]!.argv.join(' '))).toContain('node scripts/check-duplication.mjs');
  });

  it('keeps the local half in CI order, so the build still runs first', () => {
    const plan = planGatePhases(parity, true);
    expect(isCiOrderedGatePhaseCommandList(plan.kind === 'two-phase' ? plan.fast.map((index) => parity[index]!) : [])).toBe(true);
  });

  it('keeps a suite with arguments local: CI does not run that command', () => {
    expect(planGatePhases([cmd('yarn', 'build'), cmd('yarn', 'test', '--filter=x')], true)).toEqual({ kind: 'single' });
  });
});

describe('the order inside the second phase', () => {
  const list = (argvs: readonly (readonly string[])[]) => argvs.map((argv) => ({ argv: [...argv] }));

  it('ends everything but the shell and e2e suites before those two start', () => {
    const slow = list(CI_PARITY_SLOW_ARGV);
    expect(gateCommandsKeepOrder(slow)).toBe(false);
    expect(slow.filter((command) => !endsBeforeReadOnlySuites(command, slow)).map((command) => command.argv.join(' '))).toEqual([
      'yarn test:bin',
      'yarn test:e2e',
    ]);
  });

  it('keeps the strict order of every other parity list, and changes nothing for a list of its own', () => {
    for (const argvs of [
      [...CI_PARITY_FAST_ARGV, ...CI_PARITY_SLOW_ARGV],
      CI_PARITY_FAST_ARGV,
      CI_PARITY_LOCAL_ARGV,
      [...CI_PARITY_SLOW_ARGV, ['yarn', 'build']],
      [...CI_PARITY_SLOW_ARGV, ['yarn', 'turbo', 'run', 'test', '--filter=@fleet/cli']],
    ]) {
      const commands = list(argvs);
      expect(gateCommandsKeepOrder(commands)).toBe(true);
      expect(commands.some((command) => endsBeforeReadOnlySuites(command, commands))).toBe(false);
    }
    const own = list([['yarn', 'test'], ['yarn', 'test:bin']]);
    expect(gateCommandsKeepOrder(own)).toBe(false);
    expect(own.some((command) => endsBeforeReadOnlySuites(command, own))).toBe(false);
  });
});
