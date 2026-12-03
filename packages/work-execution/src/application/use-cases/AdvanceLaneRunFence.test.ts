/**
 * FT2: the advance use case fences every journal append it makes with the
 * lease's fence token. The composed takeover refusal (the real lease adapter
 * plus the real journal) lives beside the journal adapter, which may import
 * both; this colocated test stays within the application layer and verifies
 * the tokens the step-context appends present.
 */

import { describe, expect, it, vi } from 'vitest';

import type { AdvanceLaneRunRequest } from '../ports/in/AdvanceLaneRunPort.in-port.js';
import type { AdvanceStepContext } from './advance-lane-run/step-context.js';
import { appendConduct, appendRunIntent, appendRunResult } from './advance-lane-run/step-context.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';

const NEW_HOLDER = 'driver-new';

function request(holderId: string, fence: number): AdvanceLaneRunRequest {
  return { runId: 'run-01JB0000000000000000000000', lease: { holderId, fence }, nowIso: '2026-10-27T10:00:00.000Z' } as AdvanceLaneRunRequest;
}

function spyJournal(): LaneRunJournalPort {
  return { append: vi.fn(async () => ({ outcome: 'appended', entry: {} as never })) } as unknown as LaneRunJournalPort;
}

function ctxWith(journal: LaneRunJournalPort): AdvanceStepContext {
  let n = 0;
  return {
    deps: {
      runJournal: journal,
      newUlid: () => `0${String((n += 1)).padStart(25, '0')}`,
    },
  } as unknown as AdvanceStepContext;
}

describe('AdvanceLaneRunUseCase fenced journal appends (FT2)', () => {
  it('AdvanceLaneRunUseCase presents the fence token on every journal append it makes', async () => {
    const journal = spyJournal();
    const ctx = ctxWith(journal);
    const req = request(NEW_HOLDER, 4);

    await appendRunIntent(ctx, req, 'key-intent', null);
    await appendRunResult(ctx, req, 'key-intent', 'completed', null, null);
    await appendConduct(ctx, req, 'running');

    const append = journal.append as ReturnType<typeof vi.fn>;
    expect(append).toHaveBeenCalledTimes(3);
    for (const call of append.mock.calls) {
      // One argument is the entry; the second is exactly `fenceTokenOf(request.lease)`.
      expect(call).toHaveLength(2);
      expect(call[1]).toEqual({ holderId: NEW_HOLDER, fence: 4 });
    }
  });

  it('presents no token when the request carries no lease, keeping the legacy path', async () => {
    const journal = spyJournal();
    const ctx = ctxWith(journal);
    const req = { runId: 'run-01JB0000000000000000000000', lease: null, nowIso: '2026-10-27T10:00:00.000Z' } as unknown as AdvanceLaneRunRequest;

    await appendRunIntent(ctx, req, 'key-intent', null);
    const append = journal.append as ReturnType<typeof vi.fn>;
    expect(append.mock.calls[0]).toHaveLength(2);
    expect(append.mock.calls[0][1]).toBeUndefined();
  });
});
