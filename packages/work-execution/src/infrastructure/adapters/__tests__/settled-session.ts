import type { SubprocessRunner } from '../ExecutionRunnerAdapter.adapter.js';

/** What `ocm-run --usage <id>` prints for a session whose last turn ended with no work left behind. */
export function settledSessionOutput(sessionId: string): string {
  const session = { data: { id: sessionId, outcome: 'succeeded' } };
  const messages = {
    data: [
      { id: 'msg_2', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_1', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'done' }] },
    ],
  };
  return `${JSON.stringify(session)}\n${JSON.stringify(messages)}\n`;
}

/** `inner`, with every read of a session's messages answered as settled and not passed on. */
export function withSettledSession(inner: SubprocessRunner): SubprocessRunner {
  return async (command, args, env) =>
    args[0] === '--usage'
      ? { exitCode: 0, stdout: settledSessionOutput(String(args[1])), stderr: '' }
      : inner(command, args, env);
}
