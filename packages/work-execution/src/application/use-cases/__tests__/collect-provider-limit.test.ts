/**
 * A lane that ends on a provider's rate limit or billing refusal without a commit. Real git repositories and the real artifact adapter; the
 * server's answer is a recorded one, with ids, account data, headers and the text of the work taken out.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { StopReasonValue } from '../../../domain/value-objects/StopReason.vo.js';
import { AttemptArtifactAdapter } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import { OpencodeApiUsageAdapter } from '../../../infrastructure/adapters/OpencodeApiUsageAdapter.adapter.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../ports/out/CommandExecutorPort.out-port.js';
import type { ReadUsageResult } from '../../ports/out/UsagePort.out-port.js';
import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { seatBarResolver } from '../seat-bar.js';

const SESSION = 'ses_example1';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

const LIMIT = { type: 'provider.rate-limit', message: 'Rate limit exceeded: free-models-per-day. ', status: 429, response: { body: '{"error":{"message":"Rate limit exceeded: free-models-per-day. ","code":429}}' } };
const CREDIT = 'Your credit balance is too low to access the API.';
const BILLING = { type: 'provider.invalid-request', message: CREDIT, status: 400 };
const MODEL = { id: 'model-1', providerID: 'provider-1', variant: 'default' };
/** The server's record of the session itself. */
const session = (id: string) => ({
  data: {
    id, agent: 'lane', model: MODEL, cost: 0.0003777, outcome: 'failed',
    tokens: { input: 105287, output: 1192, reasoning: 31073, cache: { read: 352512, write: 0 } },
    time: { created: 1798823199285, updated: 1798823586828, idle: 1798823586840 },
  },
});
/** The newest answer: nothing was written before the provider refused it. */
const REFUSED = { type: 'assistant', agent: 'lane', model: MODEL, content: [], time: { created: 1798823586493, completed: 1798823586828 }, finish: 'error', error: LIMIT };
const answered = (content: readonly unknown[], finish = 'tool-calls') => ({
  type: 'assistant', agent: 'lane', model: MODEL, content, time: { created: 1798823415822, completed: 1798823498746 }, finish, cost: 0,
});
const refusedWith = (error: unknown) => ({ ...REFUSED, error });
const WORKED = answered([{ type: 'text', text: 'I read the file first.' }]);
/** What the server answers for a session whose messages are `newestFirst`. */
const answer = (...newestFirst: readonly unknown[]) =>
  [session(SESSION), { data: newestFirst, cursor: {} }, { data: [], cursor: {} }].map((line) => JSON.stringify(line) + '\n').join('');

/** The same answer, with an error in the record of the session itself too. */
const withSessionError = (served: string, error: unknown) =>
  served.replace('"outcome":"failed"', `"outcome":"failed","error":${JSON.stringify(error)}`);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const executor: CommandExecutorPort = {
  run: (argv) => new Promise((resolve) => {
    execFile(argv[0]!, argv.slice(1), { env: GIT_ENV }, (error, stdout, stderr) => {
      const code = error === null ? 0 : error.code;
      resolve({ exitCode: typeof code === 'number' ? code : null, signal: null, stdout, stderr });
    });
  }),
};

function commit(dir: string, ...options: string[]): string {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim();
  git('add', 'lane.txt');
  git('commit', '--quiet', ...options, '-m', 'work');
  return git('rev-parse', 'HEAD');
}

interface EndedLaneOptions {
  /** The stop reason recorded before the collection. */
  readonly recorded?: StopReasonValue;
  /** The lane ended because its stop was asked for. */
  readonly stoppedByRequest?: boolean;
  /** An earlier attempt of the work order names the same session. */
  readonly sharedSession?: boolean;
  /** The attempt is a fix round that starts at the commit its prior was collected at. */
  readonly fix?: boolean;
  /** The store read that fails during the collection. */
  readonly failing?: 'list' | 'prior';
  /** Changes what the usage port answers, after the real adapter read it. */
  readonly reread?: (read: ReadUsageResult) => ReadUsageResult;
}

/** An ended lane and its collection; `served` is the server's answer about its session (null: it cannot be read). */
function endedLane(served: string | null, { recorded = 'none', stoppedByRequest = false, sharedSession = false, fix = false, failing, reread = (read) => read }: EndedLaneOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'provider-limit-'));
  roots.push(dir);
  execFileSync('git', ['-C', dir, 'init', '--quiet'], { env: GIT_ENV });
  writeFileSync(join(dir, 'lane.txt'), 'base\n');
  const baseCommit = commit(dir);
  if (fix) {
    writeFileSync(join(dir, 'lane.txt'), 'first round\n');
  }
  const priorHead = fix ? commit(dir) : baseCommit;
  const attemptRepo = new AttemptRepositoryAdapter();
  const journal = new ExecutionJournalAdapter();
  const completionReceipt = {
    attemptId: 'attempt-1', sessionId: SESSION, endedAtIso: '2027-01-01T12:00:00.000Z',
    authoritative: true as const, exitStatus: null, stoppedByRequest,
  };
  const attempt: AttemptRecord = {
    id: 'attempt-1', workOrderId: 'wo-1', kind: fix ? 'fix' : 'initial', fixNumber: fix ? 1 : 0, priorAttemptId: fix ? 'attempt-0' : null, worktreePath: dir,
    baseCommit, state: 'ended', outcome: null, briefDigest: 'digest-1', briefPackagePath: '.lane/brief.md',
    sessionId: SESSION, completionReceipt, artifacts: null, stopReason: recorded,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    createdAtIso: '2027-01-01T11:00:00.000Z', updatedAtIso: '2027-01-01T12:00:00.000Z',
  };
  return {
    dir, attemptRepo,
    /** The stop reason of each completed `collect` entry, null for an entry without one. */
    journaled: async () => (await journal.listJournalEntriesForAttempt('attempt-1'))
      .filter((entry) => entry.action === 'collect' && entry.status === 'completed')
      .map((entry) => entry.stopReason ?? null),
    collect: async () => {
      if (sharedSession) {
        await attemptRepo.saveAttempt({ ...attempt, id: 'attempt-0', state: 'cancelled' });
      }
      if (fix) {
        await attemptRepo.saveAttempt({
          ...attempt, id: 'attempt-0', kind: 'initial', fixNumber: 0, priorAttemptId: null, state: 'collected', outcome: 'done', sessionId: 'ses_prior',
          artifacts: { headCommit: priorHead, commitsSinceBase: [priorHead], collectedArtifactPaths: [], notes: 'missing' },
        });
      }
      await attemptRepo.saveAttempt(attempt);
      if (failing === 'list') {
        attemptRepo.listAttemptsByWorkOrder = async () => { throw new Error('store read failed'); };
      }
      if (failing === 'prior') {
        const find = attemptRepo.findAttemptById.bind(attemptRepo);
        attemptRepo.findAttemptById = async (id) => {
          if (id === 'attempt-0') throw new Error('store read failed');
          return find(id);
        };
      }
      const real = new AttemptArtifactAdapter({ executor });
      // Without the sealing of the manifest, which is not looked at here.
      const artifactPort: AttemptArtifactPort = {
        verifyIgnoredPaths: real.verifyIgnoredPaths.bind(real),
        placeFrozenBrief: real.placeFrozenBrief.bind(real),
        collectCompletedAttemptArtifacts: real.collectCompletedAttemptArtifacts.bind(real),
        readChangedPaths: real.readChangedPaths.bind(real),
      };
      const usage = new OpencodeApiUsageAdapter({
        routeForAttempt: () => ({ ok: true, remotePort: 4096, sshHost: null, authFile: null, transport: 'local' }),
        run: async () => served === null
          ? { exitCode: 3, signal: null, stdout: '', stderr: 'could not read the session' }
          : { exitCode: 0, signal: null, stdout: served, stderr: '' },
      });
      const result = await new CollectAttemptArtifactsUseCase({ attemptRepo, journal, artifactPort, usage: { readUsage: async (request) => reread(await usage.readUsage(request)) } })
        .collectAttemptArtifacts({
          attemptId: 'attempt-1', workOrderId: 'wo-1', worktreePath: dir, baseCommit, expectedArtifacts: [], completionReceipt,
        });
      expect(result.outcome).toBe('collected');
      const saved = await attemptRepo.findAttemptById('attempt-1');
      return { outcome: saved?.outcome, stopReason: saved?.stopReason };
    },
  };
}

const LIMITED = { outcome: 'no-commit', stopReason: 'rate-limited' };
const PAYMENT = { outcome: 'no-commit', stopReason: 'payment' };
const PLAIN = { outcome: 'no-commit', stopReason: 'no-commit' };

describe('collecting a lane that ended on a provider rate limit', { timeout: 30_000 }, () => {
  it.each([
    ['its first answer was refused', answer(REFUSED)],
    ['an answer after some work was refused', answer(REFUSED, WORKED)],
  ])('records the limit as the stop reason when there is no commit and %s', async (_, served) => {
    expect(await endedLane(served).collect()).toEqual(LIMITED);
  });

  it('rests the seat for the set minutes when refused seats rest, and only then', async () => {
    const lane = endedLane(answer(REFUSED, WORKED));
    await lane.collect();
    const barred = (restMinutes: number, minutesLater = 0) => seatBarResolver({
      freeSeatBar: async () => [],
      seatCatalog: {
        readSeatCatalog: () => ({
          outcome: 'ok',
          catalog: {
            seats: [1, 2].map((n) => ({ id: `seat-${n}`, tool: 'opencode', model: `model-${n}` })),
            chains: { implementer: [{ seatId: 'seat-1' }, { seatId: 'seat-2' }] },
          },
        }),
      },
      attempts: lane.attemptRepo,
      restMinutes,
      nowIso: () => new Date(Date.now() + minutesLater * 60_000).toISOString(),
    })('wo-1', 'implementer');
    expect(await barred(60)).toEqual(['seat-1']);
    expect(await barred(60, 59)).toEqual(['seat-1']);
    expect(await barred(60, 61)).toEqual([]);
    expect(await barred(0)).toEqual([]);
  });

  it('keeps a lane that committed as done', async () => {
    const lane = endedLane(answer(REFUSED, WORKED));
    writeFileSync(join(lane.dir, 'lane.txt'), 'changed\n');
    commit(lane.dir);
    expect(await lane.collect()).toEqual({ outcome: 'done', stopReason: 'none' });
  });

  it('keeps an empty commit as no-commit', async () => {
    const lane = endedLane(answer(REFUSED, WORKED));
    commit(lane.dir, '--allow-empty');
    expect(await lane.collect()).toEqual(PLAIN);
  });

  it('leaves uncommitted and untracked files as they are', async () => {
    const lane = endedLane(answer(REFUSED, WORKED));
    writeFileSync(join(lane.dir, 'lane.txt'), 'half done\n');
    writeFileSync(join(lane.dir, 'new.txt'), 'new\n');
    expect(await lane.collect()).toEqual(LIMITED);
    expect(readFileSync(join(lane.dir, 'lane.txt'), 'utf8')).toBe('half done\n');
    expect(readFileSync(join(lane.dir, 'new.txt'), 'utf8')).toBe('new\n');
  });

  it('keeps a stop reason recorded before the collection', async () => {
    expect(await endedLane(answer(REFUSED), { recorded: 'length' }).collect()).toEqual({ outcome: 'no-commit', stopReason: 'length' });
  });

  it('stays no-commit for a lane that ended because its stop was asked for', async () => {
    expect(await endedLane(answer(REFUSED, WORKED), { stoppedByRequest: true }).collect()).toEqual(PLAIN);
  });

  it.each([
    ['a limit followed by work', answer(WORKED, REFUSED)],
    ['an earlier error of the session followed by a finished answer',
      answer(answered([], 'stop')).replace('"outcome":"failed"', `"outcome":"failed","error":${JSON.stringify(LIMIT)}`)],
    ['the record quoted in an answer', answer(answered([{ type: 'text', text: JSON.stringify(REFUSED) }], 'stop'))],
    ['the record quoted in a tool result', answer(answered([{ type: 'tool', name: 'read', state: { status: 'completed', content: [{ type: 'text', text: JSON.stringify(REFUSED) }] } }]))],
    ['a billing error quoted in an answer', answer(answered([{ type: 'text', text: JSON.stringify(refusedWith(BILLING)) }], 'stop'))],
    ['a billing error quoted in a tool result', answer(answered([{ type: 'tool', name: 'read', state: { status: 'completed', content: [{ type: 'text', text: JSON.stringify(refusedWith(BILLING)) }] } }]))],
    ['another error of the provider', answer({ ...REFUSED, error: { type: 'provider.invalid-request', message: 'Bad request', status: 400 } })],
    ['the record of another session', answer(REFUSED).replace(SESSION, 'ses_example2')],
    ['a session without an answer', answer()],
    ['a server that cannot be read', null],
  ])('stays no-commit for %s', async (_, served) => {
    expect(await endedLane(served).collect()).toEqual(PLAIN);
  });

  it.each<[string, (read: ReadUsageResult) => ReadUsageResult]>([
    ['names another session', (read) => ({ ...read, usage: { ...read.usage, sessionId: 'ses_example2' } })],
    ['says that it failed', (read) => ({ outcome: 'unavailable', usage: read.usage })],
  ])('stays no-commit when the usage read %s', async (_, reread) => {
    expect(await endedLane(answer(REFUSED), { reread }).collect()).toEqual(PLAIN);
  });

  it('stays no-commit when another attempt names the same session', async () => {
    expect(await endedLane(answer(REFUSED), { sharedSession: true }).collect()).toEqual(PLAIN);
  });

  it('takes the record from the server only, not from a file in the lane folder', async () => {
    const lane = endedLane(answer(WORKED));
    mkdirSync(join(lane.dir, '.lane'));
    writeFileSync(join(lane.dir, '.lane', `ocm-run.${SESSION}.log`), JSON.stringify({ type: 'error', sessionID: SESSION, error: LIMIT }) + '\n');
    expect(await lane.collect()).toEqual(PLAIN);
  });

  it.each<[string, unknown]>([
    ['status 402, whose type reads as a limit', { type: 'provider.quota', status: 402 }],
    ['status 400 with the credit message', BILLING],
    ['status 400 with the credit message and a type that reads as a limit', { ...BILLING, type: 'provider.quota' }],
    ['the older shape', { name: 'APIError', data: { message: 'INSUFFICIENT CREDIT remaining', statusCode: 400 } }],
    ['the code of the provider', { ...BILLING, message: 'insufficient_quota' }],
    ['a general message beside the older shape', { ...BILLING, message: 'Bad request', data: { message: CREDIT } }],
  ])('records a billing refusal as payment: %s', async (_, error) => {
    expect(await endedLane(answer(refusedWith(error), WORKED)).collect()).toEqual(PAYMENT);
  });

  it('a fix round refused for billing adds no result', async () => {
    expect(await endedLane(answer(refusedWith(BILLING)), { fix: true }).collect()).toEqual(PAYMENT);
  });

  it.each<[string, unknown]>([
    ['another message', refusedWith({ ...BILLING, message: 'Bad request' })],
    ['a billing message with status 500', refusedWith({ ...BILLING, status: 500 })],
    ['a billing message in the older shape with status 500', refusedWith({ name: 'APIError', data: { message: CREDIT, statusCode: 500 } })],
    ['a billing message without a status', refusedWith({ type: BILLING.type, message: CREDIT })],
    ['a status that is a text', refusedWith({ ...BILLING, status: '400' })],
    ['a message that is no text', refusedWith({ ...BILLING, message: [CREDIT] })],
    ['an answer without a finish', { ...refusedWith(BILLING), finish: undefined }],
    ['no error', refusedWith(null)],
    ['a list in place of the error', refusedWith([BILLING])],
    ['an array-like object in place of the error', refusedWith({ ...BILLING, length: 1 })],
    ['an array-like object with status 402 in place of the error', refusedWith({ length: 1, status: 402 })],
    ['an array-like object in place of the older data', refusedWith({ name: 'APIError', data: { length: 1, message: CREDIT, statusCode: 400 } })],
    ['an array-like object in place of the answer', { ...refusedWith(BILLING), length: 1 }],
    ['the error under reserved keys', refusedWith(JSON.parse(`{"__proto__":${JSON.stringify(BILLING)},"constructor":${JSON.stringify(BILLING)},"prototype":${JSON.stringify(BILLING)}}`))],
  ])('another bad request stays no-commit: %s', async (_, newest) => {
    expect(await endedLane(answer(newest)).collect()).toEqual(PLAIN);
  });

  it('keeps a lane that committed before a billing refusal', async () => {
    const lane = endedLane(answer(refusedWith(BILLING)));
    writeFileSync(join(lane.dir, 'lane.txt'), 'changed\n');
    commit(lane.dir);
    expect(await lane.collect()).toEqual({ outcome: 'done', stopReason: 'none' });
  });

  it('a billing refusal followed by work stays no-commit', async () => {
    expect(await endedLane(answer(WORKED, refusedWith(BILLING))).collect()).toEqual(PLAIN);
  });

  it.each([
    ['another bad request', answer(refusedWith({ ...BILLING, message: 'Bad request' })), PLAIN],
    ['a billing refusal', answer(refusedWith(BILLING)), PAYMENT],
    ['no error, so that of the session counts', answer(answered([], 'error')), LIMITED],
  ])('judges by the error of the newest answer: %s', async (_, served, expected) => {
    expect(await endedLane(withSessionError(served, LIMIT)).collect()).toEqual(expected);
  });

  it('still collects when the other attempts cannot be listed', async () => {
    expect(await endedLane(answer(refusedWith(BILLING)), { failing: 'list' }).collect()).toEqual(PLAIN);
  });

  it('still collects a fix round when its prior attempt cannot be read', async () => {
    expect(await endedLane(answer(refusedWith(BILLING)), { fix: true, failing: 'prior' }).collect()).toEqual({ outcome: 'done', stopReason: 'none' });
  });

  it('keeps an earlier stop reason over a billing refusal', async () => {
    const lane = endedLane(answer(refusedWith(BILLING)), { recorded: 'length' });
    expect(await lane.collect()).toEqual({ outcome: 'no-commit', stopReason: 'length' });
    expect(await lane.journaled()).toEqual([null]);
  });

  it.each([
    ['names a billing refusal', answer(refusedWith(BILLING)), 'payment'],
    ['names no stop reason for a rate limit', answer(REFUSED), null],
    ['names no stop reason for a normal end', answer(answered([], 'stop')), null],
  ])('the journal entry of the collection %s', async (_, served, expected) => {
    const lane = endedLane(served);
    await lane.collect();
    expect(await lane.journaled()).toEqual([expected]);
  });
});
