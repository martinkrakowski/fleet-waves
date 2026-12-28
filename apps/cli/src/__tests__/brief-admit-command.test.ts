// The `brief admit` CLI command: one request, one use-case call, the result
// returned unchanged. A malformed invocation exits 2 before the use case;
// only a `ready` verdict exits 0.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AdmitBriefRequest, AdmitBriefResult } from '@fleet/work-execution';

import { runCli } from '../index.js';
import { briefCommands } from '../commands/brief.js';
import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';

const COMMIT = 'a'.repeat(40);

const PAYLOAD: Readonly<Record<string, unknown>> = {
  workOrderId: 'wo-1',
  repositoryPath: '/repo',
  baseCommit: COMMIT,
  dispatch: 'dispatch text',
  notes: 'notes text',
};

async function admit(payload: Record<string, unknown>, result: AdmitBriefResult) {
  const calls: AdmitBriefRequest[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const runtime = {
    execution: {
      admitBrief: {
        execute: (request: AdmitBriefRequest) => {
          calls.push(request);
          return Promise.resolve(result);
        },
      },
    },
  } as unknown as FleetCliRuntime;
  const exitCode = await runCli(
    ['brief', 'admit', '--json', JSON.stringify(payload)],
    { stdout: (t) => stdout.push(t), stderr: (t) => stderr.push(t) },
    runtime,
  );
  return { exitCode, calls, stdout: stdout.join(''), stderr: stderr.join('') };
}

const READY: AdmitBriefResult = { outcome: 'ready', verdict: 'ready', reason: 'admitted' };

function without(key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(PAYLOAD).filter(([name]) => name !== key));
}

async function expectUsageError(payload: Record<string, unknown>, field: string): Promise<void> {
  const run = await admit(payload, READY);
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain(`--${field}`);
  expect(run.stdout).toBe('');
  expect(run.calls).toHaveLength(0);
}

describe('brief admit', () => {
  it('a missing work order id exits 2', async () => {
    await expectUsageError(without('workOrderId'), 'workOrderId');
  });

  it('a missing, blank, null or non-string required field exits 2', async () => {
    for (const field of ['workOrderId', 'repositoryPath', 'baseCommit', 'dispatch', 'notes']) {
      await expectUsageError(without(field), field);
      for (const bad of ['  ', null, 7]) {
        await expectUsageError({ ...PAYLOAD, [field]: bad }, field);
      }
    }
  });

  it('a base commit that is not lowercase hex exits 2', async () => {
    for (const baseCommit of ['abc', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(65), `${COMMIT}\n`]) {
      await expectUsageError({ ...PAYLOAD, baseCommit }, 'baseCommit');
    }
  });

  it('batch ids that are not an array of strings exit 2', async () => {
    for (const batchIds of ['A-1', null, { length: 1, 0: 'A-1' }, ['A-1', 2]]) {
      await expectUsageError({ ...PAYLOAD, batchIds }, 'batchIds');
    }
  });

  it('a candidate notes value that is not a string exits 2', async () => {
    await expectUsageError({ ...PAYLOAD, candidateNotes: null }, 'candidateNotes');
  });

  it('the request carries the named fields unchanged and ignores other keys', async () => {
    const full = {
      ...PAYLOAD,
      dispatch: ` ${'d'.repeat(70_000)} `,
      candidateNotes: 'candidate text',
      batchIds: ['B-2', 'A-1'],
    };
    const run = await admit({ ...full, extra: 'ignored' }, READY);
    expect(run.calls).toEqual([full]);
  });

  it('absent optional fields send an empty batch and no candidate notes', async () => {
    const run = await admit({ ...PAYLOAD }, READY);
    expect(run.calls).toStrictEqual([{ ...PAYLOAD, batchIds: [] }]);
  });

  it('a blocked result exits 1', async () => {
    const run = await admit({ ...PAYLOAD }, { outcome: 'blocked', verdict: 'needs-owner', reason: 'check-needs-owner' });
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ verdict: 'needs-owner' });
  });

  it('an unknown result exits 1', async () => {
    const run = await admit({ ...PAYLOAD }, { outcome: 'unknown', verdict: 'unknown', reason: 'store-unreadable' });
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: 'unknown', verdict: 'unknown' });
  });

  it('a ready result exits 0', async () => {
    const run = await admit({ ...PAYLOAD }, READY);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(READY);
    expect(run.calls).toHaveLength(1);
  });

  it('the brief command map lists admit', () => {
    expect(Object.keys(briefCommands).sort()).toEqual(['admit', 'author', 'backlog', 'on-main', 'prepare']);
  });

  it('the composed runtime stores a record and does not admit a brief it cannot check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brief-admit-'));
    try {
      const stdout: string[] = [];
      const exitCode = await runCli(
        ['brief', 'admit', '--json', JSON.stringify({ ...PAYLOAD, repositoryPath: join(dir, 'absent') })],
        { stdout: (t) => stdout.push(t), stderr: () => undefined },
        createFleetCliRuntime({ stateDir: dir }),
      );
      const result = JSON.parse(stdout.join('')) as AdmitBriefResult;
      expect(exitCode).toBe(1);
      expect(result.outcome).not.toBe('ready');
      expect(result.base).toBe(COMMIT);
      expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(dir, 'brief-admissions.json'), 'utf8')).toContain(String(result.digest));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
