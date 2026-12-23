// Adapter tests for FANOUT-6: the lane branch shapes and the clone-config check of prepareLaneWorktree

import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type {
  PrepareLaneWorktreeRequest,
  RemoveLaneWorktreeRequest,
} from '../../../application/ports/out/WorkspacePort.out-port.js';
import {
  WorkspaceAdapter,
  prepareLaneWorktreeRequestIsValid,
} from '../WorkspaceAdapter.adapter.js';

// --- Test fixtures ---

const CLONE = '/srv/fleet/clone';
const WORKTREE_ROOT = '/srv/fleet/worktrees';
const WORKTREE_0 = `${WORKTREE_ROOT}/wt0`; // candidate 0 (keeps fleet/<runId>)
const WORKTREE_1 = `${WORKTREE_ROOT}/wt1`; // candidate 1
const WORKTREE_2 = `${WORKTREE_ROOT}/wt2`; // candidate 2
const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const RUN_ID = `run-${ULID}`;
const BRANCH_MAIN = `fleet/${RUN_ID}`;
const BRANCH_C1 = `fleet/${RUN_ID}-c1`;
const BRANCH_C2 = `fleet/${RUN_ID}-c2`;
const BRANCH_C0 = `fleet/${RUN_ID}-c0`;
const BRANCH_C3 = `fleet/${RUN_ID}-c3`;
const HEAD = 'a'.repeat(40);

const RECORDED_HOST: AttemptRunnerRecord = {
  kind: 'opencode',
  remotePort: 4166,
  host: 'lane-host',
  hostName: 'lane-host',
  agent: 'ex',
  model: 'm',
  variant: null,
};

function makePrepareRequest(overrides: Partial<PrepareLaneWorktreeRequest> = {}): PrepareLaneWorktreeRequest {
  return {
    clonePath: CLONE,
    worktreePath: WORKTREE_0,
    branch: BRANCH_MAIN,
    baseCommit: HEAD,
    recordedHost: RECORDED_HOST,
    ...overrides,
  };
}

// --- Fake executor ---

type RunCall = { argv: readonly string[]; options?: CommandRunOptions };

type CannedEntry = Partial<CommandRunResult> | Array<Partial<CommandRunResult>>;

/**
 * Recording fake executor. Canned results are matched by the first marker
 * (insertion order) that is a substring of the joined argv; each marker
 * holds a queue, so repeated identical commands (two worktree lists, two
 * rev-parses) script differently per call. Unmatched or exhausted runs
 * default to exit 2, so an unscripted argv is never a silent pass.
 */
function fakeExecutor(canned: Record<string, CannedEntry> = {}): {
  executor: CommandExecutorPort;
  calls: RunCall[];
} {
  const queues: Array<[string, Array<Partial<CommandRunResult>>]> = Object.entries(canned).map(
    ([key, value]) => [key, Array.isArray(value) ? [...value] : [value]],
  );
  const calls: RunCall[] = [];
  return {
    calls,
    executor: {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        calls.push({ argv, options });
        const joined = argv.join(' ');
        const entry = queues.find(([marker]) => joined.includes(marker));
        const partial = entry !== undefined && entry[1].length > 0 ? entry[1].shift() : undefined;
        if (partial === undefined) {
          return { signal: null, stdout: '', stderr: '', exitCode: 2 };
        }
        return { signal: null, stdout: '', stderr: '', exitCode: 0, ...partial };
      },
    },
  };
}

const CONFIG_MARKER = 'config -z --local --includes --name-only --list';
const CAT_FILE_MARKER = 'cat-file -e';
// The argv of the one-path existence probe carries the script text, which
// contains `test -e`.
const PROBE_MARKER = 'test -e';

/** The canned results every `prepareLaneWorktree` happy path needs. */
function prepareCanned(extra: Record<string, CannedEntry> = {}): Record<string, CannedEntry> {
  return {
    // The branch is free; the base commit exists; the path is absent.
    'rev-parse --verify --quiet': { exitCode: 1 },
    [CAT_FILE_MARKER]: { exitCode: 0 },
    [CONFIG_MARKER]: { exitCode: 0 },
    [PROBE_MARKER]: { exitCode: 1 },
    'worktree add': { exitCode: 0 },
    ...extra,
  };
}

function adapterWith(executor: CommandExecutorPort): WorkspaceAdapter {
  return new WorkspaceAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
}

// --- Tests ---

describe('FANOUT-6: prepareLaneWorktree sibling candidate branches', () => {
  it('accepts fleet/<runId>-c1 and fleet/<runId>-c2 and refuses -c0, -c3, a second suffix and a non-run branch', async () => {
    // The plain run branch keeps working.
    const main = await adapterWith(fakeExecutor(prepareCanned()).executor).prepareLaneWorktree(
      makePrepareRequest({ branch: BRANCH_MAIN }),
    );
    expect(main.outcome).toBe('prepared');

    // -c1 and -c2 are accepted.
    for (const [branch, path] of [
      [BRANCH_C1, WORKTREE_1],
      [BRANCH_C2, WORKTREE_2],
    ] as const) {
      const { executor } = fakeExecutor(prepareCanned());
      const result = await adapterWith(executor).prepareLaneWorktree(
        makePrepareRequest({ branch, worktreePath: path }),
      );
      expect(result.outcome).toBe('prepared');
    }

    // -c0, -c3, a second suffix and a non-run branch are refused.
    for (const branch of [BRANCH_C0, BRANCH_C3, `${BRANCH_C1}-c1`, 'main']) {
      const { executor, calls } = fakeExecutor(prepareCanned());
      const result = await adapterWith(executor).prepareLaneWorktree(
        makePrepareRequest({ branch }),
      );
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
      expect(calls).toHaveLength(0);
    }
  });

  it('removeLaneWorktree still refuses the sibling branch form', async () => {
    const request: RemoveLaneWorktreeRequest = {
      clonePath: CLONE,
      worktreeRoot: WORKTREE_ROOT,
      worktreePath: WORKTREE_1,
      branch: BRANCH_C1,
      recordedHost: RECORDED_HOST,
    };
    const { executor, calls } = fakeExecutor();
    const result = await adapterWith(executor).removeLaneWorktree(request);
    expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request' });
    expect(calls).toHaveLength(0);
  });
});

describe('FANOUT-6: lane run branch shape (handover verification)', () => {
  it('the prepare pattern matches a full ULID run id and requires the run- prefix', () => {
    // The handover scratch verification, finished as assertions: the run id
    // is 'run-' plus a 26-character ULID (a leading 0-7 digit and 25 more
    // Crockford characters), so 'fleet/' + the full id is 6 + 4 + 26 = 36
    // characters and must be a valid prepare branch; the same id without
    // 'run-' must not.
    const ulid = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    expect(ulid).toHaveLength(26);
    expect(/^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(`run-${ulid}`)).toBe(true);
    expect(/^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(ulid)).toBe(false);
    const request = (branch: string): PrepareLaneWorktreeRequest => ({
      clonePath: CLONE,
      worktreePath: WORKTREE_0,
      branch,
      baseCommit: HEAD,
      recordedHost: RECORDED_HOST,
    });
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/run-${ulid}`))).toBe(true);
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/run-${ulid}-c1`))).toBe(true);
    expect(prepareLaneWorktreeRequestIsValid(request(`fleet/${ulid}`))).toBe(false);
  });
});

describe('FANOUT-6B: clone config list on the fan-out paths', () => {
  const CONFIG_OPTIONS = { timeoutMs: 60_000, maxBufferBytes: 1_048_576 };
  async function runPrepare(
    config: Partial<CommandRunResult>,
  ): Promise<{ result: unknown; calls: RunCall[] }> {
    const { executor, calls } = fakeExecutor(prepareCanned({ [CONFIG_MARKER]: config }));
    const result = await adapterWith(executor).prepareLaneWorktree(makePrepareRequest());
    return { result, calls };
  }

  function expectOneConfigCallNoMutation(calls: RunCall[]): void {
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv.join(' ')).toContain(CONFIG_MARKER);
    expect(calls[0]!.options).toEqual(CONFIG_OPTIONS);
    expect(calls.some((call) => isMutation(call.argv))).toBe(false);
  }

  function isMutation(argv: readonly string[]): boolean {
    return argv.includes('worktree') && argv.includes('add');
  }

  const seventeenNames = [
    'core.fsmonitor',
    'core.hooksPath',
    'core.sshCommand',
    'core.pager',
    'core.editor',
    'core.askpass',
    'core.gitproxy',
    'core.alternateRefsCommand',
    'credential.helper',
    'diff.external',
    'gpg.program',
    'sequence.editor',
    'include.path',
    'filter.lfs.clean',
    'filter.lfs.smudge',
    'filter.lfs.process',
    'http.proxy',
  ];

  it('failing clone config list fails closed before worktree add', async () => {
    const failures: Array<Partial<CommandRunResult>> = [
      { exitCode: 1 },
      { exitCode: 2 },
      { exitCode: 128 },
      { exitCode: null, signal: 'SIGTERM', errorCode: 'timeout', error: 'timed out' },
      { exitCode: null, signal: 'SIGKILL' },
      { exitCode: 0, error: '' },
    ];
    for (const failure of failures) {
      const prepared = await runPrepare(failure);
      expect(prepared.result).toEqual({ outcome: 'unknown' });
      expectOneConfigCallNoMutation(prepared.calls);
    }
  });

  it('untrusted clone config keys and an overrun are refused before worktree add', async () => {
    const check = async (
      config: Partial<CommandRunResult>,
      expectedPrepare: (result: unknown) => void,
    ): Promise<void> => {
      const prepared = await runPrepare(config);
      expectedPrepare(prepared.result);
      expectOneConfigCallNoMutation(prepared.calls);
    };

    await check(
      { exitCode: 0, stdout: ['filter.lfs.clean', 'credential.helper', 'core.fsmonitor', 'core.sshCommand', 'core.hooksPath'].join('\0') },
      (result) =>
        expect(result).toEqual({
          outcome: 'refused',
          reason: 'clone-config-untrusted',
          keys: ['filter.<sub>.clean', 'credential.helper', 'core.fsmonitor', 'core.sshcommand', 'core.hookspath'],
        }),
    );

    await check({ exitCode: 0, stdout: seventeenNames.join('\0') }, (result) => {
      const refusal = result as { outcome: string; reason: string; keys: string[] };
      expect(refusal.outcome).toBe('refused');
      expect(refusal.reason).toBe('clone-config-untrusted');
      expect(refusal.keys).toHaveLength(16);
      expect(refusal.keys).toContain('core.fsmonitor');
      expect(refusal.keys).toContain('filter.<sub>.process');
      expect(refusal.keys).not.toContain('http.proxy');
    });

    await check({ exitCode: 0, stdout: '__proto__\0constructor.prototype\0core.fsmonitor' }, (result) =>
      expect(result).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted', keys: ['core.fsmonitor'] }),
    );

    await check(
      { exitCode: null, errorCode: 'max-buffer', error: 'overrun', stdout: 'user.name' },
      (result) =>
        expect(result).toEqual({ outcome: 'refused', reason: 'clone-config-untrusted', keys: ['unknown'] }),
    );
  });

  it('a non-matching clone config list still reaches the mutation command', async () => {
    const stdouts = ['core.bare\0user.name\0remote.origin.url', '\0\0', '__proto__\0constructor.prototype'];
    for (const stdout of stdouts) {
      const config = { exitCode: 0, stdout };

      const prepared = await runPrepare(config);
      expect(prepared.result).toEqual({ outcome: 'prepared' });
      expect(prepared.calls.some((call) => call.argv.includes('worktree') && call.argv.includes('add'))).toBe(true);
    }
  });

  it('a hostile clone config result fails closed without a mutation command', async () => {
    const throwing = (name: 'errorCode' | 'stdout'): CommandRunResult => {
      const base: Record<string, unknown> = { signal: null, stderr: '', exitCode: 0 };
      if (name === 'errorCode') {
        base.stdout = '';
      }
      Object.defineProperty(base, name, {
        enumerable: true,
        get(): never {
          throw new Error('never read');
        },
      });
      return base as unknown as CommandRunResult;
    };
    const plain = (stdout: unknown): CommandRunResult =>
      ({ signal: null, stderr: '', exitCode: 0, stdout }) as unknown as CommandRunResult;

    const hostile: Array<() => Promise<CommandRunResult>> = [
      () => Promise.reject(new Error('executor failed')),
      () => Promise.resolve(throwing('errorCode')),
      () => Promise.resolve(throwing('stdout')),
      () => Promise.resolve(plain(null)),
      () => Promise.resolve(plain(1)),
      () => Promise.resolve(plain(['core.fsmonitor'])),
    ];

    for (const respond of hostile) {
      const calls: RunCall[] = [];
      const executor: CommandExecutorPort = {
        run: (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
          calls.push({ argv, options });
          return argv.join(' ').includes(CONFIG_MARKER)
            ? respond()
            : Promise.resolve({ signal: null, stdout: '', stderr: '', exitCode: 0 });
        },
      };
      const result = await adapterWith(executor).prepareLaneWorktree(makePrepareRequest());
      expect(result).toEqual({ outcome: 'unknown' });
      expect(calls.length).toBeLessThanOrEqual(1);
      expect(calls.some((call) => isMutation(call.argv))).toBe(false);
    }
  });
});
