// Implemented for lane WB4c (JSON file store over file-store.ts, plus in-memory).
/**
 * DeclarationRepositoryAdapter implements DeclarationRepositoryPort. Records
 * live in an in-memory list by default; with `stateDir` each append rewrites
 * `<stateDir>/lane-declarations.json` atomically under an exclusive lock with
 * a byte compare-and-swap between the locked read and the write —
 * never a silent overwrite. Reads
 * validate every record and quarantine an unparsable file (fail closed:
 * reads return [] and writes are refused until the store is repaired).
 * The store keeps every declaration and deletes nothing; records arrive
 * already valid.
 */

import * as path from "node:path";
import { types } from "node:util";

import type { LaneDeclarationRecord } from "../../domain/lane-activity-records.js";
import { isLaneDeclarationRecord } from "../../domain/lane-activity-records.js";
import type {
  AppendDeclarationResult,
  DeclarationRepositoryPort,
} from "../../application/ports/out/DeclarationRepositoryPort.out-port.js";
import {
  StateFileUnreadableError,
  withFileLock,
  writeJsonAtomically,
  parseRecordListOrQuarantine,
  readStoreBytes,
  sameStoreBytes,
  assertStoreWritable,
} from "./file-store.js";

export const LANE_DECLARATIONS_FILE = "lane-declarations.json";

/** The reader's record parser, shared with `fleet-v2 state check`. */
export function parseLaneDeclarationStateRecord(
  raw: unknown,
): LaneDeclarationRecord | undefined {
  return isLaneDeclarationRecord(raw, types.isProxy) ? raw : undefined;
}

function refusal(reason: string): AppendDeclarationResult {
  return { outcome: "refused", reason };
}

export interface DeclarationRepositoryAdapterOptions {
  readonly stateDir?: string;
  /**
   * Read-only (telemetry plan §3.3): an unreadable file is a read error with no quarantine copy
   * (`StateFileUnreadableReadOnlyError`), and every write throws `ReadOnlyStateStoreError`.
   */
  readonly readOnly?: boolean;
  /**
   * Test seam only: runs inside the lock after the current list is read and
   * before the compare-and-swap re-read, so a test can interleave a writer
   * that bypasses the lock. Undefined in production.
   */
  readonly onLockMidWrite?: () => Promise<void>;
}

export class DeclarationRepositoryAdapter implements DeclarationRepositoryPort {
  private readonly inMemoryRecords: LaneDeclarationRecord[] = [];
  private quarantined = false;

  constructor(private readonly options?: DeclarationRepositoryAdapterOptions) {}

  async list(): Promise<readonly LaneDeclarationRecord[]> {
    const readOnly = this.options?.readOnly === true;
    if (this.quarantined) {
      return [];
    }
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return [...this.inMemoryRecords];
    }
    try {
      return await parseRecordListOrQuarantine(
        path.join(stateDir, LANE_DECLARATIONS_FILE),
        await readStoreBytes(path.join(stateDir, LANE_DECLARATIONS_FILE)),
        parseLaneDeclarationStateRecord,
        readOnly,
      );
    } catch (error: unknown) {
      if (readOnly) {
        throw error;
      }
      if (error instanceof StateFileUnreadableError) {
        this.quarantined = true;
      }
      return [];
    }
  }

  async append(
    record: LaneDeclarationRecord,
  ): Promise<AppendDeclarationResult> {
    assertStoreWritable(
      this.options?.readOnly === true,
      "DeclarationRepositoryAdapter",
    );
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      this.inMemoryRecords.push(record);
      return { outcome: "saved", revision: this.inMemoryRecords.length };
    }
    return this.appendToFile(record, stateDir);
  }

  private async appendToFile(
    record: LaneDeclarationRecord,
    stateDir: string,
  ): Promise<AppendDeclarationResult> {
    if (this.quarantined) {
      return refusal(
        "the declaration store is quarantined; no write until it is repaired",
      );
    }
    const target = path.join(stateDir, LANE_DECLARATIONS_FILE);
    try {
      return await withFileLock(`${target}.lock`, async () => {
        const before = await readStoreBytes(target);
        const records = [
          ...(await parseRecordListOrQuarantine(
            target,
            before,
            parseLaneDeclarationStateRecord,
          )),
          record,
        ];
        await this.options?.onLockMidWrite?.();
        const after = await readStoreBytes(target);
        if (!sameStoreBytes(after, before)) {
          return refusal(
            "the declaration store changed during the write; no write was made",
          );
        }
        await writeJsonAtomically(target, records);
        return { outcome: "saved" as const, revision: records.length };
      });
    } catch (error: unknown) {
      if (error instanceof StateFileUnreadableError) {
        this.quarantined = true;
        return refusal(
          "the declaration store file is unreadable and was quarantined",
        );
      }
      return refusal("the declaration store refused the write");
    }
  }
}
