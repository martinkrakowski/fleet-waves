// The halt of new model work only, as the marker adapter stores it.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { haltForWorkWithoutModel } from '../../application/use-cases/conductor-halt-scope.js';
import { ConductorHaltAdapter } from './ConductorHaltAdapter.adapter.js';

const NOW = '2026-12-31T10:00:00.000Z';
const LATER = '2026-12-31T11:00:00.000Z';

function onDisk() {
  const stateDir = mkdtempSync(join(tmpdir(), 'halt-scope-'));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const reader = new ConductorHaltAdapter({ stateDir, readOnly: true });
  return {
    halt: new ConductorHaltAdapter({ stateDir }),
    scope: async () => reader.haltScope(await reader.read()),
    withoutModel: async () => (await haltForWorkWithoutModel(reader).read()).state,
    marker: () => JSON.parse(readFileSync(join(stateDir, 'conductor-halt.json'), 'utf8')) as unknown,
    markerFile: join(stateDir, 'conductor-halt.json'),
    scopeFile: join(stateDir, 'conductor-halt-scope.json'),
  };
}

describe('a halt of new model work only', () => {
  it('leaves the marker as a full halt for a reader that knows no scope', async () => {
    const { halt, scope, withoutModel, marker } = onDisk();
    await expect(halt.haltNewModelWork(NOW)).resolves.toMatchObject({ outcome: 'changed' });
    expect(marker()).toEqual([{ version: 1, halted: true, changedAtIso: NOW }]);
    expect(await scope()).toBe('new-model-work');
    expect(await withoutModel()).toBe('clear');
  });

  it.each(['not json', '[]', JSON.stringify([{ version: 1, haltChangedAtIso: NOW, scope: 'other' }])])(
    'is a full halt when its scope file holds %s', async (bytes) => {
      const { halt, scope, withoutModel, scopeFile } = onDisk();
      await halt.haltNewModelWork(NOW);
      writeFileSync(scopeFile, bytes);
      expect(await scope()).toBe('all');
      expect(await withoutModel()).toBe('halted');
    },
  );

  it('becomes a full halt when a plain halt is asked for over it, with the same stamp', async () => {
    const { halt, scope } = onDisk();
    await halt.haltNewModelWork(NOW);
    await expect(halt.set({ halted: true, nowIso: LATER })).resolves.toMatchObject({
      outcome: 'unchanged', record: { changedAtIso: NOW },
    });
    expect(await scope()).toBe('all');
  });

  it('never narrows a halt in force, and leaves a credit halt its owner', async () => {
    const { halt, scope } = onDisk();
    await halt.haltForCredit(NOW);
    await expect(halt.haltNewModelWork(LATER)).resolves.toMatchObject({ outcome: 'unchanged' });
    expect(await scope()).toBe('all');
    expect(await halt.isCreditHalt(await halt.read())).toBe(true);
  });

  it('is refused over an unreadable marker, which stays as it is and goes on halting everything', async () => {
    const { halt, withoutModel, markerFile } = onDisk();
    writeFileSync(markerFile, 'not json');
    await expect(halt.haltNewModelWork(NOW)).resolves.toEqual({ outcome: 'refused', reason: 'marker-unreadable' });
    expect(readFileSync(markerFile, 'utf8')).toBe('not json');
    expect(await withoutModel()).toBe('unreadable');
  });

  it('a credit halt that asks for it over an unreadable marker is a full halt', async () => {
    const { halt, scope, withoutModel, markerFile } = onDisk();
    writeFileSync(markerFile, 'not json');
    await expect(halt.haltForCredit(NOW, 'new-model-work')).resolves.toMatchObject({ outcome: 'changed' });
    expect(await scope()).toBe('all');
    expect(await withoutModel()).toBe('halted');
  });

  it('is lifted by the stamp check, and a later plain halt is full', async () => {
    const { halt, scope } = onDisk();
    await halt.haltNewModelWork(NOW);
    await expect(halt.liftIfChangedAt({ expectedChangedAtIso: LATER, nowIso: LATER })).resolves.toMatchObject({ outcome: 'halt-not-ours' });
    await expect(halt.liftIfChangedAt({ expectedChangedAtIso: NOW, nowIso: LATER })).resolves.toMatchObject({ outcome: 'lifted' });
    await halt.set({ halted: true, nowIso: LATER });
    expect(await scope()).toBe('all');
  });

  it('is the scope of a credit halt only when the floor asks for it', async () => {
    const memory = new ConductorHaltAdapter();
    await memory.haltForCredit(NOW, 'new-model-work');
    const state = await memory.read();
    expect([await memory.haltScope(state), await memory.isCreditHalt(state)]).toEqual(['new-model-work', true]);
  });

  it('reads as a halt for a port that knows no scope or cannot read it', async () => {
    const state = { state: 'halted', record: { version: 1, halted: true, changedAtIso: NOW } } as const;
    const read = async () => state;
    expect(await haltForWorkWithoutModel({ read }).read()).toBe(state);
    const failing = { read, haltScope: async () => Promise.reject(new Error('unreadable')) };
    expect(await haltForWorkWithoutModel(failing).read()).toBe(state);
  });
});
