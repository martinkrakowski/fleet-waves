/**
 * A tier 2 review keeps its three questions when its prompt is over the byte
 * limit: the transport drops the optional extracts of the reserved scope
 * first, and drops the questions only when the prompt still does not fit
 * without them.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RunIndependentReviewRequest } from '../../../application/ports/out/IndependentReviewPort.out-port.js';
import {
  reservedScopeSections,
  reservedScopeWithoutExtracts,
  TIER_TWO_QUESTIONS,
} from '../../../domain/review-reserved-scope.js';
import {
  AGY_NO_SHELL_PREAMBLE,
  AGY_REVIEW_ARGV_TEMPLATE,
  buildEmbeddedReviewPrompt,
  createCliReviewTransport,
  MAX_CLI_PROMPT_BYTES,
} from '../CliReviewTransport.adapter.js';
import {
  createOcmReviewTransport,
  MAX_OCM_EMBEDDED_DIFF_BYTES,
  MAX_OCM_PROMPT_BYTES,
  PROMPT_TOO_LARGE_REASON,
} from '../OcmReviewTransport.adapter.js';
import { buildReviewPrompt } from '../review-prompt-builder.js';
import type { IndependentReviewTransportResult } from '../IndependentReviewAdapter.adapter.js';
import {
  CONFORMANCE_BASE_SHA,
  CONFORMANCE_HEAD_SHA,
  CONFORMANCE_NONCE,
  CONFORMANCE_REVIEWER_MODEL,
  jsonReply,
  makeConformanceRequest,
  makeFakeReviewLocation,
  ocmStream,
} from './review-transport-fakes.js';

/** One diff line of exactly 100 bytes, so a diff of N lines has N hundred bytes. */
const LINE = `+${'x'.repeat(98)}\n`;

/** A goal long enough to push a prompt that is near its cap over it. */
const BIG_GOAL = 'g'.repeat(20_000);

const SCOPE = {
  reservedParts: ['the command registration'],
  ownedPaths: ['src/rule.ts'],
  goal: BIG_GOAL,
};

const TIERED_SCOPE = { ...SCOPE, tier: 2 as const };

/** The scope with the questions alone: no extract at all. */
const QUESTIONS_ONLY = { reservedParts: [], ownedPaths: [], tier: 2 as const };

/** How far below the cap a prompt is left, so a measurement cannot tip it over. */
const MARGIN_BYTES = 100;

/** The room left for the diff summary that finishes a sized prompt. */
const SUMMARY_ROOM_BYTES = 1_000;

/** What a runner saw: the prompt it was handed and how many review spawns it made. */
interface Seen {
  prompt: string;
  reviewSpawns: number;
}

type Runner = (
  request: RunIndependentReviewRequest,
  diff: string,
  seen: Seen,
) => Promise<IndependentReviewTransportResult>;

/** The bytes of the prompt the CLI transport builds for this request. */
function cliPromptBytes(request: RunIndependentReviewRequest, diff: string): number {
  return Buffer.byteLength(
    `${AGY_NO_SHELL_PREAMBLE}\n\n${buildEmbeddedReviewPrompt(request, diff, CONFORMANCE_NONCE)}`,
    'utf8',
  );
}

/** The bytes of the prompt the opencode transport builds for this request. */
function ocmPromptBytes(request: RunIndependentReviewRequest, diff: string): number {
  return Buffer.byteLength(buildReviewPrompt(request, CONFORMANCE_NONCE, diff), 'utf8');
}

/** One review through the CLI transport. */
const runCli: Runner = async (request, diff, seen) => {
  const transport = createCliReviewTransport({
    argvTemplate: AGY_REVIEW_ARGV_TEMPLATE,
    model: CONFORMANCE_REVIEWER_MODEL,
    location: makeFakeReviewLocation({ readDiff: async () => diff }),
    makeNonce: () => CONFORMANCE_NONCE,
    makeScratchDir: async () => mkdtemp(join(tmpdir(), 'rtconf-')),
    spawn: async (_file, args) => {
      seen.reviewSpawns += 1;
      seen.prompt = args[1] ?? '';
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ response: jsonReply('PASS', []) }),
        stderr: '',
      };
    },
  });
  return transport(request);
};

/** One review through the opencode transport. */
const runOcm: Runner = async (request, diff, seen) => {
  const transport = createOcmReviewTransport({
    ocmRunBin: 'ocm-run',
    remotePort: 4176,
    agent: 'reviewer',
    model: CONFORMANCE_REVIEWER_MODEL,
    resolveReviewDir: async () => '/srv/rtconf/att-rtconf',
    readHead: async () => CONFORMANCE_HEAD_SHA,
    baseCommit: CONFORMANCE_BASE_SHA,
    readDiff: async () => diff,
    makeNonce: () => CONFORMANCE_NONCE,
    spawn: async (_file, args) => {
      if (args[0] === '--wait') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      seen.reviewSpawns += 1;
      seen.prompt = args.at(-1) ?? '';
      return { exitCode: 0, stdout: ocmStream(jsonReply('PASS', [])), stderr: '' };
    },
  });
  return transport(request);
};

/** A review request that carries no reserved scope at all. */
function bareRequest(): RunIndependentReviewRequest {
  return makeConformanceRequest({ kind: 'code-review' });
}

/** A diff of exactly `bytes` bytes, in whole lines of 100 bytes. */
function diffOf(bytes: number): string {
  return LINE.repeat(Math.floor(bytes / LINE.length));
}

/**
 * The request whose prompt holds `target` bytes, and the diff it embeds. The
 * diff carries as much of the prompt as it may, and the diff summary fills
 * the rest: no transport ever drops a summary, so it is the one lever that
 * places a prompt under, at or over the cap.
 */
function sizedRequest(
  promptBytes: (request: RunIndependentReviewRequest, diff: string) => number,
  target: number,
  maxDiffBytes: number,
): { readonly request: RunIndependentReviewRequest; readonly diff: string } {
  const framing = promptBytes(bareRequest(), LINE) - LINE.length;
  const diff = diffOf(Math.min(target - framing - SUMMARY_ROOM_BYTES, maxDiffBytes));
  const base = promptBytes(bareRequest(), diff);
  const overhead = promptBytes({ ...bareRequest(), diffSummary: 's' }, diff) - base - 1;
  const padding = target - base - overhead;
  return { request: { ...bareRequest(), diffSummary: 's'.repeat(Math.max(padding, 0)) }, diff };
}

/** The bytes the tier 2 questions take in a prompt: the section and the blank line before it. */
function questionsBytes(
  promptBytes: (request: RunIndependentReviewRequest, diff: string) => number,
): number {
  return (
    promptBytes({ ...bareRequest(), reservedScope: QUESTIONS_ONLY }, LINE) -
    promptBytes(bareRequest(), LINE)
  );
}

describe('the reserved scope without its extracts', () => {
  it('keeps tier 2 questions and drops optional extracts in reservedScopeWithoutExtracts', () => {
    const scope = {
      reservedParts: ['the command registration'],
      ownedPaths: ['src/rule.ts'],
      inputBoundary: 'Input-boundary: no, argv',
      boundedBytes: 'Bounded bytes: no new limit is wanted.',
      goal: 'Add the setting.',
      acceptedGaps: ['a crash may still lose the directory entry'],
      testsOnBase: { passing: ['pins the base behaviour'] },
      tier: 2 as const,
    };
    const without = reservedScopeWithoutExtracts(scope);
    expect(without).toEqual({ reservedParts: [], ownedPaths: [], tier: 2 });
    // The questions are all that is left of the scope.
    expect(reservedScopeSections({ kind: 'code-review', reservedScope: without }, CONFORMANCE_NONCE)).toEqual([
      TIER_TWO_QUESTIONS,
    ]);
    // A scope that asks no question holds nothing but extracts: it goes entirely.
    expect(reservedScopeWithoutExtracts({ reservedParts: ['a part'], ownedPaths: [] })).toBeUndefined();
    expect(reservedScopeWithoutExtracts(undefined)).toBeUndefined();
  });
});

describe('the CLI prompt over its byte cap', () => {
  it('keeps tier 2 questions on an over-cap CLI prompt when dropping optional extracts fits', async () => {
    const questions = questionsBytes(cliPromptBytes);
    const { request, diff } = sizedRequest(
      cliPromptBytes,
      MAX_CLI_PROMPT_BYTES - questions - MARGIN_BYTES,
      Number.MAX_SAFE_INTEGER,
    );
    const seen: Seen = { prompt: '', reviewSpawns: 0 };
    const result = await runCli({ ...request, reservedScope: TIERED_SCOPE }, diff, seen);
    // The extracts go; the questions stay, and the review still runs.
    expect(seen.prompt).toContain(TIER_TWO_QUESTIONS);
    expect(seen.prompt).not.toContain(BIG_GOAL);
    expect(seen.prompt).not.toContain('the command registration');
    expect(Buffer.byteLength(seen.prompt, 'utf8')).toBeLessThanOrEqual(MAX_CLI_PROMPT_BYTES);
    expect(result.result).toBe('pass');
  });

  it('drops tier 2 questions on an over-cap CLI prompt only when the bare prompt with tier 2 still exceeds the cap', async () => {
    const questions = questionsBytes(cliPromptBytes);
    // The questions are worth more than the margin, so the case below is the one that matters.
    expect(questions).toBeGreaterThan(MARGIN_BYTES);
    // The bare prompt fits, the one with the questions does not: the questions go.
    const fitting = sizedRequest(cliPromptBytes, MAX_CLI_PROMPT_BYTES - MARGIN_BYTES, Number.MAX_SAFE_INTEGER);
    const seen: Seen = { prompt: '', reviewSpawns: 0 };
    const result = await runCli({ ...fitting.request, reservedScope: TIERED_SCOPE }, fitting.diff, seen);
    expect(seen.prompt).not.toContain(TIER_TWO_QUESTIONS);
    expect(seen.prompt).not.toContain(BIG_GOAL);
    expect(Buffer.byteLength(seen.prompt, 'utf8')).toBeLessThanOrEqual(MAX_CLI_PROMPT_BYTES);
    expect(result.result).toBe('pass');
    // The bare prompt does not fit either: the review is refused, and nothing is spawned.
    const overCap = sizedRequest(cliPromptBytes, MAX_CLI_PROMPT_BYTES + MARGIN_BYTES, Number.MAX_SAFE_INTEGER);
    const refused: Seen = { prompt: '', reviewSpawns: 0 };
    await expect(
      runCli({ ...overCap.request, reservedScope: TIERED_SCOPE }, overCap.diff, refused),
    ).rejects.toThrow(/^diff too large for a single-turn CLI review: \d+ bytes exceeds \d+$/);
    expect(refused.reviewSpawns).toBe(0);
  });
});

describe('the opencode prompt over its byte cap', () => {
  it('keeps tier 2 questions on an over-cap opencode prompt when dropping optional extracts fits', async () => {
    const questions = questionsBytes(ocmPromptBytes);
    const { request, diff } = sizedRequest(
      ocmPromptBytes,
      MAX_OCM_PROMPT_BYTES - questions - MARGIN_BYTES,
      MAX_OCM_EMBEDDED_DIFF_BYTES,
    );
    const seen: Seen = { prompt: '', reviewSpawns: 0 };
    const result = await runOcm({ ...request, reservedScope: TIERED_SCOPE }, diff, seen);
    // The extracts go; the questions stay, and the review still runs.
    expect(seen.prompt).toContain(TIER_TWO_QUESTIONS);
    expect(seen.prompt).not.toContain(BIG_GOAL);
    expect(seen.prompt).not.toContain('the command registration');
    expect(Buffer.byteLength(seen.prompt, 'utf8')).toBeLessThanOrEqual(MAX_OCM_PROMPT_BYTES);
    expect(result.result).toBe('pass');
  });

  it('drops tier 2 questions on an over-cap opencode prompt only when the bare prompt with tier 2 still exceeds the cap', async () => {
    const questions = questionsBytes(ocmPromptBytes);
    // The questions are worth more than the margin, so the case below is the one that matters.
    expect(questions).toBeGreaterThan(MARGIN_BYTES);
    // The bare prompt fits, the one with the questions does not: the questions go.
    const fitting = sizedRequest(ocmPromptBytes, MAX_OCM_PROMPT_BYTES - MARGIN_BYTES, MAX_OCM_EMBEDDED_DIFF_BYTES);
    const seen: Seen = { prompt: '', reviewSpawns: 0 };
    const result = await runOcm({ ...fitting.request, reservedScope: TIERED_SCOPE }, fitting.diff, seen);
    expect(seen.prompt).not.toContain(TIER_TWO_QUESTIONS);
    expect(seen.prompt).not.toContain(BIG_GOAL);
    expect(Buffer.byteLength(seen.prompt, 'utf8')).toBeLessThanOrEqual(MAX_OCM_PROMPT_BYTES);
    expect(result.result).toBe('pass');
    // The bare prompt does not fit either: the review is refused, and nothing is spawned.
    const overCap = sizedRequest(ocmPromptBytes, MAX_OCM_PROMPT_BYTES + MARGIN_BYTES, MAX_OCM_EMBEDDED_DIFF_BYTES);
    const refused: Seen = { prompt: '', reviewSpawns: 0 };
    const result2 = await runOcm({ ...overCap.request, reservedScope: TIERED_SCOPE }, overCap.diff, refused);
    expect(result2).toMatchObject({
      result: 'unknown',
      rawOutput: PROMPT_TOO_LARGE_REASON,
      findings: [],
    });
    expect(refused.reviewSpawns).toBe(0);
  });
});
