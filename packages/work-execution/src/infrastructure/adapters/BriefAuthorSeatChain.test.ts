import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type {
  BriefAuthorSessionRequest,
  BriefAuthorSessionResult,
} from '../../application/ports/out/BriefAuthoringPort.out-port.js';
import type { CommandExecutorPort, CommandRunResult } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { BriefAuthoringAdapter } from './BriefAuthoringAdapter.adapter.js';
import {
  BriefAuthorSeatChain,
  DEFAULT_BRIEF_AUTHOR_MAX_CONCURRENT,
  MAX_BRIEF_AUTHOR_MAX_CONCURRENT,
  type BriefAuthorSeatSpec,
} from './BriefAuthorSeatChain.js';

type SessionRequest = Omit<BriefAuthorSessionRequest, 'model' | 'variant' | 'agent'>;

const REQUEST: SessionRequest = {
  sessionKey: 'brief-author/wo-1/lane-1@0123456789ab',
  workOrderId: 'wo-1',
  laneId: 'lane-1',
  baseCommit: '0123456789abcdef0123456789abcdef01234567',
  checkoutPath: '/tmp/checkout',
  briefsDir: '/tmp/briefs',
  prompt: 'write the brief',
};

type SessionAnswer = (request: BriefAuthorSessionRequest) => Promise<BriefAuthorSessionResult>;

function seat(
  seatId: string,
  answer: SessionAnswer,
  extra: Partial<BriefAuthorSeatSpec> = {},
): BriefAuthorSeatSpec {
  return {
    seatId,
    model: `model-${seatId}`,
    ...extra,
    port: { authorBriefSession: answer },
  };
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
};

describe('BriefAuthorSeatChain', () => {
  it('falls back to the next seat on empty answer, seat-unavailable, or throw and stops on checkout errors', async () => {
    const calls: string[] = [];
    const answer = (seatId: string, result: BriefAuthorSessionResult): SessionAnswer =>
      async () => {
        calls.push(seatId);
        return result;
      };
    const chain = new BriefAuthorSeatChain({
      seats: [
        seat('empty', answer('empty', { outcome: 'answered', answer: '   ' })),
        seat('unavailable', answer('unavailable', { outcome: 'unavailable', reason: 'session-failed' })),
        seat('thrower', async () => {
          calls.push('thrower');
          throw new Error('seat crashed');
        }),
        seat('valid', answer('valid', { outcome: 'answered', answer: '  final brief  ' }), {
          variant: 'low',
          agent: 'lane',
        }),
      ],
    });

    const result = await chain.author(REQUEST);
    expect(result).toEqual({
      outcome: 'answered',
      seatId: 'valid',
      answer: '  final brief  ',
      attempts: [
        { seatId: 'empty', outcome: 'unavailable', reason: 'session-empty' },
        { seatId: 'unavailable', outcome: 'unavailable', reason: 'session-failed' },
        { seatId: 'thrower', outcome: 'unavailable', reason: 'session-failed' },
        { seatId: 'valid', outcome: 'answered', reason: null },
      ],
    });
    expect(calls).toEqual(['empty', 'unavailable', 'thrower', 'valid']);

    for (const reason of ['checkout-unavailable', 'checkout-not-pinned', 'session-output-too-large'] as const) {
      const later = vi.fn(async (): Promise<BriefAuthorSessionResult> =>
        ({ outcome: 'answered', answer: 'later seat' }));
      const stopping = new BriefAuthorSeatChain({
        seats: [
          seat('stopper', async () => ({ outcome: 'unavailable', reason })),
          seat('later', later),
        ],
      });
      expect(await stopping.author(REQUEST)).toEqual({
        outcome: 'unavailable',
        reason,
        attempts: [{ seatId: 'stopper', outcome: 'unavailable', reason }],
      });
      expect(later).not.toHaveBeenCalled();
    }
  });

  it('caps concurrent brief-author sessions at maxConcurrent and releases slots on failure', async () => {
    let active = 0;
    let peak = 0;
    const starts: string[] = [];
    const gates = new Map<string, { resolve: (value: BriefAuthorSessionResult) => void; reject: (error: Error) => void }>();
    const chain = new BriefAuthorSeatChain({
      maxConcurrent: 2,
      seats: [
        seat('only', async (request) => {
          active += 1;
          peak = Math.max(peak, active);
          starts.push(request.prompt);
          try {
            return await new Promise<BriefAuthorSessionResult>((resolve, reject) => {
              gates.set(request.prompt, { resolve, reject });
            });
          } finally {
            active -= 1;
          }
        }),
      ],
    });
    const run = (prompt: string): Promise<unknown> => chain.author({ ...REQUEST, prompt });

    const first = run('one');
    const second = run('two');
    const third = run('three');
    const fourth = run('four');
    await flush();
    expect(starts).toEqual(['one', 'two']);
    expect(peak).toBe(2);
    expect(active).toBe(2);

    gates.get('one')?.resolve({ outcome: 'answered', answer: 'answer one' });
    expect(await first).toMatchObject({ outcome: 'answered', answer: 'answer one' });
    await flush();
    expect(starts).toEqual(['one', 'two', 'three']);
    expect(peak).toBe(2);

    gates.get('two')?.reject(new Error('seat failed'));
    expect(await second).toEqual({
      outcome: 'unavailable',
      reason: 'session-failed',
      attempts: [{ seatId: 'only', outcome: 'unavailable', reason: 'session-failed' }],
    });
    await flush();
    expect(starts).toEqual(['one', 'two', 'three', 'four']);
    expect(peak).toBeLessThanOrEqual(2);
    expect(active).toBe(2);

    gates.get('three')?.resolve({ outcome: 'answered', answer: 'answer three' });
    gates.get('four')?.resolve({ outcome: 'answered', answer: 'answer four' });
    await expect(third).resolves.toMatchObject({ outcome: 'answered', answer: 'answer three' });
    await expect(fourth).resolves.toMatchObject({ outcome: 'answered', answer: 'answer four' });
    expect(active).toBe(0);
    expect(peak).toBe(2);
  });

  it('tries the next seat when a port has no session method or gives an unknown outcome', async () => {
    const noMethod: BriefAuthorSeatSpec = {
      seatId: 'no-method',
      model: 'model-none',
      port: {},
    };
    const unknownOutcome: SessionAnswer = async () =>
      ({ outcome: 'mystery', answer: 'ignored' }) as unknown as BriefAuthorSessionResult;
    const nonTextAnswer: SessionAnswer = async () =>
      ({ outcome: 'answered', answer: 42 }) as unknown as BriefAuthorSessionResult;
    const unknownReason: SessionAnswer = async () =>
      ({ outcome: 'unavailable', reason: 'not-a-known-reason' }) as unknown as BriefAuthorSessionResult;
    const chain = new BriefAuthorSeatChain({
      seats: [
        noMethod,
        seat('unknown-outcome', unknownOutcome),
        seat('non-text', nonTextAnswer),
        seat('unknown-reason', unknownReason),
        seat('valid', async () => ({ outcome: 'answered', answer: 'usable' })),
      ],
    });

    expect(await chain.author(REQUEST)).toEqual({
      outcome: 'answered',
      seatId: 'valid',
      answer: 'usable',
      attempts: [
        { seatId: 'no-method', outcome: 'unavailable', reason: 'session-not-supported' },
        { seatId: 'unknown-outcome', outcome: 'unavailable', reason: 'session-failed' },
        { seatId: 'non-text', outcome: 'unavailable', reason: 'session-failed' },
        { seatId: 'unknown-reason', outcome: 'unavailable', reason: 'session-failed' },
        { seatId: 'valid', outcome: 'answered', reason: null },
      ],
    });
  });

  it('returns seat-command-not-configured with no seats and forwards model, variant and agent per seat', async () => {
    const empty = new BriefAuthorSeatChain({ seats: [] });
    expect(await empty.author(REQUEST)).toEqual({
      outcome: 'unavailable',
      reason: 'seat-command-not-configured',
      attempts: [],
    });

    const seen: BriefAuthorSessionRequest[] = [];
    const boundPort = {
      prefix: 'prefix:',
      async authorBriefSession(request: BriefAuthorSessionRequest): Promise<BriefAuthorSessionResult> {
        seen.push(request);
        return { outcome: 'answered', answer: `${this.prefix}${request.model}` };
      },
    };
    const chain = new BriefAuthorSeatChain({
      seats: [
        {
          seatId: 'bound-this',
          model: 'model-a',
          variant: 'low',
          agent: 'lane',
          port: boundPort,
        },
        { seatId: 'never', model: 'model-b', port: { authorBriefSession: async () => ({ outcome: 'answered', answer: 'unused' }) } },
      ],
    });

    const result = await chain.author(REQUEST);
    expect(result).toMatchObject({ outcome: 'answered', seatId: 'bound-this', answer: 'prefix:model-a' });
    expect(seen).toEqual([{ ...REQUEST, model: 'model-a', variant: 'low', agent: 'lane' }]);

    const omitted = new BriefAuthorSeatChain({
      seats: [seat('plain', async (request) => {
        seen.push(request);
        return { outcome: 'answered', answer: 'ok' };
      })],
    });
    await omitted.author(REQUEST);
    expect(seen.at(-1)).toEqual({ ...REQUEST, model: 'model-plain' });
    expect(Object.hasOwn(seen.at(-1) ?? {}, 'variant')).toBe(false);
    expect(Object.hasOwn(seen.at(-1) ?? {}, 'agent')).toBe(false);

    expect(DEFAULT_BRIEF_AUTHOR_MAX_CONCURRENT).toBe(2);
    expect(MAX_BRIEF_AUTHOR_MAX_CONCURRENT).toBe(8);
  });

  it('the second seat of the chain runs over the real adapter after the first seat failed', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-seat-chain-')));
    try {
      const checkout = path.join(root, 'checkout');
      const briefsDir = path.join(root, 'briefs');
      await fs.mkdir(checkout);
      const executorFor = (reply: CommandRunResult): CommandExecutorPort => ({
        async run(argv) {
          return argv.includes('rev-parse')
            ? { exitCode: 0, signal: null, stdout: `${REQUEST.baseCommit}\n`, stderr: '' }
            : reply;
        },
      });
      const seatCommand = ['seat-bin', '--model', '{model}', '--prompt', '{promptFile}'];
      const chain = new BriefAuthorSeatChain({
        seats: [
          {
            seatId: 'first',
            model: 'model-first',
            port: new BriefAuthoringAdapter({
              seatCommand,
              executor: executorFor({ exitCode: 1, signal: null, stdout: '', stderr: '' }),
            }),
          },
          {
            seatId: 'second',
            model: 'model-second',
            port: new BriefAuthoringAdapter({
              seatCommand,
              executor: executorFor({ exitCode: 0, signal: null, stdout: 'SECOND SEAT BRIEF', stderr: '' }),
            }),
          },
        ],
      });

      expect(await chain.author({ ...REQUEST, checkoutPath: checkout, briefsDir })).toEqual({
        outcome: 'answered',
        seatId: 'second',
        answer: 'SECOND SEAT BRIEF',
        attempts: [
          { seatId: 'first', outcome: 'unavailable', reason: 'session-failed' },
          { seatId: 'second', outcome: 'answered', reason: null },
        ],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('a session timeout moves on to the next seat', async () => {
    const chain = new BriefAuthorSeatChain({
      seats: [
        seat('timed-out', async () => ({ outcome: 'unavailable', reason: 'session-timeout' })),
        seat('valid', async () => ({ outcome: 'answered', answer: 'brief from next seat' })),
      ],
    });
    expect(await chain.author(REQUEST)).toEqual({
      outcome: 'answered',
      seatId: 'valid',
      answer: 'brief from next seat',
      attempts: [
        { seatId: 'timed-out', outcome: 'unavailable', reason: 'session-timeout' },
        { seatId: 'valid', outcome: 'answered', reason: null },
      ],
    });
  });

  it('a seat without a port gives session-not-supported and the next seat runs', async () => {
    const chain = new BriefAuthorSeatChain({
      seats: [
        { seatId: 'null-port', model: 'model-none', port: null },
        { seatId: 'missing-port', model: 'model-absent' },
        seat('valid', async () => ({ outcome: 'answered', answer: 'usable' })),
      ],
    });
    expect(await chain.author(REQUEST)).toEqual({
      outcome: 'answered',
      seatId: 'valid',
      answer: 'usable',
      attempts: [
        { seatId: 'null-port', outcome: 'unavailable', reason: 'session-not-supported' },
        { seatId: 'missing-port', outcome: 'unavailable', reason: 'session-not-supported' },
        { seatId: 'valid', outcome: 'answered', reason: null },
      ],
    });
  });

  it('a failed session frees exactly one slot', async () => {
    let active = 0;
    let peak = 0;
    const gates = new Map<string, () => void>();
    const chain = new BriefAuthorSeatChain({
      maxConcurrent: 1,
      seats: [seat('only', async (request) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          if (request.prompt === 'one') {
            throw new Error('seat crashed');
          }
          return await new Promise<BriefAuthorSessionResult>((resolve) => {
            gates.set(request.prompt, () => resolve({ outcome: 'answered', answer: `answer ${request.prompt}` }));
          });
        } finally {
          active -= 1;
        }
      })],
    });
    const first = chain.author({ ...REQUEST, prompt: 'one' });
    const second = chain.author({ ...REQUEST, prompt: 'two' });
    const third = chain.author({ ...REQUEST, prompt: 'three' });
    await flush();
    expect(active).toBe(1);
    expect(peak).toBe(1);
    expect(await first).toEqual({
      outcome: 'unavailable',
      reason: 'session-failed',
      attempts: [{ seatId: 'only', outcome: 'unavailable', reason: 'session-failed' }],
    });
    await flush();
    expect(active).toBe(1);
    expect(peak).toBe(1);
    gates.get('two')?.();
    expect(await second).toMatchObject({ outcome: 'answered', answer: 'answer two' });
    await flush();
    gates.get('three')?.();
    expect(await third).toMatchObject({ outcome: 'answered', answer: 'answer three' });
    expect(active).toBe(0);
    expect(peak).toBe(1);
  });
});
