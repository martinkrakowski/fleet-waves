import { describe, expect, it, vi } from 'vitest';

import { LaneRunParkNoticeAdapter } from '../LaneRunParkNoticeAdapter.adapter.js';

const REQUEST = {
  key: 'run-42/park@1',
  projectId: 'proj-1',
  workOrderId: 'wo-7',
  runId: 'run-42',
  reason: 'owner-merge',
  parkCount: 1,
} as const;

describe('LaneRunParkNoticeAdapter park occurrence summaries', () => {
  it('names the park occurrence in the summary as the conductor', async () => {
    const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised', item: {}, revision: 1 }));
    const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
    expect(await adapter.recordParkAttention({ ...REQUEST, parkCount: 3 })).toEqual({ outcome: 'recorded' });
    const body = recordAttentionItem.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.summary).toBe('The conductor parked run-42 with reason owner-merge (park 3).');
    expect(body.kind).toBe('conductor-park');
    expect(recordAttentionItem.mock.calls[0]?.[1]).toBe('conductor');
  });

  it('keeps the old summary text when parkCount is omitted', async () => {
    const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised', item: {}, revision: 1 }));
    const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
    const { parkCount: _omitted, ...withoutParkCount } = REQUEST;
    void _omitted;
    await adapter.recordParkAttention(withoutParkCount);
    const body = recordAttentionItem.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.summary).toBe('The conductor parked run-42 with reason owner-merge.');
    expect(String(body.summary)).not.toContain('(park');
  });

  it.each([0, 1.5, -1])('refuses a parkCount of %s before calling the delegate', async (parkCount) => {
    const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised', item: {}, revision: 1 }));
    const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
    expect(await adapter.recordParkAttention({ ...REQUEST, parkCount })).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    });
    expect(recordAttentionItem).not.toHaveBeenCalled();
  });

  it('builds byte-identical bodies for two identical requests', async () => {
    const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised', item: {}, revision: 1 }));
    const adapter = new LaneRunParkNoticeAdapter({ recordAttentionItem });
    await adapter.recordParkAttention(REQUEST);
    await adapter.recordParkAttention(REQUEST);
    expect(recordAttentionItem).toHaveBeenCalledTimes(2);
    expect(recordAttentionItem.mock.calls[0]?.[0]).toEqual(recordAttentionItem.mock.calls[1]?.[0]);
  });

  it('maps refreshed to exists and raised to recorded', async () => {
    const refreshed = new LaneRunParkNoticeAdapter({
      recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'refreshed', item: {}, revision: 1 })),
    });
    expect(await refreshed.recordParkAttention(REQUEST)).toEqual({ outcome: 'exists' });
    const raised = new LaneRunParkNoticeAdapter({
      recordAttentionItem: vi.fn(async (_body: unknown, _actor: string) => ({ outcome: 'raised', item: {}, revision: 1 })),
    });
    expect(await raised.recordParkAttention(REQUEST)).toEqual({ outcome: 'recorded' });
  });
});

describe('LaneRunParkNoticeAdapter park causes', () => {
  const CAUSE = { step: 'collect', reasonCode: 'edit-only-diff-findings', detail: null, resumeHelps: false } as const;
  const BLOCKER = { ...REQUEST, reason: 'blocker-after-round-2', parkCount: 2 } as const;

  function adapterOf() {
    const attention: Record<string, unknown>[] = [];
    const questions: Record<string, unknown>[] = [];
    const adapter = new LaneRunParkNoticeAdapter({
      recordAttentionItem: async (body) => {
        attention.push(body as Record<string, unknown>);
        return { outcome: 'raised' };
      },
      askOwnerQuestion: async (body) => {
        questions.push(body as Record<string, unknown>);
        return { outcome: 'asked', question: { questionId: 'q-1' } };
      },
    });
    return { adapter, attention, questions };
  }

  it('names the causes in the summary before the occurrence suffix and says no review findings in the question', async () => {
    const { adapter, attention, questions } = adapterOf();
    await adapter.recordParkAttention({ ...BLOCKER, causes: [CAUSE], causesState: 'listed' });
    await adapter.askParkQuestion({ ...BLOCKER, causes: [CAUSE], causesState: 'listed' });
    expect(attention[0]!['summary']).toBe(
      'The conductor parked run-42 with reason blocker-after-round-2; no fix round left, cut the unit smaller; causes: collect/edit-only-diff-findings, resume does not help (park 2).',
    );
    expect(String(questions[0]!['body'])).toContain(
      '\nno review findings; last refusals:\n- cause: collect/edit-only-diff-findings, resume does not help',
    );
  });

  it('keeps the findings block and adds only the refusals when the park has findings', async () => {
    const { adapter, questions } = adapterOf();
    const findings = [{ findingId: 'f-1', severity: 'blocker', summary: 'Missing check', filePath: null, line: null }] as const;
    await adapter.askParkQuestion({ ...BLOCKER, findings, causes: [CAUSE], causesState: 'listed' });
    const body = String(questions[0]!['body']);
    expect(body).toContain('- [blocker] Missing check');
    expect(body).toContain('\nlast refusals:\n- cause: collect/edit-only-diff-findings');
    expect(body).not.toContain('no review findings');
  });

  it('re-bounds the request: free text, an unknown step, a bad detail and a fourth cause never reach the text', async () => {
    const { adapter, attention, questions } = adapterOf();
    const hostile = [
      { ...CAUSE, reasonCode: 'free text, not a code' },
      { ...CAUSE, step: 'rm -rf' },
      { ...CAUSE, detail: '/home/user/path' },
      { ...CAUSE, resumeHelps: 'yes' },
      null,
      CAUSE, CAUSE, CAUSE, CAUSE,
    ];
    await adapter.recordParkAttention({ ...BLOCKER, causes: hostile as never, causesState: 'listed' });
    await adapter.askParkQuestion({ ...BLOCKER, causes: hostile as never, causesState: 'listed' });
    const text = String(attention[0]!['summary']) + String(questions[0]!['body']);
    expect(text).not.toMatch(/free text|rm -rf|\/home/);
    expect(String(questions[0]!['body']).match(/- cause:/g)).toHaveLength(3);
    // A request whose causes are not a list reads as no causes.
    const none = adapterOf();
    await none.adapter.recordParkAttention({ ...BLOCKER, causes: 'collect/refused' as never, causesState: 'listed' });
    expect(none.attention[0]!['summary']).toBe('The conductor parked run-42 with reason blocker-after-round-2; no fix round left, cut the unit smaller; causes: could not be read (park 2).');
    // A stated state outside the closed set also reads unreadable, never none.
    const odd = adapterOf();
    await odd.adapter.recordParkAttention({ ...BLOCKER, causesState: 'fine' as never });
    expect(String(odd.attention[0]!['summary'])).toContain('causes: could not be read');
    for (const [state, text] of [['none', 'none recorded'], ['unreadable', 'could not be read'], ['unwired', 'not available']] as const) {
      const stated = adapterOf();
      await stated.adapter.askParkQuestion({ ...BLOCKER, causesState: state });
      expect(String(stated.questions[0]!['body'])).toContain(`\nno review findings; causes: ${text}`);
    }
  });

  it('reads an explicit null or an unknown word as the state as unreadable, and only an absent one as listed', async () => {
    for (const causesState of [null, 'fine', 7, '', {}]) {
      const { adapter, attention, questions } = adapterOf();
      await adapter.recordParkAttention({ ...BLOCKER, causes: [CAUSE], causesState: causesState as never });
      await adapter.askParkQuestion({ ...BLOCKER, causes: [CAUSE], causesState: causesState as never });
      expect(String(attention[0]!['summary'])).toContain('causes: could not be read');
      expect(String(attention[0]!['summary'])).not.toContain('edit-only-diff-findings');
      expect(String(questions[0]!['body'])).toContain('causes: could not be read');
      expect(String(questions[0]!['body'])).not.toContain('- cause:');
    }
    // An absent state with causes is the one case that lists them.
    const absent = adapterOf();
    await absent.adapter.recordParkAttention({ ...BLOCKER, causes: [CAUSE] });
    expect(String(absent.attention[0]!['summary'])).toContain('causes: collect/edit-only-diff-findings');
  });

  it('names only an allow-listed escalation code and drops any other text', async () => {
    const { adapter, questions } = adapterOf();
    await adapter.askParkQuestion({ ...BLOCKER, causes: [], causesState: 'listed', escalation: 'prior-not-collected-or-cancelled' });
    expect(String(questions[0]!['body'])).toContain('- escalation refused: prior-not-collected-or-cancelled');
    const other = adapterOf();
    await other.adapter.askParkQuestion({ ...BLOCKER, causes: [], causesState: 'listed', escalation: 'free text /home/x' });
    const body = String(other.questions[0]!['body']);
    expect(body).not.toContain('free text');
    expect(body).toContain('causes: could not be read');
  });

  it('adds no causes to a park reason that does not carry them', async () => {
    const { adapter, attention } = adapterOf();
    await adapter.recordParkAttention({ ...REQUEST, causes: [CAUSE], causesState: 'listed' });
    expect(attention[0]!['summary']).toBe('The conductor parked run-42 with reason owner-merge (park 1).');
  });

  it('labels a fix-no-progress question with its refusals but never with the no-findings line', async () => {
    const { adapter, questions } = adapterOf();
    await adapter.askParkQuestion({ ...REQUEST, reason: 'fix-no-progress', causes: [CAUSE], causesState: 'listed' });
    const body = String(questions[0]!['body']);
    expect(body).toContain('\nlast refusals:\n- cause:');
    expect(body).not.toContain('no review findings');
  });
});
