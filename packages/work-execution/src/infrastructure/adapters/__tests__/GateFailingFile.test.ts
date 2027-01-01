// PT1a: the failing file a gate command's output names, and its carriage on gate results.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { extractFailingFile, extractFailingFiles, readFailingFiles } from '../GateFailingFile.helper.js';
import type { EvaluateGatePredicatesRequest } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';

const WORKTREE = '/mnt/pool/cloud-services/projects/.worktrees/fleet-v2/pt1a';
const WORK_EXECUTION_TEST = ['yarn', 'workspace', '@fleet/work-execution', 'test'];

/** A vitest failure as `yarn workspace <name> test` prints it: workspace-relative path, ids only. */
const VITEST_FAILURE = [
  ' ❯ src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts (121 tests | 1 failed) 640ms',
  '   × AdvanceLaneRunUseCase fix-round prepare (K5-5) > f1b) a round-2 gate failure parks gate-outside-owned 19ms',
  '',
  ' FAIL  src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts > AdvanceLaneRunUseCase fix-round prepare (K5-5) > f1b)',
  'AssertionError: expected 1 to be +0 // Object.is equality',
  ' ❯ src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts:1431:28',
].join('\n');

describe('extractFailingFile (PT1a)', () => {
  it('reads the vitest FAIL line and makes the workspace path repo-relative', () => {
    expect(extractFailingFile(VITEST_FAILURE, '', WORKTREE, WORK_EXECUTION_TEST)).toBe(
      'packages/work-execution/src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts',
    );
    expect(extractFailingFile(VITEST_FAILURE, '', WORKTREE, ['yarn', 'workspace', '@fleet/cli', 'test'])).toBe(
      'apps/cli/src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts',
    );
  });

  it('reads the FAIL line of a workspace whose tests run in named projects', () => {
    const line = '@fleet/cli:test:  FAIL  |native-packages| src/__tests__/a.test.ts > a > b';
    expect(extractFailingFile(line, '', WORKTREE, ['yarn', 'test'])).toBe('apps/cli/src/__tests__/a.test.ts');
    expect(extractFailingFile(' FAIL  |x| /elsewhere/a.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBeNull();
    expect(extractFailingFile(' FAIL  |x| y| src/a.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBeNull();
  });

  it('places the paths of the e2e script, which runs in the cli workspace, and of the hostd workspace', () => {
    const failure = ' FAIL  src/__tests__/e2e/first-run.e2e.test.ts > a > b';
    expect(extractFailingFile(failure, '', WORKTREE, ['yarn', 'test:e2e'], true)).toBe('apps/cli/src/__tests__/e2e/first-run.e2e.test.ts');
    expect(extractFailingFile('@fleet/hostd:test:  FAIL  src/a.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBe('apps/hostd/src/a.test.ts');
    // Another project's script of that name runs somewhere else, so its paths stay as they are printed.
    expect(extractFailingFile(' FAIL  tests/e2e/x.test.ts > a', '', WORKTREE, ['yarn', 'test:e2e'])).toBe('tests/e2e/x.test.ts');
    // Any other script names no workspace, so its paths stay as they are printed.
    expect(extractFailingFile(failure, '', WORKTREE, ['yarn', 'test'])).toBe('src/__tests__/e2e/first-run.e2e.test.ts');
  });

  it('reads a turbo-prefixed line, strips colour and reads stderr as well', () => {
    const turbo = '@fleet/installation:test:  \u001b[41m FAIL \u001b[49m src/__tests__/merge-policy.test.ts > resolveMergePolicy > applies defaults';
    // The colour codes sit between FAIL and the path: after stripping, the line matches the FAIL shape.
    expect(extractFailingFile('', turbo, WORKTREE, ['yarn', 'build'])).toBe(
      'packages/installation/src/__tests__/merge-policy.test.ts',
    );
  });

  it('falls back to a stack frame, a tsc error and an eslint header', () => {
    expect(extractFailingFile(' ❯ src/domain/park-class.ts:44:9', '', WORKTREE, WORK_EXECUTION_TEST)).toBe(
      'packages/work-execution/src/domain/park-class.ts',
    );
    expect(
      extractFailingFile("apps/cli/src/conductor.ts(1812,9): error TS2322: Type 'x' is not assignable.", '', WORKTREE, ['yarn', 'typecheck']),
    ).toBe('apps/cli/src/conductor.ts');
    expect(
      extractFailingFile(`${WORKTREE}/packages/shared/src/index.ts\n  12:3  error  Unexpected any  @typescript-eslint/no-explicit-any\n`, '', WORKTREE, ['yarn', 'lint']),
    ).toBe('packages/shared/src/index.ts');
  });

  it('is null when the output names no file, or only one the screen refuses', () => {
    expect(extractFailingFile('Tests  3 failed | 10 passed', '', WORKTREE, WORK_EXECUTION_TEST)).toBeNull();
    expect(extractFailingFile('', '', WORKTREE, WORK_EXECUTION_TEST)).toBeNull();
    // An absolute path outside the worktree and a path climbing out are refused, never repaired.
    expect(extractFailingFile(' FAIL  /home/martin/other/repo/src/x.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBeNull();
    expect(extractFailingFile(' FAIL  ../../outside/src/x.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBeNull();
    expect(extractFailingFile(' FAIL  packages/../../etc/x.test.ts > a', '', WORKTREE, ['yarn', 'test'])).toBeNull();
  });

  it('skips a refused candidate and takes the next usable one', () => {
    const output = [' FAIL  /elsewhere/abs.test.ts > a', ' FAIL  packages/shared/src/ok.test.ts > b'].join('\n');
    expect(extractFailingFile(output, '', WORKTREE, ['yarn', 'test'])).toBe('packages/shared/src/ok.test.ts');
  });

  it('never throws on malformed inputs', () => {
    expect(extractFailingFile(undefined, null, 42, 'not-an-array')).toBeNull();
    expect(extractFailingFile({}, [], undefined)).toBeNull();
  });

  it('refuses malformed inputs even when the remaining output looks valid', () => {
    const valid = ' FAIL  src/a.test.ts > suite > first';
    expect(extractFailingFile(valid, undefined, WORKTREE, WORK_EXECUTION_TEST)).toBeNull();
    expect(extractFailingFile(valid, 5, WORKTREE, WORK_EXECUTION_TEST)).toBeNull();
    expect(extractFailingFile(valid, '', undefined, WORK_EXECUTION_TEST)).toBeNull();
    expect(extractFailingFile(valid, '', WORKTREE, 'not-an-array')).toBeNull();
    expect(extractFailingFile(valid, '', WORKTREE, null)).toBeNull();
  });
});

describe('extractFailingFiles (GT2a)', () => {
  it('returns every distinct screened file in first-seen order for a multi-file vitest failure', () => {
    const output = [
      ' FAIL  src/a.test.ts > suite > first',
      ' FAIL  src/b.test.ts > suite > second',
      ' ❯ src/a.test.ts:10:3',
      ' FAIL  src/a.test.ts > suite > third',
      ' FAIL  src/c.test.ts > suite > fourth',
    ].join('\n');
    expect(extractFailingFiles(output, '', WORKTREE, WORK_EXECUTION_TEST)).toEqual([
      'packages/work-execution/src/a.test.ts',
      'packages/work-execution/src/b.test.ts',
      'packages/work-execution/src/c.test.ts',
    ]);
  });

  it('keeps output order across pattern kinds so the first file is the first one named', () => {
    const output = [
      ' ❯ src/frame.test.ts:4:2',
      ' FAIL  src/later.test.ts > suite > second',
      ' ❯ src/frame.test.ts:9:1',
    ].join('\n');
    expect(extractFailingFiles(output, '', WORKTREE, WORK_EXECUTION_TEST)).toEqual([
      'packages/work-execution/src/frame.test.ts',
      'packages/work-execution/src/later.test.ts',
    ]);
    expect(extractFailingFile(output, '', WORKTREE, WORK_EXECUTION_TEST)).toBe(
      'packages/work-execution/src/frame.test.ts',
    );
  });

  it('returns every distinct screened file for a multi-file tsc failure', () => {
    const output = [
      'apps/cli/src/x.ts(1,2): error TS2322: first',
      'apps/cli/src/y.ts(3,4): error TS2345: second',
      'apps/cli/src/x.ts(5,6): error TS2322: repeated',
    ].join('\n');
    expect(extractFailingFiles(output, '', WORKTREE, ['yarn', 'typecheck'])).toEqual([
      'apps/cli/src/x.ts',
      'apps/cli/src/y.ts',
    ]);
  });

  it('returns every distinct screened file for a multi-file eslint failure', () => {
    const output = [
      `${WORKTREE}/packages/shared/src/index.ts`,
      '  12:3  error  Unexpected any  @typescript-eslint/no-explicit-any',
      'packages/shared/src/other.ts',
      '  4:1  error  Missing semicolon  semi',
      'packages/shared/src/index.ts',
      '  30:9  warning  Unused variable  no-unused-vars',
    ].join('\n');
    expect(extractFailingFiles('', output, WORKTREE, ['yarn', 'lint'])).toEqual([
      'packages/shared/src/index.ts',
      'packages/shared/src/other.ts',
    ]);
  });

  it('names the failing file of a recorded shell test run, and none for the files that passed', () => {
    const recorded = readFileSync(new URL('./fixtures/shell-tests-one-failed.txt', import.meta.url), 'utf8');
    expect(extractFailingFiles(recorded, '', WORKTREE, ['yarn', 'test:bin'])).toEqual(['tests/ocm-run-refusals.test.sh']);
  });

  const SHELL_TESTS = ['yarn', 'test:bin'];

  it('names every shell test that failed by itself, and nothing from a line that only looks like the report', () => {
    const output = [
      'test-bin: FAILED tests/a.test.sh (exit 1)',
      'test-bin: FAILED tests/b.test.sh (exit 123)',
      'ok   test-bin: FAILED tests/c.test.sh (exit 1)',
      '== tests/f.test.sh',
    ].join('\n');
    expect(extractFailingFiles(output, '', WORKTREE, SHELL_TESTS)).toEqual(['tests/a.test.sh', 'tests/b.test.sh']);
  });

  it.each([
    'tests/b.test.sh (no result was recorded)',
    'tests/b.test.sh (exit 137)',
    'tests/b.test.sh (exit 143)',
    'tests/b.test.sh (exit 128)',
    'tests/b.test.sh (exit 124)',
    'tests/b.test.sh (exit 127)',
    'tests/b.test.sh (exit 75)',
    'tests/b.test.sh',
    'tests/../b.test.sh (exit 1)',
    'elsewhere/b.test.sh (exit 1)',
  ])('names no file of a shell test run that also reports FAILED %s', (report) => {
    const ordinary = 'test-bin: FAILED tests/a.test.sh (exit 1)';
    for (const lines of [[ordinary, `test-bin: FAILED ${report}`], [`test-bin: FAILED ${report}`, ordinary]]) {
      expect(readFailingFiles(lines.join('\n'), '', WORKTREE, SHELL_TESTS)).toEqual({ files: [], unplaced: false });
    }
  });

  it('reads the report of the shell test runner only for the command that runs it', () => {
    const output = 'test-bin: FAILED tests/a.test.sh (exit 1)';
    expect(extractFailingFiles(output, '', WORKTREE, ['corepack', 'yarn', 'test:bin'])).toEqual(['tests/a.test.sh']);
    expect(extractFailingFiles(output, '', WORKTREE, ['yarn', 'test'])).toEqual([]);
    expect(extractFailingFiles(output, '', WORKTREE, WORK_EXECUTION_TEST)).toEqual([]);
  });

  it('marks the list incomplete when the output is longer than what is scanned', () => {
    const named = ' FAIL  src/a.test.ts > suite > first\n';
    const fits = named + 'x'.repeat(1_000_000 - named.length - 1);
    const files = ['packages/work-execution/src/a.test.ts'];
    expect(readFailingFiles(fits, '', WORKTREE, WORK_EXECUTION_TEST)).toEqual({ files, unplaced: false });
    expect(readFailingFiles(fits + 'x', '', WORKTREE, WORK_EXECUTION_TEST)).toEqual({ files, unplaced: true });
    expect(readFailingFiles(fits, ' FAIL  src/b.test.ts > b', WORKTREE, WORK_EXECUTION_TEST)).toEqual({ files, unplaced: true });
  });

  it('returns an empty array without throwing on malformed inputs', () => {
    expect(extractFailingFiles(undefined, null, 42, 'not-an-array')).toEqual([]);
    expect(extractFailingFiles({}, [], undefined)).toEqual([]);
    const hostileArgv = new Proxy([], {
      get() {
        throw new Error('hostile argv must be ignored, never thrown');
      },
    });
    expect(extractFailingFiles(' FAIL  src/a.test.ts > a', '', WORKTREE, hostileArgv)).toEqual([]);
  });

  it('refuses malformed inputs even when the remaining output looks valid', () => {
    const valid = ' FAIL  src/a.test.ts > suite > first';
    expect(extractFailingFiles(valid, undefined, WORKTREE, WORK_EXECUTION_TEST)).toEqual([]);
    expect(extractFailingFiles(valid, 5, WORKTREE, WORK_EXECUTION_TEST)).toEqual([]);
    expect(extractFailingFiles(valid, '', undefined, WORK_EXECUTION_TEST)).toEqual([]);
    expect(extractFailingFiles(valid, '', WORKTREE, 'not-an-array')).toEqual([]);
    expect(extractFailingFiles(valid, '', WORKTREE, null)).toEqual([]);
  });

  it('skips refused and secret-shaped candidates and returns empty when none pass', () => {
    const secretShaped = 'ghp' + '_' + 'a'.repeat(36) + '.test.ts';
    const refused = [
      ` FAIL  /home/someone/elsewhere.test.ts > a`,
      ' FAIL  ../../outside/src/x.test.ts > a',
      ` FAIL  packages/shared/src/${secretShaped} > b`,
    ].join('\n');
    expect(extractFailingFiles(refused, '', WORKTREE, ['yarn', 'test'])).toEqual([]);
    expect(extractFailingFile(refused, '', WORKTREE, ['yarn', 'test'])).toBeNull();

    const mixed = [` FAIL  packages/shared/src/${secretShaped} > b`, ' FAIL  packages/shared/src/ok.test.ts > c'].join('\n');
    expect(extractFailingFiles(mixed, '', WORKTREE, ['yarn', 'test'])).toEqual(['packages/shared/src/ok.test.ts']);
  });
});

describe('GatePredicateAdapter failingFile (PT1a)', () => {
  const HEAD = 'a'.repeat(40);
  const BASE = 'b'.repeat(40);

  function request(argv: readonly string[]): EvaluateGatePredicatesRequest {
    return {
      attemptId: 'attempt-01M64PT1PX2MAZVQDYAYMZ7WNB',
      worktreePath: WORKTREE,
      runner: null,
      baseCommit: BASE,
      candidateHeadSha: HEAD,
      allowedPathPrefixes: ['packages'],
      spec: { commitRequired: true, diffCheck: true, commands: [{ argv: [...argv] }] },
    };
  }

  function adapterFor(result: Partial<CommandRunResult>): GatePredicateAdapter {
    // The commit predicate's git calls answer as a clean two-commit branch at HEAD; the command answers `result`.
    const executor: CommandExecutorPort = {
      run: async (argv) => {
        // The environment probe is not the command under test.
        if (argv[0] === 'test') {
          return { exitCode: 0, signal: null, stdout: '', stderr: '' };
        }
        const git = ['rev-parse', 'merge-base', 'rev-list', 'status'].find((sub) => argv.includes(sub));
        if (git === 'rev-parse') {
          return { exitCode: 0, signal: null, stdout: HEAD + '\n', stderr: '' };
        }
        if (git === 'rev-list') {
          return { exitCode: 0, signal: null, stdout: '2\n', stderr: '' };
        }
        if (git !== undefined) {
          return { exitCode: 0, signal: null, stdout: '', stderr: '' };
        }
        return { exitCode: 0, signal: null, stdout: '', stderr: '', ...result };
      },
    };
    const diff: LaneDiffCheckPort = { checkLaneDiff: async () => ({ outcome: 'clean' }) };
    return new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor }),
      laneDiffCheckFor: () => diff,
      nowMs: () => 0,
    });
  }

  it('a failing command carries the screened failing file, never the output', async () => {
    const outcome = await adapterFor({ exitCode: 1, stdout: VITEST_FAILURE }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    expect(outcome.outcome).toBe('evaluated');
    if (outcome.outcome !== 'evaluated') {
      return;
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.verdict).toBe('fail');
    expect(command?.failingFile).toBe(
      'packages/work-execution/src/application/use-cases/__tests__/advance-lane-run-fix-round.test.ts',
    );
    // GD2: a failing command also carries a bounded, secret-redacted
    // `outputTail`, which is the fixture's own text — so the no-output
    // assertion applies to the screened `detail` and `failingFile`, which
    // never echo output; the tail is the archived exception.
    expect(JSON.stringify({ detail: command?.detail, failingFile: command?.failingFile })).not.toContain(
      'AssertionError',
    );
    expect(typeof command?.outputTail === 'string' && command.outputTail.includes('AssertionError')).toBe(true);
  });

  it('a failing command with no file in its output records null', async () => {
    const outcome = await adapterFor({ exitCode: 1, stdout: 'something broke\n' }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.verdict).toBe('fail');
    expect(command?.failingFile).toBeNull();
    expect(command?.failingFiles).toEqual([]);
  });

  it('a passing command carries no failingFile or failingFiles field', async () => {
    const outcome = await adapterFor({ exitCode: 0, stdout: VITEST_FAILURE }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.verdict).toBe('pass');
    expect(command !== undefined && 'failingFile' in command).toBe(false);
    expect(command !== undefined && 'failingFiles' in command).toBe(false);
    expect(command !== undefined && 'failingFilesTruncated' in command).toBe(false);
  });

  it('a multi-file failure reports every file in failingFiles and the first in failingFile', async () => {
    const output = [
      ' FAIL  src/a.test.ts > suite > first',
      ' FAIL  src/b.test.ts > suite > second',
      ' FAIL  src/a.test.ts > suite > repeat',
    ].join('\n');
    const outcome = await adapterFor({ exitCode: 1, stdout: output }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.verdict).toBe('fail');
    expect(command?.failingFiles).toEqual([
      'packages/work-execution/src/a.test.ts',
      'packages/work-execution/src/b.test.ts',
    ]);
    expect(command?.failingFile).toBe('packages/work-execution/src/a.test.ts');
  });

  it('a multi-file failure on a coverage command reports every file the same way', async () => {
    const output = [
      ' FAIL  src/a.test.ts > suite > first',
      ' FAIL  src/b.test.ts > suite > second',
      ' Test Files  1 failed | 1 passed (2)',
      '      Tests  2 failed | 36 passed (38)',
    ].join('\n');
    const coverageRequest: EvaluateGatePredicatesRequest = {
      ...request(WORK_EXECUTION_TEST),
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [
          { argv: [...WORK_EXECUTION_TEST], coverage: { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 } },
        ],
      },
    };
    const outcome = await adapterFor({ exitCode: 1, stdout: output }).evaluateGatePredicates(coverageRequest);
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.verdict).toBe('fail');
    expect(command?.failingFiles).toEqual([
      'packages/work-execution/src/a.test.ts',
      'packages/work-execution/src/b.test.ts',
    ]);
    expect(command?.failingFile).toBe('packages/work-execution/src/a.test.ts');
  });

  it('marks the list incomplete when a reported failure names a file outside the worktree', async () => {
    const output = [' FAIL  src/a.test.ts > suite > first', ' FAIL  /elsewhere/b.test.ts > suite > second'].join('\n');
    const outcome = await adapterFor({ exitCode: 1, stdout: output }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    const command = outcome.results.find((result) => result.kind === 'command');
    expect(command?.failingFiles).toEqual(['packages/work-execution/src/a.test.ts']);
    expect(command?.failingFilesTruncated).toBe(true);
  });

  it('keeps the list complete when only a stack frame is outside the worktree', async () => {
    const output = [' FAIL  src/a.test.ts > suite > first', ' ❯ /elsewhere/helper.ts:1:1'].join('\n');
    const outcome = await adapterFor({ exitCode: 1, stdout: output }).evaluateGatePredicates(request(WORK_EXECUTION_TEST));
    if (outcome.outcome !== 'evaluated') {
      throw new Error('expected an evaluation');
    }
    expect(outcome.results.find((result) => result.kind === 'command')?.failingFilesTruncated).toBeUndefined();
  });
});
