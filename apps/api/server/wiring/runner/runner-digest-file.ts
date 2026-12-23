// Digest-file adapter for the runner credential class. The file holds one record per
// line, `<runnerId> <hostScope> <sha256 hex>`, never a token. The file is re-read and
// re-validated on every authentication so removing a digest revokes it at once.
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import {
  RUNNER_ID_PATTERN,
  RUNNER_TOKEN_PATTERN,
  type RunnerAuthResult,
  type RunnerCredentialPort,
} from "./runner-credentials.js";

const MAX_FILE_BYTES = 65536;
const MAX_LINES = 256;
const MAX_RECORDS_PER_RUNNER = 2;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
// Every control character except LF and CR (those are checked per line), plus the BOM.
function hasForbiddenChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0xfeff) {
      return true;
    }
  }
  return false;
}

export interface RunnerDigestRecord {
  readonly runnerId: string;
  readonly hostScope: string;
  readonly digest: Buffer;
}

export type RunnerDigestFileResult =
  | { readonly ok: true; readonly records: readonly RunnerDigestRecord[] }
  | { readonly ok: false; readonly reason: "unavailable" | "malformed" };

const UNAVAILABLE = { ok: false, reason: "unavailable" } as const;
const MALFORMED = { ok: false, reason: "malformed" } as const;

function parseRecords(bytes: Buffer): RunnerDigestFileResult {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return MALFORMED;
  }
  if (hasForbiddenChar(text)) {
    return MALFORMED;
  }
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length > MAX_LINES) {
    return MALFORMED;
  }
  const records: RunnerDigestRecord[] = [];
  const perRunner = new Map<string, number>();
  const seenDigests = new Set<string>();
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.includes("\r")) {
      return MALFORMED;
    }
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const fields = line.split(" ");
    if (fields.length !== 3) {
      return MALFORMED;
    }
    const [runnerId, hostScope, digestHex] = fields as [string, string, string];
    if (
      !RUNNER_ID_PATTERN.test(runnerId) ||
      !RUNNER_ID_PATTERN.test(hostScope) ||
      !DIGEST_PATTERN.test(digestHex)
    ) {
      return MALFORMED;
    }
    const count = (perRunner.get(runnerId) ?? 0) + 1;
    if (count > MAX_RECORDS_PER_RUNNER || seenDigests.has(digestHex)) {
      return MALFORMED;
    }
    perRunner.set(runnerId, count);
    seenDigests.add(digestHex);
    records.push({ runnerId, hostScope, digest: Buffer.from(digestHex, "hex") });
  }
  return { ok: true, records };
}

/** Reads and validates the digest file; never returns a path, line, token or digest text. */
export function readRunnerDigestFile(filePath: unknown): RunnerDigestFileResult {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return UNAVAILABLE;
  }
  let fd: number | null = null;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      return UNAVAILABLE;
    }
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      return UNAVAILABLE;
    }
    if ((stats.mode & 0o177) !== 0) {
      return UNAVAILABLE;
    }
    if (stats.size > MAX_FILE_BYTES) {
      return MALFORMED;
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) {
        break;
      }
      total += read;
    }
    if (total > MAX_FILE_BYTES) {
      return MALFORMED;
    }
    return parseRecords(buffer.subarray(0, total));
  } catch {
    return UNAVAILABLE;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // nothing to report: the result is already decided
      }
    }
  }
}

/** The record a token belongs to, or null. Compares against every record, never stopping at a match. */
export function matchDigestRecord(records: readonly RunnerDigestRecord[], token: string): RunnerDigestRecord | null {
  const presented = createHash("sha256").update(token, "utf8").digest();
  let matched: RunnerDigestRecord | null = null;
  for (const record of records) {
    if (timingSafeEqual(presented, record.digest) && matched === null) {
      matched = record;
    }
  }
  return matched;
}

/** Credential port over a digest file. Re-reads the file on every call; nothing is cached. */
export function createDigestFileCredentialPort(filePath: string): RunnerCredentialPort {
  const path: unknown = typeof filePath === "string" ? filePath : null;
  return {
    authenticate(token: string): RunnerAuthResult {
      try {
        if (typeof token !== "string" || !RUNNER_TOKEN_PATTERN.test(token)) {
          return { ok: false, reason: "malformed" };
        }
        const file = readRunnerDigestFile(path);
        if (!file.ok) {
          // A broken, oversized, unreadable or wrong-mode file is a server fault, never a verdict on the token.
          return { ok: false, reason: "unavailable" };
        }
        const matched = matchDigestRecord(file.records, token);
        return matched === null
          ? { ok: false, reason: "unknown" }
          : { ok: true, identity: { runnerId: matched.runnerId, hostScope: matched.hostScope } };
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    },
    runnerIds(): ReadonlySet<string> {
      const file = readRunnerDigestFile(path);
      return new Set(file.ok ? file.records.map((record) => record.runnerId) : []);
    },
  };
}
