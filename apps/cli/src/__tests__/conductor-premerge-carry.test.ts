// `conductor premerge carry` CLI tests.
/**
 * The command is driven over a fake runtime (plain spies for the forge PR read
 * and the CI read; there is no write port) and, for the git facts, over
 * throwaway repositories built in a temp directory. Nothing points at a real
 * mirror or at the live state directory.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import {
  premergeCarryCommand,
  readFinalCi,
  readGitDirEvidence,
  readGitDirReviewedHeadPaths,
  readPremergeCarryFlags,
  type PremergeCarryDeps,
} from '../conductor-premerge-carry.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-11T12:00:00.000Z';
const OPTIONS: ConductorCliOptions = { now: () => NOW, stateDir: '/state-dir-example' };
const SHA = (digit: string): string => digit.repeat(40);

interface CapturedIo extends CliIo {
  readonly out: string[];
  readonly err: string[];
}

function captureIo(): CapturedIo {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
}

interface Fixture {
  readonly dir: string;
  readonly gitDir: string;
  readonly heads: Record<string, string>;
}

let fixture: Fixture;

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}

function commitFile(dir: string, file: string, text: string, message: string): string {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

/** Builds main (M1..M3), a lane (R), pure merges N1..N3, a hand-resolved merge, an off-base merge and a plain lane push. */
function buildFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'carry-fixture-'));
  git(dir, ['init', '-q', '-b', 'main']);
  commitFile(dir, 'base.txt', 'base\n', 'base');
  git(dir, ['checkout', '-q', '-b', 'lane']);
  const reviewed = commitFile(dir, 'lane.txt', 'lane\n', 'lane work');
  const heads: Record<string, string> = { reviewed };
  const mergeMain = (name: string): void => {
    git(dir, ['merge', '-q', '--no-ff', '--no-edit', 'main']);
    heads[name] = git(dir, ['rev-parse', 'HEAD']);
  };
  for (const [index, name] of ['n1', 'n2', 'n3'].entries()) {
    git(dir, ['checkout', '-q', 'main']);
    commitFile(dir, `main-${index}.txt`, `m${index}\n`, `main ${index}`);
    git(dir, ['checkout', '-q', 'lane']);
    mergeMain(name);
  }
  // A lane push on top of the reviewed head (one parent).
  git(dir, ['checkout', '-q', '-b', 'push', reviewed]);
  heads.push = commitFile(dir, 'lane.txt', 'lane changed\n', 'lane push');
  // A merge of a branch that never reached main (second parent not on base).
  git(dir, ['checkout', '-q', '-b', 'side', 'main']);
  commitFile(dir, 'side.txt', 'side\n', 'side only');
  git(dir, ['checkout', '-q', '-b', 'offbase', reviewed]);
  git(dir, ['merge', '-q', '--no-ff', '--no-edit', 'side']);
  heads.offbase = git(dir, ['rev-parse', 'HEAD']);
  // A merge of main the author edited by hand: its tree differs from the automatic merge tree.
  git(dir, ['checkout', '-q', '-b', 'hand', reviewed]);
  git(dir, ['merge', '-q', '--no-ff', '--no-commit', 'main']);
  writeFileSync(join(dir, 'lane.txt'), 'hand edit\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'hand resolved']);
  heads.hand = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', 'main']);
  return { dir, gitDir: join(dir, '.git'), heads };
}

beforeAll(() => {
  fixture = buildFixture();
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

interface RuntimeAnswers {
  readonly headSha: string;
  readonly baseRef?: string;
  readonly pullRequest?: unknown;
  readonly ci?: unknown;
  readonly forge?: unknown;
  readonly omitCi?: boolean;
}

function makeRuntime(answers: RuntimeAnswers): { runtime: FleetCliRuntime; ciReads: string[] } {
  const ciReads: string[] = [];
  const ciState = {
    readHeadCiState: async (request: { headSha: string }) => {
      ciReads.push(request.headSha);
      return 'ci' in answers ? answers.ci : { headSha: request.headSha, state: 'passed', reason: 'read' };
    },
  };
  const runtime = {
    installation: { forge: 'forge' in answers ? answers.forge : { mode: 'github', owner: 'example', repo: 'example' } },
    conductor: answers.omitCi === true ? {} : { ciState },
    execution: {
      forgeRead: {
        readPullRequest: async () =>
          'pullRequest' in answers
            ? answers.pullRequest
            : {
                outcome: 'found',
                pullRequest: { number: 7, state: 'open', headSha: answers.headSha, baseRef: answers.baseRef ?? 'main' },
              },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, ciReads };
}

async function runCarry(
  runtime: FleetCliRuntime,
  args: readonly string[],
  deps?: PremergeCarryDeps,
  options: ConductorCliOptions = OPTIONS,
): Promise<{ code: number; io: CapturedIo; json: Record<string, unknown> | null }> {
  const io = captureIo();
  const code = await premergeCarryCommand(args, io, runtime, options, deps);
  const line = io.out[io.out.length - 1];
  return { code, io, json: line === undefined ? null : (JSON.parse(line) as Record<string, unknown>) };
}

/** Real git reads against the throwaway repository. */
function gitArgs(reviewed: string, chain: readonly string[] = []): string[] {
  return [
    '--pr', '7', '--reviewed-head', reviewed, ...chain.flatMap((sha) => ['--chain', sha]), '--git-dir', fixture.gitDir,
  ];
}

describe('readPremergeCarryFlags', () => {
  const parse = (argv: string[]): { flags: ReturnType<typeof readPremergeCarryFlags>; io: CapturedIo } => {
    const io = captureIo();
    return { flags: readPremergeCarryFlags(argv, io), io };
  };

  it('reads required flags, repeated --chain, the = forms and --git-dir', () => {
    const { flags, io } = parse(['--pr=12', '--reviewed-head', SHA('a'), '--chain', SHA('b'), '--chain=' + SHA('c'), '--git-dir', '/x/y']);
    expect(flags).toEqual({ pr: 12, reviewedHead: SHA('a'), chain: [SHA('b'), SHA('c')], gitDir: '/x/y' });
    expect(io.err).toEqual([]);
  });

  it('refuses invalid flags, malformed shas and invalid pr numbers with a usage message', () => {
    const good = ['--pr', '7', '--reviewed-head', SHA('a')];
    const bad: string[][] = [
      [],
      ['--reviewed-head', SHA('a')],
      ['--pr', '7'],
      ['--pr', '0', '--reviewed-head', SHA('a')],
      ['--pr', '-1', '--reviewed-head', SHA('a')],
      ['--pr', 'abc', '--reviewed-head', SHA('a')],
      ['--pr', '1.5', '--reviewed-head', SHA('a')],
      ['--pr', '9007199254740993', '--reviewed-head', SHA('a')],
      ['--pr', '7', '--reviewed-head', 'abc'],
      ['--pr', '7', '--reviewed-head', 'A'.repeat(40)],
      ['--pr', '7', '--reviewed-head', 'g'.repeat(40)],
      [...good, '--chain', 'abc'],
      [...good, '--chain', 'B'.repeat(40)],
      [...good, '--pr', '8'],
      [...good, '--reviewed-head', SHA('b')],
      [...good, '--git-dir', '/a', '--git-dir', '/b'],
      [...good, '--git-dir='],
      [...good, '--bogus'],
      [...good, 'positional'],
      ['--pr'],
      ['--pr', '--reviewed-head', SHA('a')],
    ];
    for (const argv of bad) {
      const { flags, io } = parse(argv);
      expect(flags, argv.join(' ')).toBeNull();
      expect(io.err.join(''), argv.join(' ')).toContain('conductor premerge carry');
    }
  });
});

describe('premergeCarryCommand against throwaway git repositories', { timeout: 60_000 }, () => {
  it('carries a pure single merge with exact keys', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.n1 as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(0);
    expect(run.json).toEqual({ carry: true, reason: 'base-merge-clean' });
    expect(Object.keys(run.json ?? {})).toEqual(['carry', 'reason']);
  });

  it('refuses when the second parent is not on the base branch', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.offbase as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'second-parent-not-on-base' });
  });

  it('refuses a non-merge commit with not-a-merge-commit', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.push as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'not-a-merge-commit' });
  });

  it('refuses a hand-resolved merge whose tree differs from the automatic merge tree', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.hand as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'conflict-resolved' });
  });

  it('carries a 3-link chain', async () => {
    const { runtime, ciReads } = makeRuntime({ headSha: fixture.heads.n3 as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string, [fixture.heads.n1 as string, fixture.heads.n2 as string]));
    expect(run.code).toBe(0);
    expect(run.json).toEqual({ carry: true, reason: 'base-merge-clean' });
    // Only the final head's CI is read.
    expect(ciReads).toEqual([fixture.heads.n3]);
  });

  it('refuses a chain whose intermediate head is out of order', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.n3 as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string, [fixture.heads.n2 as string, fixture.heads.n1 as string]));
    expect(run.code).toBe(1);
    expect(run.json?.carry).toBe(false);
  });

  it('refuses a 4-link chain with chain-too-long without calling evidence', async () => {
    const calls: string[] = [];
    const { runtime } = makeRuntime({ headSha: fixture.heads.n3 as string });
    const run = await runCarry(
      runtime,
      gitArgs(fixture.heads.reviewed as string, [SHA('1'), SHA('2'), SHA('3')]),
      {
        readCarryEvidence: async () => void calls.push('evidence'),
        readReviewedHeadPaths: async () => (calls.push('paths'), []),
      },
    );
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'chain-too-long' });
    expect(calls).toEqual([]);
  });

  it('refuses with unknown-evidence when a commit is absent from the git directory', async () => {
    const { runtime } = makeRuntime({ headSha: SHA('9') });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
  });

  it('refuses with unknown-evidence when the git directory does not exist', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.n1 as string });
    const run = await runCarry(runtime, ['--pr', '7', '--reviewed-head', fixture.heads.reviewed as string, '--git-dir', join(fixture.dir, 'missing.git')]);
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
  });

  it('refuses when the reviewed head differs from the first parent of the new head', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.n2 as string });
    const run = await runCarry(runtime, gitArgs(fixture.heads.reviewed as string));
    expect(run.code).toBe(1);
    expect(run.json).toEqual({ carry: false, reason: 'first-parent-not-reviewed-head' });
  });

  it('leaves the git directory objects unchanged for a carry and for a refusal', async () => {
    // A fresh repository: no earlier test has already written the merge trees.
    const fresh = buildFixture();
    try {
    const snapshot = (): string[] => {
      const out: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) walk(join(dir, entry.name));
          else out.push(join(dir, entry.name));
        }
      };
      walk(join(fresh.gitDir, 'objects'));
      return out.sort();
    };
    const before = snapshot();
    expect(before.length).toBeGreaterThan(0);
    const carried = await runCarry(makeRuntime({ headSha: fresh.heads.n1 as string }).runtime, ['--pr', '7', '--reviewed-head', fresh.heads.reviewed as string, '--git-dir', fresh.gitDir]);
    expect(carried.code).toBe(0);
    expect(snapshot()).toEqual(before);
    const refused = await runCarry(makeRuntime({ headSha: fresh.heads.n1 as string }).runtime, ['--pr', '7', '--reviewed-head', fresh.heads.push as string, '--git-dir', fresh.gitDir]);
    // The automatic merge tree of the pushed head and main is new, so git has a tree to write.
    expect(refused.json).toEqual({ carry: false, reason: 'first-parent-not-reviewed-head' });
    expect(snapshot()).toEqual(before);
  } finally {
      rmSync(fresh.dir, { recursive: true, force: true });
    }
  });

  it('routes premerge carry through conductorCommand', async () => {
    const { runtime } = makeRuntime({ headSha: fixture.heads.n1 as string });
    const io = captureIo();
    const code = await conductorCommand(['premerge', 'carry', ...gitArgs(fixture.heads.reviewed as string)], io, runtime, OPTIONS);
    expect(code).toBe(0);
    expect(JSON.parse(io.out.join(''))).toEqual({ carry: true, reason: 'base-merge-clean' });
  });
});

/** A fully scripted pure merge for the seam-driven refusals. */
const CLEAN_PATHS = ['src/a.ts', 'src/b.ts'];
function cleanEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    newHeadParents: [SHA('a'), SHA('c')],
    secondParentOnBase: true,
    mainRangeBaseSha: SHA('e'),
    automaticMergeTreeSha: SHA('d'),
    newHeadTreeSha: SHA('d'),
    prChangedPaths: CLEAN_PATHS,
    ...overrides,
  };
}

function seams(evidence: () => Promise<unknown>, paths: () => Promise<readonly string[] | null> = async () => [...CLEAN_PATHS]): PremergeCarryDeps {
  return { readCarryEvidence: evidence, readReviewedHeadPaths: paths };
}

const SEAM_ARGS = ['--pr', '7', '--reviewed-head', SHA('a'), '--git-dir', '/unused'];

interface CarryRuntimeAnswers extends RuntimeAnswers {
  readonly attestAllowOldQualityFindings?: boolean;
  readonly omitAttestAllowOldQualityFindings?: boolean;
  readonly details?: unknown;
  readonly detailsRead?: (request: unknown) => unknown;
  readonly mergePolicy?: unknown;
}

function makeCarryRuntime(answers: CarryRuntimeAnswers): {
  runtime: FleetCliRuntime;
  ciReads: string[];
  detailRequests: Record<string, unknown>[];
} {
  const ciReads: string[] = [];
  const detailRequests: Record<string, unknown>[] = [];
  const ciState = {
    readHeadCiState: async (request: { headSha: string }) => {
      ciReads.push(request.headSha);
      return 'ci' in answers ? answers.ci : { headSha: request.headSha, state: 'passed', reason: 'read' };
    },
  };
  const ciFailureDetails = {
    readHeadCiFailureDetails: async (request: Record<string, unknown>) => {
      detailRequests.push(request);
      if (answers.detailsRead !== undefined) {
        return answers.detailsRead(request);
      }
      return answers.details;
    },
  };
  const conductor: Record<string, unknown> = {
    ciState,
    ciFailureDetails,
  };
  const policyValue =
    answers.omitAttestAllowOldQualityFindings === true
      ? { enabled: true }
      : { enabled: true, attestAllowOldQualityFindings: answers.attestAllowOldQualityFindings };
  const runtime = {
    installation: {
      forge: 'forge' in answers ? answers.forge : { mode: 'github', owner: 'example', repo: 'example' },
      policy: { conductor: policyValue },
    },
    daemon: {
      mergePolicy: {
        readMergePolicy: async () => ('mergePolicy' in answers ? answers.mergePolicy : { outcome: 'unknown' }),
      },
    },
    conductor,
    execution: {
      forgeRead: {
        readPullRequest: async () =>
          'pullRequest' in answers
            ? answers.pullRequest
            : {
                outcome: 'found',
                pullRequest: { number: 7, state: 'open', headSha: answers.headSha, baseRef: answers.baseRef ?? 'main' },
              },
      },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, ciReads, detailRequests };
}

describe('premergeCarryCommand with scripted ports', () => {
  it('carries a scripted pure merge, so the refusals below are not constant answers', async () => {
    const { runtime } = makeRuntime({ headSha: SHA('b') });
    const run = await runCarry(runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(run.code).toBe(0);
    expect(run.json).toEqual({ carry: true, reason: 'base-merge-clean' });
  });

  it('refuses with unknown-evidence when an evidence or reviewed-head path read fails, throws or has unknown fields', async () => {
    const { runtime } = makeRuntime({ headSha: SHA('b') });
    const refusals: PremergeCarryDeps[] = [
      seams(async () => ({ ok: false, reason: 'refused', code: 'no-mirror' })),
      seams(async () => { throw new Error('boom'); }),
      seams(async () => cleanEvidence({ newHeadParents: null })),
      seams(async () => cleanEvidence({ newHeadTreeSha: null })),
      seams(async () => cleanEvidence(), async () => null),
      seams(async () => cleanEvidence(), async () => { throw new Error('boom'); }),
      seams(async () => cleanEvidence({ secondParentOnBase: null })),
      seams(async () => cleanEvidence({ mainRangeBaseSha: null })),
      seams(async () => cleanEvidence({ automaticMergeTreeSha: null })),
      seams(async () => cleanEvidence({ prChangedPaths: null })),
    ];
    for (const deps of refusals) {
      const run = await runCarry(runtime, SEAM_ARGS, deps);
      expect(run.code).toBe(1);
      expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
    }
  });

  it('refuses when PR paths differ from the reviewed head paths', async () => {
    const { runtime } = makeRuntime({ headSha: SHA('b') });
    const run = await runCarry(runtime, SEAM_ARGS, seams(async () => cleanEvidence({ prChangedPaths: [...CLEAN_PATHS, 'src/x.ts'] })));
    expect(run.json).toEqual({ carry: false, reason: 'lane-authored-change' });
    expect(run.code).toBe(1);
  });

  it('refuses when CI failed and when CI is pending, unknown, absent or throwing', async () => {
    const failed = await runCarry(makeRuntime({ headSha: SHA('b'), ci: { headSha: SHA('b'), state: 'failed', reason: 'read' } }).runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(failed.json).toEqual({ carry: false, reason: 'ci-red' });
    expect(failed.code).toBe(1);
    const notReady: RuntimeAnswers[] = [
      { headSha: SHA('b'), ci: { headSha: SHA('b'), state: 'pending', reason: 'read' } },
      { headSha: SHA('b'), ci: { headSha: SHA('b'), state: 'unknown', reason: 'unreadable' } },
      { headSha: SHA('b'), ci: { headSha: SHA('9'), state: 'passed', reason: 'read' } },
      { headSha: SHA('b'), ci: undefined },
      { headSha: SHA('b'), omitCi: true },
    ];
    const throwingCi = makeRuntime({ headSha: SHA('b') }).runtime;
    (throwingCi.conductor.ciState as { readHeadCiState: unknown }).readHeadCiState = async () => { throw new Error('boom'); };
    const thrown = await runCarry(throwingCi, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(thrown.json).toEqual({ carry: false, reason: 'ci-not-ready' });
    expect(thrown.code).toBe(1);
    for (const answers of notReady) {
      const run = await runCarry(makeRuntime(answers).runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
      expect(run.json).toEqual({ carry: false, reason: 'ci-not-ready' });
      expect(run.code).toBe(1);
    }
  });

  it('refuses with unknown-evidence when the forge repository is not configured', async () => {
    for (const forge of [undefined, { mode: 'none' }]) {
      const { runtime } = makeRuntime({ headSha: SHA('b'), forge });
      const run = await runCarry(runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
      expect(run.code).toBe(1);
      expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
    }
  });

  it('refuses with unknown-evidence when the pull request is missing, unavailable, not open or malformed', async () => {
    const found = (overrides: Record<string, unknown>): unknown => ({
      outcome: 'found',
      pullRequest: { number: 7, state: 'open', headSha: SHA('b'), baseRef: 'main', ...overrides },
    });
    const answers: unknown[] = [
      { outcome: 'not-found' },
      { outcome: 'unavailable', reason: 'x' },
      found({ state: 'merged' }),
      found({ state: 'closed' }),
      found({ headSha: 'abc' }),
      found({ baseRef: 'feature/x' }),
      null,
    ];
    for (const pullRequest of answers) {
      const run = await runCarry(makeRuntime({ headSha: SHA('b'), pullRequest }).runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
      expect(run.code).toBe(1);
      expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
    }
    const throwing = makeRuntime({ headSha: SHA('b') }).runtime;
    (throwing.execution.forgeRead as { readPullRequest: unknown }).readPullRequest = async () => { throw new Error('boom'); };
    const run = await runCarry(throwing, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(run.json).toEqual({ carry: false, reason: 'unknown-evidence' });
  });

  it('refuses hostile port records without invoking getters', async () => {
    let getterRan = false;
    const withGetter = (base: Record<string, unknown>, key: string): Record<string, unknown> => {
      const copy = { ...base };
      Object.defineProperty(copy, key, { enumerable: true, get() { getterRan = true; throw new Error('boom'); } });
      return copy;
    };
    const pr = { outcome: 'found', pullRequest: { number: 7, state: 'open', headSha: SHA('b'), baseRef: 'main' } };
    const proxied = new Proxy(cleanEvidence(), {});
    const cases: Array<{ runtime: FleetCliRuntime; deps: PremergeCarryDeps }> = [
      { runtime: makeRuntime({ headSha: SHA('b'), pullRequest: withGetter(pr, 'outcome') }).runtime, deps: seams(async () => cleanEvidence()) },
      { runtime: makeRuntime({ headSha: SHA('b'), pullRequest: new Proxy(pr, {}) }).runtime, deps: seams(async () => cleanEvidence()) },
      { runtime: makeRuntime({ headSha: SHA('b'), ci: withGetter({ headSha: SHA('b'), reason: 'read' }, 'state') }).runtime, deps: seams(async () => cleanEvidence()) },
      { runtime: makeRuntime({ headSha: SHA('b') }).runtime, deps: seams(async () => withGetter(cleanEvidence(), 'secondParentOnBase')) },
      { runtime: makeRuntime({ headSha: SHA('b') }).runtime, deps: seams(async () => proxied) },
    ];
    for (const { runtime, deps } of cases) {
      const run = await runCarry(runtime, SEAM_ARGS, deps);
      expect(run.code).toBe(1);
      expect(run.json?.carry).toBe(false);
    }
    expect(getterRan).toBe(false);
  });

  it('refuses with exit 2 and empty stdout on usage errors and a missing state directory', async () => {
    const { runtime } = makeRuntime({ headSha: SHA('b') });
    const deps = seams(async () => cleanEvidence());
    for (const args of [[], ['--pr', '0', '--reviewed-head', SHA('a')], [...SEAM_ARGS, '--bogus']]) {
      const run = await runCarry(runtime, args, deps);
      expect(run.code).toBe(2);
      expect(run.io.out).toEqual([]);
    }
    const noState = await runCarry(runtime, SEAM_ARGS, deps, { now: () => NOW });
    expect(noState.code).toBe(2);
    expect(noState.io.out).toEqual([]);
    expect(noState.io.err.join('')).toContain('state directory');
  });

  it('has no write port on the runtime it is given', () => {
    const { runtime } = makeRuntime({ headSha: SHA('b') });
    const execution = runtime.execution as unknown as Record<string, unknown>;
    expect(Object.keys(execution)).toEqual(['forgeRead']);
    expect(Object.keys(runtime.conductor as unknown as Record<string, unknown>)).toEqual(['ciState']);
  });
});

describe('reads a red quality check by the shared rule', () => {
  const baseDetails = {
    headSha: SHA('b'),
    failureClass: 'quality-only' as const,
    qualityOnChangedLines: 'none' as const,
    qualityCheckRequired: false as const,
    mustPassPassed: true,
    issues: [],
  };

  const cases: Array<{
    name: string;
    setting: boolean | undefined;
    omitSetting?: boolean;
    details?: unknown;
    detailsRead?: (request: unknown) => unknown;
    expectCode: number;
    expectReason: string;
  }> = [
    {
      name: 'carries past an old finding with the setting on',
      setting: true,
      details: baseDetails,
      expectCode: 0,
      expectReason: 'base-merge-clean',
    },
    {
      name: 'refuses the same head with the setting off',
      setting: false,
      details: baseDetails,
      expectCode: 1,
      expectReason: 'ci-red',
    },
    {
      name: 'refuses the same head with no setting',
      setting: undefined,
      omitSetting: true,
      details: baseDetails,
      expectCode: 1,
      expectReason: 'ci-red',
    },
    {
      name: 'refuses a required quality check',
      setting: true,
      details: { ...baseDetails, qualityCheckRequired: true },
      expectCode: 1,
      expectReason: 'ci-red',
    },
    {
      name: 'refuses a finding on a changed line',
      setting: true,
      details: { ...baseDetails, qualityOnChangedLines: 'some' },
      expectCode: 1,
      expectReason: 'ci-red',
    },
    {
      name: 'refuses another failed check',
      setting: true,
      details: { ...baseDetails, failureClass: 'other' },
      expectCode: 1,
      expectReason: 'ci-red',
    },
    {
      name: 'is not ready while another check runs',
      setting: true,
      details: { ...baseDetails, failureClass: 'pending' },
      expectCode: 1,
      expectReason: 'ci-not-ready',
    },
    {
      name: 'is not ready when the gate is not shown to have passed',
      setting: true,
      details: { ...baseDetails, mustPassPassed: false },
      expectCode: 1,
      expectReason: 'ci-not-ready',
    },
    {
      name: 'is not ready when the details are for another commit',
      setting: true,
      details: { ...baseDetails, headSha: SHA('9') },
      expectCode: 1,
      expectReason: 'ci-not-ready',
    },
  ];

  it.each(cases)('reads a red quality check by the shared rule: %s', async (entry) => {
    const { runtime, detailRequests } = makeCarryRuntime({
      headSha: SHA('b'),
      ci: { headSha: SHA('b'), state: 'failed', reason: 'read' },
      attestAllowOldQualityFindings: entry.setting,
      omitAttestAllowOldQualityFindings: entry.omitSetting === true,
      details: entry.details,
      detailsRead: entry.detailsRead,
      mergePolicy: { outcome: 'unknown' },
    });
    const run = await runCarry(runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(run.code).toBe(entry.expectCode);
    expect(run.json).toEqual({ carry: entry.expectCode === 0, reason: entry.expectReason });
    expect(detailRequests).toEqual([
      { headSha: SHA('b'), pullRequestNumber: 7, attestation: { mustPass: ['gate'] } },
    ]);
  });

  it.each([false, undefined])('stays red when the details cannot be read and the setting is %s', async (setting) => {
    for (const detailsRead of [() => { throw new Error('boom'); }, () => ({ ...baseDetails, headSha: SHA('9') }), () => ({ ...baseDetails, failureClass: 'unknown' })]) {
      const { runtime } = makeCarryRuntime({
        headSha: SHA('b'),
        ci: { headSha: SHA('b'), state: 'failed', reason: 'read' },
        attestAllowOldQualityFindings: setting,
        detailsRead,
      });
      const run = await runCarry(runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
      expect(run.json).toEqual({ carry: false, reason: 'ci-red' });
    }
  });

  it('gives up a CI answer that does not come within the limit of all its reads, and leaves no timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const never = () => new Promise<never>(() => undefined);
      const { runtime } = makeCarryRuntime({
        headSha: SHA('b'),
        ci: { headSha: SHA('b'), state: 'failed', reason: 'read' },
        attestAllowOldQualityFindings: true,
        detailsRead: never,
      });
      const answers: string[] = [];
      const read = readFinalCi(runtime, 7, SHA('b'), types.isProxy).then((state) => answers.push(state));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(answers).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(answers).toEqual(['unknown']);
      expect(await readFinalCi(makeCarryRuntime({ headSha: SHA('b') }).runtime, 7, SHA('b'), types.isProxy)).toBe('passed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not ready when the details read throws or answers an object with a getter, and runs no getter', async () => {
    let getterCalls = 0;
    const hostile = {};
    Object.defineProperty(hostile, 'headSha', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return SHA('b');
      },
    });

    const throwing = makeCarryRuntime({
      headSha: SHA('b'),
      ci: { headSha: SHA('b'), state: 'failed', reason: 'read' },
      attestAllowOldQualityFindings: true,
      detailsRead: () => {
        throw new Error('boom');
      },
      mergePolicy: { outcome: 'unknown' },
    });
    const thrown = await runCarry(throwing.runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(thrown.code).toBe(1);
    expect(thrown.json).toEqual({ carry: false, reason: 'ci-not-ready' });
    expect(throwing.detailRequests).toEqual([
      { headSha: SHA('b'), pullRequestNumber: 7, attestation: { mustPass: ['gate'] } },
    ]);

    const hostileRuntime = makeCarryRuntime({
      headSha: SHA('b'),
      ci: { headSha: SHA('b'), state: 'failed', reason: 'read' },
      attestAllowOldQualityFindings: true,
      details: hostile,
      mergePolicy: { outcome: 'unknown' },
    });
    const hostileRun = await runCarry(hostileRuntime.runtime, SEAM_ARGS, seams(async () => cleanEvidence()));
    expect(hostileRun.code).toBe(1);
    expect(hostileRun.json).toEqual({ carry: false, reason: 'ci-not-ready' });
    expect(hostileRuntime.detailRequests).toEqual([
      { headSha: SHA('b'), pullRequestNumber: 7, attestation: { mustPass: ['gate'] } },
    ]);
    expect(getterCalls).toBe(0);
  });
});

describe('the git evidence of a bare mirror', () => {
  let root: string;
  let mirror: string;
  let lane: string;
  let mainTip: string;
  let head: string;
  let edited: string;

  /** Main and the lane each change another line of one file; the lane merges main, once cleanly and once by hand. */
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'carry-mirror-'));
    const work = join(root, 'work');
    mirror = join(root, 'mirror.git');
    mkdirSync(work);
    git(work, ['init', '-q', '-b', 'main']);
    commitFile(work, 'both.txt', 'a\nb\nc\nd\ne\nf\ng\n', 'base');
    git(work, ['checkout', '-q', '-b', 'lane']);
    lane = commitFile(work, 'both.txt', 'lane\nb\nc\nd\ne\nf\ng\n', 'lane');
    git(work, ['checkout', '-q', 'main']);
    mainTip = commitFile(work, 'both.txt', 'a\nb\nc\nd\ne\nf\nmain\n', 'main');
    git(work, ['checkout', '-q', 'lane']);
    git(work, ['merge', '-q', '--no-ff', '--no-edit', 'main']);
    head = git(work, ['rev-parse', 'HEAD']);
    git(work, ['checkout', '-q', '-b', 'edited', lane]);
    git(work, ['merge', '-q', '--no-ff', '--no-commit', 'main']);
    writeFileSync(join(work, 'extra.txt'), 'extra\n');
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', 'edited merge']);
    edited = git(work, ['rev-parse', 'HEAD']);
    git(work, ['checkout', '-q', 'main']);
    git(root, ['clone', '-q', '--mirror', work, mirror]);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const read = (newHeadSha: string) => readGitDirEvidence({ gitDir: mirror, reviewedHeadSha: lane, newHeadSha, baseBranch: 'main' });

  it('answers what plain git answers on an ordinary mirror', async () => {
    expect(await read(head)).toEqual({
      ok: true,
      newHeadParents: [lane, mainTip],
      newHeadTreeSha: git(mirror, ['rev-parse', `${head}^{tree}`]),
      prChangedPaths: ['both.txt'],
      secondParentOnBase: true,
      mainRangeBaseSha: git(mirror, ['merge-base', lane, mainTip]),
      automaticMergeTreeSha: git(mirror, ['merge-tree', '--write-tree', lane, mainTip]),
    });
    expect(await readGitDirReviewedHeadPaths(mirror, lane, 'main')).toEqual(['both.txt']);
  });

  it('reads the recorded commits when the mirror holds a replace ref', async () => {
    const recorded = await read(edited);
    expect(recorded).toMatchObject({ prChangedPaths: ['both.txt', 'extra.txt'] });
    git(mirror, ['replace', edited, head]);
    try {
      expect(git(mirror, ['rev-parse', `${edited}^{tree}`])).toBe(git(mirror, ['rev-parse', `${head}^{tree}`]));
      expect(await read(edited)).toEqual(recorded);
    } finally {
      git(mirror, ['replace', '-d', edited]);
    }
  });

  it('starts no merge driver of the mirror and gives no evidence and no carry', async () => {
    const marker = join(root, 'started');
    git(mirror, ['config', 'merge.mark.driver', `: > '${marker}'; true`]);
    git(mirror, ['config', 'merge.default', 'mark']);
    try {
      expect(await read(head)).toMatchObject({ newHeadParents: null, newHeadTreeSha: null, automaticMergeTreeSha: null });
      const io = captureIo();
      const code = await premergeCarryCommand(
        ['--pr', '7', '--reviewed-head', lane, '--git-dir', mirror], io, makeRuntime({ headSha: head }).runtime, OPTIONS,
      );
      expect([code, JSON.parse(io.out.join(''))]).toEqual([1, { carry: false, reason: 'unknown-evidence' }]);
      expect(existsSync(marker)).toBe(false);
      // Plain git does start it, so the missing marker above says something.
      git(mirror, ['merge-tree', '--write-tree', lane, mainTip]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      git(mirror, ['config', '--remove-section', 'merge.mark']);
      git(mirror, ['config', '--remove-section', 'merge']);
    }
  });
});
