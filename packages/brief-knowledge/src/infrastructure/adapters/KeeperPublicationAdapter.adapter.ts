// Implemented for lane bk-usecases-adapters (migration step 6); refined for lane o1-shelf (plan D1):
// the secret-pattern refusal moved here and scans every string value of an entry before any provider.
/**
 * KeeperPublicationAdapter implements KeeperPublicationPort: attributed
 * keeper entries go to an injected publish callback or an optional local
 * shelf file (`keepers-shelf.json`) under stateDir. Before any provider
 * runs, every string value and every object key of the entry (path prefixes,
 * checker id and unknown fields included) is scanned raw and whitespace-folded against
 * `containsSecretShape` and `LANE_DIFF_SECRET_PATTERNS`; a matching entry is
 * refused with `retryable: false` and written nowhere. An entry over 10 MB
 * in its stored JSON form, or nested deeper than 64 levels, is refused the
 * same way, each with its own reason.
 * When an injected publish callback fails or throws and fallbackToShelfFile
 * is enabled, entries are also appended to stateDir/keepers-shelf.json for
 * reconciliation. Failed delivery is returned for reconciliation —
 * publication never throws and never rejects otherwise acceptable work.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LANE_DIFF_SECRET_PATTERNS,
  containsSecretShape,
  normaliseForScreen,
} from '@fleet/shared';
import { withFileLock, writeJsonAtomically } from './file-store.js';
import type { KnowledgeEntryRecord } from '../../domain/knowledge-records.js';
import type {
  KeeperPublicationPort,
  PublishKeeperToShelfRequest,
  PublishKeeperToShelfResult,
} from '../../application/ports/out/KeeperPublicationPort.out-port.js';

const SHELF_FILE = 'keepers-shelf.json';

// SECRET_PATTERNS moved to the shared kernel (lane Q0); re-exported for compatibility.
export { SECRET_PATTERNS } from '@fleet/shared';

export type KeeperPublicationCallback = (
  request: PublishKeeperToShelfRequest,
) => Promise<PublishKeeperToShelfResult> | PublishKeeperToShelfResult;

export interface KeeperPublicationAdapterDependencies {
  /** Injected publication procedure; when present it fully owns delivery unless fallbackToShelfFile is enabled. */
  readonly publish?: KeeperPublicationCallback;
  /** When set (and no callback is injected, or fallbackToShelfFile is enabled on failure), keepers append to stateDir/keepers-shelf.json. */
  readonly stateDir?: string;
  /** When true and publish fails or throws, append the entry to stateDir/keepers-shelf.json for reconciliation. */
  readonly fallbackToShelfFile?: boolean;
  /** How long a shelf append waits for the shelf lock before failing. */
  readonly lockTimeoutMs?: number;
}

export class KeeperPublicationAdapter implements KeeperPublicationPort {
  constructor(private readonly deps?: KeeperPublicationAdapterDependencies) {}

  async publishKeeperToShelf(request: PublishKeeperToShelfRequest): Promise<PublishKeeperToShelfResult> {
    if (!request || typeof request !== 'object' || !request.entry) {
      throw new Error('KeeperPublicationAdapter requires a request with an entry');
    }
    if (typeof request.entry.id !== 'string' || request.entry.id.trim().length === 0) {
      throw new Error('KeeperPublicationAdapter requires an entry with a non-empty id');
    }

    // Refusal runs before any provider: a refused keeper is written nowhere.
    const refusal = screenEntry(request.entry);
    if (refusal !== null) {
      return { outcome: 'failed', reason: refusal, retryable: false };
    }

    if (this.deps?.publish) {
      let result: PublishKeeperToShelfResult;
      try {
        result = await this.deps.publish(request);
      } catch (error) {
        result = {
          outcome: 'failed',
          reason: errorMessage(error),
        };
      }

      if (
        result.outcome === 'failed' &&
        this.deps.fallbackToShelfFile &&
        this.deps.stateDir &&
        result.retryable !== false
      ) {
        const shelfResult = await this.appendEntryToShelf(this.deps.stateDir, request.entry);
        if (shelfResult.ok) {
          return {
            outcome: 'failed',
            reason: `${result.reason}; kept in ${SHELF_FILE} for reconciliation`,
          };
        }
        return {
          outcome: 'failed',
          reason: `${result.reason}; shelf fallback failed: ${shelfResult.reason}`,
        };
      }

      return result;
    }

    const stateDir = this.deps?.stateDir;
    if (!stateDir) {
      return {
        outcome: 'failed',
        reason: 'Keeper publication is not configured: provide a publish callback or a stateDir shelf',
      };
    }

    const shelfResult = await this.appendEntryToShelf(stateDir, request.entry);
    if (!shelfResult.ok) {
      return {
        outcome: 'failed',
        reason: shelfResult.reason,
      };
    }
    return { outcome: 'published', externalRef: `${SHELF_FILE}#${request.entry.id}` };
  }

  private async appendEntryToShelf(
    stateDir: string,
    entry: KnowledgeEntryRecord,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    // Defense in depth: a refused keeper is written nowhere, even if a future
    // call path reaches the shelf append directly.
    const refusal = screenEntry(entry);
    if (refusal !== null) {
      return { ok: false, reason: refusal };
    }
    const shelfPath = join(stateDir, SHELF_FILE);
    try {
      // The lock spans read through rename so concurrent appends cannot drop entries.
      return await withFileLock(
        `${shelfPath}.lock`,
        async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
          const keepers = await readShelf(shelfPath);
          if (typeof keepers === 'string') {
            return { ok: false, reason: keepers };
          }
          // A retried publication of the same revision is already on the shelf.
          if (keepers.some((kept) => kept.id === entry.id && kept.revision === entry.revision)) {
            return { ok: true };
          }
          keepers.push(entry);
          await writeJsonAtomically(shelfPath, keepers);
          return { ok: true };
        },
        { timeoutMs: this.deps?.lockTimeoutMs },
      );
    } catch (error) {
      return {
        ok: false,
        reason: `Keeper shelf write failed for ${shelfPath}: ${errorMessage(error)}`,
      };
    }
  }
}

const SECRET_REASON = 'keeper text matches a secret pattern; not published';
const TOO_LARGE_REASON = 'keeper entry is larger than 10 MB in its stored form; not published';
const TOO_DEEP_REASON = 'keeper entry is nested deeper than 64 levels; not published';

/** The entry itself is level 0. An ordinary one nests two levels below it; the margin is for new fields. */
const MAX_ENTRY_DEPTH = 64;

/** Bytes of the entry in the JSON text a shelf file with this one entry holds. */
const MAX_STORED_BYTES = 10_000_000;

/** The reason the entry must not be published, or null. The bounds are settled before any text is scanned. */
function screenEntry(entry: KnowledgeEntryRecord): string | null {
  const refusal = walkBounds(entry, 0, { left: MAX_STORED_BYTES });
  if (refusal !== null) return refusal;
  if (!fitsStoredForm(entry)) return TOO_LARGE_REASON;
  return hasSecretText(entry) ? SECRET_REASON : null;
}

/**
 * The depth, and a first estimate of the size that is never above the stored
 * one, so that a far larger entry is refused without being serialized.
 */
function walkBounds(value: unknown, depth: number, budget: { left: number }): string | null {
  if (depth > MAX_ENTRY_DEPTH) return TOO_DEEP_REASON;
  budget.left -= typeof value === 'string' ? value.length + 1 : 1;
  if (budget.left < 0) return TOO_LARGE_REASON;
  for (const child of childrenOf(value)) {
    const refusal = walkBounds(child, depth + 1, budget);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** Measures the text itself: escapes, keys, indentation and multi-byte characters all count. */
function fitsStoredForm(entry: KnowledgeEntryRecord): boolean {
  try {
    return Buffer.byteLength(JSON.stringify([entry], null, 2), 'utf8') <= MAX_STORED_BYTES;
  } catch (error) {
    // The text would be longer than one string can be.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** True when any string value or object key matches. Call only on an entry within the bounds. */
function hasSecretText(value: unknown): boolean {
  if (typeof value === 'string') return matchesSecretText(value);
  return keysOf(value).some(matchesSecretText) || childrenOf(value).some(hasSecretText);
}

function keysOf(value: unknown): readonly string[] {
  return value === null || typeof value !== 'object' || Array.isArray(value) ? [] : Object.keys(value);
}

function childrenOf(value: unknown): readonly unknown[] {
  if (value === null || typeof value !== 'object') return [];
  return Array.isArray(value) ? value : Object.values(value);
}

/** Whitespace that folding would change: anything but single plain spaces. */
const FOLDABLE = /\s\s|[^\S ]/;

function matchesSecretText(text: string): boolean {
  if (matchesSecretShape(text)) return true;
  return FOLDABLE.test(text) && matchesSecretShape(normaliseForScreen(text));
}

function matchesSecretShape(text: string): boolean {
  return (
    containsSecretShape(text)
    || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(text))
  );
}

/** Returns the parsed shelf keepers, an empty array when absent, or a failure reason string. */
async function readShelf(shelfPath: string): Promise<KnowledgeEntryRecord[] | string> {
  let raw: string;
  try {
    raw = await readFile(shelfPath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    return `Keeper shelf unreadable at ${shelfPath}: ${errorMessage(error)}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return `Keeper shelf unreadable at ${shelfPath}: ${errorMessage(error)}`;
  }
  if (!Array.isArray(parsed)) {
    return `Keeper shelf unreadable at ${shelfPath}: expected a JSON array`;
  }
  const invalid = parsed.findIndex((element) => !isKeeperRecord(element));
  if (invalid !== -1) {
    return `Keeper shelf unreadable at ${shelfPath}: element ${invalid} is not a keeper record`;
  }
  return parsed as KnowledgeEntryRecord[];
}

function isKeeperRecord(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string'
  );
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
