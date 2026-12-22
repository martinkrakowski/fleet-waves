import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { FleetInstallation } from '@fleet/installation';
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

  it('answers for the active implementer seats of the installation, and registration uses the same setting', async () => {
    const seat = (id: string, more: object = {}) => ({ id, tool: 'opencode', model: `example/${id}`, roles: ['implementer'], costClass: 'paid', ...more });
    const installation = {
      schemaVersion: 2,
      forge: { mode: 'none' },
      seats: [seat('used', { contextTokens: 120_000 }), seat('off', { state: 'inactive' }), seat('step-off'), seat('unchained')],
      chains: { implementer: [{ seatId: 'used' }, { seatId: 'off' }, { seatId: 'step-off', state: 'inactive' }], fix: [], reviewer: [] },
      policy: { unitSize: { tier1: { maxOwnedFiles: 8 }, tier2: { maxOwnedFiles: 3 } } },
    } as unknown as FleetInstallation;
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await runCli(argv, { stdout: (text) => out.push(text), stderr: (text) => out.push(text) }, createFleetCliRuntime({ installation }));
      return { code, out: out.join('') };
    };
    const sized = await run('work-order', 'size', '--tier', '2');
    expect(JSON.parse(sized.out)).toMatchObject({ budget: { maxOwnedFiles: 3, from: { maxOwnedFiles: 'installation' } } });
    expect(JSON.parse(sized.out).recommendations).toEqual([expect.objectContaining({ model: 'example/used', basis: 'context-size' })]);
    // Eight files pass the size rule only at the raised Tier 1 budget; the next rule then wants a project profile.
    const register = async (risk: string) => (await run(
      'work-order', 'register', '--work-order-id', 'wo-1', '--project-id', 'p-1', '--task-id', 't-1', '--lane-id', 'l-1',
      '--repository', 'example/repo', '--base-commit', 'a'.repeat(40), '--policy-revision', 'r-1', '--risk', risk,
      '--owned-paths', 'a.ts,b.ts,c.ts,d.ts,e.ts,f.ts,g.ts,h.ts',
    )).out;
    expect(await register('standard')).toContain('project p-1 has no profile');
    expect(await register('high')).toContain('owned-paths-exceed-cap');
  });

  it('reads the budget line of a brief file', async () => {
    const brief = path.join(dir, 'brief.md');
    writeFileSync(brief, 'Size-budget: files=9 because one rename\n\n## Goal\n');
    const { out } = await size('--tier', '2', '--owned-paths', 'a,b,c,d,e,f,g', '--brief', brief);
    expect(JSON.parse(out)).toMatchObject({ budget: { maxOwnedFiles: 9, reason: 'one rename' }, warnings: [] });
  });

  it('takes a brief of exactly 64 KiB and refuses one byte more, or a directory', async () => {
    const brief = path.join(dir, 'long.md');
    const text = 'Size-budget: files=9 because one rename\n';
    writeFileSync(brief, text.padEnd(65_536, 'x'));
    expect((await size('--tier', '2', '--brief', brief)).code).toBe(0);
    writeFileSync(brief, text.padEnd(65_537, 'x'));
    for (const refused of [brief, dir]) {
      const { code, err } = await size('--tier', '2', '--brief', refused);
      expect(code).toBe(2);
      expect(err).toContain('--brief must be a readable regular file of at most 64 KiB');
    }
  });

  it.each(['work-orders.json', 'attempts.json', 'lane-runs.json'])('fails on an unreadable %s and leaves the state directory as it was', async (name) => {
    const stateDir = path.join(dir, `state-${name}`);
    mkdirSync(stateDir);
    writeFileSync(path.join(stateDir, name), '{ not json');
    const err: string[] = [];
    const code = await runCli(['work-order', 'size', '--tier', '2'], { stdout: () => undefined, stderr: (text) => err.push(text) }, createFleetCliRuntime({ stateDir }));
    expect(code).not.toBe(0);
    expect(readdirSync(stateDir)).toEqual([name]);
    expect(readFileSync(path.join(stateDir, name), 'utf8')).toBe('{ not json');
  });

  it.each([
    [[], '--tier must be 1 or 2'],
    [['--tier', '3'], '--tier must be 1 or 2'],
    [['--tier'], '--tier must be 1 or 2'],
    [['--tier', '1', '--changed-lines', '0'], '--changed-lines needs a positive whole number'],
    [['--tier', '1', '--owned-paths'], '--owned-paths needs one or more paths'],
    [['--tier', '1', '--owned-paths', 'a,,b'], '--owned-paths needs one or more paths'],
    [['--json', '{"tier":2,"ownedPaths":[null,{}]}'], '--owned-paths needs one or more paths'],
    [['--json', '{"tier":2,"ownedPaths":{}}'], '--owned-paths needs one or more paths'],
    [['--tier', '1', '--owned-path', 'a'], 'Unknown option for work-order size: ownedPath'],
    [['--json', '{"tier":2,"__proto__":{}}'], 'Unknown option for work-order size: __proto__'],
    [['--tier', '1', '--brief', path.join(dir, 'absent.md')], '--brief must be a readable regular file'],
  ])('is a usage error for %j', async (flags, message) => {
    const { code, err } = await size(...flags);
    expect(code).toBe(2);
    expect(err).toContain(message);
  });
});
