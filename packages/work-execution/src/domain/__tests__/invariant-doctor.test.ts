/**
 * DX1 tests for the Invariant Doctor domain: redaction and byte caps of the evidence bundle, the
 * debounce rule and the closed-menu answer check, each under hostile input. Every refusal is a
 * typed reason and never echoes the rejected value.
 */

import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  buildDoctorEvidenceBundle,
  allowedDoctorActions,
  bucketDigitRun,
  computeEvidenceDigest,
  DOCTOR_ACTION_GLOSSARY,
  DOCTOR_ACTION_MENU,
  DOCTOR_CATEGORIES,
  DOCTOR_NEXT_CHECKS,
  INSPECT_HOST_CHECKLIST,
  INVARIANT_ALLOWED_ACTIONS,
  INVARIANT_GLOSSARY,
  isBlindDrivenEvidence,
  MAX_BUNDLE_BYTES,
  MAX_EXCERPT_BYTES,
  parseDoctorDiagnosisAnswer,
  shouldTriggerDoctorDiagnosis,
} from '../invariant-doctor.js';
import { INVARIANT_IDS } from '../invariant-checks.js';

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

const CTX = { invariantId: 'INV1', blindDriven: false } as const;
const ANSWER = { category: 'stalled-gate', confidence: 0.8, action: 'DA-resume', nextCheck: 'none', summary: 'Runs are gating with no job.' };

describe('INSPECT_HOST_CHECKLIST', () => {
  it('is short fixed text naming the host checks and no host-specific detail', () => {
    expect(INSPECT_HOST_CHECKLIST.length).toBeLessThanOrEqual(300);
    for (const term of ['disk space', 'memory', 'swap', "lane server's health", 'stale locks', 'clock drift']) {
      expect(INSPECT_HOST_CHECKLIST.toLowerCase()).toContain(term);
    }
    expect(INSPECT_HOST_CHECKLIST).not.toMatch(/[/\\]|\b(ssh|systemctl|journalctl|sudo)\b|@|:/);
  });
});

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

  it('keeps the same digest when digit runs stay in their magnitude bucket and a different digest when words change', () => {
    const a = computeEvidenceDigest('INV3', ['6 runs gating since 12:01', 'no gate in 31 min']);
    const b = computeEvidenceDigest('INV3', ['9 runs gating since 12:04', 'no gate in 47 min']);
    const c = computeEvidenceDigest('INV3', ['9 runs queued since 12:04', 'no gate in 47 min']);
    const d = computeEvidenceDigest('INV4', ['6 runs gating since 12:01', 'no gate in 31 min']);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it('gives the same digest for same-bucket counts and a different digest across an order of magnitude', () => {
    const digest = (count: string) => computeEvidenceDigest('INV1', [`${count} runs gating`]);
    expect(digest('6')).not.toBe(digest('767'));
    expect(digest('6')).toBe(digest('19'));
    expect(digest('100')).toBe(digest('767'));
    expect(digest('0')).not.toBe(digest('1'));
    expect(digest('19')).not.toBe(digest('20'));
  });

  it('buckets digit runs at the magnitude boundaries', () => {
    const bucket = (digits: string) => bucketDigitRun(digits);
    expect(bucket('0')).toBe('#0');
    expect(bucket('00')).toBe('#0');
    expect(bucket('1')).toBe('#1-4');
    expect(bucket('4')).toBe('#1-4');
    expect(bucket('5')).toBe('#5-19');
    expect(bucket('19')).toBe('#5-19');
    expect(bucket('20')).toBe('#20-99');
    expect(bucket('99')).toBe('#20-99');
    expect(bucket('100')).toBe('#100+');
    expect(bucket('9'.repeat(400))).toBe('#100+');
  });

  it('keeps priorFindings out of the evidence digest', () => {
    const plain = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'] }, isProxy);
    const withPrior = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'], priorFindings: ['earlier note'] }, isProxy);
    expect(plain.ok && withPrior.ok && plain.bundle.evidenceDigest === withPrior.bundle.evidenceDigest).toBe(true);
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

  it('refuses malformed or hostile priorFindings with the named reason', () => {
    const withPrior = (priorFindings: unknown) => buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'], priorFindings }, isProxy);
    for (const bad of [null, 'one note', 7, { length: 1 }, { length: 1e9 }, ['a', 'b', 'c', 'd'], ['ok', 7], [{ note: 'x' }]]) {
      expect(withPrior(bad)).toEqual({ ok: false, reason: 'invalid-input' });
    }
    const sparse: unknown[] = [];
    sparse[1] = 'x';
    expect(withPrior(sparse)).toEqual({ ok: false, reason: 'invalid-input' });
    expect(withPrior(throwingGetter())).toEqual({ ok: false, reason: 'hostile-input' });
    let trapped = false;
    const proxy = new Proxy(['note'], { ownKeys: () => { trapped = true; return []; }, get: () => { trapped = true; return 'x'; } });
    expect(withPrior(proxy)).toEqual({ ok: false, reason: 'hostile-input' });
    expect(trapped).toBe(false);
    const polluted: Record<string, unknown> = { id: 'INV1', observedAt: NOW, evidence: [], priorFindings: ['note'] };
    Object.defineProperty(polluted, 'constructor', { enumerable: true, value: 1, configurable: true });
    expect(buildDoctorEvidenceBundle(polluted, isProxy)).toEqual({ ok: false, reason: 'hostile-input' });
  });

  it('redacts each prior finding summary and caps it to the summary length', () => {
    const result = buildDoctorEvidenceBundle(
      { id: 'INV1', observedAt: NOW, evidence: ['x'], priorFindings: [`token ${FAKE_KEY} seen`, 'diff --git a/x b/x', 'a'.repeat(300)] },
      isProxy,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const [secret, client, long] = result.bundle.priorFindings ?? [];
      expect(secret).toMatch(/^\[withheld: secret-shaped \(.+\)\]$/);
      expect(client).toBe('[withheld: client-content]');
      expect(long).toBe('a'.repeat(280));
      expect(JSON.stringify(result.bundle)).not.toContain(FAKE_KEY);
    }
  });

  it('omits priorFindings when absent or empty and keeps exactly three given entries in order', () => {
    const absent = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'] }, isProxy);
    const empty = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'], priorFindings: [] }, isProxy);
    expect(absent.ok && 'priorFindings' in absent.bundle).toBe(false);
    expect(empty.ok && 'priorFindings' in empty.bundle).toBe(false);
    const three = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'], priorFindings: ['a', 'b', 'c'] }, isProxy);
    expect(three.ok && three.bundle.priorFindings).toEqual(['a', 'b', 'c']);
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

  it('debounces the same invariant and digest inside the window', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(10)]), isProxy)).toEqual({ ok: true, trigger: false, reason: 'debounced' });
  });

  it('is due at once for a changed digest, whatever the window', () => {
    const other = { evidenceDigest: '0000000000000000' };
    expect(shouldTriggerDoctorDiagnosis(params([finding(29, other)]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(30, other)]), isProxy)).toMatchObject({ trigger: true });
  });

  it('is not debounced by another invariant or a future-dated finding', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(1, { invariantId: 'INV2' })]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(-5)]), isProxy)).toMatchObject({ trigger: true });
  });

  it('keeps an unchanged digest quiet for the long window (6 h by default) and triggers a changed one at once', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(300)]), isProxy)).toEqual({ ok: true, trigger: false, reason: 'debounced' });
    expect(shouldTriggerDoctorDiagnosis(params([finding(360)]), isProxy)).toMatchObject({ trigger: true });
    const other = { evidenceDigest: '0000000000000000' };
    expect(shouldTriggerDoctorDiagnosis(params([finding(1, other)]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(10, other)]), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(10, other), finding(100)]), isProxy)).toMatchObject({ trigger: false });
  });

  it('honours a configured long window and bounds it to 30 minutes to 24 hours', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(100)], { unchangedDebounceMinutes: 120 }), isProxy)).toMatchObject({ trigger: false });
    expect(shouldTriggerDoctorDiagnosis(params([finding(120)], { unchangedDebounceMinutes: 120 }), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([], { unchangedDebounceMinutes: 1440 }), isProxy)).toMatchObject({ ok: true });
    for (const value of [29, 1441, 1.5, '360', null, -1]) {
      expect(shouldTriggerDoctorDiagnosis(params([], { unchangedDebounceMinutes: value }), isProxy)).toEqual({ ok: false, reason: 'invalid-debounce-window' });
    }
  });

  it('never lets a long window shorter than the normal one shorten it', () => {
    expect(shouldTriggerDoctorDiagnosis(params([finding(40)], { debounceMinutes: 60, unchangedDebounceMinutes: 30 }), isProxy)).toMatchObject({ trigger: false });
  });

  it('honours a configured window and a zero window', () => {
    const other = { evidenceDigest: '0000000000000000' };
    expect(shouldTriggerDoctorDiagnosis(params([finding(50, other)], { debounceMinutes: 60 }), isProxy)).toMatchObject({ trigger: true });
    expect(shouldTriggerDoctorDiagnosis(params([finding(0, other)], { debounceMinutes: 0 }), isProxy)).toMatchObject({ trigger: true });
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
      const invariantId = INVARIANT_IDS.find((id) => INVARIANT_ALLOWED_ACTIONS[id].includes(action));
      expect(invariantId).toBeDefined();
      const result = parseDoctorDiagnosisAnswer({ ...ANSWER, action }, { invariantId: invariantId!, blindDriven: false }, isProxy);
      expect(result.ok && result.diagnosis.action).toBe(action);
    }
  });

  it('escalates an action outside the menu and never returns one', () => {
    for (const action of ['DA-restart', 'rm -rf /', '', 'da-resume', 5, null]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action }, CTX, isProxy)).toEqual({
        ok: false,
        escalate: true,
        reason: 'out-of-menu-action',
      });
    }
  });

  it('escalates bad confidence, category and summary with their named reasons', () => {
    for (const confidence of [-0.1, 1.1, '0.5', null]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, confidence }, CTX, isProxy)).toMatchObject({ ok: false, reason: 'invalid-confidence' });
    }
    for (const confidence of [NaN, Infinity]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, confidence }, CTX, isProxy).ok).toBe(false);
    }
    for (const category of ['', 'x'.repeat(65), 'a\nb', 5, 'gate-jobs-missing', 'Stalled-Gate']) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category }, CTX, isProxy)).toMatchObject({ ok: false, reason: 'invalid-category' });
    }
    for (const summary of ['', 'x'.repeat(281), 7, '   ']) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, summary }, CTX, isProxy)).toMatchObject({ ok: false, reason: 'invalid-summary' });
    }
  });

  it('escalates an answer missing nextCheck or naming a nextCheck outside the enum', () => {
    const withoutNextCheck: Record<string, unknown> = { ...ANSWER };
    delete withoutNextCheck.nextCheck;
    expect(parseDoctorDiagnosisAnswer(withoutNextCheck, CTX, isProxy)).toEqual({ ok: false, escalate: true, reason: 'invalid-next-check' });
    for (const nextCheck of ['restart-host', 'Check-Host-Load', '', 'check-host-load ', 5, null, ['none']]) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, nextCheck }, CTX, isProxy)).toEqual({
        ok: false,
        escalate: true,
        reason: 'invalid-next-check',
      });
    }
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, nextCheck: undefined }, CTX, isProxy)).toMatchObject({ ok: false, escalate: true });
  });

  it('returns exactly the nextCheck the answer named, for every value of the enum', () => {
    expect(DOCTOR_NEXT_CHECKS).toHaveLength(9);
    for (const nextCheck of DOCTOR_NEXT_CHECKS) {
      const result = parseDoctorDiagnosisAnswer({ ...ANSWER, nextCheck }, CTX, isProxy);
      expect(result.ok && result.diagnosis.nextCheck).toBe(nextCheck);
    }
  });

  it('escalates a secret-bearing or client-content answer without echoing it', () => {
    const secret = parseDoctorDiagnosisAnswer({ ...ANSWER, summary: `use ${FAKE_KEY}` }, CTX, isProxy);
    expect(secret).toEqual({ ok: false, escalate: true, reason: 'secret-detected' });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category: FAKE_GH }, CTX, isProxy)).toMatchObject({ reason: 'secret-detected' });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, summary: 'fix: ```rm -rf```' }, CTX, isProxy)).toMatchObject({ reason: 'invalid-summary' });
    expect(JSON.stringify(secret)).not.toContain(FAKE_KEY);
  });

  it('escalates an extra or missing key', () => {
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, extra: 1 }, CTX, isProxy).ok).toBe(false);
    expect(parseDoctorDiagnosisAnswer({ category: 'x', confidence: 1, action: 'none' }, CTX, isProxy).ok).toBe(false);
  });

  it('strips control characters from an accepted summary', () => {
    const result = parseDoctorDiagnosisAnswer({ ...ANSWER, summary: 'one\ntwo\u0000three' }, CTX, isProxy);
    expect(result.ok && result.diagnosis.summary).toBe('one two three');
  });

  it('escalates null, undefined, wrong primitives, a string of JSON, a Proxy and a throwing getter', () => {
    for (const bad of [null, undefined, 1, true, Symbol('s'), 5n, JSON.stringify(ANSWER), [ANSWER]]) {
      const result = parseDoctorDiagnosisAnswer(bad, CTX, isProxy);
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.escalate).toBe(true);
    }
    expect(parseDoctorDiagnosisAnswer(new Proxy({ ...ANSWER }, {}), CTX, isProxy)).toEqual({ ok: false, escalate: true, reason: 'hostile-input' });
    expect(parseDoctorDiagnosisAnswer(throwingGetter(), CTX, isProxy)).toMatchObject({ ok: false, escalate: true });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted: Record<string, unknown> = { ...ANSWER };
      Object.defineProperty(polluted, key, { enumerable: true, value: 1, configurable: true });
      expect(parseDoctorDiagnosisAnswer(polluted, CTX, isProxy).ok).toBe(false);
    }
  });
});

describe('doctor glossary and action map', () => {
  it('has a non-empty glossary line for every invariant id in the code and no other id', () => {
    expect(Object.keys(INVARIANT_GLOSSARY).sort()).toEqual([...INVARIANT_IDS].sort());
    for (const id of INVARIANT_IDS) {
      expect(INVARIANT_GLOSSARY[id].length).toBeGreaterThan(20);
    }
    expect(INVARIANT_GLOSSARY.INV7).toMatch(/lease/i);
    expect(INVARIANT_GLOSSARY.INV1).toMatch(/queued for a host gate slot/);
  });

  it('defines every action of the menu with its preconditions', () => {
    expect(Object.keys(DOCTOR_ACTION_GLOSSARY).sort()).toEqual([...DOCTOR_ACTION_MENU].sort());
    for (const action of DOCTOR_ACTION_MENU) {
      expect(DOCTOR_ACTION_GLOSSARY[action].definition.length).toBeGreaterThan(5);
      expect(DOCTOR_ACTION_GLOSSARY[action].preconditions.length).toBeGreaterThan(3);
    }
  });

  it('allows `none` for every invariant and only menu actions', () => {
    for (const id of INVARIANT_IDS) {
      expect(INVARIANT_ALLOWED_ACTIONS[id]).toContain('none');
      for (const action of INVARIANT_ALLOWED_ACTIONS[id]) expect(DOCTOR_ACTION_MENU).toContain(action);
    }
  });

  it('INV10 (active run without a worktree) is explained and answered with none only', () => {
    expect(INVARIANT_GLOSSARY.INV10).toMatch(/worktree/);
    expect([...INVARIANT_ALLOWED_ACTIONS.INV10]).toEqual(['none']);
    expect([...allowedDoctorActions('INV10', false)]).toEqual(['none']);
  });

  it('allows only none for a blind-driven failure', () => {
    for (const id of INVARIANT_IDS) expect(allowedDoctorActions(id, true)).toEqual(['none']);
    expect(allowedDoctorActions('INV1', false)).toContain('DA-resume');
  });

  it('recognises the probe-unavailable marker exactly', () => {
    expect(isBlindDrivenEvidence(['kind:probe-unavailable', 'sentinel-blind'])).toBe(true);
    expect(isBlindDrivenEvidence(['kind:probe-unavailable-ish'])).toBe(false);
    expect(isBlindDrivenEvidence([])).toBe(false);
  });
});

describe('parseDoctorDiagnosisAnswer: allowed actions and categories', () => {
  it('escalates an action the failed check does not allow, as disallowed-action', () => {
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-dup-driver' }, { invariantId: 'INV1', blindDriven: false }, isProxy)).toEqual({
      ok: false,
      escalate: true,
      reason: 'disallowed-action',
    });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-gc' }, { invariantId: 'INV4', blindDriven: false }, isProxy)).toMatchObject({
      reason: 'disallowed-action',
    });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-resume' }, { invariantId: 'INV1', blindDriven: false }, isProxy).ok).toBe(true);
  });

  it('accepts DA-inspect-host for INV1 and INV11 only, and refuses it for INV4 and when blind-driven', () => {
    for (const invariantId of ['INV1', 'INV11'] as const) {
      const result = parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-inspect-host' }, { invariantId, blindDriven: false }, isProxy);
      expect(result.ok && result.diagnosis.action).toBe('DA-inspect-host');
      expect([...INVARIANT_ALLOWED_ACTIONS[invariantId]]).toContain('DA-inspect-host');
    }
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-inspect-host' }, { invariantId: 'INV4', blindDriven: false }, isProxy)).toEqual({
      ok: false,
      escalate: true,
      reason: 'disallowed-action',
    });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-inspect-host' }, { invariantId: 'INV11', blindDriven: true }, isProxy)).toMatchObject({
      reason: 'disallowed-action',
    });
    const holders = INVARIANT_IDS.filter((id) => INVARIANT_ALLOWED_ACTIONS[id].includes('DA-inspect-host'));
    expect(holders).toEqual(['INV1', 'INV11']);
  });

  it('allows only none when the failure is blind-driven, even where the check allows more', () => {
    const blind = { invariantId: 'INV1', blindDriven: true } as const;
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'DA-resume' }, blind, isProxy)).toMatchObject({ ok: false, reason: 'disallowed-action' });
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category: 'probe-unavailable', action: 'none' }, blind, isProxy).ok).toBe(true);
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category: 'stalled-gate', action: 'none' }, blind, isProxy)).toEqual({
      ok: false,
      escalate: true,
      reason: 'invalid-category',
    });
  });

  it('still reports an out-of-menu action as out-of-menu, and refuses a missing or bad context', () => {
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, action: 'rm' }, CTX, isProxy)).toMatchObject({ reason: 'out-of-menu-action' });
    expect(parseDoctorDiagnosisAnswer(ANSWER, undefined as never, isProxy)).toMatchObject({ ok: false, escalate: true });
    expect(parseDoctorDiagnosisAnswer(ANSWER, { invariantId: 'INV99', blindDriven: false } as never, isProxy)).toMatchObject({ ok: false, escalate: true });
  });

  it('accepts exactly the category enum', () => {
    for (const category of DOCTOR_CATEGORIES) {
      expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category, action: 'none' }, CTX, isProxy).ok).toBe(true);
    }
    expect(parseDoctorDiagnosisAnswer({ ...ANSWER, category: 'something-else' }, CTX, isProxy)).toMatchObject({ reason: 'invalid-category' });
  });
});

describe('verdict history in the bundle', () => {
  it('carries codes only, up to 12, and omits an empty history', () => {
    const ok = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: [], verdictHistory: ['ok', 'fail', 'unknown'] }, isProxy);
    expect(ok.ok && ok.bundle.verdictHistory).toEqual(['ok', 'fail', 'unknown']);
    const none = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: [], verdictHistory: [] }, isProxy);
    expect(none.ok && 'verdictHistory' in none.bundle).toBe(false);
    expect(buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: [], verdictHistory: Array(13).fill('ok') }, isProxy)).toMatchObject({ ok: false });
    expect(buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: [], verdictHistory: ['ok', 'sk-secret'] }, isProxy)).toMatchObject({ ok: false });
  });

  it('does not change the evidence digest', () => {
    const a = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'] }, isProxy);
    const b = buildDoctorEvidenceBundle({ id: 'INV1', observedAt: NOW, evidence: ['x'], verdictHistory: ['fail'] }, isProxy);
    expect(a.ok && b.ok && a.bundle.evidenceDigest === b.bundle.evidenceDigest).toBe(true);
  });
});
