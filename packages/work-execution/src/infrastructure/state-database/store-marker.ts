/**
 * The marker a state directory keeps in place of a store's record list once the
 * records live in the state database. An older build reads its `schemaVersion`
 * as one it does not accept and leaves the file alone.
 *
 * The bytes come from disk: only the exact shape is a marker. No path is ever
 * taken from them.
 */

/** The database file of a state directory; its name is fixed. */
export const STATE_DATABASE_FILE_NAME = 'work-execution.db';

/** The most bytes a marker is looked for in. */
export const STORE_MARKER_MAX_BYTES = 512;

const MARKER_VERSION = 'database';
const MARKER_KEYS: readonly string[] = ['schemaVersion', 'database', 'store', 'generation'];
const GENERATION = /^[0-9a-f]{32}$/;

export type StoreMarkerRead =
  | { readonly kind: 'marker'; readonly generation: string }
  | { readonly kind: 'not-a-marker' };

const NOT_A_MARKER: StoreMarkerRead = { kind: 'not-a-marker' };

export type StateStoreMovedReason = 'database-missing' | 'database-empty' | 'not-switched' | 'generation-differs';

/** A marker points at a database that cannot be used; nothing was written or moved. */
export class StateStoreMovedRefusedError extends Error {
  constructor(readonly reason: StateStoreMovedReason) {
    super(`The state store moved to the database, which was refused (${reason})`);
    this.name = 'StateStoreMovedRefusedError';
  }
}

export function formatStoreMarker(store: string, generation: string): Buffer {
  if (!GENERATION.test(generation)) {
    throw new TypeError('generation must be 32 lower-case hex digits');
  }
  const entry = { schemaVersion: MARKER_VERSION, database: STATE_DATABASE_FILE_NAME, store, generation };
  return Buffer.from(`${JSON.stringify([entry])}\n`, 'utf8');
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** The one entry of a one-element list that has exactly the marker's keys. */
function markerEntryOf(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value) || value.length !== 1) return null;
  const entry: unknown = value[0];
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  const keys = Object.keys(entry);
  const exact = keys.length === MARKER_KEYS.length && MARKER_KEYS.every((key) => keys.includes(key));
  return exact ? (entry as Record<string, unknown>) : null;
}

export function readStoreMarker(bytes: Buffer, store: string): StoreMarkerRead {
  if (bytes.length > STORE_MARKER_MAX_BYTES) return NOT_A_MARKER;
  const entry = markerEntryOf(parseJson(bytes));
  if (entry === null) return NOT_A_MARKER;
  const { schemaVersion, database, generation } = entry;
  if (schemaVersion !== MARKER_VERSION || database !== STATE_DATABASE_FILE_NAME || entry['store'] !== store) {
    return NOT_A_MARKER;
  }
  if (typeof generation !== 'string' || !GENERATION.test(generation)) return NOT_A_MARKER;
  return { kind: 'marker', generation };
}
