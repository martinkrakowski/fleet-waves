import { describe, expect, it } from 'vitest';

import { CI_PARITY_GATE_ARGV } from '../ci-gate-parity.js';
import { fixProofCommandsOf, MAX_FIX_TEST_FILES } from '../fix-proof-commands.js';
import type { FixProofCommandsInput } from '../fix-proof-commands.js';
import { classifyGateCommandPhase } from '../gate-phases.js';

const input = (partial: Partial<FixProofCommandsInput>): FixProofCommandsInput => ({
  commands: CI_PARITY_GATE_ARGV,
  failingFiles: [],
  findingFiles: [],
  ownedPaths: [],
  changedFiles: [],
  trackedFiles: null,
  ...partial,
});

const FAST = CI_PARITY_GATE_ARGV.filter((argv) => classifyGateCommandPhase(argv) === 'fast');

describe('fixProofCommandsOf', () => {
  it('keeps exactly the commands the gate calls fast, in order, and says that suites were left out', () => {
    expect(fixProofCommandsOf(input({}))).toEqual({ commands: FAST, suitesLeftToGate: true });
    expect(FAST).toContainEqual(['yarn', 'build']);
    expect(FAST).not.toContainEqual(['yarn', 'test']);
  });

  it('leaves out the filtered whole-repository test and a whole-package test, and keeps a test named by file', () => {
    const named = ['yarn', 'workspace', '@fleet/shared', 'test', 'src/a.test.ts'];
    const result = fixProofCommandsOf(input({
      commands: [
        ['yarn', 'lint'],
        ['yarn', 'turbo', 'run', 'test', "--filter='...[origin/main]'"],
        ['yarn', 'workspace', '@fleet/shared', 'test'],
        ['yarn', 'workspace', '@fleet/shared', 'run', 'test', 'src/domain'],
        named,
        ['node', 'scripts/custom.mjs', 'test'],
      ],
    }));
    expect(result).toEqual({ commands: [['yarn', 'lint'], named, ['node', 'scripts/custom.mjs', 'test']], suitesLeftToGate: true });
  });

  it('changes nothing in a list with no suite and no test file', () => {
    const commands = [['corepack', 'yarn', 'build'], ['yarn', 'workspace', '@fleet/shared', 'typecheck']];
    expect(fixProofCommandsOf(input({ commands, changedFiles: ['packages/shared/src/a.ts'] }))).toEqual({ commands, suitesLeftToGate: false });
  });

  it('adds failing, finding, owned and changed test files, most relevant first, one command per package', () => {
    const result = fixProofCommandsOf(input({
      commands: [['corepack', 'yarn', 'lint'], ['corepack', 'yarn', 'test']],
      failingFiles: ['apps/cli/src/failing.test.ts', 'apps/cli/src/not-a-test.ts'],
      findingFiles: ['packages/shared/src/finding.spec.tsx', 'packages/shared/src/finding.ts'],
      ownedPaths: ['packages/shared/src/owned.test.ts', 'packages/shared/src'],
      changedFiles: ['packages/shared/src/changed.test.ts', 'packages/shared/src/owned.test.ts', 'tests/tool.test.sh', 'root.test.ts'],
    }));
    expect(result.commands).toEqual([
      ['corepack', 'yarn', 'lint'],
      ['corepack', 'yarn', '--cwd', 'apps/cli', 'test', 'src/failing.test.ts'],
      ['corepack', 'yarn', '--cwd', 'packages/shared', 'test', 'src/finding.spec.tsx', 'src/owned.test.ts', 'src/changed.test.ts'],
      ['sh', 'tests/tool.test.sh'],
    ]);
  });

  it('does not name a file twice when a frozen command already runs it, but does in another package', () => {
    const commands = [['yarn', 'workspace', '@fleet/shared', 'test', 'src/a.test.ts'], ['sh', 'tests/x.test.sh']];
    const result = fixProofCommandsOf(input({
      commands,
      changedFiles: ['packages/shared/src/a.test.ts', 'packages/tenancy/src/a.test.ts', 'tests/x.test.sh'],
    }));
    expect(result.commands).toEqual([...commands, ['yarn', '--cwd', 'packages/tenancy', 'test', 'src/a.test.ts']]);
  });

  it('drops a test file that is not tracked at the head, and keeps it when the tracked set is unknown', () => {
    const files = { commands: [['yarn', 'lint']], changedFiles: ['packages/shared/src/gone.test.ts'] };
    expect(fixProofCommandsOf(input({ ...files, trackedFiles: [] })).commands).toEqual([['yarn', 'lint']]);
    expect(fixProofCommandsOf(input({ ...files, trackedFiles: null })).commands).toHaveLength(2);
  });

  it('never names a file the handover would refuse or a test runner would read as an option', () => {
    const result = fixProofCommandsOf(input({
      commands: [['yarn', 'lint']],
      changedFiles: [
        'packages/shared/--config.test.ts',
        'packages/shared/src/with space.test.ts',
        'packages/shared/../x.test.ts',
        '/etc/x.test.ts',
        `packages/shared/src/${'a'.repeat(200)}.test.ts`,
        'tests/-c.test.sh/../x.test.sh',
      ],
    }));
    expect(result.commands).toEqual([['yarn', 'lint']]);
  });

  it('caps the named test files and keeps the failing one', () => {
    const changedFiles = Array.from({ length: 100 }, (_, index) => `packages/shared/src/f${index}.test.ts`);
    const { commands } = fixProofCommandsOf(input({
      commands: [['yarn', 'lint']], failingFiles: ['packages/shared/src/f99.test.ts'], changedFiles,
    }));
    const files = commands[1]!.slice(4);
    expect(files).toHaveLength(MAX_FIX_TEST_FILES);
    expect(files[0]).toBe('src/f99.test.ts');
    expect(commands[1]!.length).toBeLessThanOrEqual(64);
  });

  it('falls back to typecheck and lint of the touched packages when only suites were frozen', () => {
    const suites = { commands: [['yarn', 'test'], ['yarn', 'test:e2e']] };
    expect(fixProofCommandsOf(input({
      ...suites, ownedPaths: ['packages/shared/src/a.ts'], changedFiles: ['apps/cli/src/b.ts', 'packages/shared/src/a.ts'],
    }))).toEqual({
      commands: [
        ['yarn', '--cwd', 'packages/shared', 'typecheck'],
        ['yarn', '--cwd', 'packages/shared', 'lint'],
        ['yarn', '--cwd', 'apps/cli', 'typecheck'],
        ['yarn', '--cwd', 'apps/cli', 'lint'],
      ],
      suitesLeftToGate: true,
    });
    const root = [['yarn', 'typecheck'], ['yarn', 'lint']];
    expect(fixProofCommandsOf(input({ ...suites, changedFiles: null })).commands).toEqual(root);
    expect(fixProofCommandsOf(input({ ...suites, changedFiles: ['a', 'b', 'c', 'd', 'e'].map((name) => `packages/${name}/src/x.ts`) })).commands).toEqual(root);
  });

  it('hands a suite-only list without yarn over unchanged rather than empty, and never says the suites were left out', () => {
    const commands = [['pnpm', 'test']];
    expect(fixProofCommandsOf(input({ commands }))).toEqual({ commands, suitesLeftToGate: false });
    expect(fixProofCommandsOf(input({ commands: [['pnpm', 'lint'], ['pnpm', 'test']] }))).toEqual({ commands: [['pnpm', 'lint']], suitesLeftToGate: true });
  });
});
