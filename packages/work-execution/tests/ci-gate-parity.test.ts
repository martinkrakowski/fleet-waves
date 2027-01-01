// Unit GATE1: the pure CI-parity conducted gate command set.

import { describe, expect, it } from 'vitest';

import {
  CI_PARITY_GATE_ARGV,
  CI_PARITY_GATE_ARGV_V1,
  CI_PARITY_LIMIT_REASON,
  PROTOTYPE_POLLUTING_REASON,
  applyCiGateParity,
  gateArgvEquals,
  invokesPackageScript,
  isBaseScopedGateCommand,
  isCiOrderedGateCommandList,
  isCoveredByCiParity,
  isFilteredTestCommand,
  isPlatformRepository,
  workspaceTestFiles,
} from '../src/domain/ci-gate-parity.js';
import { AcceptanceSpec, MAX_GATE_COMMANDS } from '../src/domain/value-objects/AcceptanceSpec.vo.js';

function specOf(argvList: readonly (readonly string[])[]): Record<string, unknown> {
  return {
    commitRequired: true,
    diffCheck: true,
    commands: argvList.map((argv) => ({ argv })),
  };
}

const MINIMAL: readonly (readonly string[])[] = [['node', '--eval', 'process.exit(0)']];

describe('base-scoped Sonar-parity gate commands', () => {
  it('recognises exactly the argument-free duplication and matcherless-expect scripts', () => {
    expect(isBaseScopedGateCommand(['node', 'scripts/check-duplication.mjs'])).toBe(true);
    expect(isBaseScopedGateCommand(['node', 'scripts/check-matcherless-expect.mjs'])).toBe(true);
    expect(isBaseScopedGateCommand(['node', 'scripts/check-duplication.mjs', '--base', 'x'])).toBe(false);
    expect(isBaseScopedGateCommand(['node', 'scripts/check-turbo-env.mjs'])).toBe(false);
    expect(isBaseScopedGateCommand(['yarn', 'build'])).toBe(false);
  });

  it('the canonical set carries both, each exactly once, before the build', () => {
    const joined = CI_PARITY_GATE_ARGV.map((argv) => argv.join(' '));
    const build = joined.indexOf('yarn build');
    for (const script of ['node scripts/check-duplication.mjs', 'node scripts/check-matcherless-expect.mjs']) {
      expect(joined.filter((entry) => entry === script)).toHaveLength(1);
      expect(joined.indexOf(script)).toBeLessThan(build);
    }
  });

  it('a run frozen with the previous 11-command set keeps its CI-ordered treatment', () => {
    expect(CI_PARITY_GATE_ARGV_V1).toHaveLength(CI_PARITY_GATE_ARGV.length - 2);
    const frozen = CI_PARITY_GATE_ARGV_V1.map((argv) => ({ argv }));
    expect(isCiOrderedGateCommandList(frozen)).toBe(true);
    expect(isCiOrderedGateCommandList(frozen.slice(1))).toBe(false);
    expect(isCiOrderedGateCommandList(CI_PARITY_GATE_ARGV.map((argv) => ({ argv })))).toBe(true);
  });
});

describe('CI parity gate command set (GATE1)', () => {
  it('the canonical set fits the acceptance spec limits and validates as an AcceptanceSpec', () => {
    expect(CI_PARITY_GATE_ARGV.length).toBeLessThanOrEqual(MAX_GATE_COMMANDS);
    const created = AcceptanceSpec.create(specOf(CI_PARITY_GATE_ARGV));
    expect(created.success).toBe(true);
  });

  it('every canonical argv names a program the shell-basename guard accepts', () => {
    for (const argv of CI_PARITY_GATE_ARGV) {
      const base = argv[0].slice(argv[0].lastIndexOf('/') + 1);
      expect(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']).not.toContain(base);
    }
  });

  it('the canonical set runs the full test suite, the shell suite and e2e — never a filtered variant', () => {
    const argvList = CI_PARITY_GATE_ARGV.map((argv) => argv.join(' '));
    expect(argvList).toContain('yarn test');
    expect(argvList).toContain('yarn test:bin');
    expect(argvList).toContain('yarn test:e2e');
    expect(argvList).toContain('yarn sync:check');
    expect(argvList).toContain('yarn lint:arch');
    expect(argvList).toContain('yarn check:model-family-fixtures');
    expect(argvList).toContain('node scripts/check-turbo-env.mjs');
    expect(argvList).toContain('node scripts/check-hostile-input-ratchet.mjs');
    // SonarCloud-gate parity at round 0: duplicated-lines density and matcherless expect calls.
    expect(argvList).toContain('node scripts/check-duplication.mjs');
    expect(argvList).toContain('node scripts/check-matcherless-expect.mjs');
    for (const argv of CI_PARITY_GATE_ARGV) {
      expect(isFilteredTestCommand(argv)).toBe(false);
    }
  });

  it('invokesPackageScript matches the script position only', () => {
    expect(invokesPackageScript(['yarn', 'test'], 'test')).toBe(true);
    expect(invokesPackageScript(['yarn', 'run', 'test'], 'test')).toBe(true);
    expect(invokesPackageScript(['corepack', 'yarn', 'test'], 'test')).toBe(true);
    expect(invokesPackageScript(['turbo', 'test'], 'test')).toBe(true);
    expect(invokesPackageScript(['node', './scripts/check.js', 'yarn', 'test'], 'test')).toBe(false);
    expect(invokesPackageScript(['yarn', 'test:e2e'], 'test')).toBe(false);
    expect(invokesPackageScript(['yarn', 'test:e2e'], 'test:e2e')).toBe(true);
  });

  it('isFilteredTestCommand recognises a narrowed test command', () => {
    expect(isFilteredTestCommand(['yarn', 'test', '--filter=...[origin/main]'])).toBe(true);
    expect(isFilteredTestCommand(['turbo', 'test', '--filter', 'pkg'])).toBe(true);
    expect(isFilteredTestCommand(['yarn', 'turbo', 'run', 'test', '--filter=...[origin/main]'])).toBe(true);
    expect(isFilteredTestCommand(['yarn', 'turbo', 'test', '--filter', 'pkg'])).toBe(true);
    expect(isFilteredTestCommand(['corepack', 'yarn', 'turbo', 'run', 'test', '--filter', 'pkg'])).toBe(true);
    expect(isFilteredTestCommand(['yarn', 'turbo', 'build', 'test', '--filter=...[origin/main]'])).toBe(false);
    expect(isFilteredTestCommand(['yarn', 'turbo', 'run', 'test'])).toBe(false);
    expect(isFilteredTestCommand(['node', 'scripts/x.mjs', 'test', '--filter', 'pkg'])).toBe(false);
    expect(isFilteredTestCommand(['yarn', 'test'])).toBe(false);
    expect(isFilteredTestCommand(['yarn', 'lint'])).toBe(false);
  });

  it('isCiOrderedGateCommandList accepts the parity set and rejects short or reordered lists', () => {
    const commands = CI_PARITY_GATE_ARGV.map((argv) => ({ argv }));
    expect(isCiOrderedGateCommandList(commands)).toBe(true);
    expect(isCiOrderedGateCommandList(commands.slice(1))).toBe(false);
    const reordered = [...commands];
    [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
    expect(isCiOrderedGateCommandList(reordered)).toBe(false);
    expect(isCiOrderedGateCommandList([])).toBe(false);
  });

  it('gateArgvEquals compares elementwise', () => {
    expect(gateArgvEquals(['yarn', 'test'], ['yarn', 'test'])).toBe(true);
    expect(gateArgvEquals(['yarn', 'test'], ['yarn', 'test:e2e'])).toBe(false);
    expect(gateArgvEquals(['yarn'], ['yarn', 'test'])).toBe(false);
  });
});

describe('applyCiGateParity (GATE1)', () => {
  it('augments a minimal spec to the full parity set in the canonical order', () => {
    const result = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL) });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.changed).toBe(true);
    expect(result.spec.commands.map((command) => command.argv)).toEqual([
      ...CI_PARITY_GATE_ARGV.map((argv) => [...argv]),
      ['node', '--eval', 'process.exit(0)'],
    ]);
  });

  it('is idempotent: an already-parity spec is returned unchanged', () => {
    const first = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL) });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = applyCiGateParity({ acceptanceSpec: first.spec });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.changed).toBe(false);
    expect(second.spec.commands).toEqual(first.spec.commands);
  });

  it('keeps a declared command when its argv matches a required one, preserving its coverage', () => {
    const spec = {
      commitRequired: true,
      diffCheck: true,
      commands: [
        { argv: ['yarn', 'build'], coverage: { reader: 'vitest-summary', unitKind: 'tests', minUnits: 3 } },
        { argv: ['node', '--eval', 'process.exit(0)'] },
      ],
    };
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const build = result.spec.commands.find((command) => gateArgvEquals(command.argv, ['yarn', 'build']));
    expect(build?.coverage).toEqual({ reader: 'vitest-summary', unitKind: 'tests', minUnits: 3 });
    expect(result.spec.commands.some((command) => gateArgvEquals(command.argv, ['yarn', 'test:e2e']))).toBe(true);
  });

  it('upgrades a filtered test command to the full yarn test and keeps it once', () => {
    const spec = specOf([
      ['yarn', 'test', '--filter=...[origin/main]'],
      ['node', '--eval', 'process.exit(0)'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const testCommands = result.spec.commands.filter((command) => gateArgvEquals(command.argv, ['yarn', 'test']));
    expect(testCommands).toHaveLength(1);
    expect(
      result.spec.commands.some((command) => command.argv.includes('--filter=...[origin/main]')),
    ).toBe(false);
  });

  it('upgrades a chained turbo filtered test command to the full yarn test', () => {
    const spec = specOf([
      ['yarn', 'turbo', 'run', 'test', '--filter=...[origin/main]'],
      ['node', '--eval', 'process.exit(0)'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const testCommands = result.spec.commands.filter((command) => gateArgvEquals(command.argv, ['yarn', 'test']));
    expect(testCommands).toHaveLength(1);
    expect(
      result.spec.commands.some((command) => command.argv.includes('--filter=...[origin/main]')),
    ).toBe(false);
  });

  it('deduplicates identical argv entries', () => {
    const spec = specOf([
      ['node', '--eval', 'process.exit(0)'],
      ['node', '--eval', 'process.exit(0)'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const duplicates = result.spec.commands.filter(
      (command) => gateArgvEquals(command.argv, ['node', '--eval', 'process.exit(0)']),
    );
    expect(duplicates).toHaveLength(1);
  });

  it('refuses when the parity set cannot fit under the command cap', () => {
    const extras = Array.from({ length: MAX_GATE_COMMANDS - 2 }, (_, index) => [
      'node',
      '--eval',
      'process.exit(' + String(index) + ')',
    ]);
    const spec = specOf([...extras, ['node', '--eval', 'process.exit(extra)']]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe(CI_PARITY_LIMIT_REASON);
  });

  it('passes an already-full spec that holds the cap exactly', () => {
    const extras = Array.from({ length: MAX_GATE_COMMANDS - CI_PARITY_GATE_ARGV.length }, (_, index) => [
      'node',
      '--eval',
      'process.exit(' + String(index) + ')',
    ]);
    const spec = specOf([...extras]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.spec.commands.length).toBe(MAX_GATE_COMMANDS);
  });

  it('refuses an invalid spec with the AcceptanceSpec reason', () => {
    const result = applyCiGateParity({
      acceptanceSpec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['bash', '-c', 'echo hi'] }],
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toContain('must not run a shell');
  });

  it('rebuilds declared acceptance checks 1:1 with the augmented commands, distinct and in order', () => {
    const spec = specOf([['yarn', 'test'], ['node', '--eval', 'process.exit(0)']]);
    const result = applyCiGateParity({
      acceptanceSpec: spec,
      acceptanceChecks: ['full test', 'smoke'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.acceptanceChecks).toHaveLength(result.spec.commands.length);
    // 'full test' stays attached to the yarn test command; the smoke command
    // keeps its name; every inserted command gains a distinct generated name.
    const checks = result.acceptanceChecks as readonly string[];
    expect(new Set(checks).size).toBe(checks.length);
    expect(checks).toContain('full test');
    expect(checks).toContain('smoke');
    expect(checks.filter((name) => name.startsWith('ci-gate '))).toHaveLength(
      checks.length - 2,
    );
  });

  it('keeps each declared check name on its own command index after augmentation', () => {
    const spec = specOf([['yarn', 'test'], ['node', '--eval', 'process.exit(0)']]);
    const result = applyCiGateParity({
      acceptanceSpec: spec,
      acceptanceChecks: ['full test', 'smoke'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const checks = result.acceptanceChecks as readonly string[];
    const commands = result.spec.commands;
    // Receipt recording pairs check names with results by index, so every
    // declared name must sit exactly where its own command sits — including
    // a command shifted behind the inserted parity commands.
    expect(commands[10]?.argv).toEqual(['yarn', 'test']);
    expect(checks[10]).toBe('full test');
    expect(commands[13]?.argv).toEqual(['node', '--eval', 'process.exit(0)']);
    expect(checks[13]).toBe('smoke');
    for (let index = 0; index < commands.length; index += 1) {
      if (checks[index] === 'full test' || checks[index] === 'smoke') {
        continue;
      }
      expect(checks[index]).toBe('ci-gate ' + ((commands[index] as { argv: readonly string[] }).argv).join(' '));
    }
  });

  it('refuses acceptance checks that do not name one check per command', () => {
    const result = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks: ['one', 'two'] });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe('acceptanceChecks must name one check per acceptanceSpec command, in order');
  });

  it('refuses duplicate acceptance check names', () => {
    const result = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks: ['same', 'same'] });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe('acceptanceChecks must be distinct names');
  });

  it('leaves an empty or absent acceptanceChecks declaration alone', () => {
    const present = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks: [] });
    expect(present.ok).toBe(true);
    if (present.ok) {
      expect(present.acceptanceChecks).toBeUndefined();
    }
    const absent = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL) });
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      expect(absent.acceptanceChecks).toBeUndefined();
    }
  });
});

describe('isCoveredByCiParity (GATE1)', () => {
  it('covers root covered-script invocations through every runner form', () => {
    for (const script of ['install', 'build', 'typecheck', 'lint', 'lint:arch', 'sync:check', 'test', 'test:bin', 'test:e2e', 'check:model-family-fixtures']) {
      expect(isCoveredByCiParity(['yarn', script])).toBe(true);
      expect(isCoveredByCiParity(['yarn', 'run', script])).toBe(true);
      expect(isCoveredByCiParity(['corepack', 'yarn', script])).toBe(true);
      expect(isCoveredByCiParity(['turbo', script])).toBe(true);
    }
  });

  it('covers bare yarn and corepack yarn installs with only flags', () => {
    expect(isCoveredByCiParity(['yarn'])).toBe(true);
    expect(isCoveredByCiParity(['corepack', 'yarn'])).toBe(true);
    expect(isCoveredByCiParity(['yarn', '--frozen-lockfile'])).toBe(true);
    expect(isCoveredByCiParity(['corepack', 'yarn', '--immutable'])).toBe(true);
  });

  it('covers workspace invocations of install, build, typecheck, lint and lint:arch only', () => {
    for (const script of ['install', 'build', 'typecheck', 'lint', 'lint:arch']) {
      expect(isCoveredByCiParity(['yarn', 'workspace', '@fleet/cli', script])).toBe(true);
      expect(isCoveredByCiParity(['corepack', 'yarn', 'workspace', '@fleet/cli', 'run', script])).toBe(true);
    }
    for (const script of ['test', 'test:bin', 'test:e2e', 'sync:check', 'check:model-family-fixtures']) {
      expect(isCoveredByCiParity(['yarn', 'workspace', '@fleet/cli', script])).toBe(false);
    }
  });

  it('never covers targeted workspace tests, filtered tests or custom node commands', () => {
    expect(isCoveredByCiParity(['yarn', 'workspace', '@fleet/work-execution', 'test', 'tests/ci-gate-parity.test.ts'])).toBe(false);
    expect(isCoveredByCiParity(['yarn', 'workspace', '@fleet/work-execution', 'test'])).toBe(false);
    // A filtered ROOT test is covered: the parity set's full `yarn test` runs
    // the same suite (and `isFilteredTestCommand` drops the narrow variant).
    expect(isCoveredByCiParity(['yarn', 'test', '--filter=...[origin/main]'])).toBe(true);
    expect(isCoveredByCiParity(['node', 'scripts/check-turbo-env.mjs', '--extra'])).toBe(false);
    expect(isCoveredByCiParity(['node', '--eval', 'process.exit(0)'])).toBe(false);
    // A bare `yarn run` (or `corepack yarn run`) is an explicit script
    // runner with no script, not an implicit install: it must stay.
    expect(isCoveredByCiParity(['yarn', 'run'])).toBe(false);
    expect(isCoveredByCiParity(['corepack', 'yarn', 'run'])).toBe(false);
    // A `run` with only flags after it is likewise an explicit script
    // runner invocation (flags are its script arguments), not an implicit
    // install: stripping `run` must not turn the flags into an install.
    expect(isCoveredByCiParity(['yarn', 'run', '--flag'])).toBe(false);
    expect(isCoveredByCiParity(['corepack', 'yarn', 'run', '--flag'])).toBe(false);
    expect(isCoveredByCiParity([])).toBe(false);
  });
});

describe('applyCiGateParity — covered-command deduplication and hostile input (GT1)', () => {
  it('drops brief commands that duplicate parity commands through any runner form', () => {
    const spec = specOf([
      ['yarn', 'build'],
      ['yarn', 'run', 'build'],
      ['corepack', 'yarn', 'build'],
      ['turbo', 'run', 'build'],
      ['yarn', 'workspace', '@fleet/cli', 'build'],
      ['yarn', 'typecheck'],
      ['corepack', 'yarn', 'run', 'lint'],
      ['yarn', 'lint:arch'],
      ['yarn', 'install'],
      ['yarn'],
      ['corepack', 'yarn', '--frozen-lockfile'],
      ['yarn', 'sync:check'],
      ['yarn', 'test:bin'],
      ['yarn', 'test:e2e'],
      ['yarn', 'check:model-family-fixtures'],
      ['node', '--eval', 'process.exit(0)'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    // Every surviving command is either a parity command or the one
    // uncovered smoke command — nothing else.
    const surviving = result.spec.commands.map((command) => command.argv);
    expect(surviving).toEqual([
      ...CI_PARITY_GATE_ARGV.map((argv) => [...argv]),
      ['node', '--eval', 'process.exit(0)'],
    ]);
    // Each parity command appears exactly once.
    for (const parityArgv of CI_PARITY_GATE_ARGV) {
      expect(surviving.filter((argv) => gateArgvEquals(argv, parityArgv))).toHaveLength(1);
    }
    expect(result.changed).toBe(true);
  });

  it('keeps targeted workspace test and uncovered node commands in order after the parity set, with 1:1 checks', () => {
    const spec = specOf([
      ['yarn', 'workspace', '@fleet/work-execution', 'test', 'tests/ci-gate-parity.test.ts'],
      ['node', 'scripts/custom-check.mjs', '--strict'],
      ['corepack', 'yarn', 'build'],
    ]);
    const result = applyCiGateParity({
      acceptanceSpec: spec,
      acceptanceChecks: ['workspace test', 'custom check', 'root build'],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const commands = result.spec.commands;
    const checks = result.acceptanceChecks as readonly string[];
    expect(commands).toHaveLength(CI_PARITY_GATE_ARGV.length + 2);
    expect(checks).toHaveLength(commands.length);
    expect(commands[commands.length - 2]?.argv).toEqual([
      'yarn', 'workspace', '@fleet/work-execution', 'test', 'tests/ci-gate-parity.test.ts',
    ]);
    expect(checks[commands.length - 2]).toBe('workspace test');
    expect(commands[commands.length - 1]?.argv).toEqual(['node', 'scripts/custom-check.mjs', '--strict']);
    expect(checks[commands.length - 1]).toBe('custom check');
    // The root build's declared name is dropped with its command; every
    // remaining name is distinct and generated ones sit only on inserted
    // commands.
    expect(new Set(checks).size).toBe(checks.length);
    expect(checks).not.toContain('root build');
    for (let index = 0; index < CI_PARITY_GATE_ARGV.length; index += 1) {
      expect(checks[index]).toBe('ci-gate ' + (commands[index] as { argv: readonly string[] }).argv.join(' '));
    }
  });

  it('refuses null and undefined input', () => {
    for (const input of [undefined, null, 'nope', 7]) {
      const result = applyCiGateParity(input as unknown as { acceptanceSpec: unknown });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe('string');
      }
    }
    for (const spec of [null, undefined]) {
      const result = applyCiGateParity({ acceptanceSpec: spec });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe('string');
      }
    }
  });

  it('refuses non-array commands and acceptanceChecks', () => {
    for (const commands of [5, 'nope', { length: 1 }]) {
      const result = applyCiGateParity({ acceptanceSpec: { commitRequired: true, diffCheck: true, commands } });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe('string');
      }
    }
    for (const acceptanceChecks of [5, 'nope', { length: 1 }]) {
      const result = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks } as never);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(typeof result.reason).toBe('string');
      }
    }
  });

  it('refuses sparse array holes in commands and acceptanceChecks', () => {
    const holeyCommands: unknown[] = new Array(2);
    holeyCommands[0] = { argv: ['yarn', 'test'] };
    const sparseSpec = applyCiGateParity({
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: holeyCommands },
    });
    expect(sparseSpec.ok).toBe(false);
    if (!sparseSpec.ok) {
      expect(sparseSpec.reason).toContain('sparse-array');
    }
    const holeyChecks: string[] = ['only'];
    holeyChecks[2] = 'third';
    const sparseChecks = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks: holeyChecks });
    expect(sparseChecks.ok).toBe(false);
    if (!sparseChecks.ok) {
      expect(sparseChecks.reason).toContain('sparse-array');
    }
  });

  it('refuses wrong primitive types in spec and checks', () => {
    const numericArgv = applyCiGateParity({
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: [1, 2] }] },
    });
    expect(numericArgv.ok).toBe(false);
    if (!numericArgv.ok) {
      expect(typeof numericArgv.reason).toBe('string');
    }
    const stringCommit = applyCiGateParity({
      acceptanceSpec: { commitRequired: 'yes', diffCheck: true, commands: [{ argv: ['yarn', 'test'] }] },
    });
    expect(stringCommit.ok).toBe(false);
    if (!stringCommit.ok) {
      expect(typeof stringCommit.reason).toBe('string');
    }
    const numericCheck = applyCiGateParity({ acceptanceSpec: specOf(MINIMAL), acceptanceChecks: [7] as never });
    expect(numericCheck.ok).toBe(false);
    if (!numericCheck.ok) {
      expect(typeof numericCheck.reason).toBe('string');
    }
  });

  it('refuses a hostile object with a throwing getter without invoking it', () => {
    let getterRan = false;
    const spec: Record<string, unknown> = {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['yarn', 'test'] }],
    };
    Object.defineProperty(spec, 'commands', {
      enumerable: true,
      get() {
        getterRan = true;
        return [{ argv: ['yarn', 'test'] }];
      },
    });
    const result = applyCiGateParity({ acceptanceSpec: spec } as never);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('accessor');
    }
    expect(getterRan).toBe(false);
  });

  it('refuses a Proxy wrapping a valid-looking record', () => {
    const target = {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['yarn', 'test'] }],
    };
    const proxy = new Proxy(target, {});
    const result = applyCiGateParity({ acceptanceSpec: proxy }, (value) => value === proxy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('proxy');
    }
  });

  it('refuses an array-like object with a lying or enormous length', () => {
    const lying = { length: 1, 0: { argv: ['yarn', 'test'] } };
    const lyingResult = applyCiGateParity({
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: lying as never },
    });
    expect(lyingResult.ok).toBe(false);
    if (!lyingResult.ok) {
      expect(typeof lyingResult.reason).toBe('string');
    }
    const enormous = { length: Number.MAX_SAFE_INTEGER };
    const enormousResult = applyCiGateParity({
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: enormous as never },
    });
    expect(enormousResult.ok).toBe(false);
    if (!enormousResult.ok) {
      expect(typeof enormousResult.reason).toBe('string');
    }
  });

  it('refuses prototype-polluting keys', () => {
    // `__proto__`, `constructor` and `prototype` are all refused. The spec
    // itself is valid (non-empty commands), so the refusal can come only
    // from the polluting key: `snapshotPlainData` accepts these keys as own
    // keys, and the gate refuses them after the snapshot.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const spec = JSON.parse(
        '{"commitRequired":true,"diffCheck":true,"commands":[{"argv":["node","--eval","process.exit(0)"]}],"__proto__":{"polluted":true}}'.replace(
          '__proto__',
          key,
        ),
      ) as Record<string, unknown>;
      const result = applyCiGateParity({ acceptanceSpec: spec });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe(PROTOTYPE_POLLUTING_REASON);
      }
    }
    // The key also refuses when it sits on a nested record, and — proving
    // the check is what refuses, not the shape — the same spec without the
    // polluting key is accepted.
    const nested = {
      commitRequired: true,
      diffCheck: true,
      commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }],
    };
    expect(applyCiGateParity({ acceptanceSpec: nested }).ok).toBe(true);
    const nestedHostile = JSON.parse(
      '{"commitRequired":true,"diffCheck":true,"commands":[{"argv":["node","--eval","process.exit(0)"],"__proto__":{"polluted":true}}]}',
    ) as Record<string, unknown>;
    const nestedResult = applyCiGateParity({ acceptanceSpec: nestedHostile });
    expect(nestedResult.ok).toBe(false);
    if (!nestedResult.ok) {
      expect(nestedResult.reason).toBe(PROTOTYPE_POLLUTING_REASON);
    }
  });

  it('refuses oversized input within bounds with the command-cap reason', () => {
    // 20 uncovered commands (the spec maximum) plus the 11 parity commands
    // would exceed the cap once merged, so the augmentation refuses.
    const extras = Array.from({ length: MAX_GATE_COMMANDS }, (_, index) => [
      'node',
      '--eval',
      'process.exit(' + String(index) + ')',
    ]);
    const result = applyCiGateParity({ acceptanceSpec: specOf(extras) });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe(CI_PARITY_LIMIT_REASON);
  });
});

describe('workspace test commands (GATE1)', () => {
  it('lists the test files a workspace test command names', () => {
    const cases: readonly (readonly [string, readonly string[], readonly string[]])[] = [
      ['one file', ['yarn', 'workspace', '@fleet/work-execution', 'test', 'tests/one.test.ts'], ['tests/one.test.ts']],
      ['two files', ['yarn', 'workspace', '@fleet/work-execution', 'run', 'test', 'tests/one.test.ts', 'src/two.spec.tsx'], ['tests/one.test.ts', 'src/two.spec.tsx']],
      ['a corepack front', ['corepack', 'yarn', 'workspace', '@fleet/work-execution', 'test', 'src/one.test.mts'], ['src/one.test.mts']],
      ['an option beside a file', ['yarn', 'workspace', '@fleet/work-execution', 'test', '--coverage', 'src/one.test.ts'], ['src/one.test.ts']],
      ['no file at all', ['yarn', 'workspace', '@fleet/work-execution', 'test'], []],
      ['another script', ['yarn', 'workspace', '@fleet/work-execution', 'test:bin', 'src/one.test.ts'], []],
      ['another command form', ['yarn', 'workspace', '@fleet/work-execution', 'exec', 'vitest', 'run', 'src/one.test.ts'], []],
      ['a root test', ['yarn', 'test', 'src/one.test.ts'], []],
      ['a file that names no test', ['yarn', 'workspace', '@fleet/work-execution', 'test', 'src/one.ts'], []],
    ];
    for (const [label, argv, files] of cases) {
      expect(workspaceTestFiles(argv), label).toEqual(files);
    }
    // Every test extension names a test file, in both spellings.
    for (const extension of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']) {
      expect(workspaceTestFiles(['yarn', 'workspace', '@fleet/work-execution', 'test', 'src/a.test.' + extension])).toEqual([
        'src/a.test.' + extension,
      ]);
      expect(workspaceTestFiles(['yarn', 'workspace', '@fleet/work-execution', 'test', 'src/a.spec.' + extension])).toEqual([
        'src/a.spec.' + extension,
      ]);
    }
  });

  it('refuses a workspace test command that names its file by the repository path and names the working path', () => {
    const spec = specOf([
      ['yarn', 'workspace', '@fleet/work-execution', 'test', 'packages/work-execution/tests/ci-gate-parity.test.ts'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe(
      'acceptanceSpec command 1 names a test file by its repository path; use tests/ci-gate-parity.test.ts',
    );
    // The same path behind a `./` names the same file.
    const dotted = applyCiGateParity({
      acceptanceSpec: specOf([
        ['yarn', 'workspace', '@fleet/work-execution', 'test', './packages/work-execution/tests/ci-gate-parity.test.ts'],
      ]),
    });
    expect(dotted.ok).toBe(false);
    if (!dotted.ok) {
      expect(dotted.reason).toBe(
        'acceptanceSpec command 1 names a test file by its repository path; use tests/ci-gate-parity.test.ts',
      );
    }
  });

  it('finds a repository path behind other files and options', () => {
    const spec = specOf([
      ['node', '--eval', 'process.exit(0)'],
      [
        'yarn', 'workspace', '@fleet/work-execution', 'test',
        '--run', 'tests/one.test.ts', 'packages/work-execution/tests/two.test.ts',
      ],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe(
      'acceptanceSpec command 2 names a test file by its repository path; use tests/two.test.ts',
    );
  });

  it('accepts a path inside the package, a bare file name and a whole-package test', () => {
    const spec = specOf([
      ['yarn', 'workspace', '@fleet/work-execution', 'test', 'tests/ci-gate-parity.test.ts'],
      ['yarn', 'workspace', '@fleet/work-execution', 'test', 'ci-gate-parity.test.ts'],
      ['yarn', 'workspace', '@fleet/work-execution', 'test'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
  });

  it('accepts a folder named packages inside a package', () => {
    // The repository path is recognised at the start of the path, so a folder
    // named `packages` inside the package is a path inside the package.
    const spec = specOf([
      ['yarn', 'workspace', '@fleet/work-execution', 'test', 'src/packages/inner/thing.test.ts'],
    ]);
    const result = applyCiGateParity({ acceptanceSpec: spec });
    expect(result.ok).toBe(true);
  });

  it('keeps the reason of an invalid spec', () => {
    const result = applyCiGateParity({
      acceptanceSpec: {
        commitRequired: true,
        diffCheck: true,
        commands: [
          { argv: ['yarn', 'workspace', '@fleet/work-execution', 'test', 'packages/work-execution/tests/one.test.ts'] },
          { argv: ['bash', '-c', 'echo hi'] },
        ],
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toContain('must not run a shell');
  });

  it('still reads a frozen spec that names a repository path', () => {
    const argv = ['yarn', 'workspace', '@fleet/work-execution', 'test', 'packages/work-execution/tests/one.test.ts'];
    const created = AcceptanceSpec.create(specOf([argv]));
    expect(created.success).toBe(true);
    expect(created.value?.getCommands()[0]?.argv).toEqual(argv);
  });

  it('ends the reason after its fixed words when the path is too long to name', () => {
    const longPath = 'packages/work-execution/' + 'a'.repeat(200) + '.test.ts';
    const result = applyCiGateParity({
      acceptanceSpec: specOf([['yarn', 'workspace', '@fleet/work-execution', 'test', longPath]]),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe('acceptanceSpec command 1 names a test file by its repository path');
  });

  it('names the working path for a test file under apps', () => {
    const result = applyCiGateParity({
      acceptanceSpec: specOf([['yarn', 'workspace', '@fleet/cli', 'test', 'apps/cli/src/__tests__/a.test.ts']]),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe(
      'acceptanceSpec command 1 names a test file by its repository path; use src/__tests__/a.test.ts',
    );
  });

  it('keeps the whole refusal reason within 200 characters', () => {
    // `; use ` plus this inside path makes the reason exactly 200 characters.
    const fitting = 'packages/work-execution/tests/' + 'a'.repeat(115) + '.test.ts';
    const fittingResult = applyCiGateParity({
      acceptanceSpec: specOf([['yarn', 'workspace', '@fleet/work-execution', 'test', fitting]]),
    });
    expect(fittingResult.ok).toBe(false);
    if (!fittingResult.ok) {
      expect(fittingResult.reason).toHaveLength(200);
      expect(fittingResult.reason).toBe(
        'acceptanceSpec command 1 names a test file by its repository path; use tests/' + 'a'.repeat(115) + '.test.ts',
      );
    }
    // One character more and the reason no longer fits whole.
    const overflowing = 'packages/work-execution/tests/' + 'a'.repeat(116) + '.test.ts';
    const overflowingResult = applyCiGateParity({
      acceptanceSpec: specOf([['yarn', 'workspace', '@fleet/work-execution', 'test', overflowing]]),
    });
    expect(overflowingResult.ok).toBe(false);
    if (!overflowingResult.ok) {
      expect(overflowingResult.reason).toBe('acceptanceSpec command 1 names a test file by its repository path');
    }
  });

  it('accepts a repository path that is only the value of --exclude', () => {
    const excluded = specOf([
      ['yarn', 'workspace', '@fleet/work-execution', 'test', '--exclude', 'packages/work-execution/tests/one.test.ts'],
    ]);
    expect(applyCiGateParity({ acceptanceSpec: excluded }).ok).toBe(true);
    // A repository path before or after that pair still names its file.
    const before = specOf([
      [
        'yarn', 'workspace', '@fleet/work-execution', 'test',
        'packages/work-execution/tests/one.test.ts', '--exclude', 'packages/work-execution/tests/two.test.ts',
      ],
    ]);
    expect(applyCiGateParity({ acceptanceSpec: before }).ok).toBe(false);
    const after = specOf([
      [
        'yarn', 'workspace', '@fleet/work-execution', 'test',
        '--exclude', 'packages/work-execution/tests/two.test.ts', 'packages/work-execution/tests/one.test.ts',
      ],
    ]);
    const afterResult = applyCiGateParity({ acceptanceSpec: after });
    expect(afterResult.ok).toBe(false);
    if (!afterResult.ok) {
      expect(afterResult.reason).toBe(
        'acceptanceSpec command 1 names a test file by its repository path; use tests/one.test.ts',
      );
    }
  });
});

describe('isPlatformRepository (GATE1)', () => {
  it.each([
    'https://github.com/martinkrakowski/fleet-v2.git',
    'https://github.com/martinkrakowski/fleet-v2',
    'https://github.com/martinkrakowski/fleet-waves.git/',
    'ssh://git@github.com/martinkrakowski/fleet-waves.git',
    'git@github.com:martinkrakowski/fleet-v2.git',
    'https://GitHub.com/MartinKrakowski/Fleet-V2.git',
    'git@github.com:MartinKrakowski/Fleet-Waves.git',
    'martinkrakowski/fleet-v2',
    'martinkrakowski/fleet-waves',
  ])('accepts %s', (url) => {
    expect(isPlatformRepository(url)).toBe(true);
  });

  it.each([
    'https://github.com/someone-else/fleet-v2.git',
    'https://gitlab.com/martinkrakowski/fleet-v2.git',
    'https://github.com.evil.example/martinkrakowski/fleet-v2.git',
    'https://github.com/martinkrakowski/fleet-v2-extra.git',
    'https://github.com/martinkrakowski/not-fleet-v2.git',
    'https://evil.example/https://github.com/martinkrakowski/fleet-v2.git',
    'git@gitlab.com:martinkrakowski/fleet-v2.git',
    'someone-else/fleet-waves',
    'https://user@github.com/martinkrakowski/fleet-v2.git',
    'repo-example-1',
    '',
  ])('rejects %s', (url) => {
    expect(isPlatformRepository(url)).toBe(false);
  });
});
