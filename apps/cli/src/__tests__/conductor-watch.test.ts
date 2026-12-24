import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import {
  WatchLaneRunUseCase,
  type WatchLaneRunPort,
  type WatchLaneRunRequest,
  type WatchLaneRunResult,
} from '@fleet/work-execution';
import { describe, expect, it } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const RUN_ID = 'run-01ARZ3NDEKTSV4RRFFQ69G5FAV';

const ok = (lines: readonly string[], nextCursor: number, eof: boolean): WatchLaneRunResult => ({
  outcome: 'ok',
  exitCode: 0,
  lines,
  nextCursor,
  eof,
  redactedCount: 0,
});

/** A port that answers from a script (the last entry repeats) and records each request. */
function scripted(...results: WatchLaneRunResult[]) {
  const requests: WatchLaneRunRequest[] = [];
  const port: WatchLaneRunPort = {
    watchLaneRun: async (request) => {
      requests.push(request);
      return results[Math.min(requests.length, results.length) - 1]!;
    },
  };
  return { port, requests };
}

async function watch(argv: readonly string[], options: ConductorCliOptions, runtime = {} as FleetCliRuntime) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) } as unknown as CliIo;
  const code = await conductorCommand(['watch', ...argv], io, runtime, options);
  return { code, out: out.join(''), err: err.join('') };
}

const noSleep = async (): Promise<void> => undefined;

describe('conductor watch', () => {
  it('conductor watch <runId> --once prints sanitized stream lines and exits 0', async () => {
    const { port, requests } = scripted(ok(['\u001b[31mred\u001b[0m', 'a\u0007b\u007fc\u009bd\u001b]0;t\u0007'], 10, false));

    const result = await watch([RUN_ID, '--once'], { watch: port });

    expect(result.code).toBe(0);
    const controls = [...result.out].filter((char) => {
      const code = char.codePointAt(0)!;
      return char !== '\n' && (code < 0x20 || (code >= 0x7f && code <= 0x9f));
    });
    expect(controls).toEqual([]);
    expect(result.out.split('\n')).toHaveLength(3);
    expect(result.out).toContain('red');
    expect(result.err).toBe('');
    expect(requests).toEqual([{ runId: RUN_ID }]);
  });

  it('conductor watch <runId> polls incrementally by cursor and exits 0 when run ends at eof', async () => {
    const { port, requests } = scripted(ok(['one'], 4, false), ok(['two'], 8, true), ok([], 8, true));
    const sleeps: number[] = [];
    let checks = 0;

    const result = await watch([RUN_ID, '--cursor', '0', '--poll-ms=50'], {
      watch: port,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      isRunEnded: async () => ++checks > 1,
    });

    expect(result.code).toBe(0);
    expect(result.out).toBe('one\ntwo\n');
    expect(requests.map((request) => request.cursor)).toEqual([0, 4, 8, 8]);
    expect(sleeps).toEqual([501, 501, 501]);
  });

  it('reads only the watched run journal on each idle poll, and ends when that run is terminal', async () => {
    const idlePolls = 20;
    const { port, requests } = scripted(ok([], 0, true));
    const reads: string[] = [];
    const counted = (name: string, value: (id: unknown) => unknown) => async (id: unknown) => {
      reads.push(`${name} ${String(id)}`);
      return value(id);
    };
    const journalOf = (state: string) => [{ kind: 'conduct', runId: RUN_ID, state }];
    const runtime = {
      conductor: {
        watchLaneRun: port,
        inspectLaneRuns: { inspectLaneRuns: counted('inspect', () => ({ outcome: 'listed', runs: [] })) },
        laneRunJournal: {
          listForRun: counted('listForRun', () => journalOf(reads.length > idlePolls ? 'merged' : 'coding')),
          listForRuns: counted('listForRuns', () => new Map()),
          listAll: counted('listAll', () => []),
        },
      },
    } as unknown as FleetCliRuntime;
    const controller = new AbortController();
    let sleeps = 0;

    const result = await watch(
      [RUN_ID],
      {
        stopSignal: controller.signal,
        sleep: async () => {
          if (++sleeps > idlePolls * 2) controller.abort();
        },
      },
      runtime,
    );

    expect(result.code).toBe(0);
    expect(reads).toEqual(Array.from({ length: idlePolls + 1 }, () => `listForRun ${RUN_ID}`));
    expect(requests).toHaveLength(idlePolls + 2);
  });

  it('prints the lines written between the last read and the end of the run', async () => {
    const { port } = scripted(ok([], 0, true), ok(['late'], 5, true));

    const result = await watch([RUN_ID], { watch: port, sleep: noSleep, isRunEnded: async () => true });

    expect(result).toEqual({ code: 0, out: 'late\n', err: '' });
  });

  it('exits when an ended run leaves a last line without a line feed, and says it was not shown', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-'));
    try {
      mkdirSync(join(stateDir, 'watch-logs'));
      writeFileSync(join(stateDir, 'watch-logs', `${RUN_ID}.log`), 'done\nunfinished');
      const controller = new AbortController();
      let sleeps = 0;

      const result = await watch(
        [RUN_ID],
        {
          stopSignal: controller.signal,
          sleep: async () => {
            if (++sleeps > 5) controller.abort();
          },
          isRunEnded: async () => true,
        },
        createFleetCliRuntime({ stateDir, env: {} }),
      );

      expect(result).toEqual({ code: 0, out: 'done\n', err: 'conductor watch: unfinished last line not shown\n' });
      expect(sleeps).toBeLessThan(5);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('keeps following with a short poll interval without exhausting the call budget', async () => {
    let clock = 0;
    let checks = 0;
    const port = new WatchLaneRunUseCase({
      streamTail: { tailLaneStream: async () => ({ outcome: 'ok', lines: [], nextCursor: 0, eof: true }) },
      isProxy: types.isProxy,
      nowMs: () => clock,
    });

    const result = await watch([RUN_ID, '--poll-ms', '50'], {
      watch: port,
      sleep: async (ms) => {
        clock += ms;
      },
      isRunEnded: async () => ++checks > 300,
    });

    expect(result).toEqual({ code: 0, out: '', err: '' });
  });

  it('escapes DEL and C1 control characters in --json documents', async () => {
    const first = ok(['a\u007fb\u009bc\u0085'], 9, false);

    const result = await watch([RUN_ID, '--json', '--once'], { watch: scripted(first).port });

    const raw = [...result.out.trimEnd()].filter((char) => {
      const code = char.codePointAt(0)!;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });
    expect(raw).toEqual([]);
    expect(JSON.parse(result.out)).toEqual(first);
  });

  it('conductor watch <runId> exits 0 cleanly on stopSignal interrupt', async () => {
    const controller = new AbortController();
    const { port, requests } = scripted(ok([], 0, false));
    const listeners = process.listenerCount('SIGINT');

    const result = await watch([RUN_ID], {
      watch: port,
      stopSignal: controller.signal,
      sleep: async () => controller.abort(),
    });

    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(process.listenerCount('SIGINT')).toBe(listeners);
  });

  it('stops on a process signal and removes its listeners', async () => {
    const { port } = scripted(ok([], 0, false));
    const counts = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
    const before = counts();

    const result = await watch([RUN_ID], {
      watch: port,
      sleep: async () => {
        process.emit('SIGTERM');
      },
    });

    expect(result.code).toBe(0);
    expect(counts()).toEqual(before);
  });

  it('conductor watch <runId> --json emits WatchLaneRunResult JSON documents', async () => {
    const first = ok(['one'], 4, false);
    const { port } = scripted(first);

    const result = await watch([RUN_ID, '--json', '--once'], { watch: port });

    expect(result.code).toBe(0);
    expect(result.out).toBe(`${JSON.stringify(first)}\n`);

    const missing = await watch([RUN_ID, '--json'], { watch: scripted({ outcome: 'not-found', exitCode: 1 }).port });
    expect(missing.code).toBe(1);
    expect(missing.out).toBe('{"outcome":"not-found","exitCode":1}\n');
  });

  it('conductor watch rejects missing runId, extra positionals, invalid flags, invalid --cursor, and invalid --poll-ms with exit 2', async () => {
    const { port, requests } = scripted(ok([], 0, true));
    const cases: readonly (readonly string[])[] = [
      [],
      [RUN_ID, 'extra'],
      [RUN_ID, '--zz-unknown'],
      [RUN_ID, '--once', '--once'],
      [RUN_ID, '--json', '--json'],
      [RUN_ID, '--cursor', '1', '--cursor=2'],
      [RUN_ID, '--cursor'],
      [RUN_ID, '--cursor', '-1'],
      [RUN_ID, '--cursor=1.5'],
      [RUN_ID, '--cursor=x'],
      [RUN_ID, '--cursor=9999999999999999'],
      [RUN_ID, '--poll-ms'],
      [RUN_ID, '--poll-ms=49'],
      [RUN_ID, '--poll-ms=60001'],
      [RUN_ID, '--poll-ms=100.5'],
    ];

    for (const argv of cases) {
      const result = await watch(argv, { watch: port });
      expect({ argv, code: result.code, out: result.out }).toEqual({ argv, code: 2, out: '' });
      expect(result.err).toContain('conductor watch <runId>');
      expect(result.err).not.toContain('zz-unknown');
    }
    expect(requests).toEqual([]);
  });

  it('prints its own usage for --help without reading the stream', async () => {
    const { port, requests } = scripted(ok([], 0, true));

    const result = await watch(['--help'], { watch: port });

    expect(result.code).toBe(0);
    expect(result.out).toContain('conductor watch <runId>');
    expect(requests).toEqual([]);
  });

  it('conductor watch maps refused, not-found, cursor-expired, unavailable, budget-exhausted, unconfigured, and thrown port errors to exit 1', async () => {
    const answers: readonly (readonly [unknown, string])[] = [
      [{ outcome: 'refused', exitCode: 1, reasonCode: 'invalid-cursor' }, 'refused invalid-cursor'],
      [{ outcome: 'not-found', exitCode: 1 }, 'not-found'],
      [{ outcome: 'cursor-expired', exitCode: 1, earliestCursor: 7 }, 'cursor-expired earliestCursor=7'],
      [{ outcome: 'unavailable', exitCode: 1, reason: 'timeout' }, 'unavailable timeout'],
      [{ outcome: 'budget-exhausted', exitCode: 1 }, 'budget-exhausted'],
      [{ outcome: 'zz-new' }, 'unavailable unreadable'],
    ];
    for (const [answer, line] of answers) {
      const result = await watch([RUN_ID], { watch: scripted(answer as WatchLaneRunResult).port });
      expect(result).toEqual({ code: 1, out: '', err: `conductor watch: ${line}\n` });
    }

    const thrown = await watch([RUN_ID], {
      watch: { watchLaneRun: () => Promise.reject(new Error('/secret/path')) },
    });
    expect(thrown).toEqual({ code: 1, out: '', err: 'conductor watch: unavailable unreadable\n' });

    const unwired = await watch([RUN_ID], {});
    expect(unwired).toEqual({ code: 1, out: '', err: 'conductor watch: unavailable unreadable\n' });
    const badId = await watch(['not-a-run'], {});
    expect(badId).toEqual({ code: 1, out: '', err: 'conductor watch: refused invalid-run-id\n' });
  });

  it('refuses through the composed port without a state directory, never an empty ok', async () => {
    const { conductor } = createFleetCliRuntime({ env: {} });

    await expect(conductor.watchLaneRun.watchLaneRun({ runId: RUN_ID })).resolves.toEqual({
      outcome: 'unavailable',
      exitCode: 1,
      reason: 'unreadable',
    });
    await expect(conductor.watchLaneRun.watchLaneRun({ runId: 'nope' })).resolves.toEqual({
      outcome: 'refused',
      exitCode: 1,
      reasonCode: 'invalid-run-id',
    });
  });

  it('reads the stream log under the state directory and writes nothing', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-watch-'));
    try {
      const runtime = createFleetCliRuntime({ stateDir, env: {} });
      const before = readdirSync(stateDir).sort();
      const missing = await watch([RUN_ID, '--once'], {}, runtime);
      expect(missing).toEqual({ code: 1, out: '', err: 'conductor watch: not-found\n' });
      expect(readdirSync(stateDir).sort()).toEqual(before);

      mkdirSync(join(stateDir, 'watch-logs'));
      writeFileSync(join(stateDir, 'watch-logs', `${RUN_ID}.log`), 'hello\n');
      const found = await watch([RUN_ID, '--once'], {}, runtime);
      expect(found).toEqual({ code: 0, out: 'hello\n', err: '' });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
