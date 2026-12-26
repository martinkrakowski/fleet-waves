import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { fixSeatExpressible } from '../fix-seat-expressibility.js';

const detector = types.isProxy;

describe('fixSeatExpressible', () => {
  it('allows cross-tool opencode and agy fix seats when the target tool rules hold', () => {
    const rows = [
      [{ tool: 'opencode', agent: null }, { tool: 'agy', agent: null }],
      [{ tool: 'opencode', agent: 'lane' }, { tool: 'agy', agent: null, variant: 'default' }],
      [{ tool: 'agy', agent: null }, { tool: 'opencode', agent: null, variant: 'high' }],
      [{ tool: 'agy', agent: 'lane' }, { tool: 'opencode', agent: null }],
      [{ tool: 'agy', agent: null }, { tool: 'agy', agent: null }],
    ] as const;
    for (const [run, seat] of rows) {
      expect(fixSeatExpressible(run, seat, detector)).toEqual({ kind: 'expressible' });
    }
  });

  it('refuses an agy fix seat with agent or variant, an unknown tool, or an opencode seat dropping an opencode agent', () => {
    const rows = [
      [{ tool: 'opencode' }, { tool: 'agy', agent: 'lane' }, 'agy-forbids-agent-or-variant'],
      [{ tool: 'agy' }, { tool: 'agy', variant: 'high' }, 'agy-forbids-agent-or-variant'],
      [{ tool: 'opencode' }, { tool: 'bash' }, 'tool-unsupported'],
      [{ tool: 'bash' }, { tool: 'opencode' }, 'tool-unsupported'],
      [{ tool: 'opencode', agent: 'lane' }, { tool: 'opencode' }, 'agent-missing'],
    ] as const;
    for (const [run, seat, reason] of rows) {
      expect(fixSeatExpressible(run, seat, detector)).toEqual({ kind: 'refused', reason });
    }
  });

  it('reads a blank tool as opencode on both sides', () => {
    expect(fixSeatExpressible(
      { tool: '   ', agent: null },
      { tool: '', agent: null },
      detector,
    )).toEqual({ kind: 'expressible' });
    expect(fixSeatExpressible(
      { tool: null, agent: null },
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'expressible' });
  });

  it('refuses a seat without an agent when the run names one', () => {
    expect(fixSeatExpressible(
      { tool: 'opencode', agent: 'lane' },
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'refused', reason: 'agent-missing' });
  });

  it('allows the seat of the run\'s own tool and agent', () => {
    expect(fixSeatExpressible(
      { tool: 'opencode', agent: 'lane' },
      { tool: 'opencode', agent: 'lane' },
      detector,
    )).toEqual({ kind: 'expressible' });
  });

  it('answers unknown, never expressible, only for a run that could not be read; a non-null run with a blank tool is opencode', () => {
    expect(fixSeatExpressible(
      null,
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'unknown' });
    expect(fixSeatExpressible(
      { tool: '', agent: null },
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'expressible' });
  });

  it('returns the same answer for the same facts', () => {
    const run = { tool: 'opencode', agent: 'lane' };
    const seat = { tool: 'opencode', agent: 'lane' };
    expect(fixSeatExpressible(run, seat, detector)).toEqual(fixSeatExpressible(run, seat, detector));
  });

  it('refuses a getter, Proxy, hole, over-long string or non-object input with kind invalid-input', () => {
    const invalidSeats: readonly unknown[] = [
      null,
      undefined,
      7,
      'opencode',
      [],
      // eslint-disable-next-line no-sparse-arrays
      [ , 'opencode'],
      { 0: 'opencode', length: Number.MAX_SAFE_INTEGER },
      { tool: 7, agent: null },
      { tool: 'opencode', agent: 7 },
      { tool: 'opencode', variant: 7 },
      { tool: 'opencode', variant: 'x'.repeat(16_385) },
      { tool: 'opencode', extra: 'value' },
      { tool: 'x'.repeat(16_385), agent: null },
    ];
    for (const seat of invalidSeats) {
      expect(fixSeatExpressible(
        { tool: 'opencode', agent: null },
        seat as never,
        detector,
      )).toEqual({ kind: 'invalid-input' });
    }

    let getterCalls = 0;
    const getterSeat = Object.defineProperty({}, 'tool', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'opencode';
      },
    });
    expect(fixSeatExpressible(
      { tool: 'opencode', agent: null },
      getterSeat,
      detector,
    )).toEqual({ kind: 'invalid-input' });
    expect(getterCalls).toBe(0);

    const getterVariant = Object.defineProperty({ tool: 'opencode' }, 'variant', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 'high';
      },
    });
    expect(fixSeatExpressible({ tool: 'opencode' }, getterVariant, detector)).toEqual({ kind: 'invalid-input' });
    expect(getterCalls).toBe(0);

    let proxyTraps = 0;
    const proxiedSeat = new Proxy({ tool: 'opencode', agent: null }, {
      ownKeys: () => {
        proxyTraps += 1;
        return ['tool', 'agent'];
      },
    });
    expect(fixSeatExpressible(
      { tool: 'opencode', agent: null },
      proxiedSeat,
      detector,
    )).toEqual({ kind: 'invalid-input' });
    expect(fixSeatExpressible(
      proxiedSeat,
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'invalid-input' });
    expect(proxyTraps).toBe(0);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const pollutedSeat = Object.defineProperty({}, key, {
        value: 'opencode',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(fixSeatExpressible(
        { tool: 'opencode', agent: null },
        pollutedSeat,
        detector,
      )).toEqual({ kind: 'invalid-input' });
    }

    expect(fixSeatExpressible(
      7 as never,
      { tool: 'opencode', agent: null },
      detector,
    )).toEqual({ kind: 'invalid-input' });
    expect(fixSeatExpressible(
      { tool: 'opencode', agent: null },
      { tool: 'opencode', agent: null },
      undefined as never,
    )).toEqual({ kind: 'invalid-input' });
  });
});
