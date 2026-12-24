// Cross-process state files shared through `stateDir`: accepted receipts and
// authorization coordinates.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { withFileLock, writeJsonAtomically } from "./file-store";

/**
 * The attempt coordinates recorded when an authorization grant is resolved.
 * The work-side consumption request does not carry them, so they must
 * survive the resolving process to scope any later consumption.
 */
export interface FleetAuthorizationCoordinate {
  readonly attemptId: string;
  readonly expectedHeadSha: string;
}

/** Cross-process state file names inside the shared `stateDir`. */
const ACCEPTED_RECEIPTS_FILE = "accepted-receipts.json";
const AUTHORIZATION_COORDINATES_FILE = "authorization-coordinates.json";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecordOfStrings(value: unknown): value is Record<string, string> {
  return isPlainRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isAuthorizationCoordinate(value: unknown): value is FleetAuthorizationCoordinate {
  return (
    isPlainRecord(value) &&
    typeof value.attemptId === "string" &&
    typeof value.expectedHeadSha === "string"
  );
}

/**
 * Read the acceptance receipts persisted under `stateDir`. ENOENT means {};
 * unreadable or malformed persisted state throws. Any other filesystem error (e.g. EACCES) throws.
 */
export function readAcceptedReceiptsFromState(stateDir: string): Record<string, string> {
  const filePath = join(stateDir, ACCEPTED_RECEIPTS_FILE);
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "ENOENT"
    ) {
      return {};
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(content);
  if (!isRecordOfStrings(parsed)) {
    throw new Error(
      `Unreadable accepted receipts state at ${filePath}: expected a JSON object of string values`,
    );
  }
  return { ...parsed };
}

/**
 * Atomically persist `receipts` to `<stateDir>/accepted-receipts.json`,
 * merging the receipts already on disk so records written by other processes
 * (a CLI run, an earlier API process) are never dropped.
 */
export async function persistAcceptedReceiptsToState(
  stateDir: string,
  receipts: Readonly<Record<string, string>>,
): Promise<void> {
  const filePath = join(stateDir, ACCEPTED_RECEIPTS_FILE);
  await withFileLock(`${filePath}.lock`, async () => {
    const diskReceipts = readAcceptedReceiptsFromState(stateDir);
    await writeJsonAtomically(filePath, {
      ...diskReceipts,
      ...receipts,
    });
  });
}

/**
 * Read the authorization coordinates persisted under `stateDir`. ENOENT
 * means an empty map; unreadable or malformed persisted state throws.
 * Any other filesystem error (e.g. EACCES) throws.
 */
export function readAuthorizationCoordinatesFromState(
  stateDir: string,
): Map<string, FleetAuthorizationCoordinate> {
  const filePath = join(stateDir, AUTHORIZATION_COORDINATES_FILE);
  const coordinates = new Map<string, FleetAuthorizationCoordinate>();
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "ENOENT"
    ) {
      return coordinates;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(content);
  if (!isPlainRecord(parsed)) {
    throw new Error(
      `Unreadable authorization coordinates state at ${filePath}: expected a JSON object`,
    );
  }
  for (const [grantId, coordinate] of Object.entries(parsed)) {
    if (isAuthorizationCoordinate(coordinate)) {
      coordinates.set(grantId, {
        attemptId: coordinate.attemptId,
        expectedHeadSha: coordinate.expectedHeadSha,
      });
    }
  }
  return coordinates;
}

/**
 * Atomically persist `coordinates` to `<stateDir>/authorization-coordinates.json`,
 * merging the coordinates already on disk so grants resolved by other
 * processes keep their scopes.
 */
export async function persistAuthorizationCoordinatesToState(
  stateDir: string,
  coordinates: ReadonlyMap<string, FleetAuthorizationCoordinate>,
): Promise<void> {
  const filePath = join(stateDir, AUTHORIZATION_COORDINATES_FILE);
  await withFileLock(`${filePath}.lock`, async () => {
    const merged = readAuthorizationCoordinatesFromState(stateDir);
    for (const [grantId, coordinate] of coordinates) {
      merged.set(grantId, coordinate);
    }
    await writeJsonAtomically(
      filePath,
      Object.fromEntries(merged),
    );
  });
}
