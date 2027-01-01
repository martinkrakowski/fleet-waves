// The gate command that named a test file and ran none.
/**
 * Covers the gate on a real git worktree: a command that names a test file
 * and ran none is not a pass. The runner is the real one of this repository
 * and the worktree is a real git repository, so the deleted files and the
 * package they were in are read by git itself.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import type { GateCommand } from '../../../domain/value-objects/AcceptanceSpec.vo.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  EvaluateGatePredicatesResult,
  GatePredicateResult,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';

/** The runner of this repository, run as a plain program with the test runner's own node. */
const VITEST_CLI = resolve(createRequire(import.meta.url).resolve('vitest/package.json'), '..', 'vitest.mjs');

/** The package the command runs in, and the one the deleted file of the same name is in. */
const PACKAGE = '@fleet/demo';
const OTHER_PACKAGE = '@fleet/other';

/** A test file of the worktree. */
const TEST_FILE = 'import { it } from "vitest";\nit("runs", () => {});\n';

/** A test file whose every test is skipped. */
const SKIPPED_TEST_FILE = 'import { it } from "vitest";\nit.skip("does not run", () => {});\n';

/** The command that names the test file of the package. */
const NAMED_COMMAND = ['yarn', 'workspace', PACKAGE, 'test', 'src/missing.test.ts'];

/** The command that names the test file by its repository path. */
const REPOSITORY_PATH_COMMAND = [
  'yarn',
  'workspace',
  PACKAGE,
  'test',
  'packages/demo/src/missing.test.ts',
];

/** Coverage declared by a command that names a test file. */
const COVERAGE = { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 } as const;

/** The command that runs the whole package. */
const WHOLE_COMMAND = ['yarn', 'workspace', PACKAGE, 'test'];

/** The folder of a workspace package in the worktree. */
const folderOfPackage = (name: string): string => 'packages/' + name.split('/').slice(1).join('/');

/** The `yarn workspace <package> …` command of a gate run, or null for every other command. */
const workspaceCommandOf = (argv: readonly string[]): readonly string[] | null => {
  const marker = argv.indexOf('fleet-gate');
  if (marker < 0) {
    return null;
  }
  const command = argv.slice(marker + 2);
  return command[0] === 'yarn' && command[1] === 'workspace' ? command : null;
};

/**
 * The host of the gate: the real git for the repository reads, and the real
 * test runner of this repository for the workspace test command.
 */
class GateHost implements CommandExecutorPort {
  /** When true, the read of the changed files fails, as an unreadable change does. */
  unreadableChange = false;

  private readonly inner = new LocalExecutor();

  constructor(private readonly repo: string) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const workspace = workspaceCommandOf(argv);
    if (workspace !== null) {
      return this.runWorkspaceTest(workspace);
    }
    if (this.unreadableChange && argv.includes('--diff-filter=D')) {
      return { exitCode: 128, signal: null, stdout: '', stderr: 'fatal: bad revision' };
    }
    return this.inner.run(argv, options);
  }

  /** The real runner, in the package folder the command names. */
  private runWorkspaceTest(command: readonly string[]): CommandRunResult {
    const folder = join(this.repo, ...folderOfPackage(command[2] ?? '').split('/'));
    const files = command.slice(4).filter((argument) => !argument.startsWith('-'));
    const run = spawnSync(process.execPath, [VITEST_CLI, 'run', '--passWithNoTests', ...files], {
      cwd: folder,
      encoding: 'utf8',
    });
    return {
      exitCode: run.status,
      signal: null,
      stdout: run.stdout,
      stderr: run.stderr,
    };
  }
}

describe('the gate command that named a test file and ran none', { timeout: 30_000 }, () => {
  let base: string;
  let repo: string;
  let host: GateHost;
  let baseCommit: string;
  let head: string;

  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  /** A commit of the worktree as it is now, and the commit it made. */
  const commit = (message: string): string => {
    git('add', '-A');
    git('-c', 'user.name=lane', '-c', 'user.email=lane@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  /** A file of the worktree. */
  const write = (relative: string, text: string): void => {
    const path = join(repo, relative);
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };

  /** The results of one gate run: the commit, the diff check and every command. */
  const evaluateCommands = async (
    commands: readonly GateCommand[],
  ): Promise<readonly GatePredicateResult[]> => {
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: host }),
      laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    });
    const result: EvaluateGatePredicatesResult = await adapter.evaluateGatePredicates({
      attemptId: 'attempt-1',
      worktreePath: repo,
      runner: null,
      baseCommit,
      candidateHeadSha: head,
      allowedPathPrefixes: ['packages'],
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands,
      },
    });
    expect(result.outcome).toBe('evaluated');
    if (result.outcome !== 'evaluated') {
      throw new Error('expected an evaluated gate');
    }
    return result.results;
  };

  /** The results of one gate run whose commands name only their argv. */
  const evaluate = async (
    commands: readonly (readonly string[])[],
  ): Promise<readonly GatePredicateResult[]> =>
    evaluateCommands(commands.map((argv) => ({ argv })));

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-named-test-'));
    repo = join(base, 'repo');
    mkdirSync(join(repo, 'packages', 'demo', 'src'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'other', 'src'), { recursive: true });
    writeFileSync(
      join(repo, 'packages', 'demo', 'package.json'),
      JSON.stringify({ name: PACKAGE, version: '0.0.0', private: true }),
    );
    writeFileSync(
      join(repo, 'packages', 'other', 'package.json'),
      JSON.stringify({ name: OTHER_PACKAGE, version: '0.0.0', private: true }),
    );
    execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: ['ignore', 'pipe', 'pipe'] });
    host = new GateHost(repo);
    baseCommit = '';
    head = '';
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('fails a command that names a test file and ran none', async () => {
    write('packages/demo/src/other.test.ts', TEST_FILE);
    baseCommit = commit('base');
    head = commit('candidate');
    const results = await evaluate([NAMED_COMMAND, WHOLE_COMMAND]);
    const command = results[2];
    expect(command?.verdict).toBe('fail');
    expect(command?.detail).toBe('exit 0, no test ran: no test file matches src/missing.test.ts');
    // The runner's own line is in the tail, so the next round knows what to add.
    expect(command?.outputTail).toContain('No test files found, exiting with code 0');
    // The gate ends at the first failure: the next command never ran.
    expect(results[3]?.verdict).toBe('skipped');
  });

  it('does not apply a command whose named test file was deleted by the change', async () => {
    write('packages/demo/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'demo', 'src', 'missing.test.ts'));
    head = commit('candidate');
    const results = await evaluate([NAMED_COMMAND]);
    expect(results[2]?.verdict).toBe('not-applicable');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the named test file was deleted by this change');
  });

  it('applies the named test judgement to commands with declared coverage', async () => {
    write('packages/demo/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'demo', 'src', 'missing.test.ts'));
    head = commit('candidate');
    const results = await evaluateCommands([
      { argv: NAMED_COMMAND, coverage: COVERAGE },
      { argv: REPOSITORY_PATH_COMMAND, coverage: COVERAGE },
    ]);
    expect(results[2]?.verdict).toBe('not-applicable');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the named test file was deleted by this change');
    expect(results[3]?.verdict).toBe('pass');
    expect(results[3]?.detail).toBe('exit 0, no test ran: the file is named by its repository path');
  });

  it('fails when the deleted file of that name belongs to another package', async () => {
    write('packages/other/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'other', 'src', 'missing.test.ts'));
    head = commit('candidate');
    const results = await evaluate([NAMED_COMMAND]);
    expect(results[2]?.verdict).toBe('fail');
    expect(results[2]?.detail).toBe('exit 0, no test ran: no test file matches src/missing.test.ts');
  });

  it('keeps the deleted-file verdict when another package of the same name cannot be read', async () => {
    write('packages/demo/src/missing.test.ts', TEST_FILE);
    write('packages/other/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'demo', 'src', 'missing.test.ts'));
    unlinkSync(join(repo, 'packages', 'other', 'src', 'missing.test.ts'));
    write('packages/other/package.json', '{');
    head = commit('candidate');
    const results = await evaluate([NAMED_COMMAND]);
    expect(results[2]?.verdict).toBe('not-applicable');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the named test file was deleted by this change');
  });

  it('keeps the verdict of a command frozen with a repository path and says that no test ran', async () => {
    baseCommit = commit('base');
    head = commit('candidate');
    const results = await evaluate([
      ['yarn', 'workspace', PACKAGE, 'test', 'packages/demo/src/missing.test.ts'],
    ]);
    expect(results[2]?.verdict).toBe('pass');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the file is named by its repository path');
  });

  it('keeps a whole-package test without files as it was', async () => {
    baseCommit = commit('base');
    head = commit('candidate');
    const results = await evaluate([WHOLE_COMMAND]);
    expect(results[2]?.verdict).toBe('pass');
    expect(results[2]?.detail).toBe('exit 0');
  });

  it('keeps the verdict when one of several named files was found', async () => {
    write('packages/demo/src/found.test.ts', TEST_FILE);
    baseCommit = commit('base');
    head = commit('candidate');
    const results = await evaluate([
      ['yarn', 'workspace', PACKAGE, 'test', 'src/found.test.ts', 'src/missing.test.ts'],
    ]);
    expect(results[2]?.verdict).toBe('pass');
    expect(results[2]?.detail).toBe('exit 0');
  });

  it('keeps the verdict when every test of a found file was skipped', async () => {
    write('packages/demo/src/skipped.test.ts', SKIPPED_TEST_FILE);
    baseCommit = commit('base');
    head = commit('candidate');
    const results = await evaluate([
      ['yarn', 'workspace', PACKAGE, 'test', 'src/skipped.test.ts'],
    ]);
    expect(results[2]?.verdict).toBe('pass');
    expect(results[2]?.detail).toBe('exit 0');
  });

  it('goes on with the next commands after one that does not apply', async () => {
    write('packages/demo/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'demo', 'src', 'missing.test.ts'));
    head = commit('candidate');
    const results = await evaluate([NAMED_COMMAND, WHOLE_COMMAND]);
    expect(results[2]?.verdict).toBe('not-applicable');
    // The command after it ran and passed: every result is a pass or does not
    // apply, which is what the acceptance use case reads as a passed gate.
    expect(results[3]?.verdict).toBe('pass');
    expect(results[3]?.detail).toBe('exit 0');
  });

  it('answers unknown when the deleted files cannot be read', async () => {
    baseCommit = commit('base');
    head = commit('candidate');
    host.unreadableChange = true;
    const results = await evaluate([NAMED_COMMAND]);
    expect(results[2]?.verdict).toBe('unknown');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the changed files could not be read');
  });

  it('does not reuse a passing receipt for a command that names a test file', async () => {
    write('packages/demo/src/other.test.ts', TEST_FILE);
    baseCommit = commit('base');
    head = commit('candidate');
    let receiptLookups = 0;
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: host }),
      laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
      receiptReuse: {
        port: {
          findGateReceipt: async () => {
            receiptLookups += 1;
            return { outcome: 'hit', verdict: 'pass', receiptRef: 'gate-pass:cached' };
          },
          recordGateReceipt: async () => ({ outcome: 'recorded' }),
        },
        toolchainVersions: async () => 'toolchain',
        declaredEnvironmentDigest: async () => 'environment',
      },
    });
    const result = await adapter.evaluateGatePredicates({
      attemptId: 'attempt-1',
      worktreePath: repo,
      runner: null,
      baseCommit,
      candidateHeadSha: head,
      allowedPathPrefixes: ['packages'],
      spec: { commitRequired: true, diffCheck: true, commands: [{ argv: NAMED_COMMAND }] },
    });
    expect(result.outcome).toBe('evaluated');
    if (result.outcome !== 'evaluated') {
      throw new Error('expected an evaluated gate');
    }
    expect(receiptLookups).toBe(0);
    expect(result.results[2]?.verdict).toBe('fail');
    expect(result.results[2]?.detail).toBe('exit 0, no test ran: no test file matches src/missing.test.ts');
  });
});
