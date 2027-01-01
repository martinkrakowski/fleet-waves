/**
 * A lane that ends on a provider's rate limit without a commit. Real git repositories and the real artifact adapter; the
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
const WORKED = answered([{ type: 'text', text: 'I read the file first.' }]);
/** What the server answers for a session whose messages are `newestFirst`. */
const answer = (...newestFirst: readonly unknown[]) =>
  [session(SESSION), { data: newestFirst, cursor: {} }, { data: [], cursor: {} }].map((line) => JSON.stringify(line) + '\n').join('');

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
  /** Changes what the usage port answers, after the real adapter read it. */
  readonly reread?: (read: ReadUsageResult) => ReadUsageResult;
}

/** An ended lane and its collection; `served` is the server's answer about its session (null: it cannot be read). */
function endedLane(served: string | null, { recorded = 'none', stoppedByRequest = false, sharedSession = false, reread = (read) => read }: EndedLaneOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'provider-limit-'));
  roots.push(dir);
  execFileSync('git', ['-C', dir, 'init', '--quiet'], { env: GIT_ENV });
  writeFileSync(join(dir, 'lane.txt'), 'base\n');
  const baseCommit = commit(dir);
  const attemptRepo = new AttemptRepositoryAdapter();
  const completionReceipt = {
    attemptId: 'attempt-1', sessionId: SESSION, endedAtIso: '2027-01-01T12:00:00.000Z',
    authoritative: true as const, exitStatus: null, stoppedByRequest,
  };
  const attempt: AttemptRecord = {
    id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: dir,
    baseCommit, state: 'ended', outcome: null, briefDigest: 'digest-1', briefPackagePath: '.lane/brief.md',
    sessionId: SESSION, completionReceipt, artifacts: null, stopReason: recorded,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    createdAtIso: '2027-01-01T11:00:00.000Z', updatedAtIso: '2027-01-01T12:00:00.000Z',
  };
  return {
    dir, attemptRepo,
    collect: async () => {
      if (sharedSession) {
        await attemptRepo.saveAttempt({ ...attempt, id: 'attempt-0', state: 'cancelled' });
      }
      await attemptRepo.saveAttempt(attempt);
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
      const result = await new CollectAttemptArtifactsUseCase({ attemptRepo, journal: new ExecutionJournalAdapter(), artifactPort, usage: { readUsage: async (request) => reread(await usage.readUsage(request)) } })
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
});
