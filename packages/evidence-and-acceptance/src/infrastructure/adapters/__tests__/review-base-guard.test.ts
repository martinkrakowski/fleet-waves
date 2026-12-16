import { describe, expect, it } from 'vitest';

import {
  CONFORMANCE_HEAD_SHA,
  CONFORMANCE_DIFF,
  makeConformanceRequest,
  makeConformanceTransport,
  makeFakeReviewLocation,
  type TransportKind,
} from './review-transport-fakes.js';
import { resolveReviewBase } from '../ReviewBaseGuard.js';

const KINDS: readonly TransportKind[] = ['cli', 'opencode', 'api'];
const RECORDED = 'sha-conformance-base';
const REBASED_ONTO = 'sha-newer-main';

/** A transport whose location records every diff base and every provider/runner call. */
function build(kind: TransportKind, hooks: {
  verifyBase: (base: string, head: string) => boolean;
  reprepare?: (head: string) => string | null;
}) {
  const diffBases: string[] = [];
  let reviewCalls = 0;
  const readDiff = async (from: string): Promise<string> => {
    diffBases.push(from);
    return CONFORMANCE_DIFF;
  };
  const verifyBase = async (base: string, head: string): Promise<boolean> => hooks.verifyBase(base, head);
  const reprepare = hooks.reprepare === undefined ? undefined : async (head: string) => hooks.reprepare!(head);
  const location = makeFakeReviewLocation({ readDiff, verifyBase, ...(reprepare !== undefined ? { reprepare } : {}) });
  const transport = makeConformanceTransport(kind, {
    cli: { location },
    api: {
      location,
      generate: async () => {
        reviewCalls += 1;
        return { object: { result: 'pass', findings: [] }, readOnly: true };
      },
    },
    opencode: { readDiff, verifyBase, ...(reprepare !== undefined ? { reprepare } : {}) },
  });
  return { transport, diffBases, reviewCalls: () => reviewCalls };
}

describe.each(KINDS)('recorded-base guard on the %s transport (CRI C6)', (kind) => {
  it('refuses a rebased head with review-base-mismatch after one re-prepare: no diff read, no findings', async () => {
    let reprepares = 0;
    const { transport, diffBases, reviewCalls } = build(kind, {
      verifyBase: () => false, // a head rebased onto newer main: the recorded base is no longer its base
      reprepare: () => {
        reprepares += 1;
        return RECORDED;
      },
    });
    await expect(transport(makeConformanceRequest())).rejects.toMatchObject({
      name: 'ReviewTransportError',
      code: 'review-base-mismatch',
    });
    expect(reprepares).toBe(1);
    expect(diffBases).toEqual([]);
    expect(reviewCalls()).toBe(0);
  });

  it('refuses without a re-prepare hook', async () => {
    const { transport, diffBases } = build(kind, { verifyBase: () => false });
    await expect(transport(makeConformanceRequest())).rejects.toMatchObject({ code: 'review-base-mismatch' });
    expect(diffBases).toEqual([]);
  });

  it('retries once and reads the diff against the re-prepared base when that base verifies', async () => {
    const { transport, diffBases } = build(kind, {
      verifyBase: (base) => base === REBASED_ONTO,
      reprepare: () => REBASED_ONTO,
    });
    const result = await transport(makeConformanceRequest());
    expect(result.result).toBe('pass');
    expect(diffBases[0]).toBe(REBASED_ONTO);
  });

  it('a matching base reads the diff against the recorded base and never re-prepares', async () => {
    let reprepares = 0;
    const { transport, diffBases } = build(kind, {
      verifyBase: () => true,
      reprepare: () => {
        reprepares += 1;
        return null;
      },
    });
    const result = await transport(makeConformanceRequest());
    expect(result.result).toBe('pass');
    expect(diffBases[0]).toBe(RECORDED);
    expect(reprepares).toBe(0);
  });
});

describe('resolveReviewBase', () => {
  it('treats a throwing check as a mismatch and a throwing re-prepare as null', async () => {
    const source = {
      baseCommit: RECORDED,
      verifyBase: () => {
        throw new Error('boom');
      },
      reprepare: () => {
        throw new Error('boom');
      },
    };
    await expect(resolveReviewBase(source, CONFORMANCE_HEAD_SHA)).resolves.toBeNull();
  });

  it('does not check a location without verifyBase', async () => {
    await expect(resolveReviewBase({ baseCommit: RECORDED }, CONFORMANCE_HEAD_SHA)).resolves.toBe(RECORDED);
  });
});

