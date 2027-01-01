/**
 * Direct tests for the moved conductor review-outcome reading: the journal
 * detail sanitizer, the review receipt decider and the gate infrastructure
 * classifier. Pure; every store is in-memory.
 */

import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  classifyGateCommandInfrastructureFailure,
  decideConductorReviewOutcome,
  GATE_COMMAND_RESULTS_MAX,
  sanitizeJournalDetail,
} from '../conductor-review-outcome.js';
import {
  classifyGateCommandInfrastructureFailure as classifyFromDecider,
  decideConductorReviewOutcome as decideFromDecider,
  GATE_COMMAND_RESULTS_MAX as gateMaxFromDecider,
  sanitizeJournalDetail as sanitizeFromDecider,
} from '../lane-run-decider.js';

describe('sanitizeJournalDetail', () => {
  it('passes a declared lowercase reason-code token through', () => {
    expect(sanitizeJournalDetail('unparseable-verdict-no-json')).toBe('unparseable-verdict-no-json');
    expect(sanitizeJournalDetail('empty')).toBe('empty');
  });

  it('maps an explicit null to null and everything undeclared to unparseable-verdict', () => {
    expect(sanitizeJournalDetail(null)).toBeNull();
    expect(sanitizeJournalDetail(undefined)).toBe('unparseable-verdict');
    expect(sanitizeJournalDetail(42)).toBe('unparseable-verdict');
    expect(sanitizeJournalDetail('some path/src/file.ts')).toBe('unparseable-verdict');
    expect(sanitizeJournalDetail('UNPARSEABLE-VERDICT')).toBe('unparseable-verdict');
  });
});

describe('decideConductorReviewOutcome', () => {
  const minorFinding = {
    findingId: 'f-1',
    severity: 'minor',
    filePath: 'src/a.ts',
    line: 3,
  };

  it('a verified pass with minor-only findings carries them', () => {
    const decision = decideConductorReviewOutcome({
      verdict: 'passed',
      readOnlyVerified: true,
      findings: [minorFinding],
    });
    expect(decision.outcome).toBe('passed');
    expect(decision.reasonCode).toBe('review-passed');
    if (decision.outcome === 'passed') {
      expect(decision.detail).toBe('minor-only-findings');
      expect(decision.carriedMinors).toEqual([minorFinding]);
    }
  });

  it('a blocker finding fails the receipt whatever the verdict word says', () => {
    expect(
      decideConductorReviewOutcome({
        verdict: 'passed',
        readOnlyVerified: true,
        findings: [{ findingId: 'f-2', severity: 'blocker' }],
      }),
    ).toEqual({
      outcome: 'failed',
      reasonCode: 'review-failed',
      detail: null,
      carriedMinors: [],
    });
  });

  it('reads an unreadable review outcome as unknown', () => {
    const unreadableInputs: unknown[] = [
      null,
      undefined,
      42,
      'passed',
      [],
      Object.assign(Object.create(null), { verdict: 'passed' }) as object,
      { verdict: 'nonsense', readOnlyVerified: true, findings: [] },
      { verdict: 'passed', readOnlyVerified: true, findings: {} },
      { verdict: 'passed', readOnlyVerified: true, findings: [42] },
      { verdict: 'passed', readOnlyVerified: true, findings: [{ severity: 'catastrophic' }] },
      // A hole in the findings array is malformed, never a pass.
      Object.assign([minorFinding], { length: 2 }),
    ];
    for (const input of unreadableInputs) {
      expect(decideConductorReviewOutcome(input)).toEqual({
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail: 'unparseable-verdict',
        carriedMinors: [],
      });
    }
    // An unreadable input with an unknownReason carries the sanitized detail, never a pass.
    expect(
      decideConductorReviewOutcome({ verdict: 'unknown', findings: [], unknownReason: 'unparseable-verdict-no-json' }),
    ).toEqual({
      outcome: 'unknown',
      reasonCode: 'review-unknown',
      detail: 'unparseable-verdict-no-json',
      carriedMinors: [],
    });
    // An unverified receipt stays unknown even with minor-only findings.
    expect(
      decideConductorReviewOutcome({
        verdict: 'passed',
        readOnlyVerified: false,
        findings: [minorFinding],
      }),
    ).toMatchObject({ outcome: 'unknown', reasonCode: 'review-unknown' });
  });
});

describe('classifyGateCommandInfrastructureFailure', () => {
  const cmd = (exitCode: number | null): Record<string, unknown> => ({
    name: 'command 1: x', kind: 'command', verdict: 'fail', exitCode, durationMs: 1, detail: '?',
  });

  it('refuses an unreadable command result list', () => {
    const unreadableInputs: unknown[] = [
      null,
      undefined,
      42,
      'commands',
      // Array-like (not a real Array) is refused.
      { length: 1, 0: cmd(127) },
      // A hole refuses without invoking any getter.
      Object.assign([cmd(127)], { length: 2 }),
      // A getter on an array slot is refused (the getter is never invoked).
      (() => {
        const withGetter: unknown[] = [];
        Object.defineProperty(withGetter, 0, { get: () => { throw new Error('must not run'); }, enumerable: true });
        withGetter.length = 1;
        return withGetter;
      })(),
      // A getter on an element property is refused.
      [{ get exitCode(): number { throw new Error('must not run'); } }],
      // A transparent Proxy around the array or an element is refused.
      new Proxy([cmd(127)], {}),
      new Proxy(cmd(127), {}),
    ];
    for (const input of unreadableInputs) {
      expect(classifyGateCommandInfrastructureFailure(input, types.isProxy)).toEqual({
        ok: false,
        error: 'invalid-input',
      });
    }
    // A missing or untrusted detector fails closed too.
    expect(classifyGateCommandInfrastructureFailure([cmd(127)], undefined as never)).toEqual({
      ok: false,
      error: 'invalid-input',
    });
  });

  it('the first command exiting 127 is an infrastructure failure; a later 127 is not', () => {
    expect(classifyGateCommandInfrastructureFailure([cmd(127)], types.isProxy)).toEqual({
      ok: true,
      infrastructureFailure: true,
    });
    expect(classifyGateCommandInfrastructureFailure([cmd(0), cmd(127)], types.isProxy)).toEqual({
      ok: true,
      infrastructureFailure: false,
    });
    expect(classifyGateCommandInfrastructureFailure([], types.isProxy)).toEqual({
      ok: true,
      infrastructureFailure: false,
    });
  });

  it('keeps the strict cap on the command-results array', () => {
    expect(GATE_COMMAND_RESULTS_MAX).toBe(64);
    expect(
      classifyGateCommandInfrastructureFailure(Object.assign([], { length: GATE_COMMAND_RESULTS_MAX + 1 }), types.isProxy),
    ).toEqual({ ok: false, error: 'invalid-input' });
  });
});

describe('the decider re-exports', () => {
  it('gives the same functions through the decider and through the new file', () => {
    expect(decideFromDecider).toBe(decideConductorReviewOutcome);
    expect(sanitizeFromDecider).toBe(sanitizeJournalDetail);
    expect(classifyFromDecider).toBe(classifyGateCommandInfrastructureFailure);
    expect(gateMaxFromDecider).toBe(GATE_COMMAND_RESULTS_MAX);
    // A moved call site keeps its answer through the re-export.
    expect(
      decideFromDecider({ verdict: 'passed', readOnlyVerified: true, findings: [] }),
    ).toEqual({
      outcome: 'passed',
      reasonCode: 'review-passed',
      detail: null,
      carriedMinors: [],
    });
  });
});
