/**
 * Read-only evidence about a finding's cited line: did the next reviewed head
 * of the same run change that line? The answer comes from the old side of the
 * zero-context diff hunks between the two heads.
 */

import { isAbsolute } from 'node:path';

import { runGit } from './conductor-premerge-carry.js';

const SHA_40 = /^[0-9a-f]{40}$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const LINE_MARGIN = 3;

export interface FindingLineEvidenceRequest {
  readonly gitDir: string;
  readonly headSha: string;
  readonly nextHeadSha: string | null;
  readonly filePath: string;
  readonly line: number;
}

export type FindingLineEvidence = 'changed' | 'unchanged' | 'unreadable' | 'no-later-head';

function isSafeRelativePath(filePath: string): boolean {
  if (filePath.length === 0 || filePath.includes('\0') || isAbsolute(filePath)) {
    return false;
  }
  return !filePath.split('/').some((segment) => segment === '..');
}

function isReadableRequest(request: FindingLineEvidenceRequest): boolean {
  if (!SHA_40.test(request.headSha)) {
    return false;
  }
  if (request.nextHeadSha !== null && !SHA_40.test(request.nextHeadSha)) {
    return false;
  }
  if (request.gitDir.length === 0 || request.gitDir.includes('\0')) {
    return false;
  }
  if (!Number.isSafeInteger(request.line) || request.line < 1) {
    return false;
  }
  return isSafeRelativePath(request.filePath);
}

function diffArgs(request: FindingLineEvidenceRequest, nextHeadSha: string): readonly string[] {
  return [
    'diff',
    '--unified=0',
    '--no-color',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    request.headSha,
    nextHeadSha,
    '--',
    `:(literal)${request.filePath}`,
  ];
}

interface OldSideSpan {
  readonly start: number;
  readonly end: number;
}

function parseHunkOldSide(header: string): OldSideSpan | null {
  const match = HUNK_HEADER.exec(header);
  if (match === null) {
    return null;
  }
  const oldStart = Number(match[1]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  if (![oldStart, oldCount, newStart, newCount].every(Number.isSafeInteger)) {
    return null;
  }
  if (oldStart === 1 && oldCount > 0 && newStart === 0 && newCount === 0) {
    return { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY };
  }
  const firstOldLine = oldCount === 0 ? oldStart + 1 : oldStart;
  const lastOldLine = oldCount === 0 ? oldStart : oldStart + oldCount - 1;
  return { start: firstOldLine - LINE_MARGIN, end: lastOldLine + LINE_MARGIN };
}

function readHunks(stdout: string, line: number): FindingLineEvidence {
  for (const entry of stdout.split('\n')) {
    if (!entry.startsWith('@@')) {
      continue;
    }
    const span = parseHunkOldSide(entry);
    if (span === null) {
      return 'unreadable';
    }
    if (line >= span.start && line <= span.end) {
      return 'changed';
    }
  }
  return 'unchanged';
}

export async function readFindingLineEvidence(
  request: FindingLineEvidenceRequest,
): Promise<FindingLineEvidence> {
  if (!isReadableRequest(request)) {
    return 'unreadable';
  }
  if (request.nextHeadSha === null) {
    return 'no-later-head';
  }
  const outcome = await runGit(request.gitDir, diffArgs(request, request.nextHeadSha));
  if (outcome === null || !outcome.clean || outcome.exitCode !== 0) {
    return 'unreadable';
  }
  if (outcome.stdout.length > 0 && !outcome.stdout.endsWith('\n')) {
    return 'unreadable';
  }
  return readHunks(outcome.stdout, request.line);
}
