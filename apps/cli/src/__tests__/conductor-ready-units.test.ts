import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';

const OPTIONS = { now: () => '2026-12-22T00:00:00.000Z' } as ConductorCliOptions;
let root: string;

function git(...args: string[]): void {
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ready-units-cli-'));
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'OLD1: done');
  const notes = (owned: string, depends = 'none') =>
    `TIER: 1\nOWNED: ${owned}\nALLOWED: x\nGATE: x\nVERIFY: x\nDEPENDS: ${depends}\n`;
  const files = {
    'OLD1.dispatch.md': 'x',
    'AB1.dispatch.md': 'x', 'AB1.notes.md': notes('a.ts', 'OLD1'),
    'CD2.dispatch.md': 'x', 'CD2.notes.md': notes('b.ts', 'AB1'),
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(root, name), text);
    utimesSync(join(root, name), 100, 100);
  }
  writeFileSync(join(root, 'lint.txt'), 'AB1 0\nCD2 0\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const runtime = {
  execution: {
    workOrderRepository: { listWorkOrdersByProject: async () => [] },
    attemptRepository: { listAllAttempts: async () => [] },
    forgeRead: {
      listMergedPullRequestsSince: async () => ({ outcome: 'listed', pullRequests: [] }),
      listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [] }),
    },
  },
} as unknown as FleetCliRuntime;

async function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (text: string) => void out.push(text), stderr: (text: string) => void err.push(text) };
  const code = await conductorCommand(['ready-units', ...argv], io, runtime, OPTIONS);
  return { code, out: out.join(''), err: err.join('') };
}
const base = () => ['--briefs', root, '--checkout', root, '--ref', 'main', '--lint', join(root, 'lint.txt')];

describe('fleet-v2 conductor ready-units', () => {
  it('prints the ready unit first, the reason of the other, and only counts the merged one', async () => {
    const { code, out, err } = await run(...base());
    expect([code, err]).toEqual([0, '']);
    expect(out.split('\n')).toEqual([
      'AB1   T1    1  ready',
      'CD2   T1    0  depends                no proof of a merge: AB1',
      '',
      '1 merged, 1 depends, 1 ready',
      '',
    ]);
  });

  it('prints one JSON document, with the merged units when asked for all', async () => {
    const some = JSON.parse((await run(...base(), '--json')).out);
    expect(some).toMatchObject({ outcome: 'listed', mergedSinceIso: '2026-12-14T00:00:00.000Z', counts: { ready: 1, merged: 1 } });
    expect(some.units).toHaveLength(2);
    expect(JSON.parse((await run(...base(), '--json', '--all')).out).units).toHaveLength(3);
  });

  it('exits 1 below the wanted number of ready units and still prints the list', async () => {
    expect((await run(...base(), '--min', '1')).code).toBe(0);
    const { code, out, err } = await run(...base(), '--min', '2');
    expect([code, err]).toEqual([1, 'below 2 ready units: 1 ready, 0 unknown\n']);
    expect(out).toContain('AB1   T1');
  });

  it('exits 1 with the reason when main cannot be read', async () => {
    const { code, out } = await run('--briefs', root, '--checkout', root, '--ref', 'absent');
    expect([code, JSON.parse(out)]).toEqual([1, { outcome: 'refused', reason: 'main-unreadable' }]);
  });

  it.each([
    [[]],
    [['--briefs', '/briefs']],
    [['--briefs', 'relative', '--checkout', '/repo']],
    [['--briefs', '/briefs', '--checkout', '/repo', '--min', '-1']],
    [['--briefs', '/briefs', '--checkout', '/repo', '--budget-usd', 'two']],
    [['--briefs', '/briefs', '--checkout', '/repo', '--dispatch']],
  ])('refuses the arguments %j', async (argv) => {
    const { code, out, err } = await run(...argv);
    expect([code, out]).toEqual([2, '']);
    expect(err).toContain('Invalid conductor ready-units arguments');
  });
});
