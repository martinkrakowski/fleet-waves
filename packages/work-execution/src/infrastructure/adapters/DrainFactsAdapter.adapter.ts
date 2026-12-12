/**
 * DrainFactsAdapter: read-only host facts for the drain check. It stats and
 * lists files and reads `/proc/locks`; it never writes, never creates a file
 * and never takes a lock, so it cannot collide with a `flock -n` caller.
 *
 * - A lock held by a live writer for milliseconds is not reported: a candidate
 *   counts only when it is still the same file after a short settle.
 * - Only names ending in `.lock` are statted; directories are listed to depth 2
 *   and a symlink is never followed (a symlinked lock is reported as a blocker).
 * - A lock file is "held" when `/proc/locks` has an entry on its device and
 *   inode; an unreadable table, an absent file or an ambiguous match is unknown.
 */

import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  DrainFactsPort,
  DrainStoreName,
  LockProbe,
  StateLockFact,
  StateLockScan,
} from '../../application/ports/out/DrainFactsPort.out-port.js';

export interface DrainFactsAdapterOptions {
  readonly stateDir: string;
  /** `conductor.lock`; the driver's lifetime lock is `<conductorLockPath>.driver`. */
  readonly conductorLockPath: string;
  readonly procLocksPath?: string;
  readonly settleMs?: number;
  readonly maxCandidates?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const STORE_FILES: ReadonlyArray<readonly [DrainStoreName, string]> = [
  ['lane-runs', 'lane-runs.json'],
  ['run-journal', 'run-journal.json'],
  ['work-orders', 'work-orders.json'],
];
const SKIPPED_DIRS: ReadonlySet<string> = new Set(['evidence-archive', 'mirrors', 'quarantine']);
const DEFAULT_SETTLE_MS = 250;
const DEFAULT_MAX_CANDIDATES = 200;

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** The kernel's major:minor of a `dev_t`, as `/proc/locks` prints it (hex). */
function procDevice(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major.toString(16).padStart(2, '0')}:${minor.toString(16).padStart(2, '0')}`;
}

export class DrainFactsAdapter implements DrainFactsPort {
  constructor(private readonly options: DrainFactsAdapterOptions) {}

  async missingStores(): Promise<readonly DrainStoreName[]> {
    const missing: DrainStoreName[] = [];
    for (const [name, file] of STORE_FILES) {
      try {
        const info = await stat(join(this.options.stateDir, file));
        if (!info.isFile()) missing.push(name);
      } catch {
        missing.push(name);
      }
    }
    return missing;
  }

  async scanStateLocks(): Promise<StateLockScan> {
    const max = this.options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    const candidates: string[] = [];
    const visit = async (relDir: string, depth: number): Promise<boolean> => {
      let entries;
      try {
        entries = await readdir(relDir === '' ? this.options.stateDir : join(this.options.stateDir, relDir), { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
        if (entry.name.endsWith('.lock')) {
          candidates.push(rel);
          if (candidates.length > max) return false;
        } else if (entry.isDirectory() && depth < 2 && !SKIPPED_DIRS.has(entry.name)) {
          if (!(await visit(rel, depth + 1))) return false;
        }
      }
      return true;
    };
    if (!(await visit('', 1))) {
      return { status: 'unknown' };
    }
    if (candidates.length === 0) {
      return { status: 'ok', locks: [] };
    }
    const first = await this.lstatAll(candidates);
    if (first === null) return { status: 'unknown' };
    await (this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
      this.options.settleMs ?? DEFAULT_SETTLE_MS,
    );
    const second = await this.lstatAll(candidates);
    if (second === null) return { status: 'unknown' };
    const nowMs = (this.options.now ?? Date.now)();
    const locks: StateLockFact[] = [];
    for (const rel of candidates) {
      const before = first.get(rel);
      const after = second.get(rel);
      if (before === undefined || after === undefined) continue;
      if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) continue;
      locks.push({ path: rel, ageSeconds: Math.max(0, Math.floor((nowMs - after.mtimeMs) / 1000)), symlink: after.symlink });
    }
    return { status: 'ok', locks };
  }

  /** Candidates that vanished are absent from the map; any other failure is null (unknown). */
  private async lstatAll(
    candidates: readonly string[],
  ): Promise<Map<string, { readonly ino: number; readonly mtimeMs: number; readonly symlink: boolean }> | null> {
    const result = new Map<string, { readonly ino: number; readonly mtimeMs: number; readonly symlink: boolean }>();
    for (const rel of candidates) {
      try {
        const info = await lstat(join(this.options.stateDir, rel));
        result.set(rel, { ino: info.ino, mtimeMs: info.mtimeMs, symlink: info.isSymbolicLink() });
      } catch (error) {
        if (!isMissing(error)) return null;
      }
    }
    return result;
  }

  probeConductorLock(): Promise<LockProbe> {
    return this.probe(this.options.conductorLockPath);
  }

  probeDriverLock(): Promise<LockProbe> {
    return this.probe(`${this.options.conductorLockPath}.driver`);
  }

  private async probe(path: string): Promise<LockProbe> {
    let ino: bigint;
    let device: string;
    try {
      const info = await stat(path, { bigint: true });
      if (!info.isFile()) return 'unknown';
      ino = info.ino;
      device = procDevice(info.dev);
    } catch {
      return 'unknown';
    }
    let table: string;
    try {
      table = await readFile(this.options.procLocksPath ?? '/proc/locks', 'utf8');
    } catch {
      return 'unknown';
    }
    let sameInodeOtherDevice = false;
    for (const line of table.split('\n')) {
      const match = /\s([0-9a-f]+:[0-9a-f]+):(\d+)\s/.exec(line);
      if (match === null || match[2] !== ino.toString()) continue;
      if (match[1] === device) return 'held';
      sameInodeOtherDevice = true;
    }
    return sameInodeOtherDevice ? 'unknown' : 'free';
  }
}
