import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import {
  buildEmbeddedReviewPrompt,
  CLAUDE_REVIEW_ARGV_TEMPLATE,
  CLI_REVIEWER_ENV_ALLOWLIST,
  type CliReviewSpawn,
} from '../CliReviewTransport.adapter.js';
import { IndependentReviewAdapter } from '../IndependentReviewAdapter.adapter.js';
import type { ApiReviewGenerate, ApiReviewTelemetryEvent } from '../ApiReviewTransport.adapter.js';
import { ReviewTransportError, type OcmReviewTransportSpawn } from '../OcmReviewTransport.adapter.js';
import {
  createReviewTransportRouter,
  hasReviewerSeat,
  reviewerChainSeatIds,
  selectReviewerSeat,
  type ReviewLocation,
  type ReviewRunnerRoute,
  type ReviewTransportChains,
  type ReviewTransportSeat,
  apiReviewConfigProblemCodeOf,
  ApiReviewConfigProblemError,
} from '../ReviewTransportRouter.js';

const IMPLEMENTER_SEAT: ReviewTransportSeat = {
  id: 'implementer',
  tool: 'opencode',
  model: 'example-provider/glm-5.3',
  roles: ['implementer'],
};

const REVIEWER_SEAT: ReviewTransportSeat = {
  id: 'reviewer',
  tool: 'opencode',
  model: 'example-provider/grok-4.7',
  agent: 'example-agent',
  roles: ['reviewer'],
};

const HIGH_RISK_SEAT: ReviewTransportSeat = {
  id: 'high-risk-reviewer',
  tool: 'opencode',
  model: 'example-provider/gemini-3.8-pro',
  roles: ['high-risk-reviewer'],
};

const SEATS: readonly ReviewTransportSeat[] = [IMPLEMENTER_SEAT, REVIEWER_SEAT, HIGH_RISK_SEAT];

const CHAINS: ReviewTransportChains = {
  reviewer: [{ seatId: 'reviewer' }],
  'high-risk-reviewer': [{ seatId: 'high-risk-reviewer' }],
};

function fixtureLocation(route: ReviewRunnerRoute, headSha: string): ReviewLocation {
  return {
    worktreePath: '/srv/fleet/worktrees/att-1',
    baseCommit: 'base-sha',
    route,
    readHead: async () => headSha,
    readStatus: async () => '',
    readDiff: async () => '',
  };
}

const BASE_REQUEST: RunIndependentReviewRequest = {
  attemptId: 'att-1',
  candidateHeadSha: 'sha-candidate-head',
  implementerModel: IMPLEMENTER_SEAT.model,
  reviewerModel: REVIEWER_SEAT.model,
};

const PASS_FIXTURE =
  '{"type":"step_start","part":{"type":"step-start"}}\n' +
  '{"type":"text","part":{"type":"text","text":"```json\\n{\\"verdict\\":\\"PASS\\",\\"findings\\":[]}\\n```\\n"}}\n' +
  '{"type":"step_finish"}';

describe('ReviewTransportRouter', () => {
  describe('reviewerChainSeatIds and hasReviewerSeat', () => {
    it('reviewerChainSeatIds keeps order and drops duplicates', () => {
      const chains: ReviewTransportChains = {
        reviewer: [{ seatId: 'a' }, { seatId: 'b' }, { seatId: 'a' }],
        'high-risk-reviewer': [{ seatId: 'b' }, { seatId: 'c' }],
      };
      expect(reviewerChainSeatIds(chains)).toEqual(['a', 'b', 'c']);
    });

    it('hasReviewerSeat is false without seats, chains, or known ids', () => {
      expect(hasReviewerSeat()).toBe(false);
      expect(hasReviewerSeat([], CHAINS)).toBe(false);
      expect(hasReviewerSeat(SEATS)).toBe(false);
      expect(hasReviewerSeat(SEATS, { reviewer: [{ seatId: 'ghost' }] })).toBe(false);
    });

    it('hasReviewerSeat is true when a chain names a configured seat', () => {
      expect(hasReviewerSeat(SEATS, CHAINS)).toBe(true);
    });
  });

  describe('hostile input (each boundary helper takes unknown and never throws)', () => {
    // A spy get trap: a counter that must stay 0 whenever the router reads a
    // Proxy, proving no `get` trap (and therefore no getter) ever ran.
    let getTrapCalls: number;
    const getTrapProxy = <T extends object>(target: T): T =>
      new Proxy(target, {
        get() {
          getTrapCalls += 1;
          return undefined;
        },
      });

    const validChains: ReviewTransportChains = { reviewer: [{ seatId: 'reviewer' }] };

    describe('reviewerChainSeatIds returns [] (never throws)', () => {
      it('null', () => {
        expect(reviewerChainSeatIds(null as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('a wrong primitive where a chains object is due', () => {
        expect(reviewerChainSeatIds(7 as unknown as ReviewTransportChains)).toEqual([]);
        expect(reviewerChainSeatIds('reviewer' as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('a non-plain object where a chains object is due', () => {
        class Chains {}
        expect(reviewerChainSeatIds(new Chains() as unknown as ReviewTransportChains)).toEqual([]);
        expect(reviewerChainSeatIds(new Map() as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('a sparse chain array (a hole)', () => {
        const sparse: unknown[] = [{ seatId: 'a' }];
        sparse[2] = { seatId: 'c' };
        expect(reviewerChainSeatIds({ reviewer: sparse } as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('an array-like object where a chain array is due', () => {
        const arrayLike = { length: 1, 0: { seatId: 'a' } };
        expect(reviewerChainSeatIds({ reviewer: arrayLike } as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('an enormous length (2**32 - 1) refused before any traversal', () => {
        const enormous: unknown[] = [];
        Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });
        const chains = { reviewer: enormous };
        expect(reviewerChainSeatIds(chains as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('an enormous length over the named cap (MAX_REVIEW_CHAIN_STEPS + 1) is refused', () => {
        const overCap: unknown[] = [];
        Object.defineProperty(overCap, 'length', { value: 65 });
        for (let i = 0; i < 65; i++) overCap.push({ seatId: `s${i}` });
        expect(reviewerChainSeatIds({ reviewer: overCap } as unknown as ReviewTransportChains)).toEqual([]);
      });

      it('an accessor-backed chain entry is refused and its getter never runs', () => {
        let getterCalls = 0;
        const chains: Record<string, unknown> = {};
        Object.defineProperty(chains, 'reviewer', {
          enumerable: true,
          get() {
            getterCalls += 1;
            return [{ seatId: 'reviewer' }];
          },
        });
        expect(reviewerChainSeatIds(chains as unknown as ReviewTransportChains)).toEqual([]);
        expect(getterCalls).toBe(0);
      });

      it('an accessor-backed step field is refused and its getter never runs', () => {
        let getterCalls = 0;
        const step: Record<string, unknown> = {};
        Object.defineProperty(step, 'seatId', {
          enumerable: true,
          get() {
            getterCalls += 1;
            return 'reviewer';
          },
        });
        expect(reviewerChainSeatIds({ reviewer: [step] } as unknown as ReviewTransportChains)).toEqual([]);
        expect(getterCalls).toBe(0);
      });

      it('a Proxy over a valid chain yields exactly the plain-data result and runs no get trap', () => {
        getTrapCalls = 0;
        const proxied = getTrapProxy(validChains);
        expect(reviewerChainSeatIds(proxied as unknown as ReviewTransportChains)).toEqual(['reviewer']);
        expect(getTrapCalls).toBe(0);
      });

      it('a prototype-polluting own key from JSON.parse is ignored, and a polluting seatId is refused', () => {
        const parsed = JSON.parse('{"__proto__":{},"reviewer":[{"seatId":"reviewer"}]}') as ReviewTransportChains;
        expect(reviewerChainSeatIds(parsed)).toEqual(['reviewer']);
        expect(reviewerChainSeatIds({ reviewer: [{ seatId: '__proto__' }] } as unknown as ReviewTransportChains)).toEqual([]);
        expect(reviewerChainSeatIds({ reviewer: [{ seatId: 'constructor' }] } as unknown as ReviewTransportChains)).toEqual([]);
      });
    });

    describe('hasReviewerSeat returns false (never throws)', () => {
      it('null', () => {
        expect(hasReviewerSeat(null as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
      });

      it('a wrong primitive where a seat list is due', () => {
        expect(hasReviewerSeat('seats' as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
        expect(hasReviewerSeat(3 as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
      });

      it('a non-plain seat object and an array-like seat list', () => {
        const arrayLikeSeats = { length: 1, 0: REVIEWER_SEAT };
        expect(hasReviewerSeat(arrayLikeSeats as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
        class Seat {}
        expect(hasReviewerSeat([new Seat()] as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
      });

      it('a sparse seat list (a hole)', () => {
        const sparse: unknown[] = [];
        sparse[1] = REVIEWER_SEAT;
        expect(hasReviewerSeat(sparse as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
      });

      it('an enormous length (2**32 - 1) refused before any traversal', () => {
        const enormous: unknown[] = [];
        Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });
        expect(hasReviewerSeat(enormous as unknown as readonly ReviewTransportSeat[], validChains)).toBe(false);
      });

      it('a seat whose roles are not a dense bounded string array', () => {
        expect(hasReviewerSeat([{ ...REVIEWER_SEAT, roles: 'reviewer' }], validChains)).toBe(false);
        const sparseRoles: unknown[] = [];
        sparseRoles[1] = 'reviewer';
        expect(hasReviewerSeat([{ ...REVIEWER_SEAT, roles: sparseRoles }], validChains)).toBe(false);
        expect(hasReviewerSeat([{ ...REVIEWER_SEAT, roles: new Array(33).fill('reviewer') }], validChains)).toBe(false);
      });

      it('a Proxy over valid seats yields exactly the plain-data verdict and runs no get trap', () => {
        getTrapCalls = 0;
        expect(hasReviewerSeat(getTrapProxy(SEATS), validChains)).toBe(true);
        expect(getTrapCalls).toBe(0);
      });
    });

    describe('selectReviewerSeat refuses with a typed code (never throws)', () => {
      const MODEL = REVIEWER_SEAT.model;

      it('null seats', () => {
        expect(selectReviewerSeat(null, validChains, MODEL)).toEqual({
          ok: false,
          reason: expect.any(String),
          code: 'seat-none',
        });
      });

      it('a wrong primitive where a seat list is due', () => {
        expect(selectReviewerSeat('seats', validChains, MODEL)).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a wrong primitive where a model string is due', () => {
        expect(selectReviewerSeat(SEATS, validChains, 42)).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a whitespace-only model', () => {
        expect(selectReviewerSeat(SEATS, validChains, '   ')).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a model over MAX_REVIEWER_MODEL_BYTES', () => {
        expect(selectReviewerSeat(SEATS, validChains, 'x'.repeat(257))).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a non-array and an array-like seat list', () => {
        expect(selectReviewerSeat({}, validChains, MODEL)).toMatchObject({ ok: false, code: 'seat-none' });
        const arrayLike = { length: 1, 0: REVIEWER_SEAT };
        expect(selectReviewerSeat(arrayLike, validChains, MODEL)).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a sparse seat list and an over-cap seat list', () => {
        const sparse: unknown[] = [];
        sparse[1] = REVIEWER_SEAT;
        expect(selectReviewerSeat(sparse, validChains, MODEL)).toMatchObject({ ok: false, code: 'seat-none' });
        const overCap = Array.from({ length: 257 }, () => REVIEWER_SEAT);
        expect(selectReviewerSeat(overCap, validChains, MODEL)).toMatchObject({ ok: false, code: 'seat-none' });
      });

      it('a seat whose roles are a sparse array is refused', () => {
        const sparseRoles: unknown[] = [];
        sparseRoles[1] = 'reviewer';
        expect(selectReviewerSeat([{ ...REVIEWER_SEAT, roles: sparseRoles }], validChains, MODEL)).toMatchObject({
          ok: false,
          code: 'seat-none',
        });
      });

      it('a getter on a seat field never runs and the seat is refused', () => {
        let getterCalls = 0;
        const seat: Record<string, unknown> = { ...REVIEWER_SEAT };
        Object.defineProperty(seat, 'model', {
          enumerable: true,
          get() {
            getterCalls += 1;
            return MODEL;
          },
        });
        const result = selectReviewerSeat([seat], validChains, MODEL);
        expect(result).toMatchObject({ ok: false, code: 'seat-none' });
        expect(getterCalls).toBe(0);
      });

      it('a Proxy over valid input yields exactly the plain-data verdict and runs no get trap', () => {
        getTrapCalls = 0;
        const result = selectReviewerSeat(getTrapProxy(SEATS), getTrapProxy(validChains), MODEL);
        expect(result).toMatchObject({ ok: true, seat: { id: 'reviewer', model: MODEL } });
        expect(getTrapCalls).toBe(0);
      });

      it('a prototype-polluting seat id is refused', () => {
        expect(selectReviewerSeat([{ ...REVIEWER_SEAT, id: '__proto__' }], validChains, MODEL)).toMatchObject({
          ok: false,
          code: 'seat-none',
        });
      });

      it('still distinguishes the implementer and ambiguous refusals for well-formed input', () => {
        expect(selectReviewerSeat(SEATS, { reviewer: [{ seatId: 'implementer' }] }, IMPLEMENTER_SEAT.model)).toMatchObject({
          ok: false,
          code: 'seat-implementer',
        });
        const ambiguous: ReviewTransportSeat[] = [
          { ...REVIEWER_SEAT },
          { ...REVIEWER_SEAT, id: 'reviewer-2' },
        ];
        const ambiguousChains = { reviewer: [{ seatId: 'reviewer' }, { seatId: 'reviewer-2' }] };
        expect(selectReviewerSeat(ambiguous, ambiguousChains, MODEL)).toMatchObject({ ok: false, code: 'seat-ambiguous' });
      });
    });

    it('the verdicts are not constant: the same helpers distinguish accepting and refusing inputs', () => {
      // A function returning a constant [] / false / seat-none would fail these.
      expect(reviewerChainSeatIds(validChains)).toEqual(['reviewer']);
      expect(reviewerChainSeatIds({})).toEqual([]);
      expect(hasReviewerSeat(SEATS, validChains)).toBe(true);
      expect(hasReviewerSeat(SEATS)).toBe(false);
      expect(selectReviewerSeat(SEATS, validChains, REVIEWER_SEAT.model)).toMatchObject({ ok: true, seat: { id: 'reviewer' } });
      expect(selectReviewerSeat(SEATS, validChains, 'no-such-model')).toMatchObject({ ok: false, code: 'seat-none' });
    });

    it('the answers are not identity echoes of the input', () => {
      const source = { ...REVIEWER_SEAT };
      const seats = [source];
      const result = selectReviewerSeat(seats, validChains, REVIEWER_SEAT.model);
      if (!result.ok) {
        throw new Error('expected a selected seat');
      }
      // A normalized copy, not the input object and not the input roles array.
      expect(result.seat).not.toBe(source);
      expect(result.seat.roles).toEqual(source.roles);
      expect(result.seat.roles).not.toBe(source.roles);
      const ids = reviewerChainSeatIds({ reviewer: [{ seatId: 'reviewer' }] } as unknown as ReviewTransportChains);
      expect(ids).toEqual(['reviewer']);
      expect(ids).not.toBe([{ seatId: 'reviewer' }]);
    });
  });

  it('refuses when no seat serves the model and does not locate', async () => {
    const locateCalls: string[] = [];
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async (attemptId) => {
        locateCalls.push(attemptId);
        return fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        );
      },
      ocmRunBin: '/bundled/bin/ocm-run',
    });

    await expect(
      router({ ...BASE_REQUEST, reviewerModel: 'example-provider/no-such-model' }),
    ).rejects.toThrow(/No reviewer seat in the installation serves model/);
    expect(locateCalls).toEqual([]);
  });

  it('refuses a model served only by a seat outside the reviewer chains', async () => {
    const locateCalls: string[] = [];
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async (attemptId) => {
        locateCalls.push(attemptId);
        return fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        );
      },
      ocmRunBin: '/bundled/bin/ocm-run',
    });

    await expect(router({ ...BASE_REQUEST, reviewerModel: IMPLEMENTER_SEAT.model })).rejects.toThrow(
      /No reviewer seat in the installation serves model/,
    );
    expect(locateCalls).toEqual([]);
  });

  it('refuses several chain seats sharing the model as ambiguous', async () => {
    const duplicateSeats: readonly ReviewTransportSeat[] = [
      { ...REVIEWER_SEAT, model: 'example-provider/shared' },
      { ...HIGH_RISK_SEAT, model: 'example-provider/shared' },
    ];
    const router = createReviewTransportRouter({
      seats: duplicateSeats,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });

    await expect(router({ ...BASE_REQUEST, reviewerModel: 'example-provider/shared' })).rejects.toThrow(
      /refused as ambiguous/,
    );
  });

  it('refuses a reviewer-chain seat that also holds the implementer role', async () => {
    const implementerReviewerSeat: ReviewTransportSeat = {
      ...REVIEWER_SEAT,
      roles: ['reviewer', 'implementer'],
    };
    const router = createReviewTransportRouter({
      seats: [implementerReviewerSeat],
      chains: { reviewer: [{ seatId: 'reviewer' }] },
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });

    await expect(router(BASE_REQUEST)).rejects.toThrow(/also holds the implementer role/);
  });

  it('refuses a seat whose tool has no transport and does not spawn', async () => {
    // CT-4a gave `agy` a CLI review transport; an unknown tool stands in for
    // the "no transport" refusal this test pins.
    const unknownSeat: ReviewTransportSeat = {
      id: 'reviewer',
      tool: 'example-unknown-tool',
      model: REVIEWER_SEAT.model,
      roles: ['reviewer'],
    };
    let spawnCalled = false;
    const fakeSpawn: OcmReviewTransportSpawn = async () => {
      spawnCalled = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: [unknownSeat],
      chains: { reviewer: [{ seatId: 'reviewer' }] },
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
    });

    await expect(router(BASE_REQUEST)).rejects.toThrow(/which has no review transport/);
    expect(spawnCalled).toBe(false);
  });

  it('the three seat refusals carry their fixed codes', async () => {
    const routerNoSeat = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    await expect(
      routerNoSeat({ ...BASE_REQUEST, reviewerModel: 'example-provider/no-such-model' }),
    ).rejects.toMatchObject({ code: 'seat-none' });

    const duplicateSeats: readonly ReviewTransportSeat[] = [
      { ...REVIEWER_SEAT, model: 'example-provider/shared' },
      { ...HIGH_RISK_SEAT, model: 'example-provider/shared' },
    ];
    const routerAmbiguous = createReviewTransportRouter({
      seats: duplicateSeats,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    await expect(
      routerAmbiguous({ ...BASE_REQUEST, reviewerModel: 'example-provider/shared' }),
    ).rejects.toMatchObject({ code: 'seat-ambiguous' });

    const implementerReviewerSeat: ReviewTransportSeat = {
      ...REVIEWER_SEAT,
      roles: ['reviewer', 'implementer'],
    };
    const routerImplementer = createReviewTransportRouter({
      seats: [implementerReviewerSeat],
      chains: { reviewer: [{ seatId: 'reviewer' }] },
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    await expect(routerImplementer(BASE_REQUEST)).rejects.toMatchObject({ code: 'seat-implementer' });
  });

  it('the two tool refusals carry their fixed codes', async () => {
    const unknownSeat: ReviewTransportSeat = {
      id: 'reviewer',
      tool: 'example-unknown-tool',
      model: REVIEWER_SEAT.model,
      roles: ['reviewer'],
    };
    const routerTool = createReviewTransportRouter({
      seats: [unknownSeat],
      chains: { reviewer: [{ seatId: 'reviewer' }] },
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    await expect(routerTool(BASE_REQUEST)).rejects.toMatchObject({ code: 'seat-tool-no-transport' });

    const cliVariantSeat: ReviewTransportSeat = {
      id: 'reviewer',
      tool: 'grok',
      model: REVIEWER_SEAT.model,
      variant: 'fast',
      roles: ['reviewer'],
    };
    const routerVariant = createReviewTransportRouter({
      seats: [cliVariantSeat],
      chains: { reviewer: [{ seatId: 'reviewer' }] },
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    await expect(routerVariant(BASE_REQUEST)).rejects.toMatchObject({ code: 'seat-variant-unsupported' });
  });

  it('dispatches opencode over an installation local route with the expected argv and env', async () => {
    const recorded: Array<{
      file: string;
      args: readonly string[];
      env: Record<string, string>;
    }> = [];
    const fakeSpawn: OcmReviewTransportSpawn = async (file, args, env) => {
      recorded.push({ file, args, env });
      return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
    };

    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          {
            kind: 'installation',
            remotePort: 46000,
            remoteHost: '',
            authFile: '/home/operator/.config/fleet/auth.json',
          },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
      makeNonce: () => 'a'.repeat(32),
    });

    const result = await router(BASE_REQUEST);

    // The idle `--wait` spawn comes first, then the review spawn (RV4).
    expect(recorded).toHaveLength(2);
    expect(recorded[0].args.slice(0, 2)).toEqual(['--wait', '--dir']);
    expect(recorded[0].args[2]).toBe('/srv/fleet/worktrees/att-1');
    expect(recorded[0].env.OCM_REMOTE_PORT).toBe('46000');
    const { file, args, env } = recorded[1];
    expect(file).toBe('/bundled/bin/ocm-run');
    expect(args.slice(0, -1)).toEqual([
      '--dir',
      '/srv/fleet/worktrees/att-1',
      '--agent',
      'example-agent',
      '-m',
      'example-provider/grok-4.7',
      '--format',
      'json',
    ]);
    expect(args[args.length - 1]).toMatch(/^Independent read-only code review/);
    expect(env.OCM_REMOTE_PORT).toBe('46000');
    expect(env.OCM_HOST).toBe('');
    expect(env.OPENCODE_AUTH_FILE).toBe('/home/operator/.config/fleet/auth.json');

    expect(result.result).toBe('pass');
    expect(result.readOnlyVerified).toBe(true);
  });

  it('an opencode kind review embeds the location diff', async () => {
    const diffCalls: Array<readonly [string, string]> = [];
    const location: ReviewLocation = {
      ...fixtureLocation(
        { kind: 'installation', remotePort: 46000, remoteHost: '' },
        BASE_REQUEST.candidateHeadSha,
      ),
      readDiff: async (fromSha, toSha) => {
        diffCalls.push([fromSha, toSha] as const);
        return 'diff --git a/f b/f\n+added line\n';
      },
    };
    const kindRequest: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'brief-check',
      briefText: 'Do the thing.',
    };
    const prompts: string[] = [];
    const fakeSpawn: OcmReviewTransportSpawn = async (_file, args) => {
      prompts.push(args[args.length - 1]);
      return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () => location,
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
      makeNonce: () => 'a'.repeat(32),
    });

    const result = await router(kindRequest);

    expect(diffCalls).toEqual([['base-sha', kindRequest.candidateHeadSha]]);
    // `--wait` pushes the dir; the review prompt is the second call (RV4).
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<<<UNTRUSTED nonce=' + 'a'.repeat(32) + ' label="diff">>>');
    expect(prompts[1]).toContain('+added line');
    expect(result.result).toBe('pass');
  });

  it('an opencode kind review whose location diff is null is not a pass', async () => {
    const location: ReviewLocation = {
      ...fixtureLocation(
        { kind: 'installation', remotePort: 46000, remoteHost: '' },
        BASE_REQUEST.candidateHeadSha,
      ),
      readDiff: async () => null,
    };
    const kindRequest: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      kind: 'brief-check',
      briefText: 'Do the thing.',
    };
    let spawnCalls = 0;
    const fakeSpawn: OcmReviewTransportSpawn = async () => {
      spawnCalls += 1;
      return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () => location,
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
    });

    await expect(router(kindRequest)).rejects.toMatchObject({ name: 'ReviewTransportError', code: 'review-input-unreadable' });
    // Only the idle `--wait` ran; the review itself never spawned (RV4).
    expect(spawnCalls).toBe(1);
  });

  it('installation ssh route uses the configured host even when process.env.OCM_HOST leaks', async () => {
    const savedOcmHost = process.env.OCM_HOST;
    process.env.OCM_HOST = 'leak.example';
    try {
      let capturedEnv: Record<string, string> = {};
      const fakeSpawn: OcmReviewTransportSpawn = async (_file, _args, env) => {
        capturedEnv = env;
        return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
      };
      const router = createReviewTransportRouter({
        seats: SEATS,
        chains: CHAINS,
        locate: async () =>
          fixtureLocation(
            {
              kind: 'installation',
              remotePort: 46000,
              remoteHost: 'lane-host.example',
              authFile: '/home/operator/.config/fleet/auth.json',
            },
            BASE_REQUEST.candidateHeadSha,
          ),
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: fakeSpawn,
      });

      await router(BASE_REQUEST);

      expect(capturedEnv.OCM_HOST).toBe('lane-host.example');
    } finally {
      if (savedOcmHost !== undefined) {
        process.env.OCM_HOST = savedOcmHost;
      } else {
        delete process.env.OCM_HOST;
      }
    }
  });

  it('defaults --agent to reviewer when the seat has no agent', async () => {
    let capturedArgs: readonly string[] = [];
    const fakeSpawn: OcmReviewTransportSpawn = async (_file, args) => {
      capturedArgs = args;
      return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
    });

    await router({ ...BASE_REQUEST, reviewerModel: HIGH_RISK_SEAT.model });

    const agentIndex = capturedArgs.indexOf('--agent');
    expect(capturedArgs[agentIndex + 1]).toBe('reviewer');
  });

  it('route kind none rejects with its reason and does not spawn', async () => {
    let spawnCalled = false;
    const fakeSpawn: OcmReviewTransportSpawn = async () => {
      spawnCalled = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () =>
        fixtureLocation(
          { kind: 'none', reason: 'attempt ran on an agy host' },
          BASE_REQUEST.candidateHeadSha,
        ),
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
    });

    await expect(router(BASE_REQUEST)).rejects.toThrow(/attempt ran on an agy host/);
    expect(spawnCalled).toBe(false);
  });

  it('legacy route without a port refuses and does not spawn', async () => {
    let spawnCalled = false;
    const fakeSpawn: OcmReviewTransportSpawn = async () => {
      spawnCalled = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async () => fixtureLocation({ kind: 'legacy' }, BASE_REQUEST.candidateHeadSha),
      ocmRunBin: '/bundled/bin/ocm-run',
      ocmSpawn: fakeSpawn,
    });

    await expect(router(BASE_REQUEST)).rejects.toThrow(/No runner port is configured/);
    expect(spawnCalled).toBe(false);
  });

  it('through IndependentReviewAdapter: same-family refusal happens before locating; unknown model is unavailable', async () => {
    const locateCalls: string[] = [];
    const router = createReviewTransportRouter({
      seats: SEATS,
      chains: CHAINS,
      locate: async (attemptId) => {
        locateCalls.push(attemptId);
        return fixtureLocation(
          { kind: 'installation', remotePort: 46000, remoteHost: '' },
          BASE_REQUEST.candidateHeadSha,
        );
      },
      ocmRunBin: '/bundled/bin/ocm-run',
    });
    const adapter = new IndependentReviewAdapter({ runReview: router });

    const sameFamily = await adapter.runIndependentReview({
      attemptId: BASE_REQUEST.attemptId,
      candidateHeadSha: BASE_REQUEST.candidateHeadSha,
      implementerModel: IMPLEMENTER_SEAT.model,
      reviewerModel: 'other-provider/glm-5.3-flash',
    });
    expect(sameFamily.outcome).toBe('unavailable');
    const sameFamilyReason = sameFamily.outcome === 'unavailable' ? sameFamily.reason : '';
    expect(sameFamilyReason).toMatch(/share the same underlying model/);
    expect(sameFamilyReason).not.toMatch(/No reviewer seat/);
    expect(locateCalls).toEqual([]);

    const unknownModel = await adapter.runIndependentReview({
      attemptId: BASE_REQUEST.attemptId,
      candidateHeadSha: BASE_REQUEST.candidateHeadSha,
      implementerModel: IMPLEMENTER_SEAT.model,
      reviewerModel: 'example-provider/unknown-model',
    });
    expect(unknownModel.outcome).toBe('unavailable');
    if (unknownModel.outcome === 'unavailable') {
      expect(unknownModel.reason).toContain('No reviewer seat');
    }
  });

  describe('CLI review transport routing (RW4)', () => {
    const CLI_REVIEWER_SEAT: ReviewTransportSeat = {
      id: 'cli-reviewer',
      tool: 'grok',
      model: 'grok-4.7',
      roles: ['reviewer'],
    };

    const CLI_CHAINS: ReviewTransportChains = {
      reviewer: [{ seatId: 'cli-reviewer' }],
    };

    const CLI_REQUEST: RunIndependentReviewRequest = {
      attemptId: 'att-cli',
      candidateHeadSha: 'sha-candidate-head',
      implementerModel: IMPLEMENTER_SEAT.model,
      reviewerModel: 'grok-4.7',
    };

    function cliLocation(route: ReviewRunnerRoute): ReviewLocation {
      return {
        worktreePath: '/srv/fleet/worktrees/att-cli',
        baseCommit: 'base-sha',
        route,
        readHead: async () => CLI_REQUEST.candidateHeadSha,
        readStatus: async () => '',
        readDiff: async () => 'diff --git a/a.txt b/a.txt\n-old\n+new\n',
      };
    }

    const CLI_STDOUT =
      '```json\n' +
      JSON.stringify({ verdict: 'PASS', findings: [{ severity: 'minor', file: 'a.txt', line: 1, summary: 'wording' }] }) +
      '\n```';

    it('routes a grok seat to the CLI transport and a none route does not block it', async () => {
      const recorded: Array<{ file: string; args: readonly string[] }> = [];
      const cliSpawn: CliReviewSpawn = async (file, args) => {
        recorded.push({ file, args });
        // grok runs with `--output-format json`; the reply text lives in `text`
        // (the fixture feeds the same two-line verdict as before this lane).
        return { exitCode: 0, signal: null, stdout: JSON.stringify({ text: CLI_STDOUT }), stderr: '' };
      };
      let ocmCalled = false;
      const ocmSpawn: OcmReviewTransportSpawn = async () => {
        ocmCalled = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      };

      const router = createReviewTransportRouter({
        seats: [CLI_REVIEWER_SEAT],
        chains: CLI_CHAINS,
        locate: async () => cliLocation({ kind: 'none', reason: 'agy host' }),
        ocmRunBin: '/bundled/bin/ocm-run',
        cliSpawn,
        ocmSpawn,
        makeNonce: () => 'a'.repeat(32),
      });

      const result = await router(CLI_REQUEST);

      expect(recorded).toHaveLength(1);
      expect(recorded[0].file).toBe('grok');
      expect(recorded[0].args).toEqual([
        '--prompt-file',
        expect.stringMatching(/^\/.*\/prompt\.md$/),
        '-m',
        'grok-4.7',
        '--permission-mode',
        'plan',
        '--disable-web-search',
        '--output-format',
        'json',
      ]);
      expect(ocmCalled).toBe(false);
      expect(result.result).toBe('pass');
      expect(result.readOnlyVerified).toBe(true);
    });

    it('rejects a CLI seat that sets a variant and spawns nothing', async () => {
      const seat = { ...CLI_REVIEWER_SEAT, variant: 'fast' };
      let cliCalled = false;
      let ocmCalled = false;
      const router = createReviewTransportRouter({
        seats: [seat],
        chains: CLI_CHAINS,
        locate: async () => cliLocation({ kind: 'none', reason: 'agy host' }),
        ocmRunBin: '/bundled/bin/ocm-run',
        cliSpawn: async () => {
          cliCalled = true;
          return { exitCode: 0, signal: null, stdout: CLI_STDOUT, stderr: '' };
        },
        ocmSpawn: async () => {
          ocmCalled = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });

      await expect(router(CLI_REQUEST)).rejects.toThrow(/does not support/);
      expect(cliCalled).toBe(false);
      expect(ocmCalled).toBe(false);
    });

    it('routes an agy seat through the CLI review transport with the agy template (CT-4a)', async () => {
      const agySeat: ReviewTransportSeat = {
        id: 'reviewer',
        tool: 'agy',
        model: 'grok-4.7',
        roles: ['reviewer'],
      };
      let cliCalled = false;
      let ocmCalled = false;
      const router = createReviewTransportRouter({
        seats: [agySeat],
        chains: { reviewer: [{ seatId: 'reviewer' }] },
        locate: async () => cliLocation({ kind: 'installation', remotePort: 46000, remoteHost: '' }),
        ocmRunBin: '/bundled/bin/ocm-run',
        cliSpawn: async (file) => {
          cliCalled = true;
          expect(file).toBe('agy');
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ response: CLI_STDOUT }),
            stderr: '',
          };
        },
        ocmSpawn: async () => {
          ocmCalled = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      });

      const result = await router(CLI_REQUEST);

      expect(cliCalled).toBe(true);
      expect(ocmCalled).toBe(false);
      expect(result.result).toBe('pass');
    });

    it('sends a claude seat through the single-turn CLI transport with explicit env', async () => {
      const model = 'claude-opus-4-6';
      const claudeSeat: ReviewTransportSeat = { id: 'reviewer', tool: 'claude', model, roles: ['reviewer'] };
      const claudeRequest: RunIndependentReviewRequest = { ...CLI_REQUEST, reviewerModel: model };
      const expectedPrompt = buildEmbeddedReviewPrompt(
        claudeRequest,
        'diff --git a/a.txt b/a.txt\n-old\n+new\n',
        'a'.repeat(32),
      );
      const recorded: Array<{
        file: string;
        args: readonly string[];
        env: Readonly<Record<string, string>> | undefined;
      }> = [];
      let ocmCalled = false;
      vi.stubEnv('ANTHROPIC_API_KEY', 'planted');
      // The environment is defined by the test, not read from the ambient
      // process env: every allowlisted key is stubbed to a fixed value, so the
      // sanitized environment the transport receives is exactly `definedEnv`
      // whatever the lane host exports. `TMPDIR` is pinned to the real temp
      // directory so the default scratch-dir creation still works.
      const definedEnv: Record<string, string> = {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/home/reviewer',
        USER: 'reviewer',
        LOGNAME: 'reviewer',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        TMPDIR: tmpdir(),
      };
      for (const [key, value] of Object.entries(definedEnv)) {
        vi.stubEnv(key, value);
      }
      try {
        const router = createReviewTransportRouter({
          seats: [claudeSeat],
          chains: { reviewer: [{ seatId: 'reviewer' }] },
          locate: async () => cliLocation({ kind: 'none', reason: 'cli host' }),
          ocmRunBin: '/bundled/bin/ocm-run',
          cliSpawn: async (file, args, options) => {
            recorded.push({ file, args, env: options.env });
            return {
              exitCode: 0,
              signal: null,
              stdout: JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                api_error_status: null,
                result: CLI_STDOUT,
              }),
              stderr: '',
            };
          },
          ocmSpawn: async () => {
            ocmCalled = true;
            return { exitCode: 0, stdout: '', stderr: '' };
          },
          makeNonce: () => 'a'.repeat(32),
        });

        const result = await router(claudeRequest);

        expect(CLAUDE_REVIEW_ARGV_TEMPLATE[0]).toBe('claude');
        expect(recorded).toHaveLength(1);
        expect(recorded[0].file).toBe('claude');
        expect(recorded[0].args).toEqual([
          '--print',
          expectedPrompt,
          '--model',
          model,
          '--permission-mode',
          'plan',
          '--restricted',
          '--safe-mode',
          '--strict-mcp-config',
          '--no-session-persistence',
          '--tools',
          '',
          '--output-format',
          'json',
        ]);
        // The sanitized environment is exactly the defined one: the planted
        // key variable is absent and every surviving key is allowlisted.
        expect(recorded[0].env).toEqual(definedEnv);
        expect(CLI_REVIEWER_ENV_ALLOWLIST).toEqual(Object.keys(definedEnv));
        expect(ocmCalled).toBe(false);
        expect(result.result).toBe('pass');
        expect(result.readOnlyVerified).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('api configuration problem pass-through', () => {
    const API_SEAT: ReviewTransportSeat = {
      id: 'reviewer-api',
      tool: 'api',
      model: 'example-vendor/review-api-1',
      roles: ['reviewer'],
    };

    const API_CHAINS: ReviewTransportChains = {
      reviewer: [{ seatId: 'reviewer-api' }],
    };

    const API_REQUEST: RunIndependentReviewRequest = {
      attemptId: 'att-api',
      candidateHeadSha: 'sha-candidate-head',
      implementerModel: IMPLEMENTER_SEAT.model,
      reviewerModel: API_SEAT.model,
    };

    function apiLocation(route: ReviewRunnerRoute): ReviewLocation {
      return {
        worktreePath: '/srv/fleet/worktrees/att-api',
        baseCommit: 'base-sha',
        route,
        readHead: async () => API_REQUEST.candidateHeadSha,
        readStatus: async () => '',
        readDiff: async () => '',
      };
    }

    it('rejects with ApiReviewConfigProblemError and apiReviewConfigProblemCodeOf reads the code', async () => {
      const router = createReviewTransportRouter({
        seats: [API_SEAT],
        chains: API_CHAINS,
        locate: async () => apiLocation({ kind: 'installation', remotePort: 46000, remoteHost: '' }),
        ocmRunBin: '/bundled/bin/ocm-run',
        apiConfigProblemCode: 'schema-not-allowed',
      });

      await expect(router(API_REQUEST)).rejects.toBeInstanceOf(ApiReviewConfigProblemError);
      await expect(router(API_REQUEST)).rejects.toMatchObject({ configProblemCode: 'schema-not-allowed' });

      const thrown = await router(API_REQUEST).catch((e) => e);
      expect(apiReviewConfigProblemCodeOf(thrown)).toBe('schema-not-allowed');
    });

    it('apiReviewConfigProblemCodeOf returns undefined for unrelated errors', () => {
      expect(apiReviewConfigProblemCodeOf(new Error('boom'))).toBeUndefined();
      expect(apiReviewConfigProblemCodeOf({})).toBeUndefined();
      expect(apiReviewConfigProblemCodeOf(null)).toBeUndefined();
      expect(apiReviewConfigProblemCodeOf(undefined)).toBeUndefined();
    });

    describe('apiReviewConfigProblemCodeOf safety', () => {
      it('returns undefined and does not throw for a thrown object whose configProblemCode is a getter that throws a credential-shaped message', () => {
        const error = {
          get configProblemCode() {
            throw new Error('synthetic-not-a-real-key');
          },
        };
        expect(() => apiReviewConfigProblemCodeOf(error)).not.toThrow();
        expect(apiReviewConfigProblemCodeOf(error)).toBeUndefined();
      });

      it('returns undefined and does not throw for a Proxy whose getOwnPropertyDescriptor trap throws', () => {
        const error = new Proxy(
          { configProblemCode: 'schema-not-allowed' },
          {
            getOwnPropertyDescriptor() {
              throw new Error('trap');
            },
          },
        );
        expect(() => apiReviewConfigProblemCodeOf(error)).not.toThrow();
        expect(apiReviewConfigProblemCodeOf(error)).toBeUndefined();
      });

      it('returns the code for a real ReviewTransportError carrying a valid code', () => {
        const error = new ApiReviewConfigProblemError('base-url-not-a-url', 'reviewer-api');
        expect(apiReviewConfigProblemCodeOf(error)).toBe('base-url-not-a-url');
      });
    });
  });

  describe('transport tag (APIRV1a)', () => {
    const API_SEAT: ReviewTransportSeat = {
      id: 'reviewer-api',
      tool: 'api',
      model: 'example-vendor/review-api-1',
      roles: ['reviewer'],
    };
    const API_CHAINS: ReviewTransportChains = { reviewer: [{ seatId: 'reviewer-api' }] };
    const API_REQUEST: RunIndependentReviewRequest = {
      ...BASE_REQUEST,
      reviewerModel: API_SEAT.model,
    };
    const apiLocation = (): ReviewLocation => ({
      ...fixtureLocation({ kind: 'none', reason: 'api seat' }, API_REQUEST.candidateHeadSha),
      readDiff: async () => 'diff --git a/a.txt b/a.txt\n-old\n+new\n',
    });
    const apiGenerate: ApiReviewGenerate = async () => ({ object: { result: 'pass', findings: [] } });

    it('an api seat result carries transport api', async () => {
      const router = createReviewTransportRouter({
        seats: [API_SEAT],
        chains: API_CHAINS,
        locate: async () => apiLocation(),
        ocmRunBin: '/bundled/bin/ocm-run',
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate,
      });
      const result = await router(API_REQUEST);
      expect(result.result).toBe('pass');
      expect(result.transport).toBe('api');
      expect(result.fallbackFrom).toBeUndefined();
    });

    it('an opencode seat result carries transport opencode and no fallback fields', async () => {
      const router = createReviewTransportRouter({
        seats: SEATS,
        chains: CHAINS,
        locate: async () =>
          fixtureLocation({ kind: 'installation', remotePort: 46000, remoteHost: '' }, BASE_REQUEST.candidateHeadSha),
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: async () => ({ exitCode: 0, stdout: PASS_FIXTURE, stderr: '' }),
      });
      const result = await router({ ...BASE_REQUEST, reviewerModel: HIGH_RISK_SEAT.model });
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
      expect('fallbackCode' in result).toBe(false);
    });

    it('a cli seat result carries no transport key', async () => {
      const cliSeat: ReviewTransportSeat = { id: 'reviewer-cli', tool: 'grok', model: 'grok-4.7', roles: ['reviewer'] };
      const cliRequest: RunIndependentReviewRequest = { ...BASE_REQUEST, reviewerModel: 'grok-4.7' };
      const stdout =
        '```json\n' + JSON.stringify({ verdict: 'PASS', findings: [] }) + '\n```';
      const router = createReviewTransportRouter({
        seats: [cliSeat],
        chains: { reviewer: [{ seatId: 'reviewer-cli' }] },
        locate: async () => apiLocation(),
        ocmRunBin: '/bundled/bin/ocm-run',
        cliSpawn: async () => ({ exitCode: 0, signal: null, stdout: JSON.stringify({ text: stdout }), stderr: '' }),
        makeNonce: () => 'a'.repeat(32),
      });
      const result = await router(cliRequest);
      expect(result.result).toBe('pass');
      expect('transport' in result).toBe(false);
    });

    it('a synchronous api refusal (a seat variant) still rejects with ReviewTransportError', async () => {
      const router = createReviewTransportRouter({
        seats: [{ ...API_SEAT, variant: 'fast' }],
        chains: API_CHAINS,
        locate: async () => apiLocation(),
        ocmRunBin: '/bundled/bin/ocm-run',
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate,
      });
      const failure = await router(API_REQUEST).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ReviewTransportError);
      expect((failure as ReviewTransportError).code).toBe('seat-variant-unsupported');
    });
  });

  describe('api-first routing for an opted-in opencode seat (APIRV1b)', () => {
    const OPTED_SEAT: ReviewTransportSeat = {
      id: 'reviewer-opted',
      tool: 'opencode',
      model: 'example-provider/review-1',
      reviewApiModel: 'example-vendor/review-1',
      roles: ['reviewer'],
    };
    const OPTED_CHAINS: ReviewTransportChains = { reviewer: [{ seatId: 'reviewer-opted' }] };
    const OPTED_REQUEST: RunIndependentReviewRequest = { ...BASE_REQUEST, reviewerModel: OPTED_SEAT.model };
    const BUDGET_MS = 600_000;
    const API_ERRORS: ReadonlyArray<readonly [string, unknown]> = [
      ['timeout', { name: 'TimeoutError' }],
      ['seat-busy', { statusCode: 429 }],
      ['transport-failed', { statusCode: 402 }],
      ['transport', new Error('unreachable')],
    ];
    const DIFF = 'diff --git a/a.txt b/a.txt\n-old\n+new\n';

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function location(readHead?: () => Promise<string | null>): ReviewLocation {
      return {
        ...fixtureLocation({ kind: 'installation', remotePort: 46000, remoteHost: '' }, OPTED_REQUEST.candidateHeadSha),
        readDiff: async () => DIFF,
        ...(readHead !== undefined ? { readHead } : {}),
      };
    }

    function harness(
      generate: ApiReviewGenerate,
      overrides: Partial<Parameters<typeof createReviewTransportRouter>[0]> = {},
      seat: ReviewTransportSeat = OPTED_SEAT,
    ) {
      const spawns: Array<readonly string[]> = [];
      const generated: string[] = [];
      const router = createReviewTransportRouter({
        seats: [seat],
        chains: OPTED_CHAINS,
        locate: async () => location(),
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: async (_file, args) => {
          spawns.push(args);
          return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
        },
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate: async (input) => {
          generated.push(input.prompt);
          return generate(input);
        },
        timeoutMs: BUDGET_MS,
        ...overrides,
      });
      return { router, spawns, generated };
    }

    const passes: ApiReviewGenerate = async () => ({ object: { result: 'pass', findings: [] } });

    it('an opted-in seat calls api once and never spawns opencode', async () => {
      const { router, spawns, generated } = harness(passes);
      const result = await router(OPTED_REQUEST);
      expect(generated).toHaveLength(1);
      expect(spawns).toHaveLength(0);
      expect(result.transport).toBe('api');
      expect('fallbackFrom' in result).toBe(false);
    });

    it('the api call is bound to the reviewApiModel, not the seat model', async () => {
      const models: string[] = [];
      const { router } = harness(
        async () => ({ object: { result: 'pass', findings: [] }, usage: { inputTokens: 1, outputTokens: 1 } }),
        {
          onApiUsage: (event) => {
            models.push(event.model);
          },
        },
      );
      await router(OPTED_REQUEST);
      expect(models).toEqual(['example-vendor/review-1']);
    });

    it('a seat without reviewApiModel never calls api, even for an openrouter model id', async () => {
      const seat: ReviewTransportSeat = { ...OPTED_SEAT, model: 'openrouter/example-vendor/review-1' };
      delete (seat as { reviewApiModel?: string }).reviewApiModel;
      const { router, spawns, generated } = harness(passes, {}, seat);
      const result = await router({ ...OPTED_REQUEST, reviewerModel: seat.model });
      expect(generated).toHaveLength(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
    });

    it('a reviewApiModel of another family stays on opencode with no api call and no fallback stamp', async () => {
      const seat: ReviewTransportSeat = { ...OPTED_SEAT, reviewApiModel: 'example-vendor/other-family-9' };
      const { router, spawns, generated } = harness(passes, {}, seat);
      const result = await router(OPTED_REQUEST);
      expect(generated).toHaveLength(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
      expect('fallbackCode' in result).toBe(false);
    });

    it('a reviewApiModel with an empty family stays on opencode with no api call and no fallback stamp', async () => {
      const seat: ReviewTransportSeat = { ...OPTED_SEAT, reviewApiModel: 'openai/4o-mini' };
      const { router, spawns, generated } = harness(passes, {}, seat);
      const result = await router(OPTED_REQUEST);
      expect(generated).toHaveLength(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
    });

    it('a brief-verify review goes straight to opencode with no api call and no fallback stamp', async () => {
      const { router, spawns, generated } = harness(passes, {
        locate: async () => ({ ...location(), baseCommit: OPTED_REQUEST.candidateHeadSha }),
      });
      const result = await router({
        ...OPTED_REQUEST,
        kind: 'brief-verify',
        briefText: 'A brief.',
      } as RunIndependentReviewRequest);
      expect(generated).toHaveLength(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
      expect('fallbackCode' in result).toBe(false);
    });

    it('a seat whose own model has an empty family never takes the api path', async () => {
      const seat: ReviewTransportSeat = { ...OPTED_SEAT, model: 'openai/4o-mini', reviewApiModel: 'example-vendor/review-1' };
      const { router, spawns, generated } = harness(passes, {}, seat);
      const result = await router({ ...OPTED_REQUEST, reviewerModel: seat.model });
      expect(generated).toHaveLength(0);
      expect(spawns.length).toBeGreaterThan(0);
      expect(result.transport).toBe('opencode');
      expect('fallbackFrom' in result).toBe(false);
    });

    it('an unknown review kind goes straight to opencode with no api call and no fallback stamp', async () => {
      const { router, spawns, generated } = harness(passes);
      const result = await router({
        ...OPTED_REQUEST,
        kind: 'security-review',
      } as unknown as RunIndependentReviewRequest).catch((error: unknown) => error);
      expect(generated).toHaveLength(0);
      expect(result).not.toHaveProperty('fallbackFrom');
      expect(result).not.toHaveProperty('fallbackCode');
      expect(spawns.length + (result instanceof Error ? 1 : 0)).toBeGreaterThan(0);
    });

    it('a reviewApiModel that is empty or over the length cap refuses the seat', async () => {
      for (const reviewApiModel of ['', '   ', 'x'.repeat(257)]) {
        const { router, generated } = harness(passes, {}, { ...OPTED_SEAT, reviewApiModel });
        await expect(router(OPTED_REQUEST)).rejects.toMatchObject({ code: 'seat-none' });
        expect(generated).toHaveLength(0);
      }
    });

    it('a seat with a variant stays on opencode', async () => {
      const { router, generated } = harness(passes, {}, { ...OPTED_SEAT, variant: 'low' });
      const result = await router(OPTED_REQUEST);
      expect(generated).toHaveLength(0);
      expect(result.transport).toBe('opencode');
    });

    it('missing api settings or a config problem keep the seat on opencode without a fallback stamp', async () => {
      for (const overrides of [
        { apiBaseURL: undefined },
        { apiSchemaEnforcement: undefined },
        { apiConfigProblemCode: 'schema-not-allowed' as const },
      ]) {
        const { router, generated } = harness(passes, overrides);
        const result = await router(OPTED_REQUEST);
        expect(generated).toHaveLength(0);
        expect(result.transport).toBe('opencode');
        expect('fallbackFrom' in result).toBe(false);
      }
    });

    it('an api fail verdict is returned and opencode is never spawned', async () => {
      const failing: ApiReviewGenerate = async () => ({
        object: { result: 'fail', findings: [{ severity: 'major', summary: 'broken', filePath: 'a.txt', line: 1 }] },
      });
      const { router, spawns } = harness(failing);
      const result = await router(OPTED_REQUEST);
      expect(result.result).toBe('fail');
      expect(result.transport).toBe('api');
      expect(spawns).toHaveLength(0);
    });

    it('an api fail with no findings (unknown no-findings-on-fail) is returned and never retried', async () => {
      const { router, spawns } = harness(async () => ({ object: { result: 'fail', findings: [] } }));
      const result = await router(OPTED_REQUEST);
      expect(result.result).toBe('unknown');
      expect(result.unknownReason).toBe('no-findings-on-fail');
      expect(result.transport).toBe('api');
      expect(spawns).toHaveLength(0);
    });

    for (const [code, failure] of API_ERRORS) {
      it(`an api '${code}' failure falls back once to opencode and stamps the code`, async () => {
        const { router, spawns, generated } = harness(async () => {
          throw failure;
        });
        const result = await router(OPTED_REQUEST);
        expect(generated).toHaveLength(1);
        expect(spawns.filter((args) => !args.includes('--wait'))).toHaveLength(1);
        expect(result.result).toBe('pass');
        expect(result.transport).toBe('opencode');
        expect(result.fallbackFrom).toBe('api');
        expect(result.fallbackCode).toBe(code);
      });
    }

    it('a non-transport error from api rethrows and spawns nothing', async () => {
      const spawns: Array<readonly string[]> = [];
      const router = createReviewTransportRouter({
        seats: [OPTED_SEAT],
        chains: OPTED_CHAINS,
        locate: async () => {
          // Only the first head read throws, so a wrongly retried opencode run would succeed.
          let reads = 0;
          return location(async () => {
            reads += 1;
            if (reads === 1) {
              throw new TypeError('head read exploded');
            }
            return OPTED_REQUEST.candidateHeadSha;
          });
        },
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: async (_file, args) => {
          spawns.push(args);
          return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
        },
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate: passes,
      });
      await expect(router(OPTED_REQUEST)).rejects.toBeInstanceOf(TypeError);
      expect(spawns).toHaveLength(0);
    });

    it('when the fallback opencode also fails the router throws', async () => {
      const { router } = harness(
        async () => {
          throw { statusCode: 429 };
        },
        { ocmSpawn: async () => ({ exitCode: 1, stdout: '', stderr: 'boom' }) },
      );
      await expect(router(OPTED_REQUEST)).rejects.toBeInstanceOf(ReviewTransportError);
    });

    it('api receives half the budget and the fallback receives only the remaining time', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const apiTimeouts: number[] = [];
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        apiTimeouts.push(ms);
        return new AbortController().signal;
      });
      const ocmTimeouts: Array<number | undefined> = [];
      const { router } = harness(
        async () => {
          now += 100_000;
          throw { statusCode: 429 };
        },
        {
          ocmSpawn: async (_file, _args, _env, spawnOptions) => {
            ocmTimeouts.push(spawnOptions?.timeoutMs);
            return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
          },
        },
      );
      await router(OPTED_REQUEST);
      expect(apiTimeouts[0]).toBe(BUDGET_MS / 2);
      expect(ocmTimeouts.length).toBeGreaterThan(0);
      for (const timeout of ocmTimeouts) {
        expect(timeout).toBeLessThanOrEqual(BUDGET_MS - 100_000);
      }
    });

    it('an exhausted budget throws timeout and spawns nothing', async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const { router, spawns } = harness(async () => {
        now += BUDGET_MS + 1;
        throw { statusCode: 429 };
      });
      await expect(router(OPTED_REQUEST)).rejects.toMatchObject({ code: 'timeout' });
      expect(spawns).toHaveLength(0);
    });

    it('a moved head ends in a throw with no receipt: the api refusal falls back and opencode refuses too', async () => {
      const spawns: Array<readonly string[]> = [];
      const router = createReviewTransportRouter({
        seats: [OPTED_SEAT],
        chains: OPTED_CHAINS,
        locate: async () => location(async () => 'moved-head-sha'),
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: async (_file, args) => {
          spawns.push(args);
          return { exitCode: 0, stdout: PASS_FIXTURE, stderr: '' };
        },
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate: passes,
      });
      await expect(router(OPTED_REQUEST)).rejects.toBeInstanceOf(ReviewTransportError);
      expect(spawns).toHaveLength(0);
    });
  });

  describe('api review telemetry through the router (APIRV3c)', () => {
    const SEAT: ReviewTransportSeat = {
      id: 'reviewer-tel',
      tool: 'opencode',
      model: 'example-provider/review-1',
      reviewApiModel: 'example-vendor/review-1',
      roles: ['reviewer'],
    };
    const CHAINS: ReviewTransportChains = { reviewer: [{ seatId: 'reviewer-tel' }] };
    const REQ: RunIndependentReviewRequest = { ...BASE_REQUEST, reviewerModel: SEAT.model };

    function build(
      seat: ReviewTransportSeat,
      generate: ApiReviewGenerate,
      events: ApiReviewTelemetryEvent[] | null,
    ) {
      return createReviewTransportRouter({
        seats: [seat],
        chains: CHAINS,
        locate: async () => ({
          ...fixtureLocation({ kind: 'installation', remotePort: 46000, remoteHost: '' }, REQ.candidateHeadSha),
          readDiff: async () => 'diff --git a/a.txt b/a.txt\n-old\n+new\n',
        }),
        ocmRunBin: '/bundled/bin/ocm-run',
        ocmSpawn: async () => ({ exitCode: 0, stdout: PASS_FIXTURE, stderr: '' }),
        apiBaseURL: 'http://127.0.0.1:9',
        apiSchemaEnforcement: 'json-object',
        apiGenerate: generate,
        timeoutMs: 600_000,
        ...(events !== null ? { onApiReviewTelemetry: (event: ApiReviewTelemetryEvent) => void events.push(event) } : {}),
      });
    }
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

    it('forwards the attempt, the api model and the review kind for an api call', async () => {
      const events: ApiReviewTelemetryEvent[] = [];
      const router = build(SEAT, async () => ({ object: { result: 'pass', findings: [] } }), events);
      await router({ ...REQ, kind: 'code-review' });
      await settle();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        attemptId: REQ.attemptId, model: 'example-vendor/review-1', kind: 'code-review', outcome: 'ok', result: 'pass',
      });
    });

    it('an api failure then an opencode fallback emits exactly one api event and leaves the verdict unchanged', async () => {
      for (const [failure, outcome] of [
        [{ name: 'TimeoutError' }, 'timeout'],
        [new Error('unreachable'), 'error'],
      ] as const) {
        const events: ApiReviewTelemetryEvent[] = [];
        const failing: ApiReviewGenerate = async () => {
          throw failure;
        };
        const withHook = await build(SEAT, failing, events)(REQ);
        const withoutHook = await build(SEAT, failing, null)(REQ);
        await settle();
        expect(events).toHaveLength(1);
        expect(events[0]!.outcome).toBe(outcome);
        expect(withHook.transport).toBe('opencode');
        expect(withHook.fallbackFrom).toBe('api');
        const strip = (r: typeof withHook) => ({ ...r, completedAtIso: 'x' });
        expect(strip(withHook)).toEqual(strip(withoutHook));
      }
    });

    it('an opencode seat that is not opted in emits nothing', async () => {
      const events: ApiReviewTelemetryEvent[] = [];
      const seat: ReviewTransportSeat = { ...SEAT };
      delete (seat as { reviewApiModel?: string }).reviewApiModel;
      const generate = vi.fn<ApiReviewGenerate>(async () => ({ object: { result: 'pass', findings: [] } }));
      await build(seat, generate, events)(REQ);
      await settle();
      expect(generate).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    });
  });
});
