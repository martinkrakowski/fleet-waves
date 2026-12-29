// Replays one recorded session: a command goes to the background, the turn ends (`idle`), the command
// ends nine minutes later, the server adds a `synthetic` notice, and the session works on until it is
// idle again. The recording keeps the order, the times and the metadata; texts are left out.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ReconcileAttemptUseCase } from '../../../application/use-cases/ReconcileAttemptUseCase.use-case.js';
import { StopAttemptUseCase } from '../../../application/use-cases/StopAttemptUseCase.use-case.js';
import type { ExecutionRunnerPort } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { ExecutionRunnerAdapter, type SubprocessResult } from '../ExecutionRunnerAdapter.adapter.js';
import { backgroundWorkOf, readBackgroundWork } from '../OpencodeBackgroundWork.helper.js';
import { PullRunnerAdapter } from '../PullRunnerAdapter.adapter.js';

interface RecordedMessage {
  readonly id: string;
  readonly type: string;
  readonly time: { readonly created: number };
}

const recording = JSON.parse(
  readFileSync(fileURLToPath(new URL('../__fixtures__/opencode-session-background-wake.json', import.meta.url)), 'utf8'),
) as { session: { id: string }; messages: RecordedMessage[] };

const SESSION_ID = recording.session.id;
const indexOfType = (type: string, from = 0): number =>
  recording.messages.findIndex((message, index) => index >= from && message.type === type);
const FIRST_IDLE = indexOfType('idle');
const NOTICE = indexOfType('synthetic');
const LAST_IDLE = indexOfType('idle', NOTICE);

/** The server's newest-first page once message `last` was the newest. */
const pageAt = (last: number): RecordedMessage[] => recording.messages.slice(0, last + 1).reverse();
const usageAt = (last: number): SubprocessResult => ({
  exitCode: 0,
  stdout: `${JSON.stringify({ data: recording.session })}\n${JSON.stringify({ data: pageAt(last) })}\n`,
  stderr: '',
});

const runnerRecord = { kind: 'opencode', remotePort: 4166, host: null, agent: null, model: 'm', variant: null } as const;
const session = { attemptId: 'att-1', sessionId: SESSION_ID, worktreePath: '/lanes/one', runner: runnerRecord };
const idleStatus: SubprocessResult = { exitCode: 0, stdout: 'ocm-run: nothing is running in /lanes/one', stderr: '' };

/** A server without a session in a turn, whose session has the given messages; `--abort` finds nothing to stop. */
function idleServer(usage: () => SubprocessResult | Error): { adapter: ExecutionRunnerAdapter; calls: string[][] } {
  const calls: string[][] = [];
  const adapter = new ExecutionRunnerAdapter({
    remotePort: 4166,
    sleep: async () => {},
    runSubprocess: async (_command, args) => {
      calls.push([...args]);
      if (args[0] !== '--usage') return idleStatus;
      const answer = usage();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { adapter, calls };
}

/** The pull mode starts lanes another way and asks the same inner runner whether they ended. */
const overPull = (inner: ExecutionRunnerPort): ExecutionRunnerPort =>
  new PullRunnerAdapter({ inner } as unknown as ConstructorParameters<typeof PullRunnerAdapter>[0]);

const modes = [
  ['ssh', (inner: ExecutionRunnerPort) => inner],
  ['pull', overPull],
] as const;

describe('the recorded message sequence', () => {
  it('is a background command, an idle marker, a completion notice, more work and an idle marker', () => {
    expect([FIRST_IDLE, NOTICE, LAST_IDLE]).toEqual([8, 9, recording.messages.length - 1]);
    expect(recording.messages[NOTICE]!.time.created - recording.messages[FIRST_IDLE]!.time.created).toBeGreaterThan(500_000);
  });

  it('is pending from the first idle marker until the second one', () => {
    expect(backgroundWorkOf(pageAt(FIRST_IDLE))).toEqual({ kind: 'pending', ids: ['sh_recorded01'] });
    for (let last = NOTICE; last < LAST_IDLE; last += 1) {
      expect(backgroundWorkOf(pageAt(last)), `message ${last}`).toEqual({ kind: 'pending', ids: [] });
    }
    expect(backgroundWorkOf(pageAt(LAST_IDLE))).toEqual({ kind: 'settled' });
  });
});

describe.each(modes)('an idle session with a running background command, %s mode', (_mode, wrap) => {
  it('is active and has no receipt', async () => {
    const { adapter, calls } = idleServer(() => usageAt(FIRST_IDLE));
    const status = await wrap(adapter).inspectSession(session);
    expect(status).toMatchObject({ runnerReachable: 'reachable', workerCommand: 'active', completionReceipt: null });
    expect(calls.map((args) => args[0])).toEqual(['--status', '--status', '--usage']);
    expect(calls[2]).toEqual(['--usage', SESSION_ID]);
  });

  it('is active while the completion notice is not worked off', async () => {
    const status = await wrap(idleServer(() => usageAt(NOTICE)).adapter).inspectSession(session);
    expect(status).toMatchObject({ workerCommand: 'active', completionReceipt: null });
  });

  it('has ended with an authoritative receipt at the last idle marker', async () => {
    const status = await wrap(idleServer(() => usageAt(LAST_IDLE)).adapter).inspectSession(session);
    expect(status).toMatchObject({ workerCommand: 'ended', completionReceipt: { sessionId: SESSION_ID, authoritative: true } });
  });

  it('is not reported as terminated by a stop that found no turn to abort', async () => {
    const stop = { ...session, gracePeriodSeconds: 10 };
    for (const last of [FIRST_IDLE, NOTICE]) {
      const result = await wrap(idleServer(() => usageAt(last)).adapter).stopSession(stop);
      expect(result.outcome).toBe('still-running');
    }
    expect((await wrap(idleServer(() => usageAt(LAST_IDLE)).adapter).stopSession(stop)).outcome).toBe('terminated');
  });

  it('is unknown to an inspection and still running to a stop when its messages cannot be read', async () => {
    const answers: (SubprocessResult | Error)[] = [
      new Error('timed out'),
      { exitCode: 3, stdout: '', stderr: 'ocm-run: could not read session' },
      { exitCode: 1, stdout: '', stderr: 'ocm-run: could not open the tunnel' },
      // The session was read, its messages were not.
      { exitCode: 0, stdout: `${JSON.stringify({ data: recording.session })}\n`, stderr: '' },
      { exitCode: 0, stdout: 'not json', stderr: '' },
    ];
    for (const answer of answers) {
      const runner = wrap(idleServer(() => answer).adapter);
      expect(await runner.inspectSession(session)).toMatchObject({ runnerReachable: 'unknown', completionReceipt: null });
      expect((await runner.stopSession({ ...session, gracePeriodSeconds: 10 })).outcome).toBe('still-running');
    }
  });
});

describe('an attempt whose session left a command in the background', () => {
  const attempt: AttemptRecord = {
    id: 'att-1',
    workOrderId: 'wo-1',
    kind: 'initial',
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: '/lanes/one',
    baseCommit: 'abc123',
    state: 'running',
    revision: 1,
    outcome: null,
    briefDigest: 'digest-1',
    briefPackagePath: '.lane/brief.md',
    sessionId: SESSION_ID,
    completionReceipt: null,
    artifacts: null,
    runner: { ...runnerRecord, hostName: null },
    createdAtIso: '2026-12-27T08:00:00.000Z',
    updatedAtIso: '2026-12-27T08:00:00.000Z',
  };

  async function lane(): Promise<{ at: (last: number) => void; deps: { attemptRepo: AttemptRepositoryAdapter; journal: ExecutionJournalAdapter; runner: ExecutionRunnerPort } }> {
    let now = FIRST_IDLE;
    const attemptRepo = new AttemptRepositoryAdapter();
    await attemptRepo.saveAttempt(attempt);
    return {
      at: (last) => void (now = last),
      deps: { attemptRepo, journal: new ExecutionJournalAdapter(), runner: idleServer(() => usageAt(now)).adapter },
    };
  }

  it('stays running through every step of the sequence and ends at the last idle marker', async () => {
    const { at, deps } = await lane();
    const reconcile = new ReconcileAttemptUseCase(deps);
    const request = { attemptId: 'att-1', nowIso: '2026-12-27T08:30:00.000Z' };
    for (let last = FIRST_IDLE; last < LAST_IDLE; last += 1) {
      at(last);
      expect((await reconcile.reconcileAttempt(request)).outcome, `message ${last}`).toBe('active');
    }
    expect(await deps.attemptRepo.findAttemptById('att-1')).toMatchObject({ state: 'running', completionReceipt: null });
    at(LAST_IDLE);
    expect((await reconcile.reconcileAttempt(request)).outcome).toBe('ended');
  });

  it('is not cancelled by a stop until its session has nothing left to do', async () => {
    const { at, deps } = await lane();
    const stop = new StopAttemptUseCase(deps);
    const request = { attemptId: 'att-1', nowIso: '2026-12-27T08:30:00.000Z' };
    expect((await stop.stopAttempt(request)).outcome).toBe('still-running');
    expect((await deps.attemptRepo.findAttemptById('att-1'))?.state).toBe('running');
    at(LAST_IDLE);
    expect((await stop.stopAttempt(request)).outcome).toBe('terminated');
  });
});

describe('reading a session\'s background work', () => {
  const started = (metadata: Record<string, unknown>, status = 'completed') => ({
    type: 'assistant',
    content: [{ type: 'tool', name: 'any', state: { status, metadata } }],
  });
  const idle = { type: 'idle', outcome: 'succeeded' };
  /** Oldest first, as it happened. */
  const workAfter = (...events: unknown[]) => backgroundWorkOf(events.reverse());

  it('settles a session without background work, whatever its last turn did', () => {
    const settled = { kind: 'settled' };
    expect(workAfter()).toEqual(settled);
    expect(workAfter({ type: 'user' }, started({ status: 'completed', shellID: 'sh_1' }), idle)).toEqual(settled);
    expect(workAfter(started({ status: 'completed' }), { type: 'idle', outcome: 'failed' })).toEqual(settled);
    // A server that writes no idle markers, and a synthetic message that is no completion notice.
    expect(workAfter(started({ status: 'completed' }), { type: 'synthetic', text: 'x' })).toEqual(settled);
  });

  it('waits for a subagent, and again when the same subagent is started a second time', () => {
    const child = started({ status: 'running', sessionID: 'ses_child' });
    const notice = { type: 'synthetic', metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' } };
    expect(workAfter(child, idle)).toEqual({ kind: 'pending', ids: ['ses_child'] });
    expect(workAfter(child, notice, idle)).toEqual({ kind: 'settled' });
    expect(workAfter(child, notice, child, idle)).toEqual({ kind: 'pending', ids: ['ses_child'] });
  });

  it('waits for the second of two commands when only the first one has ended', () => {
    const notice = { type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_1', state: 'completed' } };
    const both = [started({ status: 'running', shellID: 'sh_1' }), started({ status: 'running', shellID: 'sh_2' })];
    expect(workAfter(...both, notice, idle)).toEqual({ kind: 'pending', ids: ['sh_2'] });
  });

  it('settles a session the server does not know and a server that has no background commands', () => {
    const answer = (exitCode: number, stderr: string) => readBackgroundWork({ exitCode, stdout: '', stderr }, 'ses_1').kind;
    expect(answer(1, 'ocm-run: no session ses_1 on the server (HTTP 404)')).toBe('settled');
    expect(answer(3, 'ocm-run: --usage needs a v2 server; http://127.0.0.1:1 answered v1')).toBe('settled');
    expect(answer(1, 'ocm-run: no session ses_12 on the server (HTTP 404)')).toBe('unreadable');
  });

  it('does not read the messages of another session', () => {
    expect(readBackgroundWork(usageAt(LAST_IDLE), 'ses_other').kind).toBe('unreadable');
  });

  it('returns unreadable when a running background tool call has no id', () => {
    const unreadable = { kind: 'unreadable', reason: 'a running background tool call has no id' };
    const cases: Record<string, unknown>[] = [
      { status: 'running' },
      { status: 'running', shellID: '' },
      { status: 'running', sessionID: '' },
      { status: 'running', shellID: null, sessionID: null },
      { status: 'running', shellID: 42, sessionID: false },
      Object.assign(Object.create({ shellID: 'sh_inherited' }), { status: 'running' }),
    ];
    for (const metadata of cases) {
      expect(workAfter(started(metadata), idle)).toEqual(unreadable);
    }
    expect(workAfter(started({ status: 'running', shellID: 'sh_1' }), idle)).toEqual({ kind: 'pending', ids: ['sh_1'] });
    expect(workAfter(started(Object.assign(Object.create({ status: 'running' }), { shellID: 'sh_1' })), idle)).toEqual({ kind: 'settled' });
  });

  it('keeps an aborted wake turn without a following idle marker pending', () => {
    const notice = { type: 'synthetic', metadata: { source: 'shell', shellID: 'sh_1', state: 'completed' } };
    const startedCall = started({ status: 'running', shellID: 'sh_1' });
    expect(workAfter(startedCall, idle, notice)).toEqual({ kind: 'pending', ids: [] });
    expect(workAfter(startedCall, idle, notice, { type: 'assistant', content: [] })).toEqual({ kind: 'pending', ids: [] });
    expect(workAfter(startedCall, idle, notice, { type: 'assistant', content: [] }, idle)).toEqual({ kind: 'settled' });
  });

  it('treats a session gone after server restart as settled and refuses mismatched stderr as unreadable', () => {
    const answer = (stderr: string) => readBackgroundWork({ exitCode: 1, stdout: '', stderr }, 'ses_1');
    expect(answer('ocm-run: no session ses_1 on the server (HTTP 404)')).toEqual({ kind: 'settled' });
    expect(answer('ocm-run: no session ses_12 on the server (HTTP 404)').kind).toBe('unreadable');
    expect(answer('ocm-run: could not open the tunnel').kind).toBe('unreadable');
  });
});
