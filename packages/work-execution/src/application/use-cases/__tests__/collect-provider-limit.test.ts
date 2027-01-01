/**
 * A lane that ends on a provider's rate limit without a commit. Real git repositories and the real artifact adapter; the
 * output lines are recorded ones, with ids, account data and headers taken out.
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { StopReasonValue } from '../../../domain/value-objects/StopReason.vo.js';
import { AttemptArtifactAdapter } from '../../../infrastructure/adapters/AttemptArtifactAdapter.adapter.js';
import { AttemptRepositoryAdapter } from '../../../infrastructure/adapters/AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../../../infrastructure/adapters/ExecutionJournalAdapter.adapter.js';
import type { AttemptArtifactPort } from '../../ports/out/AttemptArtifactPort.out-port.js';
import type { CommandExecutorPort } from '../../ports/out/CommandExecutorPort.out-port.js';
import { CollectAttemptArtifactsUseCase } from '../CollectAttemptArtifactsUseCase.use-case.js';
import { seatBarResolver } from '../seat-bar.js';

const SESSION = 'ses_example1';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

const LIMIT = String.raw`"error":{"type":"provider.rate-limit","message":"Rate limit exceeded: free-models-per-day. ","status":429,"response":{"body":"{\"error\":{\"message\":\"Rate limit exceeded: free-models-per-day. \",\"code\":429}}"}}`;
const START = `{"type":"step_start","timestamp":1798823499142,"sessionID":"${SESSION}","part":{"type":"step-start"}}`;
const RETRY = `{"type":"retry","timestamp":1798823575396,"sessionID":"${SESSION}","messageID":"msg_example1","attempt":11,"nextRetryAt":1798823586441,${LIMIT}}`;
const ERROR = `{"type":"error","timestamp":1798823587510,"sessionID":"${SESSION}",${LIMIT}}`;
const textPart = (text: string) =>
  JSON.stringify({ type: 'text', timestamp: 1798823587600, sessionID: SESSION, part: { type: 'text', text } });
const toolPart = (output: string) =>
  JSON.stringify({ type: 'tool_use', timestamp: 1798823587600, sessionID: SESSION, part: { type: 'tool', tool: 'read', state: { status: 'completed', output } } });
const output = (...lines: string[]) => lines.map((line) => line + '\n').join('');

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

/** An ended lane whose session wrote `log` (none: no file), and its collection. */
function endedLane(log: string | null, recorded: StopReasonValue = 'none') {
  const dir = mkdtempSync(join(tmpdir(), 'provider-limit-'));
  roots.push(dir);
  execFileSync('git', ['-C', dir, 'init', '--quiet'], { env: GIT_ENV });
  writeFileSync(join(dir, 'lane.txt'), 'base\n');
  const baseCommit = commit(dir);
  mkdirSync(join(dir, '.lane'));
  const logPath = join(dir, '.lane', `ocm-run.${SESSION}.log`);
  if (log !== null) {
    writeFileSync(logPath, log);
  }
  const attemptRepo = new AttemptRepositoryAdapter();
  const completionReceipt = {
    attemptId: 'attempt-1', sessionId: SESSION, endedAtIso: '2027-01-01T12:00:00.000Z',
    authoritative: true as const, exitStatus: null, stoppedByRequest: false,
  };
  const attempt: AttemptRecord = {
    id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: dir,
    baseCommit, state: 'ended', outcome: null, briefDigest: 'digest-1', briefPackagePath: '.lane/brief.md',
    sessionId: SESSION, completionReceipt, artifacts: null, stopReason: recorded,
    seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'seat-1', model: 'model-1', tool: 'opencode', variant: null, agent: null },
    createdAtIso: '2027-01-01T11:00:00.000Z', updatedAtIso: '2027-01-01T12:00:00.000Z',
  };
  return {
    dir, logPath, attemptRepo,
    collect: async () => {
      await attemptRepo.saveAttempt(attempt);
      const real = new AttemptArtifactAdapter({ executor });
      // Without the sealing of the manifest, which is not looked at here.
      const artifactPort: AttemptArtifactPort = {
        verifyIgnoredPaths: real.verifyIgnoredPaths.bind(real),
        placeFrozenBrief: real.placeFrozenBrief.bind(real),
        collectCompletedAttemptArtifacts: real.collectCompletedAttemptArtifacts.bind(real),
        readChangedPaths: real.readChangedPaths.bind(real),
        sessionEndedOnRateLimit: real.sessionEndedOnRateLimit.bind(real),
      };
      const result = await new CollectAttemptArtifactsUseCase({ attemptRepo, journal: new ExecutionJournalAdapter(), artifactPort })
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
  it('records the limit as the stop reason when there is no commit', async () => {
    expect(await endedLane(output(START, RETRY, ERROR)).collect()).toEqual(LIMITED);
  });

  it('finds the record at the end of an output longer than the part that is read', async () => {
    expect(await endedLane(output(toolPart('x'.repeat(200_000)), RETRY, ERROR)).collect()).toEqual(LIMITED);
  });

  it('rests the seat when refused seats rest, and only then', async () => {
    const lane = endedLane(output(START, RETRY, ERROR));
    await lane.collect();
    const barred = (restMinutes: number) => seatBarResolver({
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
      nowIso: () => new Date().toISOString(),
    })('wo-1', 'implementer');
    expect(await barred(60)).toEqual(['seat-1']);
    expect(await barred(0)).toEqual([]);
  });

  it('keeps a lane that committed as done', async () => {
    const lane = endedLane(output(START, RETRY, ERROR));
    writeFileSync(join(lane.dir, 'lane.txt'), 'changed\n');
    commit(lane.dir);
    expect(await lane.collect()).toEqual({ outcome: 'done', stopReason: 'none' });
  });

  it('keeps an empty commit as no-commit', async () => {
    const lane = endedLane(output(START, RETRY, ERROR));
    commit(lane.dir, '--allow-empty');
    expect(await lane.collect()).toEqual(PLAIN);
  });

  it('keeps a stop reason recorded before the collection', async () => {
    expect(await endedLane(output(ERROR), 'length').collect()).toEqual({ outcome: 'no-commit', stopReason: 'length' });
  });

  it.each([
    ['a limit followed by work', output(RETRY, ERROR, START, textPart('done'))],
    ['a retry that was not given up', output(START, RETRY)],
    ['the record quoted in an answer', output(START, textPart(ERROR))],
    ['the record quoted in a tool result', output(START, toolPart(output(ERROR)))],
    ['the record of another session', output(ERROR.replace(SESSION, 'ses_example2'))],
    ['another error of the provider', output(ERROR.replace('provider.rate-limit', 'provider.invalid-request').replace('"status":429', '"status":400'))],
    ['a record without its line end', ERROR],
    ['an empty output', ''],
    ['no output', null],
  ])('stays no-commit for %s', async (_, log) => {
    expect(await endedLane(log).collect()).toEqual(PLAIN);
  });

  it('does not follow a link in place of the output', async () => {
    const lane = endedLane(null);
    writeFileSync(join(lane.dir, 'elsewhere.log'), output(ERROR));
    symlinkSync(join(lane.dir, 'elsewhere.log'), lane.logPath);
    expect(await lane.collect()).toEqual(PLAIN);
  });
});
