// `conductor seat-health list|clear` over a real temporary state directory.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { seatHealthAttentionKind, SeatHealthStoreAdapter, sha256HexDigest, type SeatHealthState } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-16T10:00:00.000Z';
const EARLIER = '2026-12-16T09:00:00.000Z';
const KEY = 'acme|opencode@host-a';
const OTHER = 'other|opencode@host-b';
const UNMARKED = 'third|opencode@host-a';

function throwingRunSubprocess(): never {
  throw new Error('no subprocess expected');
}

describe('conductor seat-health', () => {
  let stateDir: string;
  let file: string;
  let runtime: FleetCliRuntime;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'fleet-seat-health-'));
    file = join(stateDir, 'seat-health.json');
    runtime = createFleetCliRuntime({ stateDir, runSubprocess: throwingRunSubprocess });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const mark = (key: string) => ({ key, markedAtIso: EARLIER, code: 'provider-billing', lastProbeAtIso: null }) as const;
  const writeMarks = (...keys: string[]) =>
    writeFileSync(file, JSON.stringify({ version: 1, revision: 4, marks: keys.map(mark), cleared: [{ key: UNMARKED, clearedAtIso: EARLIER }] }));
  const stored = () => JSON.parse(readFileSync(file, 'utf8')) as SeatHealthState;

  async function run(args: readonly string[], place: { readonly stateDir?: string } = { stateDir }) {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
    const options = { now: () => NOW, ...place };
    const code = await conductorCommand(['seat-health', ...args], io, runtime, options);
    return { code, document: out.length === 0 ? null : (JSON.parse(out.join('')) as unknown), err: err.join('') };
  }

  async function raiseItemOf(key: string) {
    const kind = seatHealthAttentionKind(sha256HexDigest(key));
    const raised = await runtime.coordination.recordAttentionItem.recordAttentionItem(
      { projectId: 'project', kind, subject: { kind: 'project', ref: 'project' }, workOrderId: null, summary: 'A seat key is marked.' },
      'fleet-v2-conductor',
    );
    expect(raised.outcome).toBe('raised');
    return kind;
  }
  const openKinds = async () =>
    (await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open' })).items.map(({ item }) => item.kind);

  it('lists the marked keys without writing', async () => {
    expect(await run(['list'])).toMatchObject({ code: 0, document: { outcome: 'listed', keys: [] } });
    expect(existsSync(file)).toBe(false);
    writeMarks(KEY, OTHER);
    const before = readFileSync(file, 'utf8');
    expect((await run(['list'])).document).toEqual({ outcome: 'listed', keys: [KEY, OTHER] });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('clears one key, records when and resolves its item', async () => {
    writeMarks(KEY, OTHER);
    await raiseItemOf(KEY);
    const kept = await raiseItemOf(OTHER);
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { outcome: 'cleared', keys: [KEY], items: 'resolved' } });
    expect(stored()).toEqual({
      version: 1,
      revision: 5,
      marks: [mark(OTHER)],
      cleared: [{ key: UNMARKED, clearedAtIso: EARLIER }, { key: KEY, clearedAtIso: NOW }],
    });
    expect(await openKinds()).toEqual([kept]);
  });

  it('clears every key with --all', async () => {
    writeMarks(KEY, OTHER);
    await raiseItemOf(KEY);
    await raiseItemOf(OTHER);
    expect(await run(['clear', '--all'])).toMatchObject({ code: 0, document: { outcome: 'cleared', keys: [KEY, OTHER] } });
    expect(stored()).toMatchObject({ marks: [], cleared: [{ key: UNMARKED }, { key: KEY, clearedAtIso: NOW }, { key: OTHER, clearedAtIso: NOW }] });
    expect(await openKinds()).toEqual([]);
  });

  it('has nothing to do for --all when nothing is marked', async () => {
    writeMarks();
    expect(await run(['clear', '--all'])).toMatchObject({ code: 0, document: { outcome: 'nothing-marked', keys: [] } });
    expect(stored().revision).toBe(4);
  });

  it('counts a key without an attention item as done', async () => {
    writeMarks(KEY);
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { items: 'none' } });
  });

  const closing = () => vi.spyOn(runtime.coordination.clearAttentionItem, 'clearAttentionItem');
  const busy = { outcome: 'refused', code: 'conflict', reason: 'busy' } as const;

  it.each<[string, () => unknown]>([
    ['refuses', () => closing().mockResolvedValueOnce(busy)],
    ['throws', () => closing().mockRejectedValueOnce(new Error('store'))],
  ])('finishes a clear of one key by running it again when closing its item %s', async (_, failOnce) => {
    writeMarks(KEY, OTHER);
    await raiseItemOf(KEY);
    const kept = await raiseItemOf(OTHER);
    failOnce();
    expect(await run(['clear', KEY])).toMatchObject({ code: 1, document: { outcome: 'cleared', keys: [KEY], items: 'unresolved' } });
    expect(stored().marks).toEqual([mark(OTHER)]);
    expect(await openKinds()).toHaveLength(2);

    const afterClear = readFileSync(file, 'utf8');
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { outcome: 'items-closed', keys: [], items: 'resolved' } });
    expect(await openKinds()).toEqual([kept]);
    expect(readFileSync(file, 'utf8')).toBe(afterClear);
    expect(await run(['clear', KEY])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'not-marked' } });
  });

  it('finishes a clear of every key by running it again, and closes the other items meanwhile', async () => {
    writeMarks(KEY, OTHER);
    await raiseItemOf(KEY);
    await raiseItemOf(OTHER);
    const failing = closing().mockResolvedValueOnce(busy);
    expect(await run(['clear', '--all'])).toMatchObject({ code: 1, document: { outcome: 'cleared', items: 'unresolved' } });
    expect(await openKinds()).toHaveLength(1);
    failing.mockResolvedValueOnce(busy);
    expect(await run(['clear', '--all'])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'items-unresolved' } });
    expect(await run(['clear', '--all'])).toMatchObject({ code: 0, document: { outcome: 'items-closed', items: 'resolved' } });
    expect(await openKinds()).toEqual([]);
    expect(await run(['clear', '--all'])).toMatchObject({ code: 0, document: { outcome: 'nothing-marked' } });
  });

  it('reports items that cannot be listed with exit 1, whether or not a mark was cleared', async () => {
    writeMarks(KEY);
    await raiseItemOf(KEY);
    const listing = vi.spyOn(runtime.coordination.listAttentionItems, 'listAttentionItems').mockRejectedValue(new Error('store'));
    expect(await run(['clear', KEY])).toMatchObject({ code: 1, document: { outcome: 'cleared', items: 'unreadable' } });
    for (const target of [KEY, '--all']) {
      expect(await run(['clear', target])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'items-unreadable' } });
    }
    listing.mockRestore();
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { outcome: 'items-closed' } });
    expect(await openKinds()).toEqual([]);
  });

  it('never takes a damaged attention store for one without items, however often it is asked', async () => {
    writeMarks();
    writeFileSync(join(stateDir, 'attention-items.json'), '{');
    for (const target of [KEY, '--all', KEY, '--all']) {
      expect(await run(['clear', target])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'items-unreadable' } });
    }
  });

  it('keeps items of another kind and the item of a key marked meanwhile', async () => {
    writeMarks(KEY);
    await raiseItemOf(KEY);
    const kept = await raiseItemOf(OTHER);
    const raise = (kind: string) =>
      runtime.coordination.recordAttentionItem.recordAttentionItem(
        { projectId: 'project', kind, subject: { kind: 'project', ref: 'project' }, workOrderId: null, summary: 'Another notice.' },
        'fleet-v2-conductor',
      );
    await raise('seat-refused-other');
    await raise('credit-floor-low');
    const list = runtime.coordination.listAttentionItems.listAttentionItems.bind(runtime.coordination.listAttentionItems);
    vi.spyOn(runtime.coordination.listAttentionItems, 'listAttentionItems').mockImplementationOnce(async (request) => {
      writeMarks(OTHER);
      return list(request);
    });
    expect(await run(['clear', '--all'])).toMatchObject({ code: 0, document: { outcome: 'cleared', keys: [KEY], items: 'resolved' } });
    expect((await openKinds()).sort()).toEqual([kept, 'credit-floor-low', 'seat-refused-other'].sort());
  });

  it.each<[string, readonly string[]]>([
    ['no argument', []],
    ['another verb', ['drop', KEY]],
    ['list with an argument', ['list', KEY]],
    ['clear without a key', ['clear']],
    ['two keys', ['clear', KEY, OTHER]],
    ['a key and --all', ['clear', KEY, '--all']],
    ['an unknown flag', ['clear', '--every']],
    ['an empty key', ['clear', '']],
    ['a key without a host', ['clear', 'acme|opencode']],
    ['a reserved name', ['clear', '__proto__']],
    ['the text of a list', ['clear', JSON.stringify([KEY, OTHER])]],
    ['a key that is too long', ['clear', `acme|opencode@${'h'.repeat(256)}`]],
  ])('refuses a malformed key or missing argument with exit 2: %s', async (_, args) => {
    writeMarks(KEY);
    const before = readFileSync(file, 'utf8');
    const result = await run(args);
    expect(result).toMatchObject({ code: 2, document: null });
    expect(result.err).toContain('conductor seat-health takes list, clear <key> or clear --all');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses an unmarked key with exit 1', async () => {
    writeMarks(KEY);
    const before = readFileSync(file, 'utf8');
    expect(await run(['clear', UNMARKED])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'not-marked' } });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('writes nothing when the store is unreadable or there is no state directory', async () => {
    const contents = ['{', 'null', '{"version":2}', JSON.stringify({ version: 1, revision: 1, marks: [mark(KEY)], cleared: [], more: 1 })];
    for (const text of contents) {
      writeFileSync(file, text);
      for (const args of [['list'], ['clear', KEY], ['clear', '--all']]) {
        expect(await run(args)).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'store-unreadable' } });
      }
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
    writeMarks(KEY);
    const before = readFileSync(file, 'utf8');
    for (const place of [{}, { stateDir: '' }, { stateDir: ' ' }]) {
      const result = await run(['clear', KEY], place);
      expect(result).toMatchObject({ code: 2, document: null });
      expect(result.err).toContain('needs a durable state directory');
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('retries a stale save at most three times', async () => {
    writeMarks(KEY);
    const save = vi.spyOn(SeatHealthStoreAdapter.prototype, 'save');
    save.mockResolvedValueOnce({ outcome: 'refused', reason: 'stale' }).mockResolvedValueOnce({ outcome: 'refused', reason: 'stale' });
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { outcome: 'cleared' } });
    expect(save).toHaveBeenCalledTimes(3);
    expect(stored().marks).toEqual([]);

    writeMarks(KEY);
    save.mockClear();
    save.mockResolvedValue({ outcome: 'refused', reason: 'stale' });
    expect(await run(['clear', KEY])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'stale' } });
    expect(save).toHaveBeenCalledTimes(3);
  });

  it('works on the marks of the other writer after a stale save', async () => {
    writeMarks(KEY);
    const save = SeatHealthStoreAdapter.prototype.save;
    vi.spyOn(SeatHealthStoreAdapter.prototype, 'save').mockImplementationOnce(async function (this: SeatHealthStoreAdapter, revision, next) {
      await save.call(this, revision, { marks: [mark(KEY), mark(OTHER)], cleared: [] });
      return save.call(this, revision, next);
    });
    expect(await run(['clear', KEY])).toMatchObject({ code: 0, document: { outcome: 'cleared', keys: [KEY] } });
    expect(stored()).toMatchObject({ revision: 6, marks: [mark(OTHER)] });
  });

  it('reports a failed write with exit 1', async () => {
    writeMarks(KEY);
    vi.spyOn(SeatHealthStoreAdapter.prototype, 'save').mockResolvedValue({ outcome: 'refused', reason: 'write-failed' });
    expect(await run(['clear', KEY])).toMatchObject({ code: 1, document: { outcome: 'refused', reason: 'write-failed' } });
    expect(stored().marks).toEqual([mark(KEY)]);
  });
});
