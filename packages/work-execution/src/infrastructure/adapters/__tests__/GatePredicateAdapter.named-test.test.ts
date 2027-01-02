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
import { simpleDeterministicHexDigest } from '../../../application/use-cases/PrepareBriefPackageUseCase.use-case.js';
import { RequestAttemptAcceptanceUseCase } from '../../../application/use-cases/RequestAttemptAcceptanceUseCase.use-case.js';
import type { RequestAttemptAcceptanceDependencies } from '../../../application/use-cases/RequestAttemptAcceptanceUseCase.use-case.js';
import type { EvaluateAttemptGateResult } from '../../../application/ports/in/EvaluateAttemptGatePort.in-port.js';
import type { ActionJournalEntryRecord } from '../../../domain/execution-records.js';
import type { GateCommand } from '../../../domain/value-objects/AcceptanceSpec.vo.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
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

/** Coverage declared by a command that names a test file. */
const COVERAGE = { reader: 'vitest-summary', unitKind: 'tests', minUnits: 1 } as const;

/** What a command can name, and the argument that names it. */
const NAMED_FILES = {
  found: 'src/found.test.ts',
  skipped: 'src/skipped.test.ts',
  missing: 'src/missing.test.ts',
  deleted: 'src/deleted.test.ts',
  'deleted elsewhere': 'src/elsewhere.test.ts',
  'repository path': 'packages/demo/src/by-path.test.ts',
} as const;
type NamedFile = keyof typeof NAMED_FILES;
type Verdict = GatePredicateResult['verdict'];

/**
 * Every case of a command that names test files: the files, the exit code and
 * whether each package.json of the candidate can be read; then the verdict
 * without declared coverage and the one with it. Declared coverage decides
 * alone, so its verdict never depends on why no test ran.
 */
const VERDICTS: readonly (readonly [readonly NamedFile[], 0 | 1, 'readable' | 'unreadable', Verdict, Verdict])[] = [
  [['found'], 0, 'readable', 'pass', 'pass'],
  [['found'], 0, 'unreadable', 'pass', 'pass'],
  [['skipped'], 0, 'readable', 'pass', 'unknown'],
  [['skipped'], 0, 'unreadable', 'pass', 'unknown'],
  [['missing'], 0, 'readable', 'fail', 'unknown'],
  [['missing'], 0, 'unreadable', 'fail', 'unknown'],
  [['deleted'], 0, 'readable', 'not-applicable', 'unknown'],
  [['deleted'], 0, 'unreadable', 'unknown', 'unknown'],
  [['deleted elsewhere'], 0, 'readable', 'fail', 'unknown'],
  [['deleted elsewhere'], 0, 'unreadable', 'unknown', 'unknown'],
  [['repository path'], 0, 'readable', 'pass', 'unknown'],
  [['repository path'], 0, 'unreadable', 'pass', 'unknown'],
  [['found', 'missing'], 0, 'readable', 'pass', 'pass'],
  [['found', 'missing'], 0, 'unreadable', 'pass', 'pass'],
  [['deleted', 'missing'], 0, 'readable', 'fail', 'unknown'],
  [['deleted', 'missing'], 0, 'unreadable', 'unknown', 'unknown'],
  [['deleted', 'repository path'], 0, 'readable', 'fail', 'unknown'],
  [['deleted', 'repository path'], 0, 'unreadable', 'unknown', 'unknown'],
  // Another exit code decides before the package.json is read.
  [['found'], 1, 'unreadable', 'fail', 'fail'],
  [['skipped', 'found'], 1, 'unreadable', 'fail', 'fail'],
  [['missing'], 1, 'unreadable', 'fail', 'fail'],
  [['deleted'], 1, 'unreadable', 'fail', 'fail'],
  [['deleted elsewhere'], 1, 'unreadable', 'fail', 'fail'],
  [['repository path'], 1, 'unreadable', 'fail', 'fail'],
  [['deleted', 'missing'], 1, 'unreadable', 'fail', 'fail'],
];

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
  let command = argv.slice(marker + 2);
  // Leave out a leading `/usr/bin/env` with its values (the gate's CI
  // environment prefix) before the command is recognised.
  while (command[0] === '/usr/bin/env') {
    command = command.slice(1);
    while (command[0] !== undefined && command[0].includes('=')) {
      command = command.slice(1);
    }
  }
  return command[0] === 'yarn' && command[1] === 'workspace' ? command : null;
};

/**
 * The host of the gate: the real git for the repository reads, and the real
 * test runner of this repository for the workspace test command.
 */
class GateHost implements CommandExecutorPort {
  /** When true, the read of the changed files fails, as an unreadable change does. */
  unreadableChange = false;

  /** When false, the runner exits 1 when it finds no file. */
  passWithNoTests = true;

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
    const run = spawnSync(process.execPath, [VITEST_CLI, 'run', ...(this.passWithNoTests ? ['--passWithNoTests'] : []), ...files], {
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

  /** One gate run through the acceptance use case: its verdict, and the results it was read from. */
  const evaluateGate = async (
    commands: readonly (readonly string[])[],
  ): Promise<{ readonly gate: EvaluateAttemptGateResult; readonly results: readonly GatePredicateResult[] }> => {
    const prose = '# Brief\n';
    const manifest = JSON.stringify({
      baseCommit,
      allowedPathPrefixes: ['packages'],
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
    });
    const attempt = {
      id: 'attempt-1',
      workOrderId: 'wo-1',
      worktreePath: repo,
      baseCommit,
      state: 'collected',
      outcome: 'done',
      briefDigest: simpleDeterministicHexDigest(prose + '\n' + manifest),
      briefPackagePath: '.lane/brief.md',
      sessionId: 'session-1',
      artifacts: { headCommit: head, commitsSinceBase: [head], collectedArtifactPaths: [], notes: 'present' },
      runner: null,
    };
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor: host }),
      laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    });
    let results: readonly GatePredicateResult[] = [];
    const entries: ActionJournalEntryRecord[] = [];
    const useCase = new RequestAttemptAcceptanceUseCase({
      attemptRepo: { findAttemptById: async () => attempt },
      workOrderRepo: { findWorkOrderById: async () => null },
      artifactPort: { readBriefFile: async () => prose, readBriefManifest: async () => manifest },
      gatePredicates: {
        evaluateGatePredicates: async (request: EvaluateGatePredicatesRequest) => {
          const evaluated = await adapter.evaluateGatePredicates(request);
          results = evaluated.outcome === 'evaluated' ? evaluated.results : [];
          return evaluated;
        },
      },
      journal: {
        appendJournalEntry: async (entry: ActionJournalEntryRecord) => void entries.push(entry),
        listJournalEntriesForAttempt: async () => entries,
      },
    } as unknown as RequestAttemptAcceptanceDependencies);
    const gate = await useCase.evaluateAttemptGate({ attemptId: 'attempt-1', candidateHeadSha: head });
    return { gate, results };
  };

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
    const { gate, results } = await evaluateGate([NAMED_COMMAND, WHOLE_COMMAND]);
    const command = results[2];
    expect(command?.verdict).toBe('fail');
    expect(command?.detail).toBe('exit 0, no test ran: no test file matches src/missing.test.ts');
    // The runner's own line is in the tail, so the next round knows what to add.
    expect(command?.outputTail).toContain('No test files found, exiting with code 0');
    // The gate ends at the first failure: the next command never ran.
    expect(results[3]?.verdict).toBe('skipped');
    expect(gate.verdict).toBe('failed');
    expect(gate).toHaveProperty(
      'reason',
      expect.stringContaining('exit 0, no test ran: no test file matches src/missing.test.ts'),
    );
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

  it.each(VERDICTS)('files %j, exit %i, package.json %s: %s, and %s with declared coverage', async (files, exit, packageJson, plain, covered) => {
    // The runner leaves its cache there; the second gate run needs a clean worktree.
    write('.gitignore', 'node_modules\n');
    write('packages/demo/src/found.test.ts', exit === 0 ? TEST_FILE : TEST_FILE.replace('{}', '{ throw new Error("fails"); }'));
    write('packages/demo/src/skipped.test.ts', SKIPPED_TEST_FILE);
    write('packages/demo/src/by-path.test.ts', TEST_FILE);
    write('packages/demo/src/deleted.test.ts', TEST_FILE);
    write('packages/other/src/elsewhere.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages/demo/src/deleted.test.ts'));
    unlinkSync(join(repo, 'packages/other/src/elsewhere.test.ts'));
    if (packageJson === 'unreadable') {
      write('packages/demo/package.json', '{}');
      write('packages/other/package.json', '{}');
    }
    head = commit('candidate');
    host.passWithNoTests = exit === 0;
    const argv = ['yarn', 'workspace', PACKAGE, 'test', ...files.map((file) => NAMED_FILES[file])];

    const withCoverage = (await evaluateCommands([{ argv, coverage: COVERAGE }]))[2];
    expect(withCoverage).toMatchObject({ verdict: covered, exitCode: exit, coverage: expect.anything() });
    expect(withCoverage?.detail).not.toContain('no test ran');
    const withoutCoverage = (await evaluateCommands([{ argv }]))[2];
    expect(withoutCoverage).toMatchObject({ verdict: plain, exitCode: exit });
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

  it('keeps the deleted-file verdict when the package.json of another deleted file of the same name cannot be read', async () => {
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
    const { gate, results } = await evaluateGate([NAMED_COMMAND, WHOLE_COMMAND]);
    expect(results[2]?.verdict).toBe('not-applicable');
    expect(results[3]?.verdict).toBe('pass');
    expect(results[3]?.detail).toBe('exit 0');
    expect(gate.verdict).toBe('passed');
  });

  it('answers unknown when the deleted files cannot be read', async () => {
    baseCommit = commit('base');
    head = commit('candidate');
    host.unreadableChange = true;
    const results = await evaluate([NAMED_COMMAND]);
    expect(results[2]?.verdict).toBe('unknown');
    expect(results[2]?.detail).toBe('exit 0, no test ran: the changed files could not be read');
  });

  it.each([
    ['is malformed', '{'],
    ['has no string name', '{"name":1}'],
    ['is missing', null],
  ])('answers unknown when the package.json of the candidate %s', async (_case, text) => {
    write('packages/demo/src/missing.test.ts', TEST_FILE);
    baseCommit = commit('base');
    unlinkSync(join(repo, 'packages', 'demo', 'src', 'missing.test.ts'));
    // The folder stays in the worktree, so the command still runs there.
    write('packages/demo/src/kept.ts', 'export {};\n');
    if (text === null) {
      unlinkSync(join(repo, 'packages', 'demo', 'package.json'));
    } else {
      write('packages/demo/package.json', text);
    }
    head = commit('candidate');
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
