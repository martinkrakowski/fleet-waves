import { describe, expect, test } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunErrorCode,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  OrchestratorModelPort,
  OrchestratorModelResult,
} from '../../application/ports/out/OrchestratorModelPort.out-port.js';
import { AgyOrchestratorModelAdapter } from './AgyOrchestratorModelAdapter.adapter.js';
import { OpencodeOrchestratorModelAdapter } from './OpencodeOrchestratorModelAdapter.adapter.js';

/**
 * One contract, two ports: the agy and the opencode orchestrator model ports
 * must answer alike for the same situations. Each case is run against both,
 * through a fake executor; nothing here starts a process or reaches a host.
 */

interface Reply {
  readonly exitCode: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly errorCode?: CommandRunErrorCode;
  readonly throws?: boolean;
}

class RecordingExecutor implements CommandExecutorPort {
  readonly calls: Array<{ argv: readonly string[]; options: CommandRunOptions | undefined }> = [];

  constructor(private readonly reply: Reply) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv: [...argv], options });
    if (this.reply.throws === true) throw new Error('the host is unreachable');
    return {
      exitCode: this.reply.exitCode,
      signal: null,
      stdout: this.reply.stdout ?? '',
      stderr: this.reply.stderr ?? '',
      ...(this.reply.errorCode === undefined ? {} : { errorCode: this.reply.errorCode }),
    };
  }
}

/** What differs between the ports: how each one is built and how its answers look on the wire. */
interface Harness {
  readonly name: string;
  readonly make: (executor: CommandExecutorPort, seatTimeoutMs: number) => OrchestratorModelPort;
  readonly answered: (text: string) => Reply;
  readonly emptyAnswer: readonly Reply[];
  readonly failedWith: (stderr: string) => Reply;
}

const AGY_EMPTY_LINE = 'agy-run: agy returned an EMPTY response; that is a failed run, never a clean result';

const AGY: Harness = {
  name: 'agy',
  make: (executor, seatTimeoutMs) =>
    new AgyOrchestratorModelAdapter({
      seatId: 'seat',
      model: 'claude-sonnet-5-5-high',
      scratchDir: '/lane/scratch',
      executor,
      writeBrief: async () => undefined,
      timeoutMs: seatTimeoutMs,
    }),
  answered: (text) => ({ exitCode: 0, stdout: JSON.stringify({ response: text }) }),
  emptyAnswer: [
    { exitCode: 1, stderr: AGY_EMPTY_LINE },
    { exitCode: 0, stdout: '{"response":""}' },
  ],
  failedWith: (stderr) => ({ exitCode: 1, stderr }),
};

const READ_ONLY = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
];

const OPENCODE: Harness = {
  name: 'opencode',
  make: (executor, seatTimeoutMs) =>
    new OpencodeOrchestratorModelAdapter({
      seatId: 'seat',
      model: 'openrouter/minimax/minimax-m3.1-flash',
      agent: 'orchestrator-tick',
      scratchDir: '/lane/scratch',
      host: { transport: 'ssh', sshAlias: 'lane-host', remotePort: 4_096, authFile: '/run/auth.env' },
      executor,
      writeSnapshot: async () => undefined,
      timeoutMs: seatTimeoutMs,
      readAgents: async () => ({ data: [{ id: 'orchestrator-tick', permissions: READ_ONLY }] }),
      sleep: async () => undefined,
    }),
  answered: (text) => ({
    exitCode: 0,
    stdout: `${JSON.stringify({ type: 'text', text })}\n${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } })}\n`,
  }),
  emptyAnswer: [
    { exitCode: 0, stdout: `${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1, output: 1 } } })}\n` },
    { exitCode: 0, stdout: `${JSON.stringify({ type: 'text', text: '   ' })}\n` },
  ],
  failedWith: (stderr) => ({ exitCode: 1, stderr }),
};

const SEAT_BUDGET_MS = 10 * 60 * 1000;

function request(timeoutMs: number = SEAT_BUDGET_MS) {
  return { tickId: 'tick-1', prompt: 'Propose the next actions.', snapshotText: '{"runs":[]}', timeoutMs };
}

async function ask(harness: Harness, reply: Reply, timeoutMs?: number): Promise<{
  readonly result: OrchestratorModelResult;
  readonly executor: RecordingExecutor;
}> {
  const executor = new RecordingExecutor(reply);
  const result = await harness.make(executor, SEAT_BUDGET_MS).ask(request(timeoutMs));
  return { result, executor };
}

function reasonOf(result: OrchestratorModelResult): string {
  return result.kind === 'answered' ? 'answered' : result.reason;
}

describe.each([AGY, OPENCODE])('the $name orchestrator model port', (harness) => {
  test('answers with the model text', async () => {
    const { result } = await ask(harness, harness.answered('a proposal'));
    expect(result.kind).toBe('answered');
    if (result.kind === 'answered') expect(result.text).toBe('a proposal');
  });

  test('types an executor that throws, and a spawn error, as transport', async () => {
    expect(reasonOf((await ask(harness, { exitCode: null, throws: true })).result)).toBe('transport');
    expect(reasonOf((await ask(harness, { exitCode: null, errorCode: 'spawn-error' })).result)).toBe('transport');
  });

  test('types a spent budget as timeout and an output overflow as refused', async () => {
    expect(reasonOf((await ask(harness, { exitCode: null, errorCode: 'timeout' })).result)).toBe('timeout');
    expect(reasonOf((await ask(harness, { exitCode: null, errorCode: 'max-buffer' })).result)).toBe('refused');
  });

  test('types every empty answer as empty', async () => {
    for (const reply of harness.emptyAnswer) {
      expect(reasonOf((await ask(harness, reply)).result)).toBe('empty');
    }
  });

  test('refuses an answer over 1 MiB and accepts one of exactly 1 MiB', async () => {
    const limit = 'a'.repeat(1024 * 1024);
    expect(reasonOf((await ask(harness, harness.answered(limit))).result)).toBe('answered');
    expect(reasonOf((await ask(harness, harness.answered(`${limit}a`))).result)).toBe('refused');
  });

  test('counts a quota status on a failed run only, never on a clean run', async () => {
    expect(reasonOf((await ask(harness, harness.failedWith('request failed: status 429'))).result)).toBe('quota');
    expect(reasonOf((await ask(harness, harness.failedWith('HTTP/1.1 402 Payment Required'))).result)).toBe('quota');
    const clean = { ...harness.answered('a proposal'), stderr: 'upstream said status 429 once' };
    expect(reasonOf((await ask(harness, clean)).result)).toBe('answered');
  });

  test('never runs longer than the caller bound and never raises it', async () => {
    const { result, executor } = await ask(harness, harness.answered('a proposal'), 90_000);
    if (executor.calls.length === 0) {
      expect(reasonOf(result)).toBe('refused');
    } else {
      expect(executor.calls[0]?.options?.timeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(90_000);
    }
    const short = await ask(harness, harness.answered('a proposal'), 30_000);
    if (short.executor.calls.length === 0) {
      expect(reasonOf(short.result)).toBe('refused');
    } else {
      expect(short.executor.calls[0]?.options?.timeoutMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(30_000);
    }
  });
});
