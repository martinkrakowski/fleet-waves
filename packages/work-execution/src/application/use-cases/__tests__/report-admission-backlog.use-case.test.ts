import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { BriefAdmissionListResult, BriefAdmissionStorePort } from '../../ports/out/BriefAdmissionStorePort.out-port.js';
import { ReportAdmissionBacklogUseCase } from '../ReportAdmissionBacklogUseCase.use-case.js';

const ZEROS = { ready: 0, 'done-evidence': 0, 'stale-facts': 0, format: 0, 'needs-owner': 0, unknown: 0 };

function setup(list: () => Promise<BriefAdmissionListResult>) {
  const calls: string[] = [];
  const store: BriefAdmissionStorePort = {
    find: () => {
      calls.push('find');
      throw new Error('find must not be called');
    },
    save: () => {
      calls.push('save');
      throw new Error('save must not be called');
    },
    list: () => {
      calls.push('list');
      return list();
    },
  };
  return { calls, useCase: new ReportAdmissionBacklogUseCase({ isProxy: types.isProxy, store }) };
}

const listed = (records: unknown): (() => Promise<BriefAdmissionListResult>) => () =>
  Promise.resolve({ status: 'listed', records } as BriefAdmissionListResult);

const RECORD = { digest: 'd'.repeat(64), base: 'a'.repeat(40), verdict: 'ready', reason: 'admitted' };

describe('ReportAdmissionBacklogUseCase', () => {
  it('an empty store reports six zeros', async () => {
    const { useCase } = setup(listed([]));
    await expect(useCase.execute()).resolves.toEqual({ outcome: 'reported', counts: ZEROS });
  });

  it('the report does not write', async () => {
    const { useCase, calls } = setup(listed([RECORD]));
    await expect(useCase.execute()).resolves.toEqual({ outcome: 'reported', counts: { ...ZEROS, ready: 1 } });
    expect(calls).toEqual(['list']);
  });

  it('an unreadable store returns unknown', async () => {
    const { useCase, calls } = setup(() => Promise.resolve({ status: 'unreadable' }));
    const result = await useCase.execute();
    expect(result).toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
    expect(result).not.toHaveProperty('counts');
    expect(calls).toEqual(['list']);
  });

  it('a store that throws while listing returns unknown', async () => {
    const { useCase } = setup(() => Promise.reject(new Error('disk')));
    await expect(useCase.execute()).resolves.toEqual({ outcome: 'unknown', reason: 'store-unreadable' });
  });

  it('a listed record outside the six verdicts returns unknown', async () => {
    const { useCase } = setup(listed([{ ...RECORD, verdict: 'other' }]));
    await expect(useCase.execute()).resolves.toEqual({ outcome: 'unknown', reason: 'invalid-record' });
  });
});
