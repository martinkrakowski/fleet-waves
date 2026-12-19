import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  AttemptRecord,
  LaneRunRecord,
  WatchLaneRunPort,
  WatchLaneRunRequest,
  WatchLaneRunResult,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { watchCommand } from '../conductor-watch.js';
import type { CliIo } from '../index.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';

function cliIo(): {
  readonly io: CliIo;
  readonly out: string[];
  readonly err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
    out,
    err,
  };
}

function runtimeWithoutConductor(): FleetCliRuntime {
  return { conductor: {} } as unknown as FleetCliRuntime;
}

describe('conductor watch', () => {
  it('conductor watch <runId> --once prints sanitized stream lines and exits 0', async () => {
    const requests: WatchLaneRunRequest[] = [];
    const watch: WatchLaneRunPort = {
      watchLaneRun: async (request) => {
        requests.push(request);
        return {
          outcome: 'ok',
          exitCode: 0,
          lines: [
            '\x1b[31mred\x1b[0m',
            'bell\x07',
            'c1\x9b',
            '\x1b]0;title\x07text',
          ],
          nextCursor: 12,
          eof: false,
          redactedCount: 0,
        };
      },
    };
    const { io, out, err } = cliIo();

    const code = await watchCommand(
      [RUN_ID, '--once'],
      io,
      runtimeWithoutConductor(),
      { watch },
    );

    expect(code).toBe(0);
    expect(out.join('')).toBe('red\nbell\nc1\ntext\n');
    expect(err).toEqual([]);
    expect(requests).toEqual([{ runId: RUN_ID }]);
  });

  it('conductor watch <runId> polls incrementally by cursor and exits 0 when run ends at eof', async () => {
    const requests: WatchLaneRunRequest[] = [];
    let call = 0;
    const watch: WatchLaneRunPort = {
      watchLaneRun: async (request) => {
        requests.push(request);
        call += 1;
        if (call === 1) {
          return {
            outcome: 'ok',
            exitCode: 0,
            lines: ['one'],
            nextCursor: 3,
            eof: false,
            redactedCount: 0,
          };
        }
        return {
          outcome: 'ok',
          exitCode: 0,
          lines: ['two'],
          nextCursor: 6,
          eof: true,
          redactedCount: 0,
        };
      },
    };
    const { io, out, err } = cliIo();
    const endedRunIds: string[] = [];

    const code = await watchCommand([RUN_ID], io, runtimeWithoutConductor(), {
      watch,
      isRunEnded: async (runId) => {
        endedRunIds.push(runId);
        return true;
      },
      sleep: async () => undefined,
    });

    expect(code).toBe(0);
    expect(out.join('')).toBe('one\ntwo\n');
    expect(err).toEqual([]);
    expect(requests).toEqual([{ runId: RUN_ID }, { runId: RUN_ID, cursor: 3 }]);
    expect(endedRunIds).toEqual([RUN_ID]);
  });

  it('conductor watch <runId> exits 0 cleanly on stopSignal interrupt', async () => {
    const stop = new AbortController();
    let calls = 0;
    const watch: WatchLaneRunPort = {
      watchLaneRun: async () => {
        calls += 1;
        return {
          outcome: 'ok',
          exitCode: 0,
          lines: ['waiting'],
          nextCursor: 7,
          eof: false,
          redactedCount: 0,
        };
      },
    };
    const { io, out, err } = cliIo();

    const code = await watchCommand([RUN_ID], io, runtimeWithoutConductor(), {
      watch,
      stopSignal: stop.signal,
      sleep: async (_ms, signal) => {
        expect(signal.aborted).toBe(false);
        stop.abort();
        expect(signal.aborted).toBe(true);
      },
    });

    expect(code).toBe(0);
    expect(calls).toBe(1);
    expect(out.join('')).toBe('waiting\n');
    expect(err).toEqual([]);
  });

  it('conductor watch <runId> --json emits WatchLaneRunResult JSON documents', async () => {
    const watch: WatchLaneRunPort = {
      watchLaneRun: async () => ({
        outcome: 'ok',
        exitCode: 0,
        lines: ['first'],
        nextCursor: 5,
        eof: true,
        redactedCount: 1,
      }),
    };
    const { io, out, err } = cliIo();

    const code = await watchCommand(
      [RUN_ID, '--json', '--once'],
      io,
      runtimeWithoutConductor(),
      { watch },
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(''))).toEqual({
      outcome: 'ok',
      exitCode: 0,
      lines: ['first'],
      nextCursor: 5,
      eof: true,
      redactedCount: 1,
    });
  });

  it('conductor watch rejects missing runId, extra positionals, invalid flags, invalid --cursor, and invalid --poll-ms with exit 2', async () => {
    const invalidArguments: readonly (readonly string[])[] = [
      [],
      [RUN_ID, 'extra'],
      [RUN_ID, '--unknown-secret'],
      [RUN_ID, '--once', '--once'],
      [RUN_ID, '--cursor', '-1'],
      [RUN_ID, '--cursor', '1.5'],
      [RUN_ID, '--cursor', '9007199254740992'],
      [RUN_ID, '--cursor'],
      [RUN_ID, '--cursor=01'],
      [RUN_ID, '--poll-ms', '49'],
      [RUN_ID, '--poll-ms', '60001'],
      [RUN_ID, '--poll-ms', '1.5'],
      [RUN_ID, '--poll-ms'],
    ];
    let portCalls = 0;
    const watch: WatchLaneRunPort = {
      watchLaneRun: async () => {
        portCalls += 1;
        return { outcome: 'not-found', exitCode: 1 };
      },
    };

    for (const argv of invalidArguments) {
      const { io, out, err } = cliIo();
      const code = await watchCommand(argv, io, runtimeWithoutConductor(), {
        watch,
      });
      expect(code, argv.join(' ')).toBe(2);
      expect(err.join(''), argv.join(' ')).toContain('conductor watch: usage');
      expect(err.join(''), argv.join(' ')).not.toContain('--unknown-secret');
      expect(out, argv.join(' ')).toEqual([]);
    }
    expect(portCalls).toBe(0);
  });

  it('conductor watch reads the detached runner log produced for a dispatched run', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'fleet-conductor-watch-'));
    try {
      const stateDir = join(root, 'state');
      const worktreePath = join(root, 'worktree');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.mkdir(join(worktreePath, '.lane'), { recursive: true });

      const attempt: AttemptRecord = {
        id: 'attempt-watch-1',
        workOrderId: 'work-order-watch-1',
        kind: 'initial',
        fixNumber: 0,
        priorAttemptId: null,
        worktreePath,
        baseCommit: 'a'.repeat(40),
        state: 'running',
        outcome: null,
        briefDigest: null,
        briefPackagePath: null,
        sessionId: 'ses_watch_1',
        completionReceipt: null,
        artifacts: null,
        runner: {
          kind: 'opencode',
          remotePort: 4096,
          host: null,
          hostName: null,
          agent: null,
          model: null,
          variant: null,
        },
        createdAtIso: '2026-12-19T00:00:00.000Z',
        updatedAtIso: '2026-12-19T00:00:00.000Z',
      };
      const run: LaneRunRecord = {
        version: 1,
        runId: RUN_ID,
        workOrderId: attempt.workOrderId,
        tier: 2,
        seatPlanRef: 'a'.repeat(64),
        cursors: { 'first-pass': 0, fix: null, review: null },
        round: 0,
        attemptIds: [attempt.id],
        prNumber: null,
        parked: null,
        parkCount: 0,
        lease: null,
        revision: 1,
        runPolicyRevision: 'policy-watch-1',
        schemaVersion: 1,
      };

      const runtime = createFleetCliRuntime({ stateDir });
      await runtime.execution.attemptRepository.saveAttempt(attempt);
      await runtime.conductor.laneRunRepository.create(run);
      await fs.writeFile(
        join(worktreePath, '.lane', 'ocm-run.ses_watch_1.log'),
        'first line\nsecond line\n',
        'utf8',
      );

      const { io, out, err } = cliIo();
      const code = await watchCommand([RUN_ID, '--once'], io, runtime, {});

      expect(code).toBe(0);
      expect(out.join('')).toBe('first line\nsecond line\n');
      expect(err).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('conductor watch maps refused, not-found, cursor-expired, unavailable, budget-exhausted, unconfigured, and thrown port errors to exit 1', async () => {
    const closedResults: readonly WatchLaneRunResult[] = [
      { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-run-id' },
      { outcome: 'not-found', exitCode: 1 },
      { outcome: 'cursor-expired', exitCode: 1, earliestCursor: 4 },
      { outcome: 'unavailable', exitCode: 1, reason: 'unreadable' },
      { outcome: 'unavailable', exitCode: 1, reason: 'transport-error' },
      { outcome: 'unavailable', exitCode: 1, reason: 'timeout' },
      { outcome: 'budget-exhausted', exitCode: 1 },
    ];

    for (const result of closedResults) {
      const { io, out, err } = cliIo();
      const watch: WatchLaneRunPort = { watchLaneRun: async () => result };
      const code = await watchCommand(
        [RUN_ID, '--once'],
        io,
        runtimeWithoutConductor(),
        { watch },
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('')).toContain(result.outcome);
    }

    {
      const { io, out, err } = cliIo();
      const watch = {
        watchLaneRun: async () => ({ outcome: 'mystery', exitCode: 0 }),
      } as unknown as WatchLaneRunPort;
      const code = await watchCommand(
        [RUN_ID, '--once'],
        io,
        runtimeWithoutConductor(),
        { watch },
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('')).toContain('unavailable');
      expect(err.join('')).toContain('unreadable');
      expect(err.join('')).not.toContain('mystery');
    }

    {
      const { io, out, err } = cliIo();
      const watch: WatchLaneRunPort = {
        watchLaneRun: async () => {
          throw new Error('/private/raw/path must never be shown');
        },
      };
      const code = await watchCommand(
        [RUN_ID, '--once'],
        io,
        runtimeWithoutConductor(),
        { watch },
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('')).toContain('unavailable');
      expect(err.join('')).toContain('unreadable');
      expect(err.join('')).not.toContain('/private/raw/path');
    }

    {
      const { io, out, err } = cliIo();
      const code = await watchCommand(
        [RUN_ID, '--once'],
        io,
        runtimeWithoutConductor(),
        {},
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('')).toContain('unavailable');
      expect(err.join('')).toContain('unreadable');
    }

    {
      const { io, out, err } = cliIo();
      const code = await watchCommand(
        ['not-a-run-id', '--once'],
        io,
        runtimeWithoutConductor(),
        {},
      );
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('')).toContain('invalid-run-id');
    }
  });
});
