import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { ReadyUnitSourceAdapter } from '../ReadyUnitSourceAdapter.adapter.js';

const COMMIT = 'a'.repeat(40);
let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ready-units-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** Writes files that changed at the given second. */
async function put(files: Record<string, string>, second = 100): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(folder, name), text);
    await utimes(join(folder, name), second, second);
  }
}

function adapter(answers: Record<string, string | null> = {}, calls: string[][] = []) {
  const commandExecutor: CommandExecutorPort = {
    run: async (argv) => {
      calls.push([...argv]);
      const stdout = answers[argv[3]] ?? null;
      return { exitCode: stdout === null ? 128 : 0, signal: null, stdout: stdout ?? '', stderr: '' };
    },
  };
  return new ReadyUnitSourceAdapter({ commandExecutor });
}

describe('ReadyUnitSourceAdapter', () => {
  it('lists each dispatch brief with its notes and hold file, and no copy or handover file', async () => {
    await put({
      'AB1.dispatch.md': 'x', 'AB1.notes.md': 'TIER: 1', 'AB1.HOLD-owner': '',
      'CD2.dispatch.md': 'x', 'CD2.HELD': '', 'CD2.dispatch.md.pre-1218': 'x', 'CD2.dispatch.r-par.md': 'x',
      'AB1B.dispatch.md': 'x', 'EF3.notes.md': 'TIER: 1',
    });
    const read = await adapter().readBriefs(folder);
    expect(read.outcome === 'read' && read.briefs.map(({ unitId, notes, holdFile, lint }) => [unitId, notes?.tier, holdFile, lint])).toEqual([
      ['AB1', 1, 'AB1.HOLD-owner', 'not-run'],
      ['AB1B', undefined, null, 'not-run'],
      ['CD2', undefined, 'CD2.HELD', 'not-run'],
    ]);
  });

  it('takes a lint result only when it is newer than the brief and its notes', async () => {
    await put({ 'A.dispatch.md': 'x', 'B.dispatch.md': 'x', 'C.dispatch.md': 'x', 'D.dispatch.md': 'x', 'D.notes.md': '' });
    await put({ 'lint.txt': '# unit exit\nA 0\nB 1\nD 0\n' }, 200);
    await put({ 'D.notes.md': 'TIER: 1' }, 300);
    const read = await adapter().readBriefs(folder, join(folder, 'lint.txt'));
    expect(read.outcome === 'read' && read.briefs.map(({ lint }) => lint)).toEqual(['clean', 'refused', 'not-run', 'older-than-brief']);
  });

  it('refuses an unreadable folder, notes entry or lint file instead of a shorter list', async () => {
    await put({ 'A.dispatch.md': 'x', 'lint.txt': 'A clean' });
    expect(await adapter().readBriefs(join(folder, 'absent'))).toEqual({ outcome: 'unreadable', source: 'briefs' });
    expect(await adapter().readBriefs(folder, join(folder, 'absent'))).toEqual({ outcome: 'unreadable', source: 'lint' });
    expect(await adapter().readBriefs(folder, join(folder, 'lint.txt'))).toEqual({ outcome: 'unreadable', source: 'lint' });
    await mkdir(join(folder, 'A.notes.md'));
    expect(await adapter().readBriefs(folder)).toEqual({ outcome: 'unreadable', source: 'briefs' });
  });

  it('reads subjects, the title line of a merge commit and the paths of one pinned commit', async () => {
    const calls: string[][] = [];
    const log = [
      'Merge pull request #7 from o/helper/ab1\x1f\nAB1: title\nmore\n\x1e',
      'feat: plain\x1fbody is not a title\n\x1e',
    ].join('\n');
    const main = await adapter({ 'rev-parse': `${COMMIT}\n`, log, 'ls-tree': 'a.ts\0b/c.ts\0' }, calls).readMain('/repo', 'origin/main');
    expect(main).toEqual({
      outcome: 'read',
      commit: COMMIT,
      subjects: ['Merge pull request #7 from o/helper/ab1', 'AB1: title', 'feat: plain'],
      paths: new Set(['a.ts', 'b/c.ts']),
    });
    expect(calls.map((argv) => argv[3])).toEqual(['rev-parse', 'log', 'ls-tree']);
    expect(calls.slice(1).every((argv) => argv.at(-1) === COMMIT)).toBe(true);
  });

  it.each([
    ['no such ref', {}],
    ['no log', { 'rev-parse': COMMIT, 'ls-tree': '' }],
    ['no tree', { 'rev-parse': COMMIT, log: '' }],
  ])('refuses main with %s', async (_name, answers) => {
    expect(await adapter(answers).readMain('/repo', 'origin/main')).toEqual({ outcome: 'unreadable' });
  });
});
