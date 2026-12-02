/**
 * DX2 tests for the findings log: append-only JSONL at mode 0600 with byte and line budgets,
 * bounded reads that refuse a symlink, a non-regular file and a damaged row, and typed refusals
 * for hostile input. An unreadable log is never an empty list.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DoctorFindingRecord } from '../../../application/ports/out/FindingsLogPort.out-port.js';
import { FindingsLogJsonlAdapter } from '../FindingsLogJsonlAdapter.adapter.js';

const FAKE_KEY = `sk-${'a1B2c3D4'.repeat(4)}`;

function finding(over: Partial<DoctorFindingRecord> = {}): DoctorFindingRecord {
  return {
    invariantId: 'INV1',
    evidenceDigest: 'abcdef0123456789',
    recordedAtIso: '2026-12-02T12:00:00.000Z',
    category: 'stalled-gate',
    confidence: 0.7,
    action: 'DA-resume',
    summary: 'Gating runs have no job.',
    escalated: false,
    reasonCode: null,
    model: 'openrouter/openai/gpt-6-luna',
    promptVersion: 'doctor-prompt-v2',
    ...over,
  };
}

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'findings-'));
  file = join(dir, 'sentinel', 'findings.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('FindingsLogJsonlAdapter', () => {
  it('appends JSONL under sentinel/findings.jsonl at mode 0600 and reads findings back', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'appended' });
    expect(await log.appendFinding(finding({ recordedAtIso: '2026-12-02T12:10:00.000Z', escalated: true, reasonCode: 'diagnosis-timeout', action: 'none' }))).toEqual({ outcome: 'appended' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(2);
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T11:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings).toHaveLength(2);
  });

  it('keeps mode 0600 on an existing file regardless of its earlier mode', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, '', { mode: 0o644 });
    await new FindingsLogJsonlAdapter({ stateDir: dir }).appendFinding(finding());
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('lists only findings at or after sinceIso, and an absent file lists as empty', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.listRecentFindings({ sinceIso: '2026-12-02T00:00:00.000Z' })).toEqual({ outcome: 'listed', findings: [] });
    await log.appendFinding(finding({ recordedAtIso: '2026-12-02T10:00:00.000Z' }));
    await log.appendFinding(finding({ recordedAtIso: '2026-12-02T11:30:00.000Z' }));
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T11:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings.map((f) => f.recordedAtIso)).toEqual(['2026-12-02T11:30:00.000Z']);
  });

  it('works in memory when no state directory is given', async () => {
    const log = new FindingsLogJsonlAdapter({ maxLines: 2 });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'appended' });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'appended' });
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings).toHaveLength(2);
  });

  it('rotates a full log to one previous file, keeps recording, and still lists the rotated rows', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxLines: 2, retainMinutes: 0 });
    for (const minute of ['10', '11', '12']) {
      expect(await log.appendFinding(finding({ recordedAtIso: `2026-12-02T12:${minute}:00.000Z` }))).toEqual({ outcome: 'appended' });
    }
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(`${file}.1`, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T12:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings.map((f) => f.recordedAtIso.slice(14, 16))).toEqual(['10', '11', '12']);
    for (const minute of ['13', '14']) await log.appendFinding(finding({ recordedAtIso: `2026-12-02T12:${minute}:00.000Z` }));
    const after = await log.listRecentFindings({ sinceIso: '2026-12-02T12:00:00.000Z' });
    expect(after.outcome === 'listed' && after.findings.map((f) => f.recordedAtIso.slice(14, 16))).toEqual(['12', '13', '14']);
  });

  it('never rotates away a finding inside the retention window: the second rotation is refused and the original still lists', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxLines: 1, retainMinutes: 30 });
    const at = (m: string) => finding({ recordedAtIso: `2026-12-02T12:${m}:00.000Z` });
    expect(await log.appendFinding(at('00'))).toEqual({ outcome: 'appended' });
    expect(await log.appendFinding(at('05'))).toEqual({ outcome: 'appended' });
    expect(await log.appendFinding(at('10'))).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T11:30:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings.map((f) => f.recordedAtIso.slice(14, 16))).toEqual(['00', '05']);
    expect(await log.appendFinding(finding({ recordedAtIso: '2026-12-02T13:00:00.000Z' }))).toEqual({ outcome: 'appended' });
  });

  it('applies the same retention to an in-memory log', async () => {
    const log = new FindingsLogJsonlAdapter({ maxLines: 1, retainMinutes: 30 });
    await log.appendFinding(finding({ recordedAtIso: '2026-12-02T12:00:00.000Z' }));
    await log.appendFinding(finding({ recordedAtIso: '2026-12-02T12:05:00.000Z' }));
    expect(await log.appendFinding(finding({ recordedAtIso: '2026-12-02T12:10:00.000Z' }))).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
  });

  it('rotates on the byte budget too, and an in-memory log rotates the same way', async () => {
    const one = Buffer.byteLength(`${JSON.stringify(finding())}\n`);
    const bytes = new FindingsLogJsonlAdapter({ stateDir: dir, maxFileBytes: one * 2 + 10, retainMinutes: 0 });
    for (let i = 0; i < 3; i += 1) expect(await bytes.appendFinding(finding())).toEqual({ outcome: 'appended' });
    expect(existsSync(`${file}.1`)).toBe(true);
    const memory = new FindingsLogJsonlAdapter({ maxLines: 1, retainMinutes: 0 });
    await memory.appendFinding(finding({ recordedAtIso: '2026-12-02T12:10:00.000Z' }));
    await memory.appendFinding(finding({ recordedAtIso: '2026-12-02T12:20:00.000Z' }));
    const listed = await memory.listRecentFindings({ sinceIso: '2026-12-02T12:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings).toHaveLength(2);
  });

  it('refuses a record larger than the whole byte budget and does not rotate for it', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxFileBytes: 100 });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'log-budget-exhausted' });
    expect(existsSync(`${file}.1`)).toBe(false);
  });

  it('does not rotate away a damaged log', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, 'not json\n');
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, maxLines: 1 });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(existsSync(`${file}.1`)).toBe(false);
  });

  it('refuses read when the byte budget is exceeded by an existing file', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, `${JSON.stringify(finding())}\n`.repeat(3));
    const small = new FindingsLogJsonlAdapter({ stateDir: dir, maxFileBytes: 150 });
    expect(await small.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-too-large' });
  });

  it('refuses a symlink, a non-regular file and an unreadable store as unreadable, never empty', async () => {
    mkdirSync(join(dir, 'sentinel'));
    const real = join(dir, 'real.jsonl');
    writeFileSync(real, '');
    symlinkSync(real, file);
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-unreadable' });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    rmSync(file);
    mkdirSync(file);
    expect(await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' })).toEqual({ outcome: 'unreadable', reasonCode: 'store-unreadable' });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
  });

  it('refuses a malformed JSONL line and never appends over a damaged log', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, `${JSON.stringify(finding())}\nnot json\n`);
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' })).toEqual({ outcome: 'unreadable', reasonCode: 'malformed-row' });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'store-unreadable' });
    expect(readFileSync(file, 'utf8')).toBe(`${JSON.stringify(finding())}\nnot json\n`);
    writeFileSync(file, `${JSON.stringify({ ...finding(), extra: 1 })}\n`);
    expect(await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' })).toMatchObject({ outcome: 'unreadable' });
  });

  it('repairs a missing final newline instead of joining two rows', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, JSON.stringify(finding()));
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'appended' });
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' });
    expect(listed.outcome === 'listed' && listed.findings).toHaveLength(2);
  });

  it('returns lock-timeout when the lock is held', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(`${file}.lock`, 'held');
    const log = new FindingsLogJsonlAdapter({ stateDir: dir, lockTimeoutMs: 50 });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'refused', reasonCode: 'lock-timeout' });
  });

  it('refuses invalid record shapes without writing', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    const bad: unknown[] = [
      null,
      undefined,
      1,
      true,
      'x',
      Symbol('s'),
      5n,
      [],
      finding({ invariantId: 'INV99' as never }),
      finding({ evidenceDigest: 'short' }),
      finding({ recordedAtIso: 'noon' }),
      finding({ confidence: 2 }),
      finding({ action: 'DA-restart' as never }),
      finding({ summary: '' }),
      finding({ summary: 'a\nb' }),
      finding({ summary: `use ${FAKE_KEY}` }),
      finding({ reasonCode: 'Bad Code' }),
      { ...finding(), extra: 1 },
    ];
    for (const value of bad) {
      expect(await log.appendFinding(value as never)).toMatchObject({ outcome: 'refused' });
    }
    expect(() => statSync(file)).toThrow();
  });

  it('refuses a throwing getter, a Proxy, a sparse array, an array-like, an enormous length and polluting keys', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    const getter: Record<string, unknown> = { ...finding() };
    Object.defineProperty(getter, 'summary', { enumerable: true, get() { throw new Error('boom'); } });
    const polluted: Record<string, unknown> = { ...finding() };
    Object.defineProperty(polluted, 'prototype', { enumerable: true, value: 1, configurable: true });
    // eslint-disable-next-line no-sparse-arrays
    for (const value of [getter, new Proxy({ ...finding() }, {}), [, 1], { length: 1, 0: 'a' }, { length: 1e9 }, polluted, finding({ summary: 'x'.repeat(1e6) })]) {
      expect(await log.appendFinding(value as never)).toMatchObject({ outcome: 'refused' });
    }
    expect(await log.appendFinding(getter as never)).toEqual({ outcome: 'refused', reasonCode: 'hostile-input' });
    expect(() => statSync(file)).toThrow();
  });

  it('refuses null, undefined, a bad sinceIso, a Proxy and extra keys on list', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    for (const query of [null, undefined, 1, 'x', {}, { sinceIso: 'noon' }, { sinceIso: 5 }, { sinceIso: '2026-12-02T12:00:00.000Z', extra: 1 }, [], { length: 1e9 }]) {
      expect(await log.listRecentFindings(query as never)).toMatchObject({ outcome: 'unreadable' });
    }
    expect(await log.listRecentFindings(new Proxy({ sinceIso: '2026-12-02T12:00:00.000Z' }, {}) as never)).toEqual({
      outcome: 'unreadable',
      reasonCode: 'hostile-input',
    });
  });

  it('never echoes file content or a rejected value in a refusal', async () => {
    mkdirSync(join(dir, 'sentinel'));
    writeFileSync(file, `${FAKE_KEY}\n`);
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-01T00:00:00.000Z' });
    expect(JSON.stringify(listed)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(await log.appendFinding(finding({ summary: FAKE_KEY })))).not.toContain(FAKE_KEY);
  });
});

describe('FindingsLogJsonlAdapter model and promptVersion', () => {
  it('writes both fields on a row and reads them back', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    expect(await log.appendFinding(finding())).toEqual({ outcome: 'appended' });
    const row = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown>;
    expect(row.model).toBe('openrouter/openai/gpt-6-luna');
    expect(row.promptVersion).toBe('doctor-prompt-v2');
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T00:00:00.000Z' });
    expect(listed).toMatchObject({ outcome: 'listed', findings: [{ model: 'openrouter/openai/gpt-6-luna', promptVersion: 'doctor-prompt-v2' }] });
  });

  it('reads a row written before the fields existed, with both null, instead of making the log unreadable', async () => {
    const legacy = {
      invariantId: 'INV1',
      evidenceDigest: 'abcdef0123456789',
      recordedAtIso: '2026-12-02T12:00:00.000Z',
      category: 'stalled-gate',
      confidence: 0.7,
      action: 'none',
      summary: 'old row',
      escalated: false,
      reasonCode: null,
    };
    mkdirSync(join(dir, 'sentinel'), { recursive: true });
    writeFileSync(file, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    const listed = await log.listRecentFindings({ sinceIso: '2026-12-02T00:00:00.000Z' });
    expect(listed).toMatchObject({ outcome: 'listed', findings: [{ summary: 'old row', model: null, promptVersion: null }] });
    expect(await log.appendFinding(finding({ model: null, promptVersion: null }))).toEqual({ outcome: 'appended' });
  });

  it('refuses a malformed model or prompt version and an unknown extra key', async () => {
    const log = new FindingsLogJsonlAdapter({ stateDir: dir });
    for (const bad of [finding({ model: 'has space' }), finding({ promptVersion: 'x'.repeat(200) }), finding({ model: 5 as never }), { ...finding(), extra: 1 }]) {
      expect(await log.appendFinding(bad as never)).toMatchObject({ outcome: 'refused' });
    }
  });
});
