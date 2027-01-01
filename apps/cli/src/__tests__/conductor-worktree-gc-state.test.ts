import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RefusedWorktreeHistoryEntry } from '../conductor-worktree-gc-state.js';
import { WORKTREE_GC_MAX_MEMO_ENTRIES, WORKTREE_GC_STATE_FILE, fileWorktreeGcScheduleStore } from '../conductor-worktree-gc-state.js';

const HEAD = '"nextDueMs":10,"lastRunMs":5,"runningUntilMs":0,"ownerToken":""';
const VALID_HISTORY = '{"firstRefusedAtMs":1,"lastRefusedAtMs":2,"reason":"dirty","alertedReason":null}';

const memoPair = (i: number): string => `"run-${i}":${1_000 + i}`;
const historyPair = (i: number): string => `"run-${i}":${VALID_HISTORY}`;

function pairs(count: number, make: (i: number) => string): string {
  return Array.from({ length: count }, (_, i) => make(i)).join(',');
}

function expectedEntries(count: number): { refusedMemo: Record<string, number>; refusedHistory: Record<string, RefusedWorktreeHistoryEntry> } {
  const refusedMemo: Record<string, number> = {};
  const refusedHistory: Record<string, RefusedWorktreeHistoryEntry> = {};
  for (let i = 0; i < count; i += 1) {
    refusedMemo[`run-${i}`] = 1_000 + i;
    refusedHistory[`run-${i}`] = { firstRefusedAtMs: 1, lastRefusedAtMs: 2, reason: 'dirty', alertedReason: null };
  }
  return { refusedMemo, refusedHistory };
}

const EXPECTED_BASE = { nextDueMs: 10, lastRunMs: 5, runningUntilMs: 0, ownerToken: '' };

describe('worktree gc schedule state load caps', () => {
  it('keeps the first 4096 valid memo and history entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-gc-state-'));
    try {
      for (const count of [WORKTREE_GC_MAX_MEMO_ENTRIES, WORKTREE_GC_MAX_MEMO_ENTRIES + 1]) {
        const text = `{${HEAD},"refusedMemo":{${pairs(count, memoPair)}},"refusedHistory":{${pairs(count, historyPair)}}}`;
        writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), text);
        expect(fileWorktreeGcScheduleStore(dir).load()).toEqual({
          ...EXPECTED_BASE,
          ...expectedEntries(Math.min(count, WORKTREE_GC_MAX_MEMO_ENTRIES)),
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips reserved and invalid entries without counting them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-v2-gc-state-'));
    try {
      const invalidMemo = [
        '"__proto__":1000',
        '"constructor":1001',
        '"prototype":1002',
        '"":1003',
        `"${'x'.repeat(257)}":1004`,
        '"bad-str":"1005"',
        '"bad-neg":-1',
        '"bad-frac":1.5',
      ].join(',');
      const invalidHistory = [
        `"__proto__":${VALID_HISTORY}`,
        `"constructor":${VALID_HISTORY}`,
        `"prototype":${VALID_HISTORY}`,
        `"":${VALID_HISTORY}`,
        `"${'x'.repeat(257)}":${VALID_HISTORY}`,
        '"bad-null":null',
        '"bad-array":[]',
        '"bad-first":{"firstRefusedAtMs":"x","lastRefusedAtMs":2,"reason":"dirty"}',
        '"bad-neg":{"firstRefusedAtMs":-1,"lastRefusedAtMs":2,"reason":"dirty"}',
        '"bad-order":{"firstRefusedAtMs":5,"lastRefusedAtMs":2,"reason":"dirty"}',
        '"bad-reason":{"firstRefusedAtMs":1,"lastRefusedAtMs":2,"reason":7}',
        '"bad-alert":{"firstRefusedAtMs":1,"lastRefusedAtMs":2,"reason":"dirty","alertedReason":5}',
      ].join(',');
      const text = `{${HEAD},"refusedMemo":{${invalidMemo},${pairs(WORKTREE_GC_MAX_MEMO_ENTRIES, memoPair)},"tail":9999},"refusedHistory":{${invalidHistory},${pairs(WORKTREE_GC_MAX_MEMO_ENTRIES, historyPair)},"tail":${VALID_HISTORY}}}`;
      writeFileSync(join(dir, WORKTREE_GC_STATE_FILE), text);
      const loaded = fileWorktreeGcScheduleStore(dir).load();
      expect(loaded).toEqual({ ...EXPECTED_BASE, ...expectedEntries(WORKTREE_GC_MAX_MEMO_ENTRIES) });
      expect(Object.getPrototypeOf(loaded?.refusedMemo)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(loaded?.refusedHistory)).toBe(Object.prototype);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
