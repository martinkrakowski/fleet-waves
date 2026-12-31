/**
 * SystemdUserSchedulerAdapter implements DaemonSchedulerPort over the
 * operator's user-scope systemd unit files (CO6): the two fixed units,
 * `fleet-v2-daemon.service` and `fleet-v2-daemon.timer`, live in the daemon
 * section's `unitDir`. It lstat-s every target: a symlink or directory is
 * unreadable and is never followed, written or removed, and a missing
 * `unitDir` is unreadable and never created. Writes go through a temp file in
 * `unitDir` renamed into place; equal bytes are unchanged and not rewritten.
 *
 * One unit directory is changed by one operation at a time: an in-process
 * queue orders the callers of this process, and for a change a lock file in the unit
 * directory keeps a second process — a second CLI run — out until the pair is
 * whole. Without that second lock a concurrent install and uninstall could
 * interleave their writes and removals and leave a timer without its service
 * (or a service without its timer). The adapter imports only `node:fs`,
 * `node:path` and the shared file lock, and never runs a command.
 */

import { constants, promises as fs } from 'node:fs';
import * as path from 'node:path';

import {
  DAEMON_SERVICE_UNIT_KEY,
  DAEMON_TIMER_UNIT_KEY,
  DRIVER_SERVICE_UNIT_KEY,
  DRIVER_TIMER_UNIT_KEY,
  SHADOW_INTAKE_SERVICE_UNIT_KEY,
  SHADOW_INTAKE_TIMER_UNIT_KEY,
  SHADOW_RECORD_DAY_SERVICE_UNIT_KEY,
  SHADOW_RECORD_DAY_TIMER_UNIT_KEY,
} from '../../application/ports/out/DaemonSchedulerPort.out-port.js';
import type {
  DaemonSchedulerPort,
  DaemonSchedulerReadCode,
  DaemonSchedulerReadResult,
  DaemonSchedulerRendered,
  DaemonSchedulerRemoveCode,
  DaemonSchedulerRemoveResult,
  DaemonSchedulerLockRefusalReason,
  DaemonSchedulerWriteCode,
  DaemonSchedulerWriteResult,
} from '../../application/ports/out/DaemonSchedulerPort.out-port.js';

import { FileLockTimeoutError, withFileLock } from './file-store.js';

export interface SystemdUserSchedulerAdapterOptions {
  readonly unitDir: string;
  /**
   * The longest wait for the unit directory's lock, in milliseconds. The
   * default is ten seconds: a peer that holds the lock longer than that is
   * answered as unreadable, never waited for forever.
   */
  readonly lockTimeoutMs?: number;
}

/**
 * The lock file that serializes the unit files of one unit directory across
 * processes. It sits in the unit directory beside the unit files, so every
 * process that touches the same installation contends for the same lock.
 */
export const SCHEDULER_LOCK_FILE = '.fleet-v2-scheduler.lock';

/** The default wait for that lock. */
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

/**
 * One queue per resolved unit directory, shared by every adapter instance in
 * the process. Each read, write or remove runs its per-file steps as one
 * operation, so concurrent install and uninstall never interleave and leave a
 * timer without its service (or a service without its timer).
 */
const unitDirQueues = new Map<string, Promise<void>>();

function serializeUnitDir<T>(
  unitDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(unitDir);
  const previous = unitDirQueues.get(key) ?? Promise.resolve();
  const run = previous.then(operation);
  const settled = run.then(
    () => {
      if (unitDirQueues.get(key) === settled) {
        unitDirQueues.delete(key);
      }
    },
    () => {
      if (unitDirQueues.get(key) === settled) {
        unitDirQueues.delete(key);
      }
    },
  );
  unitDirQueues.set(key, settled);
  return run;
}

export class SystemdUserSchedulerAdapter implements DaemonSchedulerPort {
  constructor(private readonly options: SystemdUserSchedulerAdapterOptions) {}

  async read(input: DaemonSchedulerRendered): Promise<DaemonSchedulerReadResult> {
    // A read changes nothing, so it leaves no lock file; it waits only for earlier calls of this process.
    return serializeUnitDir(this.options.unitDir, () => this.readUnlocked(input));
  }

  private async readUnlocked(
    input: DaemonSchedulerRendered,
  ): Promise<DaemonSchedulerReadResult> {
    if (!(await isUsableUnitDir(this.options.unitDir))) {
      return unreadableAll(input);
    }
    if (input.unit === 'driver') {
      // The driver pass reads only its own pair, never the daemon or shadow
      // unit files.
      const service = await readUnit(
        this.options.unitDir,
        DRIVER_SERVICE_UNIT_KEY,
        input.service,
      );
      const timer = await readUnit(
        this.options.unitDir,
        DRIVER_TIMER_UNIT_KEY,
        input.timer,
      );
      return { service, timer };
    }
    const service = await readUnit(
      this.options.unitDir,
      DAEMON_SERVICE_UNIT_KEY,
      input.service,
    );
    const timer = await readUnit(
      this.options.unitDir,
      DAEMON_TIMER_UNIT_KEY,
      input.timer,
    );
    // OD7a2 fix round: the shadowIntake and shadowRecordDay pairs are handled
    // independently — a render may carry either without the other.
    const intakeService = input.shadowIntake === undefined
      ? undefined
      : await readUnit(
        this.options.unitDir,
        SHADOW_INTAKE_SERVICE_UNIT_KEY,
        input.shadowIntake.service,
      );
    const intakeTimer = input.shadowIntake === undefined
      ? undefined
      : await readUnit(
        this.options.unitDir,
        SHADOW_INTAKE_TIMER_UNIT_KEY,
        input.shadowIntake.timer,
      );
    const recordDayService = input.shadowRecordDay === undefined
      ? undefined
      : await readUnit(
        this.options.unitDir,
        SHADOW_RECORD_DAY_SERVICE_UNIT_KEY,
        input.shadowRecordDay.service,
      );
    const recordDayTimer = input.shadowRecordDay === undefined
      ? undefined
      : await readUnit(
        this.options.unitDir,
        SHADOW_RECORD_DAY_TIMER_UNIT_KEY,
        input.shadowRecordDay.timer,
      );
    return {
      service,
      timer,
      ...(intakeService === undefined || intakeTimer === undefined
        ? {}
        : { shadowIntake: { service: intakeService, timer: intakeTimer } }),
      ...(recordDayService === undefined || recordDayTimer === undefined
        ? {}
        : { shadowRecordDay: { service: recordDayService, timer: recordDayTimer } }),
    };
  }

  async write(input: DaemonSchedulerRendered): Promise<DaemonSchedulerWriteResult> {
    return this.exclusive(
      () => this.writeUnlocked(input),
      (lockRefusalReason) => unreadableAll(input, lockRefusalReason),
    );
  }

  private async writeUnlocked(
    input: DaemonSchedulerRendered,
  ): Promise<DaemonSchedulerWriteResult> {
    if (!(await isUsableUnitDir(this.options.unitDir))) {
      return unreadableAll(input);
    }
    if (input.unit === 'driver') {
      // The driver pass writes only its own pair, never the daemon or shadow
      // unit files.
      const service = await writeUnit(
        this.options.unitDir,
        DRIVER_SERVICE_UNIT_KEY,
        input.service,
      );
      const timer = await writeUnit(
        this.options.unitDir,
        DRIVER_TIMER_UNIT_KEY,
        input.timer,
      );
      return { service, timer };
    }
    const service = await writeUnit(
      this.options.unitDir,
      DAEMON_SERVICE_UNIT_KEY,
      input.service,
    );
    const timer = await writeUnit(
      this.options.unitDir,
      DAEMON_TIMER_UNIT_KEY,
      input.timer,
    );
    // OD7a2 fix round: the shadowIntake and shadowRecordDay pairs are handled
    // independently — a render may carry either without the other.
    const intakeService = input.shadowIntake === undefined
      ? undefined
      : await writeUnit(
        this.options.unitDir,
        SHADOW_INTAKE_SERVICE_UNIT_KEY,
        input.shadowIntake.service,
      );
    const intakeTimer = input.shadowIntake === undefined
      ? undefined
      : await writeUnit(
        this.options.unitDir,
        SHADOW_INTAKE_TIMER_UNIT_KEY,
        input.shadowIntake.timer,
      );
    const recordDayService = input.shadowRecordDay === undefined
      ? undefined
      : await writeUnit(
        this.options.unitDir,
        SHADOW_RECORD_DAY_SERVICE_UNIT_KEY,
        input.shadowRecordDay.service,
      );
    const recordDayTimer = input.shadowRecordDay === undefined
      ? undefined
      : await writeUnit(
        this.options.unitDir,
        SHADOW_RECORD_DAY_TIMER_UNIT_KEY,
        input.shadowRecordDay.timer,
      );
    return {
      service,
      timer,
      ...(intakeService === undefined || intakeTimer === undefined
        ? {}
        : { shadowIntake: { service: intakeService, timer: intakeTimer } }),
      ...(recordDayService === undefined || recordDayTimer === undefined
        ? {}
        : { shadowRecordDay: { service: recordDayService, timer: recordDayTimer } }),
    };
  }

  async remove(
    unit?: 'daemon' | 'driver',
  ): Promise<DaemonSchedulerRemoveResult> {
    return this.exclusive(
      () => this.removeUnlocked(unit),
      (lockRefusalReason) => unreadableRemove(unit, lockRefusalReason),
    );
  }

  /**
   * One operation at a time per unit directory: the in-process queue orders
   * this process's callers, and the lock file keeps another process out until
   * the pair is whole. A unit directory that is missing or a symlink is
   * refused before the lock is taken, so it is never created; a lock that
   * cannot be taken leaves the unit files untouched and answers the caller's
   * unreadable shape.
   */
  private async exclusive<T>(
    operation: () => Promise<T>,
    unreadable: (lockRefusalReason?: DaemonSchedulerLockRefusalReason) => T,
  ): Promise<T> {
    if (!(await isUsableUnitDir(this.options.unitDir))) {
      // The lock was never attempted, so there is no refusal reason.
      return unreadable();
    }
    return serializeUnitDir(this.options.unitDir, async () => {
      let operationStarted = false;
      try {
        return await withFileLock(this.lockPath(), async () => {
          operationStarted = true;
          return operation();
        }, {
          timeoutMs: this.options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
          // A unit directory removed since the check above stays removed.
          createParent: false,
        });
      } catch (error) {
        // An error thrown by the operation itself is not a lock refusal.
        if (operationStarted) {
          throw error;
        }
        // The lock was not taken: the unit files stay untouched and the pair
        // answers unreadable, never half a pair. The refusal is typed — a
        // wait that ran out versus a lock refused outright — and never carries
        // the raw error, its message, a path or a stack.
        return unreadable(
          error instanceof FileLockTimeoutError ? 'lock-timeout' : 'lock-refused',
        );
      }
    });
  }

  /** The lock file of this unit directory. */
  private lockPath(): string {
    return path.join(path.resolve(this.options.unitDir), SCHEDULER_LOCK_FILE);
  }

  private async removeUnlocked(
    unit?: 'daemon' | 'driver',
  ): Promise<DaemonSchedulerRemoveResult> {
    if (!(await isUsableUnitDir(this.options.unitDir))) {
      return unreadableRemove(unit);
    }
    if (unit === 'driver') {
      // The driver pass removes only its own pair, never the daemon or shadow
      // unit files — and never a hand-written `fleet-v2-driver.service`.
      const service = await removeUnit(
        this.options.unitDir,
        DRIVER_SERVICE_UNIT_KEY,
      );
      const timer = await removeUnit(
        this.options.unitDir,
        DRIVER_TIMER_UNIT_KEY,
      );
      return { service, timer };
    }
    const service = await removeUnit(
      this.options.unitDir,
      DAEMON_SERVICE_UNIT_KEY,
    );
    const timer = await removeUnit(
      this.options.unitDir,
      DAEMON_TIMER_UNIT_KEY,
    );
    // Remove always clears the shadow intake units too, so `uninstall --apply`
    // cleans them up even when shadow was already toggled off in config.
    const shadowService = await removeUnit(
      this.options.unitDir,
      SHADOW_INTAKE_SERVICE_UNIT_KEY,
    );
    const shadowTimer = await removeUnit(
      this.options.unitDir,
      SHADOW_INTAKE_TIMER_UNIT_KEY,
    );
    // OD7a2: the record-day units are removed with the rest, even when shadow
    // was already toggled off in config.
    const recordDayService = await removeUnit(
      this.options.unitDir,
      SHADOW_RECORD_DAY_SERVICE_UNIT_KEY,
    );
    const recordDayTimer = await removeUnit(
      this.options.unitDir,
      SHADOW_RECORD_DAY_TIMER_UNIT_KEY,
    );
    return {
      service,
      timer,
      shadowIntake: { service: shadowService, timer: shadowTimer },
      shadowRecordDay: { service: recordDayService, timer: recordDayTimer },
    };
  }
}

/** The all-unreadable result shaped by the rendered input's own pairs (OD7a2). */
function unreadableAll(
  input: DaemonSchedulerRendered,
  lockRefusalReason?: DaemonSchedulerLockRefusalReason,
): {
  readonly service: 'unreadable';
  readonly timer: 'unreadable';
  readonly shadowIntake?: { readonly service: 'unreadable'; readonly timer: 'unreadable' };
  readonly shadowRecordDay?: { readonly service: 'unreadable'; readonly timer: 'unreadable' };
  readonly lockRefusalReason?: DaemonSchedulerLockRefusalReason;
} {
  return {
    service: 'unreadable',
    timer: 'unreadable',
    ...(input.shadowIntake === undefined
      ? {}
      : { shadowIntake: { service: 'unreadable', timer: 'unreadable' } }),
    ...(input.shadowRecordDay === undefined
      ? {}
      : { shadowRecordDay: { service: 'unreadable', timer: 'unreadable' } }),
    ...(lockRefusalReason === undefined ? {} : { lockRefusalReason }),
  };
}

/**
 * The all-unreadable removal result of one unit's own shape: the driver pair
 * has no shadow pairs, the daemon pair has both.
 */
function unreadableRemove(
  unit?: 'daemon' | 'driver',
  lockRefusalReason?: DaemonSchedulerLockRefusalReason,
): DaemonSchedulerRemoveResult {
  if (unit === 'driver') {
    return {
      service: 'unreadable',
      timer: 'unreadable',
      ...(lockRefusalReason === undefined ? {} : { lockRefusalReason }),
    };
  }
  return {
    service: 'unreadable',
    timer: 'unreadable',
    shadowIntake: { service: 'unreadable', timer: 'unreadable' },
    shadowRecordDay: { service: 'unreadable', timer: 'unreadable' },
    ...(lockRefusalReason === undefined ? {} : { lockRefusalReason }),
  };
}

function isENOENT(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'ENOENT'
  );
}

/** The unit dir must exist and be a real directory, never a symlink or file. */
async function isUsableUnitDir(unitDir: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(unitDir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function readUnit(
  unitDir: string,
  name: string,
  expected: string,
): Promise<DaemonSchedulerReadCode> {
  const target = path.join(unitDir, name);
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (isENOENT(error)) {
      return 'absent';
    }
    return 'unreadable';
  }
  if (!stat.isFile()) {
    return 'unreadable';
  }
  // Open with O_NOFOLLOW and re-stat the opened inode: a symlink swapped in
  // after the lstat makes the open fail instead of being followed.
  const handle = await openNoFollow(target);
  if (handle === undefined) {
    return 'unreadable';
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      return 'unreadable';
    }
    const actual = await handle.readFile('utf8');
    return actual === expected ? 'unchanged' : 'differs';
  } catch {
    return 'unreadable';
  } finally {
    await handle.close();
  }
}

/**
 * Open a path refusing to follow a final symlink. Returns undefined when the
 * open fails for any reason (missing, symlink at the final component, ...).
 */
async function openNoFollow(
  target: string,
  flags: number = constants.O_RDONLY | constants.O_NOFOLLOW,
): Promise<fs.FileHandle | undefined> {
  try {
    return await fs.open(target, flags);
  } catch {
    return undefined;
  }
}

async function writeUnit(
  unitDir: string,
  name: string,
  text: string,
): Promise<DaemonSchedulerWriteCode> {
  const target = path.join(unitDir, name);
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (!isENOENT(error)) {
      return 'unreadable';
    }
    stat = undefined;
  }
  if (stat !== undefined) {
    if (!stat.isFile()) {
      return 'unreadable';
    }
    try {
      const existing = await fs.readFile(target, 'utf8');
      if (existing === text) {
        return 'unchanged';
      }
    } catch {
      return 'unreadable';
    }
  }
  // The temp name must never be written through: O_EXCL|O_NOFOLLOW refuses an
  // existing entry (including a symlink planted at the name) instead of
  // truncating its target.
  const temporary = `${target}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const handle = await openNoFollow(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
  );
  if (handle === undefined) {
    return 'unreadable';
  }
  try {
    await handle.writeFile(text, 'utf8');
  } catch {
    await handle.close();
    await removeQuietly(temporary);
    return 'unreadable';
  }
  await handle.close();
  try {
    await fs.rename(temporary, target);
    return 'written';
  } catch {
    await removeQuietly(temporary);
    return 'unreadable';
  }
}

async function removeQuietly(target: string): Promise<void> {
  try {
    await fs.unlink(target);
  } catch {
    // The temp file may never have been created; removal is best-effort.
  }
}

async function removeUnit(
  unitDir: string,
  name: string,
): Promise<DaemonSchedulerRemoveCode> {
  const target = path.join(unitDir, name);
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if (isENOENT(error)) {
      return 'absent';
    }
    return 'unreadable';
  }
  if (!stat.isFile()) {
    return 'unreadable';
  }
  try {
    await fs.unlink(target);
    return 'absent';
  } catch {
    return 'unreadable';
  }
}
