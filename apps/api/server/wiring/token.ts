import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** The first line holds the token; what follows it is ignored, so only the size limits it. */
const MAX_TOKEN_FILE_BYTES = 16 * 1024;

let activeToken: string | null = null;

export function setActiveApiToken(token: string | null): void {
  activeToken = token;
}

export function getActiveApiToken(): string | null {
  return activeToken;
}

export function readApiTokenFromFile(filePath: string): string | null {
  if (!filePath || typeof filePath !== "string" || filePath.trim().length === 0) {
    return null;
  }
  let fd: number | null = null;
  try {
    // Opened once, so that every check is about the bytes that are read. A link and a pipe do not open or do not pass.
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_TOKEN_FILE_BYTES) {
      return null;
    }
    // Must have no group/other mode bits: (stats.mode & 0o077) === 0
    if ((stats.mode & 0o077) !== 0) {
      return null;
    }
    // One byte more than allowed, so that a file that grew since then is noticed as well.
    const bytes = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length > MAX_TOKEN_FILE_BYTES) {
      return null;
    }
    const content = bytes.toString("utf8", 0, length);
    const firstLine = content.split(/\r?\n/)[0]?.trim() ?? "";
    if (firstLine.length < 32) {
      return null;
    }
    if (!/^[A-Za-z0-9_-]{32,}$/.test(firstLine)) {
      return null;
    }
    return firstLine;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
  }
}
