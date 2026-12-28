/**
 * `fleet-v2 conductor seat-health list` prints the seat keys marked as refused by their provider, and
 * `seat-health clear <key>` (or `clear --all`) removes marks, records when, so older refusals never mark the key
 * again, and resolves the key's attention item. A clear always goes on to the items, so one that stopped half-way is
 * finished by running it again. Each prints one JSON document that carries keys and fixed codes only: exit 0 done, 1
 * refused, 2 usage error or no state directory. The store's lock and revision keep a clear safe while the driver runs,
 * so no lease is taken.
 */

import {
  isSeatKey,
  seatHealthAttentionKind,
  SeatHealthStoreAdapter,
  sha256HexDigest,
  type SeatHealthStorePort,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** Saves of one clear before it gives up on other writers that keep coming first. */
const MAX_SAVES = 3;
const ACTOR = 'cli';
/** The form of `seatHealthAttentionKind`. A kind holds only a digest, so an item without a mark cannot name its key. */
const ITEM_KIND = new RegExp(`^${seatHealthAttentionKind('')}[0-9a-f]{8}$`);

type Parsed =
  | { readonly kind: 'list' }
  /** `key` is null for `--all`. */
  | { readonly kind: 'clear'; readonly key: string | null }
  | { readonly kind: 'usage' };

type Cleared =
  | { readonly outcome: 'cleared' | 'not-marked'; readonly keys: readonly string[] }
  | { readonly outcome: 'refused'; readonly reason: 'store-unreadable' | 'stale' | 'write-failed' };

/** `none`: no open item was left to close. `unreadable`: which items are open is not known. `unresolved`: one stayed open. */
type Items = 'resolved' | 'none' | 'unreadable' | 'unresolved';

function parseArgs(argv: readonly string[]): Parsed {
  const [verb, target, ...rest] = argv;
  if (verb === 'list' && target === undefined) {
    return { kind: 'list' };
  }
  if (verb !== 'clear' || target === undefined || rest.length > 0) {
    return { kind: 'usage' };
  }
  if (target === '--all') {
    return { kind: 'clear', key: null };
  }
  // `isSeatKey` bounds the length before it looks at the form.
  return isSeatKey(target) ? { kind: 'clear', key: target } : { kind: 'usage' };
}

function print(io: CliIo, document: Readonly<Record<string, unknown>>, code: number): number {
  io.stdout(`${JSON.stringify(document)}\n`);
  return code;
}

function usage(io: CliIo, message: string): number {
  io.stderr(`${message}\n${CONDUCTOR_HELP}\n`);
  return 2;
}

async function list(store: SeatHealthStorePort, io: CliIo): Promise<number> {
  const loaded = await store.load();
  if (loaded.outcome !== 'ok') {
    return print(io, { outcome: 'refused', reason: 'store-unreadable' }, 1);
  }
  return print(io, { outcome: 'listed', keys: loaded.state.marks.map((mark) => mark.key) }, 0);
}

/** Each try works on the state it has just loaded, so a stale save never writes over another writer's marks. */
async function clearMarks(store: SeatHealthStorePort, key: string | null, nowIso: () => string): Promise<Cleared> {
  for (let tries = 0; tries < MAX_SAVES; tries += 1) {
    const loaded = await store.load();
    if (loaded.outcome !== 'ok') {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const { revision, marks, cleared } = loaded.state;
    const keys = marks.map((mark) => mark.key).filter((marked) => key === null || marked === key);
    if (keys.length === 0) {
      return { outcome: 'not-marked', keys };
    }
    const clearedAtIso = nowIso();
    const saved = await store.save(revision, {
      marks: marks.filter((mark) => !keys.includes(mark.key)),
      cleared: [...cleared, ...keys.map((entry) => ({ key: entry, clearedAtIso }))],
    });
    if (saved.outcome === 'saved') {
      return { outcome: 'cleared', keys };
    }
    if (saved.reason !== 'stale') {
      return { outcome: 'refused', reason: saved.reason === 'unreadable' ? 'store-unreadable' : 'write-failed' };
    }
  }
  return { outcome: 'refused', reason: 'stale' };
}

const kindOf = (key: string): string => seatHealthAttentionKind(sha256HexDigest(key));

/**
 * The open items of the key, or of every key for null, that belong to no marked key; null when that cannot be read.
 * The items are read before the marks: an item is raised after its mark, so one of a key marked meanwhile is kept.
 */
async function openItemsOf(store: SeatHealthStorePort, runtime: FleetCliRuntime, key: string | null) {
  try {
    const { items } = await runtime.coordination.listAttentionItems.listAttentionItems({ state: 'open' });
    const loaded = await store.load();
    if (loaded.outcome !== 'ok') {
      return null;
    }
    const markedKinds = new Set(loaded.state.marks.map((mark) => kindOf(mark.key)));
    return items
      .map((entry) => entry.item)
      .filter(({ kind }) => (key === null ? ITEM_KIND.test(kind) : kind === kindOf(key)) && !markedKinds.has(kind));
  } catch {
    return null;
  }
}

/** Closes what `openItemsOf` finds; one item that cannot be closed does not keep the others open. */
async function closeItems(store: SeatHealthStorePort, runtime: FleetCliRuntime, key: string | null): Promise<Items> {
  const items = await openItemsOf(store, runtime, key);
  if (items === null) {
    return 'unreadable';
  }
  let result: Items = items.length === 0 ? 'none' : 'resolved';
  for (const { projectId, kind, subject } of items) {
    const request = { action: 'resolve', projectId, kind, subject, reason: 'resolved' } as const;
    const closed = await runtime.coordination.clearAttentionItem
      .clearAttentionItem(request, 'cli', ACTOR)
      .then(({ outcome }) => outcome !== 'refused')
      .catch(() => false);
    if (!closed) {
      result = 'unresolved';
    }
  }
  return result;
}

/** What a clear did, once the marks and the items were both looked at. */
function report(io: CliIo, key: string | null, cleared: readonly string[], items: Items): number {
  const isDone = items === 'resolved' || items === 'none';
  if (cleared.length > 0) {
    return print(io, { outcome: 'cleared', keys: cleared, items }, isDone ? 0 : 1);
  }
  if (!isDone) {
    return print(io, { outcome: 'refused', reason: `items-${items}` }, 1);
  }
  if (items === 'resolved') {
    return print(io, { outcome: 'items-closed', keys: cleared, items }, 0);
  }
  return key === null
    ? print(io, { outcome: 'nothing-marked', keys: cleared, items }, 0)
    : print(io, { outcome: 'refused', reason: 'not-marked' }, 1);
}

export async function seatHealthCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.stdout(`${CONDUCTOR_HELP}\n`);
    return 0;
  }
  const parsed = parseArgs(argv);
  if (parsed.kind === 'usage') {
    return usage(io, 'conductor seat-health takes list, clear <key> or clear --all; a key is <provider>|<tool>@<host>');
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    return usage(io, 'conductor seat-health needs a durable state directory (--state-dir or FLEET_STATE_DIR)');
  }
  const store = new SeatHealthStoreAdapter({ stateDir });
  if (parsed.kind === 'list') {
    return list(store, io);
  }
  const result = await clearMarks(store, parsed.key, () => options.now?.() ?? new Date().toISOString());
  if (result.outcome === 'refused') {
    return print(io, result, 1);
  }
  return report(io, parsed.key, result.keys, await closeItems(store, runtime, parsed.key));
}
