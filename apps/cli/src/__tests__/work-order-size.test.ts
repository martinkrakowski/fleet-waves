import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';

const dir = mkdtempSync(path.join(tmpdir(), 'work-order-size-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function size(...flags: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
  const code = await runCli(['work-order', 'size', ...flags], io, createFleetCliRuntime());
  return { code, out: out.join(''), err: err.join('') };
}

describe('work-order size', () => {
  it('prints the budget, the warnings and the recommendation, and exits 0 for a unit over the budget', async () => {
    const { code, out } = await size('--tier', '2', '--model', 'example/model', '--owned-paths', 'a,b,c,d,e,f,g');
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      outcome: 'sized',
      budget: { maxOwnedFiles: 6, maxChangedLines: 450 },
      warnings: [expect.stringContaining('7 owned files')],
      recommendations: [{ model: 'example/model', basis: 'budget' }],
    });
  });

  it('reads the budget line of a brief file', async () => {
    const brief = path.join(dir, 'brief.md');
    writeFileSync(brief, 'Size-budget: files=9 because one rename\n\n## Goal\n');
    const { out } = await size('--tier', '2', '--owned-paths', 'a,b,c,d,e,f,g', '--brief', brief);
    expect(JSON.parse(out)).toMatchObject({ budget: { maxOwnedFiles: 9, reason: 'one rename' }, warnings: [] });
  });

  it.each([
    [[], '--tier must be 1 or 2'],
    [['--tier', '3'], '--tier must be 1 or 2'],
    [['--tier', '1', '--changed-lines', '0'], '--changed-lines needs a positive whole number'],
    [['--tier', '1', '--brief', path.join(dir, 'absent.md')], '--brief must be a readable regular file'],
  ])('is a usage error for %j', async (flags, message) => {
    const { code, err } = await size(...flags);
    expect(code).toBe(2);
    expect(err).toContain(message);
  });
});
