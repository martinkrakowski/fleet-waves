export const run = () => ({
  runId: 'run-1',
  workOrderId: 'wo-1',
  baseBranch: 'main',
  state: 'running',
  tier: 1,
  round: 0,
  revision: 2,
  attemptCount: 1,
  prNumber: null as number | null,
  parked: { reason: 'ambiguous', questionId: null as string | null },
});

export const question = () => ({
  questionId: 'question-1',
  askedBy: 'agent:one',
  title: 'Title',
  body: 'Body',
  askedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: null as string | null,
  revision: 1,
  state: 'open',
  doorKind: 'two-way',
  options: [{ id: 'yes', label: 'Yes', consequence: 'It goes on' }],
  recommendation: { optionId: 'yes', because: 'It is safe' },
});

export const runs = () => ({ outcome: 'listed', runsTruncated: false, runs: [run()] });
export const questions = () => ({ questions: [question()] });
export const answered = () => ({ outcome: 'answered', replayed: false, question: question() });
export const envelope = () => ({ operationId: 'op-1', code: 'OK', result: null as unknown });
