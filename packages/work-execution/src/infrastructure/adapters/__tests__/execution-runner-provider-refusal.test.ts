import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  ExecutionRunnerAdapter,
  classifyProviderRefusalLog,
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
  it('carries a closed billing code, never the provider text', async () => {
    const { result, asked } = await start(log(400, 'Your credit balance is too low to access the API'));
    expect(asked).toEqual([sid]);
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'provider-billing' });
  });

  it.each([
    [401, 'x', 'provider-auth'],
    [429, 'x', 'provider-rate-limit'],
    [500, 'x', 'provider-refusal'],
  ])('status %i maps to %s', async (status, message, code) => {
    const { result } = await start(log(status, message));
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: code });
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
