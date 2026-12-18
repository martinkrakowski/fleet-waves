/**
 * Tests for bounded past-incident retrieval: ranked selection inside item and total byte budgets,
 * `continue` (never `break`) on an over-budget match, screening of the exact emitted string with
 * control and zero-width characters stripped, strict positive-integer limits, and typed refusals
 * that never echo corpus text.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IncidentRetrieval, type IncidentEntry } from '../incident-retrieval.js';

const KEY_BODY = 'a1B2c3D4'.repeat(4);
const NEW_INVISIBLE_CHARACTERS = ['\u200E', '\u200F', '\u061C', '\u2061', '\u2062', '\u2063', '\u2064'] as const;

function entry(over: Partial<IncidentEntry> = {}): IncidentEntry {
  return {
    id: 'INC-1',
    category: 'stalled-gate',
    summary: 'Gating runs had no job and the gate stalled.',
    ...over,
  };
}

function loaded(entries: readonly IncidentEntry[], options: unknown = {}): IncidentRetrieval {
  const retrieval = new IncidentRetrieval(options);
  for (const item of entries) {
    expect(retrieval.append(item)).toMatchObject({ ok: true });
  }
  return retrieval;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'incident-retrieval-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('incident retrieval', () => {
  it('retrieves ranked matching incidents within item and total byte budgets', async () => {
    const retrieval = loaded([
      entry({ id: 'INC-1', category: 'stalled-gate', summary: 'Gate stalled with no job.' }),
      entry({ id: 'INC-2', category: 'stalled-gate', summary: 'Gate job stalled after restart of the gate host.' }),
      entry({ id: 'INC-3', category: 'disk', summary: 'Disk quota exceeded on the worktree volume.' }),
      entry({ id: 'INC-4', category: 'stalled-gate', summary: 'Unrelated note.', resolution: 'Restart the gate job.' }),
    ]);

    const result = await retrieval.retrieve({ text: 'gate job stalled restart' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.items.map((item) => item.id)).toEqual(['INC-2', 'INC-4', 'INC-1']);
    expect(result.items[0]?.text).toBe('stalled-gate: Gate job stalled after restart of the gate host.');
    expect(result.items[1]?.text).toBe('stalled-gate: Unrelated note. | resolution: Restart the gate job.');
    for (const item of result.items) {
      expect(item.bytes).toBe(Buffer.byteLength(item.text, 'utf8'));
    }

    const limited = await retrieval.retrieve({ text: 'gate job stalled restart', maxItems: 2, maxItemBytes: 30 });
    expect(limited.ok).toBe(true);
    if (!limited.ok) {
      return;
    }
    expect(limited.items).toHaveLength(2);
    expect(limited.items.every((item) => item.bytes <= 30)).toBe(true);
    expect(limited.totalBytes).toBe(limited.items.reduce((sum, item) => sum + item.bytes, 0));

    const none = await retrieval.retrieve({ text: 'unmatched vocabulary only' });
    expect(none).toEqual({ ok: false, reason: 'no-match' });
  });

  it('retrieves from a JSON array corpus and a JSONL corpus file', async () => {
    const rows = [entry({ id: 'INC-7' }), entry({ id: 'INC-8', category: 'disk', summary: 'Disk quota exceeded.' })];
    const jsonPath = join(dir, 'corpus.json');
    const jsonlPath = join(dir, 'corpus.jsonl');
    writeFileSync(jsonPath, JSON.stringify(rows));
    writeFileSync(jsonlPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    for (const corpusPath of [jsonPath, jsonlPath]) {
      const result = await new IncidentRetrieval({ corpusPath }).retrieve({ text: 'disk quota' });
      expect(result).toMatchObject({ ok: true, items: [{ id: 'INC-8' }] });
    }
    const absent = await new IncidentRetrieval({ corpusPath: join(dir, 'absent.jsonl') }).retrieve({ text: 'disk' });
    expect(absent).toEqual({ ok: false, reason: 'no-match' });
  });

  it('skips an oversized match and selects a smaller later match within maxTotalBytes', async () => {
    const big = 'gate stalled '.repeat(8).trim();
    const retrieval = loaded([
      entry({ id: 'INC-A', category: 'gate', summary: 'gate stalled gate stalled' }),
      entry({ id: 'INC-B', category: 'gate', summary: big }),
      entry({ id: 'INC-C', category: 'gate', summary: 'gate' }),
    ]);

    const result = await retrieval.retrieve({
      text: 'gate stalled',
      maxItems: 3,
      maxItemBytes: 400,
      maxTotalBytes: 60,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.items.map((item) => item.id)).toEqual(['INC-A', 'INC-C']);
    expect(result.totalBytes).toBeLessThanOrEqual(60);

    const first = loaded([
      entry({ id: 'INC-X', category: 'gate', summary: `gate stalled ${'x'.repeat(200)}` }),
      entry({ id: 'INC-Y', category: 'gate', summary: 'gate' }),
    ]);
    const skipped = await first.retrieve({ text: 'gate stalled', maxItemBytes: 400, maxTotalBytes: 60 });
    expect(skipped).toMatchObject({ ok: true, items: [{ id: 'INC-Y' }] });
  });

  it('screens space-normalized and zero-width-split secret shapes and rejects control-only fields', async () => {
    const secretish = [
      `sk-\u200B${KEY_BODY}`,
      `sk-${KEY_BODY.slice(0, 16)}\u200D${KEY_BODY.slice(16)}`,
      `sk-\uFEFF${KEY_BODY}`,
      `sk-\u2060${KEY_BODY}`,
      `sk-\u00AD${KEY_BODY}`,
      `sk-\u202E${KEY_BODY}`,
      `sk-\u2066${KEY_BODY}`,
      `sk-\u0000${KEY_BODY}`,
      `ghp_\u200C${'A1b2C3d4E5'.repeat(3)}`,
      '-----BEGIN\u0000PRIVATE KEY-----',
      '-----BEGIN\tPRIVATE\nKEY-----'.replace('\nKEY', ' KEY'),
      '-----BEGIN\u200B PRIVATE KEY-----',
      `AKIA\u200B${'ABCDEFGH12345678'}`,
      'Authorization\u200B: opaque',
      'Authorization\u0000: opaque',
      'Cookie\u001F: session=opaque',
    ];
    for (const summary of secretish) {
      const retrieval = new IncidentRetrieval();
      const result = retrieval.append(entry({ summary }));
      expect(result.ok).toBe(false);
      expect(['secret-detected', 'client-content-detected']).toContain(result.ok ? '' : result.reason);
      expect(JSON.stringify(result)).not.toContain(KEY_BODY);
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
      expect(await retrieval.retrieve({ text: 'stalled gate' })).toEqual({ ok: false, reason: 'no-match' });
    }

    const split = new IncidentRetrieval().append(entry({ summary: `sk-\u200B${KEY_BODY}` }));
    expect(split).toEqual({ ok: false, reason: 'secret-detected' });
    const header = new IncidentRetrieval().append(entry({ summary: 'Authorization\u0000: opaque' }));
    expect(header).toEqual({ ok: false, reason: 'client-content-detected' });

    const controlOnly: Array<Partial<IncidentEntry>> = [
      { summary: '\u0000' },
      { summary: '\u200B\uFEFF \u009F' },
      { category: '\u0007' },
      { resolution: '\u200D' },
      { summary: '\u2060\u00AD\u202A\u202E\u2066\u2069' },
      { id: '\u0000' },
    ];
    for (const over of controlOnly) {
      expect(new IncidentRetrieval().append(entry(over))).toEqual({ ok: false, reason: 'malformed-corpus' });
    }

    const clean = new IncidentRetrieval();
    expect(clean.append(entry({ summary: 'Gate\u0000stalled\u200Bhard.' }))).toMatchObject({ ok: true });
    const emitted = await clean.retrieve({ text: 'gate stalled' });
    expect(emitted).toMatchObject({ ok: true, items: [{ text: 'stalled-gate: Gate stalled\u200Bhard.'.replace('\u200B', ' ') }] });
    expect(JSON.stringify(emitted)).not.toMatch(/\\u(0000|200b)/i);

    const filePath = join(dir, 'screened.jsonl');
    writeFileSync(filePath, `${JSON.stringify(entry())}\n${JSON.stringify(entry({ id: 'INC-2', summary: `sk-\u200B${KEY_BODY}` }))}\n`);
    const fromFile = await new IncidentRetrieval({ corpusPath: filePath }).retrieve({ text: 'gate' });
    expect(fromFile).toEqual({ ok: false, reason: 'secret-detected' });

    writeFileSync(filePath, `${JSON.stringify(entry({ summary: '\u0000' }))}\n`);
    expect(await new IncidentRetrieval({ corpusPath: filePath }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'malformed-corpus',
    });
  });

  it('screens a secret shape split by each new invisible character', async () => {
    for (const character of NEW_INVISIBLE_CHARACTERS) {
      const retrieval = new IncidentRetrieval();
      const result = retrieval.append(entry({ summary: `sk-${character}${KEY_BODY}` }));
      expect(result).toEqual({ ok: false, reason: 'secret-detected' });
      expect(JSON.stringify(result)).not.toContain(KEY_BODY);
      expect(await retrieval.retrieve({ text: 'stalled gate' })).toEqual({ ok: false, reason: 'no-match' });
    }
  });

  it('rejects a field made only of the new invisible characters', () => {
    expect(new IncidentRetrieval().append(entry({ summary: NEW_INVISIBLE_CHARACTERS.join('') }))).toEqual({
      ok: false,
      reason: 'malformed-corpus',
    });
  });

  it('strips the new invisible characters from a shaped entry and collapses the spaces', async () => {
    const retrieval = loaded([
      entry({ summary: `Gate${NEW_INVISIBLE_CHARACTERS.join('')}stalled  hard.` }),
    ]);
    const result = await retrieval.retrieve({ text: 'gate stalled hard' });

    expect(result).toMatchObject({ ok: true, items: [{ text: 'stalled-gate: Gate stalled hard.' }] });
    const output = result.ok ? result.items[0]?.text : '';
    expect(output).not.toMatch(/ {2}/);
    for (const character of NEW_INVISIBLE_CHARACTERS) {
      expect(output).not.toContain(character);
    }
  });

  it('turns a soft hyphen into a space in the shaped output', async () => {
    const retrieval = loaded([entry({ summary: 'Gate\u00ADstalled hard.' })]);
    const result = await retrieval.retrieve({ text: 'gate stalled hard' });

    expect(result).toMatchObject({ ok: true, items: [{ text: 'stalled-gate: Gate stalled hard.' }] });
  });

  it('refuses non-positive limit overrides adversarial inputs and oversized JSON arrays', async () => {
    const badLimits: unknown[] = [0, -1, 1.5, '100', Number.NaN, Number.POSITIVE_INFINITY, null, true];
    for (const bad of badLimits) {
      for (const key of ['maxCorpusBytes', 'maxCorpusEntries']) {
        const retrieval = new IncidentRetrieval({ [key]: bad });
        expect(await retrieval.retrieve({ text: 'gate' })).toEqual({ ok: false, reason: 'invalid-query' });
        expect(retrieval.append(entry())).toEqual({ ok: false, reason: 'invalid-query' });
      }
      for (const key of ['maxItems', 'maxItemBytes', 'maxTotalBytes']) {
        const retrieval = loaded([entry()]);
        expect(await retrieval.retrieve({ text: 'gate', [key]: bad })).toEqual({ ok: false, reason: 'invalid-query' });
      }
    }

    let trapCalls = 0;
    const trap = (): never => {
      trapCalls += 1;
      throw new Error('trap');
    };
    const hostile: unknown[] = [
      null,
      undefined,
      'gate',
      42,
      [],
      ['gate'],
      { text: 7 },
      { text: '' },
      { text: '\u0000' },
      { text: 'gate', extra: 1 },
      JSON.parse('{"text":"gate","__proto__":{"maxItems":1}}'),
      JSON.parse('{"text":"gate","constructor":{"prototype":{}}}'),
      new Proxy({ text: 'gate' }, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap }),
      {
        get text(): string {
          trapCalls += 1;
          throw new Error('getter');
        },
      },
      Object.create({ text: 'gate' }) as unknown,
    ];
    const retrieval = loaded([entry()]);
    for (const query of hostile) {
      expect(await retrieval.retrieve(query)).toEqual({ ok: false, reason: 'invalid-query' });
    }
    expect(trapCalls).toBe(0);
    expect(retrieval.append(JSON.parse('{"id":"X","category":"c","summary":"s","__proto__":{}}'))).toEqual({
      ok: false,
      reason: 'malformed-corpus',
    });
    expect(retrieval.append(new Proxy({}, { get: trap, ownKeys: trap }))).toEqual({ ok: false, reason: 'malformed-corpus' });
    expect(retrieval.append(null)).toEqual({ ok: false, reason: 'malformed-corpus' });
    expect(retrieval.append({ id: 'X', category: 'c', summary: 7 })).toEqual({ ok: false, reason: 'malformed-corpus' });
    expect(trapCalls).toBe(0);

    const arrayPath = join(dir, 'array.json');
    writeFileSync(arrayPath, JSON.stringify([entry({ id: 'A' }), entry({ id: 'B' }), entry({ id: 'C' })]));
    expect(await new IncidentRetrieval({ corpusPath: arrayPath, maxCorpusEntries: 2 }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-too-large',
    });
    writeFileSync(arrayPath, JSON.stringify([null, 1, 'x']));
    expect(await new IncidentRetrieval({ corpusPath: arrayPath, maxCorpusEntries: 2 }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-too-large',
    });
    expect(await new IncidentRetrieval({ corpusPath: arrayPath }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'malformed-corpus',
    });

    const linesPath = join(dir, 'lines.jsonl');
    writeFileSync(linesPath, 'not json\nnot json\nnot json\n');
    expect(await new IncidentRetrieval({ corpusPath: linesPath, maxCorpusEntries: 2 }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-too-large',
    });
    expect(await new IncidentRetrieval({ corpusPath: linesPath }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'malformed-corpus',
    });

    const bigPath = join(dir, 'big.jsonl');
    writeFileSync(bigPath, `${JSON.stringify(entry())}\n`.repeat(20));
    expect(await new IncidentRetrieval({ corpusPath: bigPath, maxCorpusBytes: 200 }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-too-large',
    });

    const target = join(dir, 'target.jsonl');
    const link = join(dir, 'link.jsonl');
    writeFileSync(target, `${JSON.stringify(entry())}\n`);
    symlinkSync(target, link);
    expect(await new IncidentRetrieval({ corpusPath: link }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-unreadable',
    });
    mkdirSync(join(dir, 'folder'));
    expect(await new IncidentRetrieval({ corpusPath: join(dir, 'folder') }).retrieve({ text: 'gate' })).toEqual({
      ok: false,
      reason: 'corpus-unreadable',
    });

    const capped = new IncidentRetrieval({ maxCorpusEntries: 1 });
    expect(capped.append(entry({ id: 'A' }))).toMatchObject({ ok: true });
    expect(capped.append(entry({ id: 'B' }))).toEqual({ ok: false, reason: 'corpus-too-large' });
    const bytes = new IncidentRetrieval({ maxCorpusBytes: 150 });
    expect(bytes.append(entry({ id: 'A' }))).toMatchObject({ ok: true });
    expect(bytes.append(entry({ id: 'B' }))).toEqual({ ok: false, reason: 'corpus-too-large' });
    expect(await bytes.retrieve({ text: 'gate' })).toMatchObject({ ok: true, items: [{ id: 'A' }] });
  });
});
