// Unit GATE1: the pure CI-parity conducted gate command set.

import { describe, expect, it } from 'vitest';

import {
  CI_PARITY_GATE_ARGV,
  CI_PARITY_LIMIT_REASON,
  applyCiGateParity,
  gateArgvEquals,
  invokesPackageScript,
  isCiOrderedGateCommandList,
  isFilteredTestCommand,
  isPlatformRepository,
} from '../ci-gate-parity.js';
import { AcceptanceSpec, MAX_GATE_COMMANDS } from '../value-objects/AcceptanceSpec.vo.js';

function specOf(argvList: readonly (readonly string[])[]): Record<string, unknown> {
  return {
    commitRequired: true,
    diffCheck: true,
    commands: argvList.map((argv) => ({ argv })),
  };
}

const MINIMAL: readonly (readonly string[])[] = [['node', '--eval', 'process.exit(0)']];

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
    expect(commands[8]?.argv).toEqual(['yarn', 'test']);
    expect(checks[8]).toBe('full test');
    expect(commands[11]?.argv).toEqual(['node', '--eval', 'process.exit(0)']);
    expect(checks[11]).toBe('smoke');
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

describe('isPlatformRepository (GATE1)', () => {
  it.each([
    'https://github.com/martinkrakowski/fleet-v2.git',
    'https://github.com/martinkrakowski/fleet-v2',
    'https://github.com/martinkrakowski/fleet-waves.git/',
    'ssh://git@github.com/martinkrakowski/fleet-waves.git',
    'git@github.com:martinkrakowski/fleet-v2.git',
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
    'repo-example-1',
    '',
  ])('rejects %s', (url) => {
    expect(isPlatformRepository(url)).toBe(false);
  });
});
