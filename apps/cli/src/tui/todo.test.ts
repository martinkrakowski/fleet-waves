import { describe, expect, it } from 'vitest';

import type { OwnerTodoEntry, OwnerTodoList, SourceReading } from '@fleet/work-execution';

import { todoText } from './todo.js';

const NOW = '2026-11-03T10:04:00.000Z';

function entry(overrides: Partial<OwnerTodoEntry> = {}): OwnerTodoEntry {
  return {
    origin: 'owner-item',
    id: 'item-1',
    projectId: 'alpha',
    kind: 'merge',
    subject: 'merge the work order',
    sinceIso: '2026-11-01T10:04:00.000Z',
    ageDays: 2,
    gating: true,
    gatesLanes: [],
    namesLanes: [],
    questionIds: [],
    closedBy: 'merge-observed',
    commands: [],
    ...overrides,
  };
}

function list(overrides: Partial<OwnerTodoList> = {}): OwnerTodoList {
  const entries = overrides.entries ?? [];
  return {
    schemaVersion: 1,
    readAtIso: NOW,
    sources: [],
    complete: true,
    counts: {
      total: entries.length,
      gating: entries.filter((row) => row.gating).length,
      yours: entries.filter((row) => row.closedBy === 'owner').length,
      clearsItself: entries.filter((row) => row.closedBy !== 'owner').length,
    },
    parksWithoutItem: 0,
    entries,
    ...overrides,
  };
}

function reading(overrides: Partial<SourceReading>): SourceReading {
  return {
    source: 'owner-items',
    repository: null,
    readAtIso: NOW,
    status: 'read',
    ...overrides,
  };
}

describe('todoText', () => {
  it('says no owner to-dos recorded for a complete empty list', () => {
    const text = todoText(list());
    expect(text).toContain('no owner to-dos recorded');
    expect(text).toBe('total 0 · gating 0 · yours 0 · clears on its own 0\nno owner to-dos recorded');
  });

  it('never says empty for an incomplete list', () => {
    const text = todoText(
      list({
        complete: false,
        sources: [reading({ source: 'owner-items', status: 'not-read', reason: 'unavailable' })],
      }),
    );
    expect(text).toContain('unread sources: owner-items');
    expect(text).not.toContain('no owner to-dos recorded');
  });

  it('never says empty for an incomplete list with no entries and no sources', () => {
    const text = todoText(list({ complete: false, sources: [] }));
    expect(text).toContain('unread sources: some sources');
    expect(text).not.toContain('no owner to-dos recorded');
  });

  it('prints the unread line only for not-read sources with a reason', () => {
    const text = todoText(
      list({
        complete: false,
        sources: [
          reading({ source: 'owner-items', status: 'not-read', reason: 'quarantined' }),
          reading({ source: 'questions', status: 'not-read' }),
          reading({ source: 'runs', status: 'read' }),
        ],
      }),
    );
    expect(text).toContain('unread sources: owner-items\n');
    expect(text).not.toContain('questions');
    expect(text).not.toContain('runs');
  });

  it('says some sources when incomplete without a named source', () => {
    const text = todoText(list({ complete: false }));
    expect(text).toContain('unread sources: some sources');
  });

  it('never says empty while owner-items or questions is unread', () => {
    for (const source of ['owner-items', 'questions'] as const) {
      const text = todoText(
        list({
          complete: true,
          sources: [reading({ source, status: 'not-read', reason: 'unavailable' })],
        }),
      );
      expect(text).not.toContain('no owner to-dos recorded');
    }
  });

  it('shows the parks notice only when parks are above zero', () => {
    expect(todoText(list({ parksWithoutItem: 3 }))).toContain('3 parks without an owner item');
    expect(todoText(list({ parksWithoutItem: 0 }))).not.toContain('parks without an owner item');
    expect(todoText(list({ parksWithoutItem: null }))).not.toContain('parks without an owner item');
  });

  it('groups rows into Blocking lanes, Yours to do and Clears on its own', () => {
    const text = todoText(
      list({
        entries: [
          entry({ id: 'gating', gating: true, kind: 'merge', closedBy: 'merge-observed', subject: 'a merge' }),
          entry({ id: 'owner-gating', gating: true, closedBy: 'owner', subject: 'a gating owner item' }),
          entry({ id: 'mine', gating: false, closedBy: 'owner', subject: 'do this' }),
          entry({ id: 'choice', gating: false, closedBy: 'recorded-choice', subject: 'choose this' }),
          entry({ id: 'question', gating: false, closedBy: 'answer', subject: 'answer this' }),
        ],
      }),
    );
    expect(text).toBe(
      [
        'total 5 · gating 2 · yours 2 · clears on its own 3',
        'Blocking lanes (2)',
        '  [merge] a merge · alpha · 2d · merge-observed',
        '  [merge] a gating owner item · alpha · 2d · owner',
        'Yours to do (1)',
        '  [merge] do this · alpha · 2d · owner',
        'Clears on its own (2)',
        '  [merge] choose this · alpha · 2d · recorded-choice',
        '  [merge] answer this · alpha · 2d · answer',
      ].join('\n'),
    );
  });

  it('prints (no subject) and - for nulls and strips control characters from stored text', () => {
    const text = todoText(
      list({
        entries: [
          entry({
            projectId: null,
            subject: null,
            gating: false,
            closedBy: 'owner',
          }),
          entry({
            id: 'unsafe',
            projectId: 'a\u001b[31mb',
            subject: 'bad\u0007text',
            kind: 'decision',
            gating: false,
            closedBy: 'recorded-choice',
          }),
        ],
      }),
    );
    expect(text).toContain('[merge] (no subject) · - · 2d · owner');
    expect(text).toContain('[decision] bad text · a [31mb · 2d · recorded-choice');
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u0007');
  });

  it('shows (none) for an empty group when rows exist elsewhere', () => {
    const text = todoText(
      list({
        entries: [entry({ gating: false, closedBy: 'owner', subject: 'only mine' })],
      }),
    );
    expect(text).toContain('Blocking lanes (0)\n  (none)');
    expect(text).toContain('Yours to do (1)');
    expect(text).toContain('Clears on its own (0)\n  (none)');
  });
});
