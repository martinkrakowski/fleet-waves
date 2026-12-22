import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ExecutionRunnerAdapter,
  classifyProviderRefusalLog,
  readDetachedStartLogIn,
} from '../ExecutionRunnerAdapter.adapter';

type AdapterOptions = NonNullable<ConstructorParameters<typeof ExecutionRunnerAdapter>[0]>;
type StartRequest = Parameters<ExecutionRunnerAdapter['startSession']>[0];
type SubprocessRunner = NonNullable<AdapterOptions['runSubprocess']>;

const request: StartRequest = {
  attemptId: 'att-1',
  worktreePath: '/tmp/fleet-test-worktree',
  briefPackagePath: '/tmp/fleet-test-worktree/.lane/brief.md',
  baseCommit: 'abc123',
  stepLimit: 50,
  timeLimitSeconds: 3600,
  modelAssignment: { model: 'provider/model' },
  requiredCapabilities: {
    source: 'legacy-asserted',
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  },
};

const sid = 'ses_abc123';
const abortedStderr =
  `ocm-run: session ${sid} did not appear within 60 s; aborting it\nocm-run: aborted the session ${sid}\n`;

function log(status: number, message: string): string {
  return [
    `{"type":"step_start","sessionID":"${sid}"}`,
    JSON.stringify({ type: 'error', error: { type: 'provider.invalid-request', message, status } }),
  ].join('\n');
}

async function start(detached: string | null | Error) {
  const results = [
    { exitCode: 1, stdout: '', stderr: abortedStderr },
    { exitCode: 0, stdout: 'nothing running', stderr: '' },
  ];
  let cursor = 0;
  const runSubprocess: SubprocessRunner = async () => results[Math.min(cursor++, 1)]!;
  const asked: string[] = [];
  const adapter = new ExecutionRunnerAdapter({
    runSubprocess,
    readDetachedStartLog: async (id) => {
      asked.push(id);
      if (detached instanceof Error) throw detached;
      return detached;
    },
  });
  return { result: await adapter.startSession(request), asked };
}

describe('ExecutionRunnerAdapter: provider refusal of an aborted start', () => {
  it('keeps the generic code and does not read the detached log for a billing refusal in it', async () => {
    const { result, asked } = await start(log(400, 'Your credit balance is too low to access the API'));
    expect(asked).toEqual([]);
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
  });

  it.each([
    [401, 'x'],
    [429, 'x'],
  ])('status %i does not read the detached log', async (status, message) => {
    const { result, asked } = await start(log(status, message));
    expect(asked).toEqual([]);
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
  });

  it('status 500 or an error with no status keeps the generic code', async () => {
    for (const detached of [log(500, 'x'), `{"type":"error","error":{"message":"x"}}`]) {
      const { result } = await start(detached);
      expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
    }
  });

  it('text quoted inside other events never classifies', () => {
    const quoted = JSON.stringify({
      type: 'text',
      part: { text: 'Your credit balance is too low', error: { status: 429, message: 'credit balance' } },
    });
    expect(classifyProviderRefusalLog(quoted, types.isProxy)).toBeNull();
    const tool = JSON.stringify({ type: 'tool_result', output: '{"type":"error","error":{"status":401}}' });
    expect(classifyProviderRefusalLog(tool, types.isProxy)).toBeNull();
  });

  it('keeps the generic code when the log is missing or unreadable', async () => {
    for (const detached of [null, new Error('denied')]) {
      const { result } = await start(detached);
      expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
    }
  });

  it('classifier is bounded: oversize lines, non-error events and bad JSON give null', () => {
    expect(classifyProviderRefusalLog('{"type":"step_start"}\nnot json', types.isProxy)).toBeNull();
    expect(classifyProviderRefusalLog('{"type":"error","error":{"status":429,"message":"' + 'a'.repeat(5000) + '"}}', types.isProxy)).toBeNull();
  });
});

describe('the default detached-log reader', () => {
  const uid = process.getuid!();
  const fresh = () => mkdtempSync(join(tmpdir(), 'h2s-'));

  it('reads one regular file of the right owner', async () => {
    const dir = fresh();
    writeFileSync(join(dir, `ocm-run.${sid}.AAAA`), 'hello');
    expect(await readDetachedStartLogIn(dir, sid, uid)).toBe('hello');
  });

  it('refuses a symlink, a foreign owner, two matches, an oversize file and a FIFO', async () => {
    const link = fresh();
    writeFileSync(join(link, 'real'), 'x');
    symlinkSync(join(link, 'real'), join(link, `ocm-run.${sid}.L`));
    expect(await readDetachedStartLogIn(link, sid, uid)).toBeNull();

    const foreign = fresh();
    writeFileSync(join(foreign, `ocm-run.${sid}.F`), 'x');
    expect(await readDetachedStartLogIn(foreign, sid, uid + 1)).toBeNull();

    const two = fresh();
    writeFileSync(join(two, `ocm-run.${sid}.A`), 'x');
    writeFileSync(join(two, `ocm-run.${sid}.B`), 'x');
    expect(await readDetachedStartLogIn(two, sid, uid)).toBeNull();

    const big = fresh();
    writeFileSync(join(big, `ocm-run.${sid}.Z`), 'x'.repeat(70_000));
    expect(await readDetachedStartLogIn(big, sid, uid)).toBeNull();

    const fifo = fresh();
    execFileSync('mkfifo', [join(fifo, `ocm-run.${sid}.P`)]);
    expect(await readDetachedStartLogIn(fifo, sid, uid)).toBeNull();

    expect(await readDetachedStartLogIn(join(link, 'missing'), sid, uid)).toBeNull();
    expect(await readDetachedStartLogIn(fresh(), 'not-a-session', uid)).toBeNull();
    mkdirSync(join(fresh(), 'x'));
  });
});
