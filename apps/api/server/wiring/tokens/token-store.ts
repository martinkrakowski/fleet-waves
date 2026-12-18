import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { withFileLock, writeJsonAtomically } from "../file-store.js";
import {
  parseStoredTokenRecords,
  type ApiTokenRecord,
} from "./token-records.js";
import { appendTokenAuthorityEvent, type TokenAuthorityEvent } from "./token-authority.js";

/** The token store's file inside the state directory. */
export const API_TOKENS_FILE = "api-tokens.json";

/** The stored shape's version. */
const STORE_SCHEMA_VERSION = 1;

/**
 * What one change to the store does: either it changes nothing and answers
 * with its own result, or it names the next records and the authority event
 * the change is recorded as.
 */
export type TokenChange<T> =
  | { readonly outcome: "unchanged"; readonly result: T }
  | {
      readonly outcome: "changed";
      readonly records: readonly ApiTokenRecord[];
      readonly event: TokenAuthorityEvent;
      readonly result: T;
    };

/** True when the failure is an absent file rather than an unreadable one. */
function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

/**
 * The file-backed store of one organisation's tokens.
 *
 * The store holds the digest of every secret and never a secret itself. A
 * missing file is an empty organisation; an unreadable or malformed file is
 * an error, never an empty list: a store that cannot be read must not answer
 * that there is nothing to show.
 */
export class ApiTokenStore {
  private readonly stateDir: string;

  constructor(options: { readonly stateDir: string }) {
    this.stateDir = options.stateDir;
  }

  /** The store's file path. */
  filePath(): string {
    return join(this.stateDir, API_TOKENS_FILE);
  }

  /** Every stored record, oldest first. */
  async list(): Promise<readonly ApiTokenRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath(), "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        return [];
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("the token store file is not readable JSON");
    }
    const decision = parseStoredTokenRecords(parsed);
    if (!decision.ok) {
      throw new Error(`the token store file is not a valid record set: ${decision.reason}`);
    }
    return decision.records;
  }

  /**
   * Apply one change to the stored records under the store's lock.
   *
   * The records are read, the change decides the next ones, and the new
   * records and the authority event are written before the lock is released:
   * two concurrent changes cannot lose a record, and a change that refuses
   * writes nothing at all.
   *
   * When the authority trail cannot be written the records are put back: an
   * action whose audit trail is missing is not a completed action.
   */
  async apply<T>(
    change: (records: readonly ApiTokenRecord[]) => Promise<TokenChange<T>>,
  ): Promise<T> {
    const filePath = this.filePath();
    return withFileLock(`${filePath}.lock`, async () => {
      const current = await this.list();
      const decided = await change(current);
      if (decided.outcome === "unchanged") {
        return decided.result;
      }
      await this.writeRecords(decided.records);
      try {
        await appendTokenAuthorityEvent(this.stateDir, decided.event);
      } catch (error) {
        await this.writeRecords(current).catch(() => undefined);
        throw error;
      }
      return decided.result;
    });
  }

  /** Write the records without taking the lock; the caller holds it. */
  private async writeRecords(records: readonly ApiTokenRecord[]): Promise<void> {
    await writeJsonAtomically(this.filePath(), {
      schemaVersion: STORE_SCHEMA_VERSION,
      tokens: records,
    });
  }
}
