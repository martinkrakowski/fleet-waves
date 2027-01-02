// @generated adapter scaffold — refined by hand.
/**
 * ShellTrainStopAdapter implements ShellTrainStopPort over the shell train's
 * stop mark `merge-owner` and its answer `merge-owner.ack` inside the legacy
 * state folder. The platform owns the mark, and only this adapter writes it,
 * always under `merge-owner.lock`; the shell train owns the answer.
 * Both files hold one short line, bounded to 128 bytes and decoded at this
 * boundary by `parseShellStopMark`. A read takes no lock and writes nothing:
 * the mark is replaced by a rename, so each read of it is whole.
 */

import { lstat, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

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
  /** The shell train's state folder, an absolute path; without it no stop can be written. */
  readonly legacyStateDir?: string;
}

/**
 * `damaged`: what lies there was seen and is no mark (wrong text, too long, a link, a folder), so it
 * holds no stop that a platform could count on, and a lift may replace it.
 * `unreadable`: the read itself failed and may hide a valid, newer stop, so nothing replaces it.
 */
type MarkRead =
  | { readonly status: 'missing' | 'damaged' | 'unreadable' }
  | { readonly status: 'ok'; readonly text: string; readonly mark: ShellStopMark };

type MoveRequest = { readonly revision: number; readonly nowIso: string };

/** A real folder, not a link; a trailing slash would make `lstat` follow one. */
async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    return isAbsolute(dir) && (await lstat(resolve(dir))).isDirectory();
  } catch {
    return false;
  }
}

async function readMark(target: string): Promise<MarkRead> {
  try {
    const read = await readBoundedStoreBytes(target, MAX_MARK_BYTES);
    if (read.status === 'missing') {
      return { status: 'missing' };
    }
    if (read.status !== 'ok') {
      return { status: 'damaged' };
    }
    const text = read.bytes.toString('utf8');
    const mark = parseShellStopMark(text);
    return mark === null ? { status: 'damaged' } : { status: 'ok', text, mark };
  } catch {
    return { status: 'unreadable' };
  }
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
    const markPath = join(dir, MARK_FILE_NAME);
    const first = await readMark(markPath);
    const asked = first.status === 'ok' && first.mark.side === 'platform';
    const answer: MarkRead = asked ? await readMark(join(dir, ACK_FILE_NAME)) : { status: 'missing' };

    // The second read of the mark decides; the answer counts only for a mark that did not change.
    const mark = await readMark(markPath);
    if (mark.status === 'missing') {
      return { status: 'running', revision: null };
    }
    if (mark.status !== 'ok') {
      return { status: 'unreadable' };
    }
    const { side, revision } = mark.mark;
    if (side === 'shell') {
      return { status: 'running', revision };
    }
    if (first.status !== 'ok' || first.text !== mark.text || answer.status === 'missing') {
      return { status: 'stopping', revision };
    }
    if (answer.status !== 'ok') {
      return { status: 'unreadable' };
    }
    if (isShellStopAcknowledged(mark.text, answer.text)) {
      return { status: 'stopped', revision, atIso: mark.mark.atIso };
    }
    return { status: 'stopping', revision };
  }

  async requestStop(request: MoveRequest): Promise<ShellTrainStopWriteResult> {
    const text = formatShellStopMark({ side: 'platform', revision: request.revision, atIso: request.nowIso });
    if (text === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const dir = this.options.legacyStateDir;
    if (dir === undefined) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    return this.move(dir, async (markPath, current) => {
      if (current.status === 'damaged' || current.status === 'unreadable') {
        return { outcome: 'refused', reason: 'unreadable' };
      }
      if (current.status === 'ok' && current.mark.revision >= request.revision) {
        const same = current.mark.side === 'platform' && current.mark.revision === request.revision;
        return same ? { outcome: 'unchanged' } : { outcome: 'refused', reason: 'newer-stop' };
      }
      // The old answer goes first: a crash in between leaves the old mark without an answer, and nobody merges.
      await rm(join(dir, ACK_FILE_NAME), { force: true });
      await writeBytesAtomically(markPath, Buffer.from(text, 'utf8'));
      return { outcome: 'changed' };
    });
  }

  async lift(request: MoveRequest): Promise<ShellTrainStopWriteResult> {
    const text = formatShellStopMark({ side: 'shell', revision: request.revision, atIso: request.nowIso });
    if (text === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const dir = this.options.legacyStateDir;
    if (dir === undefined) {
      return { outcome: 'unchanged' };
    }
    return this.move(dir, async (markPath, current) => {
      if (current.status === 'unreadable') {
        return { outcome: 'refused', reason: 'unreadable' };
      }
      if (current.status === 'ok') {
        const { side, revision } = current.mark;
        if (side === 'shell' && revision >= request.revision) {
          return { outcome: 'unchanged' };
        }
        if (side === 'platform' && revision > request.revision) {
          return { outcome: 'refused', reason: 'newer-stop' };
        }
      }
      // A damaged mark stops the shell for good, and this is the only way out of it. It is safe to lose its
      // revision: the platform merges only on an answered mark, and after this write there is none.
      await writeBytesAtomically(markPath, Buffer.from(text, 'utf8'));
      return { outcome: 'changed' };
    });
  }

  /** Runs one change of the mark under the lock; a lock that is not free and a failed write are `write-failed`. */
  private async move(
    dir: string,
    change: (markPath: string, current: MarkRead) => Promise<ShellTrainStopWriteResult>,
  ): Promise<ShellTrainStopWriteResult> {
    if (!(await isRealDirectory(dir))) {
      return { outcome: 'refused', reason: 'unreadable' };
    }
    const markPath = join(dir, MARK_FILE_NAME);
    try {
      return await withFileLock(
        join(dir, LOCK_FILE_NAME),
        async () => change(markPath, await readMark(markPath)),
        LOCK_OPTIONS,
      );
    } catch {
      return { outcome: 'refused', reason: 'write-failed' };
    }
  }
}
