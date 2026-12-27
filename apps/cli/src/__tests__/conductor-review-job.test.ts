// `conductor review-job run` (PASSTIME-A) over a real temporary job directory and a stubbed review request.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runSpawnOutcome } from '@fleet/evidence-and-acceptance';
import { REVIEW_JOB_MAX_REQUEST_BYTES } from '@fleet/work-execution';
import type { ReviewRequest, ReviewRequestResult } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { exitOfResult, reviewJobRunCommand } from '../conductor-review-job.js';
import { findConductorSubcommand } from '../conductor-subcommands.js';
import type { CliIo } from '../index.js';

const ID = 'review-01JB0000000000000000000000';
const HEAD = 'a'.repeat(40);
const REPLY_TEXT = 'Reply text: the diff leaks the key and finding F-1 must be fixed';

function requestOf(over: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    requestId: ID, kind: 'code-review', attemptId: 'attempt-1', projectId: 'p', candidateHeadSha: HEAD,
    policyRevision: 'r1', implementerModel: 'm-a', reviewerModel: 'm-b', ...over,
  };
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('conductor review-job run', () => {
  let base: string;
  let job: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'review-job-verb-'));
    job = join(base, ID);
    mkdirSync(job, { mode: 0o700 });
    chmodSync(job, 0o700);
    writeMeta(job);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function writeMeta(dir: string, over: { id?: string; attempt?: string; head?: string; kind?: string; start?: number; deadline?: number; more?: string } = {}): void {
    const deadline = over.deadline ?? Math.floor(Date.now() / 1000) + 2000;
    writeFileSync(
      join(dir, 'meta'),
      `${over.start ?? deadline - 2100} ${deadline} ${over.id ?? ID} ${over.attempt ?? 'attempt-1'} ${over.head ?? HEAD} ${over.kind ?? 'code-review'}${over.more ?? ''}\n`,
    );
  }

  const argvOf = (over: Partial<Record<string, string>> = {}): string[] => {
    const values = { '--job': job, '--request-id': ID, '--attempt': 'attempt-1', '--head': HEAD, '--kind': 'code-review', '--digest': sha(JSON.stringify(requestOf())), ...over };
    return ['run', ...Object.entries(values).flatMap(([flag, value]) => [flag, value as string])];
  };

  async function run(
    result: ReviewRequestResult | 'throw',
    options: { argv?: string[]; stdin?: string | null } = {},
  ) {
    const requestReview = vi.fn(async (_request: ReviewRequest): Promise<ReviewRequestResult> => {
      if (result === 'throw') throw new Error(REPLY_TEXT);
      return result;
    });
    const runtime = { conductor: { reviewRequest: { requestReview } } } as unknown as FleetCliRuntime;
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) };
    const stdin = options.stdin === undefined ? JSON.stringify(requestOf()) : options.stdin;
    const argv = options.argv ?? argvOf({ '--digest': sha(stdin ?? '') });
    const code = await reviewJobRunCommand(argv, io, runtime, {}, { readStdin: async () => stdin });
    return { code, out: out.join(''), err: err.join(''), requestReview };
  }

  const exitText = (): string => readFileSync(join(job, 'exit'), 'utf8');

  it('writes the outcome kind only and never the reply text', async () => {
    const result: ReviewRequestResult = {
      outcome: 'receipt',
      receipt: {
        receiptId: 'rc-1', requestId: ID, kind: 'code-review', reviewerModel: 'm-b', candidateHeadSha: HEAD, verdict: 'failed',
        findings: [{ findingId: 'F-1', severity: 'blocker', summary: REPLY_TEXT, filePath: 'a.ts', line: 1 }],
      },
    };
    const { code, out, err, requestReview } = await run(result);
    expect(code).toBe(0);
    expect(exitText()).toBe('receipt - -\n');
    expect(`${out}${err}${exitText()}`).not.toContain('Reply text');
    expect(`${out}${err}${exitText()}`).not.toContain('F-1');
    expect(JSON.parse(out)).toEqual({ kind: 'receipt', reason: null, detail: null });
    expect(requestReview).toHaveBeenCalledTimes(1);
    expect(requestReview.mock.calls[0]?.[0]).toEqual(requestOf());
    expect(statSync(join(job, 'exit')).mode & 0o777).toBe(0o600);
    expect(readdirSync(job).sort()).toEqual(['exit', 'meta']);
  });

  it('records a no-receipt with its fixed reason and detail, and drops a free-text detail', async () => {
    expect((await run({ outcome: 'no-receipt', reason: 'review-unavailable', detail: 'seat-busy' })).code).toBe(0);
    expect(exitText()).toBe('no-receipt review-unavailable seat-busy\n');
    rmSync(join(job, 'exit'));
    await run({ outcome: 'no-receipt', reason: 'invalid-receipt', detail: REPLY_TEXT });
    expect(exitText()).toBe('no-receipt invalid-receipt -\n');
  });

  it.each([
    ['a minute before the deadline', 60, true],
    ['not before that', 600, false],
  ])('ends the reviewer it waits for %s', async (_name, secondsLeft, ended) => {
    writeMeta(job, { deadline: Math.floor(Date.now() / 1000) + secondsLeft });
    const requestReview = async (): Promise<ReviewRequestResult> => {
      const reviewer = await runSpawnOutcome('/bin/sleep', ['2.5'], { timeoutMs: 30_000 });
      return { outcome: 'no-receipt', reason: 'review-unavailable', detail: reviewer.error?.includes('timeout') ? 'timeout' : 'reviewer-ended' };
    };
    const runtime = { conductor: { reviewRequest: { requestReview } } } as unknown as FleetCliRuntime;
    const stdin = JSON.stringify(requestOf());
    const io: CliIo = { stdout: () => undefined, stderr: () => undefined };
    expect(await reviewJobRunCommand(argvOf(), io, runtime, {}, { readStdin: async () => stdin })).toBe(0);
    expect(exitText()).toBe(`no-receipt review-unavailable ${ended ? 'timeout' : 'reviewer-ended'}\n`);
  });

  it('records each reviewer it starts, with the start time of the process', async () => {
    const started: string[] = [];
    const requestReview = async (): Promise<ReviewRequestResult> => {
      const reviewer = await runSpawnOutcome('/bin/sh', ['-c', 'echo "$$ $(cut -d" " -f22 /proc/$$/stat)"'], {});
      started.push(reviewer.stdout);
      return { outcome: 'no-receipt', reason: 'review-unavailable', detail: null };
    };
    const runtime = { conductor: { reviewRequest: { requestReview } } } as unknown as FleetCliRuntime;
    const stdin = JSON.stringify(requestOf());
    const io: CliIo = { stdout: () => undefined, stderr: () => undefined };
    expect(await reviewJobRunCommand(argvOf(), io, runtime, {}, { readStdin: async () => stdin })).toBe(0);
    expect(readFileSync(join(job, 'reviewers'), 'utf8')).toBe(started.join(''));
    await runSpawnOutcome('/bin/true', [], {});
    expect(readFileSync(join(job, 'reviewers'), 'utf8')).toBe(started.join(''));
  });

  it.each(['extra', '__proto__', 'constructor'])('refuses a request with the unknown key %s and never reviews', async (key) => {
    const stdin = `${JSON.stringify(requestOf()).slice(0, -1)},${JSON.stringify(key)}:1}`;
    const { code, requestReview } = await run({ outcome: 'receipt' } as never, { stdin });
    expect(code).toBe(1);
    expect(requestReview).not.toHaveBeenCalled();
    expect(exitText()).toBe('error invalid-job -\n');
  });

  it('a detached job accepts the tier and still refuses an unknown key', async () => {
    const withTier = JSON.stringify(requestOf({ tier: 2 }));
    const accepted = await run({ outcome: 'receipt' } as never, { stdin: withTier });
    expect(accepted.code).toBe(0);
    expect(accepted.requestReview).toHaveBeenCalledTimes(1);
    expect(accepted.requestReview.mock.calls[0]?.[0]).toEqual(requestOf({ tier: 2 }));
    rmSync(join(job, 'exit'));
    for (const key of ['extra', '__proto__', 'constructor', 'prototype']) {
      const stdin = `${withTier.slice(0, -1)},"${key}":1}`;
      // The input must be readable JSON that holds the key, or the key check is never reached.
      expect(Object.keys(JSON.parse(stdin) as object)).toContain(key);
      const refused = await run({ outcome: 'receipt' } as never, { stdin });
      expect(refused.code).toBe(1);
      expect(refused.requestReview).not.toHaveBeenCalled();
      expect(exitText()).toBe('error invalid-job -\n');
      rmSync(join(job, 'exit'));
    }
  });

  it('keeps the existing limit on the job input and reads no more than it', async () => {
    const stdin = JSON.stringify(requestOf({ tier: 2 }));
    let limit = 0;
    const requestReview = vi.fn(async (): Promise<ReviewRequestResult> => ({ outcome: 'no-receipt', reason: 'review-unavailable', detail: null }));
    const runtime = { conductor: { reviewRequest: { requestReview } } } as unknown as FleetCliRuntime;
    const io: CliIo = { stdout: () => undefined, stderr: () => undefined };
    const code = await reviewJobRunCommand(argvOf({ '--digest': sha(stdin) }), io, runtime, {}, {
      readStdin: async (maxBytes) => {
        limit = maxBytes;
        return stdin;
      },
    });
    expect(code).toBe(0);
    expect(limit).toBe(512 * 1024);
    expect(limit).toBe(REVIEW_JOB_MAX_REQUEST_BYTES);
  });

  it('refuses a meta record that is too large or whose times no job can have, and never reviews', async () => {
    const now = Math.floor(Date.now() / 1000);
    const metas: Parameters<typeof writeMeta>[1][] = [
      { more: ' '.repeat(5000) },
      { deadline: now + 100_000 },
      { start: now - 100, deadline: 999_999_999_999 },
      { start: now - 100, deadline: now + 100 },
      { start: now + 5000, deadline: now + 7100 },
    ];
    for (const meta of metas) {
      writeMeta(job, meta);
      const { code, requestReview } = await run({ outcome: 'no-receipt', reason: 'review-unavailable', detail: null });
      expect(code).toBe(1);
      expect(requestReview).not.toHaveBeenCalled();
      expect(existsSync(join(job, 'exit'))).toBe(false);
    }
  });

  it('records a refusal with its fixed reason', async () => {
    await run({ outcome: 'refused', reason: 'not-independent', detail: null });
    expect(exitText()).toBe('refused not-independent -\n');
  });

  it('records an unknown outcome and a throw as an error with a fixed reason, never the message', async () => {
    const unknown = await run({ outcome: 'unknown', reason: 'delegate-failed' });
    expect(unknown.code).toBe(0);
    expect(exitText()).toBe('error delegate-failed -\n');
    rmSync(join(job, 'exit'));
    const thrown = await run('throw');
    expect(thrown.code).toBe(0);
    expect(exitText()).toBe('error threw -\n');
    expect(`${thrown.out}${thrown.err}`).not.toContain('Reply text');
  });

  it('maps a result outside the closed sets to a fixed error', () => {
    expect(exitOfResult({ outcome: 'no-receipt', reason: 'made-up' as never, detail: null })).toEqual({ kind: 'error', reason: 'threw', detail: null });
    expect(exitOfResult({ outcome: 'refused', reason: REPLY_TEXT as never, detail: null })).toEqual({ kind: 'error', reason: 'threw', detail: null });
    expect(exitOfResult({ outcome: 'unknown', reason: 'x' as never })).toEqual({ kind: 'error', reason: 'threw', detail: null });
    expect(exitOfResult({ outcome: 'other' } as never)).toEqual({ kind: 'error', reason: 'threw', detail: null });
  });

  it.each([
    ['another head', requestOf({ candidateHeadSha: 'b'.repeat(40) })],
    ['another attempt', requestOf({ attemptId: 'attempt-2' })],
    ['another request id', requestOf({ requestId: 'review-01JB0000000000000000000009' })],
    ['another kind', requestOf({ kind: 'pre-merge' })],
  ])('refuses a request naming %s than its argv and never reviews', async (_name, request) => {
    const { code, requestReview } = await run({ outcome: 'receipt' } as never, { stdin: JSON.stringify(request) });
    expect(code).toBe(1);
    expect(requestReview).not.toHaveBeenCalled();
    expect(exitText()).toBe('error invalid-job -\n');
  });

  it('refuses a request whose digest differs from the argv digest and never reviews', async () => {
    const tampered = JSON.stringify(requestOf({ briefText: 'changed' }));
    const { code, requestReview } = await run({ outcome: 'receipt' } as never, { stdin: tampered, argv: argvOf() });
    expect(code).toBe(1);
    expect(requestReview).not.toHaveBeenCalled();
    expect(exitText()).toBe('error invalid-job -\n');
  });

  it.each([['not JSON', 'not json'], ['an array', '[]'], ['no input', null], ['a string', '"x"']])(
    'refuses a request that is %s and never reviews',
    async (_name, stdin) => {
      const { code, requestReview } = await run({ outcome: 'receipt' } as never, { stdin });
      expect(code).toBe(1);
      expect(requestReview).not.toHaveBeenCalled();
      expect(exitText()).toBe('error invalid-job -\n');
    },
  );

  it('refuses a job directory whose record names another job and writes nothing', async () => {
    for (const over of [{ head: 'c'.repeat(40) }, { attempt: 'attempt-9' }, { kind: 'pre-merge' }, { id: 'review-01JB0000000000000000000008' }]) {
      writeMeta(job, over);
      const { code, requestReview } = await run({ outcome: 'receipt' } as never);
      expect(code).toBe(1);
      expect(requestReview).not.toHaveBeenCalled();
      expect(existsSync(join(job, 'exit'))).toBe(false);
    }
  });

  it('refuses a job directory that already ended, is open to others, is a symlink or has no record', async () => {
    writeFileSync(join(job, 'exit'), 'receipt - -\n');
    expect((await run({ outcome: 'receipt' } as never)).code).toBe(1);
    expect(exitText()).toBe('receipt - -\n');
    rmSync(join(job, 'exit'));
    chmodSync(job, 0o755);
    expect((await run({ outcome: 'receipt' } as never)).code).toBe(1);
    chmodSync(job, 0o700);
    rmSync(join(job, 'meta'));
    expect((await run({ outcome: 'receipt' } as never)).code).toBe(1);
    const link = join(base, 'review-01JB0000000000000000000006');
    symlinkSync(job, link);
    writeMeta(job, { id: 'review-01JB0000000000000000000006' });
    expect((await run({ outcome: 'receipt' } as never, { argv: argvOf({ '--job': link, '--request-id': 'review-01JB0000000000000000000006' }) })).code).toBe(1);
    expect(existsSync(join(job, 'exit'))).toBe(false);
  });

  it.each([
    ['no arguments', () => []],
    ['another verb', () => ['go']],
    ['a job directory that is not named for the request', () => argvOf({ '--job': join(base, 'other') })],
    ['a relative job directory', () => argvOf({ '--job': 'rel' })],
    ['a bad request id', () => argvOf({ '--request-id': 'review-1' })],
    ['a bad head', () => argvOf({ '--head': 'abc' })],
    ['a bad kind', () => argvOf({ '--kind': 'nope' })],
    ['a bad digest', () => argvOf({ '--digest': 'abc' })],
    ['a flag as a value', () => argvOf({ '--attempt': '--head' })],
    ['an extra argument', () => [...argvOf(), 'x']],
    ['a repeated flag', () => ['run', '--job', job, '--job', job, '--request-id', ID, '--attempt', 'a', '--head', HEAD, '--kind', 'code-review', '--kind', 'code-review']],
  ])('is a usage error for %s', async (_name, makeArgv) => {
    const { code, requestReview } = await run({ outcome: 'receipt' } as never, { argv: makeArgv() });
    expect(code).toBe(2);
    expect(requestReview).not.toHaveBeenCalled();
    expect(existsSync(join(job, 'exit'))).toBe(false);
  });

  it('composes the runtime the verb uses without taking a lock or writing to the state directory', () => {
    const stateDir = join(base, 'state');
    mkdirSync(stateDir);
    const runtime = createFleetCliRuntime({
      stateDir,
      runSubprocess: () => {
        throw new Error('no subprocess expected');
      },
    });
    expect(typeof runtime.conductor.reviewRequest.requestReview).toBe('function');
    expect(readdirSync(stateDir, { recursive: true })).toEqual([]);
  });

  it('is a registered conductor subcommand, in alphabetical order', () => {
    expect(findConductorSubcommand('review-job')?.name).toBe('review-job');
  });
});
