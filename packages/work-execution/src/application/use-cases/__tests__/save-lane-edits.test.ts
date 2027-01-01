import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CutoverJournalAdapter } from '../../../infrastructure/adapters/CutoverJournalAdapter.adapter.js';
import { LaneDiffCheckAdapter } from '../../../infrastructure/adapters/LaneDiffCheckAdapter.adapter.js';
import { LocalExecutor } from '../../../infrastructure/adapters/LocalExecutor.adapter.js';
import type { CutoverJournalPort } from '../../ports/out/CutoverJournalPort.out-port.js';
import type { LaneDiffCheckResult } from '../../ports/out/LaneDiffCheckPort.out-port.js';
import type { LaneEditSaveResult } from '../../ports/out/LaneEditSavePort.out-port.js';
import type { WorktreeRunState } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { SaveLaneEditsUseCase, type SaveLaneEditsDependencies } from '../SaveLaneEditsUseCase.use-case.js';

// One test runs the real diff check over a real git repository: over the default limit of 5 s on a busy host.
vi.setConfig({ testTimeout: 30_000 });

const PLAN = 'abcdef0123456789abcdef';
const KEY = `relaunch/${PLAN}/lane-1/save`;
const SAVE_REF = `refs/fleet/saved/${PLAN.slice(0, 12)}-lane-1`;
const TREE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);
const PATH_TEXT = '/srv/lanes/worktrees/lane-1';

const validRequest = (): Record<string, unknown> => ({
  planDigest: PLAN,
  laneId: 'lane-1',
  attemptId: 'attempt-1',
  worktreePath: PATH_TEXT,
  clonePath: '/srv/lanes/clone',
  recordedHost: { kind: 'opencode', remotePort: 46000, host: null, hostName: 'lanehost', agent: null, model: null, variant: null },
  baseCommit: 'c'.repeat(40),
  allowedPathPrefixes: ['packages/'],
  nowIso: '2026-11-06T10:00:00Z',
});

const saved = (outcome: 'saved' | 'already-saved' = 'saved', worktreeTreeDigest = TREE): LaneEditSaveResult => ({
  outcome, saveRef: SAVE_REF, commitId: COMMIT, treeDigest: TREE, worktreeTreeDigest,
});

/** Asked only for a lane with a repository of its own. */
const proveLaneRepository = async (): Promise<never> => { throw new Error('not expected'); };

interface Harness {
  readonly useCase: SaveLaneEditsUseCase;
  readonly journal: CutoverJournalPort;
  readonly events: string[];
  readonly state: {
    runner: WorktreeRunState | 'throws';
    diff: LaneDiffCheckResult;
    save: LaneEditSaveResult;
  };
  readonly saves: unknown[];
}

function harness(journal: CutoverJournalPort = new CutoverJournalAdapter()): Harness {
  const events: string[] = [];
  const saves: unknown[] = [];
  const state: Harness['state'] = { runner: { state: 'idle' }, diff: { outcome: 'clean' }, save: saved() };
  let counter = 0;
  const recording: CutoverJournalPort = {
    listByKeyPrefix: (prefix) => journal.listByKeyPrefix(prefix),
    append: async (entry) => {
      events.push(`journal:${entry.kind}`);
      return journal.append(entry);
    },
  };
  const deps: SaveLaneEditsDependencies = {
    diffCheck: { checkLaneDiff: async () => { events.push('diff'); return state.diff; } },
    runner: {
      inspectWorktreeRun: async () => {
        events.push('runner');
        if (state.runner === 'throws') throw new Error('boom');
        return state.runner as WorktreeRunState;
      },
    },
    laneSave: { proveLaneRepository, saveLaneEdits: async (request) => { events.push('save'); saves.push(request); return state.save; } },
    journal: recording,
    laneRecord: null,
    mintEntryId: () => `01HZ${String((counter += 1)).padStart(22, '0')}`,
  };
  return { useCase: new SaveLaneEditsUseCase(deps), journal, events, state, saves };
}

function withoutRunnerMethod(): SaveLaneEditsUseCase {
  const h = harness();
  return new SaveLaneEditsUseCase({
    diffCheck: { checkLaneDiff: async () => ({ outcome: 'clean' }) },
    runner: {},
    laneSave: { proveLaneRepository, saveLaneEdits: async () => saved() },
    journal: h.journal,
    laneRecord: null,
    mintEntryId: () => '01HZ0000000000000000000001',
  });
}

const invalid = { outcome: 'refused', reason: 'invalid-request', detail: null };

describe('SaveLaneEditsUseCase', () => {
  it('a null request is refused, never thrown', async () => {
    expect(await harness().useCase.execute(null)).toEqual(invalid);
  });

  it('a non-object request is refused, never thrown', async () => {
    const { useCase } = harness();
    for (const value of ['text', 5, undefined, [], () => 1]) expect(await useCase.execute(value)).toEqual(invalid);
  });

  it('a missing required field is refused as invalid-request', async () => {
    const { useCase, events } = harness();
    for (const field of Object.keys(validRequest())) {
      const request = validRequest();
      delete request[field];
      expect(await useCase.execute(request)).toEqual(invalid);
    }
    expect(events).toEqual([]);
  });

  it('a wrong-typed field is refused as invalid-request', async () => {
    const { useCase } = harness();
    const bad: Record<string, unknown> = {
      planDigest: 'xyz', laneId: 'a/b', attemptId: 5, worktreePath: 'relative/path', clonePath: 7,
      recordedHost: 'host', baseCommit: 'abc', allowedPathPrefixes: 'packages/', nowIso: '2026-11-06T10:00:00',
    };
    for (const [field, value] of Object.entries(bad)) {
      expect(await useCase.execute({ ...validRequest(), [field]: value })).toEqual(invalid);
    }
    expect(await useCase.execute({ ...validRequest(), recordedHost: null, attemptId: null })).not.toEqual(invalid);
  });

  it('a sparse array in allowedPathPrefixes is refused', async () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(await harness().useCase.execute({ ...validRequest(), allowedPathPrefixes: ['a/', , 'b/'] })).toEqual(invalid);
  });

  it('an unknown enum value in secretPatterns is refused', async () => {
    const { useCase } = harness();
    for (const secretPatterns of [[{ name: 'x', regex: 'not-a-regexp' }], [{ name: '', regex: /x/ }], [null], 'all']) {
      expect(await useCase.execute({ ...validRequest(), secretPatterns })).toEqual(invalid);
    }
    expect(await useCase.execute({ ...validRequest(), secretPatterns: [{ name: 'x', regex: /x/ }] })).toMatchObject({ outcome: 'saved' });
  });

  it('a throwing getter on the request is refused, never thrown', async () => {
    const request = validRequest();
    Object.defineProperty(request, 'laneId', { get: () => { throw new Error('boom'); }, enumerable: true });
    expect(await harness().useCase.execute(request)).toEqual(invalid);
  });

  it('a busy worktree is refused and nothing is journaled', async () => {
    const h = harness();
    h.state.runner = { state: 'running', sessionId: 'ses-1' };
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'worktree-busy', detail: null });
    expect(h.events).toEqual(['diff', 'runner']);
  });

  it('an unknown runner state is refused as worktree-state-unknown, never treated as idle', async () => {
    const h = harness();
    h.state.runner = { state: 'unknown', reason: 'ssh down' };
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'worktree-state-unknown', detail: null });
    h.state.runner = 'throws';
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'worktree-state-unknown', detail: null });
    expect(h.events).not.toContain('save');
    expect(h.events).not.toContain('journal:intent');
  });

  it('a missing runner method is refused as worktree-state-unknown', async () => {
    expect(await withoutRunnerMethod().execute(validRequest())).toEqual({
      outcome: 'refused', reason: 'worktree-state-unknown', detail: null,
    });
  });

  it('a diff check error is refused as diff-check-error', async () => {
    const h = harness();
    h.state.diff = { outcome: 'error', reason: `could not read ${PATH_TEXT}` };
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'diff-check-error', detail: null });
    expect(h.events).toEqual(['diff']);
  });

  it('a diff check finding is refused with counts by rule code only', async () => {
    const h = harness();
    h.state.diff = {
      outcome: 'findings',
      findings: [
        { path: 'packages/a.ts', line: 3, rule: 'secret-pattern:github-token' },
        { path: 'packages/b.ts', line: 9, rule: 'secret-pattern:github-token' },
        { path: 'docs/c.md', rule: 'outside-allowed-paths' },
      ],
    };
    expect(await h.useCase.execute(validRequest())).toEqual({
      outcome: 'refused',
      reason: 'diff-check-findings',
      detail: { 'secret-pattern:github-token': 2, 'outside-allowed-paths': 1 },
    });
  });

  it('a secret finding is refused and no save is attempted', async () => {
    const h = harness();
    h.state.diff = { outcome: 'findings', findings: [{ path: 'packages/a.ts', line: 1, rule: 'secret-pattern:aws-key' }] };
    const result = await h.useCase.execute(validRequest());
    expect(result).toMatchObject({ outcome: 'refused', reason: 'diff-check-findings' });
    expect(h.saves).toHaveLength(0);
    expect(h.events).toEqual(['diff']);
  });

  it('a diff finding or error on a running lane is refused before the runner is ever called', async () => {
    // Cost bound: one diff verdict per call; the runner inspect never runs.
    const h = harness();
    h.state.runner = { state: 'running', sessionId: 'ses-1' };
    h.state.diff = { outcome: 'findings', findings: [{ path: 'packages/a.ts', line: 1, rule: 'secret-pattern:aws-key' }] };
    expect(await h.useCase.execute(validRequest())).toEqual({
      outcome: 'refused', reason: 'diff-check-findings',
      detail: { 'secret-pattern:aws-key': 1 },
    });
    expect(h.events).toEqual(['diff']);
    h.state.diff = { outcome: 'error', reason: 'diff failed' };
    expect(await h.useCase.execute(validRequest())).toEqual({
      outcome: 'refused', reason: 'diff-check-error', detail: null,
    });
    expect(h.events).toEqual(['diff', 'diff']);
    expect(h.saves).toHaveLength(0);
    const listed = await h.journal.listByKeyPrefix(`relaunch/${PLAN}/lane-1/`);
    expect(listed.outcome === 'listed' && listed.entries).toEqual([]);
  });

  it('a real diff adapter refuses a running lane with a token-shaped file before any runner call', async () => {
    // Real LaneDiffCheckAdapter over a temp git repo; the fake token is
    // assembled from harmless parts. Cost: one git diff per call.
    const tok = `ghp_${'abcdefghij'}${'0123456789'}`;
    const dir = await mkdtemp(path.join(tmpdir(), 'save-lane-edits-real-'));
    const worktree = mkdtempSync(path.join(tmpdir(), 'save-lane-edits-wt-'));
    try {
      const run = (args: string[]): void => {
        execFileSync(args[0], args.slice(1), { cwd: worktree, encoding: 'utf8' });
      };
      run(['git', 'init', '-q', '.']);
      run(['git', 'config', 'user.email', 't@example.invalid']);
      run(['git', 'config', 'user.name', 't']);
      mkdirSync(path.join(worktree, 'packages/x/src'), { recursive: true });
      writeFileSync(path.join(worktree, 'packages/x/src/a.ts'), 'export const a = 1;\n');
      run(['git', 'add', '.']);
      run(['git', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
      const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
      writeFileSync(path.join(worktree, 'packages/x/src/b.ts'), `const t = "${tok}";\n`);
      let runnerCalls = 0;
      let saveCalls = 0;
      const useCase = new SaveLaneEditsUseCase({
        diffCheck: new LaneDiffCheckAdapter(new LocalExecutor()),
        runner: { inspectWorktreeRun: async () => { runnerCalls += 1; return { state: 'running', sessionId: 'ses-1' }; } },
        laneSave: { proveLaneRepository, saveLaneEdits: async () => { saveCalls += 1; return saved(); } },
        journal: new CutoverJournalAdapter({ stateDir: dir }),
        laneRecord: null,
        mintEntryId: () => '01HZ0000000000000000000001',
      });
      const request = { ...validRequest(), worktreePath: worktree, clonePath: worktree, baseCommit };
      const result = await useCase.execute(request);
      expect(result.outcome).toBe('refused');
      if (result.outcome !== 'refused') throw new Error('expected a refusal');
      expect(result.reason).toBe('diff-check-findings');
      if (result.reason === 'diff-check-findings' && result.detail !== null) {
        expect(Object.keys(result.detail)).toEqual(['secret-pattern:github-token']);
      }
      expect(runnerCalls).toBe(0);
      expect(saveCalls).toBe(0);
      const listed = await new CutoverJournalAdapter({ stateDir: dir }).listByKeyPrefix(`relaunch/${PLAN}/lane-1/`);
      expect(listed.outcome === 'listed' && listed.entries).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it('the intent is journaled before the save and the result after it', async () => {
    const h = harness();
    const result = await h.useCase.execute(validRequest());
    expect(result).toEqual({
      outcome: 'saved', planDigest: PLAN, laneId: 'lane-1', journalKey: KEY, saveRef: SAVE_REF, commitId: COMMIT, treeDigest: TREE,
    });
    expect(h.events).toEqual(['diff', 'runner', 'journal:intent', 'save', 'journal:result']);
    expect(h.saves[0]).toMatchObject({ saveRef: SAVE_REF, commitMessage: `fleet-v2 lane save ${PLAN.slice(0, 12)}` });
    const listed = await h.journal.listByKeyPrefix(`relaunch/${PLAN}/lane-1/`);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => [entry.kind, entry.outcome, entry.reasonCode])).toEqual([
      ['intent', undefined, undefined],
      ['result', 'completed', 'saved'],
    ]);
  });

  it('a repeat with the same key returns the recorded save and never saves twice', async () => {
    const h = harness();
    const first = await h.useCase.execute(validRequest());
    const again = await h.useCase.execute(validRequest());
    expect(again).toEqual(first);
    expect(h.saves).toHaveLength(1);
    const other = harness();
    other.state.save = saved('already-saved');
    await other.useCase.execute(validRequest());
    expect(await other.useCase.execute(validRequest())).toMatchObject({ outcome: 'already-saved', commitId: COMMIT });
    const refusedPass = harness();
    refusedPass.state.save = { outcome: 'refused', reason: 'save-ref-conflict' };
    await refusedPass.useCase.execute(validRequest());
    expect(await refusedPass.useCase.execute(validRequest())).toEqual({
      outcome: 'refused', reason: 'save-refused', detail: { reason: 'save-ref-conflict' },
    });
    expect(refusedPass.saves).toHaveLength(1);
  });

  it('a crash between the intent and the result is recovered by the next pass', async () => {
    const h = harness();
    await h.journal.append({ key: KEY, kind: 'intent', entryId: '01HZ9999999999999999999999', recordedAtIso: '2026-11-06T09:00:00Z' });
    const result = await h.useCase.execute(validRequest());
    expect(result).toMatchObject({ outcome: 'saved', commitId: COMMIT });
    expect(h.events).toEqual(['diff', 'runner', 'save', 'journal:result']);
    const listed = await h.journal.listByKeyPrefix(KEY);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.kind)).toEqual(['intent', 'result']);
  });

  it('an ambiguous save result is journaled as ambiguous and a later pass reconciles it', async () => {
    const h = harness();
    h.state.save = { outcome: 'unknown', reason: 'command-failed' };
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'unknown', reason: 'save-unknown' });
    h.state.save = saved();
    expect(await h.useCase.execute(validRequest())).toMatchObject({ outcome: 'saved' });
    const listed = await h.journal.listByKeyPrefix(KEY);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => [entry.kind, entry.outcome])).toEqual([
      ['intent', undefined], ['result', 'ambiguous'], ['result', 'completed'],
    ]);
    expect(h.saves).toHaveLength(2);
  });

  it('a journal refusal before the action stops the save', async () => {
    const real = new CutoverJournalAdapter();
    const refusing: CutoverJournalPort = {
      listByKeyPrefix: (prefix) => real.listByKeyPrefix(prefix),
      append: async () => ({ outcome: 'refused', reason: 'store-read-only' }),
    };
    const h = harness(refusing);
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'journal-unavailable', detail: null });
    expect(h.saves).toHaveLength(0);
    const throwing: CutoverJournalPort = { ...refusing, append: async () => { throw new Error('disk'); } };
    const second = harness(throwing);
    expect(await second.useCase.execute(validRequest())).toMatchObject({ reason: 'journal-unavailable' });
    expect(second.saves).toHaveLength(0);
  });

  it('an unreadable journal is refused as journal-unreadable, never as empty', async () => {
    const unreadable: CutoverJournalPort = {
      listByKeyPrefix: async () => ({ outcome: 'unreadable' }),
      append: async () => { throw new Error('must not append'); },
    };
    const h = harness(unreadable);
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'journal-unreadable', detail: null });
    expect(h.events).toEqual([]);
  });

  it('a tree digest mismatch is refused and journaled', async () => {
    const h = harness();
    h.state.save = saved('saved', 'd'.repeat(40));
    expect(await h.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'tree-digest-mismatch', detail: null });
    const listed = await h.journal.listByKeyPrefix(KEY);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => [entry.outcome, entry.reasonCode])).toEqual([
      [undefined, undefined], ['refused', 'tree-digest-mismatch'],
    ]);
  });

  it('no path, no line and no matched value appears in any result or detail', async () => {
    const secret = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const outputs: unknown[] = [];
    const findings = harness();
    findings.state.diff = {
      outcome: 'findings',
      findings: [{ path: `${PATH_TEXT}/.env`, line: 42, rule: 'secret-pattern:github-token' }, { path: secret, rule: 'protected-path' }],
    };
    outputs.push(await findings.useCase.execute(validRequest()));
    const errored = harness();
    errored.state.diff = { outcome: 'error', reason: `${PATH_TEXT} ${secret}` };
    outputs.push(await errored.useCase.execute(validRequest()));
    const ok = harness();
    outputs.push(await ok.useCase.execute(validRequest()));
    const refusedSave = harness();
    refusedSave.state.save = { outcome: 'refused', reason: 'unreadable-tree' };
    outputs.push(await refusedSave.useCase.execute(validRequest()));
    const text = JSON.stringify(outputs);
    for (const forbidden of [PATH_TEXT, '/srv/', secret, '.env', '"line"', '42']) expect(text).not.toContain(forbidden);
    const journaled = await ok.journal.listByKeyPrefix('relaunch/');
    expect(JSON.stringify(journaled)).not.toContain('/srv/');
  });

  it('a refused or unreadable final append preserves the outcome that already happened', async () => {
    const real = new CutoverJournalAdapter();
    const refusing: CutoverJournalPort = {
      listByKeyPrefix: (prefix) => real.listByKeyPrefix(prefix),
      append: async (entry) => entry.kind === 'result'
        ? { outcome: 'refused', reason: 'store-read-only' }
        : real.append(entry),
    };
    const throwing: CutoverJournalPort = {
      listByKeyPrefix: (prefix) => real.listByKeyPrefix(prefix),
      append: async (entry) => {
        if (entry.kind === 'result') throw new Error('disk');
        return real.append(entry);
      },
    };
    // A refused save whose refusal could not be recorded still reports the refusal.
    const refusedSave = harness(refusing);
    refusedSave.state.save = { outcome: 'refused', reason: 'save-ref-conflict' };
    expect(await refusedSave.useCase.execute(validRequest())).toEqual({
      outcome: 'refused', reason: 'save-refused', detail: { reason: 'save-ref-conflict' },
    });
    expect(refusedSave.saves).toHaveLength(1);
    // A successful save whose result could not be recorded still returns the save; the next pass reconciles.
    const savedOk = harness(throwing);
    expect(await savedOk.useCase.execute(validRequest())).toEqual({
      outcome: 'saved', planDigest: PLAN, laneId: 'lane-1', journalKey: KEY, saveRef: SAVE_REF, commitId: COMMIT, treeDigest: TREE,
    });
    expect(savedOk.saves).toHaveLength(1);
    // Only the intent stays on record, so the next pass re-runs the idempotent save and appends the result.
    const listed = await savedOk.journal.listByKeyPrefix(KEY);
    expect(listed.outcome === 'listed' && listed.entries.map((entry) => entry.kind)).toEqual(['intent']);
    // An ambiguous save result and a tree digest mismatch also preserve their outcomes.
    const ambiguous = harness(throwing);
    ambiguous.state.save = { outcome: 'unknown', reason: 'command-failed' };
    expect(await ambiguous.useCase.execute(validRequest())).toEqual({ outcome: 'unknown', reason: 'save-unknown' });
    const mismatch = harness(throwing);
    mismatch.state.save = saved('saved', 'd'.repeat(40));
    expect(await mismatch.useCase.execute(validRequest())).toEqual({ outcome: 'refused', reason: 'tree-digest-mismatch', detail: null });
  });

  it('an over-sized request is refused as invalid-request', async () => {
    const { useCase } = harness();
    const tooMany = Array.from({ length: 201 }, (_, index) => `p${index}/`);
    expect(await useCase.execute({ ...validRequest(), allowedPathPrefixes: tooMany })).toEqual(invalid);
    expect(await useCase.execute({ ...validRequest(), allowedPathPrefixes: ['x'.repeat(201)] })).toEqual(invalid);
    expect(await useCase.execute({ ...validRequest(), laneId: 'l'.repeat(65) })).toEqual(invalid);
    expect(await useCase.execute({ ...validRequest(), planDigest: 'a'.repeat(65) })).toEqual(invalid);
  });

  it('coexists in a real file-backed journal with v1 entries and sibling adopt intents carrying a request digest', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'save-lane-edits-'));
    try {
      const file = path.join(dir, 'cutover-journal.json');
      const otherKey = `relaunch/${PLAN}/lane-9/save`;
      const ulid = (n: number): string => `01HZ${String(n).padStart(22, '0')}`;
      await writeFile(file, JSON.stringify([
        { key: otherKey, kind: 'intent', entryId: ulid(901), recordedAtIso: '2026-11-06T09:00:00Z', schemaVersion: 1 },
        { key: otherKey, kind: 'result', entryId: ulid(902), recordedAtIso: '2026-11-06T09:00:01Z', outcome: 'completed', reasonCode: 'saved', schemaVersion: 1 },
      ]), 'utf8');
      const real = new CutoverJournalAdapter({ stateDir: dir });
      const adoptKey = `relaunch/${PLAN}/lane-1/adopt`;
      expect(await real.append({ key: adoptKey, kind: 'intent', entryId: ulid(903), recordedAtIso: '2026-11-06T09:30:00Z', digest: 'f'.repeat(64) })).toMatchObject({ outcome: 'appended' });
      const h = harness(real);
      expect(await h.useCase.execute(validRequest())).toMatchObject({ outcome: 'saved' });
      const listed = await new CutoverJournalAdapter({ stateDir: dir }).listByKeyPrefix(`relaunch/${PLAN}/lane-1/`);
      if (listed.outcome !== 'listed') throw new Error('expected a listing');
      expect(listed.entries.find((entry) => entry.key === adoptKey)?.digest).toBe('f'.repeat(64));
      const saveEntries = listed.entries.filter((entry) => entry.key === KEY);
      expect(saveEntries.map((entry) => entry.kind)).toEqual(['intent', 'result']);
      expect(saveEntries[0]).not.toHaveProperty('digest');
      expect(saveEntries[1]).toMatchObject({ outcome: 'completed' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
