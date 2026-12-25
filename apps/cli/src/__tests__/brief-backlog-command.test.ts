// The `brief backlog` CLI command: one use-case call, the result returned
// unchanged, exit 0 for a report and 1 for an unknown one.

import { describe, expect, it } from 'vitest';

import type { ReportAdmissionBacklogResult } from '@fleet/work-execution';

import { runCli } from '../index.js';
import { briefCommands } from '../commands/brief.js';
import { CliUsageError, type Payload } from '../commands/payload.js';
import type { FleetCliRuntime } from '../composition.js';

const REPORT: ReportAdmissionBacklogResult = {
  outcome: 'reported',
  counts: { ready: 0, 'done-evidence': 0, 'stale-facts': 0, format: 0, 'needs-owner': 0, unknown: 0 },
};

function stub(result: ReportAdmissionBacklogResult) {
  const calls: unknown[][] = [];
  const runtime = {
    execution: {
      reportAdmissionBacklog: {
        execute: (...args: unknown[]) => {
          calls.push(args);
          return Promise.resolve(result);
        },
      },
    },
  } as unknown as FleetCliRuntime;
  return { calls, runtime };
}

async function backlog(result: ReportAdmissionBacklogResult, args: readonly string[] = []) {
  const { calls, runtime } = stub(result);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(
    ['brief', 'backlog', ...args],
    { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) },
    runtime,
  );
  return { exitCode, calls, stdout: stdout.join(''), stderr: stderr.join('') };
}

describe('brief backlog', () => {
  it('a report exits 0', async () => {
    const run = await backlog(REPORT);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(REPORT);
    expect(run.calls).toEqual([[]]);
  });

  it('an unknown report exits 1', async () => {
    const result: ReportAdmissionBacklogResult = { outcome: 'unknown', reason: 'store-unreadable' };
    const run = await backlog(result);
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toEqual(result);
  });

  it('an unknown payload key is ignored', async () => {
    const run = await backlog(REPORT, ['--json', '{"extra":1}']);
    expect(run.exitCode).toBe(0);
    expect(run.calls).toEqual([[]]);
  });

  it('a payload that is not a JSON object exits 2 before the use case', async () => {
    const notAnObject = '--json payload must be a JSON object';
    for (const [raw, message] of [
      ['{', '--json payload is not valid JSON'],
      ['null', notAnObject],
      ['[]', notAnObject],
      ['7', notAnObject],
      ['"text"', notAnObject],
    ] as const) {
      const run = await backlog(REPORT, ['--json', raw]);
      expect(run.exitCode).toBe(2);
      expect(run.stderr).toContain(message);
      expect(run.stdout).toBe('');
      expect(run.calls).toHaveLength(0);
    }
  });

  it('a payload over the driver bound exits 2 before the use case', async () => {
    const run = await backlog(REPORT, ['--json', JSON.stringify({ extra: 'x'.repeat(131_072) })]);
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('larger than');
    expect(run.calls).toHaveLength(0);
  });

  it('a handler payload that is not a plain object throws a usage error', async () => {
    for (const payload of [undefined, null, [], 'text', 7]) {
      const { calls, runtime } = stub(REPORT);
      const handled = async () => briefCommands.backlog!(payload as unknown as Payload, runtime);
      await expect(handled()).rejects.toThrow(CliUsageError);
      expect(calls).toHaveLength(0);
    }
  });
});
