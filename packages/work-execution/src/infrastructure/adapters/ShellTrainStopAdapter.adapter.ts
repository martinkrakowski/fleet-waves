// @generated adapter scaffold — refined for lane CUTLIVE-5.
/**
 * ShellTrainStopAdapter implements ShellTrainStopPort over the shell train's
 * stop mark `merge-owner` and its answer `merge-owner.ack` inside the legacy
 * state folder. The platform owns the mark; the shell train owns the answer.
 * Both files are one short line, decoded once at this boundary by
 * `parseShellStopMark`, bounded to 128 bytes, and guarded by `merge-owner.lock`.
 * A missing or linked folder is refused before any lock or write; a damaged
 * mark or answer is a typed result, never a default.
 */

import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  ShellTrainStopPort,
  ShellTrainStopWriteResult,
} from '../../application/ports/out/ShellTrainStopPort.out-port.js';
import {
  formatShellStopMark,
  isShellStopAcknowledged,
  parseShellStopMark,
  type ShellStopMark,
  type ShellStopRead,
} from '../../domain/merge-owner.js';
import { readBoundedStoreBytes, withFileLock, writeBytesAtomically } from './file-store.js';

const MARK_FILE_NAME = 'merge-owner';
const ACK_FILE_NAME = 'merge-owner.ack';
const LOCK_FILE_NAME = 'merge-owner.lock';
const MAX_MARK_BYTES = 128;
/** The mark is a one-line write; a held lock is a refusal rather than a long stall. */
const LOCK_OPTIONS = { timeoutMs: 500, createParent: false } as const;

export interface ShellTrainStopAdapterOptions {
  /** The shell train's state folder; without it no stop can be written. */
  readonly legacyStateDir?: string;
}

/** `damaged` is known-invalid content; `unreadable` means the read failed and may hide a valid revision. */
type BoundedTextRead =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'damaged' }
  | { readonly status: 'directory' }
  | { readonly status: 'ok'; readonly text: string };

type MarkRead =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'damaged' }
  | { readonly status: 'directory' }
  | { readonly status: 'ok'; readonly text: string; readonly mark: ShellStopMark };

type StopRequest = { readonly revision: number; readonly nowIso: string };

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    const stats = await lstat(dir);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function readBoundedText(target: string): Promise<BoundedTextRead> {
  let result;
  try {
    result = await readBoundedStoreBytes(target, MAX_MARK_BYTES);
  } catch {
    return { status: 'unreadable' };
  }
  if (result.status === 'missing') {
    return { status: 'missing' };
  }
  if (result.status === 'ok') {
    return { status: 'ok', text: result.bytes.toString('utf8') };
  }
  if (result.status === 'too-large') {
    return { status: 'damaged' };
  }
  if (result.status === 'not-regular-file') {
    try {
      const stats = await lstat(target);
      if (stats.isDirectory()) {
        return { status: 'directory' };
      }
    } catch {
      return { status: 'unreadable' };
    }
    return { status: 'damaged' };
  }
  return { status: 'unreadable' };
}

async function readMark(target: string): Promise<MarkRead> {
  const read = await readBoundedText(target);
  if (read.status !== 'ok') {
    return read;
  }
  const mark = parseShellStopMark(read.text);
  if (mark === null) {
    return { status: 'damaged' };
  }
  return { status: 'ok', text: read.text, mark };
}

function sameMark(left: MarkRead, right: MarkRead): boolean {
  if (left.status === 'missing' || right.status === 'missing') {
    return left.status === right.status;
  }
  if (left.status !== 'ok' || right.status !== 'ok') {
    return false;
  }
  return left.text === right.text;
}

/** The second mark alone decides when the mark changed during the read. */
function readFromSecondMark(second: MarkRead): ShellStopRead {
  if (second.status === 'missing') {
    return { status: 'running', revision: null };
  }
  if (second.status === 'unreadable' || second.status === 'damaged' || second.status === 'directory') {
    return { status: 'unreadable' };
  }
  if (second.mark.side === 'shell') {
    return { status: 'running', revision: second.mark.revision };
  }
  return { status: 'stopping', revision: second.mark.revision };
}

export class ShellTrainStopAdapter implements ShellTrainStopPort {
  constructor(private readonly options: ShellTrainStopAdapterOptions = {}) {}

  async read(): Promise<ShellStopRead> {
    const dir = this.options.legacyStateDir;
    if (dir === undefined) {
      return { status: 'running', revision: null };
    }
    if (!(await isRealDirectory(dir))) {
      return { status: 'unreadable' };
    }
    try {
      return await withFileLock(this.lockPath(dir), () => this.readLocked(dir), LOCK_OPTIONS);
    } catch {
      return { status: 'unreadable' };
    }
  }

  async requestStop(request: StopRequest): Promise<ShellTrainStopWriteResult> {
    const text = formatShellStopMark({ side: 'platform', revision: request.revision, atIso: request.nowIso });
    if (text === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const dir = this.options.legacyStateDir;
    if (dir === undefined) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    if (!(await isRealDirectory(dir))) {
      return { outcome: 'refused', reason: 'unreadable' };
    }
    try {
      return await withFileLock(
        this.lockPath(dir),
        () => this.requestStopLocked(dir, request.revision, text),
        LOCK_OPTIONS,
      );
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  async lift(request: StopRequest): Promise<ShellTrainStopWriteResult> {
    const text = formatShellStopMark({ side: 'shell', revision: request.revision, atIso: request.nowIso });
    if (text === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const dir = this.options.legacyStateDir;
    if (dir === undefined) {
      return { outcome: 'unchanged' };
    }
    if (!(await isRealDirectory(dir))) {
      return { outcome: 'refused', reason: 'unreadable' };
    }
    try {
      return await withFileLock(
        this.lockPath(dir),
        () => this.liftLocked(dir, request.revision, text),
        LOCK_OPTIONS,
      );
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  private lockPath(dir: string): string {
    return join(dir, LOCK_FILE_NAME);
  }

  private async readLocked(dir: string): Promise<ShellStopRead> {
    const markPath = join(dir, MARK_FILE_NAME);
    const first = await readMark(markPath);
    if (first.status === 'unreadable' || first.status === 'damaged' || first.status === 'directory') {
      return { status: 'unreadable' };
    }
    if (first.status === 'ok' && first.mark.side === 'shell') {
      return readFromSecondMark(await readMark(markPath));
    }
    const answer = await readMark(join(dir, ACK_FILE_NAME));
    if (answer.status === 'unreadable' || answer.status === 'damaged' || answer.status === 'directory') {
      return { status: 'unreadable' };
    }
    const second = await readMark(markPath);
    if (second.status === 'unreadable' || second.status === 'damaged' || second.status === 'directory') {
      return { status: 'unreadable' };
    }
    if (!sameMark(first, second)) {
      return readFromSecondMark(second);
    }
    if (first.status === 'missing') {
      return { status: 'running', revision: null };
    }
    if (answer.status === 'ok' && isShellStopAcknowledged(first.text, answer.text)) {
      return { status: 'stopped', revision: first.mark.revision };
    }
    return { status: 'stopping', revision: first.mark.revision };
  }

  private async requestStopLocked(
    dir: string,
    revision: number,
    text: string,
  ): Promise<ShellTrainStopWriteResult> {
    const markPath = join(dir, MARK_FILE_NAME);
    const current = await readMark(markPath);
    if (current.status === 'directory') {
      return { outcome: 'refused', reason: 'write-failed' };
    }
    if (current.status === 'unreadable' || current.status === 'damaged') {
      return { outcome: 'refused', reason: 'unreadable' };
    }
    if (current.status === 'ok') {
      if (current.mark.side === 'platform' && current.mark.revision === revision) {
        return { outcome: 'unchanged' };
      }
      if (current.mark.revision >= revision) {
        return { outcome: 'refused', reason: 'newer-stop' };
      }
    }
    try {
      await rm(join(dir, ACK_FILE_NAME), { force: true });
      await writeBytesAtomically(markPath, Buffer.from(text, 'utf8'));
      return { outcome: 'changed' };
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }

  private async liftLocked(
    dir: string,
    revision: number,
    text: string,
  ): Promise<ShellTrainStopWriteResult> {
    const current = await readMark(join(dir, MARK_FILE_NAME));
    if (current.status === 'unreadable') {
      // The mark may hold a newer stop that cannot be checked. Fail closed: a
      // writable directory must not let an older lift replace that mark.
      return { outcome: 'refused', reason: 'unreadable' };
    }
    if (current.status === 'ok') {
      if (current.mark.side === 'shell' && current.mark.revision >= revision) {
        return { outcome: 'unchanged' };
      }
      if (current.mark.side === 'platform' && current.mark.revision > revision) {
        return { outcome: 'refused', reason: 'newer-stop' };
      }
    }
    try {
      await writeBytesAtomically(join(dir, MARK_FILE_NAME), Buffer.from(text, 'utf8'));
      return { outcome: 'changed' };
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }
}
