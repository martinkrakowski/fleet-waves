/**
 * The job id and the two codecs of one agy job: the id round trip, the
 * refusals of hostile text (typed null results, never throws), and the
 * reason cut at the write boundary. Parsed text can hold no accessor and no
 * trap, so no test covers those.
 */

import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import { AGY_GUARD_CHECK_CODES, readAgyGuardChecks, type AgyGuardCheckRecord } from '../agy-guard-check.js';
import {
  AGY_LANE_JOB_REASON_MAX,
  AGY_LANE_JOB_TEXT_MAX_BYTES,
  agyLaneJobId,
  decodeAgyLaneJobRequest,
  decodeAgyLaneJobResult,
  encodeAgyLaneJobRequest,
  encodeAgyLaneJobResult,
  parseAgyLaneJobId,
  type AgyLaneJobRequestInput,
  type AgyLaneJobResultInput,
} from '../agy-lane-job.js';

/** A trusted detector that names nothing a Proxy: the texts here are parsed JSON. */
const notProxy: IsProxy = () => false;

const SAMPLE_REQUEST: AgyLaneJobRequestInput = {
  hostName: 'lane-host-a',
  start: {
    attemptId: 'att-1.2_b',
    runId: 'run-7',
    dispatchRevision: 3,
    worktreePath: '/pool/worktrees/att-1',
    briefPackagePath: '/pool/worktrees/att-1/.lane/brief.md',
    baseCommit: '95b11f152',
    stepLimit: 80,
    timeLimitSeconds: 7200,
    requiredCapabilities: {
      filesystemScope: 'scoped-worktree',
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      authoritativeCompletion: true,
      artifactPersistence: true,
      source: 'declared',
    },
    agent: 'cli',
    model: 'glm-5.3',
    seatOverride: {
      model: 'glm-5.3',
      seatTool: 'agy',
      reason: 'owner ok',
      setBy: 'owner',
      expiresAtIso: '2026-12-31T00:00:00Z',
    },
    modelAssignment: { model: 'glm-5.3', variant: 'fast', fallbackModel: 'glm-5.3-flash', agent: 'cli' },
  },
};

const SAMPLE_CHECK = {
  checkedAtIso: '2026-12-27T10:00:00.000Z',
  durationMs: 1200,
  exitCode: 0,
  checks: [],
  callPoint: 'before-run',
  outcome: 'clean',
  hostName: 'lane-host-a',
} as const;

const SAMPLE_RESULT: AgyLaneJobResultInput = {
  endedAtIso: '2026-12-27T11:00:00.000Z',
  start: {
    outcome: 'started',
    sessionId: 'ses-42',
    usage: { tokensTotal: 1000, wallSeconds: 900 },
    runner: {
      kind: 'agy',
      remotePort: null,
      host: 'lane-host-a',
      hostName: 'lane-host-a',
      agent: 'cli',
      model: 'glm-5.3',
      variant: null,
    },
  },
  guardChecks: [SAMPLE_CHECK],
};

/** A valid guard check with the longest host name. */
function paddedCheck(): AgyGuardCheckRecord {
  return {
    checkedAtIso: '2026-12-27T10:00:00.000Z',
    durationMs: 1,
    exitCode: 0,
    checks: [],
    callPoint: 'before-run',
    outcome: 'clean',
    hostName: 'h'.repeat(64),
  };
}

/** The most characters one free text field of a job may hold. */
const FIELD_MAX = 16_384;

/** A copy of `sample` with the field at the dotted `path` set to `value`. */
function withField<T extends object>(sample: T, path: string, value: unknown): T {
  const copy = structuredClone(sample);
  const keys = path.split('.');
  const last = keys.pop() ?? '';
  const holder = keys.reduce((at, key) => at[key] as Record<string, unknown>, copy as Record<string, unknown>);
  holder[last] = value;
  return copy;
}

describe('agyLaneJobId', () => {
  it('builds a job id for the first dispatch, which has number zero', () => {
    expect(agyLaneJobId('att-1', 0)).toBe('agy-job-att-1-r0');
    expect(parseAgyLaneJobId('agy-job-att-1-r0')).toEqual({ attemptId: 'att-1', dispatchRevision: 0 });
  });

  it('builds a job id from the attempt and the dispatch number and reads it back', () => {
    const id = agyLaneJobId('a.b_1-c', 7);
    expect(id).toBe('agy-job-a.b_1-c-r7');
    const parts = parseAgyLaneJobId(id);
    expect(parts).toEqual({ attemptId: 'a.b_1-c', dispatchRevision: 7 });
    expect(agyLaneJobId(parts?.attemptId, parts?.dispatchRevision)).toBe(id);

    const edge = agyLaneJobId('Z9._-x', 0);
    expect(edge).toBe('agy-job-Z9._-x-r0');
    expect(parseAgyLaneJobId(edge)).toEqual({ attemptId: 'Z9._-x', dispatchRevision: 0 });
  });

  it('reads back a job id whose attempt id carries the revision marker', () => {
    // The attempt id may end in the marker itself: the parser takes the LAST
    // marker, so the attempt id and the dispatch number are read back whole.
    for (const attemptId of ['a-r', 'x-r1', 'job-r', 'a-rr']) {
      const id = agyLaneJobId(attemptId, 3);
      expect(id).toBe(`agy-job-${attemptId}-r3`);
      expect(parseAgyLaneJobId(id)).toEqual({ attemptId, dispatchRevision: 3 });
    }
  });

  it('reads back an id at the length and number bounds and refuses the ones past them', () => {
    const longest = 'a'.repeat(128);
    expect(agyLaneJobId(longest, 0)).toBe(`agy-job-${longest}-r0`);
    expect(parseAgyLaneJobId(`agy-job-${longest}-r0`)).toEqual({ attemptId: longest, dispatchRevision: 0 });
    expect(parseAgyLaneJobId(`agy-job-${'a'.repeat(129)}-r0`)).toBeNull();

    const biggest = Number.MAX_SAFE_INTEGER;
    expect(agyLaneJobId('a', biggest)).toBe(`agy-job-a-r${biggest}`);
    expect(parseAgyLaneJobId(`agy-job-a-r${biggest}`)).toEqual({ attemptId: 'a', dispatchRevision: biggest });
    expect(parseAgyLaneJobId(`agy-job-a-r${biggest + 1}`)).toBeNull();
  });

  it('refuses an id with a path separator, a space or a bad number', () => {
    // An id that could leave the job folder: separators, spaces, empty, too long, wrong first character.
    expect(agyLaneJobId('a/b', 0)).toBeNull();
    expect(agyLaneJobId('a b', 0)).toBeNull();
    expect(agyLaneJobId('a\\b', 0)).toBeNull();
    expect(agyLaneJobId('..', 0)).toBeNull();
    expect(agyLaneJobId('.hidden', 0)).toBeNull();
    expect(agyLaneJobId('-x', 0)).toBeNull();
    expect(agyLaneJobId('_x', 0)).toBeNull();
    expect(agyLaneJobId('', 0)).toBeNull();
    expect(agyLaneJobId('a'.repeat(129), 0)).toBeNull();
    expect(agyLaneJobId(null, 0)).toBeNull();
    expect(agyLaneJobId(7, 0)).toBeNull();
    // A bad dispatch number: negative, fractional, not finite, not safe, absent, not a number.
    expect(agyLaneJobId('a', -1)).toBeNull();
    expect(agyLaneJobId('a', 1.5)).toBeNull();
    expect(agyLaneJobId('a', Number.NaN)).toBeNull();
    expect(agyLaneJobId('a', Number.MAX_SAFE_INTEGER + 1)).toBeNull();
    expect(agyLaneJobId('a', undefined)).toBeNull();
    expect(agyLaneJobId('a', '0')).toBeNull();
    // The same texts read back: separators and spaces never parse, and a leading zero never does.
    expect(parseAgyLaneJobId('agy-job-a/b-r0')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a b-r0')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a-r01')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a-r')).toBeNull();
    expect(parseAgyLaneJobId('agy-job--r0')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a-r1x')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a-r99999999999999999999')).toBeNull();
    expect(parseAgyLaneJobId('agy-job-a-R0')).toBeNull();
    expect(parseAgyLaneJobId('agyjob-a-r0')).toBeNull();
    expect(parseAgyLaneJobId('')).toBeNull();
    expect(parseAgyLaneJobId(null)).toBeNull();
    expect(parseAgyLaneJobId(7)).toBeNull();
  });
});

describe('the job codecs', () => {
  it('decodes an encoded request and result back to the same values', () => {
    const requestText = encodeAgyLaneJobRequest(SAMPLE_REQUEST);
    expect(requestText).not.toBeNull();
    expect(decodeAgyLaneJobRequest(requestText, notProxy)).toEqual({ version: 1, ...SAMPLE_REQUEST });

    const resultText = encodeAgyLaneJobResult(SAMPLE_RESULT);
    expect(resultText).not.toBeNull();
    expect(decodeAgyLaneJobResult(resultText, notProxy)).toEqual({ version: 1, ...SAMPLE_RESULT });

    // A failing guard check keeps its failed codes, and a null host name stays null.
    const failed: AgyLaneJobResultInput = {
      endedAtIso: '2026-12-27T11:30:00.000Z',
      start: { outcome: 'blocked', reason: 'guard failed' },
      guardChecks: [{
        checkedAtIso: '2026-12-27T11:29:00.000Z',
        durationMs: 2000,
        exitCode: 2,
        checks: ['pins-changed', 'settings-rule'],
        callPoint: 'after-run',
        outcome: 'changed',
        hostName: null,
      }],
    };
    const failedText = encodeAgyLaneJobResult(failed);
    expect(failedText).not.toBeNull();
    expect(decodeAgyLaneJobResult(failedText, notProxy)).toEqual({ version: 1, ...failed });
  });

  it('refuses a request whose attempt id the job id would refuse', () => {
    // One rule in both places: an attempt id the id builder refuses is refused
    // by the request codec too, and one it accepts is accepted there.
    for (const attemptId of ['.hidden', '-x', '_x', 'a b', 'a/b', 'a'.repeat(129)]) {
      const request = { ...SAMPLE_REQUEST, start: { ...SAMPLE_REQUEST.start, attemptId } };
      expect(encodeAgyLaneJobRequest(request)).toBeNull();
      expect(decodeAgyLaneJobRequest(JSON.stringify({ version: 1, ...request }), notProxy)).toBeNull();
    }
    const accepted = encodeAgyLaneJobRequest({
      ...SAMPLE_REQUEST,
      start: { ...SAMPLE_REQUEST.start, attemptId: 'a.b_1-c' },
    });
    expect(decodeAgyLaneJobRequest(accepted, notProxy)).not.toBeNull();
  });

  it('refuses a request or a result with an unknown key, a wrong version or a missing field', () => {
    const goodRequest = JSON.parse(encodeAgyLaneJobRequest(SAMPLE_REQUEST) ?? '{}') as Record<string, unknown>;
    const goodResult = JSON.parse(encodeAgyLaneJobResult(SAMPLE_RESULT) ?? '{}') as Record<string, unknown>;

    expect(decodeAgyLaneJobRequest(JSON.stringify({ ...goodRequest, version: 2 }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobRequest(JSON.stringify({ ...goodRequest, extra: 1 }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobRequest(JSON.stringify({ ...goodRequest, hostName: undefined }), notProxy)).toBeNull();
    const noPath = JSON.parse(JSON.stringify(goodRequest)) as { start: Record<string, unknown> };
    delete noPath.start.worktreePath;
    expect(decodeAgyLaneJobRequest(JSON.stringify(noPath), notProxy)).toBeNull();

    expect(decodeAgyLaneJobResult(JSON.stringify({ ...goodResult, version: 0 }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...goodResult, version: '1' }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...goodResult, extra: 1 }), notProxy)).toBeNull();
    const startExtra = JSON.parse(JSON.stringify(goodResult)) as { start: Record<string, unknown> };
    startExtra.start.unknownField = 1;
    expect(decodeAgyLaneJobResult(JSON.stringify(startExtra), notProxy)).toBeNull();
    const checkExtra = JSON.parse(JSON.stringify(goodResult)) as { guardChecks: Record<string, unknown>[] };
    checkExtra.guardChecks[0]!.extra = 1;
    expect(decodeAgyLaneJobResult(JSON.stringify(checkExtra), notProxy)).toBeNull();
    const noChecks = JSON.parse(JSON.stringify(goodResult)) as Record<string, unknown>;
    delete noChecks.guardChecks;
    expect(decodeAgyLaneJobResult(JSON.stringify(noChecks), notProxy)).toBeNull();
    const noOutcome = JSON.parse(JSON.stringify(goodResult)) as { start: Record<string, unknown> };
    delete noOutcome.start.outcome;
    expect(decodeAgyLaneJobResult(JSON.stringify(noOutcome), notProxy)).toBeNull();
  });

  it('refuses request and result instants that are not calendar-valid ISO times', () => {
    const badRequest = JSON.parse(encodeAgyLaneJobRequest(SAMPLE_REQUEST) ?? '{}') as {
      start: { seatOverride: { expiresAtIso: string } };
    };
    badRequest.start.seatOverride.expiresAtIso = '2026-02-30T00:00:00Z';
    expect(decodeAgyLaneJobRequest(JSON.stringify(badRequest), notProxy)).toBeNull();

    const badResult = JSON.parse(encodeAgyLaneJobResult(SAMPLE_RESULT) ?? '{}') as { endedAtIso: string };
    for (const endedAtIso of ['x', '2026-12-27', '2026-13-01T00:00:00Z', '2026-12-27T11:00:00']) {
      badResult.endedAtIso = endedAtIso;
      expect(decodeAgyLaneJobResult(JSON.stringify(badResult), notProxy)).toBeNull();
    }

    const badCheck = JSON.parse(encodeAgyLaneJobResult(SAMPLE_RESULT) ?? '{}') as {
      guardChecks: { checkedAtIso: string }[];
    };
    badCheck.guardChecks[0]!.checkedAtIso = 'not a time';
    expect(decodeAgyLaneJobResult(JSON.stringify(badCheck), notProxy)).toBeNull();
  });

  it('refuses a start result whose fields do not match its outcome', () => {
    const base = {
      version: 1,
      endedAtIso: '2026-12-27T11:00:00.000Z',
      guardChecks: [],
    } as const;
    const started = { outcome: 'started', sessionId: 'ses-1', reason: 'why' };
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: started }), notProxy)).toBeNull();
    const refusedWithSession = { outcome: 'refused', reason: 'no seat', sessionId: 'ses-1' };
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: refusedWithSession }), notProxy)).toBeNull();
    const blockedSilent = { outcome: 'blocked' };
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: blockedSilent }), notProxy)).toBeNull();
    const unavailableWithRunner = { outcome: 'runner-unavailable', reason: 'ssh', runner: { kind: 'agy' } };
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: unavailableWithRunner }), notProxy)).toBeNull();
  });

  it('refuses a start result that carries the fields of another outcome', () => {
    const base = {
      version: 1,
      endedAtIso: '2026-12-27T11:00:00.000Z',
      guardChecks: [],
    } as const;
    // Every field here is one the schema accepts on its own, so only the
    // outcome's own shape can refuse these texts.
    const usage = { tokensTotal: 1, wallSeconds: 1 };
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: { outcome: 'refused', reason: 'no seat', usage } }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: { outcome: 'blocked', reason: 'guard', usage } }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: { outcome: 'started', sessionId: 'ses-1', reasonClass: 'runner-unavailable' } }), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: { outcome: 'runner-unavailable', reason: 'ssh', reasonClass: 'runner-unavailable' } }), notProxy)).toBeNull();
    // The same fields on the outcome that declares them stay readable.
    expect(decodeAgyLaneJobResult(JSON.stringify({ ...base, start: { outcome: 'started', sessionId: 'ses-1', usage } }), notProxy)).not.toBeNull();
  });

  it('refuses a result whose start outcome is unknown', () => {
    // There is no result `unknown`: who writes a result has to say `blocked`.
    const text = JSON.stringify({
      version: 1,
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: { outcome: 'unknown', reason: 'never written down' },
      guardChecks: [],
    });
    expect(decodeAgyLaneJobResult(text, notProxy)).toBeNull();
  });

  it('refuses text that does not parse, a null text and a wrong type', () => {
    for (const text of ['', 'not json', 'null', '[]', '"a string"', '3', null, undefined, 7, { version: 1 }]) {
      expect(decodeAgyLaneJobRequest(text, notProxy)).toBeNull();
      expect(decodeAgyLaneJobResult(text, notProxy)).toBeNull();
    }
  });

  it('refuses reserved keys like __proto__ in a request or result', () => {
    const requestText = encodeAgyLaneJobRequest(SAMPLE_REQUEST) ?? '{}';
    // Inserted as JSON text: `JSON.parse` makes `__proto__` an own data
    // property, exactly what hostile text on disk would carry.
    const protoRequest = `${requestText.slice(0, -1)},"__proto__":1}`;
    expect(decodeAgyLaneJobRequest(protoRequest, notProxy)).toBeNull();

    const resultText = encodeAgyLaneJobResult(SAMPLE_RESULT) ?? '{}';
    expect(decodeAgyLaneJobResult(`${resultText.slice(0, -1)},"constructor":1}`, notProxy)).toBeNull();
    const startProto = JSON.parse(resultText) as { start: Record<string, unknown> };
    const protoStartText = JSON.stringify({ ...startProto.start, prototype: 1 });
    const protoText = JSON.stringify({
      version: 1,
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: JSON.parse(protoStartText),
      guardChecks: [],
    });
    expect(decodeAgyLaneJobResult(protoText, notProxy)).toBeNull();
  });

  it('refuses guard checks given as an array-like object', () => {
    const text = JSON.stringify({
      version: 1,
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: { outcome: 'blocked', reason: 'guard' },
      guardChecks: { 0: paddedCheck(), length: 1 },
    });
    expect(decodeAgyLaneJobResult(text, notProxy)).toBeNull();
  });

  /** A result text that holds exactly these guard checks. */
  const textWithChecks = (guardChecks: readonly unknown[]): string => JSON.stringify({
    version: 1,
    endedAtIso: '2026-12-27T11:00:00.000Z',
    start: { outcome: 'blocked', reason: 'guard' },
    guardChecks,
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['the longest list of codes', { checks: [...AGY_GUARD_CHECK_CODES] }, true],
    ['a code named twice', { checks: ['pins-changed', 'pins-changed'] }, false],
    ['an unknown code', { checks: ['other'] }, false],
    ['exit code 255', { exitCode: 255 }, true],
    ['exit code 256', { exitCode: 256 }, false],
    ['a negative exit code', { exitCode: -1 }, false],
    ['no exit code', { exitCode: null }, true],
    ['a duration of one day', { durationMs: 86_400_000 }, true],
    ['a duration past one day', { durationMs: 86_400_001 }, false],
    ['a host name of 64 characters', { hostName: 'h'.repeat(64) }, true],
    ['a host name of 65 characters', { hostName: 'h'.repeat(65) }, false],
    ['a host that is no plain name', { hostName: 'user@host:/path' }, false],
    ['no host name', { hostName: null }, true],
    ['a time without milliseconds', { checkedAtIso: '2026-12-27T10:00:00Z' }, false],
    ['a time with an offset', { checkedAtIso: '2026-12-27T10:00:00.000+01:00' }, false],
    ['a day that does not exist', { checkedAtIso: '2026-02-30T10:00:00.000Z' }, false],
    ['an unknown call point', { callPoint: 'later' }, false],
    ['an unknown outcome', { outcome: 'ok' }, false],
  ])('decodes a guard check exactly when the guard record reader accepts it: %s', (_name, change, accepted) => {
    const check = { ...SAMPLE_CHECK, ...change };
    expect(readAgyGuardChecks([check])).toEqual(accepted ? [check] : undefined);
    const decoded = decodeAgyLaneJobResult(textWithChecks([check]), notProxy);
    expect(decoded?.guardChecks).toEqual(accepted ? [check] : undefined);
  });

  it('refuses the whole result when one of several guard checks is not a valid record', () => {
    expect(decodeAgyLaneJobResult(textWithChecks([SAMPLE_CHECK, { ...SAMPLE_CHECK, exitCode: 256 }]), notProxy)).toBeNull();
  });

  it('decodes no guard checks and as many as a stored list may hold, and refuses one more', () => {
    for (const length of [0, 8]) {
      const checks = Array.from({ length }, () => SAMPLE_CHECK);
      expect(decodeAgyLaneJobResult(textWithChecks(checks), notProxy)?.guardChecks).toEqual(checks);
    }
    expect(decodeAgyLaneJobResult(textWithChecks(Array.from({ length: 9 }, () => SAMPLE_CHECK)), notProxy)).toBeNull();
  });

  it('decodes a fractional usage number and refuses a negative one', () => {
    const withUsage = (wallSeconds: number): string => JSON.stringify({
      version: 1,
      ...SAMPLE_RESULT,
      start: { outcome: 'started', sessionId: 'ses-1', usage: { tokensTotal: null, wallSeconds } },
    });
    expect(decodeAgyLaneJobResult(withUsage(12.5), notProxy)?.start).toEqual({
      outcome: 'started',
      sessionId: 'ses-1',
      usage: { tokensTotal: null, wallSeconds: 12.5 },
    });
    expect(decodeAgyLaneJobResult(withUsage(-0.5), notProxy)).toBeNull();
  });

  it('refuses a text over 64 KiB before it is parsed', () => {
    expect(decodeAgyLaneJobRequest('x'.repeat(AGY_LANE_JOB_TEXT_MAX_BYTES + 1), notProxy)).toBeNull();
    expect(decodeAgyLaneJobResult('x'.repeat(AGY_LANE_JOB_TEXT_MAX_BYTES + 1), notProxy)).toBeNull();

    // A valid result padded with blanks JSON allows: it decodes at the bound
    // and not one byte past it, so the refusal is the size, not the content.
    const text = encodeAgyLaneJobResult(SAMPLE_RESULT) ?? '';
    const atBound = text.padEnd(AGY_LANE_JOB_TEXT_MAX_BYTES, ' ');
    expect(decodeAgyLaneJobResult(atBound, notProxy)).toEqual({ version: 1, ...SAMPLE_RESULT });
    expect(decodeAgyLaneJobResult(`${atBound} `, notProxy)).toBeNull();
  });

  it('refuses to write a request or a result whose text is over the byte bound', () => {
    // Each field alone is within its own bound; only the whole text is too long.
    const long = 'w'.repeat(FIELD_MAX);
    const request = { ...SAMPLE_REQUEST, start: { ...SAMPLE_REQUEST.start, worktreePath: long, briefPackagePath: long } };
    expect(encodeAgyLaneJobRequest(request)).not.toBeNull();
    expect(encodeAgyLaneJobRequest({ ...request, start: { ...request.start, baseCommit: long, model: long } })).toBeNull();

    const runner = { kind: 'agy', remotePort: null, host: long, agent: long, model: null, variant: null } as const;
    const start = { outcome: 'started', sessionId: 'ses-1', runner } as const;
    expect(encodeAgyLaneJobResult({ ...SAMPLE_RESULT, start })).not.toBeNull();
    expect(encodeAgyLaneJobResult({
      ...SAMPLE_RESULT,
      start: { ...start, runner: { ...runner, model: long, variant: long } },
    })).toBeNull();
  });

  describe.each<[string, (value: unknown) => string | null, (text: string) => unknown, object, readonly string[], readonly string[]]>([
    [
      'request',
      (value) => encodeAgyLaneJobRequest(value as AgyLaneJobRequestInput),
      (text) => decodeAgyLaneJobRequest(text, notProxy),
      SAMPLE_REQUEST,
      [
        'start.runId', 'start.worktreePath', 'start.briefPackagePath', 'start.baseCommit', 'start.model',
        'start.seatOverride.model', 'start.seatOverride.agent', 'start.seatOverride.variant',
        'start.seatOverride.reason', 'start.seatOverride.setBy',
        'start.modelAssignment.model', 'start.modelAssignment.variant', 'start.modelAssignment.fallbackModel',
      ],
      ['start.agent', 'start.variant', 'start.modelAssignment.agent'],
    ],
    [
      'result',
      (value) => encodeAgyLaneJobResult(value as AgyLaneJobResultInput),
      (text) => decodeAgyLaneJobResult(text, notProxy),
      SAMPLE_RESULT,
      ['start.sessionId'],
      ['start.runner.host', 'start.runner.hostName', 'start.runner.agent', 'start.runner.model', 'start.runner.variant'],
    ],
  ])('the text fields of a %s', (_kind, encode, decode, sample, required, free) => {
    it.each([...required])('refuses a blank %s, written or read', (path) => {
      for (const blank of ['', ' \t']) {
        const value = withField(sample, path, blank);
        expect(encode(value)).toBeNull();
        expect(decode(JSON.stringify({ version: 1, ...value }))).toBeNull();
      }
    });

    it.each([...free])('reads back an empty %s, which the record allows', (path) => {
      const value = withField(sample, path, '');
      expect(decode(encode(value) ?? '')).toEqual({ version: 1, ...value });
    });

    it.each([...required, ...free])('reads back the longest %s and refuses a longer one, written or read', (path) => {
      const longest = withField(sample, path, 'x'.repeat(FIELD_MAX));
      expect(decode(encode(longest) ?? '')).toEqual({ version: 1, ...longest });
      const longer = withField(sample, path, 'x'.repeat(FIELD_MAX + 1));
      expect(encode(longer)).toBeNull();
      expect(decode(JSON.stringify({ version: 1, ...longer }))).toBeNull();
    });
  });

  it('reads back the longest installation host name in a request and refuses any other kind of name', () => {
    const longest = { ...SAMPLE_REQUEST, hostName: 'h'.repeat(128) };
    expect(decodeAgyLaneJobRequest(encodeAgyLaneJobRequest(longest), notProxy)).toEqual({ version: 1, ...longest });
    for (const hostName of ['', ' ', 'h'.repeat(129), '-host', 'a..b', 'user@host']) {
      const request = { ...SAMPLE_REQUEST, hostName };
      expect(encodeAgyLaneJobRequest(request)).toBeNull();
      expect(decodeAgyLaneJobRequest(JSON.stringify({ version: 1, ...request }), notProxy)).toBeNull();
    }
  });

  it('reads back every whole number a runner port may hold in the record', () => {
    for (const remotePort of [4096, 70_000, Number.MAX_SAFE_INTEGER]) {
      const value = withField(SAMPLE_RESULT, 'start.runner.remotePort', remotePort);
      expect(decodeAgyLaneJobResult(encodeAgyLaneJobResult(value), notProxy)).toEqual({ version: 1, ...value });
    }
  });

  it('writes nothing for a value whose text would read back as another value or not at all', () => {
    // NaN becomes null in JSON: the text would decode, but to a different value.
    expect(encodeAgyLaneJobResult(withField(SAMPLE_RESULT, 'start.usage.wallSeconds', Number.NaN))).toBeNull();
    expect(encodeAgyLaneJobResult({ ...SAMPLE_RESULT, endedAtIso: 'later' })).toBeNull();
    expect(encodeAgyLaneJobResult({ ...SAMPLE_RESULT, guardChecks: [{ ...SAMPLE_CHECK, exitCode: 256 }] })).toBeNull();
    expect(encodeAgyLaneJobRequest(withField(SAMPLE_REQUEST, 'start.extra', 1))).toBeNull();
    expect(encodeAgyLaneJobRequest(withField(SAMPLE_REQUEST, 'start.seatOverride.expiresAtIso', '2026-02-30T00:00:00Z'))).toBeNull();
  });

  it('writes an optional field that is present but undefined as absent', () => {
    const { model: _model, ...start } = SAMPLE_REQUEST.start;
    const value = { ...SAMPLE_REQUEST, start: { ...start, model: undefined } } as unknown as AgyLaneJobRequestInput;
    const decoded = decodeAgyLaneJobRequest(encodeAgyLaneJobRequest(value), notProxy);
    expect(decoded).toEqual({ version: 1, ...SAMPLE_REQUEST, start });
    expect(Object.hasOwn(decoded?.start ?? {}, 'model')).toBe(false);
  });

  it('cuts a long reason before a character that would be split', () => {
    const text = encodeAgyLaneJobResult({
      ...SAMPLE_RESULT,
      start: { outcome: 'blocked', reason: `${'r'.repeat(AGY_LANE_JOB_REASON_MAX - 1)}\u{1F600}` },
    });
    expect(decodeAgyLaneJobResult(text, notProxy)?.start).toEqual({
      outcome: 'blocked',
      reason: 'r'.repeat(AGY_LANE_JOB_REASON_MAX - 1),
    });
  });

  it('cuts a long reason when a result is written', () => {
    const long = 'r'.repeat(AGY_LANE_JOB_REASON_MAX + 1000);
    const text = encodeAgyLaneJobResult({
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: { outcome: 'refused', reason: long },
      guardChecks: [],
    });
    expect(text).not.toBeNull();
    const written = JSON.parse(text ?? '{}') as { start: { reason: string } };
    expect(written.start.reason.length).toBe(AGY_LANE_JOB_REASON_MAX);
    expect(written.start.reason).toBe(long.slice(0, AGY_LANE_JOB_REASON_MAX));

    const decoded = decodeAgyLaneJobResult(text, notProxy);
    expect(decoded?.start.outcome).toBe('refused');
    expect(decoded && 'reason' in decoded.start ? decoded.start.reason.length : 0).toBe(AGY_LANE_JOB_REASON_MAX);

    const blocked = encodeAgyLaneJobResult({
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: { outcome: 'blocked', reason: long },
      guardChecks: [],
    });
    const blockedReason = JSON.parse(blocked ?? '{}') as { start: { reason: string } };
    expect(blockedReason.start.reason.length).toBe(AGY_LANE_JOB_REASON_MAX);

    const exact = encodeAgyLaneJobResult({
      endedAtIso: '2026-12-27T11:00:00.000Z',
      start: { outcome: 'runner-unavailable', reason: 'r'.repeat(AGY_LANE_JOB_REASON_MAX) },
      guardChecks: [],
    });
    const exactReason = JSON.parse(exact ?? '{}') as { start: { reason: string } };
    expect(exactReason.start.reason.length).toBe(AGY_LANE_JOB_REASON_MAX);
  });
});
