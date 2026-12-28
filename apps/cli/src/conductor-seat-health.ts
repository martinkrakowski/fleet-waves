/**
 * `fleet-v2 conductor seat-health list` prints the seat keys marked as refused by their provider, and
 * `seat-health clear <key>` (or `clear --all`) removes marks, records when, so older refusals never mark the key
 * again, and resolves the key's attention item. Each prints one JSON document that carries keys and fixed codes only:
 * exit 0 done, 1 refused, 2 usage error or no state directory. The store's lock and revision keep a clear safe while
 * the driver runs, so no lease is taken.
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

type Parsed =
  | { readonly kind: 'list' }
  /** `key` is null for `--all`. */
  | { readonly kind: 'clear'; readonly key: string | null }
  | { readonly kind: 'usage' };

type Cleared =
  | { readonly outcome: 'cleared' | 'nothing-marked'; readonly keys: readonly string[] }
  | { readonly outcome: 'refused'; readonly reason: 'store-unreadable' | 'not-marked' | 'stale' | 'write-failed' };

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
      return key === null ? { outcome: 'nothing-marked', keys } : { outcome: 'refused', reason: 'not-marked' };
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

/** Resolves the open attention items of the keys; a key without one has nothing to resolve. False when one stays open. */
async function resolveItems(runtime: FleetCliRuntime, keys: readonly string[]): Promise<boolean> {
  const { listAttentionItems, clearAttentionItem } = runtime.coordination;
  const kinds = new Set(keys.map((key) => seatHealthAttentionKind(sha256HexDigest(key))));
  try {
    const { items } = await listAttentionItems.listAttentionItems({ state: 'open' });
    let isResolved = true;
    for (const { item } of items.filter((entry) => kinds.has(entry.item.kind))) {
      const { projectId, kind, subject } = item;
      const result = await clearAttentionItem.clearAttentionItem(
        { action: 'resolve', projectId, kind, subject, reason: 'resolved' },
        'cli',
        ACTOR,
      );
      isResolved &&= result.outcome !== 'refused';
    }
    return isResolved;
  } catch {
    return false;
  }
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
  if (result.outcome !== 'cleared') {
    return print(io, result, result.outcome === 'refused' ? 1 : 0);
  }
  // The marks are gone either way: an item that stayed open is reported, never hidden behind exit 0.
  const isResolved = await resolveItems(runtime, result.keys);
  return print(io, { ...result, items: isResolved ? 'resolved' : 'unresolved' }, isResolved ? 0 : 1);
}
