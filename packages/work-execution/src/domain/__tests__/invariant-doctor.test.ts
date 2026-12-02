/**
 * DX1 tests for the Invariant Doctor domain: redaction and byte caps of the evidence bundle, the
 * debounce rule and the closed-menu answer check, each under hostile input. Every refusal is a
 * typed reason and never echoes the rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  buildDoctorEvidenceBundle,
  computeEvidenceDigest,
  DOCTOR_ACTION_MENU,
  MAX_BUNDLE_BYTES,
  MAX_EXCERPT_BYTES,
  parseDoctorDiagnosisAnswer,
  shouldTriggerDoctorDiagnosis,
} from '../invariant-doctor.js';

const isProxy = types.isProxy;
const NOW = '2026-12-02T12:00:00.000Z';
const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;
const FAKE_GH = `ghp_${'a1B2c3D4e5'.repeat(3)}`;

function bundleInput(evidence: unknown, id: unknown = 'INV1', observedAt: unknown = NOW): unknown {
  return { id, observedAt, evidence };
}

function build(evidence: unknown) {
  return buildDoctorEvidenceBundle(bundleInput(evidence), isProxy);
}

function throwingGetter(): unknown {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, 'id', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  return obj;
}

function pollutedKey(key: string): unknown {
  const obj: Record<string, unknown> = { id: 'INV1', observedAt: NOW, evidence: [] };
  Object.defineProperty(obj, key, { enumerable: true, value: 'x', configurable: true, writable: true });
  return obj;
}

const ANSWER = { category: 'gate-jobs-missing', confidence: 0.8, action: 'DA-resume', summary: 'Runs are gating with no job.' };

describe('buildDoctorEvidenceBundle', () => {
  it('builds a bundle of the invariant id, the time and the redacted excerpts', () => {
    const result = build(['count 3 runs gating']);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.invariantId).toBe('INV1');
      expect(result.bundle.observedAt).toBe(NOW);
      expect(result.bundle.excerpts).toEqual(['count 3 runs gating']);
      expect(result.bundle.evidenceDigest).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('withholds a secret-shaped excerpt by rule name and never echoes the secret', () => {
    const result = build([`token ${FAKE_KEY} seen`, `x ${FAKE_GH}`]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.excerpts[0]).toMatch(/^\[withheld: secret-shaped \(.+\)\]$/);
      expect(result.bundle.excerpts[1]).toMatch(/^\[withheld: secret-shaped \(.+\)\]$/);
      expect(JSON.stringify(result.bundle)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(result.bundle)).not.toContain(FAKE_GH);
    }
  });

  it('withholds an excerpt split by whitespace into a secret shape', () => {
    const split = `${FAKE_KEY.slice(0, 10)}\n${FAKE_KEY.slice(10)}`;
    const result = build([split]);
    expect(result.ok && result.bundle.excerpts[0]).toMatch(/^\[withheld: secret-shaped/);
  });

  it('withholds diff headers, fenced code blocks and worktree paths as client content', () => {
    const result = build([
      'diff --git a/x b/x\n+secret line',
      'see ```const a = 1``` here',
      'at /home/m/.worktrees/lane-a/file.ts',
      'tilde ~~~ block',
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bundle.excerpts).toEqual(Array(4).fill('[withheld: client-content]'));
    }
  });

  it('strips control characters from an excerpt', () => {
    const result = build(['a\u0000b\u001b[31mc\u007fd']);
    const cleaned = result.ok ? result.bundle.excerpts[0] : '\u0000';
    expect([...cleaned].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)).toBe(false);
  });

  it('cuts every excerpt to the byte cap on a character boundary', () => {
    const result = build(['é'.repeat(2000), 'a'.repeat(5000)]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      for (const excerpt of result.bundle.excerpts) {
        expect(new TextEncoder().encode(excerpt).length).toBeLessThanOrEqual(MAX_EXCERPT_BYTES);
      }
      expect(result.bundle.excerpts[0]).toBe('é'.repeat(512));
      expect(result.bundle.excerpts[0]).not.toContain('�');
    }
  });

  it('keeps the bundle total at or under the bundle cap after redaction', () => {
    const result = build(Array(8).fill('é'.repeat(2000)));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const total = result.bundle.excerpts.reduce((sum, e) => sum + new TextEncoder().encode(e).length, 0);
      expect(total).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);
    }
  });

  it('keeps the same digest when only digit runs change and a different digest when words change', () => {
    const a = computeEvidenceDigest('INV3', ['5 runs gating since 12:01', 'no gate in 31 min']);
    const b = computeEvidenceDigest('INV3', ['9 runs gating since 12:44', 'no gate in 47 min']);
    const c = computeEvidenceDigest('INV3', ['9 runs queued since 12:44', 'no gate in 47 min']);
    const d = computeEvidenceDigest('INV4', ['5 runs gating since 12:01', 'no gate in 31 min']);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it('refuses more than eight excerpts as too-many-excerpts', () => {
    expect(build(Array(9).fill('x'))).toEqual({ ok: false, reason: 'too-many-excerpts' });
  });

  it('refuses an unknown invariant id and a bad timestamp with their named reasons', () => {
    expect(buildDoctorEvidenceBundle(bundleInput([], 'INV99'), isProxy)).toEqual({ ok: false, reason: 'invalid-invariant-id' });
    expect(buildDoctorEvidenceBundle(bundleInput([], 'INV1', '2026-12-02 12:00'), isProxy)).toEqual({
      ok: false,
      reason: 'invalid-timestamp',
    });
  });

  it('refuses null, undefined and wrong primitives without throwing', () => {
    for (const bad of [null, undefined, 1, true, 'x', Symbol('s'), 10n]) {
      const result = buildDoctorEvidenceBundle(bad, isProxy);
      expect(result.ok).toBe(false);
    }
  });

  it('refuses a throwing getter and a Proxy as hostile-input without running them', () => {
    expect(buildDoctorEvidenceBundle(throwingGetter(), isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    let trapped = false;
    const proxy = new Proxy({}, { ownKeys: () => { trapped = true; return []; }, get: () => { trapped = true; return 1; } });
    expect(buildDoctorEvidenceBundle(proxy, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(trapped).toBe(false);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(buildDoctorEvidenceBundle(revocable.proxy, isProxy).ok).toBe(false);
  });

  it('refuses a non-array, a sparse array, an array-like and an enormous length', () => {
    expect(build('not-an-array').ok).toBe(false);
    // eslint-disable-next-line no-sparse-arrays
    expect(build([, 'x']).ok).toBe(false);
    expect(build({ length: 2, 0: 'a', 1: 'b' }).ok).toBe(false);
    expect(build({ length: 1e9 }).ok).toBe(false);
    expect(build(['x'.repeat(20_000)]).ok).toBe(false);
    expect(build([1, 2]).ok).toBe(false);
  });

  it('refuses prototype-polluting keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(buildDoctorEvidenceBundle(pollutedKey(key), isProxy).ok).toBe(false);
    }
  });

  it('never echoes a rejected value in a refusal', () => {
    const result = buildDoctorEvidenceBundle(bundleInput([], `INV-${FAKE_KEY}`), isProxy);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });
});

describe('shouldTriggerDoctorDiagnosis', () => {
  const digest = 'abcdef0123456789';
  const finding = (minutesAgo: number, over: Record<string, unknown> = {}) => ({
    invariantId: 'INV1',
    evidenceDigest: digest,
    recordedAtIso: new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString(),
    ...over,
  });
  const params = (recentFindings: unknown, over: Record<string, unknown> = {}) => ({
    invariantId: 'INV1',
    evidenceDigest: digest,
    nowIso: NOW,
    recentFindings,
    ...over,
  });

  it('is due when there are no recent findings', () => {
    expect(shouldTriggerDoctorDiagnosis(params([]), isProxy)).toEqual({ ok: true, trigger: true, reason: 'due' });
  });

  it('debounces the same invariant and digest inside the default 30 minute window', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(10)]), isProxy)).toEqual({ ok: true, trigger: false, reason: 'debounced' });
  });

  it('is due again at exactly the window edge and after it', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(30)]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(31)]), isProxy)).toMatchObject({ trigger: true });
  });

  it('is not debounced by another digest, another invariant or a future-dated finding', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(1, { evidenceDigest: '0000000000000000' })]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(1, { invariantId: 'INV2' })]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(-5)]), isProxy)).toMatchObject({ trigger: true });
  });

  it('honours a configured window and a zero window', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(50)], { debounceMinutes: 60 }), isProxy)).toMatchObject({ trigger: false });
    expect(shouldTriggerDoctorDiagnosis(params([finding(0)], { debounceMinutes: 0 }), isProxy)).toMatchObject({ trigger: true });
  });

  it('refuses a bad debounce window with invalid-debounce-window', () => {
    for (const bad of [-1, 1.5, 10_081, '30', null]) {
      expect(shouldTriggerDoctorDiagnosis(params([], { debounceMinutes: bad }), isProxy)).toEqual({
        ok: false,
        reason: 'invalid-debounce-window',
      });
    }
    for (const bad of [NaN, Infinity]) {
      expect(shouldTriggerDoctorDiagnosis(params([], { debounceMinutes: bad }), isProxy).ok).toBe(false);
    }
  });

  it('refuses a bad id, digest, time and finding shape with named reasons', () => {
    expect(shouldTriggerDoctorDiagnosis(params([], { invariantId: 'X' }), isProxy)).toEqual({ ok: false, reason: 'invalid-invariant-id' });
    expect(shouldTriggerDoctorDiagnosis(params([], { evidenceDigest: 'short' }), isProxy)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(shouldTriggerDoctorDiagnosis(params([], { nowIso: 'now' }), isProxy)).toEqual({ ok: false, reason: 'invalid-timestamp' });
    expect(shouldTriggerDoctorDiagnosis(params([finding(1, { recordedAtIso: 'x' })]), isProxy)).toEqual({ ok: false, reason: 'invalid-timestamp' });
    expect(shouldTriggerDoctorDiagnosis(params([{ invariantId: 'INV1' }]), isProxy).ok).toBe(false);
  });

  it('refuses null, undefined, wrong primitives, a Proxy, a throwing getter, a hole and an array-like', () => {
    for (const bad of [null, undefined, 1, true, Symbol('s'), 5n, 'x']) {
      expect(shouldTriggerDoctorDiagnosis(bad, isProxy).ok).toBe(false);
    }
    expect(shouldTriggerDoctorDiagnosis(new Proxy({}, {}), isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(shouldTriggerDoctorDiagnosis(throwingGetter(), isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
    // eslint-disable-next-line no-sparse-arrays
    expect(shouldTriggerDoctorDiagnosis(params([, finding(1)]), isProxy).ok).toBe(false);
    expect(shouldTriggerDoctorDiagnosis(params({ length: 1, 0: finding(1) }), isProxy).ok).toBe(false);
    expect(shouldTriggerDoctorDiagnosis(params({ length: 1e9 }), isProxy).ok).toBe(false);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = params([]) as Record<string, unknown>;
      Object.defineProperty(polluted, key, { enumerable: true, value: 1, configurable: true });
      expect(shouldTriggerDoctorDiagnosis(polluted, isProxy).ok).toBe(false);
    }
  });
});

describe('parseDoctorDiagnosisAnswer', () => {
  it('accepts an answer whose action is in the menu', () => {
    for (const action of DOCTOR_ACTION_MENU) {
      const result = parseDoctorDiagnosisAnswer({ ...ANSWER, action }, isProxy);
      expect(result.ok && result.diagnosis.action).toBe(action);
    }
  });

  it('escalates an action outside the menu and never returns one', () => {
    for (const action of ['DA-restart', 'rm -rf /', '', 'da-resume', 5, null]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action }, isProxy)).toEqual({
        ok: false,
        escalate: true,
        reason: 'out-of-menu-action',
      });
    }
  });

  it('escalates bad confidence, category and summary with their named reasons', () => {
    for (const confidence of [-0.1, 1.1, '0.5', null]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, confidence }, isProxy)).toMatchObject({ ok: false, reason: 'invalid-confidence' });
    }
    for (const confidence of [NaN, Infinity]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, confidence }, isProxy).ok).toBe(false);
    }
    for (const category of ['', 'x'.repeat(65), 'a\nb', 5]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category }, isProxy)).toMatchObject({ ok: false, reason: 'invalid-category' });
    }
    for (const summary of ['', 'x'.repeat(281), 7, '   ']) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, summary }, isProxy)).toMatchObject({ ok: false, reason: 'invalid-summary' });
    }
  });

  it('escalates a secret-bearing or client-content answer without echoing it', () => {
    const secret = parseDoctorDiagnosisAnswer({ ...ANSWER, summary: `use ${FAKE_KEY}` }, isProxy);
    expect(secret).toEqual({ ok: false, escalate: true, reason: 'secret-detected' });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category: FAKE_GH }, isProxy)).toMatchObject({ reason: 'secret-detected' });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, summary: 'fix: ```rm -rf```' }, isProxy)).toMatchObject({ reason: 'invalid-summary' });
    expect(JSON.stringify(secret)).not.toContain(FAKE_KEY);
  });

  it('escalates an extra or missing key', () => {
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, extra: 1 }, isProxy).ok).toBe(false);
    expect(parseDoctorDiagnosisAnswer({ category: 'x', confidence: 1, action: 'none' }, isProxy).ok).toBe(false);
  });

  it('strips control characters from an accepted summary', () => {
    const result = parseDoctorDiagnosisAnswer({ ...ANSWER, summary: 'one\ntwo\u0000three' }, isProxy);
    expect(result.ok && result.diagnosis.summary).toBe('one two three');
  });

  it('escalates null, undefined, wrong primitives, a string of JSON, a Proxy and a throwing getter', () => {
    for (const bad of [null, undefined, 1, true, Symbol('s'), 5n, JSON.stringify(ANSWER), [ANSWER]]) {
      const result = parseDoctorDiagnosisAnswer(bad, isProxy);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.escalate).toBe(true);
    }
    expect(parseDoctorDiagnosisAnswer(new Proxy({ ...ANSWER }, {}), isProxy)).toEqual({ ok: false, escalate: true, reason: 'hostile-input' });
    expect(parseDoctorDiagnosisAnswer(throwingGetter(), isProxy)).toMatchObject({ ok: false, escalate: true });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted: Record<string, unknown> = { ...ANSWER };
      Object.defineProperty(polluted, key, { enumerable: true, value: 1, configurable: true });
      expect(parseDoctorDiagnosisAnswer(polluted, isProxy).ok).toBe(false);
    }
  });
});
