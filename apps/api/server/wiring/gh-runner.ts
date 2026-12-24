import { execFile } from "node:child_process";
import { statSync } from "node:fs";

import { GH_BINARY_CANDIDATES, resolveGhBinary } from "./gh-binary";

/** One call's time limit; the child is killed on expiry. */
const GH_TIMEOUT_MS = 30_000;

/** A full page of pull requests is far larger than the default process buffer of 1 MiB. */
const GH_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface GhRunnerOptions {
  /** Absolute locations tried in order; PATH is never searched. */
  readonly candidates?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface GhRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}

/** Whether `path` is an executable regular file (S4036: absolute gh only). */
function isExecutableRegularFile(path: string): boolean {
  try {
    const stats = statSync(path);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Run the reviewed GitHub CLI subprocess as an argument array for forge
 * evidence reads (D6). The binary is resolved from fixed absolute locations
 * (S4036), never through PATH; when none is found the invocation rejects so
 * the adapter reports an unreadable forge (fail closed, as a missing binary
 * does today). A completed invocation resolves with its exit code and
 * captured output; a spawn failure, an expired time limit or an output
 * overrun rejects so the adapter reports an unreadable forge instead of
 * guessing.
 */
export function createGhRunner({
  candidates = GH_BINARY_CANDIDATES,
  timeoutMs = GH_TIMEOUT_MS,
  maxOutputBytes = GH_MAX_OUTPUT_BYTES,
}: GhRunnerOptions = {}): (args: readonly string[]) => Promise<GhRunResult> {
  return (args) => {
    const ghBinary = resolveGhBinary(candidates, isExecutableRegularFile);
    if (ghBinary === undefined) {
      return Promise.reject(new Error("gh not found in fixed locations"));
    }
    const limits = {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: maxOutputBytes,
    } as const;
    return new Promise((resolve, reject) => {
      execFile(ghBinary, [...args], limits, (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const code = (error as { code?: number | string }).code;
        if (typeof code === "number") {
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        reject(error);
      });
    });
  };
}
